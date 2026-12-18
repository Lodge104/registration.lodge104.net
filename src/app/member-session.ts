import { Injectable, signal } from '@angular/core';
import type { PortalAction } from './api.service';

/**
 * Holds the signed lookup token, first name and portal-account details between
 * the start page and the events page. Kept in memory only (never in the URL or
 * storage), so a reload of the events page sends the member back to look
 * themselves up again.
 */
@Injectable({ providedIn: 'root' })
export class MemberSession {
  readonly lookupToken = signal<string | null>(null);
  readonly firstName = signal<string | null>(null);
  /** Which portal-account action applies to this member. */
  readonly action = signal<PortalAction | null>(null);
  /** The member's primary email on file (pre-fills the invitation). */
  readonly email = signal<string | null>(null);
  /** True only when the lookup confirmed the member's dues are current. */
  readonly duesCurrent = signal(false);

  set(
    lookupToken: string,
    firstName: string | null,
    action: PortalAction | null = null,
    email: string | null = null,
    duesCurrent = false,
  ): void {
    this.lookupToken.set(lookupToken);
    this.firstName.set(firstName);
    this.action.set(action);
    this.email.set(email);
    this.duesCurrent.set(duesCurrent);
  }

  clear(): void {
    this.lookupToken.set(null);
    this.firstName.set(null);
    this.action.set(null);
    this.email.set(null);
    this.duesCurrent.set(false);
  }
}
