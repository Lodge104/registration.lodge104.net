import { type MembershipCard, cardHash } from '../registration-api/membership-card';

/**
 * Remembers, per member, a hash of the card we last gave out and when it last
 * changed. This is what makes updates idempotent: the stream fires for many
 * member_data changes that don't affect the card, and a push is sent only when
 * the hash really differs. It also gives Apple's "passes updated since" and
 * Last-Modified answers a consistent source of truth.
 */

export interface PassState {
  /** Hash of the card last issued/pushed to Apple devices. */
  hash: string;
  updatedAt: number;
  /** Hash of the card last written to Google Wallet (absent until it has been). */
  googleHash?: string;
  /** An Apple push for `hash` was requested but not yet delivered; retried until it is. */
  applePushPending?: boolean;
  /** Snapshot of the card last issued, so it can be voided if the source record is deleted. */
  card?: MembershipCard;
}

export interface PassStateStore {
  load(serialNumber: string): Promise<PassState | null>;
  /**
   * Records a new card version; resets `googleHash` so Google is brought up to date.
   * Conditional on `expectedUpdatedAt` (the revision the caller read; null when no
   * state existed): returns false, writing nothing, if another writer got there first,
   * so the caller must reload and recompute.
   */
  save(
    serialNumber: string,
    hash: string,
    updatedAt: number,
    opts: { expectedUpdatedAt: number | null; applePushPending?: boolean; card?: MembershipCard },
  ): Promise<boolean>;
  saveGoogleHash(serialNumber: string, hash: string): Promise<boolean>;
  /** Forgets that Google is current, so the next refresh patches it again. */
  clearGoogleHash(serialNumber: string): Promise<void>;
  /** Marks the Apple push for `hash` as delivered (no-op if the card has changed since). */
  clearApplePushPending(serialNumber: string, hash: string): Promise<void>;
  /** Stores the card snapshot for `hash` without touching sync flags (no-op if it changed since). */
  saveCardSnapshot(serialNumber: string, hash: string, card: MembershipCard): Promise<void>;
}

export type SyncOutcome =
  /** First time this card was issued: remembered, nothing to push. */
  | { kind: 'created'; updatedAt: number }
  | { kind: 'unchanged'; updatedAt: number }
  /** The card differs from what was last issued: devices should be told. */
  | { kind: 'changed'; updatedAt: number };

/**
 * Next change cursor for a pass, in milliseconds but always a whole second, and
 * strictly greater than the previous value. Whole seconds matter because the
 * HTTP Last-Modified / If-Modified-Since validator only has one-second
 * resolution: every revision must land in a different second to be distinguishable.
 */
export function nextRevision(previous: number | undefined, now: Date): number {
  const wholeSecond = Math.floor(now.getTime() / 1000) * 1000;
  return Math.max(wholeSecond, Math.floor((previous ?? 0) / 1000) * 1000 + 1000);
}

/** Attempts at a conditional state write before giving up (each reloads the latest state). */
export const MAX_STATE_WRITE_ATTEMPTS = 5;

export async function syncPassState(
  card: MembershipCard,
  store: PassStateStore,
  now: Date,
): Promise<SyncOutcome> {
  const serial = String(card.bsaPersonId);
  const hash = cardHash(card);
  for (let attempt = 0; attempt < MAX_STATE_WRITE_ATTEMPTS; attempt++) {
    const previous = await store.load(serial);
    if (previous?.hash === hash) return { kind: 'unchanged', updatedAt: previous.updatedAt };

    const updatedAt = nextRevision(previous?.updatedAt, now);
    // A download only delivers the card to the downloader. If a card already existed,
    // other Apple devices still hold the old one, so flag a push for the updater.
    const written = await store.save(serial, hash, updatedAt, {
      expectedUpdatedAt: previous?.updatedAt ?? null,
      applePushPending: previous !== null,
      card,
    });
    if (written) return { kind: previous ? 'changed' : 'created', updatedAt };
    // Another writer changed the state first: reload and recompute from it.
  }
  throw new Error('Pass state kept changing concurrently');
}
