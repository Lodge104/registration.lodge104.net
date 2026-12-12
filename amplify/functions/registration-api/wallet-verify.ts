/**
 * Wallet mobile-ID (mDL) verification for the start page.
 *
 * Flow: createWalletRequest -> browser calls navigator.credentials.get with
 * the `org-iso-mdoc` protocol -> verifyWalletCredential decrypts and validates
 * the DeviceResponse, then feeds the verified name + birth date into the normal
 * lookup path.
 *
 * STATUS: the request builder and mdoc validation need the Apple/Google
 * onboarding and a vetted mdoc library (see issue #2). Until then
 * `verifyWalletResponse` FAILS CLOSED: it never returns an identity it has not
 * cryptographically verified. The feature is also gated by WALLET_ID_ENABLED.
 */

/** Client platform hint; only selects the request shape (Apple needs reader auth). */
export type WalletProvider = 'APPLE' | 'OTHER';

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
  return value === 'APPLE' || value === 'OTHER';
}

export function isWalletIdEnabled(flag: string | undefined): boolean {
  return flag === 'true';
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

/**
 * Decrypts and validates a wallet DeviceResponse. Not implemented yet, so it
 * always rejects rather than trusting unverified data.
 */
export async function verifyWalletResponse(
  _provider: WalletProvider,
  _nonce: string,
  _response: string,
): Promise<WalletIdentity> {
  throw new WalletVerificationError('Wallet verification is not available yet.');
}
