import { describe, expect, it, vi } from 'vitest';
import { type MembershipCard } from '../registration-api/membership-card';
import { signWalletLink } from '../registration-api/wallet-link';
import { applePassToken } from './apple';
import { type WalletDeps, type WalletRequest, handleWalletRequest } from './service';

const NOW = new Date('2026-12-11T18:00:00Z');
const linkKey = Buffer.from('l'.repeat(48));
const appleKey = Buffer.from('a'.repeat(48));
const PASS_TYPE = 'pass.net.lodge104.membership';
const card: MembershipCard = {
  bsaPersonId: 1234567,
  lodge: 'Occoneechee Lodge',
  memberName: 'Pat Scout',
  honor: 'Vigil Honor',
  chapter: 'Netami Lekhiket',
  expires: '2027-12-31',
  active: true,
};
const auth = (serial = '1234567') => `ApplePass ${applePassToken(serial, appleKey)}`;

function setup(over: Partial<WalletDeps> = {}) {
  const registrations = new Map<string, string>();
  const states = new Map<string, { hash: string; updatedAt: number }>([
    ['1234567', { hash: 'h', updatedAt: 1_800_000_000 }],
  ]);
  const deps: WalletDeps = {
    now: () => NOW,
    linkKey: async () => linkKey,
    appleAuthKey: async () => appleKey,
    applePassTypeId: async () => PASS_TYPE,
    loadCard: async (id) => (id === 1234567 ? card : null),
    signApple: vi.fn(async () => Buffer.from('PKPASS')),
    googleSaveUrl: vi.fn(async () => 'https://pay.google.com/gp/v/save/jwt'),
    state: {
      load: async (s) => states.get(s) ?? null,
      save: async (s, hash, updatedAt) => {
        states.set(s, { hash, updatedAt });
        return true;
      },
      saveGoogleHash: async () => true,
      clearGoogleHash: async () => undefined,
      clearApplePushPending: async () => undefined,
      saveCardSnapshot: async () => undefined,
    },
    syncState: vi.fn(async () => ({ kind: 'unchanged' as const, updatedAt: 1_800_000_000 })),
    saveRegistration: vi.fn(
      async (r) => void registrations.set(`${r.deviceId}/${r.serialNumber}`, r.pushToken),
    ),
    deleteRegistration: vi.fn(async (d, s) => void registrations.delete(`${d}/${s}`)),
    serialsForDevice: async (d) =>
      [...registrations.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.split('/')[1]),
    log: () => undefined,
    ...over,
  };
  const call = (partial: Partial<WalletRequest>) =>
    handleWalletRequest(
      {
        method: 'GET',
        path: '/',
        query: {},
        headers: {},
        body: '',
        origin: 'https://wallet.example',
        ...partial,
      },
      deps,
    );
  return { deps, call, registrations, states };
}

describe('dashboard downloads', () => {
  it('serves a signed Apple pass for a valid link', async () => {
    const { call, deps } = setup();
    const t = signWalletLink('apple', 1234567, NOW, linkKey);
    const res = await call({ path: '/apple/pass', query: { t } });
    expect(res.status).toBe(200);
    expect(res.headers?.['Content-Type']).toBe('application/vnd.apple.pkpass');
    expect(res.body).toEqual(Buffer.from('PKPASS'));
    expect(deps.signApple).toHaveBeenCalledWith(card, 'https://wallet.example', expect.any(Date));
  });

  it('redirects to Google Wallet for a valid link', async () => {
    const { call } = setup();
    const t = signWalletLink('google', 1234567, NOW, linkKey);
    const res = await call({ path: '/google/save', query: { t } });
    expect(res).toMatchObject({
      status: 302,
      headers: { Location: 'https://pay.google.com/gp/v/save/jwt' },
    });
  });

  it('refuses missing, expired, or other-wallet links', async () => {
    const { call, deps } = setup();
    expect((await call({ path: '/apple/pass' })).status).toBe(403);
    const old = signWalletLink('apple', 1234567, new Date(NOW.getTime() - 10 * 60_000), linkKey);
    expect((await call({ path: '/apple/pass', query: { t: old } })).status).toBe(403);
    const googleLink = signWalletLink('google', 1234567, NOW, linkKey);
    expect((await call({ path: '/apple/pass', query: { t: googleLink } })).status).toBe(403);
    expect(deps.signApple).not.toHaveBeenCalled();
  });

  it('404s when the member no longer exists', async () => {
    const { call } = setup();
    const t = signWalletLink('apple', 999, NOW, linkKey);
    expect((await call({ path: '/apple/pass', query: { t } })).status).toBe(404);
  });
});

describe('Apple PassKit web service', () => {
  const reg = (over: Partial<WalletRequest> = {}) => ({
    method: 'POST',
    path: `/v1/devices/dev1/registrations/${PASS_TYPE}/1234567`,
    headers: { authorization: auth() },
    body: JSON.stringify({ pushToken: 'ab'.repeat(32) }),
    ...over,
  });

  it('registers a device that presents the right pass token', async () => {
    const { call, registrations } = setup();
    expect((await call(reg())).status).toBe(201);
    expect(registrations.get('dev1/1234567')).toBe('ab'.repeat(32));
  });

  it('rejects a missing, wrong, or other-member token', async () => {
    const { call, registrations } = setup();
    expect((await call(reg({ headers: {} }))).status).toBe(401);
    expect((await call(reg({ headers: { authorization: 'ApplePass nope' } }))).status).toBe(401);
    expect((await call(reg({ headers: { authorization: auth('7654321') } }))).status).toBe(401);
    expect(registrations.size).toBe(0);
  });

  it('rejects a bad push token, an unknown pass type, and a malformed serial', async () => {
    const { call } = setup();
    expect((await call(reg({ body: JSON.stringify({ pushToken: 'zz' }) }))).status).toBe(400);
    expect((await call(reg({ body: 'not json' }))).status).toBe(400);
    expect(
      (await call(reg({ path: '/v1/devices/dev1/registrations/pass.other/1234567' }))).status,
    ).toBe(404);
    expect(
      (await call(reg({ path: `/v1/devices/dev1/registrations/${PASS_TYPE}/abc` }))).status,
    ).toBe(404);
    expect(
      (await call(reg({ path: `/v1/devices/..%2Fx/registrations/${PASS_TYPE}/1234567` }))).status,
    ).toBe(404);
  });

  it('unregisters with a valid token only', async () => {
    const { call, registrations } = setup();
    await call(reg());
    const del = { method: 'DELETE', body: '' };
    expect((await call(reg({ ...del, headers: {} }))).status).toBe(401);
    expect(registrations.size).toBe(1);
    expect((await call(reg(del))).status).toBe(200);
    expect(registrations.size).toBe(0);
  });

  it('lists only passes changed since the device last asked', async () => {
    const { call } = setup();
    await call(reg());
    const list = (since?: string) =>
      call({
        path: `/v1/devices/dev1/registrations/${PASS_TYPE}`,
        query: since ? { passesUpdatedSince: since } : {},
      });
    const first = await list();
    expect(first.status).toBe(200);
    const body = JSON.parse(String(first.body)) as { serialNumbers: string[]; lastUpdated: string };
    expect(body.serialNumbers).toEqual(['1234567']);
    // Opaque to the device: it just hands the tag back next time.
    expect((await list(body.lastUpdated)).status).toBe(204);
    // A legacy numeric tag (issued before per-pass tags) still works.
    expect((await list('1800000000')).status).toBe(204);
    expect((await list('1700000000')).status).toBe(200);
    // A garbage tag is treated as "never asked": everything is returned again.
    expect((await list('not-a-tag')).status).toBe(200);
  });

  it('does not hide a pass that changes in the same second as one the device already saw', async () => {
    const { call, states } = setup();
    await call(reg());
    await call(
      reg({
        path: `/v1/devices/dev1/registrations/${PASS_TYPE}/7654321`,
        headers: { authorization: auth('7654321') },
      }),
    );
    states.set('1234567', { hash: 'a', updatedAt: 10_100 });
    states.set('7654321', { hash: 'b', updatedAt: 1_000 });
    const list = (since?: string) =>
      call({
        path: `/v1/devices/dev1/registrations/${PASS_TYPE}`,
        query: since ? { passesUpdatedSince: since } : {},
      });
    const first = JSON.parse(String((await list()).body)) as { lastUpdated: string };

    // Pass B changes after the device polled, but gets a revision no larger than A's.
    states.set('7654321', { hash: 'c', updatedAt: 10_050 });
    const second = await list(first.lastUpdated);
    expect(second.status).toBe(200);
    const secondBody = JSON.parse(String(second.body)) as {
      serialNumbers: string[];
      lastUpdated: string;
    };
    expect(secondBody.serialNumbers).toEqual(['7654321']);

    // Having been told, the device is up to date again.
    expect((await list(secondBody.lastUpdated)).status).toBe(204);
  });

  it('serves the latest pass, honoring If-Modified-Since', async () => {
    const { call } = setup();
    const get = (headers: Record<string, string>) =>
      call({ path: `/v1/passes/${PASS_TYPE}/1234567`, headers });
    expect((await get({})).status).toBe(401);
    const ok = await get({ authorization: auth() });
    expect(ok.status).toBe(200);
    expect(ok.headers?.['Content-Type']).toBe('application/vnd.apple.pkpass');
    const lm = String(ok.headers?.['Last-Modified']);
    expect((await get({ authorization: auth(), 'if-modified-since': lm })).status).toBe(304);
  });

  it('accepts device logs and 404s unknown routes', async () => {
    const { call } = setup();
    expect((await call({ method: 'POST', path: '/v1/log', body: '{"logs":["x"]}' })).status).toBe(
      200,
    );
    expect((await call({ path: '/nope' })).status).toBe(404);
    expect((await call({ method: 'PUT', path: '/apple/pass' })).status).toBe(404);
  });

  it('reports failures as a generic 500 without leaking details', async () => {
    const { call } = setup({
      loadCard: async () => {
        throw new Error('secret internal detail');
      },
    });
    const t = signWalletLink('apple', 1234567, NOW, linkKey);
    const res = await call({ path: '/apple/pass', query: { t } });
    expect(res.status).toBe(500);
    expect(String(res.body)).not.toContain('secret');
  });
});
