import { createHmac, timingSafeEqual } from 'node:crypto';
import { PKPass } from 'passkit-generator';
import type { MembershipCard } from '../registration-api/membership-card';
import { type ApplePassConfig, buildApplePass, cardColors } from '../registration-api/wallet-pass';
import type { AppleCredentials } from './credentials';
import { PASS_IMAGES, PASS_LOGOS_DARK } from './pass-images.generated';

/**
 * Apple Wallet: signed .pkpass files and the per-pass authentication tokens
 * that devices send back to the PassKit web service.
 */

/**
 * The token embedded in a pass (`authenticationToken`). Derived from the
 * member's serial number with an HMAC, so nothing has to be stored and only
 * a pass this site issued authenticates. Apple requires 16+ characters.
 */
export function applePassToken(serialNumber: string, authKey: Buffer): string {
  return createHmac('sha256', authKey).update(`apple-pass:${serialNumber}`).digest('hex');
}

/** Checks an `Authorization: ApplePass <token>` header for `serialNumber`. */
export function verifyApplePassAuth(
  header: string | undefined,
  serialNumber: string,
  authKey: Buffer,
): boolean {
  const m = /^ApplePass\s+([0-9a-f]{64})$/i.exec(header ?? '');
  if (!m) return false;
  const expected = Buffer.from(applePassToken(serialNumber, authKey), 'hex');
  const actual = Buffer.from(m[1], 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Builds and signs the .pkpass for `card`. */
export function signApplePass(
  card: MembershipCard,
  creds: AppleCredentials,
  webServiceURL: string,
  updatedAt: Date,
): Buffer {
  const serial = String(card.bsaPersonId);
  const config: ApplePassConfig = {
    passTypeIdentifier: creds.passTypeIdentifier,
    teamIdentifier: creds.teamIdentifier,
    webServiceURL,
    authenticationToken: applePassToken(serial, creds.authKey),
  };
  const def = buildApplePass(card, config);
  const { generic, barcodes, ...props } = def;

  const pass = new PKPass(
    // Light (gold/silver) cards get the dark emblem for their logo.
    { ...PASS_IMAGES, ...(cardColors(card).darkEmblem ? PASS_LOGOS_DARK : {}) },
    {
      wwdr: creds.wwdr,
      signerCert: creds.signerCert,
      signerKey: creds.signerKey,
    },
    props,
  );
  pass.type = 'generic';
  pass.primaryFields.push(...generic.primaryFields);
  pass.secondaryFields.push(...generic.secondaryFields);
  pass.auxiliaryFields.push(...generic.auxiliaryFields);
  pass.setBarcodes(...barcodes);
  // Wallet shows "updated" text from this; keep it stable per change.
  void updatedAt;
  return pass.getAsBuffer();
}
