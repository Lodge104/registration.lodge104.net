import { createSign } from 'node:crypto';
import type { MembershipCard } from '../registration-api/membership-card';
import {
  type GoogleWalletConfig,
  buildGoogleClass,
  buildGoogleObject,
  googleObjectId,
} from '../registration-api/wallet-pass';
import type { GoogleCredentials } from './credentials';

/**
 * Google Wallet: the "Save to Google Wallet" link, and keeping an
 * already-saved pass up to date through the Wallet Objects REST API.
 */

const API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

function rs256(signingInput: string, privateKey: string): string {
  return createSign('RSA-SHA256').update(signingInput).sign(privateKey).toString('base64url');
}

function toConfig(creds: GoogleCredentials): GoogleWalletConfig {
  return { issuerId: creds.issuerId, classSuffix: creds.classSuffix };
}

/**
 * The signed JWT behind `https://pay.google.com/gp/v/save/<jwt>`. It carries
 * the pass itself, so nothing needs to exist in Google's system beforehand
 * (the class and object are created when the member saves the pass).
 */
export function googleSaveUrl(
  card: MembershipCard,
  creds: GoogleCredentials,
  origins: string[],
  now: Date,
  options: { logoUri?: string } = {},
): string {
  const config = toConfig(creds);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss: creds.clientEmail,
      aud: 'google',
      typ: 'savetowallet',
      iat: Math.floor(now.getTime() / 1000),
      origins,
      payload: {
        genericClasses: [buildGoogleClass(config)],
        genericObjects: [buildGoogleObject(card, config, options)],
      },
    }),
  );
  const unsigned = `${header}.${payload}`;
  return `https://pay.google.com/gp/v/save/${unsigned}.${rs256(unsigned, creds.privateKey)}`;
}

/** Reusable OAuth tokens per service account, kept until shortly before they expire. */
const tokenCache = new Map<string, { token: string; expiresAtMs: number }>();
const TOKEN_EARLY_MS = 5 * 60_000;

/** An OAuth access token for the service account (JWT-bearer grant), cached while valid. */
async function accessToken(creds: GoogleCredentials, now: Date): Promise<string> {
  const cached = tokenCache.get(creds.clientEmail);
  if (cached && now.getTime() < cached.expiresAtMs - TOKEN_EARLY_MS) return cached.token;

  const iat = Math.floor(now.getTime() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: creds.clientEmail,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat,
      exp: iat + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const assertion = `${unsigned}.${rs256(unsigned, creds.privateKey)}`;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Google token request failed (${res.status})`);
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error('Google token response had no access_token');
  const lifetimeSec =
    typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
  tokenCache.set(creds.clientEmail, {
    token: json.access_token,
    expiresAtMs: now.getTime() + lifetimeSec * 1000,
  });
  return json.access_token;
}

export type GoogleUpdateResult = 'updated' | 'not-saved';

/**
 * Pushes the current card to a member's saved pass. A 404 means the member
 * never saved it to Google Wallet, which is normal and not an error.
 */
export async function updateGoogleObject(
  card: MembershipCard,
  creds: GoogleCredentials,
  now: Date,
  options: { logoUri?: string } = {},
): Promise<GoogleUpdateResult> {
  const config = toConfig(creds);
  const token = await accessToken(creds, now);
  const id = googleObjectId(config, card);
  const res = await fetch(`${API}/genericObject/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildGoogleObject(card, config, options)),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return 'not-saved';
  if (!res.ok) throw new Error(`Google object update failed (${res.status})`);
  return 'updated';
}
