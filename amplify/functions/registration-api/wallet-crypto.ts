import 'reflect-metadata';
import { createHash, webcrypto, X509Certificate as NodeX509Certificate } from 'node:crypto';
import { p256 } from '@noble/curves/nist.js';
import * as x509 from '@peculiar/x509';
import { AEAD_AES_128_GCM, CipherSuite, KDF_HKDF_SHA256, KEM_DHKEM_P256_HKDF_SHA256 } from 'hpke';
import { CoseKey, HpkeSuiteId, type MdocContext } from '@owf/mdoc';

/**
 * The cryptographic backend `@owf/mdoc` needs (it ships none): SHA-2 digests,
 * ES256 verification, HPKE (RFC 9180, the one suite ISO 18013-7 Annex C allows)
 * and X.509 chain building against a caller-supplied trust list.
 *
 * Based on the library's reference context. Certificate path validation here
 * checks each signature and validity period and requires the chain to reach a
 * trusted certificate; it does not check revocation (CRL/OCSP), key usage or
 * name constraints, so keep `trust/iaca-roots` limited to roots you trust.
 */

const p256HpkeSuite = new CipherSuite(
  KEM_DHKEM_P256_HKDF_SHA256,
  KDF_HKDF_SHA256,
  AEAD_AES_128_GCM,
);

const bytes = (value: Uint8Array) => value as Uint8Array<ArrayBuffer>;

export const walletMdocContext: MdocContext = {
  // Never reached: we do not enable status or identifier list checks.
  fetch: () => Promise.reject(new Error('Network access is disabled for mdoc verification')),
  crypto: {
    digest: async ({ digestAlgorithm, bytes: input }) =>
      new Uint8Array(await webcrypto.subtle.digest(digestAlgorithm, bytes(input))),
    random: (length: number) => webcrypto.getRandomValues(new Uint8Array(length)),
    hpke: {
      suites: [HpkeSuiteId.DhkemP256HkdfSha256HkdfSha256Aes128Gcm],
      seal: async ({ recipientPublicKey, info, aad, plaintext }) => {
        const publicKey = await p256HpkeSuite.DeserializePublicKey(recipientPublicKey.publicKey);
        const { encapsulatedSecret, ciphertext } = await p256HpkeSuite.Seal(publicKey, plaintext, {
          info,
          aad,
        });
        return { enc: encapsulatedSecret, ciphertext };
      },
      open: async ({ recipientKey, enc, info, aad, ciphertext }) => {
        const [privateKey, publicKey] = await Promise.all([
          p256HpkeSuite.DeserializePrivateKey(recipientKey.d as Uint8Array),
          p256HpkeSuite.DeserializePublicKey(recipientKey.publicKey),
        ]);
        return p256HpkeSuite.Open({ privateKey, publicKey }, enc, ciphertext, { info, aad });
      },
    },
  },
  cose: {
    sign1: {
      sign: async ({ key, toBeSigned }) =>
        p256.sign(toBeSigned, key.d as Uint8Array, { format: 'compact' }),
      verify: async ({ signature, key, toBeVerified }) =>
        p256.verify(signature, toBeVerified, key instanceof CoseKey ? key.publicKey : key, {
          lowS: false,
        }),
    },
  },
  x509: {
    getSubjectNameField: ({ certificate, field }) =>
      new x509.X509Certificate(bytes(certificate)).subjectName.getField(field),
    getPublicKey: async ({ certificate }) => {
      const jwk = new NodeX509Certificate(Buffer.from(certificate)).publicKey.export({
        format: 'jwk',
      });
      return CoseKey.fromJwk(jwk as unknown as Record<string, unknown>);
    },
    verifyCertificateChain: async ({ trustedCertificates, x5chain, now = new Date() }) => {
      if (x5chain.length === 0) throw new Error('Certificate chain is empty');

      const leaf = new x509.X509Certificate(bytes(x5chain[0]));
      const builder = new x509.X509ChainBuilder({
        certificates: [...x5chain, ...(trustedCertificates ?? [])].map(
          (c) => new x509.X509Certificate(bytes(c)),
        ),
      });
      // Leaf first from the builder; reverse so the root-most certificate is first.
      let chain = (await builder.build(leaf)).reverse();
      if (chain.length < x5chain.length) {
        throw new Error('Could not parse the full chain. Likely due to incorrect ordering');
      }

      let previous: x509.X509Certificate | undefined;
      if (trustedCertificates) {
        const trusted = trustedCertificates.map((c) => new x509.X509Certificate(bytes(c)));
        const index = chain.findIndex((cert) => trusted.some((t) => cert.equal(t)));
        if (index === -1) {
          throw new Error('No trusted certificate was found while validating the X.509 chain');
        }
        if (index > 0) previous = chain[index - 1];
        chain = chain.slice(index);
      }

      for (let i = 0; i < chain.length; i++) {
        const cert = chain[i];
        const publicKey = previous ? previous.publicKey : undefined;
        // The trusted certificate at the top has nothing above it to verify against.
        const skipSignature = i === 0 && trustedCertificates && !publicKey;
        if (!skipSignature && !(await cert.verify({ publicKey, signatureOnly: true }))) {
          throw new Error(`The signature of certificate '${cert.subject}' is invalid`);
        }
        if (!(now >= cert.notBefore && now <= cert.notAfter)) {
          throw new Error(`Certificate '${cert.subject}' is not valid at ${now.toUTCString()}`);
        }
        previous = cert;
      }
      return { chain: chain.map((cert) => new Uint8Array(cert.rawData)) };
    },
    getCertificateData: async ({ certificate }) => {
      const cert = new x509.X509Certificate(bytes(certificate));
      return {
        issuerName: cert.issuerName.toString(),
        subjectName: cert.subjectName.toString(),
        pem: cert.toString(),
        serialNumber: cert.serialNumber,
        thumbprint: createHash('sha1').update(Buffer.from(certificate)).digest('hex'),
        notBefore: cert.notBefore,
        notAfter: cert.notAfter,
      };
    },
  },
};

/** DER certificates from PEM text (any number of CERTIFICATE blocks, order preserved). */
export function certificatesFromPem(pem: string): Uint8Array[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  return blocks.map((block) => new Uint8Array(new NodeX509Certificate(block).raw));
}
