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
}

/** What the member's record contributes to eligibility. */
export interface EventMember {
  Chapter?: string | null;
  Level?: string | null;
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

/** Whether `event` belongs to a single chapter rather than the whole lodge. */
export function isChapterEvent(event: EventItem): boolean {
  return same(event.type, 'Chapter');
}

/** Members at the Vigil level (member_data Level === "Vigil"). */
export function isVigilMember(member: EventMember): boolean {
  return same(member.Level, 'Vigil');
}

/** "Candidate" is a member who has not yet completed their Ordeal. */
export function isCandidate(member: EventMember): boolean {
  return same(member.Level, 'Candidate');
}

/**
 * Whether `event` belongs in `member`'s list at `now`: every rule below, except
 * that registration may not have opened yet (such events are listed with their
 * opening date but can't be registered for; see isEventEligible).
 *   - a modern LodgeMaster event with online registration enabled,
 *   - not past (it hasn't ended), and not calendar-only. Events hidden from the
 *     calendar (isHiddenFromCalendar) are still offered, since the lodge hides
 *     some events from the public calendar but keeps online registration on,
 *   - both registration dates present and `now` not past the closing date,
 *   - chapter events only for (non-candidate) members of that chapter,
 *   - candidates only see Ordeal inductions,
 *   - Vigil inductions only for Vigil-level members. An event whose
 *     isVigilInduction is missing or not a boolean is never offered, since its
 *     classification is unknown.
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

/** Listed events (open or opening later), soonest first, trimmed to what the page displays. */
export function eligibleEvents(
  events: Iterable<EventItem>,
  member: EventMember,
  now: Date,
  timeZone = 'America/New_York',
  registeredEventIds: ReadonlySet<number> = new Set(),
): EligibleEvent[] {
  return [...events]
    .filter((e) => isEventListable(e, member, now, timeZone))
    .map((e) => ({
      id: String(e.id),
      name: (e.name as string).trim(),
      location: e.eventLocation?.trim() || null,
      startDateTime: e.startDateTime as string,
      endDateTime: e.endDateTime ?? null,
      alreadyRegistered: registeredEventIds.has(e.id as number),
      chapterEvent: isChapterEvent(e),
      registrationOpens: isEventEligible(e, member, now, timeZone)
        ? null
        : (e.onlineRegStartDate as string).slice(0, 10),
    }))
    .sort((a, b) => a.startDateTime.localeCompare(b.startDateTime));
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
