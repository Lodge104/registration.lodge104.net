import { describe, expect, it } from 'vitest';
import {
  type EventItem,
  activeOrdealRegistration,
  balanceDue,
  eligibleEvents,
  isLldLeader,
  isLldLeaderTitle,
  positionTitles,
  mergeBilling,
  isCandidate,
  isEventEligible,
  isEventListable,
  parseEventTime,
  paymentSummary,
  safeInfoUrl,
  registeredEventIds,
  registrationRefs,
  registrationState,
} from './events';

describe('balanceDue', () => {
  it('is the base fee minus payments', () => {
    expect(
      balanceDue({ baseFeeAmount: 975, payments: [{ amountPaid: 100 }, { amountPaid: 50.25 }] }),
    ).toBe(824.75);
    expect(balanceDue({ baseFeeAmount: 975, payments: [] })).toBe(975);
  });

  it('is zero when paid in full or overpaid', () => {
    expect(balanceDue({ isPaidInFull: true, baseFeeAmount: 10, payments: [] })).toBe(0);
    expect(balanceDue({ baseFeeAmount: 10, payments: [{ amountPaid: 20 }] })).toBe(0);
  });

  it('is null without a usable fee', () => {
    for (const bad of [null, undefined, {}, 'x', { baseFeeAmount: null }]) {
      expect(balanceDue(bad)).toBeNull();
    }
  });
});

describe('section events', () => {
  const conclave = (over: Partial<EventItem> = {}): EventItem => ({
    id: 9,
    name: '2027 E8 Cardinal Conclave',
    type: 'Conclave',
    isModernEvent: true,
    isOnlineRegEnabled: false,
    startDateTime: '2027-04-16T17:00:00.0000000Z',
    endDateTime: '2027-04-18T17:00:00.0000000Z',
    registrationUrlMember: 'https://conclaveregistration.org/section/e8',
    ...over,
  });
  const member = { Chapter: 'Netami', Level: 'Brotherhood' };
  const now = new Date('2026-12-18T12:00:00Z');

  it('lists a conclave with its external registration link', () => {
    const [e] = eligibleEvents([conclave()], member, now);
    expect(e.sectionEvent).toBe(true);
    expect(e.registrationUrl).toBe('https://conclaveregistration.org/section/e8');
    expect(e.registrationOpens).toBeNull();
  });

  it('skips past, link-less, calendar-only and candidate cases', () => {
    expect(eligibleEvents([conclave({ endDateTime: '2026-04-19T15:00:00.0000000Z' })], member, now)).toEqual([]);
    expect(eligibleEvents([conclave({ registrationUrlMember: null })], member, now)).toEqual([]);
    expect(eligibleEvents([conclave({ registrationUrlMember: 'javascript:x' })], member, now)).toEqual([]);
    expect(eligibleEvents([conclave({ isCalendarOnly: true })], member, now)).toEqual([]);
    expect(eligibleEvents([conclave()], { ...member, Level: 'Candidate' }, now)).toEqual([]);
  });
});

describe('mergeBilling', () => {
  const live = { totalFee: 975, balanceDue: 75, payments: [{ amount: 900, date: null, method: null }] };

  it('trusts the synced balance when the live fee ignores a discount add-on', () => {
    expect(mergeBilling(live, { balance: '0', amountDue: '900', paidInFull: true })).toEqual({
      totalFee: 900,
      balanceDue: 0,
      payments: live.payments,
    });
  });

  it('trusts the live payments when the synced table lags a payment', () => {
    const paid = {
      totalFee: 975,
      balanceDue: 0,
      payments: [{ amount: 975, date: null, method: null }],
    };
    expect(mergeBilling(paid, { balance: '75', amountDue: '975' })?.balanceDue).toBe(0);
  });

  it('keeps an add-on that is still owed after the base fee is paid', () => {
    const paid = {
      totalFee: 975,
      balanceDue: 0,
      payments: [{ amount: 975, date: null, method: null }],
    };
    expect(mergeBilling(paid, { balance: '100', amountDue: '1075' })).toEqual({
      totalFee: 1075,
      balanceDue: 100,
      payments: paid.payments,
    });
  });

  it('never goes below zero when payments exceed the synced fee', () => {
    const paid = {
      totalFee: 975,
      balanceDue: 0,
      payments: [{ amount: 975, date: null, method: null }],
    };
    expect(mergeBilling(paid, { balance: '0', amountDue: '900' })?.balanceDue).toBe(0);
  });

  it('uses the smaller known balance when there are no live payment lines', () => {
    const none = { totalFee: 975, balanceDue: 0, payments: [] };
    expect(mergeBilling(none, { balance: '75', amountDue: '975' })?.balanceDue).toBe(0);
    expect(mergeBilling({ ...none, balanceDue: 75 }, { balance: '20' })?.balanceDue).toBe(20);
  });

  it('falls back to whichever side is available', () => {
    expect(mergeBilling(live, undefined)).toBe(live);
    expect(mergeBilling(null, { balance: '20', amountDue: '20' })).toEqual({
      totalFee: 20,
      balanceDue: 20,
      payments: [],
    });
    expect(mergeBilling(null, {})).toBeNull();
  });
});

describe('LLD leaders', () => {
  it('reads position titles without their unit', () => {
    expect(
      positionTitles('Website Chairman (Website Committee), Chapter Chief (Ilau Machque)'),
    ).toEqual(['website chairman', 'chapter chief']);
    expect(positionTitles('')).toEqual([]);
    expect(positionTitles(null)).toEqual([]);
  });

  it('accepts the qualifying positions', () => {
    for (const t of [
      'Chapter Chief',
      'Chapter Adviser',
      'Lodge Chief',
      'Lodge Adviser',
      'Vice Chief Program',
      'Associate Adviser - Finance',
      'Patch Committee Chairman',
      'AIA - Dance Subcommittee Chairman',
      'Unit Elections Committee Chair',
      'Food Committee Adviser',
      'Training Adviser',
      'Council Scout Executive',
      'Lodge Staff Adviser',
      'Chapter Staff Adviser',
    ]) {
      expect(isLldLeaderTitle(t), t).toBe(true);
    }
  });

  it('rejects other positions', () => {
    for (const t of [
      'Ch VC Administration',
      'Ch Assoc Adviser - Program',
      'Past Lodge Chief',
      'Supreme Chief of the Fire',
      'Ceremony Team Member',
      'Founders Award Committee Member',
      'Unit OA Rep',
    ]) {
      expect(isLldLeaderTitle(t), t).toBe(false);
    }
  });

  it('qualifies a member if any one position does', () => {
    expect(isLldLeader({ Positions: 'Ch VC Finance (Netami), Chapter Chief (Netami)' })).toBe(true);
    expect(isLldLeader({ Positions: 'Ch VC Finance (Netami)' })).toBe(false);
    expect(isLldLeader({})).toBe(false);
  });
});

describe('LLD weekend', () => {
  const now = new Date('2027-09-01T12:00:00Z');
  const base: Partial<EventItem> = {
    isModernEvent: true,
    isOnlineRegEnabled: true,
    isVigilInduction: false,
    type: 'LLD',
    isLld: true,
    onlineRegStartDate: '2027-08-01T00:00:00.0000000',
    onlineRegEndDate: '2027-11-15T00:00:00.0000000',
  };
  // Friday evening to Saturday (leaders) and Saturday only (everyone).
  const leaders: EventItem = {
    ...base,
    id: 1,
    name: '2027 LEC/LLD',
    startDateTime: '2027-11-19T22:00:00.0000000Z',
    endDateTime: '2027-11-21T01:00:00.0000000Z',
  };
  const day: EventItem = {
    ...base,
    id: 2,
    name: '2027 LLD',
    startDateTime: '2027-11-20T13:00:00.0000000Z',
    endDateTime: '2027-11-20T22:00:00.0000000Z',
  };
  const ids = (m: { Positions?: string }, registered = new Set<number>()) =>
    eligibleEvents([leaders, day], m, now, undefined, registered).map((e) => e.id);

  it("shows leaders the leaders event and hides that weekend's day event", () => {
    expect(ids({ Positions: 'Lodge Chief (Lodge)' })).toEqual(['1']);
  });

  it('shows everyone else only the day event', () => {
    expect(ids({ Positions: 'Ch VC Program (Kiowa)' })).toEqual(['2']);
    expect(ids({})).toEqual(['2']);
  });

  it('keeps a day event a leader already registered for', () => {
    expect(ids({ Positions: 'Lodge Chief (Lodge)' }, new Set([2]))).toEqual(['1', '2']);
  });

  it("keeps the day event when the leaders' replacement is not actually available", () => {
    const leader = { Positions: 'Lodge Chief (Lodge)' };
    const closed = { ...leaders, onlineRegEndDate: '2027-08-15T00:00:00.0000000' };
    const off = { ...leaders, isOnlineRegEnabled: false };
    expect(eligibleEvents([closed, day], leader, now).map((e) => e.id)).toEqual(['2']);
    expect(eligibleEvents([off, day], leader, now).map((e) => e.id)).toEqual(['2']);
  });

  it('does not hide a day event on another weekend', () => {
    const later = {
      ...day,
      id: 3,
      startDateTime: '2027-12-04T13:00:00.0000000Z',
      endDateTime: '2027-12-04T22:00:00.0000000Z',
    };
    const r = eligibleEvents([leaders, day, later], { Positions: 'Lodge Chief (Lodge)' }, now);
    expect(r.map((e) => e.id)).toEqual(['1', '3']);
  });
});

describe('safeInfoUrl', () => {
  it('keeps http(s) links and drops anything else', () => {
    expect(safeInfoUrl(' https://lodge104.net/calendar/x/ ')).toBe('https://lodge104.net/calendar/x/');
    for (const bad of [null, undefined, '', 'javascript:alert(1)', 'not a url', 'ftp://x.y']) {
      expect(safeInfoUrl(bad)).toBeNull();
    }
  });
});

describe('paymentSummary', () => {
  it('lists payments oldest first with the fee and balance', () => {
    const s = paymentSummary({
      baseFeeAmount: 975,
      payments: [
        { amountPaid: 50, paidDate: '2026-12-01T00:00:00.0000000', paymentMethod: 'Check' },
        {
          amountPaid: 100,
          paidDate: '2026-11-21T00:00:00.0000000',
          paymentMethod: 'Member Portal',
        },
        { amountPaid: 'x' },
      ],
    });
    expect(s).toEqual({
      totalFee: 975,
      balanceDue: 825,
      payments: [
        { amount: 100, date: '2026-11-21', method: 'Member Portal' },
        { amount: 50, date: '2026-12-01', method: 'Check' },
      ],
    });
  });

  it('is null for a non-object response', () => {
    expect(paymentSummary(null)).toBeNull();
    expect(paymentSummary('x')).toBeNull();
  });
});

describe('registrationRefs', () => {
  it('maps eventId to the registration id', () => {
    const refs = registrationRefs([{ id: 7, eventId: 100 }, { eventId: 5 }, null, { id: 1 }]);
    expect([...refs]).toEqual([[100, 7]]);
    expect(registrationRefs('x').size).toBe(0);
  });
});

const now = new Date('2026-11-26T17:00:00Z'); // Nov 26, noon ET

/** An event that passes every rule; tests override one field at a time. */
const open = (over: Partial<EventItem> = {}): EventItem => ({
  id: 1,
  name: '2027 NOAC',
  type: 'National Program',
  chapter: null,
  eventLocation: 'Out of Council',
  startDateTime: '2027-07-26T13:00:00.0000000Z',
  endDateTime: '2027-08-01T13:00:00.0000000Z',
  isModernEvent: true,
  isOnlineRegEnabled: true,
  isHiddenFromCalendar: false,
  isCalendarOnly: false,
  isOrdealInduction: false,
  isVigilInduction: false,
  onlineRegStartDate: '2026-09-02T00:00:00.0000000',
  onlineRegEndDate: '2027-05-20T00:00:00.0000000',
  ...over,
});
const member = { Chapter: 'Netami', Level: 'Ordeal' };

describe('parseEventTime', () => {
  it('reads Z timestamps as UTC', () => {
    expect(parseEventTime('2027-07-26T13:00:00.0000000Z')?.toISOString()).toBe(
      '2027-07-26T13:00:00.000Z',
    );
  });

  it('reads zone-less registration dates as lodge-local wall-clock time', () => {
    // Midnight ET in November (EST, UTC-5) and in July (EDT, UTC-4).
    expect(parseEventTime('2026-11-24T00:00:00.0000000')?.toISOString()).toBe(
      '2026-11-24T05:00:00.000Z',
    );
    expect(parseEventTime('2027-07-01T00:00:00.0000000')?.toISOString()).toBe(
      '2027-07-01T04:00:00.000Z',
    );
  });

  it('returns null for missing or malformed values', () => {
    for (const bad of [null, undefined, '', '2026-11-24', 'soon']) {
      expect(parseEventTime(bad)).toBeNull();
    }
  });
});

describe('isEventEligible', () => {
  it('accepts an open, modern, upcoming event', () => {
    expect(isEventEligible(open(), member, now)).toBe(true);
  });

  it('requires a modern event with online registration enabled', () => {
    expect(isEventEligible(open({ isModernEvent: false }), member, now)).toBe(false);
    expect(isEventEligible(open({ isOnlineRegEnabled: false }), member, now)).toBe(false);
  });

  it('excludes calendar-only events but keeps ones hidden from the calendar', () => {
    expect(isEventEligible(open({ isHiddenFromCalendar: true }), member, now)).toBe(true);
    expect(isEventEligible(open({ isCalendarOnly: true }), member, now)).toBe(false);
  });

  it('excludes past events but keeps one that is still in progress', () => {
    const past = open({
      startDateTime: '2026-11-01T13:00:00Z',
      endDateTime: '2026-11-02T13:00:00Z',
    });
    expect(isEventEligible(past, member, now)).toBe(false);
    const inProgress = open({
      startDateTime: '2026-11-25T13:00:00Z',
      endDateTime: '2026-11-27T13:00:00Z',
    });
    expect(isEventEligible(inProgress, member, now)).toBe(true);
  });

  it('lists an event that has not opened yet, with its opening date', () => {
    const soon = open({ onlineRegStartDate: '2026-12-01T00:00:00.0000000' });
    expect(isEventListable(soon, member, now)).toBe(true);
    expect(isEventEligible(soon, member, now)).toBe(false);
    const [listed] = eligibleEvents([soon], member, now);
    expect(listed.registrationOpens).toBe('2026-12-01');
    expect(eligibleEvents([open()], member, now)[0].registrationOpens).toBeNull();
  });

  it('still applies every other rule to not-yet-open events', () => {
    const soon = { onlineRegStartDate: '2026-12-01T00:00:00.0000000' };
    expect(eligibleEvents([open({ ...soon, type: 'Chapter', chapter: 'X' })], member, now)).toEqual(
      [],
    );
    expect(eligibleEvents([open({ ...soon, isVigilInduction: true })], member, now)).toEqual([]);
    expect(eligibleEvents([open({ ...soon, isOnlineRegEnabled: false })], member, now)).toEqual([]);
    expect(eligibleEvents([open({ ...soon, onlineRegStartDate: null })], member, now)).toEqual([]);
  });

  it('requires today to be inside the registration window', () => {
    expect(
      isEventEligible(open({ onlineRegStartDate: '2026-12-01T00:00:00.0000000' }), member, now),
    ).toBe(false);
    expect(
      isEventEligible(open({ onlineRegEndDate: '2026-11-25T00:00:00.0000000' }), member, now),
    ).toBe(false);
  });

  it('treats a missing registration window as not open', () => {
    expect(isEventEligible(open({ onlineRegStartDate: null }), member, now)).toBe(false);
    expect(isEventEligible(open({ onlineRegEndDate: null }), member, now)).toBe(false);
  });

  it('evaluates the window boundaries in the lodge time zone', () => {
    // Registration opens at midnight ET on Nov 27 = 05:00 UTC.
    const opensTomorrow = open({ onlineRegStartDate: '2026-11-27T00:00:00.0000000' });
    expect(isEventEligible(opensTomorrow, member, new Date('2026-11-27T04:59:00Z'))).toBe(false);
    expect(isEventEligible(opensTomorrow, member, new Date('2026-11-27T05:00:00Z'))).toBe(true);
  });

  it("only shows chapter events for the member's own chapter", () => {
    const chapterEvent = open({ type: 'Chapter', chapter: 'Netami' });
    expect(isEventEligible(chapterEvent, member, now)).toBe(true);
    expect(isEventEligible(chapterEvent, { ...member, Chapter: ' netami ' }, now)).toBe(true);
    expect(isEventEligible(chapterEvent, { ...member, Chapter: 'Neusiok' }, now)).toBe(false);
    expect(isEventEligible(chapterEvent, { ...member, Chapter: null }, now)).toBe(false);
    expect(isEventEligible(open({ type: 'Chapter', chapter: null }), member, now)).toBe(false);
  });

  it('never offers chapter events to candidates, even their own chapter', () => {
    const candidate = { ...member, Level: 'Candidate' };
    const chapterOrdeal = open({ type: 'Chapter', chapter: 'Netami', isOrdealInduction: true });
    expect(isEventEligible(chapterOrdeal, member, now)).toBe(true);
    expect(isEventEligible(chapterOrdeal, candidate, now)).toBe(false);
    expect(isEventEligible(open({ isOrdealInduction: true, type: 'Lodge' }), candidate, now)).toBe(
      true,
    );
  });

  it('flags chapter events so the page can show them in their own table', () => {
    const result = eligibleEvents(
      [open({ id: 1 }), open({ id: 2, type: 'Chapter', chapter: 'Netami' })],
      member,
      now,
    );
    expect(result.map((e) => [e.id, e.chapterEvent])).toEqual([
      ['1', false],
      ['2', true],
    ]);
  });

  it('does not apply the chapter rule to lodge-wide events', () => {
    expect(isEventEligible(open({ chapter: 'Neusiok' }), member, now)).toBe(true);
  });

  it('shows candidates only Ordeal inductions', () => {
    const candidate = { ...member, Level: 'Candidate' };
    expect(isEventEligible(open(), candidate, now)).toBe(false);
    expect(isEventEligible(open({ isOrdealInduction: true }), candidate, now)).toBe(true);
    // Non-candidates still see Ordeal inductions.
    expect(isEventEligible(open({ isOrdealInduction: true }), member, now)).toBe(true);
  });

  it('offers Vigil inductions only to Vigil-level members', () => {
    const vigil = open({ isVigilInduction: true });
    expect(isEventEligible(vigil, { ...member, Level: 'Vigil' }, now)).toBe(true);
    expect(isEventEligible(vigil, { ...member, Level: 'vigil ' }, now)).toBe(true);
    for (const level of ['Ordeal', 'Brotherhood', 'Candidate', 'Non-Member', null, undefined]) {
      expect(isEventEligible(vigil, { ...member, Level: level }, now)).toBe(false);
    }
  });

  it('keeps non-Vigil events open to every level', () => {
    for (const level of ['Ordeal', 'Brotherhood', 'Vigil']) {
      expect(isEventEligible(open(), { ...member, Level: level }, now)).toBe(true);
    }
  });

  it('never offers an event with a missing or malformed Vigil flag', () => {
    const vigilMember = { ...member, Level: 'Vigil' };
    expect(isEventEligible(open({ isVigilInduction: undefined }), vigilMember, now)).toBe(false);
    expect(
      isEventEligible(open({ isVigilInduction: 'true' as unknown as boolean }), vigilMember, now),
    ).toBe(false);
  });

  it('keeps candidates to Ordeal inductions even for Vigil events', () => {
    const vigil = open({ isVigilInduction: true, isOrdealInduction: true });
    expect(isEventEligible(vigil, { ...member, Level: 'Candidate' }, now)).toBe(false);
  });

  it('offers a hidden Vigil induction to Vigil members only', () => {
    const hiddenVigil = open({ isHiddenFromCalendar: true, isVigilInduction: true });
    expect(isEventEligible(hiddenVigil, { ...member, Level: 'Vigil' }, now)).toBe(true);
    expect(isEventEligible(hiddenVigil, member, now)).toBe(false);
  });

  it('rejects malformed items', () => {
    expect(isEventEligible(open({ id: undefined }), member, now)).toBe(false);
    expect(isEventEligible(open({ name: '  ' }), member, now)).toBe(false);
    expect(isEventEligible(open({ startDateTime: 'soon' }), member, now)).toBe(false);
  });
});

describe('isCandidate', () => {
  it('matches the Candidate level case-insensitively', () => {
    expect(isCandidate({ Level: 'Candidate' })).toBe(true);
    expect(isCandidate({ Level: ' candidate ' })).toBe(true);
    expect(isCandidate({ Level: 'Ordeal' })).toBe(false);
    expect(isCandidate({})).toBe(false);
  });
});

describe('eligibleEvents', () => {
  it('keeps a registered national event after online registration closes, until it ends', () => {
    const closed = open({ onlineRegEndDate: '2026-11-25T00:00:00.0000000' });
    const registered = new Set([1]);
    expect(eligibleEvents([closed], member, now)).toEqual([]); // not registered: hidden
    const [kept] = eligibleEvents([closed], member, now, 'America/New_York', registered);
    expect(kept.alreadyRegistered).toBe(true);
    expect(kept.registrationOpens).toBeNull();
    const ended = open({
      onlineRegEndDate: '2026-11-25T00:00:00.0000000',
      startDateTime: '2026-11-01T13:00:00Z',
      endDateTime: '2026-11-02T13:00:00Z',
    });
    expect(eligibleEvents([ended], member, now, 'America/New_York', registered)).toEqual([]);
  });

  it('filters, trims to display fields, and sorts soonest first', () => {
    const result = eligibleEvents(
      [
        open({ id: 3, name: 'Later', startDateTime: '2027-07-26T13:00:00Z' }),
        open({ id: 2, name: 'Calendar only', isCalendarOnly: true }),
        open({ id: 1, name: ' Sooner ', startDateTime: '2027-01-10T13:00:00Z', eventLocation: '' }),
      ],
      member,
      now,
    );
    expect(result).toEqual([
      {
        id: '1',
        name: 'Sooner',
        location: null,
        startDateTime: '2027-01-10T13:00:00Z',
        endDateTime: '2027-08-01T13:00:00.0000000Z',
        alreadyRegistered: false,
        registrationOpens: null,
        chapterEvent: false,
        nationalEvent: true,
        moreInfoUrl: null,
        sectionEvent: false,
        registrationUrl: null,
        balanceDue: null,
        totalFee: null,
        payments: [],
      },
      {
        id: '3',
        name: 'Later',
        location: 'Out of Council',
        startDateTime: '2027-07-26T13:00:00Z',
        endDateTime: '2027-08-01T13:00:00.0000000Z',
        alreadyRegistered: false,
        registrationOpens: null,
        chapterEvent: false,
        nationalEvent: true,
        moreInfoUrl: null,
        sectionEvent: false,
        registrationUrl: null,
        balanceDue: null,
        totalFee: null,
        payments: [],
      },
    ]);
  });

  it('marks events the member is already registered for', () => {
    const result = eligibleEvents(
      [open({ id: 1 }), open({ id: 2 })],
      member,
      now,
      undefined,
      new Set([2]),
    );
    expect(result.map((e) => [e.id, e.alreadyRegistered])).toEqual([
      ['1', false],
      ['2', true],
    ]);
  });
});

describe('one Ordeal at a time (candidates)', () => {
  const candidate = { ...member, Level: 'Candidate' };
  const spring = open({
    id: 10,
    name: 'Spring Ordeal',
    isOrdealInduction: true,
    startDateTime: '2027-04-09T22:00:00Z',
    endDateTime: '2027-04-11T16:00:00Z',
  });
  const fall = open({
    id: 11,
    name: 'Fall Ordeal',
    isOrdealInduction: true,
    startDateTime: '2027-10-08T22:00:00Z',
    endDateTime: '2027-10-10T16:00:00Z',
  });
  const banquet = open({ id: 12, name: 'Banquet', isOrdealInduction: false });

  it('finds the unfinished Ordeal the member is registered for', () => {
    expect(activeOrdealRegistration([spring, fall], new Set([10]), now)?.id).toBe(10);
  });

  it('ignores registrations for events that are not Ordeal inductions', () => {
    expect(activeOrdealRegistration([banquet, fall], new Set([12]), now)).toBeNull();
  });

  it('frees the member once that Ordeal is over', () => {
    const afterSpring = new Date('2027-04-12T00:00:00Z');
    expect(activeOrdealRegistration([spring, fall], new Set([10]), afterSpring)).toBeNull();
  });

  it('counts an Ordeal whose online registration window has already closed', () => {
    const closed = { ...spring, onlineRegEndDate: '2026-11-01T00:00:00.0000000' };
    expect(activeOrdealRegistration([closed], new Set([10]), now)?.id).toBe(10);
  });

  it('blocks a candidate from a second Ordeal and marks the one they hold', () => {
    const registered = new Set([10]);
    const active = activeOrdealRegistration([spring, fall], registered, now);
    expect(registrationState(10, candidate, registered, active)).toBe('registered');
    expect(registrationState(11, candidate, registered, active)).toBe('blocked');
  });

  it('lets a candidate register when they hold no unfinished Ordeal', () => {
    expect(registrationState(11, candidate, new Set(), null)).toBe('open');
  });

  it('does not apply the one-Ordeal rule once the member is no longer a candidate', () => {
    const registered = new Set([10]);
    const active = activeOrdealRegistration([spring, fall], registered, now);
    expect(registrationState(11, member, registered, active)).toBe('open');
    expect(registrationState(12, member, registered, active)).toBe('open');
    expect(registrationState(10, member, registered, active)).toBe('registered');
  });
});

describe('registeredEventIds', () => {
  it('collects the eventId of each LodgeMaster registration', () => {
    const ids = registeredEventIds([
      { id: 1000022246, eventId: 1000000143, isModernEvent: false },
      { id: 1000020881, eventId: 1000000144 },
      { id: 5, eventId: 1000000143 },
    ]);
    expect([...ids].sort()).toEqual([1000000143, 1000000144]);
  });

  it('ignores anything that is not a registration with a numeric eventId', () => {
    expect(registeredEventIds([{ eventId: '1' }, { id: 2 }, null, 7, { eventId: NaN }]).size).toBe(
      0,
    );
    for (const bad of [null, undefined, {}, 'x', 42]) {
      expect(registeredEventIds(bad).size).toBe(0);
    }
  });
});

describe('Webelos events', () => {
  it('are never listed or open for registration, even when already registered', () => {
    for (const type of ['Webelos', 'webelos']) {
      const event = open({ type });
      expect(eligibleEvents([event], member, now, 'America/New_York', new Set([1]))).toEqual([]);
      expect(isEventEligible(event, member, now)).toBe(false);
    }
  });
});
