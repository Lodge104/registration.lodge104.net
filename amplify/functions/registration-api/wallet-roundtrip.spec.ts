import 'reflect-metadata';
import { generateKeyPairSync, createPrivateKey, X509Certificate } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import { CoseKey, DateOnly, DeviceKey, IsoMdocDcApi, Issuer, SignatureAlgorithm } from '@owf/mdoc';
import { describe, expect, it } from 'vitest';
import { certificatesFromPem, walletMdocContext } from './wallet-crypto';
import {
  MDL_DOC_TYPE,
  MDL_NAMESPACE,
  WalletVerificationError,
  buildWalletRequest,
  readerFromPem,
  verifyWalletResponse,
} from './wallet-verify';

const ORIGIN = 'https://registration.lodge104.net';
const NOW = new Date('2026-06-15T12:00:00Z');
const subtle = globalThis.crypto.subtle;

interface TestKey {
  jwk: Record<string, unknown>;
  cose: CoseKey;
  pem: string;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

async function newKey(): Promise<TestKey> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const alg = { name: 'ECDSA', namedCurve: 'P-256' };
  return {
    jwk,
    cose: CoseKey.fromJwk(jwk),
    pem: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
    publicKey: await subtle.importKey('jwk', publicKey.export({ format: 'jwk' }), alg, true, [
      'verify',
    ]),
    privateKey: await subtle.importKey('jwk', jwk as JsonWebKey, alg, true, ['sign']),
  };
}

async function certificate(options: {
  subject: string;
  key: TestKey;
  issuer?: { name: string; key: TestKey };
  ca: boolean;
  notBefore?: Date;
  notAfter?: Date;
}): Promise<Uint8Array> {
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: String(Math.floor(Math.random() * 1e9) + 1),
    subject: options.subject,
    issuer: options.issuer?.name ?? options.subject,
    notBefore: options.notBefore ?? new Date('2026-01-01T00:00:00Z'),
    notAfter: options.notAfter ?? new Date('2030-01-01T00:00:00Z'),
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    publicKey: options.key.publicKey,
    signingKey: (options.issuer?.key ?? options.key).privateKey,
    extensions: [new x509.BasicConstraintsExtension(options.ca, undefined, true)],
  });
  return new Uint8Array(cert.rawData);
}

const toPem = (der: Uint8Array) =>
  `-----BEGIN CERTIFICATE-----\n${Buffer.from(der).toString('base64')}\n-----END CERTIFICATE-----\n`;

/** A throwaway issuer (IACA root + document signer) and a wallet holding one mDL. */
async function fixture(
  claims: Record<string, unknown>,
  validity = { signed: NOW, validFrom: NOW, validUntil: new Date('2028-01-01') },
) {
  const root = await newKey();
  const signer = await newKey();
  const rootDer = await certificate({ subject: 'CN=Test IACA, C=US', key: root, ca: true });
  const signerDer = await certificate({
    subject: 'CN=Test DS, C=US',
    key: signer,
    issuer: { name: 'CN=Test IACA, C=US', key: root },
    ca: false,
  });
  const device = await newKey();

  const issuer = new Issuer(MDL_DOC_TYPE, walletMdocContext);
  issuer.addIssuerNamespace(MDL_NAMESPACE, claims);
  const issuerSigned = await issuer.sign({
    signingKey: signer.cose,
    algorithm: SignatureAlgorithm.ES256,
    digestAlgorithm: 'SHA-256',
    validityInfo: validity,
    deviceKeyInfo: { deviceKey: DeviceKey.fromJwk(device.jwk) },
    certificates: [signerDer],
  });
  return { rootDer, issuerSigned, device };
}

/** What a wallet does with the request the browser hands it. */
async function walletAnswer(
  requestJson: string,
  holder: Awaited<ReturnType<typeof fixture>>,
  origin = ORIGIN,
  elements?: Record<string, string[]>,
) {
  const [{ data }] = (JSON.parse(requestJson) as { requests: { data: never }[] }).requests;
  const parsed = await IsoMdocDcApi.parseRequest(
    { request: data, origin, disableReaderCertificateChainValidation: true, now: NOW },
    walletMdocContext,
  );
  const response = await IsoMdocDcApi.createResponse(
    {
      parsedRequest: parsed,
      documents: [
        {
          issuerSigned: holder.issuerSigned,
          docRequestIndex: 0,
          elements,
          deviceKey: holder.device.cose,
          algorithm: SignatureAlgorithm.ES256,
        },
      ],
    },
    walletMdocContext,
  );
  return response;
}

const CLAIMS = {
  given_name: 'Pat',
  family_name: 'Scout',
  birth_date: new DateOnly('2001-02-03'),
  document_number: 'D1234567',
  portrait: new Uint8Array([1, 2, 3]),
};

async function verify(
  overrides: Partial<Parameters<typeof verifyWalletResponse>[0]> & { response: string },
  built: Awaited<ReturnType<typeof buildWalletRequest>>,
  roots: Uint8Array[],
) {
  return verifyWalletResponse({
    origin: ORIGIN,
    encryptionInfo: built.encryptionInfo,
    recipientJwk: built.recipientJwk,
    trustedRoots: roots,
    now: NOW,
    ...overrides,
  });
}

describe('wallet mobile-ID verification', () => {
  it('requests only the three elements, without retaining them', async () => {
    const built = await buildWalletRequest({ origin: ORIGIN });
    const [{ protocol, data }] = JSON.parse(built.requestJson).requests;
    expect(protocol).toBe('org-iso-mdoc');
    const parsed = await IsoMdocDcApi.parseRequest(
      { request: data, origin: ORIGIN },
      walletMdocContext,
    );
    const requested = parsed.docRequests[0].namespaces.get(MDL_NAMESPACE)!;
    expect([...requested.entries()]).toEqual([
      ['given_name', false],
      ['family_name', false],
      ['birth_date', false],
    ]);
  });

  it('returns the verified name and birth date', async () => {
    const holder = await fixture(CLAIMS);
    const built = await buildWalletRequest({ origin: ORIGIN });
    const answer = await walletAnswer(built.requestJson, holder);
    const identity = await verify({ response: JSON.stringify(answer) }, built, [holder.rootDer]);
    expect(identity).toEqual({ givenName: 'Pat', familyName: 'Scout', birthDate: '2001-02-03' });
  });

  it('only discloses what was requested', async () => {
    const holder = await fixture(CLAIMS);
    const built = await buildWalletRequest({ origin: ORIGIN });
    const answer = await walletAnswer(built.requestJson, holder);
    const { deviceResponse } = await IsoMdocDcApi.decryptResponse(
      {
        response: answer,
        origin: ORIGIN,
        encryptionInfo: built.encryptionInfo,
        recipientKey: CoseKey.fromJwk(JSON.parse(built.recipientJwk)),
      },
      walletMdocContext,
    );
    const items = deviceResponse.documents![0].getIssuerNamespace(MDL_NAMESPACE)!;
    expect(items.map((i) => i.elementIdentifier).sort()).toEqual([
      'birth_date',
      'family_name',
      'given_name',
    ]);
  });

  it('rejects an issuer that is not in the trust store', async () => {
    const holder = await fixture(CLAIMS);
    const other = await fixture(CLAIMS);
    const built = await buildWalletRequest({ origin: ORIGIN });
    const answer = await walletAnswer(built.requestJson, holder);
    await expect(
      verify({ response: JSON.stringify(answer) }, built, [other.rootDer]),
    ).rejects.toBeInstanceOf(WalletVerificationError);
  });

  it('fails closed when the trust store is empty', async () => {
    const holder = await fixture(CLAIMS);
    const built = await buildWalletRequest({ origin: ORIGIN });
    const answer = await walletAnswer(built.requestJson, holder);
    await expect(verify({ response: JSON.stringify(answer) }, built, [])).rejects.toThrow(
      WalletVerificationError,
    );
  });

  it('rejects an expired credential', async () => {
    const holder = await fixture(CLAIMS, {
      signed: new Date('2026-05-01T00:00:00Z'),
      validFrom: new Date('2026-05-01T00:00:00Z'),
      validUntil: new Date('2026-06-01T00:00:00Z'),
    });
    const built = await buildWalletRequest({ origin: ORIGIN });
    const answer = await walletAnswer(built.requestJson, holder);
    await expect(
      verify({ response: JSON.stringify(answer) }, built, [holder.rootDer]),
    ).rejects.toBeInstanceOf(WalletVerificationError);
  });

  it('rejects a response bound to a different origin', async () => {
    const holder = await fixture(CLAIMS);
    const built = await buildWalletRequest({ origin: 'https://evil.example' });
    const answer = await walletAnswer(built.requestJson, holder, 'https://evil.example');
    await expect(
      verify({ response: JSON.stringify(answer) }, built, [holder.rootDer]),
    ).rejects.toBeInstanceOf(WalletVerificationError);
  });

  it('rejects a response made for a different request (replay)', async () => {
    const holder = await fixture(CLAIMS);
    const first = await buildWalletRequest({ origin: ORIGIN });
    const second = await buildWalletRequest({ origin: ORIGIN });
    const answer = await walletAnswer(first.requestJson, holder);
    await expect(
      verify({ response: JSON.stringify(answer) }, second, [holder.rootDer]),
    ).rejects.toBeInstanceOf(WalletVerificationError);
  });

  it('rejects tampered or garbage responses', async () => {
    const holder = await fixture(CLAIMS);
    const built = await buildWalletRequest({ origin: ORIGIN });
    const answer = await walletAnswer(built.requestJson, holder);
    const tampered = { response: answer.response.slice(0, -4) + 'AAAA' };
    for (const response of [JSON.stringify(tampered), 'not-a-response', '']) {
      await expect(verify({ response }, built, [holder.rootDer])).rejects.toBeInstanceOf(
        WalletVerificationError,
      );
    }
  });

  it('rejects a response that leaves out a required element', async () => {
    const holder = await fixture(CLAIMS);
    const built = await buildWalletRequest({ origin: ORIGIN });
    // The wallet user declines to share the given name.
    const answer = await walletAnswer(built.requestJson, holder, ORIGIN, {
      [MDL_NAMESPACE]: ['family_name', 'birth_date'],
    });
    await expect(
      verify({ response: JSON.stringify(answer) }, built, [holder.rootDer]),
    ).rejects.toThrow('Missing required elements.');
  });

  it('builds a reader-signed request from PEM', async () => {
    const root = await newKey();
    const reader = await newKey();
    const rootDer = await certificate({ subject: 'CN=Reader Root', key: root, ca: true });
    const leafDer = await certificate({
      subject: 'CN=registration.lodge104.net',
      key: reader,
      issuer: { name: 'CN=Reader Root', key: root },
      ca: false,
    });
    const config = readerFromPem(toPem(leafDer), reader.pem)!;
    expect(config.certificateChain).toHaveLength(1);

    const built = await buildWalletRequest({ origin: ORIGIN, reader: config });
    const [{ data }] = JSON.parse(built.requestJson).requests;
    const parsed = await IsoMdocDcApi.parseRequest(
      { request: data, origin: ORIGIN, trustedReaderCertificates: [rootDer], now: NOW },
      walletMdocContext,
    );
    expect(parsed.docRequests[0].hasReaderAuth).toBe(true);
  });

  it('treats a missing or placeholder reader secret as unconfigured', () => {
    expect(readerFromPem('FILL_ME_IN', 'FILL_ME_IN')).toBeUndefined();
    expect(readerFromPem(undefined, undefined)).toBeUndefined();
  });

  it('reads certificates out of concatenated PEM text', async () => {
    const a = await certificate({ subject: 'CN=A', key: await newKey(), ca: true });
    const b = await certificate({ subject: 'CN=B', key: await newKey(), ca: true });
    const parsed = certificatesFromPem(toPem(a) + '\n' + toPem(b));
    expect(parsed.map((c) => Buffer.from(c).toString('hex'))).toEqual(
      [a, b].map((c) => Buffer.from(c).toString('hex')),
    );
    expect(certificatesFromPem('FILL_ME_IN')).toEqual([]);
    void X509Certificate;
    void createPrivateKey;
  });
});
