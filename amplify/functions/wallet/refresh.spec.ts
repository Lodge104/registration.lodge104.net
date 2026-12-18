import { describe, expect, it } from 'vitest';
import { refreshMember, type RefreshDeps } from './refresh';
import { type PassState, type PassStateStore, nextRevision, syncPassState } from './state';
import { type MembershipCard, cardHash } from '../registration-api/membership-card';

const card = (over: Partial<MembershipCard> = {}): MembershipCard => ({
  bsaPersonId: 1234567,
  lodge: 'Occoneechee Lodge',
  memberName: 'Pat Scout',
  honor: 'Vigil Honor',
  chapter: 'Netami Lekhiket',
  expires: '2026-12-31',
  active: true,
  ...over,
});
const t0 = new Date('2026-12-11T18:00:00Z');
const t1 = new Date('2026-12-12T18:00:00Z');

function memoryStore(initial?: Record<string, PassState>) {
  const data = new Map<string, PassState>(Object.entries(initial ?? {}));
  const store: PassStateStore = {
    load: async (s) => data.get(s) ?? null,
    save: async (s, hash, updatedAt, opts) => {
      const cur = data.get(s);
      if ((cur?.updatedAt ?? null) !== opts.expectedUpdatedAt) return false;
      data.set(s, {
        hash,
        updatedAt,
        ...(opts.applePushPending ? { applePushPending: true } : {}),
        ...(opts.card ? { card: opts.card } : {}),
      });
      return true;
    },
    clearApplePushPending: async (s, hash) => {
      const cur = data.get(s);
      if (cur && cur.hash === hash) {
        const { applePushPending: _drop, ...rest } = cur;
        data.set(s, rest);
      }
    },
    saveCardSnapshot: async (s, hash, snapshot) => {
      const cur = data.get(s);
      if (cur && cur.hash === hash) data.set(s, { ...cur, card: snapshot });
    },
    saveGoogleHash: async (s, hash) => {
      const cur = data.get(s);
      if (!cur || cur.hash !== hash) return false;
      data.set(s, { ...cur, googleHash: hash });
      return true;
    },
    clearGoogleHash: async (s) => {
      const cur = data.get(s);
      if (cur) {
        const { googleHash: _drop, ...rest } = cur;
        data.set(s, rest);
      }
    },
  };
  return { store, data };
}

describe('syncPassState', () => {
  it('reloads and recomputes when another writer changes the state first', async () => {
    const { store, data } = memoryStore();
    await syncPassState(card(), store, t0);
    const first = data.get('1234567')!.updatedAt;

    // A concurrent writer lands between our read and our write, once.
    const realSave = store.save;
    let raced = false;
    store.save = async (s, hash, updatedAt, opts) => {
      if (!raced) {
        raced = true;
        await realSave(s, 'other-hash', nextRevision(first, t0), {
          expectedUpdatedAt: first,
          applePushPending: true,
        });
      }
      return realSave(s, hash, updatedAt, opts);
    };

    const out = await syncPassState(card({ expires: '2027-12-31' }), store, t0);
    const saved = data.get('1234567')!;
    expect(saved.hash).toBe(cardHash(card({ expires: '2027-12-31' })));
    // Our revision is computed from the racer's, not the stale one we first read.
    expect(out.updatedAt).toBeGreaterThan(nextRevision(first, t0));
    expect(saved.updatedAt).toBe(out.updatedAt);
  });

  it('gives up with an error if the state keeps changing underneath it', async () => {
    const { store } = memoryStore();
    await syncPassState(card(), store, t0);
    store.save = async () => false;
    await expect(syncPassState(card({ expires: '2027-12-31' }), store, t0)).rejects.toThrow(
      /concurrently/,
    );
  });

  it('never reuses a change cursor, even for two changes in the same instant', async () => {
    const { store } = memoryStore();
    const a = await syncPassState(card(), store, t0);
    const b = await syncPassState(card({ expires: '2027-12-31' }), store, t0);
    const c = await syncPassState(card({ expires: '2028-12-31' }), store, t0);
    expect(b.updatedAt).toBeGreaterThan(a.updatedAt);
    expect(c.updatedAt).toBeGreaterThan(b.updatedAt);
  });
  it('flags a pending Apple push when a download observes a changed card', async () => {
    const { store, data } = memoryStore();
    await syncPassState(card(), store, t0);
    expect(data.get('1234567')?.applePushPending).toBeUndefined();
    await syncPassState(card({ expires: '2027-12-31' }), store, t1);
    expect(data.get('1234567')?.applePushPending).toBe(true);
  });
  it('remembers a newly issued card, then reports it unchanged', async () => {
    const { store } = memoryStore();
    expect((await syncPassState(card(), store, t0)).kind).toBe('created');
    const again = await syncPassState(card(), store, t1);
    expect(again).toMatchObject({ kind: 'unchanged', updatedAt: t0.getTime() });
  });

  it('reports a change, with a new timestamp, when what the card shows differs', async () => {
    const { store } = memoryStore();
    await syncPassState(card(), store, t0);
    const out = await syncPassState(card({ expires: '2027-12-31' }), store, t1);
    expect(out).toEqual({ kind: 'changed', updatedAt: t1.getTime() });
  });
});

describe('refreshMember', () => {
  function setup(opts: {
    issued?: boolean;
    googleSynced?: boolean;
    current?: MembershipCard | null;
  }) {
    const issued = card();
    const { store, data } = memoryStore(
      opts.issued === false
        ? {}
        : {
            '1234567': {
              hash: cardHash(issued),
              updatedAt: 1,
              ...(opts.googleSynced === false ? {} : { googleHash: cardHash(issued) }),
            },
          },
    );
    const calls = { apple: 0, google: 0, logs: [] as string[] };
    const deps: RefreshDeps = {
      state: store,
      loadCard: async () => (opts.current === undefined ? card() : opts.current),
      pushApple: async () => void calls.apple++,
      updateGoogle: async () => void calls.google++,
      log: (m) => void calls.logs.push(m),
    };
    return { deps, calls, data };
  }

  it('does nothing for a member who never added a card', async () => {
    const { deps, calls } = setup({ issued: false });
    expect(await refreshMember(1234567, deps, t1)).toBe('not-issued');
    expect(calls).toMatchObject({ apple: 0, google: 0 });
  });

  it('does nothing when nothing the card shows has changed', async () => {
    const { deps, calls } = setup({});
    expect(await refreshMember(1234567, deps, t1)).toBe('unchanged');
    expect(calls).toMatchObject({ apple: 0, google: 0 });
  });

  it('pushes both wallets when dues are renewed (the expiry moves)', async () => {
    const { deps, calls, data } = setup({ current: card({ expires: '2027-12-31' }) });
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    expect(calls).toMatchObject({ apple: 1, google: 1 });
    const saved = data.get('1234567')!;
    expect(saved.hash).toBe(cardHash(card({ expires: '2027-12-31' })));
    expect(saved.googleHash).toBe(saved.hash);
  });

  it('pushes an expired card (void/EXPIRED) with no data change but the date', async () => {
    const { deps, calls } = setup({ current: card({ active: false }) });
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    expect(calls).toMatchObject({ apple: 1, google: 1 });
  });

  it('does not overwrite a newer state written by a concurrent download', async () => {
    const { deps, data } = setup({ current: card({ expires: '2027-12-31' }) });
    const realSave = deps.state.save;
    const downloaded = card({ expires: '2027-12-31', chapter: 'Other' });
    let raced = false;
    deps.state.save = async (s, hash, updatedAt, opts) => {
      if (!raced) {
        raced = true;
        // A download observes the same card and records it first.
        await realSave(s, cardHash(downloaded), updatedAt + 1000, {
          expectedUpdatedAt: opts.expectedUpdatedAt,
          applePushPending: true,
          card: downloaded,
        });
      }
      return realSave(s, hash, updatedAt, opts);
    };
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    const saved = data.get('1234567')!;
    expect(saved.hash).toBe(cardHash(card({ expires: '2027-12-31' })));
    // Recomputed from the racer's revision, so it is strictly newer than the racer's.
    expect(saved.updatedAt).toBeGreaterThan(t1.getTime());
  });

  it('forgets the Google acknowledgement when the card changed during the update', async () => {
    const { deps, data } = setup({ googleSynced: false });
    deps.updateGoogle = async () => {
      // While our PATCH was in flight, the card changed and another writer acknowledged it.
      data.set('1234567', { hash: 'newer-hash', updatedAt: 99, googleHash: 'newer-hash' });
      return 'updated';
    };
    await refreshMember(1234567, deps, t1);
    expect(data.get('1234567')?.googleHash).toBeUndefined(); // repaired on a later refresh
  });

  it('retries only Google when Apple is current but Google never got the last version', async () => {
    const { deps, calls } = setup({ googleSynced: false });
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    expect(calls).toMatchObject({ apple: 0, google: 1 });
  });

  it('keeps going and records the failure when Google fails, leaving it to retry', async () => {
    const { deps, calls, data } = setup({ current: card({ expires: '2027-12-31' }) });
    deps.updateGoogle = async () => {
      throw new Error('boom');
    };
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    expect(calls.apple).toBe(1);
    expect(calls.logs).toContain('wallet-google-update-failed');
    expect(data.get('1234567')?.googleHash).toBeUndefined(); // still behind -> retried later
  });

  it('keeps the new version recorded when the Apple push fails', async () => {
    const { deps, calls, data } = setup({ current: card({ expires: '2027-12-31' }) });
    deps.pushApple = async () => {
      throw new Error('apns down');
    };
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    expect(calls.logs).toContain('wallet-apple-push-failed');
    expect(data.get('1234567')?.hash).toBe(cardHash(card({ expires: '2027-12-31' })));
    expect(data.get('1234567')?.applePushPending).toBe(true);
    expect(calls.google).toBe(1);
  });

  it('retries a failed Apple push on the next refresh, then stops', async () => {
    const { deps, calls, data } = setup({ current: card({ expires: '2027-12-31' }) });
    const ok = deps.pushApple;
    deps.pushApple = async () => {
      throw new Error('apns down');
    };
    await refreshMember(1234567, deps, t1);
    deps.pushApple = async (s) => {
      await ok(s);
    };
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    expect(calls.apple).toBe(1);
    expect(data.get('1234567')?.applePushPending).toBeUndefined();
    expect(await refreshMember(1234567, deps, t1)).toBe('unchanged');
  });

  it('does not acknowledge Google when no object was saved yet', async () => {
    const { deps, data } = setup({ googleSynced: false });
    deps.updateGoogle = async () => 'not-saved';
    await refreshMember(1234567, deps, t1);
    expect(data.get('1234567')?.googleHash).toBeUndefined(); // checked again on the next sweep
  });

  it('voids the issued card when its source record is deleted', async () => {
    const { deps, calls, data } = setup({ current: null });
    data.set('1234567', { ...data.get('1234567')!, card: card() });
    expect(await refreshMember(1234567, deps, t1)).toBe('updated');
    expect(calls).toMatchObject({ apple: 1, google: 1 });
    expect(data.get('1234567')?.hash).toBe(cardHash({ ...card(), active: false }));
    expect(data.get('1234567')?.card?.active).toBe(false);
  });

  it('backfills a card snapshot for passes issued before snapshots existed', async () => {
    const { deps, data } = setup({});
    expect(data.get('1234567')?.card).toBeUndefined();
    expect(await refreshMember(1234567, deps, t1)).toBe('unchanged');
    expect(data.get('1234567')?.card).toEqual(card());
  });

  it('reports a member whose record is gone', async () => {
    const { deps } = setup({ current: null });
    expect(await refreshMember(1234567, deps, t1)).toBe('no-record');
  });
});
