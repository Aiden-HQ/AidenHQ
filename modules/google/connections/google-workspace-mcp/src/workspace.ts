import { createHash } from "node:crypto";
import { type GoogleClient, GoogleApiError, GoogleAuthError } from "./google.js";
import { blocksOf, conflictWith } from "./find-times.js";
import { type DocsOp, docsWrite, type DriveCreateOp, driveCreateFile, type SheetsOp, SHEETS, sheetIdFrom, sheetsWrite, type SlidesOp, slidesWrite } from "./docs-writes.js";
import { type ShareOp, shareFile } from "./share-writes.js";
import { dateIn, instantIn, renderInZone, wallInstant, zoneOrUtc } from "./zones.js";

export { renderInZone };
import { SEND_HEADER } from "./inbox.js";

const CAL = "https://www.googleapis.com/calendar/v3";
const DRIVE = "https://www.googleapis.com/drive/v3";

export interface GEvent {
  id: string;
  eventType?: string;
  recurrence?: string[];
  workingLocationProperties?: { type?: string; customLocation?: { label?: string }; officeLocation?: { label?: string } };
  transparency?: string;
  recurringEventId?: string;
  summary?: string;
  status?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: { email?: string; displayName?: string; self?: boolean; responseStatus?: string; resource?: boolean; comment?: string; optional?: boolean }[];
  location?: string;
  description?: string;
  hangoutLink?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  attachments?: { fileId?: string; title?: string; fileUrl?: string }[];
  htmlLink?: string;
  organizer?: { email?: string; self?: boolean };
  attendeesOmitted?: boolean;
  etag?: string;
}

export type OccurrenceFound = { id: string; etag?: string; organizer_self: boolean; attendees: { email?: string; response_status?: string; self?: true }[]; start?: string; end?: string; status?: string };

export interface NormalizedEvent {
  id: string;
  series_id?: string;
  title: string;
  start: string;
  end: string;
  timezone?: string;
  /** `start` and `end` converted into the owner's zone (OWNER_TIMEZONE): the value to quote to the owner. Absent on an all-day event, which is a date, not an instant. */
  owner_start?: string;
  owner_end?: string;
  all_day: boolean;
  status?: string;
  attendees: { name?: string; email?: string; self?: boolean; response_status?: string }[];
  organizer?: { email?: string; self?: boolean };
  location?: string;
  /** The event's agenda or notes, exactly as Google holds them; `""` when it has none. calendar_update_event replaces it whole. */
  description: string;
  meet_link?: string;
  attachments: { file_id?: string; title?: string; url?: string }[];
  html_link?: string;
  /** Google's recurrence lines of a series master (`RRULE:`, `EXRULE:`, `RDATE:`, `EXDATE:`) with `start`/`end` the first occurrence; absent on a single event. */
  recurrence?: string[];
  /** Google's version tag: calendar_update_event's `etag` refuses the change when the event moved on since it was read. */
  etag?: string;
}

/**
 * start and end rendered in the event's own zone, with that same zone labelled, so the offset and
 * the `timezone` never disagree, and the same instants in the owner's zone (`owner_start`/`owner_end`),
 * the value an agent quotes to the owner. An all-day event is a date, not an instant, so it keeps the
 * date Google gave and is not converted.
 */
function eventTimes(e: GEvent): { start: string; end: string; timezone?: string; owner_start?: string; owner_end?: string } {
  if (!e.start?.dateTime) return { start: `${e.start?.date}T00:00:00Z`, end: `${e.end?.date}T00:00:00Z`, timezone: e.start?.timeZone };
  const zone = zoneOrUtc(e.start.timeZone ?? e.end?.timeZone);
  const owner = zoneOrUtc(process.env.OWNER_TIMEZONE);
  // Google may omit the offset when it sends `timeZone`; both times are resolved on the event's clock, never the server's.
  const start = instantIn(e.start.dateTime, zone);
  const end = instantIn(e.end?.dateTime ?? e.start.dateTime, e.end?.timeZone ?? zone);
  return { start: renderInZone(start, zone), end: renderInZone(end, zone), timezone: zone, owner_start: renderInZone(start, owner), owner_end: renderInZone(end, owner) };
}

function normalizeEvent(e: GEvent): NormalizedEvent {
  const allDay = !e.start?.dateTime;
  const meet = e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri;
  const times = eventTimes(e);
  return {
    id: e.id,
    series_id: e.recurringEventId,
    title: e.summary ?? "",
    start: times.start,
    end: times.end,
    timezone: times.timezone,
    ...(times.owner_start ? { owner_start: times.owner_start } : {}),
    ...(times.owner_end ? { owner_end: times.owner_end } : {}),
    all_day: allDay,
    status: e.status,
    attendees: (e.attendees ?? [])
      .filter((a) => !a.resource)
      .map((a) => ({ name: a.displayName, email: a.email, self: a.self, response_status: a.responseStatus })),
    organizer: e.organizer ? { email: e.organizer.email, self: e.organizer.self } : undefined,
    location: e.location,
    description: e.description ?? "",
    meet_link: meet,
    attachments: (e.attachments ?? []).map((a) => ({ file_id: a.fileId, title: a.title, url: a.fileUrl })),
    html_link: e.htmlLink,
    recurrence: e.recurrence,
    etag: e.etag,
  };
}

export const RECURRENCE_LINES = 10;
export const RECURRENCE_LINE_CHARS = 1000;

/** An RFC 5545 recurrence line Google takes (`RRULE:`, `EXRULE:`, `RDATE:`, `EXDATE:`, any case) on one line; the tool's schema checks it, and an empty list clears a series. */
export const RECURRENCE_LINE = /^(?:RRULE|EXRULE|RDATE|EXDATE)(?:;[^:\r\n]*)?:[ \t]*\S.*$/i;

export type SendUpdates = "all" | "externalOnly" | "none";
/** `recurrence` makes the event a series master (start/end the first occurrence); updating it changes the master's rule, not one occurrence. */
export interface EventInput { title?: string; start?: string; end?: string; timezone?: string; description?: string; location?: string; recurrence?: string[] }

const when = (t: string, zone?: string) => (/^\d{4}-\d{2}-\d{2}$/.test(t) ? { date: t } : { dateTime: t, ...(zone ? { timeZone: zone } : {}) });
function eventFields(e: EventInput): Record<string, unknown> {
  return {
    ...(e.title !== undefined ? { summary: e.title } : {}),
    ...(e.start !== undefined ? { start: when(e.start, e.timezone) } : {}),
    ...(e.end !== undefined ? { end: when(e.end, e.timezone) } : {}),
    ...(e.description !== undefined ? { description: e.description } : {}),
    ...(e.location !== undefined ? { location: e.location } : {}),
    ...(e.recurrence !== undefined ? { recurrence: e.recurrence } : {}),
  };
}

const EVENT_FIELDS =
  "items(id,recurringEventId,recurrence,summary,status,start,end,attendees(email,displayName,self,responseStatus,resource),organizer(email,self),location,description,hangoutLink,conferenceData(entryPoints(entryPointType,uri)),attachments(fileId,title,fileUrl),htmlLink,etag),nextPageToken";

export class EventConflict extends Error {}
export class EventChanged extends Error {
  constructor() {
    super("The event changed since you read it (Google's version no longer matches). Nothing was changed: read it again with calendar_get_event and decide again");
  }
}

export type Attendee = string | { email: string; optional?: boolean };
/** Google's documents.get suggestionsViewMode: how suggestions are shown, and whether SUGGESTIONS_INLINE makes their indexes valid for a following suggestion write. */
export type SuggestionsViewMode = "DEFAULT_FOR_CURRENT_ACCESS" | "SUGGESTIONS_INLINE" | "PREVIEW_SUGGESTIONS_ACCEPTED" | "PREVIEW_WITHOUT_SUGGESTIONS";
const guest = (a: Attendee) => (typeof a === "string" ? { email: a } : { email: a.email, ...(a.optional ? { optional: true } : {}) });
const emailOf = (a: Attendee) => (typeof a === "string" ? a : a.email);
/** The calendar's own account leads the guest list, accepted, so guests see who hosts (Google marks `organizer` read-only: it is not sent). Already listed (any case): left as given. */
type Invitee = { email: string; optional?: boolean; responseStatus?: string };
const withOwner = (list: Invitee[], owner?: string): Invitee[] => (!owner || list.some((x) => x.email.toLowerCase() === owner.toLowerCase()) ? list : [{ email: owner, responseStatus: "accepted" }, ...list]);

/** base32hex only: the same key always names the same event. */
export function eventIdFor(calendar: string, key: string): string {
  return createHash("sha256").update(`${calendar}\n${key}`).digest("hex").slice(0, 40);
}

const MAX_RAW_EVENTS = 2500;
const SERIES_READS = 5;
const OFFSET = /(?:[zZ]|[+-]\d\d(?::?\d\d)?)$/;
/** [start, end) in epoch ms of a timed change, or null for an all-day one; a time with no offset needs `timezone`. */
function conflictRange(e: { start: string; end: string; timezone?: string }): [number, number] | null {
  if (!e.start.includes("T") || !e.end.includes("T")) return null;
  const at = (t: string) => {
    if (OFFSET.test(t)) return Date.parse(t);
    if (!e.timezone) throw new Error("a time needs its UTC offset (2026-11-24T15:00:00+04:00) or a timezone");
    return wallInstant(t, e.timezone);
  };
  const r: [number, number] = [at(e.start), at(e.end)];
  if (!(r[0] < r[1])) throw new Error("the event must end after it starts");
  return r;
}

export class Workspace {
  /** The last file text this workspace downloaded, for consecutive pages of one revision. */
  private exportCache?: { id: string; revision: string; text: string; truncated: boolean };

  /** Each thread id set's message order (fingerprinted), so a continuation page does not re-read every message's metadata. */
  private readonly threadOrders = new Map<string, string[]>();

  constructor(
    private readonly g: GoogleClient,
    private readonly calendarId = "primary",
    /** The account's own email: the guest list of an event it creates always carries it. */
    private readonly ownerEmail?: string,
  ) {}

  async listEvents(start: string, end: string, query?: string, max = 100): Promise<NormalizedEvent[]> {
    const out: NormalizedEvent[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.g.get<{ items?: GEvent[]; nextPageToken?: string }>(`${CAL}/calendars/${encodeURIComponent(this.calendarId)}/events`, {
        timeMin: new Date(start).toISOString(),
        timeMax: new Date(end).toISOString(),
        singleEvents: true, // expand recurring series into occurrences (occurrence IDs)
        orderBy: "startTime",
        maxResults: Math.min(250, max),
        q: query,
        pageToken,
        fields: EVENT_FIELDS,
      });
      out.push(...(page.items ?? []).map(normalizeEvent));
      pageToken = page.nextPageToken;
    } while (pageToken && out.length < max);
    const events = out.slice(0, max);
    // An expanded occurrence carries no rule: each series is answered from its master, a few reads at a time; an unreadable master leaves its rows without one.
    const ids = [...new Set(events.flatMap((e) => (e.series_id ? [e.series_id] : [])))];
    const rules = new Map<string, string[] | undefined>();
    for (let i = 0; i < ids.length; i += SERIES_READS) {
      await Promise.all(ids.slice(i, i + SERIES_READS).map(async (id) => rules.set(id, await this.rawEvent(id).then((m) => m.recurrence, (err) => (err instanceof GoogleAuthError && err.expired ? Promise.reject(err) : undefined)))));
    }
    return events.map((e) => {
      const rule = e.series_id ? rules.get(e.series_id) : undefined;
      return rule ? { ...e, recurrence: rule } : e;
    });
  }

  async getEvent(id: string): Promise<NormalizedEvent> {
    return normalizeEvent(await this.rawEvent(id));
  }

  /** One occurrence by iCalUID (what an invitation's REPLY or COUNTER names) and original start: `events.list` by iCalUID finds the event or master; a series answers through `events.instances`. */
  async findOccurrence(icalUid: string, originalStart?: string): Promise<OccurrenceFound | { none: true }> {
    const fields = "items(id,etag,status,recurrence,recurringEventId,start,end,organizer(self),attendees(email,self,responseStatus,resource))";
    const found = (await this.g.get<{ items?: GEvent[] }>(this.eventUrl(), { iCalUID: icalUid, fields })).items ?? [];
    const series = found.find((e) => e.recurrence?.length);
    let hit: GEvent | undefined = found.find((e) => !e.recurringEventId && !e.recurrence?.length);
    if (series) {
      // A series needs the occurrence's original start (a reply about the whole series names none: no one occurrence).
      if (!originalStart) return { none: true };
      const from = Date.parse(originalStart);
      if (Number.isNaN(from)) throw new Error("original_start is not a time");
      hit = (await this.g.get<{ items?: GEvent[] }>(`${this.eventUrl(series.id)}/instances`, { originalStart: new Date(from).toISOString(), fields })).items?.[0];
    }
    if (!hit) return { none: true };
    const at = (t?: { dateTime?: string; date?: string }) => (t?.dateTime ? new Date(Date.parse(t.dateTime)).toISOString().replace(/\.\d{3}Z$/, "Z") : t?.date ? `${t.date}T00:00:00Z` : undefined);
    return {
      id: hit.id, ...(hit.etag ? { etag: hit.etag } : {}), organizer_self: hit.organizer?.self === true,
      attendees: (hit.attendees ?? []).filter((a) => !a.resource).slice(0, 50).map((a) => ({ email: a.email, response_status: a.responseStatus, ...(a.self ? { self: true } : {}) })),
      ...(at(hit.start) ? { start: at(hit.start) } : {}), ...(at(hit.end) ? { end: at(hit.end) } : {}), ...(hit.status ? { status: hit.status } : {}),
    } as OccurrenceFound;
  }

  async rawEvents(start: string, end: string): Promise<{ events: GEvent[]; timeZone: string }> {
    const events: GEvent[] = [];
    let pageToken: string | undefined;
    let timeZone = "UTC";
    do {
      if (events.length >= MAX_RAW_EVENTS) throw new Error("too many events in that period to check availability: ask for a shorter one");
      const page = await this.g.get<{ items?: GEvent[]; nextPageToken?: string; timeZone?: string }>(this.eventUrl(), {
        timeMin: new Date(start).toISOString(),
        timeMax: new Date(end).toISOString(),
        singleEvents: true,
        orderBy: "startTime",
        maxResults: 250,
        pageToken,
        fields: "timeZone,items(id,recurringEventId,summary,status,eventType,transparency,workingLocationProperties(type,customLocation(label),officeLocation(label)),start,end,organizer(self),attendees(email,self,responseStatus,resource)),nextPageToken",
      });
      events.push(...(page.items ?? []));
      if (page.timeZone) timeZone = page.timeZone;
      pageToken = page.nextPageToken;
    } while (pageToken);
    return { events, timeZone };
  }

  /** Other people's busy time (Calendar's freeBusy; needs the optional calendar.events.freebusy scope). `hidden`: a calendar Google would not show. */
  async freeBusy(emails: string[], start: string, end: string): Promise<{ busy: { start: string; end: string }[]; byEmail: Record<string, { start: string; end: string }[]>; hidden: string[] }> {
    const r = await this.g.request<{ calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: unknown[] }> }>(
      "POST",
      `${CAL}/freeBusy`,
      {},
      { timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(), items: emails.map((id) => ({ id })) },
    );
    const busy: { start: string; end: string }[] = [], hidden: string[] = [], byEmail: Record<string, { start: string; end: string }[]> = {};
    for (const email of emails) {
      const c = r.calendars?.[email];
      if (!c || c.errors?.length) hidden.push(email);
      else {
        byEmail[email] = c.busy ?? [];
        busy.push(...byEmail[email]);
      }
    }
    return { busy, byEmail, hidden };
  }

  async workingLocations(email: string, start: string, end: string): Promise<{ date: string; kind: "home" | "office" | "custom"; label?: string }[]> {
    const page = await this.g.get<{ items?: GEvent[] }>(`${CAL}/calendars/${encodeURIComponent(email)}/events`, {
      timeMin: new Date(start).toISOString(),
      timeMax: new Date(end).toISOString(),
      eventTypes: "workingLocation",
      singleEvents: true,
      maxResults: 100,
      fields: "items(start,workingLocationProperties(type,customLocation(label),officeLocation(label)))",
    });
    return (page.items ?? []).flatMap((e) => {
      const date = e.start?.date ?? (e.start?.dateTime ? dateIn(Date.parse(e.start.dateTime), zoneOrUtc(e.start.timeZone)) : undefined);
      if (!date) return [];
      const t = e.workingLocationProperties?.type;
      const label = (e.workingLocationProperties?.officeLocation?.label ?? e.workingLocationProperties?.customLocation?.label)?.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
      return [{ date, kind: t === "homeOffice" ? ("home" as const) : t === "officeLocation" ? ("office" as const) : ("custom" as const), ...(label ? { label } : {}) }];
    });
  }

  /**
   * Refuses a timed change onto a time another event holds on the owner's calendar, so a time that filled up since the owner chose it is reported, never double-booked.
   * `except` is the event being created or moved (an occurrence's id leaves out just it; a series' id its occurrences too). All-day events are not checked.
   */
  private async assertFree(e: { start: string; end: string; timezone?: string }, except: string, allowConflict?: boolean) {
    const range = conflictRange(e);
    if (!range || allowConflict) return;
    const { events, timeZone } = await this.rawEvents(new Date(range[0]).toISOString(), new Date(range[1]).toISOString());
    const taken = conflictWith(blocksOf(events, timeZone, except), range[0], range[1]);
    if (taken) throw new EventConflict(`${taken.title ? `"${taken.title}"` : "Another event"} already holds ${renderInZone(new Date(taken.start).toISOString(), e.timezone ?? timeZone)} to ${renderInZone(new Date(taken.end).toISOString(), e.timezone ?? timeZone)} on this calendar. Nothing was changed: tell the owner, and offer other times (calendar_find_times) or a deliberate double-booking (allow_conflict)`);
  }

  /** Moving a series shifts every occurrence alike: the next 12 weeks are checked at their shifted times before anything changes. */
  private async assertSeriesFree(held: GEvent, e: { start: string; end: string; timezone?: string }, allowConflict?: boolean) {
    const range = conflictRange(e);
    if (!range || allowConflict || !held.start?.dateTime || !held.end?.dateTime) return;
    const [ds, de] = [range[0] - Date.parse(held.start.dateTime), range[1] - Date.parse(held.end.dateTime)];
    if (!ds && !de) return;
    const from = Math.max(Date.now(), Date.parse(held.start.dateTime));
    const { events, timeZone } = await this.rawEvents(new Date(from).toISOString(), new Date(from + 84 * 86_400_000 + Math.max(ds, de, 0)).toISOString());
    const blocks = blocksOf(events, timeZone, held.id);
    for (const o of events) {
      if (o.recurringEventId !== held.id || !o.start?.dateTime || !o.end?.dateTime) continue;
      const [s, en] = [Date.parse(o.start.dateTime) + ds, Date.parse(o.end.dateTime) + de];
      const taken = conflictWith(blocks, s, en);
      if (taken) throw new EventConflict(`Moving the whole series would put its ${renderInZone(new Date(s).toISOString(), e.timezone ?? timeZone).slice(0, 10)} occurrence on ${taken.title ? `"${taken.title}"` : "another event"}. Nothing was changed: tell the owner, move that one occurrence instead, or allow_conflict`);
    }
  }

  private eventUrl(id?: string) {
    return `${CAL}/calendars/${encodeURIComponent(this.calendarId)}/events${id ? `/${encodeURIComponent(id)}` : ""}`;
  }

  /** The event as Google holds it, every field: a PATCH of `attendees` replaces the whole list, so it is merged from this. */
  private rawEvent(id: string): Promise<GEvent> {
    return this.g.get<GEvent>(this.eventUrl(id));
  }


  /** A retried create finds its event by the id derived from `request_key` (Google answers 409). */
  async createEvent(e: EventInput & { attendees?: Attendee[]; meet?: boolean; request_key: string; allow_conflict?: boolean }, sendUpdates: SendUpdates): Promise<NormalizedEvent> {
    const id = eventIdFor(this.calendarId, e.request_key);
    // A retry finds its own event first: it must not fail as a conflict with itself, nor create a second one.
    const done = await this.rawEvent(id).catch((err) => (err instanceof GoogleApiError && err.status === 404 ? undefined : Promise.reject(err)));
    if (done?.status === "cancelled") throw new Error("A booking made under this request_key was cancelled, so Google keeps its id: nothing was created. Use a new request_key for a new booking");
    if (done) return normalizeEvent(done);
    // Google expands a timed series from its zone, so it takes one where a single event could do with the offset alone.
    if (e.recurrence?.length && e.start?.includes("T") && !e.timezone) throw new Error("a recurring event with a time needs timezone (an IANA zone, e.g. Asia/Dubai): Google expands the series from it");
    if (e.start && e.end) await this.assertFree({ start: e.start, end: e.end, timezone: e.timezone }, id, e.allow_conflict);
    const body = {
      id,
      ...eventFields(e),
      ...(e.attendees?.length ? { attendees: withOwner(e.attendees.map(guest), this.ownerEmail) } : {}),
      ...(e.meet ? { conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
    };
    try {
      return normalizeEvent(await this.g.request<GEvent>("POST", this.eventUrl(), { sendUpdates, ...(e.meet ? { conferenceDataVersion: 1 } : {}) }, body));
    } catch (err) {
      // The same key already made this event (a concurrent retry), or its cancelled copy still holds the id.
      if (err instanceof GoogleApiError && err.status === 409) {
        const winner = await this.rawEvent(id);
        if (winner.status === "cancelled") throw new Error("A booking made under this request_key was cancelled, so Google keeps its id: nothing was created. Use a new request_key for a new booking");
        return normalizeEvent(winner);
      }
      throw err;
    }
  }

  /** Attendees are added to and removed from the list Google holds. The change applies only to the version it was checked against (If-Match): `etag` is the caller's, else the one just fetched. */
  async updateEvent(id: string, e: EventInput & { add_attendees?: Attendee[]; remove_attendees?: string[]; etag?: string; allow_conflict?: boolean }, sendUpdates: SendUpdates): Promise<NormalizedEvent> {
    const body: Record<string, unknown> = eventFields(e);
    if (!Object.keys(body).length && !e.add_attendees?.length && !e.remove_attendees?.length) throw new Error("nothing to change: pass a new title, time, description, location, recurrence or attendees");
    const held = await this.rawEvent(id);
    if (e.etag && held.etag && e.etag !== held.etag) throw new EventChanged();
    // Turning a timed event into a series: Google expands it from a zone, so start and end go out zoned, built from the held times.
    if (e.recurrence?.length && !held.recurrence?.length) {
      const [s0, e0] = [e.start ?? held.start?.dateTime, e.end ?? held.end?.dateTime];
      if (s0?.includes("T") && e0?.includes("T")) {
        const zone = e.timezone ?? held.start?.timeZone ?? held.end?.timeZone;
        if (!zone) throw new Error("this event has no time zone on record: to make it a series pass timezone (an IANA zone, e.g. Asia/Dubai), or start and end with timezone");
        body.start = when(s0, zone);
        body.end = when(e0, zone);
      }
    }
    // A partial time change is checked as the whole interval it makes with the event's other boundary.
    const [start, end] = [e.start ?? held.start?.dateTime, e.end ?? held.end?.dateTime];
    if ((e.start || e.end) && start && end) {
      await this.assertFree({ start, end, timezone: e.timezone }, held.id, e.allow_conflict);
      if (held.recurrence?.length && e.recurrence?.length !== 0) await this.assertSeriesFree(held, { start, end, timezone: e.timezone }, e.allow_conflict);
    }
    if (e.add_attendees?.length || e.remove_attendees?.length) {
      const gone = new Set((e.remove_attendees ?? []).map((a) => a.toLowerCase()));
      // Google left some attendees out of the event it returned (a large event): a PATCH of the list would drop them.
      if (held.attendeesOmitted) throw new Error("Google didn't return this event's full guest list, so attendees can't be changed safely here");
      const kept = (held.attendees ?? []).filter((a) => !gone.has(String(a.email).toLowerCase()));
      const have = new Set(kept.map((a) => String(a.email).toLowerCase()));
      const added = (e.add_attendees ?? []).filter((a) => !have.has(emailOf(a).toLowerCase())).map(guest);
      // An event with no guests that gets some: the owner joins the list too.
      body.attendees = [...kept, ...(held.attendees?.length || !added.length ? added : withOwner(added, this.ownerEmail))];
    }
    try {
      return normalizeEvent(await this.g.request<GEvent>("PATCH", this.eventUrl(id), { sendUpdates }, body, held.etag));
    } catch (err) {
      if (err instanceof GoogleApiError && err.status === 412) throw new EventChanged();
      throw err;
    }
  }

  async deleteEvent(id: string, sendUpdates: SendUpdates): Promise<{ id: string; deleted: true }> {
    await this.g.request("DELETE", this.eventUrl(id), { sendUpdates });
    return { id, deleted: true };
  }

  async respondToEvent(id: string, response: "accepted" | "declined" | "tentative"): Promise<NormalizedEvent> {
    const self = ((await this.rawEvent(id)).attendees ?? []).find((a) => a.self);
    if (!self) throw new Error("you aren't an attendee of this event (an event you organise needs no answer)");
    // Only the owner's own entry, marked as a partial list, so no other guest is touched.
    const mine = { ...self, responseStatus: response };
    return normalizeEvent(await this.g.request<GEvent>("PATCH", this.eventUrl(id), {}, { attendees: [mine], attendeesOmitted: true }));
  }

  /** One page of at most `max` files matching `q`; `incompleteSearch` is Drive's admission that an all-drives request could not cover every shared drive. */
  async listFiles(q: string, max = 50, pageToken?: string): Promise<{ files: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }> {
    const res = await this.g.get<{ files?: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }>(`${DRIVE}/files`, {
      q,
      pageSize: Math.max(1, Math.min(100, max)),
      orderBy: "modifiedTime desc",
      pageToken,
      fields: "nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,createdTime,version,webViewLink,size,owners(displayName,emailAddress))",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: "allDrives",
    });
    return { files: res.files ?? [], ...(res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}), ...(res.incompleteSearch ? { incompleteSearch: true } : {}) };
  }

  /** `max` rows over pages: truncated only when the cap stopped it with a page still to come, or Drive said the all-drives search was incomplete. */
  private async collectFiles(q: string, max: number, pageToken?: string): Promise<{ files: DriveFile[]; nextPageToken?: string; truncated: boolean; incompleteSearch?: boolean }> {
    const files: DriveFile[] = [];
    let token = pageToken, incomplete = false;
    for (;;) {
      const page = await this.listFiles(q, Math.max(1, Math.min(100, max - files.length)), token);
      files.push(...page.files);
      token = page.nextPageToken;
      incomplete ||= !!page.incompleteSearch;
      if (files.length >= max) return { files: files.slice(0, max), ...(token ? { nextPageToken: token } : {}), truncated: !!token || incomplete, ...(incomplete ? { incompleteSearch: true } : {}) };
      if (!token) return { files, truncated: incomplete, ...(incomplete ? { incompleteSearch: true } : {}) };
    }
  }

  /** One page of files modified at or after `since` (src_docs' baseline listing; later passes follow the Changes feed). Folders excluded. */
  async modifiedSince(since: string, pageToken?: string): Promise<{ files: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }> {
    const res = await this.g.get<{ files?: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }>(`${DRIVE}/files`, {
      q: `modifiedTime >= '${new Date(since).toISOString()}' and mimeType != 'application/vnd.google-apps.folder'`,
      pageSize: 100,
      pageToken,
      fields: `nextPageToken,incompleteSearch,files(${SYNC_FILE_FIELDS})`,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: "allDrives",
    });
    return { files: res.files ?? [], ...(res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}), ...(res.incompleteSearch ? { incompleteSearch: true } : {}) };
  }

  /** The Changes feed's position now: taken before a baseline listing, so everything after it is replayed by `changes`. */
  async startPageToken(): Promise<string> {
    return (await this.g.get<{ startPageToken: string }>(`${DRIVE}/changes/startPageToken`, { supportsAllDrives: true })).startPageToken;
  }

  /** One page of Drive changes from a token (the user's corpus and the shared drives they can see). The last page carries `newStartPageToken`, the token for next time. */
  async changes(pageToken: string): Promise<{ changes: DriveChange[]; nextPageToken?: string; newStartPageToken?: string }> {
    const res = await this.g.get<{ changes?: DriveChange[]; nextPageToken?: string; newStartPageToken?: string }>(`${DRIVE}/changes`, {
      pageToken,
      pageSize: 100,
      includeRemoved: true,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${SYNC_FILE_FIELDS}))`,
    });
    return { changes: res.changes ?? [], ...(res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}), ...(res.newStartPageToken ? { newStartPageToken: res.newStartPageToken } : {}) };
  }

  async recentFiles(since: string, max = 50, pageToken?: string): Promise<DriveFile[] & { nextPageToken?: string }> {
    const page = await this.listFiles(`modifiedTime > '${new Date(since).toISOString()}' and trashed = false`, max, pageToken);
    return Object.assign([...page.files], page.nextPageToken ? { nextPageToken: page.nextPageToken } : {});
  }

  recentFilesPaged(since: string, max = 50, pageToken?: string) {
    return this.collectFiles(`modifiedTime > '${new Date(since).toISOString()}' and trashed = false`, max, pageToken);
  }

  /** Meet transcripts and Gemini notes modified since a time, fetched page by page so a meeting document behind a full page of unrelated Drive changes is still found; `truncated` only when the cap stopped it. */
  meetingDocuments(since: string, nameHints: string[], max = 50, pageToken?: string) {
    const names = nameHints.map((h) => `name contains '${escapeQ(h)}'`).join(" or ");
    return this.collectFiles(
      `modifiedTime > '${new Date(since).toISOString()}' and trashed = false and mimeType = 'application/vnd.google-apps.document' and (${names})`,
      max,
      pageToken,
    );
  }

  searchFiles(query: string | DriveSearch, max = 25, pageToken?: string) {
    return this.collectFiles(driveSearchQ(query), max, pageToken);
  }

  /** A Google Doc with all its tabs (the Drive text export returns only the first). suggestionsViewMode is Google's documents.get mode: SUGGESTIONS_INLINE keeps suggestions in the text and makes its indexes valid for a following suggestion write. */
  async readDoc(input: string, tabId?: string, maxChars = DOCS_REPLY_CHARS, paragraphCursor = 0, expectVersion?: string, suggestionsViewMode?: SuggestionsViewMode): Promise<{ id: string; title: string; revision_id?: string; tabs: { id: string; title: string; depth: number }[]; tab: { id: string; title: string; content: string; truncated: boolean; revision_id?: string; paragraphs: { index: number; text: string }[]; next_paragraph_cursor?: number } }> {
    const { id, tab: urlTab } = docIdFrom(input);
    let doc: { documentId: string; title: string; revisionId?: string; tabs?: DocsTab[] };
    try {
      doc = await this.g.get(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(id)}`, { includeTabsContent: true, ...(suggestionsViewMode ? { suggestionsViewMode } : {}) });
    } catch (err) {
      // Docs API not enabled in the Cloud project: fall back to Drive's text export (first tab only). It pages like any
      // other document: `paragraph_cursor` is then a character offset, continued by `next_paragraph_cursor` (no paragraphs to index).
      if (!/docs\.googleapis\.com|Docs API has not been used|SERVICE_DISABLED/.test(String(err))) throw err;
      const at = Math.max(0, paragraphCursor);
      // A continuation is bound to the export's revision: a document edited mid-read refuses the next page instead of
      // applying the old offset to new text (the caller then restarts from its first page).
      const { file, revision, text, truncated, next_offset } = await this.readFile(id, maxChars, at, expectVersion);
      const version = revision;
      return {
        id,
        title: file.name,
        ...(version !== undefined ? { revision_id: version } : {}),
        tabs: [{ id: "", title: "(tabs unavailable: enable the Google Docs API for full tab support)", depth: 0 }],
        tab: { id: "", title: "first tab (Drive export)", content: text, truncated, ...(version !== undefined ? { revision_id: version } : {}), paragraphs: [], ...(next_offset !== undefined ? { next_paragraph_cursor: next_offset } : {}) },
      };
    }
    const tabs = flattenTabs(doc.tabs);
    const wanted = tabId ?? urlTab;
    const chosen = (wanted && tabs.find((t) => t.id === wanted || t.title.toLowerCase() === wanted.toLowerCase())) || tabs[0];
    // The revision and the paragraphs belong to the read that shows the text: an insert_section's index is checked against them.
    const revision = doc.revisionId;
    // Mark suggestion runs whenever Google left them in the tab: an inline read asked for it, and Google's default for an
    // editor is inline too, so the ids in the response decide rather than the parameter alone. The offsets stay unmarked.
    const body = chosen?.tab.documentTab?.body?.content ?? [];
    const inline = suggestionsViewMode === "SUGGESTIONS_INLINE" || hasSuggestionsDeep(body);
    const blocks = chosen ? docBlocks(body, inline) : [];
    const tab = (content: string, truncated: boolean, paragraphs: { index: number; text: string }[], at: number) => ({
      id: doc.documentId,
      title: doc.title,
      ...(revision ? { revision_id: revision } : {}),
      tabs: tabs.map(({ id, title, depth }) => ({ id, title, depth })),
      tab: { id: chosen?.id ?? "", title: chosen?.title ?? "", content, truncated, ...(revision ? { revision_id: revision } : {}), paragraphs, ...(at < blocks.length ? { next_paragraph_cursor: at } : {}) },
    });
    // The reply is budgeted whole (text and offset list together, as main.ts sends it): a page the engine cut would hide offsets the cursor had passed.
    const size = (r: ReturnType<typeof tab>) => REPLY_ENVELOPE + JSON.stringify(r, null, 2).length;
    const markdown = (from: number, to: number) => docsMarkdown(blocks.slice(from, to).map((b) => b.markdown));
    const paragraphsOf = (from: number, to: number) => blocks.slice(from, to).flatMap((b) => b.paragraphs);
    let at = Math.min(Math.max(0, paragraphCursor), blocks.length);
    let end = at;
    while (end < blocks.length && size(tab(markdown(at, end + 1), true, paragraphsOf(at, end + 1), end + 1)) <= maxChars) end++;
    if (end > at) return tab(markdown(at, end), end < blocks.length, paragraphsOf(at, end), end);
    if (at >= blocks.length) return tab("", false, [], at);
    // One unit too big for the budget: its text is cut to fit, and the next page starts after it, so the reply never exceeds the budget and paging still moves on.
    const unit = blocks[at]!;
    const paras = unit.paragraphs.map((p) => ({ ...p, text: p.text.slice(0, PARAGRAPH_TEXT_CHARS) }));
    const content = cutText(unit.markdown, maxChars - size(tab("", true, paras, at + 1)));
    return tab(content, true, paras, at + 1);
  }

  /** A spreadsheet's tabs, or a tab-qualified A1 range's formatted values cut after `maxChars` of reply (whole rows), then `truncated` and `next_range`. */
  async readSheet(input: string, range?: string, maxChars = 8_000) {
    const id = sheetIdFrom(input);
    if (!range) {
      const s = await this.g.get<{ spreadsheetId: string; properties?: { title?: string }; sheets?: { properties: { sheetId: number; title: string; gridProperties?: { rowCount?: number; columnCount?: number } } }[] }>(`${SHEETS}/${encodeURIComponent(id)}`, { fields: "spreadsheetId,properties.title,sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))" });
      return { id: s.spreadsheetId, title: s.properties?.title ?? "", tabs: (s.sheets ?? []).map(({ properties: p }) => ({ title: p.title, sheet_id: p.sheetId, rows: p.gridProperties?.rowCount ?? 0, columns: p.gridProperties?.columnCount ?? 0 })) };
    }
    const r = await this.g.get<{ range: string; values?: string[][] }>(`${SHEETS}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`, { valueRenderOption: "FORMATTED_VALUE" });
    // The budget is the reply as main.ts sends it (pretty-printed JSON, envelope included); a cell is cut at CELL_CHARS with a marker.
    const reply = (values: string[][], more: boolean, rows: number) => ({ id, range: r.range, values, truncated: more, ...(more ? nextRange(range, rows) : {}) });
    const size = (values: string[][], more: boolean) => REPLY_ENVELOPE + JSON.stringify(reply(values, false, 0), null, 2).length + (more ? NEXT_RANGE_CHARS : 0);
    const values: string[][] = [];
    const rows = r.values ?? [];
    for (const [i, row] of rows.entries()) {
      const more = i < rows.length - 1;
      let cells = row.map((c) => cutCell(c, CELL_CHARS));
      if (!values.length) {
        // A row too wide for one reply goes out with its cells cut shorter (so the read moves on), or is refused when even that can't fit.
        for (let cap = CELL_CHARS; size([cells], more) > maxChars; cap = Math.floor(cap / 2)) {
          if (cap < 10) throw new Error(`row 1 of ${r.range} is too wide for one reply: ask for fewer columns`);
          cells = row.map((c) => cutCell(c, cap));
        }
      } else if (size([...values, cells], more) > maxChars) {
        return reply(values, true, values.length);
      }
      values.push(cells);
    }
    return reply(values, false, values.length);
  }

  async gmailSearch(query: string, max = 20): Promise<Record<string, unknown>[]> {
    const list = await this.g.get<{ messages?: { id: string; threadId: string }[] }>("https://gmail.googleapis.com/gmail/v1/users/me/messages", { q: query, maxResults: Math.min(50, max) });
    const out: Record<string, unknown>[] = [];
    for (const { id } of list.messages ?? []) {
      const full = await this.g.get<GmailMessage>(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}`, { format: "metadata" });
      out.push({
        id: full.id,
        thread_id: full.threadId,
        from: header(full, "From"),
        to: header(full, "To"),
        cc: header(full, "Cc"),
        subject: header(full, "Subject"),
        date: full.internalDate ? new Date(Number(full.internalDate)).toISOString() : header(full, "Date"),
        labels: full.labelIds ?? [],
        snippet: full.snippet,
      });
    }
    return out;
  }

  /**
   * Every message id a thread holds, the one set the read and both write guards use. `threads.get?format=minimal` is Gmail's
   * documented thread resource; the reported 16-message thread showed it can answer a subset, and a Trashed message it omits is
   * listed by `messages.list?q=thread:<id>` (Gmail answers that operator though its docs do not list it). The set is their
   * union, so it is complete when either source is, and search rows are kept only for this thread.
   */
  private async threadMessageIds(threadId: string): Promise<string[]> {
    const ids = new Set<string>();
    let pageToken: string | undefined;
    // A rejected search or one that will not finish cannot fill in a thread resource that may be partial: fail closed rather than let
    // a read and a guard agree on a subset and move unseen messages to Trash.
    for (let page = 0; page < 20; page++) {
      const listed = await this.g.get<{ messages?: { id: string; threadId?: string }[]; nextPageToken?: string }>(`${GMAIL}/messages`, { q: `thread:${threadId}`, includeSpamTrash: true, maxResults: 500, pageToken });
      for (const m of listed.messages ?? []) if (m.threadId === threadId) ids.add(m.id);
      pageToken = listed.nextPageToken;
      if (!pageToken) break;
    }
    if (pageToken) throw new Error(`thread ${threadId} has too many messages to list completely; try again later`);
    const { messages = [] } = await this.g.get<{ messages?: { id: string }[] }>(`${GMAIL}/threads/${encodeURIComponent(threadId)}`, { format: "minimal" });
    for (const m of messages) ids.add(m.id);
    // Sorted, so the fingerprint and the page cuts are the same for the same set however each source orders its rows.
    return [...ids].sort();
  }

  /**
   * A thread's messages, oldest first, one engine-sized page at a time. `cursor` is the previous page's `next_cursor`
   * (its first message id) and names the id set the page was cut from: a thread that gained or lost a message since
   * refuses the continuation instead of mixing two sets, so the caller re-reads from the start. A page's `message_ids` are
   * exactly the messages its bodies cover, so a caller that read only some pages cannot pass the guard's whole-thread check.
   */
  async gmailThread(id: string, maxCharsPerMessage = 6000, cursor?: string): Promise<Record<string, unknown>> {
    const [ids, profile] = await Promise.all([
      this.threadMessageIds(id),
      this.g.get<{ emailAddress: string }>("https://gmail.googleapis.com/gmail/v1/users/me/profile"),
    ]);
    // The cursor names the exact id set its page was cut from: a reply that arrived (or a message removed) since then changes
    // the fingerprint, and the continuation is refused rather than resumed onto a set the caller never saw.
    const fingerprint = createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 16);
    // Order the ids by each message's own date once per id set, from tiny metadata reads (never the whole thread): the search
    // answers newest first and the thread resource oldest, so both sources' orders are brought into one chronological run. In
    // bounded batches, so a long thread never bursts past Gmail's per-user concurrency limit. The order is kept under the set's
    // fingerprint, so a continuation page of the same set reuses it instead of re-reading every message's metadata.
    let ordered = this.threadOrders.get(`${id}:${fingerprint}`);
    if (!ordered) {
      const dated: (GmailMessage | undefined)[] = [];
      for (let i = 0; i < ids.length; i += THREAD_META_BATCH) dated.push(...(await Promise.all(ids.slice(i, i + THREAD_META_BATCH).map((messageId) => this.gmailMessage(messageId, "metadata")))));
      ordered = ids
        .map((messageId, i) => ({ id: messageId, date: Number(dated[i]?.internalDate ?? 0) }))
        .sort((a, b) => a.date - b.date)
        .map((x) => x.id);
      // Only a caller paging a thread needs an older set, so the newest few are enough; the fingerprint means a changed set never
      // reads a stale order.
      if (this.threadOrders.size >= THREAD_ORDER_CACHE) this.threadOrders.delete(this.threadOrders.keys().next().value!);
      this.threadOrders.set(`${id}:${fingerprint}`, ordered);
    }
    let start = 0;
    if (cursor !== undefined) {
      const [first, hash] = cursor.split(":", 2);
      const at = first ? ordered.indexOf(first) : -1;
      if (hash !== fingerprint || at < 0) throw new Error(`thread ${id} changed since that page: re-read it from the start`);
      start = at;
    }
    // Size a page as main.ts sends it: pretty-printed JSON plus the reply's envelope (the untrusted notice, the account). A compact
    // measurement undercounts and the engine then cuts ids the caller needs before its write. Only this page's bodies are fetched:
    // a row is ~2.6x its body's length when pretty-printed, so a body at the cap fits a page on its own and the estimate can cut
    // without over-downloading a long thread.
    const cursorAt = (i: number) => `${ordered[i]}:${fingerprint}`;
    const replyChars = (page: unknown[], shown: string[], next?: string) => REPLY_ENVELOPE + JSON.stringify({ thread_id: id, me: profile.emailAddress, message_ids: shown, messages: page, ...(next ? { next_cursor: next } : {}) }, null, 2).length;
    let end = start;
    let page: GmailMessage[] = [];
    while (end < ordered.length) {
      const m = await this.gmailMessage(ordered[end]!);
      end++;
      if (!m) continue;
      const rows = [...page, m].map((x) => threadRow(x, maxCharsPerMessage));
      const next = end < ordered.length ? cursorAt(end) : undefined;
      if (page.length && replyChars(rows, page.map((x) => x.id).concat(m.id), next) > THREAD_REPLY_CHARS) {
        end--;
        break;
      }
      // One row can still outgrow a page on its own (a body at the cap): return it whole with `truncated` naming the cut and let
      // the cursor continue at the next message, so a page always moves forward.
      page = [...page, m];
    }
    return {
      thread_id: id,
      me: profile.emailAddress,
      // The ids whose bodies this page returned, never the whole thread: the guard refuses a caller that read only some pages.
      message_ids: page.map((m) => m.id),
      messages: page.map((m) => threadRow(m, maxCharsPerMessage)),
      ...(end < ordered.length ? { next_cursor: cursorAt(end) } : {}),
    };
  }

  docsWrite(op: DocsOp) {
    return docsWrite(this.g, op);
  }

  driveCreateFile(op: DriveCreateOp) {
    return driveCreateFile(this.g, op);
  }

  sheetsWrite(op: SheetsOp) {
    return sheetsWrite(this.g, op);
  }

  shareFile(op: ShareOp) {
    return shareFile(this.g, op);
  }

  slidesWrite(op: SlidesOp) {
    return slidesWrite(this.g, op);
  }


  /** `links` renders markdown links the way a mail client shows them (a send, never a draft: a draft keeps the agent's own text). */
  private async outgoing(m: MailInput, token?: string, links = false): Promise<{ raw: string; threadId?: string }> {
    let reply: { inReplyTo?: string; references?: string; subject?: string } = {};
    if (m.thread_id) {
      const t = await this.g.get<{ messages?: GmailMessage[] }>(`${GMAIL}/threads/${encodeURIComponent(m.thread_id)}`, { format: "metadata" });
      // A draft is text nobody received: a reply anchors on the last message that actually went out.
      const sent = (t.messages ?? []).filter((x) => !(x.labelIds ?? []).includes("DRAFT"));
      const last = sent.at(-1);
      if (!last) throw new Error(`thread ${m.thread_id} has no message anyone received, so a reply can't be kept in it: send a new message instead`);
      const id = header(last, "Message-ID");
      reply = { inReplyTo: id, references: [header(last, "References"), id].filter(Boolean).join(" ") || undefined, subject: header(last, "Subject") };
    }
    // Gmail keeps a reply in its thread only when the subject matches, so a reply always takes the thread's own.
    if (m.thread_id && m.subject !== undefined) throw new Error("a reply keeps the thread's subject: leave subject out (or start a new message without thread_id)");
    // A thread whose last message has no subject has nothing to match: refused rather than sent outside the thread.
    if (m.thread_id && !reply.subject) throw new Error(`thread ${m.thread_id}'s last message has no subject, so a reply can't be kept in it: send a new message instead`);
    const subject = m.thread_id ? (/^re:/i.test(reply.subject!) ? reply.subject! : `Re: ${reply.subject}`) : m.subject;
    if (subject === undefined) throw new Error("a new message needs a subject");
    return { raw: mimeMessage({ to: m.to, cc: m.cc, bcc: m.bcc, subject, body: links ? mailText(m.body) : m.body, inReplyTo: reply.inReplyTo, references: reply.references, ...(token ? { token } : {}) }), ...(m.thread_id ? { threadId: m.thread_id } : {}) };
  }

  async gmailDraft(m: MailInput): Promise<{ draft_id: string; message_id: string; thread_id: string }> {
    if (m.draft_id !== undefined) throw new Error("draft_id is a gmail_send argument: leave it out of gmail_draft");
    const d = await this.g.request<{ id: string; message: { id: string; threadId: string } }>("POST", `${GMAIL}/drafts`, {}, { message: await this.outgoing(m) });
    return { draft_id: d.id, message_id: d.message.id, thread_id: d.message.threadId };
  }

  /** Deletes exactly one draft (Gmail's drafts.delete): its message and thread are untouched. Answers the id it asked Gmail to delete. */
  async gmailDraftDelete(draftId: string): Promise<{ draft_id: string; deleted: true }> {
    await this.g.request("DELETE", `${GMAIL}/drafts/${encodeURIComponent(draftId)}`, {});
    return { draft_id: draftId, deleted: true };
  }

  /** `token` stamps the message with SEND_HEADER, the durable provenance of an agent's send (reach.ts SendLedger). `draft_id` sends the
   *  approved text through Gmail's drafts/send, which consumes the draft as it sends, so the source draft is not left to be sent twice. */
  async gmailSend(m: MailInput, token?: string): Promise<{ message_id: string; thread_id: string }> {
    if (m.draft_id !== undefined) {
      // The draft's own stored thread and subject keep the sent message in its conversation, whether the draft was a reply or a new
      // message. The approved (signed) text replaces the draft's body as drafts/send sends it; Gmail deletes the draft as it sends.
      const d = await this.g.get<{ message?: { threadId?: string; payload?: { headers?: { name: string; value: string }[] } } }>(`${GMAIL}/drafts/${encodeURIComponent(m.draft_id)}`, { format: "metadata" });
      const held = d.message;
      if (!held) throw new Error(`draft ${m.draft_id} has no message: nothing was sent`);
      if (m.thread_id !== undefined && m.thread_id !== held.threadId) throw new Error(`draft ${m.draft_id} is in thread ${held.threadId ?? "(none)"}, not ${m.thread_id}: nothing was sent`);
      if (m.subject !== undefined) throw new Error("a send through draft_id keeps the draft's own subject: leave subject out");
      const heldHeader = (name: string) => held.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value;
      const subject = heldHeader("subject");
      if (!subject) throw new Error(`draft ${m.draft_id} has no subject: nothing was sent`);
      // The draft's own reply headers are kept, so a draft written as a reply still quotes the message it answers.
      const inReplyTo = heldHeader("in-reply-to"), references = heldHeader("references");
      const raw = mimeMessage({ to: m.to, cc: m.cc, bcc: m.bcc, subject, body: mailText(m.body), ...(inReplyTo ? { inReplyTo } : {}), ...(references ? { references } : {}), ...(token ? { token } : {}) });
      const sent = await this.g.request<{ id: string; threadId: string }>("POST", `${GMAIL}/drafts/send`, {}, { id: m.draft_id, message: { raw, ...(held.threadId ? { threadId: held.threadId } : {}) } });
      return { message_id: sent.id, thread_id: sent.threadId };
    }
    const sent = await this.g.request<{ id: string; threadId: string }>("POST", `${GMAIL}/messages/send`, {}, await this.outgoing(m, token, true));
    return { message_id: sent.id, thread_id: sent.threadId };
  }


  gmailProfile(): Promise<{ emailAddress: string; historyId: string }> {
    return this.g.get(`${GMAIL}/profile`);
  }

  /** One page of Gmail History after `startHistoryId`; "expired" when Gmail no longer holds it (404). */
  async gmailHistory(startHistoryId: string, pageToken?: string): Promise<GmailHistoryPage | "expired"> {
    return this.g.get<GmailHistoryPage>(`${GMAIL}/history`, { startHistoryId, maxResults: 500, pageToken }).catch((err) => (err instanceof GoogleApiError && err.status === 404 ? "expired" : Promise.reject(err)));
  }

  async gmailLabels(): Promise<{ id: string; name: string; type?: string }[]> {
    return (await this.g.get<{ labels?: { id: string; name: string; type?: string }[] }>(`${GMAIL}/labels`)).labels ?? [];
  }

  async gmailLabelledThreads(labelId: string): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.g.get<{ threads?: { id: string }[]; nextPageToken?: string }>(`${GMAIL}/threads`, { labelIds: labelId, maxResults: 500, pageToken });
      ids.push(...(page.threads ?? []).map((t) => t.id));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return ids;
  }

  async gmailAttachment(messageId: string, attachmentId: string): Promise<string> {
    const a = await this.g.get<{ data?: string }>(`${GMAIL}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);
    return b64url(a.data ?? "");
  }

  /** Message ids matching a Gmail query, newest first, at most `max` over up to `pages` pages; `complete` only when Gmail said there was no more. */
  async gmailIds(q: string, max = 500, pages = 5, pageSize = 100): Promise<{ ids: string[]; complete: boolean }> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < pages && ids.length < max; i++) {
      const page = await this.g.get<{ messages?: { id: string }[]; nextPageToken?: string }>(`${GMAIL}/messages`, { q, maxResults: Math.min(pageSize, max - ids.length), pageToken });
      ids.push(...(page.messages ?? []).map((m) => m.id));
      pageToken = page.nextPageToken;
      if (!pageToken) return { ids, complete: true };
    }
    return { ids, complete: false };
  }

  async gmailMessage(id: string, format: "full" | "metadata" = "full"): Promise<GmailMessage | undefined> {
    return this.g.get<GmailMessage>(`${GMAIL}/messages/${encodeURIComponent(id)}`, { format }).catch((err) => (err instanceof GoogleApiError && err.status === 404 ? undefined : Promise.reject(err)));
  }

  async gmailThreadRaw(id: string): Promise<GmailMessage[]> {
    return (await this.g.get<{ messages?: GmailMessage[] }>(`${GMAIL}/threads/${encodeURIComponent(id)}`, { format: "full" })).messages ?? [];
  }

  async sendAs(): Promise<{ email: string; name?: string; primary: boolean; verified: boolean }[]> {
    const r = await this.g.get<{ sendAs?: { sendAsEmail: string; displayName?: string; isPrimary?: boolean; verificationStatus?: string }[] }>(`${GMAIL}/settings/sendAs`);
    return (r.sendAs ?? []).map((a) => ({ email: a.sendAsEmail.toLowerCase(), ...(a.displayName ? { name: a.displayName } : {}), primary: a.isPrimary === true, verified: a.isPrimary === true || a.verificationStatus === undefined || a.verificationStatus === "accepted" }));
  }

  /** Sends the frozen reply (reach.ts prepare): exactly these headers and body, `From:` the verified address, in `thread_id`. */
  async sendFrozen(f: FrozenMail, token: string): Promise<{ message_id: string; thread_id: string }> {
    const raw = mimeMessage({ from: f.from, to: f.to, cc: f.cc, subject: f.subject, body: mailText(f.body), inReplyTo: f.in_reply_to, references: f.references, token });
    const sent = await this.g.request<{ id: string; threadId: string }>("POST", `${GMAIL}/messages/send`, {}, { raw, threadId: f.thread_id });
    return { message_id: sent.id, thread_id: sent.threadId };
  }

  /** The agent sends of this mailbox since `sinceMs` carrying `token` (an ambiguous send is reconciled against this before a retry). */
  async findSent(token: string, sinceMs: number): Promise<{ message_id: string; thread_id: string } | undefined> {
    const { ids, complete } = await this.gmailIds(`in:sent after:${Math.max(0, Math.floor(sinceMs / 1000) - 5)}`, FIND_MAX, FIND_MAX / 100);
    for (const id of ids) {
      const m = await this.gmailMessage(id, "metadata");
      if (m && header(m, SEND_HEADER) === token) return { message_id: m.id, thread_id: m.threadId };
    }
    // A window too full to read whole proves nothing: the send stays pending and this fails, rather than sending twice.
    if (!complete) throw new Error("too much sent mail since the unsure send to check it; look in Sent and retry");
    return undefined;
  }

  /** Adds and removes the mailbox's own existing user labels by name. System labels (INBOX, TRASH, SPAM, ...) never match and none is created, so this can't archive, trash or hide mail. */
  async gmailLabel(threadId: string, add: string[], remove: string[]): Promise<{ thread_id: string; added: string[]; removed: string[] }> {
    const { labels = [] } = await this.g.get<{ labels?: { id: string; name: string; type?: string }[] }>(`${GMAIL}/labels`);
    const own = new Map(labels.filter((l) => l.type === "user").map((l) => [l.name.toLowerCase(), l.id]));
    const ids = (names: string[]) =>
      names.map((n) => own.get(n.toLowerCase()) ?? (() => { throw new Error(`no label of yours is named "${n}": only your own existing labels can be changed, never system ones (Inbox, Unread, Trash, Spam)`); })());
    if (!add.length && !remove.length) throw new Error("nothing to change: name a label to add or remove");
    await this.g.request("POST", `${GMAIL}/threads/${encodeURIComponent(threadId)}/modify`, {}, { addLabelIds: ids(add), removeLabelIds: ids(remove) });
    return { thread_id: threadId, added: add, removed: remove };
  }

  /**
   * Refuses when the thread no longer holds exactly `messageIds`, the ids the caller read: a message gained while the
   * write waited for review would otherwise be archived or trashed unseen. `threadMessageIds` is the same list the read
   * used, so an unchanged thread compares equal.
   */
  private async assertSameMessages(threadId: string, messageIds: string[]): Promise<void> {
    const now = new Set(await this.threadMessageIds(threadId));
    if (now.size !== new Set(messageIds).size || messageIds.some((id) => !now.has(id))) {
      throw new Error("the thread changed since you read it: re-read it and ask the owner again");
    }
  }

  /**
   * Refuses only when an id the caller read is gone from the thread now. A message that arrived meanwhile cannot be reached
   * by a restore (it cannot lose content), so restore paths are guarded on the direction they protect rather than the exact set.
   * Answers the thread's live ids, the set a restore that writes the whole thread must judge.
   */
  private async assertNoneMissing(threadId: string, messageIds: string[]): Promise<string[]> {
    const now = await this.threadMessageIds(threadId);
    const live = new Set(now);
    if (messageIds.some((id) => !live.has(id))) {
      throw new Error("the thread changed since you read it: re-read it and ask the owner again");
    }
    return now;
  }

  /**
   * Marks the thread read or unread (removes or adds UNREAD on each message it holds), leaving every other label as it is.
   * The change goes to the messages the caller read, never a `threads.modify` that would also catch a reply arriving after the
   * check. `messageIds` binds the action as gmailArchive's does; a message already gone (404) is skipped.
   */
  async gmailMarkRead(threadId: string, messageIds: string[], read: boolean): Promise<{ thread_id: string; read: boolean }> {
    await this.assertSameMessages(threadId, messageIds);
    const change = read ? { removeLabelIds: ["UNREAD"] } : { addLabelIds: ["UNREAD"] };
    for (const id of messageIds) {
      try {
        await this.g.request("POST", `${GMAIL}/messages/${encodeURIComponent(id)}/modify`, {}, change);
      } catch (err) {
        if (!(err instanceof GoogleApiError && err.status === 404)) throw err;
      }
    }
    return { thread_id: threadId, read };
  }

  /** Takes the whole thread out of the inbox (Gmail's archive): removes INBOX only, leaving unread state and every other label as they are. `messageIds` binds the action to the messages the caller read; a thread that gained or lost one is refused. */
  async gmailArchive(threadId: string, messageIds: string[]): Promise<{ thread_id: string; archived: true }> {
    await this.assertSameMessages(threadId, messageIds);
    await this.g.request("POST", `${GMAIL}/threads/${encodeURIComponent(threadId)}/modify`, {}, { removeLabelIds: ["INBOX"] });
    return { thread_id: threadId, archived: true };
  }

  /**
   * Restores a trashed thread to the Inbox exactly like un-trashing in Gmail: removes TRASH and adds INBOX, leaving every other label
   * as it is. `messageIds` binds the action to the messages the caller read; only a message of theirs that is gone is refused, since a
   * trashed thread cannot gain content a restore could lose. A thread already back in the Inbox is success.
   */
  async gmailUntrash(threadId: string, messageIds: string[]): Promise<{ thread_id: string; untrashed: true }> {
    // The write reaches the whole thread, so the labels are judged over the whole live thread too: a page of it that reads INBOX
    // does not prove the thread restored when another message is still in Trash. Every batch is read; an unreadable label keeps
    // the write. Out of Trash alone is not enough either, since an archived thread has neither label and still needs INBOX.
    const live = await this.assertNoneMissing(threadId, messageIds);
    let inTrash = false;
    let inInbox = false;
    for (let i = 0; i < live.length && !inTrash; i += THREAD_META_BATCH) {
      const labels = await Promise.all(live.slice(i, i + THREAD_META_BATCH).map((id) => this.gmailMessage(id, "metadata")));
      inTrash = labels.some((m) => m?.labelIds === undefined || m.labelIds.includes("TRASH"));
      inInbox ||= labels.some((m) => (m?.labelIds ?? []).includes("INBOX"));
    }
    if (!inTrash && inInbox) return { thread_id: threadId, untrashed: true };
    await this.g.request("POST", `${GMAIL}/threads/${encodeURIComponent(threadId)}/modify`, {}, { removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
    return { thread_id: threadId, untrashed: true };
  }

  /**
   * Restores many threads in one call, answering one result: every thread it restored, and every thread it could not with
   * why. One thread that lost a message the caller read is reported there, never as a refusal of the whole batch, so a bulk
   * restore neither stops the others nor asks the owner again per thread. A thread already back in the Inbox counts as done.
   */
  async gmailUntrashBatch(threads: { thread_id: string; message_ids: string[] }[]): Promise<{ untrashed: string[]; failed: { thread_id: string; reason: string }[] }> {
    const { done, failed } = await this.restoreBatch(threads, { removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
    return { untrashed: done, failed };
  }

  /**
   * Puts an archived thread back in the Inbox (the inverse of gmailArchive): adds INBOX only, leaving TRASH, its unread state and
   * every other label as they are. It changes exactly the messages the caller read, never a `threads.modify`: Gmail answers an
   * add-INBOX `threads.modify` on an archived thread with 200 while leaving it archived, so a per-message write is the one the
   * caller's reviewed ids bind. `messageIds` is guarded on a message of them that is gone; one that arrived meanwhile cannot lose
   * content to a restore. A message already gone (404) is skipped. The labels are then read back from each message, and INBOX
   * absent from all of them throws rather than report a restore that never happened.
   */
  async gmailRestoreToInbox(threadId: string, messageIds: string[]): Promise<{ thread_id: string; restored: true }> {
    await this.assertNoneMissing(threadId, messageIds);
    for (const id of messageIds) {
      try {
        await this.g.request("POST", `${GMAIL}/messages/${encodeURIComponent(id)}/modify`, {}, { addLabelIds: ["INBOX"] });
      } catch (err) {
        if (!(err instanceof GoogleApiError && err.status === 404)) throw err;
      }
    }
    // Each message's own labels are read directly: search can lag behind a just-applied label, and `threads.get` can answer a subset.
    // Any message of the thread now in INBOX is the thread back in it.
    for (let i = 0; i < messageIds.length; i += THREAD_META_BATCH) {
      const labels = await Promise.all(messageIds.slice(i, i + THREAD_META_BATCH).map((id) => this.gmailMessage(id, "metadata")));
      if (labels.some((m) => (m?.labelIds ?? []).includes("INBOX"))) return { thread_id: threadId, restored: true };
    }
    throw new Error("Gmail did not put the thread back in the Inbox");
  }

  /**
   * Restores many archived threads in one call, answering one result: every thread it put back in the Inbox, and every
   * thread it could not with why. One thread that lost a message the caller read, or that Gmail left archived, is reported
   * there, never as a refusal of the whole batch, so a bulk restore neither stops the others nor asks the owner again.
   * A thread already back in the Inbox counts as done.
   */
  async gmailRestoreToInboxBatch(threads: { thread_id: string; message_ids: string[] }[]): Promise<{ restored: string[]; failed: { thread_id: string; reason: string }[] }> {
    const { done, failed } = await this.restoreBatch(threads, { addLabelIds: ["INBOX"] });
    return { restored: done, failed };
  }

  /**
   * Restores a batch with Gmail's `messages.batchModify`, one request per chunk of whole threads rather than one
   * `messages.modify` per message, so a permitted batch (50 threads, 1,000 ids) stays well inside the connection's timeout.
   * Every entry is guarded before the first write, as the core does: a thread that lost a message the caller read refuses the
   * whole batch, with nothing written, so a stale read never half-applies. After the write one message of each thread is read
   * back; a thread whose message is not in the Inbox goes in `failed` with why, never a throw, and the rest keep their result.
   */
  private async restoreBatch(
    threads: { thread_id: string; message_ids: string[] }[],
    change: { addLabelIds?: string[]; removeLabelIds?: string[] },
  ): Promise<{ done: string[]; failed: { thread_id: string; reason: string }[] }> {
    // The guard runs over every entry first: if any thread lost a message the caller read, nothing is written.
    const lost: { thread_id: string; reason: string }[] = [];
    for (const t of threads) {
      try {
        await this.assertNoneMissing(t.thread_id, t.message_ids);
      } catch (err) {
        lost.push({ thread_id: t.thread_id, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    if (lost.length) {
      const why = lost.map((l) => `${l.thread_id}: ${l.reason}`).join("; ");
      return {
        done: [],
        failed: threads.map((t) => lost.find((l) => l.thread_id === t.thread_id) ?? { thread_id: t.thread_id, reason: `nothing was restored: ${why}` }),
      };
    }
    const done: string[] = [];
    const failed: { thread_id: string; reason: string }[] = [];
    // One `batchModify` per chunk of whole threads (Gmail takes at most 1,000 ids in a call, so chunks stay under 500).
    const written = new Set<string>();
    for (const chunk of batchChunks(threads, BATCH_MODIFY_IDS)) {
      try {
        await this.g.request("POST", `${GMAIL}/messages/batchModify`, {}, { ids: chunk.flatMap((t) => t.message_ids), ...change });
        for (const t of chunk) written.add(t.thread_id);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        for (const t of chunk) failed.push({ thread_id: t.thread_id, reason });
      }
    }
    for (const t of threads) {
      if (!written.has(t.thread_id)) continue;
      const inInbox = await this.readBackInInbox(t.message_ids);
      if (inInbox === true) done.push(t.thread_id);
      else failed.push({ thread_id: t.thread_id, reason: inInbox === false ? "Gmail did not put the thread back in the Inbox" : "the thread's messages are gone" });
    }
    return { done, failed };
  }

  /** One message of a restored thread read back: in the Inbox is the thread back in it. A message gone since (404) is skipped for the next, a few at most. */
  private async readBackInInbox(ids: string[]): Promise<boolean | undefined> {
    for (const id of ids.slice(0, 3)) {
      const m = await this.gmailMessage(id, "metadata");
      if (!m) continue;
      return (m.labelIds ?? []).includes("INBOX");
    }
    return undefined;
  }

  /**
   * Before a permanent delete: every message the thread holds now must be one the caller read, and every id the caller names
   * must be this thread's (or already deleted, which is how a retry after a partial failure sees its own work). Nothing outside
   * the reviewed thread and ids can be reached, even by a mistyped `messageIds`.
   */
  private async assertDeletableMessages(threadId: string, messageIds: string[]): Promise<void> {
    const messages = await this.threadMessageIds(threadId).catch((err) => {
      // Every message the caller read already deleted leaves no thread to read; that is the peaceful end of a permanent delete.
      if (err instanceof GoogleApiError && err.status === 404) return [];
      return Promise.reject(err);
    });
    const read = new Set(messageIds);
    const added = messages.filter((id) => !read.has(id));
    if (added.length) throw new Error("the thread gained a message since you read it: re-read it and ask the owner again");
    const current = new Set(messages);
    for (const id of messageIds) {
      if (current.has(id)) continue;
      const held = await this.g
        .get<{ id?: string; threadId?: string }>(`${GMAIL}/messages/${encodeURIComponent(id)}`, { format: "minimal" })
        .catch((err) => {
          if (err instanceof GoogleApiError && err.status === 404) return undefined;
          return Promise.reject(err);
        });
      if (held && held.threadId !== threadId) throw new Error(`message ${id} is not in thread ${threadId}: nothing was deleted`);
    }
  }

  /**
   * `mode: "trash"` moves the whole thread to Gmail's Trash (recoverable for 30 days). `mode: "permanent"` deletes each message
   * the caller read, for good (messages.delete, irreversible): never the thread, so a message that arrives after the check stays in
   * the thread and is never deleted unseen. `messageIds` binds both modes; permanent tolerates ids it already removed, so a retry
   * after a partial failure finishes the job.
   */
  async gmailTrash(threadId: string, messageIds: string[], mode: "trash" | "permanent" = "trash"): Promise<{ thread_id: string; trashed: true; mode: "trash" | "permanent"; deleted?: string[] }> {
    if (mode === "trash") await this.assertSameMessages(threadId, messageIds);
    else await this.assertDeletableMessages(threadId, messageIds);
    if (mode === "trash") {
      // Gmail's trash takes no body: any JSON body is refused.
      await this.g.request("POST", `${GMAIL}/threads/${encodeURIComponent(threadId)}/trash`, {});
      return { thread_id: threadId, trashed: true, mode };
    }
    const deleted: string[] = [];
    for (const id of messageIds) {
      try {
        await this.g.request("DELETE", `${GMAIL}/messages/${encodeURIComponent(id)}`, {});
      } catch (err) {
        // A message already gone (the owner deleted it, or an earlier attempt did) counts as deleted: the intent is met.
        if (err instanceof GoogleApiError && err.status === 404) {
          deleted.push(id);
          continue;
        }
        const reason = `permanent delete stopped after deleting ${deleted.join(", ") || "none"}: ${(err as Error).message}; the rest of the thread is unchanged`;
        // A dead sign-in keeps its own class, so the kernel still answers "reconnect".
        if (err instanceof GoogleAuthError) err.message = reason;
        throw err instanceof GoogleAuthError ? err : new Error(reason, { cause: err });
      }
      deleted.push(id);
    }
    return { thread_id: threadId, trashed: true, mode, deleted };
  }

  /**
   * A file's text from `offset` (character offset, 0 for the start): at most `maxChars` characters, `truncated` and
   * `next_offset` while characters remain, so a caller's reply can page a large file without losing its middle.
   * `expectVersion` binds a continuation to the file revision `offset` was counted in: a file edited since then
   * refuses the page rather than apply an old offset to new text.
   */
  async readFile(id: string, maxChars = 400_000, offset = 0, expectVersion?: string): Promise<{ file: DriveFile; revision: string; text: string; truncated: boolean; next_offset?: number }> {
    const meta = () =>
      this.g.get<DriveFile>(`${DRIVE}/files/${encodeURIComponent(id)}`, {
        fields: "id,name,mimeType,modifiedTime,createdTime,version,webViewLink,size",
        supportsAllDrives: true,
      });
    let file = await meta();
    // What a continuation is bound to: the file's version, or its mtime where Drive gives none.
    const versionOf = (f: DriveFile) => String(f.version ?? f.modifiedTime ?? "");
    let revision = versionOf(file);
    const changed = (seen: string) => new Error(`The document changed while it was being read (now version ${seen}; the page was counted in version ${revision}): call drive_read_file again with offset 0 to read it whole`);
    if (expectVersion !== undefined && revision !== expectVersion) throw changed(revision);
    const start = Math.max(0, Math.floor(offset));
    const cap = Math.max(1, Math.floor(maxChars));
    // Fetch at least this page (getText's own cap would otherwise stop a later page short): at most 4 bytes a character.
    const maxBytes = Math.max(2_000_000, start * 4 + cap * 4 + 8);
    // Consecutive pages of one revision reuse the download: a page's offset can only be applied to the text it was counted
    // in. A download that itself was cut short is not reused: the next page asks for more bytes.
    const cached = this.exportCache?.id === id && this.exportCache.revision === revision && !this.exportCache.truncated ? this.exportCache : undefined;
    let result: { text: string; truncated: boolean };
    if (file.mimeType === "application/vnd.google-apps.document" || file.mimeType === "application/vnd.google-apps.presentation") {
      result = cached ?? (await this.g.getText(`${DRIVE}/files/${encodeURIComponent(id)}/export`, { mimeType: "text/plain" }, maxBytes));
    } else if (file.mimeType?.startsWith("text/") || file.mimeType === "application/json") {
      result = cached ?? (await this.g.getText(`${DRIVE}/files/${encodeURIComponent(id)}`, { alt: "media", supportsAllDrives: "true" }, maxBytes));
    } else {
      throw new Error(file.mimeType === "application/vnd.google-apps.spreadsheet" ? "A Google Sheet can't be read as a file: use sheets_read (tabs, then a tab-qualified range)" : `Unsupported file type ${file.mimeType}; only Google Docs, Slides and text files can be read`);
    }
    // The export is a separate request from the metadata above: a document edited in between would hand back new text
    // labelled with the old revision, so the revision is read again after the text and a moved one is refused.
    if (!cached) {
      file = await meta();
      const after = versionOf(file);
      if (after !== revision) {
        revision = after;
        throw changed(revision);
      }
      if (!result.truncated) this.exportCache = { id, revision, text: result.text, truncated: result.truncated };
    }
    // A page for a tool reply (metadata, notice, the serving account) stays under the engine's cut: it shrinks until it
    // fits. A larger read (the summaries pass) is not a reply and keeps its own cap.
    const size = (p: ReturnType<typeof pageText>) => DRIVE_REPLY_ENVELOPE + JSON.stringify({ file, revision, ...p }, null, 2).length;
    let page = pageText(result.text, start, cap);
    if (cap <= PAGE_CEILING && size(page) > DRIVE_REPLY_BUDGET) {
      page = pageText(result.text, start, 1);
      for (let lo = 1, hi = cap; lo <= hi; ) {
        const mid = (lo + hi) >> 1;
        const p = pageText(result.text, start, mid);
        if (size(p) <= DRIVE_REPLY_BUDGET) (page = p), (lo = mid + 1);
        else hi = mid - 1;
      }
    }
    // The download may itself have been cut (a file larger than this read's byte cap): the page is not the text's end,
    // and the next page continues past it with a bigger cap.
    if (result.truncated && !page.truncated) page = { text: page.text, truncated: true, next_offset: start + page.text.length };
    return { file, revision, ...page };
  }
}


const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
/** gmail_read_thread's whole reply (id list, message rows, cursor) stays under the engine's cut, so no id is lost before a cursor can continue it. */
const THREAD_REPLY_CHARS = 7_000;
/** Metadata reads per request batch: enough to be quick, under Gmail's per-user concurrency limit on a long thread. */
const THREAD_META_BATCH = 10;
/** Gmail takes at most 1,000 ids in one `messages.batchModify`; each chunk of whole threads stays well under that. */
const BATCH_MODIFY_IDS = 500;
/** Whole threads per `messages.batchModify`: no thread is split across two requests, so a chunk either lands or is reported whole. */
function batchChunks<T extends { message_ids: string[] }>(threads: T[], max: number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let ids = 0;
  for (const t of threads) {
    if (cur.length && ids + t.message_ids.length > max) {
      out.push(cur);
      cur = [];
      ids = 0;
    }
    cur.push(t);
    ids += t.message_ids.length;
  }
  if (cur.length) out.push(cur);
  return out;
}
/** Thread id orders kept for the pages of a long read; a caller pages one thread at a time, so a few are plenty. */
const THREAD_ORDER_CACHE = 8;
/** A thread row's own header fields are bounded, so one row always fits a page beside the reply envelope and its cursor. */
const THREAD_HEADER_CHARS = 500;
const THREAD_ATTACHMENTS = 20;
const FIND_MAX = 200;

export interface FrozenMail { from: string; to: string[]; cc: string[]; subject: string; body: string; thread_id: string; in_reply_to: string; references: string }
export function fromHeader(name: string | undefined, address: string): string {
  const n = (name ?? "").replace(/[\r\n"\\<>]/g, " ").replace(/\s+/g, " ").trim();
  if (!n) return address;
  return /^[\x20-\x7e]*$/.test(n) ? `"${n}" <${address}>` : `${encoded(n)} <${address}>`;
}
export interface MailInput { to: string[]; cc?: string[]; bcc?: string[]; subject?: string; body: string; thread_id?: string; draft_id?: string }

const FOLD = "\r\n ";
/** Refused if it could end the header (CR or LF). */
function oneLine(name: string, v: string): string {
  if (/[\r\n]/.test(v)) throw new Error(`${name} can't contain a line break`);
  return v;
}
/** Text as RFC 2047 encoded words when not ASCII: whole characters, at most 45 bytes each (under the 75-character word limit), folded. */
function encoded(v: string): string {
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const words: string[] = [];
  let cur = "";
  for (const ch of v) {
    if (Buffer.byteLength(cur + ch) > 45) (words.push(cur), (cur = ""));
    cur += ch;
  }
  words.push(cur);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join(FOLD);
}

/** A mail body as a person reads it: `[label](url)` becomes `label (url)`, so a signature link arrives as words plus its address. Code spans and fenced blocks are left as written. */
export const mailText = (body: string): string =>
  // The capture group makes split keep fenced blocks and inline code spans (odd entries): they are sent as written.
  // A fence closes only on its own character's run: tildes followed by backticks are not a closing fence.
  body.split(/(```[\s\S]*?```(?!~)|~~~[\s\S]*?~~~(?!`)|`[^`\n]+`)/).map((part, i) => (i % 2 ? part : part.replace(/\[([^\]\n]*)\]\(([^)\s]+)\)/g, "$1 ($2)"))).join("");

function mimeMessage(m: { from?: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; body: string; inReplyTo?: string; references?: string; token?: string }): string {
  // Long headers are folded (a line break then a space) so no line passes the 998-character limit.
  const list = (name: string, xs: string[]) => xs.map((x) => oneLine(name, x)).join(`,${FOLD}`);
  const lines = [
    // fromHeader's own folding (CRLF and a space between encoded words) is the one line break allowed; anything else is refused.
    ...(m.from ? [`From: ${/\r\n(?! )|(?<!\r)\n|\r(?!\n)/.test(m.from) ? oneLine("From", m.from + "\n") : m.from}`] : []),
    ...(m.token ? [`${SEND_HEADER}: ${oneLine(SEND_HEADER, m.token)}`] : []),
    `To: ${list("To", m.to)}`,
    ...(m.cc?.length ? [`Cc: ${list("Cc", m.cc)}`] : []),
    ...(m.bcc?.length ? [`Bcc: ${list("Bcc", m.bcc)}`] : []),
    `Subject: ${encoded(oneLine("Subject", m.subject))}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${oneLine("In-Reply-To", m.inReplyTo)}`] : []),
    ...(m.references ? [`References: ${oneLine("References", m.references).split(/(?<=>)\s+(?=<)/).join(FOLD)}`] : []),
  ];
  const body = Buffer.from(m.body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const text = [...lines, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", body].join("\r\n");
  return Buffer.from(text, "utf8").toString("base64url");
}

export interface GmailPart { mimeType?: string; filename?: string; body?: { data?: string; size?: number; attachmentId?: string }; parts?: GmailPart[]; headers?: { name: string; value: string }[] }
export interface GmailMessage { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: GmailPart }

interface GmailHistoryPage {
  history?: { id: string; messagesAdded?: { message: GmailRef }[]; labelsAdded?: { message: GmailRef; labelIds?: string[] }[]; labelsRemoved?: { message: GmailRef; labelIds?: string[] }[] }[];
  nextPageToken?: string;
  historyId?: string;
}
export type GmailRef = { id: string; threadId: string; labelIds?: string[] };

export const header = (m: GmailMessage, name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

export const b64url = (data: string) => Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

/** The class or id a mail client marks its quoted history with (Gmail, Yahoo, Thunderbird, Apple Mail, Outlook, Proton). */
const QUOTE_MARK = /\b(?:gmail_quote|yahoo_quoted|moz-cite-prefix|protonmail_quote|OutlookMessageHeader)\b/i;
const QUOTE_ID = /\b(?:appendonsend|divRplyFwdMsg)\b/i;
/** Where a message's HTML starts its quoted history: a `<blockquote>`, or the `<div>` a mail client marks its quote with, however its attribute is quoted. */
const htmlQuote = new RegExp(`<blockquote\\b|<div\\b[^>]*\\b(?:class|id)\\s*=\\s*(?:"[^"]*(?:${QUOTE_MARK.source}|${QUOTE_ID.source})[^"]*"|'[^']*(?:${QUOTE_MARK.source}|${QUOTE_ID.source})[^']*'|[^\\s"'>]*(?:${QUOTE_MARK.source}|${QUOTE_ID.source}))`, "i");

/** Whether a part is a file, not the message's own body: a text/plain attachment's words are never the sender's message. */
const attached = (p: GmailPart) => Boolean(p.filename) || (p.headers ?? []).some((h) => h.name.toLowerCase() === "content-disposition" && /^\s*attachment\b/i.test(h.value));

/**
 * A gmail_read_thread row: the fields the reply keeps, its body cut to `maxChars` and `truncated` naming the cut. Headers and
 * attachments are cut too (a Cc of thousands of addresses is not the message), so one row can never outgrow a whole page and
 * push its `next_cursor` past the engine's cut.
 */
function threadRow(m: GmailMessage, maxChars: number) {
  const text = messageText(m.payload);
  const field = (v: string | undefined) => (v ?? "").slice(0, THREAD_HEADER_CHARS);
  const files = attachments(m.payload);
  return {
    id: m.id,
    from: field(header(m, "From")),
    to: field(header(m, "To")),
    cc: field(header(m, "Cc")),
    subject: field(header(m, "Subject")),
    date: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : field(header(m, "Date")),
    labels: m.labelIds ?? [],
    from_me: (m.labelIds ?? []).includes("SENT"),
    attachments: files.slice(0, THREAD_ATTACHMENTS).map(field),
    text: text.slice(0, maxChars),
    truncated: text.length > maxChars,
  };
}

/** A message's text: its plain part, else its HTML flattened (`quotes: false` cuts the HTML at its first quoted block). */
export function messageText(part: GmailPart | undefined, quotes = true): string {
  if (!part) return "";
  const walk = (p: GmailPart, type: string): string | undefined => {
    if (attached(p)) return undefined;
    if (p.mimeType === type && p.body?.data) return b64url(p.body.data);
    for (const c of p.parts ?? []) {
      const t = walk(c, type);
      if (t) return t;
    }
    return undefined;
  };
  const plain = walk(part, "text/plain");
  if (plain) return plain;
  const found = walk(part, "text/html");
  const html = found && !quotes ? found.split(htmlQuote)[0] : found;
  return html ? html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, "").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n") : "";
}

function attachments(part: GmailPart | undefined): string[] {
  const out: string[] = [];
  const walk = (p: GmailPart) => {
    if (p.filename) out.push(p.filename);
    for (const c of p.parts ?? []) walk(c);
  };
  if (part) walk(part);
  return out;
}


interface DocsTextRun { content?: string; suggestedInsertionIds?: string[]; suggestedDeletionIds?: string[] }
interface DocsElement { textRun?: DocsTextRun }
interface DocsParagraph { elements?: DocsElement[]; paragraphStyle?: { namedStyleType?: string }; bullet?: { nestingLevel?: number }; suggestedInsertionIds?: string[]; suggestedDeletionIds?: string[] }
interface DocsStructural { startIndex?: number; paragraph?: DocsParagraph; table?: { tableRows?: { tableCells?: { content?: DocsStructural[] }[] }[] } }
interface DocsTab { tabProperties?: { tabId?: string; title?: string }; documentTab?: { body?: { content?: DocsStructural[] } }; childTabs?: DocsTab[] }

/** Whether a paragraph shows any suggestion (ids on its runs or on the paragraph): Google leaves them in inline mode, including its default for editors. */
function hasSuggestions(p: DocsParagraph): boolean {
  return !!(p.suggestedInsertionIds?.length || p.suggestedDeletionIds?.length || (p.elements ?? []).some((e) => e.textRun?.suggestedInsertionIds?.length || e.textRun?.suggestedDeletionIds?.length));
}

/** Whether any paragraph in a tab, table cells included, carries a suggestion. */
function hasSuggestionsDeep(content: DocsStructural[] = []): boolean {
  return content.some((e) => (!!e.paragraph && hasSuggestions(e.paragraph)) || (e.table?.tableRows ?? []).some((r) => (r.tableCells ?? []).some((c) => hasSuggestionsDeep(c.content))));
}

/**
 * The paragraph's text. With `markSuggestions` a suggested run is marked `{+inserted+}` or `[-deleted-]`: Google puts the ids on
 * the text run, or on the paragraph for a whole suggested paragraph. The paragraph's final newline is dropped either way, so
 * the marker closes around it rather than over a stray blank line. The offsets (`docParagraphs`) never use these markers: a
 * marker is not in the document, so an index counted through it would name other text.
 */
function paragraphText(p: DocsParagraph, markSuggestions = false): string {
  const marked = (e: DocsElement) => {
    const c = e.textRun?.content ?? "";
    if (!markSuggestions || !c) return c;
    if (e.textRun?.suggestedInsertionIds?.length || p.suggestedInsertionIds?.length) return `{+${c}+}`;
    if (e.textRun?.suggestedDeletionIds?.length || p.suggestedDeletionIds?.length) return `[-${c}-]`;
    return c;
  };
  const text = (p.elements ?? []).map(marked).join("");
  // The newline is the last run's content, inside the marker if that run is a suggestion: close the marker before dropping it.
  return text.replace(/\n([+\-])[}\]]$/, (_, sign) => (sign === "+" ? "+}" : "-]")).replace(/\n$/, "");
}

/**
 * Every paragraph in document order, table cells included, with its start offset: an insert_section index is one of these. The
 * text is the document's own, unmarked even for an inline read, so a length counted from it matches the text it indexes.
 */
function docParagraphs(content: DocsStructural[] = []): { index: number; text: string }[] {
  return content.flatMap((e) => (e.paragraph ? [{ index: e.startIndex ?? 0, text: paragraphText(e.paragraph).slice(0, PARAGRAPH_TEXT_CHARS) }] : (e.table?.tableRows ?? []).flatMap((r) => (r.tableCells ?? []).flatMap((c) => docParagraphs(c.content)))));
}

export const paragraphStarts = (content: DocsStructural[] = []): number[] => docParagraphs(content).map((p) => p.index);

/** A tab split into units a read pages on: a paragraph, or one row of a table, each with its Markdown and the paragraphs (offsets and text) inside it, so text and offsets travel together and one huge table does not come back whole. */
function docBlocks(content: DocsStructural[] = [], markSuggestions = false): { markdown: string; paragraphs: { index: number; text: string }[] }[] {
  return content.flatMap((e) =>
    e.table
      ? (e.table.tableRows ?? []).map((row) => {
          const one = { table: { tableRows: [row] } } as DocsStructural;
          return { markdown: docsBodyToMarkdown([one], markSuggestions), paragraphs: docParagraphs([one]) };
        })
      : [{ markdown: docsBodyToMarkdown([e], markSuggestions), paragraphs: docParagraphs([e]) }],
  );
}

/**
 * One page of `text` from `offset`: at most `maxChars` characters, never splitting a surrogate pair (a page too small to
 * hold one takes the whole pair instead), so concatenating the pages with `next_offset` rebuilds the text exactly and every
 * page advances.
 */
export function pageText(text: string, offset: number, maxChars: number): { text: string; truncated: boolean; next_offset?: number } {
  let start = Math.min(Math.max(0, Math.floor(offset)), text.length);
  // A caller's offset inside a pair moves forward to the pair's end: a page never starts on half a character.
  if (start > 0 && start < text.length && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) start++;
  const limit = Math.max(1, Math.floor(maxChars));
  let end = Math.min(text.length, start + limit);
  if (end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end--;
  // Too small for even one pair: take the whole pair, so the next page starts after it.
  if (end <= start) end = Math.min(text.length, start + 2);
  const more = end < text.length;
  return { text: text.slice(start, end), truncated: more, ...(more ? { next_offset: end } : {}) };
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** `text` cut to fit `room` characters (never below a stub), with a marker naming how much was left. */
function cutText(text: string, room: number): string {
  if (text.length <= room) return text;
  const cap = Math.max(200, room);
  return `${text.slice(0, cap)}\n[cut: ${text.length - cap} more chars; this block is too large for one reply]`;
}

/** Markdown for whole blocks, collapsed the way docsBodyToMarkdown collapses the whole tab. */
function docsMarkdown(blocks: string[]): string {
  return blocks.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function docsBodyToMarkdown(content: DocsStructural[] = [], markSuggestions = false): string {
  const out: string[] = [];
  for (const s of content) {
    if (s.paragraph) {
      const text = paragraphText(s.paragraph, markSuggestions);
      const style = s.paragraph.paragraphStyle?.namedStyleType ?? "";
      const h = /^HEADING_(\d)$/.exec(style)?.[1] ?? (style === "TITLE" ? "1" : undefined);
      if (h && text.trim()) out.push(`${"#".repeat(Math.min(6, Number(h)))} ${text.trim()}`);
      else if (s.paragraph.bullet) out.push(`${"  ".repeat(s.paragraph.bullet.nestingLevel ?? 0)}- ${text}`);
      else out.push(text);
    } else if (s.table) {
      for (const row of s.table.tableRows ?? []) {
        out.push(`| ${(row.tableCells ?? []).map((c) => docsBodyToMarkdown(c.content, markSuggestions).replace(/\n+/g, " ").trim()).join(" | ")} |`);
      }
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A paragraph's text is cut to this in docs_read's offset list; the full text is in `content`. */
const PARAGRAPH_TEXT_CHARS = 200;

/** drive_read_file's whole reply (file metadata, text, offsets, the untrusted notice, the serving account) stays under this. */
const DRIVE_REPLY_BUDGET = 7_800;
const DRIVE_REPLY_ENVELOPE = 700;
/** A read this size or smaller is a tool reply and is budgeted as one; a larger read serves the summaries pass. */
const PAGE_CEILING = 8_000;
/** What main.ts adds around a tool's result (the untrusted notice, the serving account), counted in a reply's budget. */
const REPLY_ENVELOPE = 600;
/** docs_read's whole reply (text, offsets, tab list): under the engine's cut, so nothing is lost before a cursor can continue it. */
const DOCS_REPLY_CHARS = 7_000;
const CELL_CHARS = 2_000;
const NEXT_RANGE_CHARS = 100;
const cutCell = (c: string, cap: number) => (c.length > cap ? `${c.slice(0, cap)} [cut: ${c.length - cap} more chars]` : c);

function nextRange(range: string, rows: number): { next_range?: string } {
  const whole = /^(.*)!\$?(\d+):\$?(\d+)$/.exec(range);
  if (whole) return Number(whole[3]) <= Number(whole[2]) + rows - 1 ? {} : { next_range: `${whole[1]}!${Number(whole[2]) + rows}:${whole[3]}` };
  const m = /^(.*)!\$?([A-Z]{1,3})\$?(\d+)?:\$?([A-Z]{1,3})\$?(\d+)?$/.exec(range);
  if (!m) return {};
  const start = Number(m[3] ?? 1) + rows;
  return Number(m[5] ?? Infinity) < start ? {} : { next_range: `${m[1]}!${m[2]}${start}:${m[4]}${m[5] ?? ""}` };
}

export function flattenTabs(tabs: DocsTab[] = [], depth = 0): { id: string; title: string; depth: number; tab: DocsTab }[] {
  return tabs.flatMap((t) => [{ id: t.tabProperties?.tabId ?? "", title: t.tabProperties?.title ?? "", depth, tab: t }, ...flattenTabs(t.childTabs, depth + 1)]);
}

export function docIdFrom(input: string): { id: string; tab?: string } {
  const id = /\/document\/d\/([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? input.trim();
  const tab = /[?&#]tab=([A-Za-z0-9._-]+)/.exec(input)?.[1];
  return { id, tab };
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType?: string;
  modifiedTime?: string;
  createdTime?: string;
  version?: string;
  webViewLink?: string;
  size?: string;
  owners?: { displayName?: string; emailAddress?: string }[];
  driveId?: string;
  parents?: string[];
  trashed?: boolean;
  lastModifyingUser?: { displayName?: string; emailAddress?: string };
}

interface DriveChange {
  fileId: string;
  removed?: boolean;
  /** Absent for a removed file and for a shared-drive change. */
  file?: DriveFile;
}

const SYNC_FILE_FIELDS = "id,name,mimeType,modifiedTime,createdTime,version,webViewLink,driveId,parents,trashed,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress)";

function escapeQ(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export interface DriveSearch {
  text?: string;
  q?: string;
  modifiedAfter?: string;
  parentId?: string;
}

export function driveSearchQ(search: string | DriveSearch): string {
  const s: DriveSearch = typeof search === "string" ? { text: search } : search;
  const parts: string[] = [];
  // A raw expression is the caller's own query, never escaped, and grouped so a filter joined with `and` covers all of it (`a or b` and `c` must not become `a or (b and c)`).
  if (s.q?.trim()) parts.push(`(${s.q.trim()})`);
  if (s.text?.trim()) {
    const t = escapeQ(s.text.trim());
    parts.push(`(name contains '${t}' or fullText contains '${t}')`);
  }
  if (s.modifiedAfter) parts.push(`modifiedTime > '${new Date(s.modifiedAfter).toISOString()}'`);
  if (s.parentId) parts.push(`'${escapeQ(s.parentId)}' in parents`);
  if (!parts.length) throw new Error("nothing to search: give a text query, a raw q, or a filter (modified_after, parent_id)");
  // A raw q is the whole query as given; the text path and filters leave out trashed files, as search always has.
  if (!s.q?.trim()) parts.push("trashed = false");
  return parts.join(" and ");
}
