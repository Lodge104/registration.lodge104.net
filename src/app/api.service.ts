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

export interface WalletAvailability {
  apple: boolean;
  google: boolean;
  samsung: boolean;
}

export type WalletPlatform = 'APPLE' | 'GOOGLE' | 'SAMSUNG';

export interface WalletRequestResult {
  success: boolean;
  message: string;
  requestJson: string | null;
  nonce: string | null;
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
    const { data, errors } = await this.client.queries.lookupMember(args);
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as MemberLookup;
  }

  async walletAvailability(): Promise<WalletAvailability> {
    const { data, errors } = await this.client.queries.walletAvailability();
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as WalletAvailability;
  }

  async createWalletRequest(platform: WalletPlatform): Promise<WalletRequestResult> {
    const { data, errors } = await this.client.queries.createWalletRequest({ platform });
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as WalletRequestResult;
  }

  async verifyWalletCredential(
    platform: WalletPlatform,
    nonce: string,
    response: string,
  ): Promise<MemberLookup> {
    const { data, errors } = await this.client.queries.verifyWalletCredential({
      platform,
      nonce,
      response,
    });
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as MemberLookup;
  }

  async sendPortalInvite(lookupToken: string, email: string): Promise<InviteResult> {
    const { data, errors } = await this.client.mutations.sendPortalInvite({ lookupToken, email });
    if (errors?.length || !data) throw new Error(describe(errors));
    return data as InviteResult;
  }

  async listEvents(lookupToken: string): Promise<EventListResult> {
    const { data, errors } = await this.client.queries.listEvents({ lookupToken });
    if (errors?.length || !data) throw new Error(describe(errors));
    const result = data as EventListResult;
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
