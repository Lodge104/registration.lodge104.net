import { describe, expect, it } from 'vitest';
import type { MembershipCard } from './membership-card';
import {
  buildApplePass,
  buildGoogleClass,
  buildGoogleObject,
  cardColors,
  googleLogoUri,
  googleObjectId,
  qrValue,
} from './wallet-pass';

const card = (over: Partial<MembershipCard> = {}): MembershipCard => ({
  bsaPersonId: 1234567,
  lodge: 'Occoneechee Lodge',
  memberName: 'Pat Scout',
  honor: 'Vigil Honor',
  chapter: 'Netami Lekhiket',
  expires: '2027-12-31',
  active: true,
  ...over,
});
const apple = {
  passTypeIdentifier: 'pass.net.lodge104.membership',
  teamIdentifier: 'ABCDE12345',
  webServiceURL: 'https://example.test/wallet/apple',
  authenticationToken: 'a'.repeat(32),
};
const google = { issuerId: '3388000000012345678', classSuffix: 'lodge104_membership' };

describe('card color by level', () => {
  const levels: [string | null, string, string, boolean][] = [
    ['Ordeal Honor', '#e31837', '#ffffff', false],
    ['Brotherhood Honor', '#d4af37', '#1f2933', true],
    ['Vigil Honor', '#c0c0c0', '#1f2933', true],
    [null, '#e31837', '#ffffff', false], // candidate / unknown level keeps the lodge red
  ];

  it.each(levels)('%s -> %s', (honor, background, text, darkEmblem) => {
    expect(cardColors(card({ honor }))).toEqual({ background, text, darkEmblem });
  });

  it('uses the dark emblem on light cards and the white one on red', () => {
    const url = 'https://registration.lodge104.net/wallet/emblem.png';
    expect(googleLogoUri(card({ honor: 'Vigil Honor' }), url)).toBe(
      'https://registration.lodge104.net/wallet/emblem-dark.png',
    );
    expect(googleLogoUri(card({ honor: 'Brotherhood Honor' }), url)).toContain('emblem-dark.png');
    expect(googleLogoUri(card({ honor: 'Ordeal Honor' }), url)).toBe(url);
    expect(googleLogoUri(card(), undefined)).toBeUndefined();
    const obj = buildGoogleObject(card({ honor: 'Vigil Honor' }), google, { logoUri: url });
    expect(obj.logo?.sourceUri.uri).toContain('emblem-dark.png');
  });

  it('colors both wallets the same way', () => {
    const gold = card({ honor: 'Brotherhood Honor' });
    expect(buildApplePass(gold, apple)).toMatchObject({
      backgroundColor: 'rgb(212, 175, 55)',
      foregroundColor: 'rgb(31, 41, 51)',
      labelColor: 'rgb(31, 41, 51)',
    });
    expect(buildGoogleObject(gold, google).hexBackgroundColor).toBe('#d4af37');
    expect(buildApplePass(card({ honor: 'Ordeal Honor' }), apple).backgroundColor).toBe(
      'rgb(227, 24, 55)',
    );
  });
});

describe('lodge location', () => {
  it('marks the lodge meeting place as relevant in both wallets', () => {
    const applePass = buildApplePass(card(), apple);
    expect(applePass.locations).toEqual([
      {
        latitude: 35.34884,
        longitude: -79.56676,
        relevantText: 'Occoneechee Lodge — 4637 Old Carthage Rd. Carthage, NC 28327',
      },
    ]);
    expect(buildGoogleObject(card(), google).merchantLocations).toEqual([
      { latitude: 35.34884, longitude: -79.56676 },
    ]);
  });
});

describe('QR code', () => {
  it('encodes the Scouting member ID in both wallets', () => {
    expect(qrValue(card())).toBe('1234567');
    expect(buildApplePass(card(), apple).barcodes[0]).toMatchObject({
      format: 'PKBarcodeFormatQR',
      message: '1234567',
    });
    expect(buildGoogleObject(card(), google).barcode).toMatchObject({
      type: 'QR_CODE',
      value: '1234567',
    });
  });
});

describe('Apple pass', () => {
  it('shows name, honor, chapter and expiry, with no signature', () => {
    const pass = buildApplePass(card(), apple);
    const labels = [
      ...pass.generic.primaryFields,
      ...pass.generic.secondaryFields,
      ...pass.generic.auxiliaryFields,
    ].map((f) => [f.key, f.value]);
    expect(labels).toEqual([
      ['name', 'Pat Scout'],
      ['honor', 'Vigil Honor'],
      ['chapter', 'Netami Lekhiket'],
      ['expires', '2027-12-31'],
    ]);
    expect(JSON.stringify(pass).toLowerCase()).not.toContain('signature');
  });

  it('uses one serial number per member and the web service for updates', () => {
    const pass = buildApplePass(card(), apple);
    expect(pass.serialNumber).toBe('1234567');
    expect(pass.webServiceURL).toBe(apple.webServiceURL);
    expect(pass.authenticationToken.length).toBeGreaterThanOrEqual(16);
  });

  it('voids an expired card instead of removing it', () => {
    expect(buildApplePass(card(), apple)).not.toHaveProperty('voided');
    expect(buildApplePass(card({ active: false }), apple)).toHaveProperty('voided', true);
  });

  it('omits fields that are unknown', () => {
    const pass = buildApplePass(card({ honor: null, chapter: null, expires: null }), apple);
    expect(pass.generic.secondaryFields).toEqual([]);
    expect(pass.generic.auxiliaryFields).toEqual([]);
    expect(pass).not.toHaveProperty('expirationDate');
  });
});

describe('Google pass', () => {
  it('builds one object per member on the shared class', () => {
    const object = buildGoogleObject(card(), google);
    expect(object.id).toBe(googleObjectId(google, card()));
    expect(object.id).toBe('3388000000012345678.member_1234567');
    expect(object.classId).toBe(buildGoogleClass(google).id);
    expect(object.header.defaultValue.value).toBe('Pat Scout');
  });

  it('marks an expired card EXPIRED, an active one ACTIVE', () => {
    expect(buildGoogleObject(card(), google).state).toBe('ACTIVE');
    expect(buildGoogleObject(card({ active: false }), google).state).toBe('EXPIRED');
  });

  it('lists honor, chapter and expiry, with no signature', () => {
    const object = buildGoogleObject(card(), google);
    expect(object.textModulesData.map((t) => t.id)).toEqual(['honor', 'chapter', 'expires']);
    expect(JSON.stringify(object).toLowerCase()).not.toContain('signature');
  });
});
