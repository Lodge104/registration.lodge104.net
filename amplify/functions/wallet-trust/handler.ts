import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { AAMVA_DTS_ROOT_PEM, AAMVA_DTS_ROOT_SHA256 } from './aamva-root';
import { VicalError, buildTrustBundle, fingerprintsOfPem, planUpdate } from './vical';

/*
 * Keeps the `trust/iaca-roots` secret (the mDL issuer roots the registration API
 * trusts) in step with AAMVA's published VICAL. Runs daily on a schedule.
 *
 * It only ever writes a bundle it has verified end to end (see vical.ts), and
 * refuses a list that is stale or far smaller than the current one. Secrets
 * Manager keeps the previous value as AWSPREVIOUS, so a bad update can be
 * rolled back by moving the AWSCURRENT label.
 *
 * Writes happen only when WRITE_ENABLED=true (branch deployments); sandboxes
 * run read-only so a developer's sandbox cannot change the live trust list.
 */

const {
  TRUST_SECRET_ID = 'lodge104/registration/wallet-id/trust/iaca-roots',
  VICAL_BASE_URL = 'https://vical.dts.aamva.org',
  WRITE_ENABLED,
} = process.env;

const secrets = new SecretsManagerClient({});
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

async function get(path: string): Promise<Buffer> {
  const url = new URL(path, VICAL_BASE_URL);
  if (url.origin !== new URL(VICAL_BASE_URL).origin)
    throw new VicalError('Refusing to leave the VICAL host.');
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  if (!response.ok) throw new VicalError(`${url.pathname} returned ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length === 0 || body.length > MAX_BYTES)
    throw new VicalError(`${url.pathname} has an unexpected size`);
  return body;
}

export interface RefreshResult {
  outcome: 'updated' | 'unchanged' | 'dry-run';
  certificates: number;
  added: number;
  removed: number;
  issueId: string | null;
}

export async function refreshTrust(now = new Date()): Promise<RefreshResult> {
  const index = (await get('/currentVical')).toString('utf8');
  const link = /href="(\/vical\/vc\/[A-Za-z0-9._-]+)"/.exec(index)?.[1];
  if (!link) throw new VicalError('Could not find the current VICAL link.');

  const [vical, signer, intermediate] = await Promise.all([
    get(link),
    get('/certificates/vicalsigner'),
    get('/certificates/ca_intermediate'),
  ]);

  const bundle = buildTrustBundle({
    vical: new Uint8Array(vical),
    signerPem: signer.toString('utf8'),
    intermediatePem: intermediate.toString('utf8'),
    rootPem: AAMVA_DTS_ROOT_PEM,
    rootSha256: AAMVA_DTS_ROOT_SHA256,
    now,
  });

  const { SecretString: current = '' } = await secrets.send(
    new GetSecretValueCommand({ SecretId: TRUST_SECRET_ID }),
  );
  const plan = planUpdate(fingerprintsOfPem(current), bundle.fingerprints);

  const base = { certificates: bundle.fingerprints.length, issueId: bundle.issueId };
  if (plan.action === 'unchanged') return { outcome: 'unchanged', added: 0, removed: 0, ...base };
  const result = { added: plan.added, removed: plan.removed, ...base };
  if (WRITE_ENABLED !== 'true') return { outcome: 'dry-run', ...result };

  await secrets.send(
    new PutSecretValueCommand({ SecretId: TRUST_SECRET_ID, SecretString: bundle.pem }),
  );
  return { outcome: 'updated', ...result };
}

export const handler = async (): Promise<RefreshResult> => {
  try {
    const result = await refreshTrust();
    // Counts only: never log certificate contents or the response bodies.
    console.log('wallet trust refresh', JSON.stringify(result));
    return result;
  } catch (err) {
    // A failed run leaves the existing trust list in place; rethrow so the
    // Lambda error metric and retries surface it.
    console.error('wallet trust refresh failed:', err instanceof Error ? err.message : 'error');
    throw err;
  }
};
