import { signLookupToken, verifyLookupToken } from './lookup-token';

/**
 * Short-lived, signed links that start a wallet download from the dashboard.
 * The dashboard never puts the lookup token in a URL; instead the API issues
 * these single-purpose tokens (a different signing key, 5 minute lifetime) and
 * the wallet service verifies them before serving a pass for that member.
 */
export const WALLET_LINK_TTL_MS = 5 * 60 * 1000;

export type WalletKind = 'apple' | 'google';

/** Token for one member's `kind` download; the kind is bound into the signature. */
export function signWalletLink(
  kind: WalletKind,
  bsaPersonId: number,
  now: Date,
  key: Buffer,
): string {
  return signLookupToken(bsaPersonId, now, derive(kind, key));
}

/** The member ID a valid, unexpired link was issued for, or null. */
export function verifyWalletLink(
  kind: WalletKind,
  token: string | null | undefined,
  now: Date,
  key: Buffer,
): number | null {
  return verifyLookupToken(token, now, derive(kind, key), WALLET_LINK_TTL_MS);
}

/** A per-kind key, so an Apple link can't be replayed for Google or vice versa. */
function derive(kind: WalletKind, key: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`wallet-link:${kind}:`), key]);
}
