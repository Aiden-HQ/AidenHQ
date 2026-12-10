import { z, DAY_MS, isoZ, NeedsAuthorization } from "@aidenhq/core-sdk";
import { GoogleApiError, type Google } from "./client.ts";
import { compactEvent, eventsUrl, EVENT_FIELDS, GEvent, normalizeEvent, ownerCanModify, rawEvents, type NormalizedEvent } from "./events.ts";
import {
  blocksOf, checkTimes, DEFAULT_HOURS, DEFAULT_STRETCH, DEFAULT_STRETCH_HOURS, findTimes, HISTORY_DAYS, hhmm, inferHours, locationsOf, LOOKBACK_MS, minutes, windowOf,
  type AttendeeFreebusy, type AttendeeStatus, type FindTimesArgs, type LocationDay, type PersonInput, type PersonView,
} from "./find-times.ts";
import { account, type Ctx, type Read } from "./tool.ts";
import { dateIn, dayBounds, renderInZone, validZone } from "./zones.ts";

// Calendar reads. Every tool runs on the one account the kernel bound; a person's calendar other than the owner's is
// reached through that account's free/busy.

const CALENDAR = (g: Google) => `${g.api.www}/calendar/v3`;

const timezone = z
  .string()
  .max(64)
  .refine((zone) => validZone(zone), "not an IANA time zone")
  .optional()
  .describe("The owner's IANA time zone (e.g. Asia/Dubai); the Google account's own Calendar time zone when left out");
const ownerZone = async (a: { timezone?: string | undefined }, c: Ctx) => a.timezone ?? (await c.zone());

const EventsPage = z.object({ items: z.array(GEvent).optional(), nextPageToken: z.string().optional() }).loose();

/** Events between two times, recurring series expanded into occurrences (an occurrence carries no rule: its series master, `series_id`, does). */
async function listEvents(c: Ctx, zone: string, span: { start: string; end: string; query?: string; max?: number }): Promise<NormalizedEvent[]> {
  const { start, end, query, max = 100 } = span;
  const out: NormalizedEvent[] = [];
  let pageToken: string | undefined;
  do {
    const page = await c.g.get(EventsPage, eventsUrl(c.g), {
      timeMin: new Date(start).toISOString(),
      timeMax: new Date(end).toISOString(),
      singleEvents: true, // expand recurring series into occurrences (occurrence IDs)
      orderBy: "startTime",
      maxResults: Math.min(250, max),
      q: query,
      pageToken,
      fields: EVENT_FIELDS,
    });
    out.push(...(page.items ?? []).map((e) => normalizeEvent(e, zone)));
    pageToken = page.nextPageToken;
  } while (pageToken && out.length < max);
  return out.slice(0, max);
}

const httpUrl = (u?: string) => {
  try {
    const { protocol, hostname } = new URL(u ?? "");
    return /^https?:$/.test(protocol) && hostname ? u : undefined;
  } catch {
    return undefined;
  }
};
const CALL_HOST = /(?:^|\.)(?:zoom\.us|zoomgov\.com|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|teams\.cloud\.microsoft)$/i;
const inText = (text?: string) => (text?.match(/https?:\/\/[^\s<>"')\],;]+/gi) ?? []).map((u) => u.replace(/[.,;:!?]+$/, "")).find((u) => httpUrl(u) && CALL_HOST.test(new URL(u).hostname));
/** Where a click on the event goes: its video call (Meet link or conference entry, else a Zoom/Meet/Teams URL in the location), else its calendar page. */
const callUrl = (e: Pick<NormalizedEvent, "meet_link" | "location" | "html_link">) => httpUrl(e.meet_link) ?? inText(e.location) ?? httpUrl(e.html_link);

/** The owner's day on the primary calendar: declined and cancelled events left out. */
export async function calendarToday(c: Ctx, zone: string, now = Date.now()) {
  const today = dateIn(now, zone);
  const [from, to] = dayBounds(today, zone).map((t) => Date.parse(t));
  const events = await listEvents(c, zone, { start: new Date(from!).toISOString(), end: new Date(to!).toISOString(), max: 50 });
  return {
    timezone: zone,
    events: events
      .filter((e) => e.status !== "cancelled" && !e.attendees.some((a) => a.self && a.response_status === "declined"))
      .filter((e) => (e.all_day ? e.start.slice(0, 10) <= today && today < e.end.slice(0, 10) : Date.parse(e.end) > from! && Date.parse(e.start) < to!))
      .map((e) => ({ id: e.id, start: e.start, end: e.end, owner_start: e.all_day ? e.start.slice(0, 10) : renderInZone(e.start, zone), title: e.title, all_day: e.all_day, ...(callUrl(e) ? { url: callUrl(e) } : {}) })),
  };
}

const OccurrencePage = z.object({ items: z.array(GEvent).optional() }).loose();
const OCCURRENCE_FIELDS = "items(id,etag,status,recurrence,recurringEventId,start,end,organizer(self),guestsCanModify,attendees(email,self,responseStatus,resource))";

/** One occurrence by iCalUID (what an invitation's REPLY or COUNTER names) and original start: `events.list` by iCalUID finds the event or master; a series answers through `events.instances`. */
async function findOccurrence(c: Ctx, icalUid: string, originalStart?: string) {
  const found = (await c.g.get(OccurrencePage, eventsUrl(c.g), { iCalUID: icalUid, fields: OCCURRENCE_FIELDS })).items ?? [];
  const series = found.find((e) => e.recurrence?.length);
  let hit = found.find((e) => !e.recurringEventId && !e.recurrence?.length);
  if (series) {
    // A series needs the occurrence's original start (a reply about the whole series names none: no one occurrence).
    if (!originalStart) return { none: true };
    const from = Date.parse(originalStart);
    if (Number.isNaN(from)) throw new Error("original_start is not a time");
    hit = (await c.g.get(OccurrencePage, `${eventsUrl(c.g, series.id)}/instances`, { originalStart: new Date(from).toISOString(), fields: OCCURRENCE_FIELDS })).items?.[0];
  }
  if (!hit) return { none: true };
  const at = (t?: { dateTime?: string | undefined; date?: string | undefined }) => (t?.dateTime ? isoZ(Date.parse(t.dateTime)) : t?.date ? `${t.date}T00:00:00Z` : undefined);
  const [start, end] = [at(hit.start), at(hit.end)];
  return {
    id: hit.id,
    ...(hit.etag ? { etag: hit.etag } : {}),
    organizer_self: hit.organizer?.self === true,
    owner_can_modify: ownerCanModify(hit),
    attendees: (hit.attendees ?? []).filter((a) => !a.resource).slice(0, 50).map((a) => ({ email: a.email, response_status: a.responseStatus, ...(a.self ? { self: true } : {}) })),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(hit.status ? { status: hit.status } : {}),
  };
}

type Busy = { start: string; end: string };
const FreeBusy = z.object({ calendars: z.record(z.string(), z.object({ busy: z.array(z.object({ start: z.string(), end: z.string() })).optional(), errors: z.array(z.unknown()).optional() }).loose()).optional() }).loose();

/** Other people's busy time (Calendar's freeBusy). `hidden`: a calendar Google would not show. */
async function freeBusy(g: Google, emails: string[], start: string, end: string): Promise<{ byEmail: Map<string, Busy[]>; hidden: string[] }> {
  const r = await g.readPost(FreeBusy, `${CALENDAR(g)}/freeBusy`, { timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(), items: emails.map((id) => ({ id })) });
  const byEmail = new Map<string, Busy[]>();
  const hidden: string[] = [];
  for (const email of emails) {
    const cal = r.calendars?.[email];
    if (!cal || cal.errors?.length) hidden.push(email);
    else byEmail.set(email, cal.busy ?? []);
  }
  return { byEmail, hidden };
}

const WorkingLocations = z.object({ items: z.array(GEvent).optional() }).loose();

async function workingLocations(g: Google, email: string, start: string, end: string): Promise<LocationDay[]> {
  const page = await g.get(WorkingLocations, `${CALENDAR(g)}/calendars/${encodeURIComponent(email)}/events`, {
    timeMin: new Date(start).toISOString(),
    timeMax: new Date(end).toISOString(),
    eventTypes: "workingLocation",
    singleEvents: true,
    maxResults: 100,
    fields: "items(id,start,workingLocationProperties(type,customLocation(label),officeLocation(label)))",
  });
  return (page.items ?? []).flatMap((e) => {
    const date = e.start?.date ?? (e.start?.dateTime ? dateIn(Date.parse(e.start.dateTime), validZone(e.start.timeZone) ? e.start.timeZone : "UTC") : undefined);
    if (!date) return [];
    const t = e.workingLocationProperties?.type;
    const label = (e.workingLocationProperties?.officeLocation?.label ?? e.workingLocationProperties?.customLocation?.label)?.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
    const kind: LocationDay["kind"] = t === "homeOffice" ? "home" : t === "officeLocation" ? "office" : "custom";
    return [{ date, kind, ...(label ? { label } : {}) }];
  });
}

type LocalIn = FindTimesArgs["attendees_local"];

/**
 * How each invited person can be read for find_times, free_busy and check_times: busy time over `win` (the owner's own calendar is read from events), zone and hours.
 * An unreadable calendar (external, missing scope, failed call) is `not_visible`/`not_granted`, never an error. Hours: the caller's, else inferred from the last 28 days of busy time, else the defaults.
 */
async function personViews(c: Ctx, emails: string[], localIn: LocalIn, win: [string, string], now: number, d: { default_hours?: [string, string] | undefined; default_stretch?: [string, string] | undefined; stretch_hours?: number | undefined }): Promise<PersonView[]> {
  const name = await c.owner();
  const listed = [...new Map(emails.map((e) => [e.toLowerCase(), e])).values()];
  const isSelf = (e: string) => e.toLowerCase() === name.toLowerCase();
  const others = listed.filter((e) => !isSelf(e));
  const state = new Map<string, AttendeeFreebusy>(listed.map((e) => [e, "used"]));
  const busyBy = new Map<string, Busy[]>();
  if (others.length) {
    try {
      const r = await freeBusy(c.g, others, win[0], win[1]);
      for (const [e, busy] of r.byEmail) busyBy.set(e, busy);
      for (const e of r.hidden) state.set(e, "not_visible");
    } catch (err) {
      // Google refuses the whole call when the account lacks the free/busy scope; any other failure leaves the calendars unseen.
      const refused = err instanceof NeedsAuthorization || (err instanceof GoogleApiError && err.status === 403);
      for (const e of others) state.set(e, refused ? "not_granted" : "not_visible");
    }
  }
  const local = new Map(Object.entries(localIn ?? {}).map(([e, v]) => [e.toLowerCase(), v]));
  const zoneOf = (e: string) => {
    const zone = local.get(e.toLowerCase())?.timezone;
    return validZone(zone) ? zone : undefined;
  };
  // Hours of a visible attendee with a zone and none given: one history call for all of them. Any failure leaves the defaults.
  const needing = [...new Set(listed.filter((e) => !isSelf(e) && state.get(e) === "used" && zoneOf(e) && !local.get(e.toLowerCase())?.hours))];
  const inferred = new Map<string, [string, string] | null>();
  if (needing.length) {
    try {
      const r = await freeBusy(c.g, needing, new Date(now - HISTORY_DAYS * DAY_MS).toISOString(), new Date(now).toISOString());
      for (const e of needing) {
        const busy = r.byEmail.get(e);
        const zone = zoneOf(e);
        if (busy && zone) inferred.set(e.toLowerCase(), inferHours(busy, zone));
      }
    } catch {
      // An unreadable calendar infers no hours; the default stretch applies.
    }
  }
  const stretchMin = Math.round((d.stretch_hours ?? DEFAULT_STRETCH_HOURS) * 60);
  const around = (core: [string, string]): [string, string] => [hhmm(Math.max(0, minutes(core[0]) - stretchMin)), hhmm(Math.min(1440, minutes(core[1]) + stretchMin))];
  return listed.map((email) => {
    const zone = zoneOf(email);
    const busy = busyBy.get(email);
    const view: PersonView = { email, freebusy: state.get(email) ?? "used", ...(busy ? { busy } : {}), ...(zone ? { timezone: zone } : {}) };
    if (!zone || isSelf(email)) return view;
    const given = local.get(email.toLowerCase())?.hours;
    const guess = !given && state.get(email) === "used" ? inferred.get(email.toLowerCase()) ?? undefined : undefined;
    const core = given ?? guess ?? d.default_hours ?? DEFAULT_HOURS;
    return { ...view, hours: { core, stretch: given || guess ? around(core) : d.default_stretch ?? DEFAULT_STRETCH, source: given ? "given" : guess ? "inferred" : "default" } };
  });
}

const pair = (a: string, b: string): [number, number] => [minutes(a), minutes(b)];
const inputOf = (v: PersonView, required: boolean, self: string): PersonInput[] =>
  v.email.toLowerCase() === self.toLowerCase() ? [] : [{ email: v.email, required, ...(v.busy ? { busy: v.busy } : {}), ...(v.timezone ? { zone: v.timezone } : {}), ...(v.hours ? { core: pair(...v.hours.core), stretch: pair(...v.hours.stretch) } : {}) }];

const summary = (views: PersonView[]): AttendeeFreebusy => {
  const all = views.map((x) => x.freebusy);
  return all.every((x) => x === "used") ? "used" : all.includes("not_granted") ? "not_granted" : "not_visible";
};

// A find_times reply (slots and their cursor) stays under the ~8,000-character tool reply budget ([R:design.small-replies]):
// one_per_day over a long window offers a slot for every day, more than the model reads in one result.
const FIND_TIMES_REPLY_CHARS = 7_000;

/** One page of ranked slots after `cursor` (a previous page's `next_cursor`, the last slot's start): as many whole slots as fit, with `next_cursor` while more remain. */
function pageSlots<Slot extends { start: string }>(slots: Slot[], rest: Record<string, unknown>, cursor?: string) {
  const at = cursor === undefined ? 0 : slots.findIndex((s) => s.start === cursor) + 1;
  if (cursor !== undefined && at === 0) throw new Error("cursor is not one this reply gave: call again without it");
  const page: Slot[] = [];
  for (const s of slots.slice(at)) {
    if (page.length && JSON.stringify({ ...rest, slots: [...page, s], next_cursor: s.start }).length > FIND_TIMES_REPLY_CHARS) break;
    page.push(s);
  }
  const shown = at + page.length;
  return { slots: page, ...(shown < slots.length ? { next_cursor: slots[shown - 1]!.start } : {}) };
}

async function findTimesView(c: Ctx, args: FindTimesArgs & { cursor?: string | undefined }, now = Date.now()) {
  const [from, to] = windowOf(args);
  const horizon = to + ((args.weeks ?? 1) - 1) * 7 * DAY_MS;
  const { events, timeZone } = await rawEvents(c.g, new Date(from - LOOKBACK_MS).toISOString(), new Date(horizon + DAY_MS).toISOString());
  const optional = (args.optional ?? []).filter((o) => !args.required.some((r) => r.toLowerCase() === o.toLowerCase()));
  const name = await c.owner();
  const views = await personViews(c, [...args.required, ...optional], args.attendees_local, [args.window_start, new Date(horizon + DAY_MS).toISOString()], now, args);
  const isOptional = (v: PersonView) => optional.some((o) => o.toLowerCase() === v.email.toLowerCase());
  const people = views.flatMap((v) => inputOf(v, !isOptional(v), name));
  const attendees: AttendeeStatus[] = views.map((v) => ({ email: v.email, freebusy: v.freebusy, timezone_known: !!v.timezone, ...(v.hours ? { hours: { core: v.hours.core, source: v.hours.source } } : {}), ...(isOptional(v) ? { optional: true as const } : {}) }));
  const base = { attendee_freebusy: summary(views), attendees };
  return { ...base, ...pageSlots(findTimes(args, events, people, now, timeZone), base, args.cursor) };
}

async function freeBusyView(c: Ctx, a: { people: string[]; window_start: string; window_end: string; people_local?: LocalIn }, now = Date.now()) {
  const name = await c.owner();
  windowOf(a);
  const views = await personViews(c, a.people, a.people_local, [a.window_start, a.window_end], now, {});
  const self = views.find((v) => v.email.toLowerCase() === name.toLowerCase());
  const own = self ? await rawEvents(c.g, new Date(Date.parse(a.window_start) - DAY_MS).toISOString(), new Date(Date.parse(a.window_end) + DAY_MS).toISOString()) : undefined;
  let looked = 0;
  return {
    people: await Promise.all(
      views.map(async (v) => {
        const base = { email: v.email, freebusy: v.freebusy, ...(v.timezone ? { timezone: v.timezone } : {}), ...(v.hours ? { hours: v.hours } : {}) };
        if (v === self && own) {
          const [lo, hi] = [Date.parse(a.window_start), Date.parse(a.window_end)];
          const busy = blocksOf(own.events, own.timeZone).filter((b) => b.start < hi && b.end > lo).map((b) => ({ start: new Date(Math.max(b.start, lo)).toISOString(), end: new Date(Math.min(b.end, hi)).toISOString() }));
          return { ...base, timezone: base.timezone ?? own.timeZone, busy, working_location: locationsOf(own.events, own.timeZone) };
        }
        // A colleague's working-location entries, when their calendar shares them: best effort, a few people, never an error.
        let working_location: LocationDay[] | undefined;
        if (v.freebusy === "used" && looked < 10) {
          looked++;
          working_location = await workingLocations(c.g, v.email, a.window_start, a.window_end).catch(() => undefined);
        }
        return { ...base, busy: v.busy ?? [], ...(working_location?.length ? { working_location } : {}) };
      }),
    ),
  };
}

async function checkTimesView(c: Ctx, a: { candidates: { start: string; end: string }[]; people: string[]; people_local?: LocalIn }, now = Date.now()) {
  const spans = a.candidates.map((x) => windowOf({ window_start: x.start, window_end: x.end }));
  const [lo, hi] = [Math.min(...spans.map((x) => x[0])), Math.max(...spans.map((x) => x[1]))];
  if (hi - lo > 62 * DAY_MS) throw new Error("the candidates span more than 62 days: check them in groups");
  const { events, timeZone } = await rawEvents(c.g, new Date(lo - DAY_MS).toISOString(), new Date(hi + DAY_MS).toISOString());
  const name = await c.owner();
  const views = await personViews(c, a.people, a.people_local, [new Date(lo).toISOString(), new Date(hi).toISOString()], now, {});
  return { candidates: checkTimes(a.candidates, events, views.flatMap((v) => inputOf(v, true, name)), timeZone), attendee_freebusy: summary(views) };
}

const DESCRIPTION_NOTE = "its `description` (the event's agenda or notes; `\"\"` when Google holds none; calendar_update_event replaces it whole)";
const ROW_NOTE = "One compact row per event: id, series_id (a recurring event's master, whose calendar_get_event has the recurrence), title, start/end, owner_start/owner_end, all_day, status, my_response (the owner's own answer), attendee_count, organizer_self, owner_can_modify (shown only when false: someone else organizes it and guests may not modify it, so it can't be moved or edited from here), has_description, etag. Its attendees, description, location, call link and attachments come from calendar_get_event with the row's id (or `full: true` on the list)";
const hhmmText = z.string().regex(/^\d{1,2}:\d{2}$/).describe("HH:MM on the owner's wall clock");
const windows = z.array(z.tuple([hhmmText, hhmmText])).max(8);
const email = z.string().email().max(320);
const weekday = z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const peopleLocal = z.record(email, z.object({ timezone: z.string().max(64).optional(), hours: z.tuple([hhmmText, hhmmText]).optional() })).optional().describe("What you know of each person (Slack profile, memory): IANA timezone and, if known, their own working hours. Leave out what you don't know: no zone or hours are guessed. A person with a zone and no hours whose calendar is visible has hours inferred from their last 28 days of busy time (8+ busy days, a 4-14 h span), else the defaults; `hours.source` says which");
const iso = (what: string) => z.string().describe(`${what}: ISO-8601 date-time with offset, e.g. 2026-12-02T00:00:00+04:00`);
const PEOPLE = "Each person is read from their own calendar's free/busy when the owner allowed it (used) and Google shows it (external people usually not: not_visible; not_granted when the owner has not allowed it yet). A person we can't read is unknown, never an error.";

/** A read whose `run` takes the arguments already parsed by its own input schema. */
const read = <S extends z.ZodType>(description: string, input: S, run: (a: z.output<S>, c: Ctx) => Promise<unknown>): Read => ({ description, input, run: (a, c) => run(input.parse(a), c) });

export const calendarReads: Record<string, Read> = {
  calendar_list_events: read(
    `List calendar events (recurring series expanded into occurrences) between two ISO-8601 times, or for \`day\`: one calendar date (YYYY-MM-DD) on the owner's own clock (\`timezone\`), which is turned into that day's bounds so nothing near midnight is missed. Each event carries ${DESCRIPTION_NOTE}. Output matches ops-mcp meeting_match's event schema, plus \`owner_start\`/\`owner_end\`: start and end converted into the owner's timezone, the value to quote to the owner (absent on an all-day event, a date).`,
    z.object({
      start: z.string().optional(),
      end: z.string().optional(),
      day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("One calendar date (YYYY-MM-DD) on the owner's clock, instead of start/end: the day's events, midnight to midnight in the owner's timezone"),
      max_results: z.number().int().min(1).max(250).default(100),
      full: z.boolean().optional().describe("Each event whole (guests, description, attachments, location, call link) instead of a compact row: for matching events to people or documents; a long day then comes in fewer rows"),
      timezone,
      account,
    }),
    async (a, c) => {
      const zone = await ownerZone(a, c);
      const shown = (events: NormalizedEvent[]) => (a.full ? events : events.map(compactEvent));
      if (a.day) {
        const [start, end] = dayBounds(a.day, zone);
        return shown(await listEvents(c, zone, { start, end, max: a.max_results }));
      }
      if (!a.start || !a.end) throw new Error("give `day` (one calendar date on the owner's clock) or both `start` and `end`");
      return shown(await listEvents(c, zone, { start: a.start, end: a.end, max: a.max_results }));
    },
  ),
  calendar_today: read(
    "Today's events on the primary calendar, in the owner's timezone (declined and cancelled ones left out): id, start, end, owner_start (the start in the owner's timezone, a date for an all-day event), title, all_day.",
    z.object({ timezone, account }),
    async (a, c) => calendarToday(c, await ownerZone(a, c)),
  ),
  calendar_search_events: read(
    `Search calendar events by free text between two ISO-8601 times. ${ROW_NOTE}.`,
    z.object({ query: z.string().min(1).max(200), start: z.string(), end: z.string(), account }),
    async (a, c) => (await listEvents(c, await c.zone(), { start: a.start, end: a.end, query: a.query, max: 50 })).map(compactEvent),
  ),
  calendar_get_event: read(
    `Get one calendar event by ID, with ${DESCRIPTION_NOTE}. \`owner_can_modify\` is false when someone else organizes it and guests may not modify it: then it can't be moved or edited from here. Its \`etag\` is what calendar_update_event takes to refuse a change if the event moved on.`,
    z.object({ id: z.string().min(1).max(1024), account }),
    async (a, c) => normalizeEvent(await c.g.get(GEvent, eventsUrl(c.g, a.id)), await c.zone()),
  ),
  calendar_find_occurrence: read(
    "Find one occurrence of an event by its iCalUID and, for a recurring event, the occurrence's original start (an invitation reply's `uid` and `recurrence_id`; leave it out for a single event): its `id` and `etag` (calendar_update_event takes both), whether the owner organizes it (`organizer_self`) and can modify it (`owner_can_modify`), attendees with their answers, start and end (UTC), status; or `{ none: true }`. Searches every account unless one is given.",
    z.object({ ical_uid: z.string().min(1).max(500), original_start: z.string().min(1).max(64).optional().describe("ISO-8601 instant; a recurring event's occurrence only"), account }),
    (a, c) => findOccurrence(c, a.ical_uid, a.original_start),
  ),
  calendar_find_times: read(
    "Candidate meeting times, ranked. Every constraint is a signal you may weigh against the situation, not a rule: ask again with other settings when the first answer is too thin. A slot needs the owner and `required` people free (their calendars: see below); `optional` people only raise optional_free. Owner hours: owner_hours strict (working_hours only), stretch (default: up to stretch_hours, default 2, beyond them) or any. Times are on the owner's wall clock in the zone the owner is in that day (flights, stays and working locations that carry their own time zone, organised or accepted by the owner, move it). Also: buffer_min, min_notice_hours, max_per_day (none when omitted), days (weekdays), one_per_day (only each day's best slot: what to give someone who asks when the owner is free), preferred (owner-local ranges ranked higher), movable_event_ids (the owner's events whose time counts as free), weeks N (the same weekday and time must be free in each of the next N weeks). Ranking: everyone required in core hours, then fewer people outside their hours, then fewer in stretch (people with a known zone only, never excluded for hours), then preferred, then tier (best, ok, last_resort: outside the call windows), then back-to-back with a meeting, then more optional people free, then earliest. Each slot has its own timezone, `people` ({email, status free|busy|unknown, tier core|stretch|outside|unknown}) and optional_free. " +
      PEOPLE +
      " `attendees` gives each person's freebusy state, whether their zone was known and the hours used; attendee_freebusy is the summary (used only if everyone was read). While the reply has `next_cursor`, call again with the same arguments and that cursor as `cursor` to read on: a long answer pages, so every `one_per_day` day is reachable.",
    z.object({
      duration_min: z.number().int().min(5).max(480),
      window_start: iso("First possible start"),
      window_end: iso("Last possible end; at most 62 days after window_start"),
      required: z.array(email).max(20).describe("Must be free (the owner is always required)"),
      optional: z.array(email).max(20).optional(),
      working_hours: z.object({ mon: windows, tue: windows, wed: windows, thu: windows, fri: windows, sat: windows, sun: windows }),
      call_windows: z.object({ best: windows.optional(), ok: windows.optional() }).optional(),
      buffer_min: z.number().int().min(0).max(240).optional(),
      min_notice_hours: z.number().min(0).max(24 * 60).optional(),
      max_per_day: z.number().int().min(1).max(50).optional(),
      owner_hours: z.enum(["strict", "stretch", "any"]).optional(),
      movable_event_ids: z.array(z.string().max(1024)).max(50).optional(),
      weeks: z.number().int().min(1).max(8).optional(),
      days: z.array(weekday).max(7).optional(),
      one_per_day: z.boolean().optional().describe("Answer only the best slot of each day: the way to share the owner's availability with someone, one specific time per day, never a range"),
      preferred: windows.optional().describe("Owner-local ranges ranked higher"),
      attendees_local: peopleLocal,
      default_hours: z.tuple([hhmmText, hhmmText]).optional().describe("Core hours of a person with a timezone but no hours; default 09:00-18:00"),
      default_stretch: z.tuple([hhmmText, hhmmText]).optional().describe("Stretch hours of such a person; default 06:00-22:00"),
      stretch_hours: z.number().min(0).max(12).optional().describe("How far beyond their hours a person with known hours stretches, and the owner beyond working_hours; default 2"),
      timezone: z.string().max(64).describe("The owner's home IANA zone, e.g. Asia/Dubai"),
      cursor: z.string().min(1).max(100).optional().describe("Where to continue: the previous reply's next_cursor, with the same arguments"),
      account,
    }),
    (a, c) => findTimesView(c, a),
  ),
  calendar_free_busy: read(
    "The raw data behind scheduling: per person their busy blocks over a window, timezone and hours used (core, stretch and where they came from: given, inferred from 28 days of their calendar, or default), and working-location entries (home, office, custom per day) when their calendar shares them; for the owner's own email, their calendar's busy blocks and where they are per day (working locations, flights, stays). " +
      PEOPLE,
    z.object({ people: z.array(email).min(1).max(20), window_start: iso("Window start"), window_end: iso("Window end; at most 62 days after the start"), people_local: peopleLocal, account }),
    (a, c) => freeBusyView(c, a),
  ),
  calendar_check_times: read(
    "Verify candidate times you composed yourself: per candidate, the owner's overlapping events (owner_conflicts: event_id and title, so you can name or move them) and for each person their status (free, busy, unknown) and tier (core, stretch, outside, unknown) in their own hours. " + PEOPLE,
    z.object({ candidates: z.array(z.object({ start: iso("Start"), end: iso("End") })).min(1).max(50), people: z.array(email).max(20), people_local: peopleLocal, account }),
    (a, c) => checkTimesView(c, a),
  ),
};
