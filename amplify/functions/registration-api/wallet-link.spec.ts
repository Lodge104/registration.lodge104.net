import { describe, expect, it } from 'vitest';
import { WALLET_LINK_TTL_MS, signWalletLink, verifyWalletLink } from './wallet-link';

const key = Buffer.from('k'.repeat(48));
const now = new Date('2026-12-11T18:00:00Z');

describe('wallet links', () => {
  it('round-trips the member ID for the right wallet', () => {
    const token = signWalletLink('apple', 1234567, now, key);
    expect(verifyWalletLink('apple', token, now, key)).toBe(1234567);
  });

  it("can't be replayed for the other wallet", () => {
    const token = signWalletLink('apple', 1234567, now, key);
    expect(verifyWalletLink('google', token, now, key)).toBeNull();
  });

  it('expires after five minutes', () => {
    const token = signWalletLink('google', 1, now, key);
    const later = (ms: number) => new Date(now.getTime() + ms);
    expect(verifyWalletLink('google', token, later(WALLET_LINK_TTL_MS - 1000), key)).toBe(1);
    expect(verifyWalletLink('google', token, later(WALLET_LINK_TTL_MS + 1000), key)).toBeNull();
  });

  it('rejects a different key and garbage', () => {
    const token = signWalletLink('apple', 1, now, key);
    expect(verifyWalletLink('apple', token, now, Buffer.from('z'.repeat(48)))).toBeNull();
    expect(verifyWalletLink('apple', 'nope', now, key)).toBeNull();
    expect(verifyWalletLink('apple', undefined, now, key)).toBeNull();
  });
});
