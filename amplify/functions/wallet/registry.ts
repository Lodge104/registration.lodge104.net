import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { MembershipCard } from '../registration-api/membership-card';
import type { PassState } from './state';
import type { SweepCheckpoint } from './sweep';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

/**
 * Apple's PassKit web service needs to remember which devices hold which
 * passes, so it can tell them (via push) to refresh. One item per
 * (device, pass) registration:
 *
 *   pk = DEVICE#<deviceLibraryIdentifier>   sk = PASS#<serialNumber>   pushToken, passTypeIdentifier
 *   GSI "by-serial": serialNumber (hash) -> the devices holding that pass
 *
 * Also records a hash of the card last sent, so an unchanged card never
 * triggers a push.
 */

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env['WALLET_TABLE_NAME'] ?? '';
const SERIAL_INDEX = 'by-serial';

export interface Registration {
  deviceId: string;
  serialNumber: string;
  pushToken: string;
  passTypeIdentifier: string;
}

export const walletTable = () => {
  if (!TABLE) throw new Error('WALLET_TABLE_NAME is not configured');
  return TABLE;
};

export async function saveRegistration(r: Registration): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: walletTable(),
      Item: {
        pk: `DEVICE#${r.deviceId}`,
        sk: `PASS#${r.serialNumber}`,
        serialNumber: r.serialNumber,
        pushToken: r.pushToken,
        passTypeIdentifier: r.passTypeIdentifier,
        registeredAt: new Date().toISOString(),
      },
    }),
  );
}

/** Where the daily sweep got to (see sweep.ts). One item; its sort key isn't 'STATE', so pass scans skip it. */
const SWEEP_KEY = { pk: 'SWEEP#DAILY', sk: 'CHECKPOINT' };

export async function loadSweepCheckpoint(): Promise<SweepCheckpoint | null> {
  const { Item } = await ddb.send(
    new GetCommand({ TableName: walletTable(), Key: SWEEP_KEY, ConsistentRead: true }),
  );
  if (!Item) return null;
  return {
    day: String(Item['day']),
    cursor: typeof Item['cursor'] === 'string' ? Item['cursor'] : null,
    done: Item['done'] === true,
  };
}

export async function saveSweepCheckpoint(checkpoint: SweepCheckpoint): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: walletTable(),
      Item: {
        ...SWEEP_KEY,
        day: checkpoint.day,
        done: checkpoint.done,
        ...(checkpoint.cursor ? { cursor: checkpoint.cursor } : {}),
        updatedAt: new Date().toISOString(),
      },
    }),
  );
}

export async function deleteRegistration(deviceId: string, serialNumber: string): Promise<void> {
  await ddb.send(
    new DeleteCommand({
      TableName: walletTable(),
      Key: { pk: `DEVICE#${deviceId}`, sk: `PASS#${serialNumber}` },
    }),
  );
}

/** Serial numbers a device holds for a pass type, optionally only those changed after `since`. */
export async function serialsForDevice(
  deviceId: string,
  passTypeIdentifier: string,
): Promise<string[]> {
  const out: string[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: walletTable(),
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
        ExpressionAttributeValues: { ':pk': `DEVICE#${deviceId}`, ':p': 'PASS#' },
        ExclusiveStartKey,
      }),
    );
    for (const item of page.Items ?? []) {
      if (item['passTypeIdentifier'] === passTypeIdentifier) out.push(String(item['serialNumber']));
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return out;
}

/** Push tokens of every device holding `serialNumber`. */
export async function pushTargets(serialNumber: string): Promise<Registration[]> {
  const out: Registration[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: walletTable(),
        IndexName: SERIAL_INDEX,
        KeyConditionExpression: 'serialNumber = :s',
        ExpressionAttributeValues: { ':s': serialNumber },
        ExclusiveStartKey,
      }),
    );
    for (const i of page.Items ?? []) {
      out.push({
        deviceId: String(i['pk']).replace(/^DEVICE#/, ''),
        serialNumber,
        pushToken: String(i['pushToken']),
        passTypeIdentifier: String(i['passTypeIdentifier']),
      });
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return out;
}

/** The "last sent" record: what the card showed, when it changed, and what Google last got. */
export async function loadPassState(serialNumber: string): Promise<PassState | null> {
  const page = await ddb.send(
    new QueryCommand({
      TableName: walletTable(),
      // Strongly consistent: a device answering a push must see the state just written.
      ConsistentRead: true,
      KeyConditionExpression: 'pk = :pk AND sk = :sk',
      ExpressionAttributeValues: { ':pk': `PASS#${serialNumber}`, ':sk': 'STATE' },
    }),
  );
  const item = page.Items?.[0];
  if (!item) return null;
  return {
    hash: String(item['hash']),
    updatedAt: Number(item['updatedAt']),
    ...(item['googleHash'] ? { googleHash: String(item['googleHash']) } : {}),
    ...(item['applePushPending'] ? { applePushPending: true } : {}),
    ...(item['card'] ? { card: JSON.parse(String(item['card'])) as MembershipCard } : {}),
  };
}

export async function savePassState(
  serialNumber: string,
  hash: string,
  updatedAt: number,
  opts: { expectedUpdatedAt: number | null; applePushPending?: boolean; card?: MembershipCard },
): Promise<boolean> {
  // Overwrites the item, which also clears googleHash (Google is now behind), but only
  // if nobody else wrote since the caller read it (compare-and-swap on the revision).
  const expected = opts.expectedUpdatedAt;
  try {
    await ddb.send(
      new PutCommand({
        TableName: walletTable(),
        Item: {
          pk: `PASS#${serialNumber}`,
          sk: 'STATE',
          hash,
          updatedAt,
          ...(opts.applePushPending ? { applePushPending: true } : {}),
          ...(opts.card ? { card: JSON.stringify(opts.card) } : {}),
        },
        ...(expected === null
          ? { ConditionExpression: 'attribute_not_exists(pk)' }
          : {
              ConditionExpression: 'attribute_exists(pk) AND updatedAt = :expected',
              ExpressionAttributeValues: { ':expected': expected },
            }),
      }),
    );
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

export async function clearApplePushPending(serialNumber: string, hash: string): Promise<void> {
  await ddb
    .send(
      new UpdateCommand({
        TableName: walletTable(),
        Key: { pk: `PASS#${serialNumber}`, sk: 'STATE' },
        UpdateExpression: 'REMOVE applePushPending',
        ConditionExpression: 'attribute_exists(pk) AND #hash = :h',
        ExpressionAttributeNames: { '#hash': 'hash' },
        ExpressionAttributeValues: { ':h': hash },
      }),
    )
    .catch((err: unknown) => {
      // The card changed again meanwhile; that change set its own pending flag.
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    });
}

export async function saveCardSnapshot(
  serialNumber: string,
  hash: string,
  card: MembershipCard,
): Promise<void> {
  await ddb
    .send(
      new UpdateCommand({
        TableName: walletTable(),
        Key: { pk: `PASS#${serialNumber}`, sk: 'STATE' },
        UpdateExpression: 'SET card = :c',
        ConditionExpression: 'attribute_exists(pk) AND #hash = :h',
        ExpressionAttributeNames: { '#hash': 'hash' },
        ExpressionAttributeValues: { ':h': hash, ':c': JSON.stringify(card) },
      }),
    )
    .catch((err: unknown) => {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    });
}

/**
 * Records that Google now shows the card with `hash`. Returns false (writing nothing)
 * when the card has changed since, so the caller can tell its update may be stale.
 */
export async function saveGoogleHash(serialNumber: string, hash: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: walletTable(),
        Key: { pk: `PASS#${serialNumber}`, sk: 'STATE' },
        UpdateExpression: 'SET googleHash = :h',
        ConditionExpression: 'attribute_exists(pk) AND #hash = :h',
        ExpressionAttributeNames: { '#hash': 'hash' },
        ExpressionAttributeValues: { ':h': hash },
      }),
    );
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

export async function clearGoogleHash(serialNumber: string): Promise<void> {
  await ddb
    .send(
      new UpdateCommand({
        TableName: walletTable(),
        Key: { pk: `PASS#${serialNumber}`, sk: 'STATE' },
        UpdateExpression: 'REMOVE googleHash',
        ConditionExpression: 'attribute_exists(pk)',
      }),
    )
    .catch((err: unknown) => {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    });
}
