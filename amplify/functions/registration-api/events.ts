/**
 * Which LodgeMaster events a member may register for online. Pure functions over lodge104-event_data items (no I/O), so the
 * rules are easy to test and read.
 */

/** The subset of a lodge104-event_data item these rules use. */
export interface EventItem {
  id?: number;
  name?: string | null;
  type?: string | null;
  chapter?: string | null;
  eventLocation?: string | null;
  startDateTime?: string | null;
  endDateTime?: string | null;
  isModernEvent?: boolean;
  isOnlineRegEnabled?: boolean;
  isHiddenFromCalendar?: boolean;
  isCalendarOnly?: boolean;
  isOrdealInduction?: boolean;
  /** Authoritative Vigil-induction flag from the LodgeMaster event feed. */
  isVigilInduction?: boolean;
  onlineRegStartDate?: string | null;
  onlineRegEndDate?: string | null;
  /** General-information page for the event (lodge104-event_data `moreInfoUrl`). */
  moreInfoUrl?: string | null;
  /** Where members register for events without online registration (e.g. Conclave). */
  registrationUrlMember?: string | null;
  /** LodgeMaster's Lodge Leadership Development flag. */
  isLld?: boolean;
}

/** What the member's record contributes to eligibility. */
export interface EventMember {
  Chapter?: string | null;
  Level?: string | null;
  /** member_data `Positions`: comma-separated "Title (Unit)" entries. */
  Positions?: string | null;
}

/** What the page shows for one event. `id` is a string to match the GraphQL schema. */
export interface EligibleEvent {
  id: string;
  name: string;
  location: string | null;
  startDateTime: string;
  endDateTime: string | null;
  /** The member already has a registration (from LodgeMaster) for this event. */
  alreadyRegistered: boolean;
  /**
   * Lodge-local date (YYYY-MM-DD) online registration opens, set only while it
   * has not opened yet; null when it is open now.
   */
  registrationOpens: string | null;
  /** A chapter event (only ever offered to members of that chapter, never candidates). */
  chapterEvent: boolean;
  /** A National Program event (type "National Program"), shown in its own table. */
  nationalEvent: boolean;
  /** General-information link; null when the event has none. */
  moreInfoUrl: string | null;
  /** A section event (type "Conclave"): registered for on an external site. */
  sectionEvent: boolean;
  /** Section events: the external member registration page. */
  registrationUrl: string | null;
  /** Amount still owed for the member's registration; null when unknown or not registered. */
  balanceDue: number | null;
  /** The registration's fee; null when unknown. */
  totalFee: number | null;
  /** Payments made toward the registration, oldest first. */
  payments: PaymentLine[];
}

/**
 * Parses a LodgeMaster timestamp. Event start/end carry a `Z` (UTC); the
 * online-registration dates do not, e.g. "2026-11-24T00:00:00.0000000".
 * Those are lodge-local dates, so they are read as wall-clock times in
 * `timeZone` rather than as UTC.
 */
export function parseEventTime(
  value: string | null | undefined,
  timeZone = 'America/New_York',
): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(
    value ?? '',
  );
  if (!m) return null;
  const [, y, mo, d, h, mi, s, zone] = m;
  if (zone) return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${zone === 'Z' ? 'Z' : zone}`);

  // Wall-clock time in `timeZone`: start from the same digits as UTC, then
  // subtract that zone's offset at that moment (twice, to settle across a DST
  // change).
  const wallAsUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  let guess = wallAsUtc;
  for (let i = 0; i < 2; i++) guess = wallAsUtc - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/** Offset of `timeZone` from UTC at `at`, in milliseconds (e.g. -5h for EST). */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (v: string | null | undefined) => (v ?? '').trim().toLowerCase();
  return norm(a) !== '' && norm(a) === norm(b);
}

/**
 * Event ids from LodgeMaster's `GET /api/members/{oalmId}/events/{from}`, which
 * returns one record per registration (`{ eventId, ... }`). Anything that isn't
 * a registration with a numeric eventId is ignored.
 */
export function registeredEventIds(registrations: unknown): Set<number> {
  const ids = new Set<number>();
  if (!Array.isArray(registrations)) return ids;
  for (const r of registrations) {
    const id = (r as { eventId?: unknown } | null)?.eventId;
    if (typeof id === 'number' && Number.isFinite(id)) ids.add(id);
  }
  return ids;
}

/**
 * eventId -> registration id (the `id` of each record from LodgeMaster's
 * `GET /api/members/{oalmId}/events/{from}`), used to look up that
 * registration's fees and payments.
 */
export function registrationRefs(registrations: unknown): Map<number, number> {
  const refs = new Map<number, number>();
  if (!Array.isArray(registrations)) return refs;
  for (const r of registrations) {
    const { eventId, id } = (r ?? {}) as { eventId?: unknown; id?: unknown };
    if (typeof eventId === 'number' && Number.isFinite(eventId)) {
      if (typeof id === 'number' && Number.isFinite(id)) refs.set(eventId, id);
    }
  }
  return refs;
}

/**
 * Amount still owed on one registration, from LodgeMaster's
 * `GET /api/events/members/modern/{registrationId}`: `baseFeeAmount` minus the
 * sum of `payments[].amountPaid` (never below 0; 0 when `isPaidInFull`).
 * Null when the response has no usable fee, rather than guessing.
 */
export function balanceDue(detail: unknown): number | null {
  if (!detail || typeof detail !== 'object') return null;
  const d = detail as { baseFeeAmount?: unknown; payments?: unknown; isPaidInFull?: unknown };
  if (d.isPaidInFull === true) return 0;
  if (typeof d.baseFeeAmount !== 'number' || !Number.isFinite(d.baseFeeAmount)) return null;
  const paid = Array.isArray(d.payments)
    ? d.payments.reduce<number>((sum, p) => {
        const amount = (p as { amountPaid?: unknown } | null)?.amountPaid;
        return sum + (typeof amount === 'number' && Number.isFinite(amount) ? amount : 0);
      }, 0)
    : 0;
  return Math.max(0, Math.round((d.baseFeeAmount - paid) * 100) / 100);
}

/** One payment toward a registration. */
export interface PaymentLine {
  amount: number;
  /** YYYY-MM-DD, or null when LodgeMaster has no date. */
  date: string | null;
  method: string | null;
}

/** Fee, payments and what's still owed for one registration. */
export interface PaymentSummary {
  totalFee: number | null;
  balanceDue: number | null;
  payments: PaymentLine[];
}

/**
 * Payment history and status from LodgeMaster's
 * `GET /api/events/members/modern/{registrationId}`. Payments are listed oldest first.
 * Null when the response isn't an object.
 */
export function paymentSummary(detail: unknown): PaymentSummary | null {
  if (!detail || typeof detail !== 'object') return null;
  const d = detail as { baseFeeAmount?: unknown; payments?: unknown };
  const payments: PaymentLine[] = [];
  if (Array.isArray(d.payments)) {
    for (const p of d.payments) {
      const { amountPaid, paidDate, paymentMethod } = (p ?? {}) as {
        amountPaid?: unknown;
        paidDate?: unknown;
        paymentMethod?: unknown;
      };
      if (typeof amountPaid !== 'number' || !Number.isFinite(amountPaid)) continue;
      payments.push({
        amount: amountPaid,
        date: typeof paidDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(paidDate) ? paidDate.slice(0, 10) : null,
        method: typeof paymentMethod === 'string' && paymentMethod.trim() ? paymentMethod.trim() : null,
      });
    }
  }
  payments.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  return {
    totalFee:
      typeof d.baseFeeAmount === 'number' && Number.isFinite(d.baseFeeAmount) ? d.baseFeeAmount : null,
    balanceDue: balanceDue(detail),
    payments,
  };
}

/** The event's general-information link, only when it is a plain http(s) URL. */
export function safeInfoUrl(value: string | null | undefined): string | null {
  const url = (value ?? '').trim();
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** Whether `event` is a section event (type "Conclave"). */
export function isSectionEvent(event: EventItem): boolean {
  return same(event.type, 'Conclave');
}

/**
 * Section events have no online registration here, so they are listed (to
 * non-candidates) from their member registration URL alone: named, not past,
 * not calendar-only, and with a usable http(s) `registrationUrlMember`.
 */
export function isSectionListable(
  event: EventItem,
  member: EventMember,
  now: Date,
  timeZone = 'America/New_York',
): boolean {
  if (!isSectionEvent(event)) return false;
  if (typeof event.id !== 'number' || !event.name?.trim()) return false;
  if (event.isCalendarOnly === true || isCandidate(member)) return false;
  if (!safeInfoUrl(event.registrationUrlMember)) return false;
  const start = parseEventTime(event.startDateTime, timeZone);
  const end = parseEventTime(event.endDateTime, timeZone) ?? start;
  return !!start && !!end && end.getTime() >= now.getTime();
}

/** Billing figures from the synced lodge104-event_attendees item (they include add-ons and discounts). */
export interface TableBilling {
  balance?: unknown;
  amountDue?: unknown;
  paidInFull?: unknown;
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/**
 * Combines the live LodgeMaster payment summary with the synced attendee
 * billing, using each for what it is good at:
 *   - the synced `amountDue` is the full fee including add-ons and discounts
 *     (the live base fee ignores them), so it is the total;
 *   - the live payments are current (the synced table can lag a recent payment),
 *     so what has been paid comes from them.
 * The balance is therefore the full fee minus the live payments, which counts
 * add-ons that still owe money (a $975 base fee fully paid against a $1,075
 * total leaves $100 due) as well as discounts. Fallbacks, when that can't be
 * computed:
 *   - the synced paid-in-full flag means nothing is owed;
 *   - without a synced fee, or without any live payment lines, the smaller of the
 *     known balances is used (each source alone can overstate what is owed);
 *   - without live data at all, the synced balance stands alone.
 */
export function mergeBilling(
  live: PaymentSummary | null,
  table: TableBilling | undefined,
): PaymentSummary | null {
  if (!table) return live;
  const tableBalance = table.paidInFull === true ? 0 : finiteNumber(table.balance);
  const tableFee = finiteNumber(table.amountDue);
  if (tableBalance === null && tableFee === null) return live;
  const base = live ?? { totalFee: null, balanceDue: null, payments: [] };

  let balanceDue: number | null;
  if (table.paidInFull === true) {
    balanceDue = 0;
  } else if (tableFee !== null && base.payments.length > 0) {
    const paid = base.payments.reduce((sum, p) => sum + p.amount, 0);
    balanceDue = Math.max(0, Math.round((tableFee - paid) * 100) / 100);
  } else {
    const known = [base.balanceDue, tableBalance].filter((n): n is number => n !== null);
    balanceDue = known.length ? Math.min(...known) : null;
  }
  return {
    totalFee: tableFee ?? base.totalFee,
    balanceDue,
    payments: base.payments,
  };
}

/** Whether `event` belongs to a single chapter rather than the whole lodge. */
export function isChapterEvent(event: EventItem): boolean {
  return same(event.type, 'Chapter');
}

/** Whether `event` is a National Program event (open to any member). */
export function isNationalEvent(event: EventItem): boolean {
  return same(event.type, 'National Program');
}

/** Members at the Vigil level (member_data Level === "Vigil"). */
export function isVigilMember(member: EventMember): boolean {
  return same(member.Level, 'Vigil');
}

/**
 * Position titles from member_data `Positions`, e.g.
 * "Website Chairman (Website Committee), Chapter Chief (Ilau Machque)" ->
 * ["website chairman", "chapter chief"]. The unit in parentheses is dropped.
 */
export function positionTitles(positions: string | null | undefined): string[] {
  return (positions ?? '')
    .split(/,(?![^()]*\))/)
    .map((p) =>
      p
        .replace(/\([^)]*\)\s*$/, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

/**
 * Positions that make a member eligible for the leaders' LLD event. Matched on
 * the title, covering every variation in member_data:
 *   - Chapter Chief, Chapter Adviser,
 *   - Lodge Chief, Lodge Adviser,
 *   - Lodge Vice Chiefs ("Vice Chief Administration", ...),
 *   - Lodge Vice Chief Advisers ("Associate Adviser - Administration", ...),
 *   - committee and subcommittee chairmen ("... Chairman", "... Chair"),
 *   - committee advisers ("... Adviser", e.g. "Food Committee Adviser"),
 *   - Council Scout Executive, Lodge Staff Adviser and Chapter Staff Adviser.
 * Not included: chapter vice chiefs and associate advisers ("Ch VC ...",
 * "Ch Assoc Adviser ..."), Past Lodge Chief, Supreme Chief of the Fire,
 * members and Unit OA Reps.
 */
export function isLldLeaderTitle(title: string): boolean {
  const t = title.trim().toLowerCase();
  if (t === 'chapter chief' || t === 'chapter adviser') return true;
  if (t === 'lodge chief' || t === 'lodge adviser') return true;
  if (t === 'council scout executive') return true;
  if (t === 'lodge staff adviser' || t === 'chapter staff adviser') return true;
  if (/^(ch|chapter)\b/.test(t)) return false; // other chapter positions
  if (/^vice chief\b/.test(t)) return true;
  if (/^associate adviser\b/.test(t)) return true;
  if (/\b(chairman|chair)$/.test(t)) return true;
  if (/\badviser$/.test(t)) return true;
  return false;
}

/** Whether `member` holds a position that qualifies them for the leaders' LLD event. */
export function isLldLeader(member: EventMember): boolean {
  return positionTitles(member.Positions).some(isLldLeaderTitle);
}

/** The event's first and last lodge-local calendar dates (YYYY-MM-DD). */
function localDates(event: EventItem, timeZone: string): [string, string] | null {
  const start = parseEventTime(event.startDateTime, timeZone);
  const end = parseEventTime(event.endDateTime, timeZone) ?? start;
  if (!start || !end) return null;
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone });
  return [day(start), day(end)];
}

/**
 * The leaders' LLD event: flagged isLld and running past one calendar day
 * (e.g. the Friday-to-Saturday LEC/LLD), as opposed to the Saturday-only LLD.
 */
export function isLldLeaderEvent(event: EventItem, timeZone = 'America/New_York'): boolean {
  if (event.isLld !== true) return false;
  const dates = localDates(event, timeZone);
  return !!dates && dates[0] !== dates[1];
}

/**
 * For a qualifying leader, the single-day LLD event (flagged isLld or of type
 * LLD) on the same weekend as a leaders' LLD event is hidden, since the
 * leaders' event replaces it. It is only hidden while the replacement is really
 * available to this member at `now` (listable: online registration on, window not
 * closed, not past); otherwise the member would be left with neither event.
 */
export function isHiddenLldDayEvent(
  event: EventItem,
  allEvents: Iterable<EventItem>,
  member: EventMember,
  now: Date,
  timeZone = 'America/New_York',
): boolean {
  if (!isLldLeader(member)) return false;
  if (event.isLld !== true && !same(event.type, 'LLD')) return false;
  const dates = localDates(event, timeZone);
  if (!dates || dates[0] !== dates[1]) return false; // only single-day events
  for (const other of allEvents) {
    if (other.id === event.id || !isLldLeaderEvent(other, timeZone)) continue;
    if (!isEventListable(other, member, now, timeZone)) continue;
    const span = localDates(other, timeZone);
    if (span && dates[0] >= span[0] && dates[0] <= span[1]) return true;
  }
  return false;
}

/** "Candidate" is a member who has not yet completed their Ordeal. */
export function isCandidate(member: EventMember): boolean {
  return same(member.Level, 'Candidate');
}

/**
 * Whether `event` belongs in `member`'s list at `now`: every rule below, except
 * that registration may not have opened yet (such events are listed with their
 * opening date but can't be registered for; see isEventEligible).
 *   - never an event of type "Webelos",
 *   - a modern LodgeMaster event with online registration enabled,
 *   - not past (it hasn't ended), and not calendar-only. Events hidden from the
 *     calendar (isHiddenFromCalendar) are still offered, since the lodge hides
 *     some events from the public calendar but keeps online registration on,
 *   - both registration dates present and `now` not past the closing date,
 *   - chapter events only for (non-candidate) members of that chapter,
 *   - candidates only see Ordeal inductions,
 *   - Vigil inductions only for Vigil-level members. An event whose
 *     isVigilInduction is missing or not a boolean is never offered, since its
 *     classification is unknown,
 *   - the leaders' LLD event (isLld, more than one day) only for members with
 *     a qualifying position (see isLldLeaderTitle).
 */
export function isEventListable(
  event: EventItem,
  member: EventMember,
  now: Date,
  timeZone = 'America/New_York',
): boolean {
  if (typeof event.id !== 'number' || !event.name?.trim()) return false;
  if (event.isModernEvent !== true || event.isOnlineRegEnabled !== true) return false;
  if (event.isCalendarOnly === true) return false;
  if (same(event.type, 'Webelos')) return false;

  const start = parseEventTime(event.startDateTime, timeZone);
  const end = parseEventTime(event.endDateTime, timeZone) ?? start;
  if (!start || !end || end.getTime() < now.getTime()) return false;

  const regOpens = parseEventTime(event.onlineRegStartDate, timeZone);
  const regCloses = parseEventTime(event.onlineRegEndDate, timeZone);
  if (!regOpens || !regCloses) return false;
  if (now.getTime() > regCloses.getTime()) return false;

  if (isChapterEvent(event)) {
    // Candidates only see lodge Ordeal inductions, never chapter events.
    if (isCandidate(member)) return false;
    if (!same(event.chapter, member.Chapter)) return false;
  }
  if (isCandidate(member) && event.isOrdealInduction !== true) return false;

  if (typeof event.isVigilInduction !== 'boolean') return false;
  if (event.isVigilInduction && !isVigilMember(member)) return false;

  // The leaders' LLD event is only for members holding a qualifying position.
  if (isLldLeaderEvent(event, timeZone) && !isLldLeader(member)) return false;

  return true;
}

/** Whether online registration for `event` is open for `member` right now. */
export function isEventEligible(
  event: EventItem,
  member: EventMember,
  now: Date,
  timeZone = 'America/New_York',
): boolean {
  if (!isEventListable(event, member, now, timeZone)) return false;
  const regOpens = parseEventTime(event.onlineRegStartDate, timeZone);
  return !!regOpens && now.getTime() >= regOpens.getTime();
}

/**
 * A National Program event the member already registered for. It stays listed
 * (with its payments, balance and payment link) after online registration
 * closes, until the event itself ends, since money may still be owed.
 * Registration eligibility is a separate question (see isEventEligible).
 */
export function isRegisteredNationalEvent(
  event: EventItem,
  registeredEventIds: ReadonlySet<number>,
  now: Date,
  timeZone = 'America/New_York',
): boolean {
  if (typeof event.id !== 'number' || !registeredEventIds.has(event.id)) return false;
  if (!event.name?.trim() || !isNationalEvent(event)) return false;
  if (event.isModernEvent !== true || event.isCalendarOnly === true) return false;
  const start = parseEventTime(event.startDateTime, timeZone);
  const end = parseEventTime(event.endDateTime, timeZone) ?? start;
  return !!start && !!end && end.getTime() >= now.getTime();
}

/** Listed events (open or opening later), soonest first, trimmed to what the page displays. */
export function eligibleEvents(
  events: Iterable<EventItem>,
  member: EventMember,
  now: Date,
  timeZone = 'America/New_York',
  registeredEventIds: ReadonlySet<number> = new Set(),
  balances: ReadonlyMap<number, PaymentSummary> = new Map(),
): EligibleEvent[] {
  const all = [...events];
  return (
    all
      .filter(
        (e) =>
          isEventListable(e, member, now, timeZone) ||
          isSectionListable(e, member, now, timeZone) ||
          isRegisteredNationalEvent(e, registeredEventIds, now, timeZone),
      )
      // Leaders get the leaders' LLD instead of that weekend's day LLD (kept if
      // they already registered for it, so the registration stays visible).
      .filter(
        (e) =>
          registeredEventIds.has(e.id as number) ||
          !isHiddenLldDayEvent(e, all, member, now, timeZone),
      )
      .map((e) => ({
        id: String(e.id),
        name: (e.name as string).trim(),
        location: e.eventLocation?.trim() || null,
        startDateTime: e.startDateTime as string,
        endDateTime: e.endDateTime ?? null,
        alreadyRegistered: registeredEventIds.has(e.id as number),
        chapterEvent: isChapterEvent(e),
        nationalEvent: isNationalEvent(e),
        moreInfoUrl: safeInfoUrl(e.moreInfoUrl),
        sectionEvent: isSectionEvent(e),
        registrationUrl: isSectionEvent(e) ? safeInfoUrl(e.registrationUrlMember) : null,
        balanceDue: balances.get(e.id as number)?.balanceDue ?? null,
        totalFee: balances.get(e.id as number)?.totalFee ?? null,
        payments: balances.get(e.id as number)?.payments ?? [],
        registrationOpens:
          isSectionEvent(e) ||
          registeredEventIds.has(e.id as number) ||
          isEventEligible(e, member, now, timeZone)
            ? null
            : (e.onlineRegStartDate as string).slice(0, 10),
      }))
      .sort((a, b) => a.startDateTime.localeCompare(b.startDateTime))
  );
}

/**
 * A candidate may hold only one Ordeal registration at a time. Returns the
 * Ordeal induction they're registered for that hasn't ended yet (soonest
 * first), or null. Once it ends, they're free to register for another.
 *
 * Looks at every registered event, not just ones still open for online
 * registration, so a registration whose window has since closed still counts.
 */
export function activeOrdealRegistration(
  events: Iterable<EventItem>,
  registeredEventIds: ReadonlySet<number>,
  now: Date,
  timeZone = 'America/New_York',
): EventItem | null {
  const active = [...events].filter((e) => {
    if (typeof e.id !== 'number' || !registeredEventIds.has(e.id)) return false;
    if (e.isOrdealInduction !== true) return false;
    const start = parseEventTime(e.startDateTime, timeZone);
    const end = parseEventTime(e.endDateTime, timeZone) ?? start;
    return !!end && end.getTime() >= now.getTime();
  });
  active.sort((a, b) => (a.startDateTime ?? '').localeCompare(b.startDateTime ?? ''));
  return active[0] ?? null;
}

/**
 * What the member can do with one eligible event:
 *   - 'registered': already registered for it,
 *   - 'blocked':    a candidate already holding a different, unfinished Ordeal,
 *   - 'open':       may register.
 */
export function registrationState(
  eventId: number,
  member: EventMember,
  registeredEventIds: ReadonlySet<number>,
  activeOrdeal: EventItem | null,
): 'registered' | 'blocked' | 'open' {
  if (registeredEventIds.has(eventId)) return 'registered';
  if (isCandidate(member) && activeOrdeal && activeOrdeal.id !== eventId) return 'blocked';
  return 'open';
}
