import { CurrencyPipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import {
  ApiService,
  ServerBusyError,
  type ActiveOrdeal,
  type RegistrationEvent,
} from '../../api.service';
import { MemberSession } from '../../member-session';
import { CONTACT_EMAIL } from '../../site-config';

const LODGE_TIMEZONE = 'America/New_York';

export const MEMBERSHIP_CARD_URL = 'https://members.oa-scouting.org/membership-card';
export const PORTAL_URL = 'https://portal.oa-scouting.org/';

/**
 * The member dashboard: upcoming events any identified member can register for
 * (dues are added by the external registration), plus a portal-account sidebar.
 * Candidates only see Ordeal inductions and choose one; everyone else gets a
 * table with a Register button per event. Each button fetches that member's
 * LodgeMaster registration link and opens it in a new tab.
 */
@Component({
  selector: 'app-events',
  imports: [ReactiveFormsModule, NgTemplateOutlet, CurrencyPipe],
  templateUrl: './events.html',
})
export class Events implements OnInit {
  private readonly api = inject(ApiService);
  private readonly session = inject(MemberSession);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly inviteDialog = viewChild<ElementRef<HTMLElement>>('inviteDialog');
  /** The control that opened the invite dialog, refocused when it closes. */
  private inviteOpener: HTMLElement | null = null;

  constructor() {
    // Move focus into the dialog when it opens, and again when its content swaps
    // (form -> confirmation) since the focused element is removed.
    effect(() => {
      if (!this.inviteOpen()) return;
      this.inviteDone();
      afterNextRender(() => this.focusInviteDialog(), { injector: this.injector });
    });
  }
  protected readonly contactEmail = CONTACT_EMAIL;
  protected readonly firstName = this.session.firstName;
  protected readonly action = this.session.action;
  protected readonly duesCurrent = this.session.duesCurrent;
  protected readonly cardUrl = MEMBERSHIP_CARD_URL;

  // Add the membership card to Apple / Google Wallet
  protected readonly walletBusy = signal<'APPLE' | 'GOOGLE' | null>(null);
  protected readonly walletError = signal<string | null>(null);
  protected readonly portalUrl = PORTAL_URL;

  // Portal-account invitation modal
  protected readonly inviteOpen = signal(false);
  protected readonly inviteDone = signal(false);
  protected readonly emailControl = new FormControl('', {
    nonNullable: true,
    validators: [Validators.required, Validators.email, Validators.maxLength(254)],
  });
  protected readonly inviteBusy = signal(false);
  protected readonly inviteError = signal<string | null>(null);
  protected readonly sentTo = signal<string | null>(null);

  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly events = signal<RegistrationEvent[]>([]);
  protected readonly candidate = signal(false);
  protected readonly chapterName = signal<string | null>(null);
  /** Lodge-wide events (the first table). */
  protected readonly lodgeEvents = computed(() =>
    this.events().filter((e) => !e.chapterEvent && !e.nationalEvent && !e.sectionEvent),
  );
  /** The member's chapter events (the second table). */
  protected readonly chapterEvents = computed(() => this.events().filter((e) => !!e.chapterEvent));
  /** National Program events still to register for (the third table). */
  protected readonly nationalEvents = computed(() =>
    this.events().filter((e) => !!e.nationalEvent && !e.chapterEvent && !e.alreadyRegistered),
  );
  /** National Program events the member registered for: payment history and status. */
  protected readonly nationalRegistrations = computed(() =>
    this.events().filter((e) => !!e.nationalEvent && !e.chapterEvent && e.alreadyRegistered),
  );
  /** Section (Conclave) events: registered for on an outside site (the last table). */
  protected readonly sectionEvents = computed(() =>
    this.events().filter((e) => !!e.sectionEvent && !e.chapterEvent && !e.nationalEvent),
  );
  /** Candidates: the unfinished Ordeal they already hold (blocks all others). */
  protected readonly activeOrdeal = signal<ActiveOrdeal | null>(null);
  /** Ordeals a candidate may still pick (none while they hold one). */
  protected readonly selectableEvents = computed(() =>
    this.activeOrdeal()
      ? []
      : this.events().filter((e) => !e.alreadyRegistered && !e.registrationOpens),
  );
  /** Ordeals a candidate sees listed (open now, or opening later). */
  protected readonly listedOrdeals = computed(() =>
    this.activeOrdeal() ? [] : this.events().filter((e) => !e.alreadyRegistered),
  );

  /** Event currently fetching its link. */
  protected readonly busyEventId = signal<string | null>(null);
  /** Candidate's chosen Ordeal induction. */
  protected readonly selectedEventId = signal<string | null>(null);
  /** Per-event problem (link failed or pop-up blocked). */
  protected readonly rowError = signal<{ eventId: string; message: string } | null>(null);
  /** Manual link when the browser blocked the new tab. */
  protected readonly blockedLink = signal<{ eventId: string; link: string } | null>(null);

  async ngOnInit(): Promise<void> {
    const token = this.session.lookupToken();
    if (!token) {
      // Reloaded or opened directly: there is no member to list events for.
      await this.router.navigateByUrl('/');
      return;
    }
    await this.loadEvents(token);
  }

  /** Reloads the events in place (a page refresh would lose the session). */
  protected async retryLoad(): Promise<void> {
    const token = this.session.lookupToken();
    if (token && !this.loading()) await this.loadEvents(token);
  }

  private async loadEvents(token: string): Promise<void> {
    this.error.set(null);
    this.loading.set(true);
    try {
      const result = await this.api.listEvents(token);
      if (!result.success) {
        this.error.set(result.message);
        return;
      }
      this.events.set(result.events);
      this.candidate.set(result.candidate);
      this.chapterName.set(result.chapterName ?? null);
      this.activeOrdeal.set(result.candidate ? result.activeOrdeal : null);
      const selectable = this.selectableEvents();
      if (result.candidate && selectable.length === 1) {
        this.selectedEventId.set(selectable[0].id);
      }
    } catch (err) {
      console.error('listEvents failed', err);
      this.error.set(
        err instanceof ServerBusyError
          ? 'The site is very busy right now. Please wait a moment and try again.'
          : `We could not load upcoming events. Please try again, or email ${CONTACT_EMAIL}.`,
      );
    } finally {
      this.loading.set(false);
    }
  }

  protected selectEvent(eventId: string): void {
    this.selectedEventId.set(eventId);
    this.rowError.set(null);
    this.blockedLink.set(null);
  }

  /** Candidates: register for the selected Ordeal induction. */
  protected async registerSelected(): Promise<void> {
    const eventId = this.selectedEventId();
    if (eventId) await this.register(eventId);
  }

  /**
   * Opens a blank tab synchronously on click (so pop-up blockers allow it),
   * fetches the member's registration link, then points the tab at it.
   */
  protected async register(eventId: string): Promise<void> {
    const token = this.session.lookupToken();
    if (!token || this.busyEventId()) return;
    if (this.events().find((e) => e.id === eventId)?.alreadyRegistered) return;
    if (this.events().find((e) => e.id === eventId)?.registrationOpens) return;

    const tab = this.openTab();
    this.rowError.set(null);
    this.blockedLink.set(null);
    this.busyEventId.set(eventId);
    try {
      const result = await this.api.requestEventRegistrationLink(token, eventId);
      // A different member may have been looked up while this ran; don't open the
      // previous member's link in the new member's session.
      if (this.session.lookupToken() !== token) {
        tab?.close();
        return;
      }
      if (!result.success || !result.link) {
        tab?.close();
        this.rowError.set({ eventId, message: result.message });
        return;
      }
      if (tab && !tab.closed) {
        tab.opener = null;
        tab.location.href = result.link;
      } else {
        this.blockedLink.set({ eventId, link: result.link });
      }
    } catch (err) {
      console.error('requestEventRegistrationLink failed', err);
      tab?.close();
      this.rowError.set({
        eventId,
        message: `We could not get your registration link. Please try again, or email ${CONTACT_EMAIL}.`,
      });
    } finally {
      this.busyEventId.set(null);
    }
  }

  /**
   * Asks the API for a short-lived link, then goes to it: Apple's opens the
   * "Add to Wallet" sheet straight from the download, Google's redirects to
   * its "Save to Google Wallet" page. Same tab, so mobile browsers hand the
   * pass to the wallet app.
   */
  protected async addToWallet(wallet: 'APPLE' | 'GOOGLE'): Promise<void> {
    const token = this.session.lookupToken();
    if (!token || this.walletBusy()) return;
    this.walletError.set(null);
    this.walletBusy.set(wallet);
    try {
      const result = await this.api.requestWalletLink(token, wallet);
      if (!result.success || !result.url) {
        this.walletError.set(result.message);
        return;
      }
      // A different member may have been looked up while this ran; don't send
      // the window to the previous member's card.
      if (this.session.lookupToken() !== token) return;
      this.redirect(result.url);
    } catch (err) {
      console.error('requestWalletLink failed', err);
      this.walletError.set(
        `We could not add your card right now. Please try again, or email ${CONTACT_EMAIL}.`,
      );
    } finally {
      this.walletBusy.set(null);
    }
  }

  /** Isolated so tests can stub navigation. */
  protected redirect(url: string): void {
    window.location.assign(url);
  }

  protected openInvite(): void {
    const active = document.activeElement;
    this.inviteOpener = active instanceof HTMLElement ? active : null;
    this.emailControl.setValue(this.session.email() ?? '');
    this.emailControl.markAsUntouched();
    this.inviteError.set(null);
    this.inviteDone.set(false);
    this.inviteOpen.set(true);
  }

  protected closeInvite(): void {
    this.inviteOpen.set(false);
    const opener = this.inviteOpener;
    this.inviteOpener = null;
    // The opener may have been re-rendered (e.g. after a successful send); skip if gone.
    if (opener?.isConnected) opener.focus();
  }

  private static readonly FOCUSABLE =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  private inviteFocusables(): HTMLElement[] {
    const root = this.inviteDialog()?.nativeElement;
    return root ? Array.from(root.querySelectorAll<HTMLElement>(Events.FOCUSABLE)) : [];
  }

  private focusInviteDialog(): void {
    const root = this.inviteDialog()?.nativeElement;
    if (!root) return;
    (this.inviteFocusables()[0] ?? root).focus();
  }

  /** Escape closes the dialog; Tab / Shift+Tab wrap inside it. */
  protected onInviteKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!this.inviteBusy()) this.closeInvite();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = this.inviteFocusables();
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === this.inviteDialog()?.nativeElement)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  protected async submitInvite(): Promise<void> {
    this.emailControl.markAsTouched();
    const token = this.session.lookupToken();
    const action = this.action();
    if (this.emailControl.invalid || !token || this.inviteBusy()) return;
    if (action !== 'CREATE_ACCOUNT' && action !== 'RESEND_INVITE') return;

    this.inviteError.set(null);
    this.inviteBusy.set(true);
    try {
      const email = this.emailControl.value.trim();
      const result = await this.api.sendPortalInvite(token, email);
      if (result.success) {
        // The session may have moved on (cleared, or replaced by another member's
        // lookup) while the request ran; never write the old member back into it.
        if (this.session.lookupToken() !== token) return;
        const sent = result.email ?? email;
        this.sentTo.set(sent);
        this.inviteDone.set(true);
        // The member now has an invitation outstanding.
        this.session.set(
          token,
          this.session.firstName(),
          'RESEND_INVITE',
          sent,
          this.duesCurrent(),
        );
      } else {
        this.inviteError.set(result.message);
      }
    } catch (err) {
      console.error('sendPortalInvite failed', err);
      this.inviteError.set(
        `We could not send the email right now. Please try again, or email ${CONTACT_EMAIL}.`,
      );
    } finally {
      this.inviteBusy.set(false);
    }
  }

  /** "Mon, Jan 4, 2027" for a YYYY-MM-DD registration-opening date. */
  protected formatOpens(date: string): string {
    const d = new Date(`${date}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-US', {
      timeZone: 'UTC',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }

  /** "Sat, Dec 5, 2026" (one day) or "Sat, Dec 5 – Sun, Dec 6, 2026", in lodge time. */
  protected formatDates(event: RegistrationEvent): string {
    return this.formatRange(event.startDateTime, event.endDateTime);
  }

  protected formatRange(startIso: string | null, endIso: string | null): string {
    if (!startIso) return '';
    const start = new Date(startIso);
    const end = endIso ? new Date(endIso) : null;
    const day = (d: Date, withYear: boolean) =>
      d.toLocaleDateString('en-US', {
        timeZone: LODGE_TIMEZONE,
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        ...(withYear ? { year: 'numeric' } : {}),
      });
    if (Number.isNaN(start.getTime())) return '';
    if (!end || Number.isNaN(end.getTime()) || day(start, true) === day(end, true)) {
      return day(start, true);
    }
    return `${day(start, false)} – ${day(end, true)}`;
  }

  /** Whether any row has a general-information link (shows the details column). */
  protected hasDetails(rows: RegistrationEvent[]): boolean {
    return rows.some((e) => !!e.moreInfoUrl);
  }

  /** Isolated so tests can stub tab opening. */
  protected openTab(): Window | null {
    return window.open('', '_blank');
  }
}
