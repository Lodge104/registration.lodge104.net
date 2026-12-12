import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  type QueryCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DEFAULT_LODGE_TIMEZONE, ageOn, duesStatus } from './lodge-date';
import {
  type EligibleEvent,
  type EventItem,
  activeOrdealRegistration,
  eligibleEvents,
  isCandidate,
  isEventEligible,
  registeredEventIds,
  registrationState,
} from './events';
import { signLookupToken, verifyLookupToken } from './lookup-token';
import { signWalletLink, type WalletKind } from './wallet-link';
import { buildRosterIndex, createRosterCache, rosterKey, type RosterItem } from './roster';
import {
  WalletVerificationError,
  buildWalletRequest,
  familyNameCandidates,
  givenNameCandidates,
  isWalletEnabled,
  isWalletProvider,
  readerFromPem,
  verifyWalletResponse,
} from './wallet-verify';
import { certificatesFromPem } from './wallet-crypto';
import { openWalletState, sealWalletState } from './wallet-state';

/*
 * Single Lambda behind three AppSync operations:
 *
 *   lookupMember(bsaId | firstName+lastName+birthDate)
 *     -> finds the member in lodge104-member_data and reports which portal
 *        action applies (PortalAction). Returns NOT_FOUND / AMBIGUOUS rather
 *        than throwing so the UI can show the right message.
 *
 *   sendPortalInvite(lookupToken, email)
 *     -> verifies the signed lookupToken, re-resolves the member server-side
 *        (never trusts a client-supplied OalmId), then calls the LodgeMaster
 *        "account/add" (No Account) or "account/resendinvite" (Invitation
 *        Sent) endpoint with the session cookies from lodge104-keys.
 *
 *   listEvents / requestEventRegistrationLink(lookupToken[, eventId])
 *     -> the event dashboard for any identified member (any age or dues
 *        status; the external registration adds dues). Candidates see only
 *        Ordeal inductions; Vigil inductions are limited to Vigil members.
 *
 * Security notes:
 *   - The API is public (API key); abuse is limited by a WAF rate limit and a
 *     Lambda concurrency cap (see amplify/backend.ts), not by this code.
 *   - Follow-up calls need an HMAC-signed lookupToken (see lookup-token.ts), so
 *     a caller cannot forge one for an arbitrary member.
 *   - Operations with external side effects (LodgeMaster invites / dues links)
 *     only run when SIDE_EFFECTS_ENABLED=true, which backend.ts sets for real
 *     branch deployments only, never for personal sandboxes.
 *   - Responses expose only what the UI needs: first name, a portal action, and
 *     the primary email (to pre-fill the confirmation popup, per requirements).
 *   - Cookie values are never logged.
 */

const {
  MEMBER_DATA_TABLE_NAME = 'lodge104-member_data',
  KEYS_TABLE_NAME = 'lodge104-keys',
  EVENT_DATA_TABLE_NAME = 'lodge104-event_data',
  LODGEMASTER_BASE_URL = 'https://lodgemaster-client.oa-scouting.org',
  MIN_PORTAL_AGE = '13',
  DUES_TIMEZONE = DEFAULT_LODGE_TIMEZONE,
  LOOKUP_TOKEN_SECRET_ARN,
  WALLET_LINK_SECRET_ARN,
  WALLET_SERVICE_URL,
  WALLET_ID_SECRET_PREFIX = 'lodge104/registration/wallet-id',
  WALLET_ORIGIN = 'https://registration.lodge104.net',
  SIDE_EFFECTS_ENABLED,
  WALLET_APPLE_ENABLED,
  WALLET_GOOGLE_ENABLED,
  WALLET_SAMSUNG_ENABLED,
  EVENT_ATTENDEES_TABLE_NAME = 'lodge104-event_attendees',
  EVENT_ATTENDEES_MEMBER_INDEX = 'BsaPersonId-index',
  REGISTRATION_LOOKUP_TIMEOUT_MS = '6000',
  ROSTER_CACHE_TTL_SECONDS = '300',
} = process.env;

const XSRF_TOKEN_COOKIE = 'XSRF-TOKEN';
/** LodgeMaster lists a member's registrations from this date forward (i.e. all of them). */
const REGISTRATION_HISTORY_FROM = '1915-1-1';
const REGISTRATION_LINK_ORIGIN = 'https://members.oa-scouting.org';

/** Default-deny: only an explicit "true" (set by backend.ts) enables side effects. */
const sideEffectsEnabled = SIDE_EFFECTS_ENABLED === 'true';
const SIDE_EFFECTS_DISABLED_MESSAGE =
  'This environment is read-only, so emails and registration links are disabled here.';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secrets = new SecretsManagerClient({});

// ---------------------------------------------------------------------------
// Lookup-token signing key (Secrets Manager, created per deployment by backend.ts)
// ---------------------------------------------------------------------------

let tokenKey: Promise<Buffer> | undefined;

function getTokenKey(): Promise<Buffer> {
  tokenKey ??= loadTokenKey().catch((err: unknown) => {
    tokenKey = undefined; // don't cache a failure
    throw err;
  });
  return tokenKey;
}

async function loadTokenKey(): Promise<Buffer> {
  if (!LOOKUP_TOKEN_SECRET_ARN) throw new Error('LOOKUP_TOKEN_SECRET_ARN is not configured');
  const { SecretString } = await secrets.send(
    new GetSecretValueCommand({ SecretId: LOOKUP_TOKEN_SECRET_ARN }),
  );
  if (!SecretString) throw new Error('The lookup token secret has no value');
  return Buffer.from(SecretString, 'utf8');
}

/** Tests only: supply (or clear) the signing key instead of reading Secrets Manager. */
export function setLookupTokenKeyForTesting(key: Buffer | undefined): void {
  tokenKey = key ? Promise.resolve(key) : undefined;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Exact values stored in lodge104-member_data.PortalAccount. */
const PORTAL_ACCOUNT = {
  active: 'Account Claimed And Active',
  none: 'No Account',
  invited: 'Invitation Sent',
} as const;

export type LookupStatus = 'FOUND' | 'NOT_FOUND' | 'AMBIGUOUS';
export type PortalAction =
  'ACCOUNT_ACTIVE' | 'CREATE_ACCOUNT' | 'RESEND_INVITE' | 'UNDER_AGE' | 'UNKNOWN_AGE' | 'UNKNOWN';

export interface LookupResult {
  status: LookupStatus;
  action: PortalAction | null;
  firstName: string | null;
  email: string | null;
  lookupToken: string | null;
  /** Whether the member's dues cover the current dues year (null when not found). */
  duesCurrent: boolean | null;
}

export interface InviteResult {
  success: boolean;
  message: string;
  email: string | null;
  expiresAt: string | null;
}

export interface EventListResult {
  success: boolean;
  message: string;
  /** True when only Ordeal inductions are offered (the member is a candidate). */
  candidate: boolean;
  /** The member's chapter, titling the chapter-events table (null when unknown). */
  chapterName: string | null;
  events: EligibleEvent[];
  /**
   * Candidates only: the unfinished Ordeal they're already registered for.
   * While set, they can't register for any other Ordeal.
   */
  activeOrdeal: {
    id: string;
    name: string;
    startDateTime: string | null;
    endDateTime: string | null;
  } | null;
}

export interface WalletLinkResult {
  success: boolean;
  message: string;
  url: string | null;
}

export interface EventLinkResult {
  success: boolean;
  message: string;
  link: string | null;
}

interface MemberRecord {
  BsaPersonId: number;
  DuesYear: number;
  OalmId?: number;
  FirstName?: string;
  LastName?: string;
  DateOfBirth?: string;
  PortalAccount?: string;
  EmailPrimaryAddress?: string | null;
  Chapter?: string | null;
  Level?: string | null;
}

interface LookupArgs {
  bsaId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  birthDate?: string | null;
}

interface InviteArgs {
  lookupToken: string;
  email: string;
}

interface EventListArgs {
  lookupToken: string;
}

interface WalletLinkArgs {
  lookupToken: string;
  wallet: string;
}

interface EventLinkArgs {
  lookupToken: string;
  eventId: string;
}

interface WalletRequestArgs {
  platform: string;
}

interface WalletVerifyArgs {
  platform: string;
  nonce: string;
  response: string;
}

export interface WalletRequestResult {
  success: boolean;
  message: string;
  /** JSON for navigator.credentials.get({ digital: ... }). */
  requestJson: string | null;
  nonce: string | null;
}

type OperationArgs =
  | LookupArgs
  | InviteArgs
  | EventListArgs
  | EventLinkArgs
  | WalletLinkArgs
  | WalletRequestArgs
  | WalletVerifyArgs;
type OperationResult =
  | LookupResult
  | InviteResult
  | EventListResult
  | EventLinkResult
  | WalletLinkResult
  | WalletRequestResult
  | WalletAvailabilityResult;

type FieldName =
  | 'lookupMember'
  | 'sendPortalInvite'
  | 'listEvents'
  | 'requestEventRegistrationLink'
  | 'requestWalletLink'
  | 'createWalletRequest'
  | 'verifyWalletCredential'
  | 'walletAvailability';

/**
 * Amplify Data's generated resolver invokes the function with a flat payload
 * (`{ typeName, fieldName, arguments, identity, source, request, prev }`),
 * NOT the standard AppSync direct-Lambda event with `info.fieldName`. Accept
 * both so the handler works however AppSync invokes it.
 */
interface ResolverEvent<TArgs> {
  fieldName?: string;
  info?: { fieldName?: string };
  arguments?: TArgs;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export const handler = async (event: ResolverEvent<OperationArgs>): Promise<OperationResult> => {
  const field = (event.fieldName ?? event.info?.fieldName) as FieldName | undefined;
  const args = event.arguments ?? {};
  switch (field) {
    case 'lookupMember':
      return lookupMember(args as LookupArgs);
    case 'sendPortalInvite':
      return sendPortalInvite(args as InviteArgs);
    case 'listEvents':
      return listEvents(args as EventListArgs);
    case 'requestEventRegistrationLink':
      return requestEventRegistrationLink(args as EventLinkArgs);
    case 'requestWalletLink':
      return requestWalletLink(args as WalletLinkArgs);
    case 'createWalletRequest':
      return createWalletRequest(args as WalletRequestArgs);
    case 'verifyWalletCredential':
      return verifyWalletCredential(args as WalletVerifyArgs);
    case 'walletAvailability':
      return walletAvailability();
    default:
      throw new Error(`Unsupported field: ${String(field)}`);
  }
};

// ---------------------------------------------------------------------------
// lookupMember
// ---------------------------------------------------------------------------

export async function lookupMember(args: LookupArgs, now = new Date()): Promise<LookupResult> {
  const matches = await findMembers(args);
  const people = groupByPerson(matches);

  if (people.size === 0) return notFound('NOT_FOUND');
  if (people.size > 1) return notFound('AMBIGUOUS');

  const [bsaPersonId, records] = [...people.entries()][0];
  const member = latestRecord(records);
  const action = portalAction(member, now);

  return {
    status: 'FOUND',
    action,
    firstName: clean(member.FirstName) || null,
    email: clean(member.EmailPrimaryAddress) || null,
    lookupToken: signLookupToken(bsaPersonId, now, await getTokenKey()),
    duesCurrent: duesStatus(member, now, DUES_TIMEZONE).current,
  };
}

// ---------------------------------------------------------------------------
// Wallet mobile-ID (see wallet-verify.ts). Each wallet has its own flag
// (WALLET_APPLE_ENABLED / WALLET_GOOGLE_ENABLED / WALLET_SAMSUNG_ENABLED).
// ---------------------------------------------------------------------------

const walletFlags = {
  APPLE: WALLET_APPLE_ENABLED,
  GOOGLE: WALLET_GOOGLE_ENABLED,
  SAMSUNG: WALLET_SAMSUNG_ENABLED,
};

export interface WalletAvailabilityResult {
  apple: boolean;
  google: boolean;
  samsung: boolean;
}

/** Which wallet buttons the start page may show. */
export async function walletAvailability(): Promise<WalletAvailabilityResult> {
  return {
    apple: isWalletEnabled('APPLE', walletFlags),
    google: isWalletEnabled('GOOGLE', walletFlags),
    samsung: isWalletEnabled('SAMSUNG', walletFlags),
  };
}

export async function createWalletRequest(
  args: WalletRequestArgs,
  now = new Date(),
): Promise<WalletRequestResult> {
  const unavailable = (message: string): WalletRequestResult => ({
    success: false,
    message,
    requestJson: null,
    nonce: null,
  });
  if (!isWalletProvider(args.platform) || !isWalletEnabled(args.platform, walletFlags)) {
    return unavailable('Wallet verification is not available.');
  }
  try {
    // Apple only answers signed (reader-authenticated) requests; the others work unsigned.
    const reader =
      args.platform === 'APPLE'
        ? readerFromPem(
            await walletSecret(`${args.platform.toLowerCase()}/reader-certificate`),
            await walletSecret(`${args.platform.toLowerCase()}/reader-private-key`),
          )
        : undefined;
    if (args.platform === 'APPLE' && !reader) {
      return unavailable('Wallet verification is not available yet.');
    }
    const built = await buildWalletRequest({ origin: WALLET_ORIGIN, reader });
    const state = sealWalletState(
      {
        k: built.recipientJwk,
        e: built.encryptionInfo,
        o: WALLET_ORIGIN,
        p: args.platform,
        t: now.getTime(),
      },
      Buffer.from(await requiredWalletSecret('request-state-key'), 'utf8'),
    );
    return { success: true, message: 'OK', requestJson: built.requestJson, nonce: state };
  } catch (err) {
    console.error('createWalletRequest failed', err instanceof Error ? err.name : 'error');
    return unavailable('Wallet verification is not available right now.');
  }
}

/** A wallet secret by its name under WALLET_ID_SECRET_PREFIX; cached per container. */
const walletSecretCache = new Map<string, Promise<string | undefined>>();
function walletSecret(name: string): Promise<string | undefined> {
  let cached = walletSecretCache.get(name);
  if (!cached) {
    cached = secrets
      .send(new GetSecretValueCommand({ SecretId: `${WALLET_ID_SECRET_PREFIX}/${name}` }))
      .then((r) => r.SecretString)
      .catch((err: unknown) => {
        walletSecretCache.delete(name); // don't cache a failure
        throw err;
      });
    walletSecretCache.set(name, cached);
  }
  return cached;
}

async function requiredWalletSecret(name: string): Promise<string> {
  const value = await walletSecret(name);
  if (!value) throw new Error(`Wallet secret ${name} has no value`);
  return value;
}

/** Tests only. */
export function clearWalletSecretCacheForTesting(): void {
  walletSecretCache.clear();
}

export async function verifyWalletCredential(
  args: WalletVerifyArgs,
  now = new Date(),
): Promise<LookupResult> {
  if (!isWalletProvider(args.platform) || !isWalletEnabled(args.platform, walletFlags)) {
    return notFound('NOT_FOUND');
  }
  let identity;
  try {
    // `nonce` is the sealed request state from createWalletRequest.
    const state = openWalletState(
      args.nonce,
      Buffer.from(await requiredWalletSecret('request-state-key'), 'utf8'),
      now,
    );
    if (!state || state.p !== args.platform) return notFound('NOT_FOUND');
    identity = await verifyWalletResponse({
      response: args.response,
      origin: state.o,
      encryptionInfo: state.e,
      recipientJwk: state.k,
      trustedRoots: certificatesFromPem((await walletSecret('trust/iaca-roots')) ?? ''),
      now,
    });
  } catch (err) {
    if (!(err instanceof WalletVerificationError)) {
      console.error('verifyWalletCredential failed', err instanceof Error ? err.name : 'error');
    }
    return notFound('NOT_FOUND');
  }
  // Try spelling variants; stop at the first that matches exactly one person.
  for (const firstName of givenNameCandidates(identity.givenName)) {
    for (const lastName of familyNameCandidates(identity.familyName)) {
      const result = await lookupMember(
        { firstName, lastName, birthDate: identity.birthDate },
        now,
      );
      if (result.status !== 'NOT_FOUND') return result;
    }
  }
  return notFound('NOT_FOUND');
}

async function findMembers(args: LookupArgs): Promise<MemberRecord[]> {
  const bsaId = clean(args.bsaId);
  if (bsaId) {
    if (!/^\d{1,12}$/.test(bsaId)) return [];
    return queryByBsaId(Number(bsaId));
  }

  const firstName = clean(args.firstName);
  const lastName = clean(args.lastName);
  const birthDate = clean(args.birthDate);
  if (!firstName || !lastName || !birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) {
    return [];
  }
  return findByNameAndBirthdate(firstName, lastName, birthDate);
}

async function queryByBsaId(bsaPersonId: number): Promise<MemberRecord[]> {
  const items: MemberRecord[] = [];
  let ExclusiveStartKey: QueryCommandOutput['LastEvaluatedKey'];
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: MEMBER_DATA_TABLE_NAME,
        KeyConditionExpression: 'BsaPersonId = :id',
        ExpressionAttributeValues: { ':id': bsaPersonId },
        ExclusiveStartKey,
      }),
    );
    items.push(...((page.Items ?? []) as MemberRecord[]));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/**
 * The table is keyed on BsaPersonId only (and is owned by another stack, so we
 * don't add an index to it). Name + birthdate lookups therefore use a small
 * in-memory index of who-matches-what, rebuilt from one projected scan at most
 * every ROSTER_CACHE_TTL_SECONDS per Lambda container (see roster.ts) instead
 * of scanning the table on every public request. The matched member's record
 * is then read live by ID, so portal status and dues are never stale.
 */
const getRoster = createRosterCache(loadRoster, Number(ROSTER_CACHE_TTL_SECONDS) * 1000);

async function loadRoster() {
  const items: RosterItem[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: MEMBER_DATA_TABLE_NAME,
        ProjectionExpression: 'BsaPersonId, FirstName, LastName, DateOfBirth',
        ExclusiveStartKey,
      }),
    );
    items.push(...((page.Items ?? []) as RosterItem[]));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return buildRosterIndex(items);
}

async function findByNameAndBirthdate(
  firstName: string,
  lastName: string,
  birthDate: string,
): Promise<MemberRecord[]> {
  const ids = (await getRoster()).get(rosterKey(firstName, lastName, birthDate));
  if (!ids) return [];
  // Two people is already "ambiguous"; never fan out further than that.
  const found = await Promise.all([...ids].slice(0, 2).map(queryByBsaId));
  return found.flat();
}

/** A member has one item per dues year; collapse to one entry per person. */
function groupByPerson(records: MemberRecord[]): Map<number, MemberRecord[]> {
  const people = new Map<number, MemberRecord[]>();
  for (const r of records) {
    const list = people.get(r.BsaPersonId) ?? [];
    list.push(r);
    people.set(r.BsaPersonId, list);
  }
  return people;
}

/**
 * PortalAccount can differ between a person's dues-year items (the sync only
 * refreshes recent years), so use the item with the newest DuesYear.
 */
function latestRecord(records: MemberRecord[]): MemberRecord {
  return records.reduce((a, b) => (b.DuesYear > a.DuesYear ? b : a));
}

export function portalAction(member: MemberRecord, now: Date): PortalAction {
  const age = ageOn(member.DateOfBirth, now, DUES_TIMEZONE);
  if (age === null) return 'UNKNOWN_AGE';
  if (age < Number(MIN_PORTAL_AGE)) return 'UNDER_AGE';

  switch (clean(member.PortalAccount)) {
    case PORTAL_ACCOUNT.active:
      return 'ACCOUNT_ACTIVE';
    case PORTAL_ACCOUNT.none:
      return 'CREATE_ACCOUNT';
    case PORTAL_ACCOUNT.invited:
      return 'RESEND_INVITE';
    default:
      return 'UNKNOWN';
  }
}

function notFound(status: Exclude<LookupStatus, 'FOUND'>): LookupResult {
  return {
    status,
    action: null,
    firstName: null,
    email: null,
    lookupToken: null,
    duesCurrent: null,
  };
}

// ---------------------------------------------------------------------------
// sendPortalInvite
// ---------------------------------------------------------------------------

export async function sendPortalInvite(args: InviteArgs, now = new Date()): Promise<InviteResult> {
  if (!sideEffectsEnabled) return failure(SIDE_EFFECTS_DISABLED_MESSAGE);

  const email = clean(args.email).toLowerCase();
  if (!isValidEmail(email)) {
    return failure('Please enter a valid email address.');
  }

  const bsaPersonId = verifyLookupToken(args.lookupToken, now, await getTokenKey());
  if (bsaPersonId === null) {
    return failure('Your session has expired. Please look yourself up again.');
  }

  const records = await queryByBsaId(bsaPersonId);
  if (records.length === 0) {
    return failure('We could not find your member record. Please look yourself up again.');
  }
  const member = latestRecord(records);
  const action = portalAction(member, now);

  let endpoint: 'add' | 'resendinvite';
  if (action === 'CREATE_ACCOUNT') endpoint = 'add';
  else if (action === 'RESEND_INVITE') endpoint = 'resendinvite';
  else return failure('A portal invitation cannot be sent for this member.');

  if (!member.OalmId) {
    return failure('Your member record is missing a LodgeMaster ID.');
  }

  const response = await callLodgeMaster<LodgeMasterInviteResponse>(
    'POST',
    `/api/members/${encodeURIComponent(String(member.OalmId))}/account/${endpoint}`,
    { email },
  );

  return {
    success: true,
    message: response.statusText ?? 'Invitation Sent',
    email: response.regEmail ?? email,
    expiresAt: response.regCodeExpirationTime ?? null,
  };
}

function failure(message: string): InviteResult {
  return { success: false, message, email: null, expiresAt: null };
}

// ---------------------------------------------------------------------------
// listEvents / requestEventRegistrationLink
// ---------------------------------------------------------------------------

/**
 * Any uniquely identified member, re-checked server-side from a signed lookup
 * token. Age and dues status don't matter here (the external registration adds
 * dues); event-level rules live in isEventEligible. The registration link is
 * specific to the member, so both operations reload the member from the token.
 */
async function eventEligibleMember(
  lookupToken: string,
  now: Date,
): Promise<{ member: MemberRecord } | { message: string }> {
  const bsaPersonId = verifyLookupToken(lookupToken, now, await getTokenKey());
  if (bsaPersonId === null) {
    return { message: 'Your session has expired. Please look yourself up again.' };
  }
  const records = await queryByBsaId(bsaPersonId);
  if (records.length === 0) {
    return { message: 'We could not find your member record. Please look yourself up again.' };
  }
  return { member: latestRecord(records) };
}

/**
 * Event ids the member is registered for. LodgeMaster is asked first because
 * it is live (lodge104-event_data and the attendees table are synced too
 * rarely to know about a registration made minutes ago). If that call fails or
 * times out, fall back to the synced lodge104-event_attendees table so the
 * dashboard still works, at the cost of possibly missing a very recent
 * registration. If both fail, the error propagates rather than guessing "not
 * registered", which could offer a duplicate or a second Ordeal.
 */
async function loadRegisteredEventIds(member: MemberRecord): Promise<Set<number>> {
  try {
    return await loadRegisteredEventIdsFromLodgeMaster(member);
  } catch (err) {
    console.warn('LodgeMaster registration lookup failed; using the attendees table', {
      reason: err instanceof Error ? err.message : 'unknown',
    });
    return loadRegisteredEventIdsFromTable(member.BsaPersonId);
  }
}

async function loadRegisteredEventIdsFromLodgeMaster(member: MemberRecord): Promise<Set<number>> {
  if (!member.OalmId) throw new Error('Member record has no LodgeMaster ID');
  const registrations = await callLodgeMaster<unknown>(
    'GET',
    `/api/members/${encodeURIComponent(String(member.OalmId))}/events/${REGISTRATION_HISTORY_FROM}`,
    undefined,
    Number(REGISTRATION_LOOKUP_TIMEOUT_MS),
  );
  // LodgeMaster answers with a JSON array; anything else is a bad response,
  // not "no registrations".
  if (!Array.isArray(registrations)) throw new Error('Unexpected LodgeMaster response');
  return registeredEventIds(registrations);
}

/** The synced lodge104-event_attendees table, via its BsaPersonId index (keys only). */
async function loadRegisteredEventIdsFromTable(bsaPersonId: number): Promise<Set<number>> {
  const ids = new Set<number>();
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: EVENT_ATTENDEES_TABLE_NAME,
        IndexName: EVENT_ATTENDEES_MEMBER_INDEX,
        KeyConditionExpression: 'BsaPersonId = :id',
        ExpressionAttributeValues: { ':id': bsaPersonId },
        ProjectionExpression: 'eventId',
        ExclusiveStartKey,
      }),
    );
    for (const item of page.Items ?? []) {
      if (typeof item['eventId'] === 'number') ids.add(item['eventId']);
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return ids;
}

/** Everything the event operations need about one member, loaded in parallel. */
async function memberEventContext(member: MemberRecord, now: Date) {
  const [allEvents, registered] = await Promise.all([loadEvents(), loadRegisteredEventIds(member)]);
  const activeOrdeal = isCandidate(member)
    ? activeOrdealRegistration(allEvents, registered, now, DUES_TIMEZONE)
    : null;
  return { allEvents, registered, activeOrdeal };
}

/** lodge104-event_data is small (~170 items), so a projected scan is fine. */
async function loadEvents(): Promise<EventItem[]> {
  const items: EventItem[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: EVENT_DATA_TABLE_NAME,
        ProjectionExpression:
          'id, #name, #type, chapter, eventLocation, startDateTime, endDateTime, isModernEvent, ' +
          'isOnlineRegEnabled, isHiddenFromCalendar, isCalendarOnly, isOrdealInduction, ' +
          'isVigilInduction, onlineRegStartDate, onlineRegEndDate',
        ExpressionAttributeNames: { '#name': 'name', '#type': 'type' },
        ExclusiveStartKey,
      }),
    );
    items.push(...((page.Items ?? []) as EventItem[]));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

export async function listEvents(args: EventListArgs, now = new Date()): Promise<EventListResult> {
  const checked = await eventEligibleMember(args.lookupToken, now);
  if ('message' in checked) {
    return {
      success: false,
      message: checked.message,
      candidate: false,
      chapterName: null,
      events: [],
      activeOrdeal: null,
    };
  }
  const { member } = checked;
  const { allEvents, registered, activeOrdeal } = await memberEventContext(member, now);
  const events = eligibleEvents(allEvents, member, now, DUES_TIMEZONE, registered);
  return {
    success: true,
    message: events.length ? 'ok' : 'No events are open for registration right now.',
    candidate: isCandidate(member),
    chapterName: clean(member.Chapter) || null,
    events,
    activeOrdeal: activeOrdeal
      ? {
          id: String(activeOrdeal.id),
          name: clean(activeOrdeal.name) || 'your Ordeal',
          startDateTime: activeOrdeal.startDateTime ?? null,
          endDateTime: activeOrdeal.endDateTime ?? null,
        }
      : null,
  };
}

export async function requestEventRegistrationLink(
  args: EventLinkArgs,
  now = new Date(),
): Promise<EventLinkResult> {
  const linkFailure = (message: string): EventLinkResult => ({
    success: false,
    message,
    link: null,
  });
  if (!sideEffectsEnabled) return linkFailure(SIDE_EFFECTS_DISABLED_MESSAGE);

  const eventId = clean(args.eventId);
  if (!/^\d{1,15}$/.test(eventId)) return linkFailure('That event could not be found.');

  const checked = await eventEligibleMember(args.lookupToken, now);
  if ('message' in checked) return linkFailure(checked.message);
  const { member } = checked;

  // Re-check this specific event against the same rules as the list, so a
  // caller can't request a link for an event they aren't allowed to see,
  // are already registered for, or (candidates) while holding another Ordeal.
  const { allEvents, registered, activeOrdeal } = await memberEventContext(member, now);
  const event = allEvents.find((e) => e.id === Number(eventId));
  if (!event || !isEventEligible(event, member, now, DUES_TIMEZONE)) {
    return linkFailure('Registration for that event is not open right now.');
  }
  switch (registrationState(Number(eventId), member, registered, activeOrdeal)) {
    case 'registered':
      return linkFailure('You are already registered for this event.');
    case 'blocked':
      return linkFailure(
        `You are already registered for ${clean(activeOrdeal?.name) || 'an Ordeal'}. ` +
          'Candidates can register for only one Ordeal at a time.',
      );
  }
  if (!member.OalmId) return linkFailure('Your member record is missing a LodgeMaster ID.');

  const response = await callLodgeMaster<{ link?: string }>(
    'GET',
    `/api/events/members/member/${encodeURIComponent(String(member.OalmId))}` +
      `/event/${encodeURIComponent(eventId)}/registrationlink`,
  );
  const link = response.link ?? '';
  if (!link.startsWith(`${REGISTRATION_LINK_ORIGIN}/`)) {
    console.error('Unexpected event registration link from LodgeMaster', {
      eventId,
      hasLink: Boolean(link),
    });
    throw new Error('LodgeMaster did not return a registration link. Please try again later.');
  }
  return { success: true, message: 'Registration link created', link };
}

// ---------------------------------------------------------------------------
// requestWalletLink
// ---------------------------------------------------------------------------

let walletLinkKey: Promise<Buffer> | undefined;
function getWalletLinkKey(): Promise<Buffer> {
  walletLinkKey ??= (async () => {
    if (!WALLET_LINK_SECRET_ARN) throw new Error('WALLET_LINK_SECRET_ARN is not configured');
    const { SecretString } = await secrets.send(
      new GetSecretValueCommand({ SecretId: WALLET_LINK_SECRET_ARN }),
    );
    if (!SecretString) throw new Error('The wallet link secret has no value');
    return Buffer.from(SecretString, 'utf8');
  })().catch((err: unknown) => {
    walletLinkKey = undefined; // don't cache a failure
    throw err;
  });
  return walletLinkKey;
}

/**
 * A five-minute link to the wallet service that adds the member's card to
 * Apple or Google Wallet. Only issued for members whose dues are current,
 * re-checked here from the signed lookup token. The link itself carries a
 * different signed token (see wallet-link.ts), never the lookup token.
 */
export async function requestWalletLink(
  args: WalletLinkArgs,
  now = new Date(),
): Promise<WalletLinkResult> {
  const fail = (message: string): WalletLinkResult => ({ success: false, message, url: null });

  const wallet = clean(args.wallet).toUpperCase();
  const kind: WalletKind | null =
    wallet === 'APPLE' ? 'apple' : wallet === 'GOOGLE' ? 'google' : null;
  if (!kind) return fail('Choose Apple Wallet or Google Wallet.');
  if (!WALLET_SERVICE_URL) return fail('Wallet cards are not available right now.');

  const bsaPersonId = verifyLookupToken(args.lookupToken, now, await getTokenKey());
  if (bsaPersonId === null) return fail('Your session has expired. Please look yourself up again.');

  const records = await queryByBsaId(bsaPersonId);
  if (records.length === 0) {
    return fail('We could not find your member record. Please look yourself up again.');
  }
  if (!duesStatus(latestRecord(records), now, DUES_TIMEZONE).current) {
    return fail('Your membership card is available once your dues are current.');
  }

  const token = signWalletLink(kind, bsaPersonId, now, await getWalletLinkKey());
  const base = WALLET_SERVICE_URL.replace(/\/$/, '');
  const path = kind === 'apple' ? '/apple/pass' : '/google/save';
  return { success: true, message: 'ok', url: `${base}${path}?t=${encodeURIComponent(token)}` };
}

// ---------------------------------------------------------------------------
// LodgeMaster client
// ---------------------------------------------------------------------------

interface LodgeMasterInviteResponse {
  statusCode?: number;
  statusText?: string;
  regEmail?: string;
  regCodeExpirationTime?: string;
}

/** Every cookie in lodge104-keys, read fresh (the scraper rotates them). */
async function loadSessionCookies(): Promise<Record<string, string>> {
  const cookies: Record<string, string> = {};
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new ScanCommand({ TableName: KEYS_TABLE_NAME, ExclusiveStartKey }));
    for (const item of page.Items ?? []) {
      if (typeof item['name'] === 'string' && typeof item['value'] === 'string') {
        cookies[item['name']] = item['value'];
      }
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  if (!cookies[XSRF_TOKEN_COOKIE]) {
    throw new Error(`${KEYS_TABLE_NAME} has no ${XSRF_TOKEN_COOKIE} cookie`);
  }
  return cookies;
}

function lodgeMasterHeaders(cookies: Record<string, string>): Record<string, string> {
  return {
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: LODGEMASTER_BASE_URL,
    Referer: `${LODGEMASTER_BASE_URL}/`,
    Cookie: Object.entries(cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; '),
    'X-XSRF-TOKEN': cookies[XSRF_TOKEN_COOKIE],
  };
}

function mergeSetCookies(cookies: Record<string, string>, response: Response): void {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(';', 1);
    const idx = pair.indexOf('=');
    if (idx > 0) cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
}

async function callLodgeMaster<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  /** Abort each request after this many ms (default: wait for the Lambda timeout). */
  timeoutMs?: number,
): Promise<T> {
  const signal = timeoutMs ? () => AbortSignal.timeout(timeoutMs) : () => undefined;
  const cookies = await loadSessionCookies();

  // The stored cookies alone are rejected until the SPA's startup call has
  // been made; it also returns refreshed XSRF/auth cookies to use instead
  // (same flow as members.lodgemaster.lambda.lodge104.net).
  const login = await fetch(`${LODGEMASTER_BASE_URL}/api/app/login`, {
    method: 'POST',
    headers: lodgeMasterHeaders(cookies),
    body: '',
    redirect: 'manual',
    signal: signal(),
  });
  if (login.status !== 200) {
    console.error('LodgeMaster /api/app/login failed', { status: login.status });
    throw new Error('Unable to reach LodgeMaster right now. Please try again later.');
  }
  mergeSetCookies(cookies, login);

  const response = await fetch(`${LODGEMASTER_BASE_URL}${path}`, {
    method,
    headers: lodgeMasterHeaders(cookies),
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    redirect: 'manual',
    signal: signal(),
  });
  const text = await response.text();
  if (response.status !== 200) {
    console.error('LodgeMaster request failed', { path, status: response.status });
    throw new Error('LodgeMaster could not complete the request. Please try again later.');
  }
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    return {} as T;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clean(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
