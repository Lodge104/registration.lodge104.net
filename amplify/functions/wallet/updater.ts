import type { Context, DynamoDBStreamEvent, ScheduledEvent } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { DynamoDBClient, ScanCommand } from '@aws-sdk/client-dynamodb';
import { loadAppleCredentials, loadGoogleCredentials } from './credentials';
import { updateGoogleObject } from './google';
import { loadCard } from './members';
import { sendApplePushes } from './push';
import {
  clearApplePushPending,
  clearGoogleHash,
  deleteRegistration,
  loadPassState,
  loadSweepCheckpoint,
  pushTargets,
  saveCardSnapshot,
  saveGoogleHash,
  savePassState,
  saveSweepCheckpoint,
} from './registry';
import { type RefreshDeps, refreshMember } from './refresh';
import { type SweepDeps, runSweep } from './sweep';

/**
 * Keeps issued passes current. Triggered two ways:
 *   - the lodge104-member_data DynamoDB stream (a member's record changed,
 *     e.g. they paid dues), for the members whose rows changed;
 *   - an hourly schedule that drives a resumable sweep of every issued pass (a card
 *     expires on its date without any record changing). The sweep checkpoints its
 *     progress, so one slow member or a large pass count can't stop it finishing;
 *     once a day's sweep is complete, later runs that day do nothing (see sweep.ts).
 */

const LOGO_URI = process.env['WALLET_LOGO_URI'];
const WALLET_TABLE = process.env['WALLET_TABLE_NAME'] ?? '';
const ddb = new DynamoDBClient({});

const deps: RefreshDeps = {
  state: {
    load: loadPassState,
    save: savePassState,
    saveGoogleHash,
    clearGoogleHash,
    clearApplePushPending,
    saveCardSnapshot,
  },
  loadCard,
  pushApple: async (serial) => {
    const creds = await loadAppleCredentials();
    const targets = await pushTargets(serial);
    const results = await sendApplePushes(
      creds,
      creds.passTypeIdentifier,
      targets.map((t) => t.pushToken),
    );
    // Apple says these devices no longer have the pass: stop tracking them.
    await Promise.all(
      targets
        .filter((t) => results.get(t.pushToken) === 'gone')
        .map((t) => deleteRegistration(t.deviceId, t.serialNumber)),
    );
    // Any failed push leaves the pending flag set so the next refresh retries.
    const failed = targets.filter(
      (t) => results.get(t.pushToken) !== 'sent' && results.get(t.pushToken) !== 'gone',
    );
    if (failed.length > 0) throw new Error(`${failed.length} Apple push(es) failed`);
  },
  updateGoogle: async (card, now) =>
    updateGoogleObject(card, await loadGoogleCredentials(), now, { logoUri: LOGO_URI }),
  log: (message, detail) => console.warn(message, detail ?? ''),
};

/** The distinct member IDs whose rows appear in a stream batch. */
export function memberIdsFromStream(event: DynamoDBStreamEvent): number[] {
  const ids = new Set<number>();
  for (const record of event.Records) {
    const keys = record.dynamodb?.Keys;
    if (!keys) continue;
    const id = Number(unmarshall(keys as Record<string, AttributeValue>)['BsaPersonId']);
    if (Number.isInteger(id) && id > 0) ids.add(id);
  }
  return [...ids];
}

/** One page of members who have a tracked pass, after `cursor` (a serialized scan key). */
async function issuedMemberPage(
  cursor: string | null,
): Promise<{ ids: number[]; nextCursor: string | null }> {
  const page = await ddb.send(
    new ScanCommand({
      TableName: WALLET_TABLE,
      FilterExpression: 'sk = :s',
      ExpressionAttributeValues: { ':s': { S: 'STATE' } },
      ProjectionExpression: 'pk',
      // A page of scanned items (before the filter), small enough to finish well within
      // the time budget even when every member in it is slow.
      Limit: SWEEP_PAGE_SIZE,
      ...(cursor
        ? {
            ExclusiveStartKey: JSON.parse(
              Buffer.from(cursor, 'base64url').toString('utf8'),
            ) as Record<string, AttributeValue>,
          }
        : {}),
    }),
  );
  const ids: number[] = [];
  for (const item of page.Items ?? []) {
    const id = Number(item['pk']?.S?.replace(/^PASS#/, ''));
    if (Number.isInteger(id) && id > 0) ids.push(id);
  }
  const nextCursor = page.LastEvaluatedKey
    ? Buffer.from(JSON.stringify(page.LastEvaluatedKey), 'utf8').toString('base64url')
    : null;
  return { ids, nextCursor };
}

const SWEEP_PAGE_SIZE = 50;

export const handler = async (
  event: DynamoDBStreamEvent | ScheduledEvent,
  context?: Pick<Context, 'getRemainingTimeInMillis'>,
): Promise<void> => {
  // Sandboxes must not touch real Wallet objects with the shared production credentials.
  if (process.env['WALLET_ENABLED'] !== 'true') return;
  const now = new Date();

  if ('Records' in event && Array.isArray(event.Records)) {
    let failures = 0;
    for (const id of memberIdsFromStream(event as DynamoDBStreamEvent)) {
      try {
        await refreshMember(id, deps, now);
      } catch (err) {
        // One member's failure must not block the rest of the batch...
        failures++;
        console.error('wallet-refresh-failed', {
          id,
          reason: err instanceof Error ? err.message : '',
        });
      }
    }
    // ...but it must not be acknowledged either: failing the invocation lets the
    // stream's retry and bisect settings isolate and retry the failed members.
    // (Refreshing is idempotent. A failed Apple push or Google update is not thrown
    // by refreshMember; it stays pending in the pass state for the next refresh.)
    if (failures > 0) throw new Error(`${failures} member refresh(es) failed`);
    return;
  }

  const sweepDeps: SweepDeps = {
    loadCheckpoint: loadSweepCheckpoint,
    saveCheckpoint: saveSweepCheckpoint,
    scanPage: issuedMemberPage,
    refresh: async (id) => void (await refreshMember(id, deps, now)),
    remainingMs: () => context?.getRemainingTimeInMillis() ?? 120_000,
    log: (message, detail) => console.error(message, detail ?? ''),
  };
  const outcome = await runSweep(sweepDeps, now);
  console.warn('wallet-sweep', { outcome });
};
