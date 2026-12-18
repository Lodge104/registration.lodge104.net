import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  type CardRecord,
  type MembershipCard,
  buildMembershipCard,
} from '../registration-api/membership-card';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const MEMBER_TABLE = process.env['MEMBER_DATA_TABLE_NAME'] ?? 'lodge104-member_data';

/** Every dues-year item for a member, projected to only what a card shows. */
export async function loadCardRecords(bsaPersonId: number): Promise<CardRecord[]> {
  const items: CardRecord[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: MEMBER_TABLE,
        // Strongly consistent: the stream updater re-reads right after a change, and an
        // eventually consistent read could still return the old card (then no update).
        ConsistentRead: true,
        KeyConditionExpression: 'BsaPersonId = :id',
        ExpressionAttributeValues: { ':id': bsaPersonId },
        ProjectionExpression: 'BsaPersonId, DuesYear, FirstName, LastName, #l, Chapter',
        ExpressionAttributeNames: { '#l': 'Level' },
        ExclusiveStartKey,
      }),
    );
    items.push(...((page.Items ?? []) as CardRecord[]));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/** The member's current card, or null when they have no usable record. */
export async function loadCard(bsaPersonId: number, now: Date): Promise<MembershipCard | null> {
  return buildMembershipCard(await loadCardRecords(bsaPersonId), now);
}
