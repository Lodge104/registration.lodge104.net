import { Component, inject, signal } from '@angular/core';
import { FormGroup, NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService, ServerBusyError } from '../../api.service';
import { MemberSession } from '../../member-session';
import { CONTACT_EMAIL } from '../../site-config';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Oldest selectable birth year (matches the legacy site). */
const MIN_BIRTH_YEAR = 1927;
/** Youngest selectable birth year offset: every age can look up by name. */
const MIN_AGE_OFFSET = 0;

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
    this.notice.set(null);
    this.loading.set(true);
    try {
      const result = await this.api.lookupMember(args);

      if (result.status !== 'FOUND' || !result.lookupToken) {
        this.notice.set(
          `We could not find a matching record. Please email ${CONTACT_EMAIL} for help.`,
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
      console.error('lookupMember failed', err);
      this.notice.set(
        err instanceof ServerBusyError
          ? 'The site is very busy right now. Please wait a moment and try again.'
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
