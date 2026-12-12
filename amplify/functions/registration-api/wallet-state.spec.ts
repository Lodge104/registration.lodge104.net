import { describe, expect, it } from 'vitest';
import { openWalletState, sealWalletState, type WalletState } from './wallet-state';

const KEY = Buffer.alloc(32, 7);
const NOW = new Date('2026-06-15T12:00:00Z');
const STATE: WalletState = {
  k: '{"d":"secret"}',
  e: 'enc',
  o: 'https://x.test',
  p: 'APPLE',
  t: NOW.getTime(),
};

describe('wallet-state', () => {
  it('round-trips', () => {
    expect(openWalletState(sealWalletState(STATE, KEY), KEY, NOW)).toEqual(STATE);
  });

  it('never exposes the private key in the token', () => {
    const token = sealWalletState(STATE, KEY);
    expect(Buffer.from(token, 'base64url').toString('latin1')).not.toContain('secret');
  });

  it('rejects a different key, tampering, junk and wrong shapes', () => {
    const token = sealWalletState(STATE, KEY);
    expect(openWalletState(token, Buffer.alloc(32, 8), NOW)).toBeNull();
    expect(openWalletState(token.slice(0, -2) + 'AA', KEY, NOW)).toBeNull();
    expect(openWalletState('junk', KEY, NOW)).toBeNull();
    expect(openWalletState('', KEY, NOW)).toBeNull();
    expect(openWalletState(undefined, KEY, NOW)).toBeNull();
  });

  it('expires after the TTL and rejects future-dated tokens', () => {
    const token = sealWalletState(STATE, KEY);
    expect(openWalletState(token, KEY, new Date(NOW.getTime() + 4 * 60_000))).not.toBeNull();
    expect(openWalletState(token, KEY, new Date(NOW.getTime() + 6 * 60_000))).toBeNull();
    const future = sealWalletState({ ...STATE, t: NOW.getTime() + 10 * 60_000 }, KEY);
    expect(openWalletState(future, KEY, NOW)).toBeNull();
  });

  it('throws on a short key (configuration error)', () => {
    expect(() => sealWalletState(STATE, Buffer.alloc(8))).toThrow();
  });
});
