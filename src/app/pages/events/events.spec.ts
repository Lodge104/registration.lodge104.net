import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import {
  ApiService,
  type ActiveOrdeal,
  type PortalAction,
  type EventListResult,
  type RegistrationEvent,
} from '../../api.service';
import { MemberSession } from '../../member-session';
import { Events } from './events';

const event = (over: Partial<RegistrationEvent> = {}): RegistrationEvent => ({
  id: '1000000191',
  name: '2027 NOAC',
  location: 'Out of Council',
  startDateTime: '2027-07-26T13:00:00.0000000Z',
  endDateTime: '2027-08-01T13:00:00.0000000Z',
  alreadyRegistered: false,
  ...over,
});
const LINK = 'https://members.oa-scouting.org/link/member?token=abc';

/** A cell's text without the mobile-only field label. */
function cellText(td: Element): string | undefined {
  const copy = td.cloneNode(true) as Element;
  copy.querySelectorAll('[data-mobile-label]').forEach((n) => n.remove());
  return copy.textContent?.trim();
}

describe('Events', () => {
  const listEvents = vi.fn<ApiService['listEvents']>();
  const requestEventRegistrationLink = vi.fn<ApiService['requestEventRegistrationLink']>();
  const sendPortalInvite = vi.fn<ApiService['sendPortalInvite']>();
  const requestWalletLink = vi.fn<ApiService['requestWalletLink']>();

  beforeEach(async () => {
    listEvents.mockReset();
    requestEventRegistrationLink.mockReset();
    sendPortalInvite.mockReset();
    requestWalletLink.mockReset();
    await TestBed.configureTestingModule({
      imports: [Events],
      providers: [
        provideRouter([]),
        {
          provide: ApiService,
          useValue: {
            listEvents,
            requestEventRegistrationLink,
            sendPortalInvite,
            requestWalletLink,
          },
        },
      ],
    }).compileComponents();
  });

  async function setup(
    result: EventListResult | null,
    token: string | null = 'signed-token',
    action: PortalAction | null = 'ACCOUNT_ACTIVE',
    email: string | null = 'pat@example.com',
    duesCurrent = false,
  ) {
    const session = TestBed.inject(MemberSession);
    session.clear();
    if (token) session.set(token, 'Pat', action, email, duesCurrent);
    if (result) listEvents.mockResolvedValue(result);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);

    const fixture = TestBed.createComponent(Events);
    const fakeTab = { closed: false, opener: {}, location: { href: '' }, close: vi.fn() };
    const component = fixture.componentInstance as unknown as { openTab(): Window | null };
    const redirect = vi
      .spyOn(component as unknown as { redirect(u: string): void }, 'redirect')
      .mockImplementation(() => undefined);
    const openTab = vi
      .spyOn(component, 'openTab')
      .mockImplementation(() => fakeTab as unknown as Window);
    const settle = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    await settle();
    return {
      el: fixture.nativeElement as HTMLElement,
      navigate,
      openTab,
      fakeTab,
      redirect,
      settle,
      fixture,
    };
  }

  const list = (
    events: RegistrationEvent[],
    candidate = false,
    activeOrdeal: ActiveOrdeal | null = null,
  ): EventListResult => ({
    success: true,
    message: 'ok',
    candidate,
    events,
    activeOrdeal,
  });

  it('sends the member back to the start page when there is no session', async () => {
    const { navigate } = await setup(null, null);
    expect(navigate).toHaveBeenCalledWith('/');
    expect(listEvents).not.toHaveBeenCalled();
  });

  it('shows a table with name, location, date and a Register button', async () => {
    const { el } = await setup(list([event()]));
    expect(listEvents).toHaveBeenCalledWith('signed-token');
    const row = el.querySelector('tbody tr')!;
    const cells = [...row.querySelectorAll('td')].map(cellText);
    expect(cells[0]).toBe('2027 NOAC');
    expect(cells[1]).toBe('Out of Council');
    expect(cells[2]).toBe('Mon, Jul 26 – Sun, Aug 1, 2027');
    expect(row.querySelector('button')?.textContent).toContain('Register');
  });

  it('shows a single date for a one-day event and a dash for a missing location', async () => {
    const { el } = await setup(
      list([
        event({
          location: null,
          startDateTime: '2026-12-18T00:00:00.0000000Z',
          endDateTime: '2026-12-18T02:00:00.0000000Z',
        }),
      ]),
    );
    const cells = [...el.querySelectorAll('tbody td')].map(cellText);
    expect(cells[1]).toBe('—');
    // 00:00 UTC on Dec 18 is still Dec 17 in the lodge's time zone.
    expect(cells[2]).toBe('Thu, Dec 17, 2026');
  });

  it('opens the registration link in a new tab', async () => {
    requestEventRegistrationLink.mockResolvedValue({ success: true, message: 'ok', link: LINK });
    const { el, settle, openTab, fakeTab } = await setup(list([event()]));
    el.querySelector<HTMLButtonElement>('tbody button')!.click();
    await settle();

    expect(openTab).toHaveBeenCalledTimes(1);
    expect(requestEventRegistrationLink).toHaveBeenCalledWith('signed-token', '1000000191');
    expect(fakeTab.location.href).toBe(LINK);
    expect(fakeTab.opener).toBeNull();
  });

  it('does not open the previous member\'s link when another member was looked up meanwhile', async () => {
    let finish!: (v: Awaited<ReturnType<ApiService['requestEventRegistrationLink']>>) => void;
    requestEventRegistrationLink.mockReturnValue(new Promise((r) => (finish = r)));
    const { el, settle, fakeTab } = await setup(list([event()]));
    el.querySelector<HTMLButtonElement>('tbody button')!.click();
    await settle();

    TestBed.inject(MemberSession).set('new-token', 'Sam', 'ACCOUNT_ACTIVE', null, true);
    finish({ success: true, message: 'ok', link: LINK });
    await settle();
    expect(fakeTab.location.href).not.toBe(LINK);
    expect(fakeTab.close).toHaveBeenCalled();
  });

  it('offers a manual link when the pop-up is blocked', async () => {
    requestEventRegistrationLink.mockResolvedValue({ success: true, message: 'ok', link: LINK });
    const { el, settle, openTab } = await setup(list([event()]));
    openTab.mockReturnValue(null);
    el.querySelector<HTMLButtonElement>('tbody button')!.click();
    await settle();
    expect(el.querySelector<HTMLAnchorElement>('tbody a[target=_blank]')?.href).toBe(LINK);
  });

  it('closes the blank tab and shows the message when no link is returned', async () => {
    requestEventRegistrationLink.mockResolvedValue({
      success: false,
      message: 'Registration for that event is not open right now.',
      link: null,
    });
    const { el, settle, fakeTab } = await setup(list([event()]));
    el.querySelector<HTMLButtonElement>('tbody button')!.click();
    await settle();
    expect(fakeTab.close).toHaveBeenCalled();
    expect(el.querySelector('tbody [role=alert]')?.textContent).toContain('not open');
  });

  it('shows an empty state when nothing is open', async () => {
    const { el } = await setup(list([]));
    expect(el.querySelector('table')).toBeNull();
    expect(el.querySelector('[role=status]')?.textContent).toContain(
      'no events open for online registration',
    );
  });

  it('shows the server message when the list is refused', async () => {
    const { el } = await setup({
      success: false,
      message: 'Your session has expired. Please look yourself up again.',
      candidate: false,
      events: [],
      activeOrdeal: null,
    });
    expect(el.querySelector('[role=alert]')?.textContent).toContain('session has expired');
  });

  it('shows an "already registered" warning instead of the Register button', async () => {
    const { el } = await setup(
      list([event({ id: '1', name: 'Banquet' }), event({ id: '2', alreadyRegistered: true })]),
    );
    const rows = el.querySelectorAll('tbody tr');
    expect(rows[0].querySelector('button')?.textContent).toContain('Register');
    expect(rows[1].querySelector('button')).toBeNull();
    expect(rows[1].textContent).toContain('Already registered');
  });

  describe('candidates', () => {
    const inductions = [
      event({ id: '1', name: 'Spring Ordeal', startDateTime: '2027-04-09T22:00:00Z' }),
      event({ id: '2', name: 'Fall Ordeal', startDateTime: '2027-10-08T22:00:00Z' }),
    ];

    it('lists Ordeal inductions to choose from, with Register disabled until one is picked', async () => {
      const { el } = await setup(list(inductions, true));
      expect(el.querySelector('h2')?.textContent).toContain('Choose your Ordeal');
      expect(el.querySelector('table')).toBeNull();
      expect(el.querySelectorAll('input[type=radio]').length).toBe(2);
      expect(el.querySelector<HTMLButtonElement>('button.btn')!.disabled).toBe(true);
    });

    it('fetches the link for the chosen induction', async () => {
      requestEventRegistrationLink.mockResolvedValue({ success: true, message: 'ok', link: LINK });
      const { el, settle, fakeTab } = await setup(list(inductions, true));
      const radios = el.querySelectorAll<HTMLInputElement>('input[type=radio]');
      radios[1].click();
      await settle();
      const button = el.querySelector<HTMLButtonElement>('button.btn')!;
      expect(button.disabled).toBe(false);
      button.click();
      await settle();

      expect(requestEventRegistrationLink).toHaveBeenCalledWith('signed-token', '2');
      expect(fakeTab.location.href).toBe(LINK);
    });

    it('pre-selects the only induction when there is just one', async () => {
      const { el } = await setup(list([inductions[0]], true));
      expect(el.querySelector<HTMLInputElement>('input[type=radio]')!.checked).toBe(true);
      expect(el.querySelector<HTMLButtonElement>('button.btn')!.disabled).toBe(false);
    });

    it('explains when no Ordeal inductions are open', async () => {
      const { el } = await setup(list([], true));
      expect(el.querySelector('[role=status]')?.textContent).toContain('no Ordeal inductions');
    });

    it('blocks every other Ordeal while one registration is unfinished', async () => {
      const held: ActiveOrdeal = {
        id: '1',
        name: 'Spring Ordeal',
        startDateTime: '2027-04-09T22:00:00Z',
        endDateTime: '2027-04-11T16:00:00Z',
      };
      const { el } = await setup(
        list([{ ...inductions[0], alreadyRegistered: true }, inductions[1]], true, held),
      );
      const notice = el.querySelector('[data-testid=active-ordeal]')!;
      expect(notice.textContent).toContain("You're already registered for");
      expect(notice.textContent).toContain('Spring Ordeal');
      expect(notice.textContent).toContain('Fri, Apr 9 – Sun, Apr 11, 2027');
      expect(el.querySelectorAll('input[type=radio]').length).toBe(0);
      expect(el.querySelector('button.btn')).toBeNull();
    });

    it('blocks the candidate even if the held Ordeal is no longer open for registration', async () => {
      const held: ActiveOrdeal = {
        id: '9',
        name: 'Winter Ordeal',
        startDateTime: '2027-01-15T22:00:00Z',
        endDateTime: '2027-01-17T16:00:00Z',
      };
      const { el } = await setup(list(inductions, true, held));
      expect(el.querySelector('[data-testid=active-ordeal]')?.textContent).toContain(
        'Winter Ordeal',
      );
      expect(el.querySelectorAll('input[type=radio]').length).toBe(0);
    });
  });

  it('shows all events normally once the member is no longer a candidate', async () => {
    // Server reports candidate=false (e.g. Level is now Ordeal), even though
    // they are registered for an Ordeal that hasn't ended.
    const { el } = await setup(
      list([
        event({ id: '1', name: 'Spring Ordeal', alreadyRegistered: true }),
        event({ id: '2', name: 'Fall Fellowship' }),
      ]),
    );
    expect(el.querySelector('[data-testid=active-ordeal]')).toBeNull();
    expect(el.querySelectorAll('tbody tr').length).toBe(2);
    expect(el.querySelectorAll('tbody button').length).toBe(1);
  });

  describe('lodge and chapter tables', () => {
    it('shows lodge events and the chapter events in separate, titled tables', async () => {
      const { el } = await setup({
        ...list([
          event({ id: '1', name: 'NOAC' }),
          event({ id: '2', name: 'Chapter Dinner', chapterEvent: true }),
        ]),
        chapterName: 'Netami',
      });
      const lodge = el.querySelector('[data-testid=lodge-events]')!;
      const chapter = el.querySelector('[data-testid=chapter-events]')!;
      expect(lodge.querySelector('h3')?.textContent).toContain('Lodge Events');
      expect(lodge.textContent).toContain('NOAC');
      expect(lodge.textContent).not.toContain('Chapter Dinner');
      expect(chapter.querySelector('h3')?.textContent).toContain('Netami');
      expect(chapter.textContent).toContain('Chapter Dinner');
      expect(chapter.textContent).not.toContain('NOAC');
    });

    it('omits a table that has no events', async () => {
      const { el } = await setup(list([event({ id: '1' })]));
      expect(el.querySelector('[data-testid=chapter-events]')).toBeNull();
      expect(el.querySelector('[data-testid=lodge-events]')).toBeTruthy();
    });

    it('shows candidates only the Ordeal list, with no chapter table', async () => {
      const { el } = await setup(list([event({ id: '1', name: 'Spring Ordeal' })], true));
      expect(el.querySelector('[data-testid=chapter-events]')).toBeNull();
      expect(el.querySelector('[data-testid=lodge-events]')).toBeNull();
      expect(el.textContent).toContain('Spring Ordeal');
    });
  });

  describe('events not open yet', () => {
    it('lists them with the opening date and no Register button', async () => {
      const { el } = await setup(
        list([event({ id: '1', registrationOpens: '2027-01-04' }), event({ id: '2' })]),
      );
      const rows = el.querySelectorAll('tbody tr');
      expect(rows[0].querySelector('[data-testid=opens]')?.textContent).toContain(
        'Mon, Jan 4, 2027',
      );
      expect(rows[0].querySelector('button')).toBeNull();
      expect(rows[1].querySelector('button')).toBeTruthy();
    });

    it('shows them to candidates as disabled choices with the date', async () => {
      const { el } = await setup(list([event({ id: '1', registrationOpens: '2027-01-04' })], true));
      expect(el.querySelector('[data-testid=opens]')?.textContent).toContain('Jan 4, 2027');
      expect(el.querySelector<HTMLInputElement>('input[type=radio]')!.disabled).toBe(true);
      expect(el.querySelector<HTMLButtonElement>('main button, .btn-secondary')).toBeTruthy();
    });
  });

  describe('wallet buttons', () => {
    const buttons = (el: HTMLElement) => [
      ...el.querySelectorAll<HTMLButtonElement>('[data-testid=wallet-buttons] button'),
    ];
    const withCard = (action: 'APPLE' | 'GOOGLE') => async () => {
      const ctx = await setup(list([event()]), 'signed-token', 'ACCOUNT_ACTIVE', null, true);
      buttons(ctx.el)[action === 'APPLE' ? 0 : 1].click();
      await ctx.settle();
      return ctx;
    };

    it('shows the official, unmodified Apple and Google badges', async () => {
      const { el } = await setup(list([event()]), 'signed-token', 'ACCOUNT_ACTIVE', null, true);
      const imgs = [...el.querySelectorAll<HTMLImageElement>('[data-testid=wallet-buttons] img')];
      expect(imgs.map((i) => i.getAttribute('src'))).toEqual([
        'wallet/add-to-apple-wallet.svg',
        'wallet/add-to-google-wallet.svg',
      ]);
      expect(imgs.map((i) => i.alt)).toEqual(['Add to Apple Wallet', 'Add to Google Wallet']);
    });

    it('is hidden unless dues are current', async () => {
      const { el } = await setup(list([event()]), 'signed-token', 'ACCOUNT_ACTIVE', null, false);
      expect(buttons(el).length).toBe(0);
    });

    it.each(['APPLE', 'GOOGLE'] as const)('%s: fetches a link and goes to it', async (wallet) => {
      requestWalletLink.mockResolvedValue({
        success: true,
        message: 'ok',
        url: 'https://wallet.example/x?t=abc',
      });
      const { redirect } = await withCard(wallet)();
      expect(requestWalletLink).toHaveBeenCalledWith('signed-token', wallet);
      expect(redirect).toHaveBeenCalledWith('https://wallet.example/x?t=abc');
    });

    it('does not redirect when another member was looked up while the link was pending', async () => {
      let finish!: (v: Awaited<ReturnType<ApiService['requestWalletLink']>>) => void;
      requestWalletLink.mockReturnValue(new Promise((r) => (finish = r)));
      const { el, redirect, settle } = await setup(
        list([event()]),
        'signed-token',
        'ACCOUNT_ACTIVE',
        null,
        true,
      );
      buttons(el)[0].click();
      await settle();

      TestBed.inject(MemberSession).set('new-token', 'Sam', 'ACCOUNT_ACTIVE', null, true);
      finish({ success: true, message: 'ok', url: 'https://wallet.example/old' });
      await settle();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('shows the message and stays put when no link is issued', async () => {
      requestWalletLink.mockResolvedValue({
        success: false,
        message: 'Your membership card is available once your dues are current.',
        url: null,
      });
      const { el, redirect } = await withCard('APPLE')();
      expect(redirect).not.toHaveBeenCalled();
      expect(el.querySelector('[data-testid=membership-card] [role=alert]')?.textContent).toContain(
        'once your dues are current',
      );
    });

    it('shows a friendly error when the request fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      requestWalletLink.mockRejectedValue(new Error('boom'));
      const { el } = await withCard('GOOGLE')();
      expect(el.querySelector('[data-testid=membership-card] [role=alert]')?.textContent).toContain(
        'could not add your card',
      );
    });
  });

  describe('membership card box', () => {
    const box = (el: HTMLElement) => el.querySelector('[data-testid=membership-card]');

    it('links to the membership card when dues are current', async () => {
      const { el } = await setup(list([event()]), 'signed-token', 'ACCOUNT_ACTIVE', null, true);
      const link = box(el)!.querySelector<HTMLAnchorElement>('a')!;
      expect(link.href).toBe('https://members.oa-scouting.org/membership-card');
      expect(link.rel).toContain('noopener');
    });

    it.each([false])('is hidden when dues are not confirmed current (%s)', async (dues) => {
      const { el } = await setup(list([event()]), 'signed-token', 'ACCOUNT_ACTIVE', null, dues);
      expect(box(el)).toBeNull();
    });
  });

  describe('portal sidebar', () => {
    const sidebar = (el: HTMLElement) => el.querySelector('[data-testid=portal-sidebar]')!;
    const form = (el: HTMLElement) => el.querySelector('.modal form')!;

    it('lets an active account open the member portal', async () => {
      const { el } = await setup(list([event()]), 'signed-token', 'ACCOUNT_ACTIVE');
      const link = sidebar(el).querySelector<HTMLAnchorElement>('a[href]')!;
      expect(link.href).toBe('https://portal.oa-scouting.org/');
      expect(sidebar(el).querySelector('button')).toBeNull();
    });

    it('is placed beside the main content on wide screens and stacks on narrow ones', async () => {
      const { el } = await setup(list([event()]));
      const layout = sidebar(el).parentElement!.parentElement!;
      expect(layout.className).toContain('lg:flex-row');
      expect(layout.className).toContain('flex-col');
    });

    it.each([
      ['ACCOUNT_ACTIVE', true],
      ['CREATE_ACCOUNT', true],
      ['UNDER_AGE', false],
    ] as const)('%s: shows the multi-event cart tip: %s', async (action, shown) => {
      const { el } = await setup(list([event()]), 'signed-token', action);
      expect(sidebar(el).querySelector('[data-testid=cart-tip]') !== null).toBe(shown);
    });

    it('explains that accounts are unavailable under 13, with no invite', async () => {
      const { el } = await setup(list([event()]), 'signed-token', 'UNDER_AGE');
      expect(sidebar(el).textContent).toContain('13 and older');
      expect(sidebar(el).querySelector('button')).toBeNull();
    });

    it.each(['UNKNOWN_AGE', 'UNKNOWN', null] as const)(
      'shows a support state, not an invite, for %s',
      async (action) => {
        const { el } = await setup(list([event()]), 'signed-token', action);
        expect(sidebar(el).textContent).toContain('registration@lodge104.net');
        expect(sidebar(el).querySelector('button')).toBeNull();
      },
    );

    it.each([
      ['CREATE_ACCOUNT', 'Create your portal account'],
      ['RESEND_INVITE', 'Resend invitation'],
    ] as const)(
      '%s: pre-fills the email, sends the invite, then updates',
      async (action, label) => {
        sendPortalInvite.mockResolvedValue({
          success: true,
          message: 'Invitation Sent',
          email: 'pat@example.com',
          expiresAt: null,
        });
        const { el, settle } = await setup(list([event()]), 'signed-token', action);
        const button = sidebar(el).querySelector('button')!;
        expect(button.textContent).toContain(label);
        button.click();
        await settle();

        expect(el.querySelector<HTMLInputElement>('#inviteEmail')!.value).toBe('pat@example.com');
        form(el).dispatchEvent(new Event('submit'));
        await settle();

        expect(sendPortalInvite).toHaveBeenCalledWith('signed-token', 'pat@example.com');
        expect(el.querySelector('.modal')?.textContent).toContain('follow the directions');
        expect(TestBed.inject(MemberSession).action()).toBe('RESEND_INVITE');
        expect(sidebar(el).textContent).toContain('Resend invitation');
      },
    );

    it('moves focus into the dialog, traps Tab, closes on Escape and restores focus', async () => {
      const { el, settle } = await setup(list([event()]), 'signed-token', 'CREATE_ACCOUNT', null);
      document.body.appendChild(el);
      const opener = sidebar(el).querySelector('button')!;
      opener.focus();
      opener.click();
      await settle();

      const dialog = el.querySelector<HTMLElement>('.modal')!;
      expect(dialog.contains(document.activeElement)).toBe(true);

      const buttons = dialog.querySelectorAll<HTMLElement>('button');
      const last = buttons[buttons.length - 1];
      last.focus();
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      last.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(true);
      expect(dialog.contains(document.activeElement)).toBe(true);

      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await settle();
      expect(el.querySelector('.modal')).toBeNull();
      expect(document.activeElement).toBe(opener);
      el.remove();
    });

    it('does not send an invalid email address', async () => {
      const { el, settle } = await setup(list([event()]), 'signed-token', 'CREATE_ACCOUNT', null);
      sidebar(el).querySelector('button')!.click();
      await settle();
      const input = el.querySelector<HTMLInputElement>('#inviteEmail')!;
      input.value = 'nope';
      input.dispatchEvent(new Event('input'));
      form(el).dispatchEvent(new Event('submit'));
      await settle();
      expect(sendPortalInvite).not.toHaveBeenCalled();
      expect(el.querySelector('.modal')?.textContent).toContain('valid email');
    });

    it('does not write the old member back when the session changed during the request', async () => {
      let finish!: (v: Awaited<ReturnType<ApiService['sendPortalInvite']>>) => void;
      sendPortalInvite.mockReturnValue(new Promise((r) => (finish = r)));
      const { el, settle } = await setup(list([event()]), 'signed-token', 'CREATE_ACCOUNT', null);
      sidebar(el).querySelector('button')!.click();
      await settle();
      form(el).dispatchEvent(new Event('submit'));
      await settle();

      const session = TestBed.inject(MemberSession);
      session.set('new-member-token', 'Sam', 'ACCOUNT_ACTIVE', 'sam@example.com', true);
      finish({ success: true, message: 'ok', email: 'pat@example.com', expiresAt: null });
      await settle();

      expect(session.lookupToken()).toBe('new-member-token');
      expect(session.firstName()).toBe('Sam');
      expect(session.action()).toBe('ACCOUNT_ACTIVE');
    });

    it('keeps the modal open and shows the message when the invite fails', async () => {
      sendPortalInvite.mockResolvedValue({
        success: false,
        message: 'Your session has expired. Please look yourself up again.',
        email: null,
        expiresAt: null,
      });
      const { el, settle } = await setup(list([event()]), 'signed-token', 'CREATE_ACCOUNT');
      sidebar(el).querySelector('button')!.click();
      await settle();
      form(el).dispatchEvent(new Event('submit'));
      await settle();
      expect(el.querySelector('.modal')?.textContent).toContain('session has expired');
      expect(TestBed.inject(MemberSession).action()).toBe('CREATE_ACCOUNT');
    });

    it('shows a friendly error when the invite request throws', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      sendPortalInvite.mockRejectedValue(new Error('boom'));
      const { el, settle } = await setup(list([event()]), 'signed-token', 'CREATE_ACCOUNT');
      sidebar(el).querySelector('button')!.click();
      await settle();
      form(el).dispatchEvent(new Event('submit'));
      await settle();
      expect(el.querySelector('.modal')?.textContent).toContain('could not send the email');
    });
  });
});
