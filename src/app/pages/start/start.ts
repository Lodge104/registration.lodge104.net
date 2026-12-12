import { Component, inject, signal } from '@angular/core';
import { FormGroup, NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService, type MemberLookup, type WalletPlatform } from '../../api.service';
import { MemberSession } from '../../member-session';
import { CONTACT_EMAIL } from '../../site-config';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Oldest selectable birth year (matches the legacy site). */
const MIN_BIRTH_YEAR = 1927;
/** Youngest selectable birth year offset: every age can look up by name. */
const MIN_AGE_OFFSET = 0;

/** iPhone/iPad/Safari -> Apple Wallet; Samsung devices/browser -> Samsung Wallet; else Google. */
function detectPlatform(): WalletPlatform {
  if (typeof navigator === 'undefined') return 'GOOGLE';
  const ua = navigator.userAgent;
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1; // iPadOS
  if (
    /iPhone|iPad|iPod/.test(ua) ||
    touchMac ||
    (/Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua))
  ) {
    return 'APPLE';
  }
  if (/SamsungBrowser|\bSM-[A-Z0-9]+/.test(ua)) return 'SAMSUNG';
  return 'GOOGLE';
}

const WALLET_LABELS: Record<WalletPlatform, string> = {
  APPLE: 'Verify with Apple Wallet',
  GOOGLE: 'Verify with Google Wallet',
  SAMSUNG: 'Verify with Samsung Wallet',
};

/** The wallet flow can't run (server says unavailable, or no credential returned). */
class WalletUnavailable extends Error {}

@Component({
  selector: 'app-start',
  imports: [ReactiveFormsModule],
  templateUrl: './start.html',
})
export class Start {
  private readonly fb = inject(NonNullableFormBuilder);
  private readonly api = inject(ApiService);
  private readonly session = inject(MemberSession);
  private readonly router = inject(Router, { optional: true });

  protected readonly contactEmail = CONTACT_EMAIL;
  protected readonly months = MONTHS.map((label, i) => ({ value: String(i + 1), label }));
  protected readonly days = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'));
  protected readonly years = (() => {
    const newest = new Date().getFullYear() - MIN_AGE_OFFSET;
    return Array.from({ length: newest - MIN_BIRTH_YEAR + 1 }, (_, i) => String(newest - i));
  })();

  // Field names mirror the legacy site's query parameters.
  protected readonly bsaIdForm = this.fb.group({
    bsaID: ['', [Validators.required, Validators.pattern(/^\d+$/)]],
  });

  protected readonly nameForm = this.fb.group({
    firstName: ['', Validators.required],
    lastName: ['', Validators.required],
    birthMonth: ['', Validators.required],
    birthDay: ['', Validators.required],
    birthYear: ['', Validators.required],
  });

  protected readonly bsaIdSubmitted = signal(false);
  protected readonly nameSubmitted = signal(false);

  /** True while a lookup request is in flight. */
  protected readonly loading = signal(false);
  /** Page-level message (not found, errors). */
  protected readonly notice = signal<string | null>(null);

  protected async verifyBsaId(): Promise<void> {
    this.bsaIdSubmitted.set(true);
    if (this.bsaIdForm.invalid) return;
    await this.lookup({ bsaId: this.bsaIdForm.getRawValue().bsaID.trim() });
  }

  protected async verifyNameBirthdate(): Promise<void> {
    this.nameSubmitted.set(true);
    if (this.nameForm.invalid) return;
    const v = this.nameForm.getRawValue();
    await this.lookup({
      firstName: v.firstName.trim(),
      lastName: v.lastName.trim(),
      birthDate: `${v.birthYear}-${v.birthMonth.padStart(2, '0')}-${v.birthDay}`,
    });
  }

  private async lookup(args: Parameters<ApiService['lookupMember']>[0]): Promise<void> {
    await this.run(() => this.api.lookupMember(args), 'lookupMember');
  }

  /** True when the browser supports the W3C Digital Credentials API. */
  protected readonly walletSupported =
    typeof window !== 'undefined' && 'DigitalCredential' in window;

  /** Apple devices get Apple's wallet; Samsung devices Samsung's; everything else Google's. */
  protected readonly platform: WalletPlatform = detectPlatform();
  protected readonly walletLabel = WALLET_LABELS[this.platform];

  /** Whether this device's wallet is switched on server-side (per-wallet feature flag). */
  protected readonly walletEnabled = signal(false);

  constructor() {
    if (this.walletSupported) void this.loadWalletAvailability();
  }

  private async loadWalletAvailability(): Promise<void> {
    try {
      const flags = await this.api.walletAvailability();
      this.walletEnabled.set(
        { APPLE: flags.apple, GOOGLE: flags.google, SAMSUNG: flags.samsung }[this.platform],
      );
    } catch (err) {
      console.error('walletAvailability failed', err); // keep the button hidden
    }
  }

  protected async verifyWithWallet(): Promise<void> {
    const platform = this.platform;
    // Must start inside the click handler (user gesture).
    await this.run(async () => {
      const request = await this.api.createWalletRequest(platform);
      if (!request.success || !request.requestJson || !request.nonce) {
        throw new WalletUnavailable(request.message);
      }
      const nonce = request.nonce;
      const credential = (await navigator.credentials.get({
        digital: JSON.parse(request.requestJson),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any)) as { data?: unknown } | null;
      const data = credential?.data;
      if (!data) throw new WalletUnavailable('No credential was returned.');
      const response = typeof data === 'string' ? data : JSON.stringify(data);
      return this.api.verifyWalletCredential(platform, nonce, response);
    }, 'wallet');
  }

  private async run(fetch: () => Promise<MemberLookup>, label: string): Promise<void> {
    this.notice.set(null);
    this.loading.set(true);
    try {
      const result = await fetch();

      if (result.status !== 'FOUND' || !result.lookupToken) {
        this.notice.set(
          label === 'wallet'
            ? `We couldn't match your ID. Please enter your details manually, or email ${CONTACT_EMAIL} for help.`
            : `We could not find a matching record. Please email ${CONTACT_EMAIL} for help.`,
        );
        return;
      }

      // Every identified member gets the dashboard, whatever their age,
      // dues or portal-account status.
      this.session.set(
        result.lookupToken,
        result.firstName,
        result.action,
        result.email,
        result.duesCurrent === true,
      );
      await this.router?.navigateByUrl('/events');
    } catch (err) {
      if (err instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(err.name)) {
        return; // the user cancelled the wallet prompt
      }
      console.error(`${label} failed`, err);
      this.notice.set(
        err instanceof WalletUnavailable
          ? 'Wallet verification is not available right now. Please enter your details manually.'
          : `Something went wrong while looking you up. Please try again, or email ${CONTACT_EMAIL}.`,
      );
    } finally {
      this.loading.set(false);
    }
  }

  protected invalid(form: 'bsaIdForm' | 'nameForm', control: string): boolean {
    const group: FormGroup = this[form];
    const submitted = form === 'bsaIdForm' ? this.bsaIdSubmitted() : this.nameSubmitted();
    const ctrl = group.get(control);
    return !!ctrl && ctrl.invalid && (submitted || ctrl.touched);
  }
}
