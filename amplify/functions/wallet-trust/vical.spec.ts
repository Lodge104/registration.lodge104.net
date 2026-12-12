import 'reflect-metadata';
import { createSign, generateKeyPairSync, X509Certificate } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import { cborEncode } from '@owf/mdoc';
import { describe, expect, it } from 'vitest';
import { AAMVA_DTS_ROOT_PEM, AAMVA_DTS_ROOT_SHA256 } from './aamva-root';
import { VicalError, buildTrustBundle, fingerprintsOfPem, planUpdate } from './vical';

const NOW = new Date('2026-12-12T12:00:00Z');
const subtle = globalThis.crypto.subtle;
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };

async function key() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    node: privateKey,
    pub: await subtle.importKey('jwk', publicKey.export({ format: 'jwk' }), ALG, true, ['verify']),
    priv: await subtle.importKey(
      'jwk',
      privateKey.export({ format: 'jwk' }) as JsonWebKey,
      ALG,
      true,
      ['sign'],
    ),
  };
}

async function cert(o: {
  subject: string;
  key: Awaited<ReturnType<typeof key>>;
  issuer?: { name: string; key: Awaited<ReturnType<typeof key>> };
  ca?: boolean;
  from?: Date;
  to?: Date;
}) {
  const c = await x509.X509CertificateGenerator.create({
    serialNumber: String(Math.floor(Math.random() * 1e9) + 1),
    subject: o.subject,
    issuer: o.issuer?.name ?? o.subject,
    notBefore: o.from ?? new Date('2026-01-01T00:00:00Z'),
    notAfter: o.to ?? new Date('2035-01-01T00:00:00Z'),
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    publicKey: o.key.pub,
    signingKey: (o.issuer?.key ?? o.key).priv,
    extensions: [new x509.BasicConstraintsExtension(o.ca ?? true, undefined, true)],
  });
  return { der: new Uint8Array(c.rawData), pem: c.toString('pem') };
}

/** A throwaway AAMVA: root -> intermediate -> VICAL signer. */
async function aamva() {
  const rootKey = await key();
  const midKey = await key();
  const sigKey = await key();
  const root = await cert({ subject: 'CN=Test Root', key: rootKey });
  const mid = await cert({
    subject: 'CN=Test Mid',
    key: midKey,
    issuer: { name: 'CN=Test Root', key: rootKey },
  });
  const signer = await cert({
    subject: 'CN=Test Signer',
    key: sigKey,
    ca: false,
    issuer: { name: 'CN=Test Mid', key: midKey },
  });
  return { root, mid, signer, sigKey, rootSha: new X509Certificate(root.pem).fingerprint256 };
}

interface Entry {
  der: Uint8Array;
  docType?: string[];
}

/** A COSE_Sign1 VICAL like AAMVA's, signed ES256. */
function vical(
  sigKey: Awaited<ReturnType<typeof key>>,
  entries: Entry[],
  date = NOW,
  tamper = false,
) {
  const payload = cborEncode(
    new Map<string, unknown>([
      ['version', '1.0'],
      ['vicalProvider', 'TEST'],
      ['vicalIssueID', 7],
      ['date', date],
      [
        'certificateInfos',
        entries.map(
          (e) =>
            new Map<string, unknown>([
              ['certificate', e.der],
              ['docType', e.docType ?? ['org.iso.18013.5.1.mDL']],
            ]),
        ),
      ],
    ]),
  );
  const protectedHeader = cborEncode(new Map([[1, -7]]));
  const toBeSigned = cborEncode(['Signature1', protectedHeader, new Uint8Array(0), payload]);
  const signature = createSign('sha256')
    .update(Buffer.from(toBeSigned))
    .sign({ key: sigKey.node, dsaEncoding: 'ieee-p1363' });
  const signed = tamper ? Buffer.from(signature.map((b, i) => (i === 0 ? b ^ 1 : b))) : signature;
  return cborEncode([protectedHeader, new Map(), payload, new Uint8Array(signed)]);
}

async function issuerRoot(name: string, opts: { from?: Date; to?: Date } = {}) {
  return cert({ subject: `CN=${name}, C=US`, key: await key(), ...opts });
}

const inputs = (a: Awaited<ReturnType<typeof aamva>>, v: Uint8Array, over = {}) => ({
  vical: v,
  signerPem: a.signer.pem,
  intermediatePem: a.mid.pem,
  rootPem: a.root.pem,
  rootSha256: a.rootSha,
  now: NOW,
  ...over,
});

describe('buildTrustBundle', () => {
  it('keeps valid self-signed mDL roots and reports the rest', async () => {
    const a = await aamva();
    const ok1 = await issuerRoot('IACA-A');
    const ok2 = await issuerRoot('IACA-B');
    const expired = await issuerRoot('Old', {
      from: new Date('2020-01-01'),
      to: new Date('2025-01-01'),
    });
    const notMdl = await issuerRoot('Other');
    const intermediateOnly = await cert({
      subject: 'CN=Leaf',
      key: await key(),
      issuer: { name: 'CN=Someone', key: await key() },
      ca: false,
    });
    const bundle = buildTrustBundle(
      inputs(
        a,
        vical(a.sigKey, [
          { der: ok1.der },
          { der: ok2.der },
          { der: expired.der },
          { der: notMdl.der, docType: ['org.iso.18013.5.1.other'] },
          { der: intermediateOnly.der },
          { der: ok1.der },
        ]),
      ),
    );
    expect(bundle.fingerprints).toEqual(
      [ok1, ok2].map((c) => new X509Certificate(c.pem).fingerprint256),
    );
    expect(bundle.skipped.map((s) => s.reason).sort()).toEqual([
      'duplicate',
      'not a self-signed root',
      'not currently valid',
      'not for mDL',
    ]);
    expect(bundle.issueId).toBe('7');
    expect(fingerprintsOfPem(bundle.pem)).toEqual(bundle.fingerprints);
  });

  it('rejects a tampered signature', async () => {
    const a = await aamva();
    const r = await issuerRoot('IACA-A');
    expect(() => buildTrustBundle(inputs(a, vical(a.sigKey, [{ der: r.der }], NOW, true)))).toThrow(
      'signature is not valid',
    );
  });

  it('rejects a list signed by someone who is not the AAMVA signer', async () => {
    const a = await aamva();
    const r = await issuerRoot('IACA-A');
    const attacker = await key();
    expect(() => buildTrustBundle(inputs(a, vical(attacker, [{ der: r.der }])))).toThrow(
      'signature is not valid',
    );
  });

  it('rejects a signer that does not chain to the pinned root', async () => {
    const real = await aamva();
    const fake = await aamva();
    const r = await issuerRoot('IACA-A');
    // Everything is internally consistent, but it is not the root we pinned.
    expect(() =>
      buildTrustBundle(
        inputs(fake, vical(fake.sigKey, [{ der: r.der }]), { rootSha256: real.rootSha }),
      ),
    ).toThrow('does not match its expected fingerprint');
    // And a signer from another hierarchy does not chain to the pinned root.
    expect(() =>
      buildTrustBundle(
        inputs(real, vical(fake.sigKey, [{ der: r.der }]), { signerPem: fake.signer.pem }),
      ),
    ).toThrow('does not chain');
  });

  it('rejects an expired signer chain', async () => {
    const a = await aamva();
    const r = await issuerRoot('IACA-A');
    expect(() =>
      buildTrustBundle(
        inputs(a, vical(a.sigKey, [{ der: r.der }]), { now: new Date('2040-01-01') }),
      ),
    ).toThrow('not currently valid');
  });

  it('rejects a stale or future-dated list (replay protection)', async () => {
    const a = await aamva();
    const r = await issuerRoot('IACA-A');
    const stale = vical(a.sigKey, [{ der: r.der }], new Date('2026-11-01T00:00:00Z'));
    expect(() => buildTrustBundle(inputs(a, stale))).toThrow('too old');
    const future = vical(a.sigKey, [{ der: r.der }], new Date('2026-12-20T00:00:00Z'));
    expect(() => buildTrustBundle(inputs(a, future))).toThrow('future');
  });

  it('rejects garbage', async () => {
    const a = await aamva();
    expect(() => buildTrustBundle(inputs(a, new Uint8Array([1, 2, 3])))).toThrow(VicalError);
    expect(() => buildTrustBundle(inputs(a, cborEncode(['not', 'cose'])))).toThrow(VicalError);
    expect(() => buildTrustBundle(inputs(a, new Uint8Array(), { signerPem: 'nope' }))).toThrow(
      'could not be read',
    );
  });
});

describe('pinned AAMVA root', () => {
  it('is the certificate whose fingerprint we expect, self-signed and a CA', () => {
    const root = new X509Certificate(AAMVA_DTS_ROOT_PEM);
    expect(root.fingerprint256).toBe(AAMVA_DTS_ROOT_SHA256);
    expect(root.verify(root.publicKey)).toBe(true);
    expect(root.ca).toBe(true);
    expect(root.subject).toContain('AAMVA DTS Root CA');
  });
});

describe('planUpdate', () => {
  it('detects no change regardless of order', () => {
    expect(planUpdate(['a', 'b'], ['b', 'a'])).toEqual({ action: 'unchanged' });
  });
  it('counts additions and removals', () => {
    expect(planUpdate(['a', 'b', 'c'], ['b', 'c', 'd'])).toEqual({
      action: 'update',
      added: 1,
      removed: 1,
    });
  });
  it('allows the first fill of an empty secret', () => {
    expect(planUpdate([], ['a'])).toEqual({ action: 'update', added: 1, removed: 0 });
  });
  it('refuses an empty or drastically smaller list', () => {
    expect(() => planUpdate(['a', 'b'], [])).toThrow(VicalError);
    expect(() => planUpdate(['a', 'b', 'c', 'd'], ['a'])).toThrow('far fewer');
  });
});
