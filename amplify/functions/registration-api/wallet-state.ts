import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Stateless wallet-request state.
 *
 * `createWalletRequest` makes a fresh P-256 key for the wallet to encrypt its
 * response to. The server keeps nothing between the two calls, so the private
 * key and the request parameters travel with the browser as an opaque,
 * AES-256-GCM sealed token that only this API (holding `request-state-key`)
 * can open. The token expires after a few minutes.
 *
 * Format: `base64url(iv(12) | tag(16) | ciphertext)`.
 */

export const WALLET_STATE_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_MS = 60_000;
const MIN_KEY_BYTES = 32;

export interface WalletState {
  /** Ephemeral private key as a JWK JSON string (P-256, includes `d`). */
  k: string;
  /** `encryptionInfo` exactly as sent to the wallet, base64url. */
  e: string;
  /** Origin the request was bound to. */
  o: string;
  /** Platform the request was built for. */
  p: string;
  /** Issued-at, epoch ms. */
  t: number;
}

function deriveKey(key: Buffer): Buffer {
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(`Wallet state key must be at least ${MIN_KEY_BYTES} bytes`);
  }
  // Domain-separate from any other use of the same secret.
  return createHash('sha256').update('wallet-id-state:').update(key).digest();
}

export function sealWalletState(state: WalletState, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(key), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

/** The state if the token is authentic and unexpired, otherwise null. */
export function openWalletState(
  token: string | null | undefined,
  key: Buffer,
  now: Date,
  ttlMs = WALLET_STATE_TTL_MS,
): WalletState | null {
  const derived = deriveKey(key); // a bad key is a configuration error, not a bad token
  try {
    const raw = Buffer.from(token ?? '', 'base64url');
    if (raw.length < 12 + 16 + 1) return null;
    const decipher = createDecipheriv('aes-256-gcm', derived, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    const state = JSON.parse(plain.toString('utf8')) as Partial<WalletState>;
    if (
      typeof state.k !== 'string' ||
      typeof state.e !== 'string' ||
      typeof state.o !== 'string' ||
      typeof state.p !== 'string' ||
      typeof state.t !== 'number'
    ) {
      return null;
    }
    if (now.getTime() - state.t > ttlMs || state.t > now.getTime() + CLOCK_SKEW_MS) return null;
    return state as WalletState;
  } catch {
    return null;
  }
}
