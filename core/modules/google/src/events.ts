import { createHash } from "node:crypto";
import { z } from "@aidenhq/core-sdk";
import { type Google } from "./client.ts";
import { instantIn, renderInZone, wallInstant, zoneOrUtc } from "./zones.ts";

// Calendar events as Google sends them (GEvent) and as the tools answer (NormalizedEvent), shared by the read and write tools.

const when = z.object({ dateTime: z.string().optional(), date: z.string().optional(), timeZone: z.string().optional() }).loose();

export const GEvent = z
  .object({
    id: z.string(),
    eventType: z.string().optional(),
    recurrence: z.array(z.string()).optional(),
    workingLocationProperties: z.object({ type: z.string().optional(), customLocation: z.object({ label: z.string().optional() }).loose().optional(), officeLocation: z.object({ label: z.string().optional() }).loose().optional() }).loose().optional(),
    transparency: z.string().optional(),
    recurringEventId: z.string().optional(),
    summary: z.string().optional(),
    status: z.string().optional(),
    start: when.optional(),
    end: when.optional(),
    attendees: z
      .array(z.object({ email: z.string().optional(), displayName: z.string().optional(), self: z.boolean().optional(), responseStatus: z.string().optional(), resource: z.boolean().optional(), comment: z.string().optional(), optional: z.boolean().optional() }).loose())
      .optional(),
    location: z.string().optional(),
    description: z.string().optional(),
    hangoutLink: z.string().optional(),
    conferenceData: z.object({ entryPoints: z.array(z.object({ entryPointType: z.string().optional(), uri: z.string().optional() }).loose()).optional() }).loose().optional(),
    attachments: z.array(z.object({ fileId: z.string().optional(), title: z.string().optional(), fileUrl: z.string().optional() }).loose()).optional(),
    htmlLink: z.string().optional(),
    organizer: z.object({ email: z.string().optional(), self: z.boolean().optional() }).loose().optional(),
    guestsCanModify: z.boolean().optional(),
    attendeesOmitted: z.boolean().optional(),
    etag: z.string().optional(),
  })
  .loose();
export type GEvent = z.infer<typeof GEvent>;

/**
 * Whether the account can change this event: it organizes it, or the organizer lets guests modify it. An event that names no
 * organizer is the account's own. The one answer every calendar read shows and every change checks.
 */
export const ownerCanModify = (e: { organizer?: { self?: boolean | undefined } | undefined; guestsCanModify?: boolean | undefined }): boolean => !e.organizer || e.organizer.self === true || e.guestsCanModify === true;

export interface NormalizedEvent {
  id: string;
  series_id?: string;
  title: string;
  start: string;
  end: string;
  timezone?: string;
  /** `start` and `end` converted into the owner's zone: the value to quote to the owner. Absent on an all-day event, which is a date, not an instant. */
  owner_start?: string;
  owner_end?: string;
  all_day: boolean;
  status?: string;
  attendees: { name?: string; email?: string; self?: boolean; response_status?: string }[];
  organizer?: { email?: string; self?: boolean };
  /** False when someone else organizes the event and guests may not modify it: it can't be moved or edited from here, only the organizer can. */
  owner_can_modify: boolean;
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
 * start and end rendered in the event's own zone, with that same zone labelled, so the offset and the `timezone` never
 * disagree, and the same instants in the owner's zone, the value an agent quotes to the owner. An all-day event is a
 * date, not an instant, so it keeps the date Google gave.
 */
function eventTimes(e: GEvent, ownerZone: string): { start: string; end: string; timezone?: string; owner_start?: string; owner_end?: string } {
  if (!e.start?.dateTime) return { start: `${e.start?.date}T00:00:00Z`, end: `${e.end?.date}T00:00:00Z`, ...(e.start?.timeZone ? { timezone: e.start.timeZone } : {}) };
  const zone = zoneOrUtc(e.start.timeZone ?? e.end?.timeZone);
  const owner = zoneOrUtc(ownerZone);
  // Google may omit the offset when it sends `timeZone`; both times are resolved on the event's clock, never the server's.
  const start = instantIn(e.start.dateTime, zone);
  const end = instantIn(e.end?.dateTime ?? e.start.dateTime, e.end?.timeZone ?? zone);
  return { start: renderInZone(start, zone), end: renderInZone(end, zone), timezone: zone, owner_start: renderInZone(start, owner), owner_end: renderInZone(end, owner) };
}

export function normalizeEvent(e: GEvent, ownerZone: string): NormalizedEvent {
  const meet = e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri;
  const times = eventTimes(e, ownerZone);
  return {
    id: e.id,
    ...(e.recurringEventId ? { series_id: e.recurringEventId } : {}),
    title: e.summary ?? "",
    ...times,
    all_day: !e.start?.dateTime,
    ...(e.status ? { status: e.status } : {}),
    attendees: (e.attendees ?? []).filter((a) => !a.resource).map((a) => ({ ...(a.displayName ? { name: a.displayName } : {}), ...(a.email ? { email: a.email } : {}), ...(a.self !== undefined ? { self: a.self } : {}), ...(a.responseStatus ? { response_status: a.responseStatus } : {}) })),
    ...(e.organizer ? { organizer: { ...(e.organizer.email ? { email: e.organizer.email } : {}), ...(e.organizer.self !== undefined ? { self: e.organizer.self } : {}) } } : {}),
    owner_can_modify: ownerCanModify(e),
    ...(e.location ? { location: e.location } : {}),
    description: e.description ?? "",
    ...(meet ? { meet_link: meet } : {}),
    attachments: (e.attachments ?? []).map((a) => ({ ...(a.fileId ? { file_id: a.fileId } : {}), ...(a.title ? { title: a.title } : {}), ...(a.fileUrl ? { url: a.fileUrl } : {}) })),
    ...(e.htmlLink ? { html_link: e.htmlLink } : {}),
    ...(e.recurrence ? { recurrence: e.recurrence } : {}),
    ...(e.etag ? { etag: e.etag } : {}),
  };
}

/** What a list or search answers per event: enough to see the day and pick an event, never its agenda or guest list (calendar_get_event has those). */
export function compactEvent(e: NormalizedEvent) {
  const mine = e.attendees.find((a) => a.self);
  return {
    id: e.id,
    ...(e.series_id ? { series_id: e.series_id } : {}),
    title: e.title,
    start: e.start,
    end: e.end,
    ...(e.owner_start ? { owner_start: e.owner_start, owner_end: e.owner_end } : {}),
    all_day: e.all_day,
    ...(e.status ? { status: e.status } : {}),
    ...(mine?.response_status ? { my_response: mine.response_status } : {}),
    attendee_count: e.attendees.length,
    ...(e.organizer?.self ? { organizer_self: true } : {}),
    ...(e.owner_can_modify ? {} : { owner_can_modify: false }),
    has_description: e.description !== "",
    ...(e.etag ? { etag: e.etag } : {}),
  };
}

export const RECURRENCE_LINES = 10;
export const RECURRENCE_LINE_CHARS = 1000;

/** An RFC 5545 recurrence line Google takes (`RRULE:`, `EXRULE:`, `RDATE:`, `EXDATE:`, any case) on one line; the tool's schema checks it, and an empty list clears a series. */
export const RECURRENCE_LINE = /^(?:RRULE|EXRULE|RDATE|EXDATE)(?:;[^:\r\n]*)?:[ \t]*\S.*$/i;

/** base32hex only: the same key always names the same event. */
export function eventIdFor(calendar: string, key: string): string {
  return createHash("sha256").update(`${calendar}\n${key}`).digest("hex").slice(0, 40);
}

const OFFSET = /(?:[zZ]|[+-]\d\d(?::?\d\d)?)$/;
/** [start, end) in epoch ms of a timed change, or null for an all-day one; a time with no offset needs `timezone`. */
export function conflictRange(e: { start: string; end: string; timezone?: string }): [number, number] | null {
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

export const EVENT_FIELDS =
  "items(id,recurringEventId,recurrence,summary,status,start,end,attendees(email,displayName,self,responseStatus,resource),organizer(email,self),guestsCanModify,location,description,hangoutLink,conferenceData(entryPoints(entryPointType,uri)),attachments(fileId,title,fileUrl),htmlLink,etag),nextPageToken";

/** The calendar's events collection (or one event) on the account's primary calendar. */
export const eventsUrl = (g: Google, id?: string) => `${g.api.www}/calendar/v3/calendars/primary/events${id ? `/${encodeURIComponent(id)}` : ""}`;

const MAX_RAW_EVENTS = 2500;
const RawPage = z.object({ items: z.array(GEvent).optional(), nextPageToken: z.string().optional(), timeZone: z.string().optional() }).loose();

/** Every event in a period, recurring ones expanded, with just the fields availability and conflicts read; `timeZone` is the calendar's. */
export async function rawEvents(g: Google, start: string, end: string): Promise<{ events: GEvent[]; timeZone: string }> {
  const events: GEvent[] = [];
  let pageToken: string | undefined;
  let timeZone = "UTC";
  do {
    if (events.length >= MAX_RAW_EVENTS) throw new Error("too many events in that period to check availability: ask for a shorter one");
    const page = await g.get(RawPage, eventsUrl(g), {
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
