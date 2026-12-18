import type { DynamoDBStreamEvent, ScheduledEvent } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { DynamoDBClient, ScanCommand } from '@aws-sdk/client-dynamodb';
import { loadAppleCredentials, loadGoogleCredentials } from './credentials';
import { updateGoogleObject } from './google';
import { loadCard } from './members';
import { sendApplePushes } from './push';
import {
  clearApplePushPending,
  deleteRegistration,
  loadPassState,
  pushTargets,
  saveCardSnapshot,
  saveGoogleHash,
  savePassState,
} from './registry';
import { type RefreshDeps, refreshMember } from './refresh';

/**
 * Keeps issued passes current. Triggered two ways:
 *   - the lodge104-member_data DynamoDB stream (a member's record changed,
 *     e.g. they paid dues), for the members whose rows changed;
 *   - a daily schedule that re-checks every issued pass, because a card expires
 *     on its date without any record changing.
 */

const LOGO_URI = process.env['WALLET_LOGO_URI'];
const WALLET_TABLE = process.env['WALLET_TABLE_NAME'] ?? '';
const ddb = new DynamoDBClient({});

const deps: RefreshDeps = {
  state: {
    load: loadPassState,
    save: savePassState,
    saveGoogleHash,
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

/** Every member who has a tracked pass. */
async function issuedMemberIds(): Promise<number[]> {
  const ids: number[] = [];
  let ExclusiveStartKey: Record<string, AttributeValue> | undefined;
  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: WALLET_TABLE,
        FilterExpression: 'sk = :s',
        ExpressionAttributeValues: { ':s': { S: 'STATE' } },
        ProjectionExpression: 'pk',
        ExclusiveStartKey,
      }),
    );
    for (const item of page.Items ?? []) {
      const id = Number(item['pk']?.S?.replace(/^PASS#/, ''));
      if (Number.isInteger(id) && id > 0) ids.push(id);
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return ids;
}

export const handler = async (event: DynamoDBStreamEvent | ScheduledEvent): Promise<void> => {
  // Sandboxes must not touch real Wallet objects with the shared production credentials.
  if (process.env['WALLET_ENABLED'] !== 'true') return;
  const now = new Date();
  const ids =
    'Records' in event && Array.isArray(event.Records)
      ? memberIdsFromStream(event as DynamoDBStreamEvent)
      : await issuedMemberIds();

  for (const id of ids) {
    try {
      await refreshMember(id, deps, now);
    } catch (err) {
      // One member's failure must not block the rest (or poison the stream batch).
      console.error('wallet-refresh-failed', {
        id,
        reason: err instanceof Error ? err.message : '',
      });
    }
  }
};
