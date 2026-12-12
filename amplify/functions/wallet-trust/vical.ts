import { X509Certificate, createVerify } from 'node:crypto';
import { cborDecode, cborEncode } from '@owf/mdoc';

/**
 * Turns a signed AAMVA VICAL (Verified Issuer Certificate Authority List) into
 * the PEM bundle of trusted mDL issuer (IACA) roots our API checks wallet
 * responses against.
 *
 * The VICAL is a COSE_Sign1 whose payload lists the issuers' root certificates.
 * It is trusted only if all of these hold, otherwise nothing is returned:
 *   - the signer chains to the intermediate and to AAMVA's DTS Root CA, and that
 *     root is the one pinned in this repo (not whatever the website serves)
 *   - every certificate in that chain is currently valid
 *   - the signature is a valid ES256 signature over the payload
 *   - the list is recent (a stale signed list must not be replayed)
 * Only self-signed, currently valid certificates are kept.
 */

const MDL_DOC_TYPE = 'org.iso.18013.5.1.mDL';
const ES256 = -7;
export const MAX_VICAL_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export class VicalError extends Error {}

export interface TrustBundle {
  /** Concatenated PEM, in VICAL order. */
  pem: string;
  /** SHA-256 fingerprints of the kept certificates. */
  fingerprints: string[];
  issueId: string | null;
  issuedAt: Date;
  /** Certificates in the list that were not kept, with the reason. */
  skipped: { subject: string; reason: string }[];
}

function field(value: unknown, key: string): unknown {
  return value instanceof Map ? value.get(key) : (value as Record<string, unknown> | null)?.[key];
}

function asDate(value: unknown): Date | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

function validAt(cert: X509Certificate, now: Date): boolean {
  return new Date(cert.validFrom) <= now && now <= new Date(cert.validTo);
}

export function buildTrustBundle(input: {
  vical: Uint8Array;
  signerPem: string;
  intermediatePem: string;
  /** The pinned AAMVA DTS Root CA. */
  rootPem: string;
  /** Expected SHA-256 fingerprint of `rootPem` (colon-separated hex). */
  rootSha256: string;
  now?: Date;
}): TrustBundle {
  const now = input.now ?? new Date();
  let signer: X509Certificate, intermediate: X509Certificate, root: X509Certificate;
  try {
    signer = new X509Certificate(input.signerPem);
    intermediate = new X509Certificate(input.intermediatePem);
    root = new X509Certificate(input.rootPem);
  } catch {
    throw new VicalError('The AAMVA certificates could not be read.');
  }

  if (root.fingerprint256.toUpperCase() !== input.rootSha256.toUpperCase()) {
    throw new VicalError('The pinned AAMVA root does not match its expected fingerprint.');
  }
  if (!root.verify(root.publicKey)) throw new VicalError('The AAMVA root is not self-signed.');
  if (!intermediate.verify(root.publicKey) || !signer.verify(intermediate.publicKey)) {
    throw new VicalError('The VICAL signer does not chain to the AAMVA root.');
  }
  if (![root, intermediate, signer].every((cert) => validAt(cert, now))) {
    throw new VicalError('A certificate in the VICAL signer chain is not currently valid.');
  }

  let top: unknown;
  try {
    top = cborDecode(input.vical);
  } catch {
    throw new VicalError('The VICAL is not valid CBOR.');
  }
  if (!Array.isArray(top) || top.length !== 4)
    throw new VicalError('The VICAL is not a COSE_Sign1.');
  const [protectedHeader, , payload, signature] = top as [unknown, unknown, unknown, unknown];
  if (
    !(protectedHeader instanceof Uint8Array) ||
    !(payload instanceof Uint8Array) ||
    !(signature instanceof Uint8Array) ||
    signature.length !== 64
  ) {
    throw new VicalError('The VICAL has an unexpected structure.');
  }
  const header = cborDecode<unknown>(protectedHeader);
  if (field(header, '1') !== ES256 && !(header instanceof Map && header.get(1) === ES256)) {
    throw new VicalError('The VICAL is not signed with ES256.');
  }
  const toBeSigned = cborEncode(['Signature1', protectedHeader, new Uint8Array(0), payload]);
  const signatureValid = createVerify('sha256')
    .update(Buffer.from(toBeSigned))
    .verify({ key: signer.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature));
  if (!signatureValid) throw new VicalError('The VICAL signature is not valid.');

  const vical = cborDecode<unknown>(payload);
  const issuedAt = asDate(field(vical, 'date'));
  if (!issuedAt) throw new VicalError('The VICAL has no issue date.');
  if (now.getTime() - issuedAt.getTime() > MAX_VICAL_AGE_MS) {
    throw new VicalError('The VICAL is too old to trust.');
  }
  if (issuedAt.getTime() - now.getTime() > 60 * 60 * 1000) {
    throw new VicalError('The VICAL is dated in the future.');
  }

  const infos = field(vical, 'certificateInfos');
  if (!Array.isArray(infos)) throw new VicalError('The VICAL lists no certificates.');

  const kept: X509Certificate[] = [];
  const skipped: TrustBundle['skipped'] = [];
  const seen = new Set<string>();
  for (const info of infos) {
    const der = field(info, 'certificate');
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(Buffer.from(der as Uint8Array));
    } catch {
      skipped.push({ subject: 'unreadable', reason: 'not a certificate' });
      continue;
    }
    const subject = cert.subject.replace(/\n/g, ', ');
    const docTypes = field(info, 'docType');
    if (Array.isArray(docTypes) && !docTypes.includes(MDL_DOC_TYPE)) {
      skipped.push({ subject, reason: 'not for mDL' });
    } else if (cert.subject !== cert.issuer || !cert.verify(cert.publicKey)) {
      skipped.push({ subject, reason: 'not a self-signed root' });
    } else if (!validAt(cert, now)) {
      skipped.push({ subject, reason: 'not currently valid' });
    } else if (seen.has(cert.fingerprint256)) {
      skipped.push({ subject, reason: 'duplicate' });
    } else {
      seen.add(cert.fingerprint256);
      kept.push(cert);
    }
  }

  return {
    pem: kept.map((cert) => cert.toString()).join(''),
    fingerprints: kept.map((cert) => cert.fingerprint256),
    issueId:
      typeof field(vical, 'vicalIssueID') === 'number' ||
      typeof field(vical, 'vicalIssueID') === 'string'
        ? String(field(vical, 'vicalIssueID'))
        : null,
    issuedAt,
    skipped,
  };
}

/** SHA-256 fingerprints of the certificates in a PEM bundle (unreadable blocks are ignored). */
export function fingerprintsOfPem(pem: string): string[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  const out: string[] = [];
  for (const block of blocks) {
    try {
      out.push(new X509Certificate(block).fingerprint256);
    } catch {
      // ignore
    }
  }
  return out;
}

/**
 * Whether replacing `current` with `next` is safe and worthwhile.
 *   - same set of certificates: nothing to do
 *   - far fewer certificates than before: refuse (likely a truncated or tampered list)
 */
export function planUpdate(
  current: string[],
  next: string[],
  minKeepRatio = 0.5,
): { action: 'unchanged' } | { action: 'update'; added: number; removed: number } {
  const before = new Set(current);
  const after = new Set(next);
  if (after.size === 0) throw new VicalError('The new list has no usable certificates.');
  if (before.size > 0 && after.size < Math.ceil(before.size * minKeepRatio)) {
    throw new VicalError(
      `The new list has ${after.size} certificates, far fewer than the current ${before.size}. Not updating.`,
    );
  }
  const added = [...after].filter((f) => !before.has(f)).length;
  const removed = [...before].filter((f) => !after.has(f)).length;
  return added === 0 && removed === 0
    ? { action: 'unchanged' }
    : { action: 'update', added, removed };
}
