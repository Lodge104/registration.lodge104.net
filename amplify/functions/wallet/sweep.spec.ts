import { describe, expect, it } from 'vitest';
import { type SweepCheckpoint, type SweepDeps, runSweep, sweepDay } from './sweep';

// 06:00 UTC on Dec 12, after that day's sweep start (05:10 UTC).
const now = new Date('2026-12-12T06:00:00Z');

/** Members 1..n, scanned `pageSize` at a time; the scan cursor is the last id returned. */
function harness(opts: { members: number; pageSize: number; budget?: () => number }) {
  let checkpoint: SweepCheckpoint | null = null;
  const refreshed: number[] = [];
  const logs: string[] = [];
  const all = Array.from({ length: opts.members }, (_, i) => i + 1);
  const deps: SweepDeps = {
    loadCheckpoint: async () => checkpoint,
    saveCheckpoint: async (c) => void (checkpoint = c),
    scanPage: async (cursor) => {
      const after = cursor ? Number(cursor) : 0;
      const ids = all.filter((id) => id > after).slice(0, opts.pageSize);
      const last = ids[ids.length - 1];
      const more = last !== undefined && last < opts.members;
      return { ids, nextCursor: more ? String(last) : null };
    },
    refresh: async (id) => void refreshed.push(id),
    remainingMs: opts.budget ?? (() => 100_000),
    log: (m) => void logs.push(m),
  };
  return { deps, refreshed, logs, checkpoint: () => checkpoint, set: (c: SweepCheckpoint) => (checkpoint = c) };
}

describe('sweepDay', () => {
  it('rolls over at 05:10 UTC, just after midnight lodge time', () => {
    expect(sweepDay(new Date('2026-12-12T05:09:00Z'))).toBe('2026-12-11');
    expect(sweepDay(new Date('2026-12-12T05:10:00Z'))).toBe('2026-12-12');
    expect(sweepDay(new Date('2026-12-12T23:50:00Z'))).toBe('2026-12-12');
  });
});

describe('runSweep', () => {
  it('refreshes every member across pages and marks the day done', async () => {
    const h = harness({ members: 25, pageSize: 10 });
    expect(await runSweep(h.deps, now)).toBe('done');
    expect([...h.refreshed].sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(h.checkpoint()).toEqual({ day: '2026-12-12', cursor: null, done: true });
  });

  it('does nothing more once the day is done', async () => {
    const h = harness({ members: 5, pageSize: 10 });
    await runSweep(h.deps, now);
    h.refreshed.length = 0;
    expect(await runSweep(h.deps, new Date('2026-12-12T09:00:00Z'))).toBe('already-done');
    expect(h.refreshed).toEqual([]);
  });

  it('starts over on a new day', async () => {
    const h = harness({ members: 3, pageSize: 10 });
    await runSweep(h.deps, now);
    h.refreshed.length = 0;
    expect(await runSweep(h.deps, new Date('2026-12-13T06:00:00Z'))).toBe('done');
    expect(h.refreshed.length).toBe(3);
  });

  it('stops cleanly when time runs short and resumes from the checkpoint, not the start', async () => {
    // Enough budget for the first page only (each refresh "costs" 10s; 30s reserve).
    let clock = 100_000;
    const h = harness({ members: 20, pageSize: 5, budget: () => clock });
    const realRefresh = h.deps.refresh;
    h.deps.refresh = async (id) => {
      await realRefresh(id);
      clock -= 10_000;
    };
    expect(await runSweep(h.deps, now, { concurrency: 1 })).toBe('partial');
    const progress = h.checkpoint();
    expect(progress?.done).toBe(false);
    expect(progress?.cursor).not.toBeNull();
    const firstRun = [...h.refreshed];

    // The next hourly run has a fresh budget and continues after the checkpoint.
    clock = 1_000_000;
    h.refreshed.length = 0;
    expect(await runSweep(h.deps, new Date('2026-12-12T07:10:00Z'), { concurrency: 1 })).toBe('done');
    expect(h.refreshed.some((id) => firstRun.slice(0, Number(progress?.cursor)).includes(id))).toBe(false);
    const covered = new Set([...firstRun, ...h.refreshed]);
    expect(covered.size).toBe(20);
  });

  it('keeps going when one member fails', async () => {
    const h = harness({ members: 6, pageSize: 3 });
    const realRefresh = h.deps.refresh;
    h.deps.refresh = async (id) => {
      if (id === 2) throw new Error('google timeout');
      await realRefresh(id);
    };
    expect(await runSweep(h.deps, now)).toBe('done');
    expect(h.refreshed.sort()).toEqual([1, 3, 4, 5, 6]);
    expect(h.logs).toContain('wallet-refresh-failed');
  });

  it('never has more than the allowed members in flight', async () => {
    const h = harness({ members: 30, pageSize: 30 });
    let inFlight = 0;
    let peak = 0;
    h.deps.refresh = async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
    };
    await runSweep(h.deps, now, { concurrency: 4 });
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  it('survives pages that contain no issued passes', async () => {
    const h = harness({ members: 0, pageSize: 10 });
    expect(await runSweep(h.deps, now)).toBe('done');
  });
});
