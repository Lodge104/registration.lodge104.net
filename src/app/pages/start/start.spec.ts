import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ApiService, type MemberLookup } from '../../api.service';
import { MemberSession } from '../../member-session';
import { Start } from './start';

const found = (over: Partial<MemberLookup> = {}): MemberLookup => ({
  status: 'FOUND',
  action: 'CREATE_ACCOUNT',
  firstName: 'Pat',
  email: 'pat@example.com',
  lookupToken: 'token',
  ...over,
});

describe('Start', () => {
  const lookupMember = vi.fn<ApiService['lookupMember']>();

  beforeEach(async () => {
    lookupMember.mockReset();
    sessionStorage.clear();
    await TestBed.configureTestingModule({
      imports: [Start],
      providers: [
        provideRouter([]),
        {
          provide: ApiService,
          useValue: { lookupMember },
        },
      ],
    }).compileComponents();
  });

  async function setup() {
    const fixture = TestBed.createComponent(Start);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const type = (selector: string, value: string) => {
      const input = el.querySelector<HTMLInputElement>(selector)!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    const submitBsa = async (id = '1234567') => {
      type('#bsaID', id);
      el.querySelectorAll('form')[0].dispatchEvent(new Event('submit'));
      await settle();
    };
    return { fixture, el, settle, type, submitBsa };
  }

  it('renders both identification options', async () => {
    const { el } = await setup();
    expect(el.querySelector('h2')?.textContent).toContain('You have two ways to get started.');
    expect(el.querySelectorAll('form').length).toBe(2);
    expect(el.querySelector('#bsaID')).toBeTruthy();
    expect(el.querySelector('#firstName')).toBeTruthy();
    expect(el.querySelector('#lastName')).toBeTruthy();
  });

  it('lists 12 months, 31 days and birth years from this year down to 1927', async () => {
    const { el } = await setup();
    const opts = (id: string) => el.querySelectorAll(`#${id} option:not([disabled])`);
    expect(opts('birthMonth').length).toBe(12);
    expect(opts('birthDay').length).toBe(31);
    const years = [...opts('birthYear')].map((o) => o.textContent?.trim());
    expect(years[0]).toBe(String(new Date().getFullYear()));
    expect(years.at(-1)).toBe('1927');
  });

  it('validates an empty Scouting Member ID without calling the API', async () => {
    const { el, settle } = await setup();
    el.querySelectorAll('form')[0].dispatchEvent(new Event('submit'));
    await settle();
    expect(el.querySelector('#bsaID')?.classList).toContain('input-error');
    expect(lookupMember).not.toHaveBeenCalled();
  });

  it('shows the contact message when no member matches', async () => {
    lookupMember.mockResolvedValue({ ...found(), status: 'NOT_FOUND', action: null });
    const { el, submitBsa } = await setup();
    await submitBsa();
    expect(lookupMember).toHaveBeenCalledWith({ bsaId: '1234567' });
    expect(el.querySelector('[role=alert]')?.textContent).toContain('registration@lodge104.net');
    expect(el.querySelector('.modal')).toBeNull();
  });

  it('looks up by name and birthdate in YYYY-MM-DD form', async () => {
    lookupMember.mockResolvedValue({ ...found(), status: 'NOT_FOUND', action: null });
    const { el, type, settle } = await setup();
    type('#firstName', 'Pat');
    type('#lastName', 'Scout');
    for (const [id, value] of [
      ['birthMonth', '3'],
      ['birthDay', '09'],
      ['birthYear', '2000'],
    ]) {
      const select = el.querySelector<HTMLSelectElement>(`#${id}`)!;
      select.value = value;
      select.dispatchEvent(new Event('change'));
    }
    el.querySelectorAll('form')[1].dispatchEvent(new Event('submit'));
    await settle();
    expect(lookupMember).toHaveBeenCalledWith({
      firstName: 'Pat',
      lastName: 'Scout',
      birthDate: '2000-03-09',
    });
  });

  it.each([
    'ACCOUNT_ACTIVE',
    'CREATE_ACCOUNT',
    'RESEND_INVITE',
    'UNDER_AGE',
    'UNKNOWN_AGE',
    'UNKNOWN',
  ] as const)('%s: goes straight to the dashboard with no front-page prompt', async (action) => {
    lookupMember.mockResolvedValue(found({ action, lookupToken: 'signed-token' }));
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const { el, submitBsa } = await setup();
    await submitBsa();

    expect(navigate).toHaveBeenCalledWith('/events');
    const session = TestBed.inject(MemberSession);
    expect(session.lookupToken()).toBe('signed-token');
    expect(session.firstName()).toBe('Pat');
    expect(session.action()).toBe(action);
    expect(session.email()).toBe('pat@example.com');
    expect(el.querySelector('.modal')).toBeNull();
    expect(el.querySelector('[role=alert]')).toBeNull();
  });

  it('keeps the lookup token out of storage', async () => {
    lookupMember.mockResolvedValue(found({ lookupToken: 'signed-token' }));
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const { submitBsa } = await setup();
    await submitBsa();
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain('signed-token');
  });

  it('shows a friendly error when the lookup request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    lookupMember.mockRejectedValue(new Error('boom'));
    const { el, submitBsa } = await setup();
    await submitBsa();
    expect(el.querySelector('[role=alert]')?.textContent).toContain('Something went wrong');
  });
});
