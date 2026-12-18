import { Injectable } from '@angular/core';
import { generateClient } from 'aws-amplify/data';
import type { Schema } from '../../amplify/data/resource';

export type LookupStatus = 'FOUND' | 'NOT_FOUND' | 'AMBIGUOUS';
export type PortalAction =
  'ACCOUNT_ACTIVE' | 'CREATE_ACCOUNT' | 'RESEND_INVITE' | 'UNDER_AGE' | 'UNKNOWN_AGE' | 'UNKNOWN';

export interface MemberLookup {
  status: LookupStatus;
  action: PortalAction | null;
  firstName: string | null;
  email: string | null;
  lookupToken: string | null;
  duesCurrent?: boolean | null;
}

export interface InviteResult {
  success: boolean;
  message: string;
  email: string | null;
  expiresAt: string | null;
}

export interface RegistrationEvent {
  id: string;
  name: string;
  location: string | null;
  startDateTime: string;
  endDateTime: string | null;
  /** The member already has a registration for this event. */
  alreadyRegistered: boolean;
  /** YYYY-MM-DD online registration opens; set only while not yet open. */
  registrationOpens?: string | null;
  /** A chapter event (shown in the member's chapter table). */
  chapterEvent?: boolean | null;
  /** A National Program event (shown in its own table). */
  nationalEvent?: boolean | null;
  /** General-information link for the event. */
  moreInfoUrl?: string | null;
  /** A section event (Conclave): registered for on an external site. */
  sectionEvent?: boolean | null;
  /** Section events: the external member registration page. */
  registrationUrl?: string | null;
  /** Amount still owed for the member's registration; null when unknown. */
  balanceDue?: number | null;
  /** The registration's fee; null when unknown. */
  totalFee?: number | null;
  /** Payments made toward the registration, oldest first. */
  payments?: RegistrationPayment[] | null;
}

export interface RegistrationPayment {
  amount: number;
  /** YYYY-MM-DD */
  date?: string | null;
  method?: string | null;
}

export interface ActiveOrdeal {
  id: string;
  name: string;
  startDateTime: string | null;
  endDateTime: string | null;
}

export interface EventListResult {
  success: boolean;
  message: string;
  /** True when only Ordeal inductions are offered (the member is a candidate). */
  candidate: boolean;
  events: RegistrationEvent[];
  /** Candidates only: the unfinished Ordeal they're already registered for. */
  activeOrdeal: ActiveOrdeal | null;
  /** The member's chapter, titling the chapter-events table. */
  chapterName?: string | null;
}

export interface EventLinkResult {
  success: boolean;
  message: string;
  link: string | null;
}

export interface WalletLinkResult {
  success: boolean;
  message: string;
  url: string | null;
}

export interface LookupArgs {
  bsaId?: string;
  firstName?: string;
  lastName?: string;
  /** ISO date, YYYY-MM-DD */
  birthDate?: string;
}

/**
 * Wrapper around the Amplify Data client for the Lambda-backed operations
 * defined in amplify/data/resource.ts. The client is created lazily so the
 * service can be constructed (e.g. in tests) before Amplify is configured.
 */
@Injectable({ providedIn: 'root' })
export class ApiService {
  private _client: ReturnType<typeof generateClient<Schema>> | undefined;

  private get client() {
    return (this._client ??= generateClient<Schema>());
  }

  async lookupMember(args: LookupArgs): Promise<MemberLookup> {
    return withRetry(async () => {
      const { data, errors } = await this.client.queries.lookupMember(args);
      if (errors?.length || !data) throw toError(errors);
      return data as MemberLookup;
    });
  }

  async sendPortalInvite(lookupToken: string, email: string): Promise<InviteResult> {
    const { data, errors } = await this.client.mutations.sendPortalInvite({ lookupToken, email });
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as InviteResult;
  }

  async listEvents(lookupToken: string): Promise<EventListResult> {
    const result = await withRetry(async () => {
      const { data, errors } = await this.client.queries.listEvents({ lookupToken });
      if (errors?.length || !data) throw toError(errors);
      return data as EventListResult;
    });
    return {
      ...result,
      events: (result.events ?? []).filter(Boolean),
      activeOrdeal: result.activeOrdeal ?? null,
    };
  }

  async requestWalletLink(
    lookupToken: string,
    wallet: 'APPLE' | 'GOOGLE',
  ): Promise<WalletLinkResult> {
    const { data, errors } = await this.client.queries.requestWalletLink({ lookupToken, wallet });
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as WalletLinkResult;
  }

  async requestEventRegistrationLink(
    lookupToken: string,
    eventId: string,
  ): Promise<EventLinkResult> {
    const { data, errors } = await this.client.queries.requestEventRegistrationLink({
      lookupToken,
      eventId,
    });
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as EventLinkResult;
  }
}

function describe(errors: ReadonlyArray<{ message: string }> | undefined): string {
  return errors?.map((e) => e.message).join('; ') || 'No response from the server.';
}

/** The service is overloaded (throttled or rate limited); retrying shortly may succeed. */
export class ServerBusyError extends Error {
  constructor(message = 'The server is busy.') {
    super(message);
    this.name = 'ServerBusyError';
  }
}

const BUSY_PATTERN = /rate exceeded|throttl|too many requests|toomanyrequests|\b429\b/i;

/**
 * Whether a GraphQL error list or thrown error means "busy". AppSync reports a
 * throttled Lambda resolver as `Lambda:IllegalArgument` (or a rate-exceeded
 * message); the WAF rate limit answers with HTTP 429.
 */
export function isBusy(err: unknown): boolean {
  if (err instanceof ServerBusyError) return true;
  const list = Array.isArray(err) ? err : [err];
  return list.some((e) => {
    const { errorType, message, name } = (e ?? {}) as {
      errorType?: unknown;
      message?: unknown;
      name?: unknown;
    };
    const text = [errorType, message, name].filter((v) => typeof v === 'string').join(' ');
    return errorType === 'Lambda:IllegalArgument' || BUSY_PATTERN.test(text);
  });
}

function toError(
  errors: ReadonlyArray<{ message: string; errorType?: string }> | undefined,
): Error {
  return isBusy(errors ?? []) ? new ServerBusyError(describe(errors)) : new Error(describe(errors));
}

/** Delays (ms) before each retry of a busy, read-only request. */
export const RETRY_DELAYS_MS = [500, 1500, 3000];

/**
 * Runs a read-only request, retrying with jittered backoff while the server is
 * busy. Other failures are thrown at once. Only use for requests that are
 * safe to repeat (no side effects).
 */
export async function withRetry<T>(
  run: () => Promise<T>,
  delays: readonly number[] = RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      const busy = isBusy(err);
      if (!busy || attempt >= delays.length) {
        throw busy && !(err instanceof ServerBusyError) ? new ServerBusyError() : err;
      }
      await sleep(delays[attempt] * (0.75 + Math.random() * 0.5));
    }
  }
}
