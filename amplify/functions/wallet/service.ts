import type { MembershipCard } from '../registration-api/membership-card';
import { verifyWalletLink } from '../registration-api/wallet-link';
import { verifyApplePassAuth } from './apple';
import type { PassStateStore, SyncOutcome } from './state';

/**
 * HTTP surface of the wallet service (a Lambda Function URL):
 *
 *   GET  /apple/pass?t=<link>                      signed .pkpass download
 *   GET  /google/save?t=<link>                     redirect to "Save to Google Wallet"
 *
 *   Apple's PassKit web service (called by iPhones/Watches, see Apple's
 *   "Updating a pass" docs; the pass's webServiceURL is this service):
 *   POST   /v1/devices/{device}/registrations/{passType}/{serial}   register for updates
 *   DELETE /v1/devices/{device}/registrations/{passType}/{serial}   stop updates
 *   GET    /v1/devices/{device}/registrations/{passType}?passesUpdatedSince=
 *   GET    /v1/passes/{passType}/{serial}                           latest pass
 *   POST   /v1/log                                                  device error logs
 *
 * All real work is injected, so the routing and security rules are testable
 * without AWS, Apple or Google.
 */

export interface WalletRequest {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  headers: Record<string, string | undefined>;
  body: string;
  /** https://<function-url-host>, used as the pass's webServiceURL. */
  origin: string;
}

export interface WalletResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

export interface WalletDeps {
  now: () => Date;
  /** Key behind the dashboard's short-lived download links. */
  linkKey: () => Promise<Buffer>;
  /** Key behind Apple's per-pass authentication tokens. */
  appleAuthKey: () => Promise<Buffer>;
  applePassTypeId: () => Promise<string>;
  loadCard: (bsaPersonId: number, now: Date) => Promise<MembershipCard | null>;
  signApple: (card: MembershipCard, origin: string, updatedAt: Date) => Promise<Buffer>;
  googleSaveUrl: (card: MembershipCard, now: Date) => Promise<string>;
  state: PassStateStore;
  syncState: (card: MembershipCard, now: Date) => Promise<SyncOutcome>;
  saveRegistration: (r: {
    deviceId: string;
    serialNumber: string;
    pushToken: string;
    passTypeIdentifier: string;
  }) => Promise<void>;
  deleteRegistration: (deviceId: string, serialNumber: string) => Promise<void>;
  serialsForDevice: (deviceId: string, passTypeIdentifier: string) => Promise<string[]>;
  log: (message: string, detail?: unknown) => void;
}

const text = (status: number, body: string): WalletResponse => ({
  status,
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  body,
});
const empty = (status: number): WalletResponse => ({ status });
const httpDate = (revisionMs: number) => new Date(revisionMs).toUTCString();

/** Opaque path segments only; anything else is rejected before touching storage. */
const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const SERIAL = /^\d{1,12}$/;

export async function handleWalletRequest(
  req: WalletRequest,
  deps: WalletDeps,
): Promise<WalletResponse> {
  const method = req.method.toUpperCase();
  const parts = req.path.split('/').filter(Boolean);

  try {
    // ----- Dashboard downloads -------------------------------------------
    if (method === 'GET' && parts.length === 2 && parts[0] === 'apple' && parts[1] === 'pass') {
      return await applePassDownload(req, deps);
    }
    if (method === 'GET' && parts.length === 2 && parts[0] === 'google' && parts[1] === 'save') {
      return await googleSave(req, deps);
    }

    // ----- Apple PassKit web service -------------------------------------
    if (parts[0] === 'v1') {
      if (method === 'POST' && parts.length === 2 && parts[1] === 'log') {
        deps.log('apple-wallet-device-log', req.body.slice(0, 2000));
        return empty(200);
      }
      if (parts[1] === 'devices' && parts[3] === 'registrations') {
        const [, , deviceId, , passType, serial] = parts;
        if (!SEGMENT.test(deviceId ?? '') || !SEGMENT.test(passType ?? '')) return empty(404);
        if (parts.length === 6) {
          if (!SERIAL.test(serial)) return empty(404);
          if (method === 'POST') return await registerDevice(req, deps, deviceId, passType, serial);
          if (method === 'DELETE')
            return await unregisterDevice(req, deps, deviceId, passType, serial);
        }
        if (parts.length === 5 && method === 'GET') {
          return await changedPasses(req, deps, deviceId, passType);
        }
      }
      if (method === 'GET' && parts[1] === 'passes' && parts.length === 4) {
        const [, , passType, serial] = parts;
        if (!SEGMENT.test(passType) || !SERIAL.test(serial)) return empty(404);
        return await latestPass(req, deps, passType, serial);
      }
    }
    return empty(404);
  } catch (err) {
    deps.log('wallet-request-failed', err instanceof Error ? err.message : 'unknown');
    return text(500, 'Something went wrong. Please try again later.');
  }
}

// ---------------------------------------------------------------------------

async function memberFromLink(
  kind: 'apple' | 'google',
  req: WalletRequest,
  deps: WalletDeps,
): Promise<{ card: MembershipCard } | { response: WalletResponse }> {
  const now = deps.now();
  const id = verifyWalletLink(kind, req.query['t'], now, await deps.linkKey());
  if (id === null) {
    return {
      response: text(
        403,
        'This link has expired. Go back to the registration site and choose the button again.',
      ),
    };
  }
  const card = await deps.loadCard(id, now);
  if (!card) return { response: text(404, 'We could not find your membership record.') };
  return { card };
}

async function applePassDownload(req: WalletRequest, deps: WalletDeps): Promise<WalletResponse> {
  const found = await memberFromLink('apple', req, deps);
  if ('response' in found) return found.response;
  const now = deps.now();
  const outcome = await deps.syncState(found.card, now);
  const pass = await deps.signApple(found.card, req.origin, new Date(outcome.updatedAt));
  return {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.apple.pkpass',
      'Content-Disposition': 'attachment; filename="membership-card.pkpass"',
      'Cache-Control': 'no-store',
    },
    body: pass,
  };
}

async function googleSave(req: WalletRequest, deps: WalletDeps): Promise<WalletResponse> {
  const found = await memberFromLink('google', req, deps);
  if ('response' in found) return found.response;
  const now = deps.now();
  await deps.syncState(found.card, now);
  return {
    status: 302,
    headers: { Location: await deps.googleSaveUrl(found.card, now), 'Cache-Control': 'no-store' },
  };
}

/** The ApplePass token for `serial`, or a 401 when absent/wrong. */
async function authorized(req: WalletRequest, deps: WalletDeps, serial: string): Promise<boolean> {
  return verifyApplePassAuth(req.headers['authorization'], serial, await deps.appleAuthKey());
}

async function registerDevice(
  req: WalletRequest,
  deps: WalletDeps,
  deviceId: string,
  passType: string,
  serial: string,
): Promise<WalletResponse> {
  if (passType !== (await deps.applePassTypeId())) return empty(404);
  if (!(await authorized(req, deps, serial))) return empty(401);

  let pushToken: unknown;
  try {
    pushToken = (JSON.parse(req.body) as { pushToken?: unknown }).pushToken;
  } catch {
    return empty(400);
  }
  if (typeof pushToken !== 'string' || !/^[0-9a-fA-F]{16,256}$/.test(pushToken)) return empty(400);

  await deps.saveRegistration({
    deviceId,
    serialNumber: serial,
    pushToken: pushToken.toLowerCase(),
    passTypeIdentifier: passType,
  });
  return empty(201);
}

async function unregisterDevice(
  req: WalletRequest,
  deps: WalletDeps,
  deviceId: string,
  passType: string,
  serial: string,
): Promise<WalletResponse> {
  if (passType !== (await deps.applePassTypeId())) return empty(404);
  if (!(await authorized(req, deps, serial))) return empty(401);
  await deps.deleteRegistration(deviceId, serial);
  return empty(200);
}

/**
 * The `passesUpdatedSince` tag is opaque to Apple: it hands back whatever we
 * returned as `lastUpdated`. A single timestamp can't be shared across passes
 * (a pass that changes in the same second as one the device already saw would
 * be hidden), so the tag records the revision last seen for each pass.
 */
type PassCursor = Record<string, number>;

function encodeCursor(cursor: PassCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/**
 * The per-pass revisions in a tag we issued, or a legacy single timestamp
 * (every pass at or before it counts as seen). Anything else is treated as no
 * tag, so the device simply gets every pass again.
 */
function decodeCursor(tag: string | undefined): { seen: PassCursor; floor: number } {
  const none = { seen: {}, floor: 0 };
  if (!tag) return none;
  if (/^\d+$/.test(tag)) return { seen: {}, floor: Number(tag) };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(tag, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return none;
    const seen: PassCursor = {};
    for (const [serial, rev] of Object.entries(parsed)) {
      if (typeof rev === 'number' && Number.isFinite(rev)) seen[serial] = rev;
    }
    return { seen, floor: 0 };
  } catch {
    return none;
  }
}

async function changedPasses(
  req: WalletRequest,
  deps: WalletDeps,
  deviceId: string,
  passType: string,
): Promise<WalletResponse> {
  if (passType !== (await deps.applePassTypeId())) return empty(404);
  const { seen, floor } = decodeCursor(req.query['passesUpdatedSince']);
  const serials = await deps.serialsForDevice(deviceId, passType);

  const changed: string[] = [];
  // Revisions exactly as read now, for every pass the device holds (changed or not),
  // so a later change to any one of them is always newer than what we recorded.
  const next: PassCursor = {};
  for (const serial of serials) {
    const state = await deps.state.load(serial);
    if (!state) continue;
    next[serial] = state.updatedAt;
    const last = Math.max(seen[serial] ?? 0, floor);
    if (state.updatedAt > last) changed.push(serial);
  }
  if (changed.length === 0) return empty(204);
  return {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify({ serialNumbers: changed, lastUpdated: encodeCursor(next) }),
  };
}

async function latestPass(
  req: WalletRequest,
  deps: WalletDeps,
  passType: string,
  serial: string,
): Promise<WalletResponse> {
  if (passType !== (await deps.applePassTypeId())) return empty(404);
  if (!(await authorized(req, deps, serial))) return empty(401);

  const now = deps.now();
  const loaded = await deps.loadCard(Number(serial), now);
  // Record gone: hand devices the voided version of the card we issued, not a 404.
  const issued = loaded ? null : (await deps.state.load(serial))?.card;
  const card = loaded ?? (issued ? { ...issued, active: false } : null);
  if (!card) return empty(404);

  const outcome = await deps.syncState(card, now);
  const ims = req.headers['if-modified-since'];
  if (ims) {
    const since = Math.floor(Date.parse(ims) / 1000);
    // HTTP dates have one-second resolution; compare at that granularity.
    if (Number.isFinite(since) && Math.floor(outcome.updatedAt / 1000) <= since) return empty(304);
  }
  return {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.apple.pkpass',
      'Last-Modified': httpDate(outcome.updatedAt),
      'Cache-Control': 'no-store',
    },
    body: await deps.signApple(card, req.origin, new Date(outcome.updatedAt)),
  };
}
