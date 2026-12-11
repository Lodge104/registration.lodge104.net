import { describe, expect, it } from 'vitest';
import { buildMembershipCard, cardChanged, honorLabel } from './membership-card';

const dec = new Date('2026-12-11T17:00:00Z'); // dues year 2027 is required from Nov 1
const jun = new Date('2026-06-15T16:00:00Z');
const record = (over = {}) => ({
  BsaPersonId: 1,
  DuesYear: 2027,
  FirstName: 'Pat',
  LastName: 'Scout',
  Level: 'Vigil',
  Chapter: 'Netami Lekhiket',
  ...over,
});

describe('buildMembershipCard', () => {
  it('builds the card shown on the printable membership card', () => {
    expect(buildMembershipCard([record()], dec)).toEqual({
      bsaPersonId: 1,
      lodge: 'Occoneechee Lodge',
      memberName: 'Pat Scout',
      honor: 'Vigil Honor',
      chapter: 'Netami Lekhiket',
      expires: '2027-12-31',
      active: true,
    });
  });

  it('uses the newest dues year when a member has several items', () => {
    const card = buildMembershipCard(
      [record({ DuesYear: 2025, Level: 'Ordeal' }), record({ DuesYear: 2027 })],
      dec,
    );
    expect(card?.expires).toBe('2027-12-31');
    expect(card?.honor).toBe('Vigil Honor');
  });

  it('stays active through the last day dues cover, then expires', () => {
    // Paid for 2026: still valid in the Nov-Dec renewal window, even though 2027 dues are due.
    expect(buildMembershipCard([record({ DuesYear: 2026 })], dec)?.active).toBe(true);
    expect(
      buildMembershipCard([record({ DuesYear: 2026 })], new Date('2026-12-31T23:30:00-05:00'))
        ?.active,
    ).toBe(true);
    expect(
      buildMembershipCard([record({ DuesYear: 2026 })], new Date('2027-01-01T00:30:00-05:00'))
        ?.active,
    ).toBe(false);
    expect(buildMembershipCard([record({ DuesYear: 2025 })], jun)?.active).toBe(false);
  });

  it('never guesses a missing honor, chapter or dues year', () => {
    const card = buildMembershipCard(
      [record({ Level: 'Candidate', Chapter: ' ', DuesYear: undefined })],
      dec,
    );
    expect(card).toMatchObject({ honor: null, chapter: null, expires: null, active: false });
  });

  it('returns null for no records or no name', () => {
    expect(buildMembershipCard([], dec)).toBeNull();
    expect(buildMembershipCard([record({ FirstName: '', LastName: null })], dec)).toBeNull();
  });
});

describe('honorLabel', () => {
  it('maps each honor case-insensitively', () => {
    expect(honorLabel('Ordeal')).toBe('Ordeal Honor');
    expect(honorLabel(' brotherhood ')).toBe('Brotherhood Honor');
    expect(honorLabel('VIGIL')).toBe('Vigil Honor');
    expect(honorLabel('Non-Member')).toBeNull();
    expect(honorLabel(undefined)).toBeNull();
  });
});

describe('cardChanged', () => {
  it('detects a dues renewal, a level change, or a card appearing', () => {
    const before = buildMembershipCard([record({ DuesYear: 2026 })], jun);
    const renewed = buildMembershipCard([record({ DuesYear: 2027 })], jun);
    expect(cardChanged(before, renewed)).toBe(true);
    expect(cardChanged(renewed, buildMembershipCard([record({ DuesYear: 2027 })], jun))).toBe(
      false,
    );
    expect(cardChanged(null, renewed)).toBe(true);
  });
});
