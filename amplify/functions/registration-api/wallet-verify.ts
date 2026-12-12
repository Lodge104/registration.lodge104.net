import 'reflect-metadata';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { CoseKey, DateOnly, IsoMdocDcApi, SignatureAlgorithm } from '@owf/mdoc';
import { certificatesFromPem, walletMdocContext } from './wallet-crypto';

/**
 * Wallet mobile-ID (mDL) verification for the start page, ISO/IEC 18013-7
 * Annex C (`org-iso-mdoc`) over the W3C Digital Credentials API.
 *
 * Flow: createWalletRequest builds a request (optionally signed with the
 * reader certificate) and a fresh P-256 key the wallet encrypts its answer to ->
 * the browser calls navigator.credentials.get -> verifyWalletResponse decrypts
 * the response with that key and validates the mdoc (issuer signature, digests,
 * validity, device signature bound to the session transcript, issuer chain to
 * a trusted IACA root). Only then are name + birth date read out.
 *
 * It FAILS CLOSED: any failure, or an empty trust store, throws
 * WalletVerificationError and no identity is returned. Each wallet is also
 * gated by its own flag (WALLET_APPLE_ENABLED, WALLET_GOOGLE_ENABLED,
 * WALLET_SAMSUNG_ENABLED). Never log or persist the response or its contents.
 */

/** Wallet the member's device will use. Each has its own feature flag. */
export type WalletProvider = 'APPLE' | 'GOOGLE' | 'SAMSUNG';

/** Namespace and elements requested from the wallet (nothing else is requested). */
export const MDL_NAMESPACE = 'org.iso.18013.5.1';
export const REQUESTED_ELEMENTS = ['given_name', 'family_name', 'birth_date'] as const;

/** Verified values extracted from an mdoc. Never log or persist these. */
export interface WalletIdentity {
  givenName: string;
  familyName: string;
  /** YYYY-MM-DD */
  birthDate: string;
}

export class WalletVerificationError extends Error {}

export function isWalletProvider(value: string | null | undefined): value is WalletProvider {
  return value === 'APPLE' || value === 'GOOGLE' || value === 'SAMSUNG';
}

/** Raw per-wallet flag values (the WALLET_<NAME>_ENABLED environment variables). */
export type WalletFlags = Record<WalletProvider, string | undefined>;

/** Default-deny: only an explicit "true" turns a wallet on. */
export function isWalletEnabled(provider: WalletProvider, flags: WalletFlags): boolean {
  return flags[provider] === 'true';
}

/** Normalizes an mdoc `birth_date` (full-date, possibly a Date string) to YYYY-MM-DD, or null. */
export function normalizeBirthDate(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(text);
  if (!match) return null;
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  const valid =
    date.getUTCFullYear() === Number(y) &&
    date.getUTCMonth() === Number(m) - 1 &&
    date.getUTCDate() === Number(d);
  return valid ? `${y}-${m}-${d}` : null;
}

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * First-name spellings to try against the roster, most specific first. A
 * wallet `given_name` often carries middle names ("John Michael") and
 * diacritics that the roster lacks.
 */
export function givenNameCandidates(givenName: string): string[] {
  const clean = givenName.trim().replace(/\s+/g, ' ');
  if (!clean) return [];
  const first = clean.split(' ')[0];
  const all = [clean, first, stripDiacritics(clean), stripDiacritics(first)];
  return [...new Set(all)];
}

/** Family-name spellings to try (suffixes such as Jr./III are not part of the roster name). */
export function familyNameCandidates(familyName: string): string[] {
  const clean = familyName.trim().replace(/\s+/g, ' ');
  if (!clean) return [];
  const noSuffix = clean.replace(/[\s,]+(jr\.?|sr\.?|ii|iii|iv|v)$/i, '');
  const all = [clean, noSuffix, stripDiacritics(clean), stripDiacritics(noSuffix)];
  return [...new Set(all)];
}

export const MDL_DOC_TYPE = 'org.iso.18013.5.1.mDL';

/** What signs a request so the wallet can show who is asking (optional per Annex C). */
export interface ReaderConfig {
  /** Leaf certificate first. */
  certificateChain: Uint8Array[];
  /** P-256 private key matching the leaf certificate. */
  signingKey: CoseKey;
}

export interface BuiltWalletRequest {
  /** JSON for `navigator.credentials.get({ digital: ... })`. */
  requestJson: string;
  /** `encryptionInfo` exactly as sent to the wallet (base64url). */
  encryptionInfo: string;
  /** The ephemeral private key (JWK JSON). Keep it only in the sealed state token. */
  recipientJwk: string;
}

/**
 * Reader config from the PEM texts kept in Secrets Manager. Returns undefined
 * when either is missing or still the Terraform placeholder, so a request can
 * still be built unsigned.
 */
export function readerFromPem(
  certificatePem: string | undefined,
  privateKeyPem: string | undefined,
): ReaderConfig | undefined {
  const certificateChain = certificatesFromPem(certificatePem ?? '');
  if (certificateChain.length === 0 || !privateKeyPem?.includes('PRIVATE KEY')) return undefined;
  const jwk = createPrivateKey(privateKeyPem).export({ format: 'jwk' }) as Record<string, unknown>;
  return { certificateChain, signingKey: CoseKey.fromJwk(jwk) };
}

export async function buildWalletRequest(options: {
  origin: string;
  reader?: ReaderConfig;
}): Promise<BuiltWalletRequest> {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const { d: _d, ...publicJwk } = jwk;

  const { request } = await IsoMdocDcApi.createRequest(
    {
      docRequests: [
        {
          docType: MDL_DOC_TYPE,
          // `false` = intentToRetain: we do not keep any of it.
          namespaces: {
            [MDL_NAMESPACE]: Object.fromEntries(REQUESTED_ELEMENTS.map((e) => [e, false])),
          },
        },
      ],
      recipientPublicKey: CoseKey.fromJwk(publicJwk),
      readerAuth: options.reader && {
        signingKey: options.reader.signingKey,
        algorithm: SignatureAlgorithm.ES256,
        certificateChain: options.reader.certificateChain,
        origin: options.origin,
      },
    },
    walletMdocContext,
  );

  return {
    requestJson: JSON.stringify({
      requests: [{ protocol: 'org-iso-mdoc', data: request }],
    }),
    encryptionInfo: request.encryptionInfo,
    recipientJwk: JSON.stringify(jwk),
  };
}

/** A credential `birth_date` can arrive as a string, a CBOR full-date or a Date. */
function birthDateValue(value: unknown): string | null {
  if (typeof value === 'string') return normalizeBirthDate(value);
  if (value instanceof DateOnly || value instanceof Date) {
    return normalizeBirthDate(value.toISOString());
  }
  return null;
}

function nameValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Decrypts and validates a wallet response, returning the verified identity.
 * Throws WalletVerificationError for anything it cannot fully verify.
 */
export async function verifyWalletResponse(options: {
  /** The browser's `credential.data`: the response object or its JSON. */
  response: string;
  /** The origin the request was bound to (from the sealed state, never the client). */
  origin: string;
  encryptionInfo: string;
  recipientJwk: string;
  /** Trusted mDL issuer (IACA) root certificates, DER. Empty means nothing is trusted. */
  trustedRoots: Uint8Array[];
  now?: Date;
}): Promise<WalletIdentity> {
  if (options.trustedRoots.length === 0) {
    throw new WalletVerificationError('No trusted issuer certificates are configured.');
  }

  try {
    const { deviceResponse } = await IsoMdocDcApi.verifyResponse(
      {
        response: options.response.trim().startsWith('{')
          ? (JSON.parse(options.response) as { response: string })
          : options.response,
        origin: options.origin,
        encryptionInfo: options.encryptionInfo,
        recipientKey: CoseKey.fromJwk(JSON.parse(options.recipientJwk) as Record<string, unknown>),
        trustedCertificates: [{ issuance: options.trustedRoots }],
        now: options.now,
        // Default callback: any FAILED check throws.
      },
      walletMdocContext,
    );

    const documents = deviceResponse.documents ?? [];
    if (documents.length !== 1 || documents[0].docType !== MDL_DOC_TYPE) {
      throw new WalletVerificationError('Expected exactly one mDL document.');
    }
    const claims = documents[0].issuerSigned.getPrettyClaims(MDL_NAMESPACE) ?? {};
    const givenName = nameValue(claims['given_name']);
    const familyName = nameValue(claims['family_name']);
    const birthDate = birthDateValue(claims['birth_date']);
    if (!givenName || !familyName || !birthDate) throw new WalletVerificationError('Missing required elements.');
    return { givenName, familyName, birthDate };
  } catch (err) {
    // Deliberately drop the library's message: it can echo response details.
    throw new WalletVerificationError(
      err instanceof WalletVerificationError ? err.message : 'The wallet response was not valid.',
    );
  }
}
