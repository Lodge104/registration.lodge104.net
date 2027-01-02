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

/** The lodge's meeting place, shown as a relevant location on both wallet passes. */
export const LODGE_LOCATION = {
  latitude: 35.34884,
  longitude: -79.56676,
  address: '4637 Old Carthage Rd. Carthage, NC 28327',
} as const;

export interface CardColors {
  /** Pass background, as `#rrggbb`. */
  background: string;
  /** Text and label color, as `#rrggbb`. */
  text: string;
  /** The card is light, so it needs the dark emblem instead of the white one. */
  darkEmblem: boolean;
}

const WHITE = '#ffffff';
const DARK = '#1f2933';

/**
 * The card's colors by level: Ordeal red (the lodge's `#e31837`), Brotherhood
 * gold, Vigil silver. Gold and silver are light, so they use dark text and the
 * dark emblem. Candidates and unknown levels keep the lodge red.
 */
export function cardColors(card: MembershipCard): CardColors {
  const level = (card.honor ?? '').split(' ')[0].toLowerCase();
  if (level === 'brotherhood') return { background: '#d4af37', text: DARK, darkEmblem: true };
  if (level === 'vigil') return { background: '#c0c0c0', text: DARK, darkEmblem: true };
  return { background: '#e31837', text: WHITE, darkEmblem: false };
}

/**
 * The Google Wallet logo URL for `card`: the white emblem on the red card, or
 * the dark one (`emblem-dark.png` beside it) on gold and silver cards.
 */
export function googleLogoUri(card: MembershipCard, logoUri: string | undefined) {
  if (!logoUri) return undefined;
  return cardColors(card).darkEmblem ? logoUri.replace(/emblem\.png$/, 'emblem-dark.png') : logoUri;
}

/** `#rrggbb` -> `rgb(r, g, b)`, the form Apple's pass.json uses. */
function rgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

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
  const colors = cardColors(card);
  return {
    formatVersion: 1 as const,
    passTypeIdentifier: config.passTypeIdentifier,
    teamIdentifier: config.teamIdentifier,
    // One pass per member; re-adding the card replaces it instead of duplicating.
    serialNumber: String(card.bsaPersonId),
    organizationName: card.lodge,
    description: `${card.lodge} membership card`,
    logoText: card.lodge,
    foregroundColor: rgb(colors.text),
    labelColor: rgb(colors.text),
    backgroundColor: rgb(colors.background),
    // Wallet surfaces the pass when a member is near the lodge's meeting place.
    locations: [
      {
        latitude: LODGE_LOCATION.latitude,
        longitude: LODGE_LOCATION.longitude,
        relevantText: `${card.lodge} — ${LODGE_LOCATION.address}`,
      },
    ],
    webServiceURL: config.webServiceURL,
    authenticationToken: config.authenticationToken,
    // An expired card is voided rather than removed, so it shows as expired.
    ...(card.active ? {} : { voided: true }),
    ...(card.expires ? { expirationDate: `${card.expires}T23:59:59-05:00` } : {}),
    barcodes: [
      {
        format: 'PKBarcodeFormatQR' as const,
        message: qrValue(card),
        messageEncoding: 'iso-8859-1' as const,
        altText: qrValue(card),
      },
    ],
    generic: {
      primaryFields: [field('name', 'MEMBER', card.memberName)],
      secondaryFields: [
        ...(card.honor ? [field('honor', 'LEVEL', card.honor)] : []),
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

/**
 * The shared class (the pass "template"). Created on first save through the
 * save-link JWT, so it needs nothing beyond its id.
 */
export function buildGoogleClass(config: GoogleWalletConfig) {
  return { id: googleClassId(config) };
}

export function buildGoogleObject(
  card: MembershipCard,
  config: GoogleWalletConfig,
  options: { logoUri?: string } = {},
) {
  const text = (id: string, header: string, body: string) => ({ id, header, body });
  return {
    id: googleObjectId(config, card),
    classId: googleClassId(config),
    // EXPIRED greys the card out in the wallet instead of deleting it.
    state: card.active ? 'ACTIVE' : 'EXPIRED',
    cardTitle: { defaultValue: { language: 'en-US', value: card.lodge } },
    header: { defaultValue: { language: 'en-US', value: card.memberName } },
    subheader: { defaultValue: { language: 'en-US', value: 'Membership Card' } },
    hexBackgroundColor: cardColors(card).background,
    // Google Wallet notifies the member when they're near a merchant location.
    merchantLocations: [{ latitude: LODGE_LOCATION.latitude, longitude: LODGE_LOCATION.longitude }],
    ...(options.logoUri
      ? {
          logo: {
            sourceUri: { uri: googleLogoUri(card, options.logoUri) },
            contentDescription: { defaultValue: { language: 'en-US', value: card.lodge } },
          },
        }
      : {}),
    barcode: { type: 'QR_CODE', value: qrValue(card), alternateText: qrValue(card) },
    textModulesData: [
      ...(card.honor ? [text('honor', 'Level', card.honor)] : []),
      ...(card.chapter ? [text('chapter', 'Chapter', card.chapter)] : []),
      ...(card.expires ? [text('expires', 'Expires', card.expires)] : []),
    ],
    ...(card.expires
      ? { validTimeInterval: { end: { date: `${card.expires}T23:59:59-05:00` } } }
      : {}),
  };
}
