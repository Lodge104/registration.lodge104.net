import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { signApplePass } from './apple';
import { loadAppleCredentials, loadGoogleCredentials } from './credentials';
import { googleSaveUrl } from './google';
import { loadCard } from './members';
import {
  clearApplePushPending,
  clearGoogleHash,
  deleteRegistration,
  loadPassState,
  saveCardSnapshot,
  saveGoogleHash,
  savePassState,
  saveRegistration,
  serialsForDevice,
} from './registry';
import { type WalletDeps, handleWalletRequest } from './service';
import { syncPassState } from './state';

const secrets = new SecretsManagerClient({});
const WALLET_LINK_SECRET_ARN = process.env['WALLET_LINK_SECRET_ARN'] ?? '';
/** Sites allowed to start a Google save (the JWT's `origins`). */
const SITE_ORIGINS = (process.env['SITE_ORIGINS'] ?? '').split(',').filter(Boolean);
const LOGO_URI = process.env['WALLET_LOGO_URI'];

let linkKey: Promise<Buffer> | undefined;
const getLinkKey = () =>
  (linkKey ??= secrets
    .send(new GetSecretValueCommand({ SecretId: WALLET_LINK_SECRET_ARN }))
    .then((r) => Buffer.from(r.SecretString ?? '', 'utf8'))
    .catch((err: unknown) => {
      linkKey = undefined;
      throw err;
    }));

const state = {
  load: loadPassState,
  save: savePassState,
  saveGoogleHash,
  clearGoogleHash,
  clearApplePushPending,
  saveCardSnapshot,
};

const deps: WalletDeps = {
  now: () => new Date(),
  linkKey: getLinkKey,
  appleAuthKey: async () => (await loadAppleCredentials()).authKey,
  applePassTypeId: async () => (await loadAppleCredentials()).passTypeIdentifier,
  loadCard,
  signApple: async (card, origin, updatedAt) =>
    signApplePass(card, await loadAppleCredentials(), `${origin}/`.replace(/\/$/, ''), updatedAt),
  googleSaveUrl: async (card, now) =>
    googleSaveUrl(card, await loadGoogleCredentials(), SITE_ORIGINS, now, { logoUri: LOGO_URI }),
  state,
  syncState: (card, now) => syncPassState(card, state, now),
  saveRegistration,
  deleteRegistration,
  serialsForDevice,
  log: (message, detail) => console.log(message, detail ?? ''),
};

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  // Sandboxes must not issue passes with the shared production credentials.
  if (process.env['WALLET_ENABLED'] !== 'true') {
    return { statusCode: 503, body: 'Wallet cards are not available.' };
  }
  const response = await handleWalletRequest(
    {
      method: event.requestContext.http.method,
      path: event.rawPath,
      query: event.queryStringParameters ?? {},
      headers: event.headers ?? {},
      body: event.isBase64Encoded
        ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
        : (event.body ?? ''),
      origin: `https://${event.requestContext.domainName}`,
    },
    deps,
  );
  const body = response.body;
  return {
    statusCode: response.status,
    headers: response.headers,
    body: Buffer.isBuffer(body) ? body.toString('base64') : body,
    isBase64Encoded: Buffer.isBuffer(body),
  };
};
