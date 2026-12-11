import type { MembershipCard } from './membership-card';

/**
 * Pass definitions for the membership card in each wallet. Pure builders: no
 * signing, no network, no credentials, so the exact content of a pass is
 * unit-tested. Signing (Apple) and the Google API calls live elsewhere.
 *
 * Both passes show the same fields and carry the Scouting member ID as a QR
 * code. There is no signature line on the wallet card.
 */

/** The text encoded in the QR code: the member's Scouting ID. */
export function qrValue(card: MembershipCard): string {
  return String(card.bsaPersonId);
}

/** OA red, matching the site's accent color (`#E31837`). */
const BRAND_RED = 'rgb(227, 24, 55)';

// ---------------------------------------------------------------------------
// Apple Wallet (pass.json)
// ---------------------------------------------------------------------------

export interface ApplePassConfig {
  passTypeIdentifier: string;
  teamIdentifier: string;
  /** Base URL of the PassKit web service, e.g. https://…/wallet/apple (no trailing slash). */
  webServiceURL: string;
  /** Per-pass token Apple sends back as `Authorization: ApplePass <token>` (min 16 chars). */
  authenticationToken: string;
}

export function buildApplePass(card: MembershipCard, config: ApplePassConfig) {
  const field = (key: string, label: string, value: string) => ({ key, label, value });
  return {
    formatVersion: 1,
    passTypeIdentifier: config.passTypeIdentifier,
    teamIdentifier: config.teamIdentifier,
    // One pass per member; re-adding the card replaces it instead of duplicating.
    serialNumber: String(card.bsaPersonId),
    organizationName: card.lodge,
    description: `${card.lodge} membership card`,
    logoText: card.lodge,
    foregroundColor: 'rgb(255, 255, 255)',
    labelColor: 'rgb(255, 255, 255)',
    backgroundColor: BRAND_RED,
    webServiceURL: config.webServiceURL,
    authenticationToken: config.authenticationToken,
    // An expired card is voided rather than removed, so it shows as expired.
    ...(card.active ? {} : { voided: true }),
    ...(card.expires ? { expirationDate: `${card.expires}T23:59:59-05:00` } : {}),
    barcodes: [
      {
        format: 'PKBarcodeFormatQR',
        message: qrValue(card),
        messageEncoding: 'iso-8859-1',
        altText: qrValue(card),
      },
    ],
    generic: {
      primaryFields: [field('name', 'MEMBER', card.memberName)],
      secondaryFields: [
        ...(card.honor ? [field('honor', 'HONOR', card.honor)] : []),
        ...(card.chapter ? [field('chapter', 'CHAPTER', card.chapter)] : []),
      ],
      auxiliaryFields: card.expires ? [field('expires', 'EXPIRES', card.expires)] : [],
    },
  };
}

// ---------------------------------------------------------------------------
// Google Wallet (generic class + object)
// ---------------------------------------------------------------------------

export interface GoogleWalletConfig {
  issuerId: string;
  /** Suffix of the shared class, e.g. "lodge104_membership". */
  classSuffix: string;
}

export const googleClassId = (config: GoogleWalletConfig) =>
  `${config.issuerId}.${config.classSuffix}`;

/** Object ids are `<issuerId>.<suffix>`; one object per member. */
export const googleObjectId = (config: GoogleWalletConfig, card: MembershipCard) =>
  `${config.issuerId}.member_${card.bsaPersonId}`;

/** The shared class (the pass "template"). Created once, then reused. */
export function buildGoogleClass(config: GoogleWalletConfig) {
  return {
    id: googleClassId(config),
    // Google requires some of these on a class; they apply to every card.
    classTemplateInfo: {
      cardTemplateOverride: {
        cardRowTemplateInfos: [
          {
            twoItems: {
              startItem: {
                firstValue: { fields: [{ fieldPath: "object.textModulesData['honor']" }] },
              },
              endItem: {
                firstValue: { fields: [{ fieldPath: "object.textModulesData['chapter']" }] },
              },
            },
          },
        ],
      },
    },
  };
}

export function buildGoogleObject(card: MembershipCard, config: GoogleWalletConfig) {
  const text = (id: string, header: string, body: string) => ({ id, header, body });
  return {
    id: googleObjectId(config, card),
    classId: googleClassId(config),
    // EXPIRED greys the card out in the wallet instead of deleting it.
    state: card.active ? 'ACTIVE' : 'EXPIRED',
    cardTitle: { defaultValue: { language: 'en-US', value: card.lodge } },
    header: { defaultValue: { language: 'en-US', value: card.memberName } },
    subheader: { defaultValue: { language: 'en-US', value: 'Membership Card' } },
    hexBackgroundColor: '#e31837',
    barcode: { type: 'QR_CODE', value: qrValue(card), alternateText: qrValue(card) },
    textModulesData: [
      ...(card.honor ? [text('honor', 'Honor', card.honor)] : []),
      ...(card.chapter ? [text('chapter', 'Chapter', card.chapter)] : []),
      ...(card.expires ? [text('expires', 'Expires', card.expires)] : []),
    ],
    ...(card.expires
      ? { validTimeInterval: { end: { date: `${card.expires}T23:59:59-05:00` } } }
      : {}),
  };
}
