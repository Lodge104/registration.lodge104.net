/**
 * The daily re-check of every issued pass (a card expires on its date without
 * any record changing), made to finish no matter how many passes there are.
 *
 * One Lambda invocation has a fixed time limit and a single slow member (a
 * Google token request can take 10 seconds to time out) would eat into it, so
 * the sweep is resumable instead of all-or-nothing:
 *   - the schedule fires every hour, but a sweep only runs for the current
 *     "sweep day" (which starts shortly after midnight lodge time);
 *   - members are scanned a page at a time and refreshed with bounded
 *     concurrency;
 *   - after each fully processed page the position is saved as a checkpoint;
 *   - when time runs short the invocation stops cleanly, and the next hourly
 *     run continues from the checkpoint rather than rescanning from the start;
 *   - once a day's sweep is done, later runs that day do almost nothing.
 *
 * Refreshing a member is idempotent, so redoing a partly processed page is safe.
 */

export interface SweepCheckpoint {
  /** The sweep day this progress belongs to (YYYY-MM-DD). */
  day: string;
  /** Opaque scan position to resume from; null at the start. */
  cursor: string | null;
  done: boolean;
}

export interface SweepDeps {
  loadCheckpoint(): Promise<SweepCheckpoint | null>;
  saveCheckpoint(checkpoint: SweepCheckpoint): Promise<void>;
  /** One page of issued member ids after `cursor`; `nextCursor` is null after the last page. */
  scanPage(cursor: string | null): Promise<{ ids: number[]; nextCursor: string | null }>;
  /** Refreshes one member. May throw; a failure never stops the sweep. */
  refresh(id: number): Promise<void>;
  /** Milliseconds left before the invocation is cut off. */
  remainingMs(): number;
  log(message: string, detail?: unknown): void;
}

export interface SweepOptions {
  /** Members refreshed at the same time. */
  concurrency?: number;
  /** Stop starting new work when less than this is left (covers the slowest single member). */
  reserveMs?: number;
}

export type SweepOutcome = 'done' | 'already-done' | 'partial';

/** The sweep for a given day starts at 05:10 UTC (just after midnight lodge time). */
const SWEEP_START_UTC_MS = (5 * 60 + 10) * 60_000;

/** The day a sweep run at `now` belongs to; it rolls over at 05:10 UTC. */
export function sweepDay(now: Date): string {
  return new Date(now.getTime() - SWEEP_START_UTC_MS).toISOString().slice(0, 10);
}

export async function runSweep(
  deps: SweepDeps,
  now: Date,
  { concurrency = 8, reserveMs = 30_000 }: SweepOptions = {},
): Promise<SweepOutcome> {
  const day = sweepDay(now);
  let checkpoint = await deps.loadCheckpoint();
  // Progress from an earlier day (finished or not) never carries over: a new day starts over.
  if (!checkpoint || checkpoint.day !== day) checkpoint = { day, cursor: null, done: false };
  if (checkpoint.done) return 'already-done';

  for (;;) {
    if (deps.remainingMs() < reserveMs) return 'partial';
    const page = await deps.scanPage(checkpoint.cursor);

    // Bounded pool. A member is only started with enough time left to finish it.
    let next = 0;
    let ranOutOfTime = false;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= page.ids.length) return;
        if (deps.remainingMs() < reserveMs) {
          ranOutOfTime = true;
          return;
        }
        try {
          await deps.refresh(page.ids[i]);
        } catch (err) {
          deps.log('wallet-refresh-failed', {
            id: page.ids[i],
            reason: err instanceof Error ? err.message : '',
          });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, page.ids.length) }, () => worker()),
    );
    // Leave the checkpoint where it was: the whole page is redone next run.
    if (ranOutOfTime) return 'partial';

    checkpoint = { day, cursor: page.nextCursor, done: page.nextCursor === null };
    await deps.saveCheckpoint(checkpoint);
    if (checkpoint.done) return 'done';
  }
}
