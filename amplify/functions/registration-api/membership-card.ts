import { DEFAULT_LODGE_TIMEZONE, duesStatus } from './lodge-date';

/**
 * What goes on a membership card, derived from lodge104-member_data. Pure
 * functions with no I/O, shared by the Apple Wallet and Google Wallet passes
 * and by the update pusher, so every surface shows the same card and a change
 * is detected by comparing two cards (see cardChanged).
 *
 * Mirrors the printable card on members.oa-scouting.org/membership-card:
 * lodge, member name, honor, chapter and an expiration date.
 */

export const LODGE_NAME = 'Occoneechee Lodge';

/** The member_data fields a card needs (one item per dues year). */
export interface CardRecord {
  BsaPersonId: number;
  DuesYear?: number;
  FirstName?: string | null;
  LastName?: string | null;
  Level?: string | null;
  Chapter?: string | null;
}

export interface MembershipCard {
  /** Stable per member; identifies the pass in both wallets. */
  bsaPersonId: number;
  lodge: string;
  memberName: string;
  /** e.g. "Vigil Honor", or null when the level is unknown (never guessed). */
  honor: string | null;
  chapter: string | null;
  /** Last day dues cover, as YYYY-MM-DD (December 31 of the latest DuesYear). */
  expires: string | null;
  /** Dues cover the current dues year. Expired cards are voided, not deleted. */
  active: boolean;
}

const HONORS: Record<string, string> = {
  ordeal: 'Ordeal Honor',
  brotherhood: 'Brotherhood Honor',
  vigil: 'Vigil Honor',
};

/** "Vigil" -> "Vigil Honor". Candidates and unknown levels have no honor. */
export function honorLabel(level: string | null | undefined): string | null {
  return HONORS[(level ?? '').trim().toLowerCase()] ?? null;
}

/**
 * The card for a person, from any of their dues-year items. Returns null when
 * the record has no usable name, since a nameless card is never useful.
 */
export function buildMembershipCard(
  records: readonly CardRecord[],
  now: Date,
  timeZone = DEFAULT_LODGE_TIMEZONE,
): MembershipCard | null {
  if (records.length === 0) return null;
  // PortalAccount-style fields can differ per item; the newest dues year wins.
  const latest = records.reduce((a, b) => ((b.DuesYear ?? 0) > (a.DuesYear ?? 0) ? b : a));
  const memberName = [latest.FirstName, latest.LastName]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join(' ');
  if (!memberName) return null;

  const year = Number(latest.DuesYear) || 0;
  return {
    bsaPersonId: latest.BsaPersonId,
    lodge: LODGE_NAME,
    memberName,
    honor: honorLabel(latest.Level),
    chapter: (latest.Chapter ?? '').trim() || null,
    expires: year > 0 ? `${year}-12-31` : null,
    active: duesStatus(latest, now, timeZone).current,
  };
}

/** Whether a wallet pass needs pushing: any displayed field differs. */
export function cardChanged(before: MembershipCard | null, after: MembershipCard | null): boolean {
  return JSON.stringify(before) !== JSON.stringify(after);
}
