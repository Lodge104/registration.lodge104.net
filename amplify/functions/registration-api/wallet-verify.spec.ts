import { describe, expect, it } from 'vitest';
import {
  familyNameCandidates,
  givenNameCandidates,
  isWalletEnabled,
  isWalletProvider,
  normalizeBirthDate,
} from './wallet-verify';

describe('wallet-verify', () => {
  it('normalizes birth dates and rejects invalid ones', () => {
    expect(normalizeBirthDate('2001-02-03')).toBe('2001-02-03');
    expect(normalizeBirthDate('2001-02-03T00:00:00Z')).toBe('2001-02-03');
    expect(normalizeBirthDate('2001-02-30')).toBeNull();
    expect(normalizeBirthDate('02/03/2001')).toBeNull();
    expect(normalizeBirthDate(undefined)).toBeNull();
  });

  it('offers first-name candidates without middle names or diacritics', () => {
    expect(givenNameCandidates('José Luis')).toEqual(['José Luis', 'José', 'Jose Luis', 'Jose']);
    expect(givenNameCandidates('  ')).toEqual([]);
  });

  it('strips generational suffixes from family names', () => {
    expect(familyNameCandidates('Smith Jr.')).toEqual(['Smith Jr.', 'Smith']);
    expect(familyNameCandidates('Núñez')).toEqual(['Núñez', 'Nunez']);
  });

  it('validates providers and the feature flag', () => {
    expect(isWalletProvider('APPLE')).toBe(true);
    expect(isWalletProvider('GOOGLE')).toBe(true);
    expect(isWalletProvider('SAMSUNG')).toBe(true);
    expect(isWalletProvider('OTHER')).toBe(false);
    expect(isWalletProvider('other')).toBe(false);
    const flags = { APPLE: 'true', GOOGLE: 'false', SAMSUNG: undefined };
    expect(isWalletEnabled('APPLE', flags)).toBe(true);
    expect(isWalletEnabled('GOOGLE', flags)).toBe(false);
    expect(isWalletEnabled('SAMSUNG', flags)).toBe(false);
  });
});
