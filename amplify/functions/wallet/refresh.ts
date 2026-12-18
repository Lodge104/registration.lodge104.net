import { type MembershipCard, cardHash } from '../registration-api/membership-card';
import { MAX_STATE_WRITE_ATTEMPTS, type PassStateStore, nextRevision } from './state';

/**
 * Brings every issued pass in line with the member's current data and tells
 * the wallets about real changes. Run for stream changes (a member paid dues,
 * changed chapter or honor) and by a daily sweep (a card expires on its date
 * without any data changing).
 *
 * A pass is only tracked once someone has downloaded it (its STATE item
 * exists), so members who never added a card cost nothing.
 *
 * Apple and Google are tracked separately: Apple's state must be saved before
 * pushing (a device asks "what changed since?" after the push and the answer
 * comes from that record), while Google's patch records success only after it
 * works, so a failed Google call is retried on the next change or sweep.
 */

export type RefreshOutcome = 'not-issued' | 'no-record' | 'unchanged' | 'updated';

export interface RefreshDeps {
  state: PassStateStore;
  loadCard: (bsaPersonId: number, now: Date) => Promise<MembershipCard | null>;
  /** Tell Apple devices holding the pass to refresh. */
  pushApple: (serialNumber: string) => Promise<void>;
  /** Patch the saved Google Wallet object; 'not-saved' if the member never saved one. */
  updateGoogle: (card: MembershipCard, now: Date) => Promise<'updated' | 'not-saved' | void>;
  log: (message: string, detail?: unknown) => void;
}

export async function refreshMember(
  bsaPersonId: number,
  deps: RefreshDeps,
  now: Date,
  attempt = 0,
): Promise<RefreshOutcome> {
  const serial = String(bsaPersonId);
  const previous = await deps.state.load(serial);
  if (!previous) return 'not-issued';

  // A deleted record voids the card we issued (name etc. come from the snapshot).
  // Without a snapshot (state saved before snapshots existed) there is nothing to show.
  const loaded = await deps.loadCard(bsaPersonId, now);
  const card = loaded ?? (previous.card ? { ...previous.card, active: false } : null);
  if (!card) return 'no-record';

  const hash = cardHash(card);
  // Passes issued before snapshots existed get one now, so a later deletion can void them.
  if (loaded && !previous.card && previous.hash === hash) {
    await deps.state.saveCardSnapshot(serial, hash, loaded);
  }
  const appleStale = hash !== previous.hash || previous.applePushPending === true;
  const googleStale = previous.googleHash !== hash;
  if (!appleStale && !googleStale) return 'unchanged';

  const failed = (what: string, reason: unknown) =>
    deps.log(`wallet-${what}-failed`, reason instanceof Error ? reason.message : String(reason));

  if (appleStale) {
    // Record the new version first (devices ask "what changed since?" after the
    // push), flagged as pending so a failed push is retried on the next refresh.
    if (hash !== previous.hash) {
      const written = await deps.state.save(serial, hash, nextRevision(previous.updatedAt, now), {
        expectedUpdatedAt: previous.updatedAt,
        applePushPending: true,
        card,
      });
      if (!written) {
        // Another writer (a download, or a concurrent refresh) changed the state after
        // we read it: start over from the latest state instead of overwriting it.
        if (attempt + 1 >= MAX_STATE_WRITE_ATTEMPTS) {
          throw new Error('Pass state kept changing concurrently');
        }
        return refreshMember(bsaPersonId, deps, now, attempt + 1);
      }
    }
    try {
      await deps.pushApple(serial);
      await deps.state.clearApplePushPending(serial, hash);
    } catch (err) {
      failed('apple-push', err);
    }
  }
  if (googleStale) {
    try {
      const result = await deps.updateGoogle(card, now);
      // Acknowledge only a real update: if no object exists yet, a JWT issued earlier
      // could still be saved later with old data, so keep checking on later sweeps.
      if (result !== 'not-saved') {
        const current = await deps.state.saveGoogleHash(serial, hash);
        // The card changed while we were patching, so another refresh may have patched a
        // newer version and recorded it; our slower, older PATCH could have landed after
        // it. Forget the acknowledgement so a later refresh repairs the Google object.
        if (!current) await deps.state.clearGoogleHash(serial);
      }
    } catch (err) {
      failed('google-update', err);
    }
  }
  return 'updated';
}
