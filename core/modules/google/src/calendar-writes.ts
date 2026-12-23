import { offsetMs, z, type PlanResult, renderInZone, wallOn } from "@aidenhq/core-sdk";
import { GoogleApiError, request, Refused } from "./client.ts";
import { conflictRange, eventIdFor, eventsUrl, GEvent, ownerCanModify, rawEvents, RECURRENCE_LINE, RECURRENCE_LINE_CHARS, RECURRENCE_LINES } from "./events.ts";
import { blocksOf, conflictWith } from "./find-times.ts";
import { account, write, type Ctx, type Write } from "./tool.ts";


// Calendar changes as plans: each tool decides here, at intent time, what the kernel will send; no module code runs at send time.

const emails = z.array(z.email().max(320)).max(100);
const guests = z.array(z.union([z.email().max(320), z.object({ email: z.email().max(320), optional: z.boolean().optional() })])).max(100).describe("Emails, or {email, optional: true} for a guest Google marks optional");
type Guest = z.infer<typeof guests>[number];
const guest = (a: Guest) => (typeof a === "string" ? { email: a } : { email: a.email, ...(a.optional ? { optional: true } : {}) });
const emailOf = (a: Guest) => (typeof a === "string" ? a : a.email);
/** The calendar's own account leads the guest list, accepted, so guests see who hosts (Google marks `organizer` read-only: it is not sent). Already listed (any case): left as given. */
type Invitee = { email: string; optional?: boolean; responseStatus?: string };
const withOwner = (list: Invitee[], owner: string): Invitee[] => (list.some((x) => x.email.toLowerCase() === owner.toLowerCase()) ? list : [{ email: owner, responseStatus: "accepted" }, ...list]);

// Required, so every record the reviewer reads says who Google emails.
const sendUpdates = z.enum(["all", "externalOnly", "none"]).describe("Who Google emails about the change: all (the guests, as when you do it by hand), externalOnly, or none");
const time = z.string().min(10).max(40).describe("ISO-8601 date-time with offset (2026-11-24T15:00:00+04:00), or a date (2026-11-24) for an all-day event");
const allowConflict = z.boolean().optional().describe("Book the time although another event holds it. Only when the owner said to double-book; otherwise a taken time is refused and reported");
const timezone = z.string().max(64).optional().describe("IANA zone for the times, e.g. Asia/Dubai. A timed recurring event (recurrence with a time) needs it: Google expands the series from the zone");
const location = z.string().max(500).optional();
const recurrence = z
  .array(z.string().trim().max(RECURRENCE_LINE_CHARS).regex(RECURRENCE_LINE, "a recurrence line must start with RRULE:, EXRULE:, RDATE: or EXDATE: (an RFC 5545 recurrence line, e.g. RRULE:FREQ=WEEKLY;BYDAY=MO), on one line"))
  .max(RECURRENCE_LINES)
  .optional()
  .describe(
    "RFC 5545 recurrence lines that make the event a series: RRULE:FREQ=WEEKLY;BYDAY=MO (also EXRULE:, RDATE:, EXDATE:, parameters kept as read). start and end are the first occurrence; the free-time check covers only those, so check later occurrences yourself with calendar_find_times. On update pass the master's id and it replaces the rule (an empty list makes it a single event)",
  );
// The signed description is the agent's text plus the signature, so the room here is a little over what the agent may write.
const SIGNED_DESCRIPTION_CHARS = 9000;

const CHANGED = "The event changed since you read it (Google's version no longer matches). Nothing was changed: read it again with calendar_get_event and decide again";

const when = (t: string, zone?: string) => (/^\d{4}-\d{2}-\d{2}$/.test(t) ? { date: t } : { dateTime: t, ...(zone ? { timeZone: zone } : {}) });
function eventFields(e: { title?: string | undefined; start?: string | undefined; end?: string | undefined; timezone?: string | undefined; description?: string | undefined; location?: string | undefined; recurrence?: string[] | undefined }): Record<string, unknown> {
  return {
    ...(e.title !== undefined ? { summary: e.title } : {}),
    ...(e.start !== undefined ? { start: when(e.start, e.timezone) } : {}),
    ...(e.end !== undefined ? { end: when(e.end, e.timezone) } : {}),
    ...(e.description !== undefined ? { description: e.description } : {}),
    ...(e.location !== undefined ? { location: e.location } : {}),
    ...(e.recurrence !== undefined ? { recurrence: e.recurrence } : {}),
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Refuses a timed change onto a time another event holds, so a time that filled up since the owner chose it is reported, never double-booked. `except` is the event being created or moved, or the ids left out of the check. All-day events are not checked. */
async function assertFree(c: Ctx, e: { start: string; end: string; timezone?: string | undefined }, except: string | readonly string[], allow?: boolean): Promise<void> {
  const range = conflictRange({ start: e.start, end: e.end, ...(e.timezone ? { timezone: e.timezone } : {}) });
  if (!range || allow) return;
  const { events, timeZone } = await rawEvents(c.g, iso(range[0]), iso(range[1]));
  const taken = conflictWith(blocksOf(events, timeZone, except), range[0], range[1]);
  if (taken) throw new Refused(`${taken.title ? `"${taken.title}"` : "Another event"} already holds ${renderInZone(iso(taken.start), e.timezone ?? timeZone)} to ${renderInZone(iso(taken.end), e.timezone ?? timeZone)} on this calendar. Nothing was changed: tell the owner, and offer other times (calendar_find_times) or a deliberate double-booking (allow_conflict)`);
}

/** The instant `zone`'s wall clock reads `wall` (wall time as epoch ms in UTC); a time the zone skips lands an hour on. */
function atWall(wall: number, zone: string): number {
  const day = Math.floor(wall / 86_400_000) * 86_400_000;
  const minutes = Math.floor((wall - day) / 60_000);
  const at = wallOn(new Date(day).toISOString().slice(0, 10), minutes, zone);
  return at === undefined ? wall - offsetMs(wall, zone) : at + (wall - day - minutes * 60_000);
}

/** Moving a series shifts every occurrence's wall clock alike (Google expands it in its zone), so the next 12 weeks are checked at the instants those shifted wall times have, across daylight saving. */
async function assertSeriesFree(c: Ctx, held: GEvent, e: { start: string; end: string; timezone?: string | undefined }, allow?: boolean): Promise<void> {
  const range = conflictRange({ start: e.start, end: e.end, ...(e.timezone ? { timezone: e.timezone } : {}) });
  if (!range || allow || !held.start?.dateTime || !held.end?.dateTime) return;
  const [ds, de] = [range[0] - Date.parse(held.start.dateTime), range[1] - Date.parse(held.end.dateTime)];
  if (!ds && !de) return;
  const from = Math.max(Date.now(), Date.parse(held.start.dateTime));
  const { events, timeZone } = await rawEvents(c.g, iso(from), iso(from + 84 * 86_400_000 + Math.max(ds, de, 0)));
  const zone = e.timezone ?? held.start.timeZone ?? timeZone;
  const wall = (t: number) => t + offsetMs(t, zone);
  const [dws, dwe] = [wall(range[0]) - wall(Date.parse(held.start.dateTime)), wall(range[1]) - wall(Date.parse(held.end.dateTime))];
  const blocks = blocksOf(events, timeZone, held.id);
  for (const o of events) {
    if (o.recurringEventId !== held.id || !o.start?.dateTime || !o.end?.dateTime) continue;
    const [s, en] = [atWall(wall(Date.parse(o.start.dateTime)) + dws, zone), atWall(wall(Date.parse(o.end.dateTime)) + dwe, zone)];
    const taken = conflictWith(blocks, s, en);
    if (taken) throw new Refused(`Moving the whole series would put its ${renderInZone(iso(s), zone).slice(0, 10)} occurrence on ${taken.title ? `"${taken.title}"` : "another event"}. Nothing was changed: tell the owner, move that one occurrence instead, or allow_conflict`);
  }
}

const Create = z.object({
  title: z.string().min(1).max(500),
  start: time,
  end: time,
  attendees: guests.optional().describe("Guests; you are always on the guest list"),
  meet: z.boolean().optional(),
  description: z.string().min(1).max(SIGNED_DESCRIPTION_CHARS).optional().describe("The event's agenda or notes; when given, the agent signature is added to it by code"),
  location,
  timezone,
  recurrence,
  replaces: z.string().min(1).max(1024).optional().describe("The id of the recurring series this one replaces: the conflict check leaves that series' occurrences out, so a replacement can be created before the old series is deleted; every other event still counts as taken"),
  request_key: z.string().min(1).max(200).describe("One fixed string per booking you intend (e.g. the task id and the slot); reuse it when retrying"),
  allow_conflict: allowConflict,
  send_updates: sendUpdates,
  account,
});

const Update = z.object({
  id: z.string().min(1).max(1024),
  etag: z.string().max(200).optional().describe("The event's etag as calendar_list_events or calendar_get_event returned it"),
  allow_conflict: allowConflict,
  title: z.string().min(1).max(500).optional(),
  start: time.optional(),
  end: time.optional(),
  add_attendees: guests.optional().describe("Guests to add; you are always on the guest list"),
  remove_attendees: emails.optional(),
  description: z.string().max(SIGNED_DESCRIPTION_CHARS).optional().describe("Replaces the whole existing description (the agent signature is added by code); left out, the event's current one is kept"),
  location,
  timezone,
  recurrence,
  send_updates: sendUpdates,
  account,
});

export const calendarWrites: Record<string, Write> = {
  calendar_create_event: write(
    "Create an event on your calendar and invite attendees (Google emails them per send_updates; you are always on the guest list). description (optional) is the event's agenda or notes; when given, code appends the agent signature to it. meet: add a Google Meet link. recurrence (an RRULE and the like) makes it a recurring series; start and end are its first occurrence, and a timed series needs timezone. A time another event holds is refused (nothing is created) unless allow_conflict or replaces (the recurring series this one supersedes): for a series this checks the first occurrence, not later ones. request_key makes a retried call create one event: the same key names the same event. Reviewed before it runs. With attendees and send_updates other than none, description is required (it carries the signature).",
    Create,
    async (a, c) => {
      const id = eventIdFor("primary", a.request_key);
      // Google expands a timed series from its zone, so it takes one where a single event could do with the offset alone.
      if (a.recurrence?.length && a.start.includes("T") && !a.timezone) throw new Refused("a recurring event with a time needs timezone (an IANA zone, e.g. Asia/Dubai): Google expands the series from it");
      // Guests are emailed with the agent's own words: those words carry the signature, which goes on the description.
      if (a.attendees?.length && a.send_updates !== "none" && a.description === undefined) throw new Refused("an invitation that notifies guests needs a description (the agent signature goes on it): add one, or set send_updates to none");
      // The key names one event: one already made under it (a retry whose answer was lost) is reported, never made twice.
      const made = await c.g.get(GEvent, eventsUrl(c.g, id)).catch((err: unknown) => (err instanceof GoogleApiError && err.status === 404 ? undefined : Promise.reject(err)));
      if (made) throw new Refused(made.status === "cancelled" ? `request_key ${a.request_key} names an event that was made and then cancelled (${id}): use a new key to book again` : `this booking already exists: event ${id} was made with request_key ${a.request_key}; read it with calendar_get_event`);
      const replaced = a.replaces === undefined
        ? undefined
        : await c.g.get(GEvent, eventsUrl(c.g, a.replaces)).catch((err: unknown) => (err instanceof GoogleApiError && err.status === 404 ? undefined : Promise.reject(err)));
      if (a.replaces !== undefined && replaced === undefined) throw new Refused(`there is no event ${a.replaces} on this calendar to replace: read the series with calendar_get_event and pass its id`);
      if (replaced !== undefined && !replaced.recurrence?.length) throw new Refused(`${a.replaces} is not a repeating series: pass the series master's id in replaces, or leave replaces out`);
      await assertFree(c, a, a.replaces ? [id, a.replaces] : id, a.allow_conflict);
      const body = {
        id,
        ...eventFields(a),
        ...(a.attendees?.length ? { attendees: withOwner(a.attendees.map(guest), await c.owner()) } : {}),
        ...(a.meet ? { conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
      };
      return { requests: [request("POST", eventsUrl(c.g), { query: { sendUpdates: a.send_updates, ...(a.meet ? { conferenceDataVersion: 1 } : {}) }, body })] };
    },
  ),

  calendar_update_event: write(
    "Change an event: move it (start and end), rename it, change its description, location or recurrence, add or remove attendees (you are always on the guest list of an event that gets guests). A `description` passed replaces the whole existing one (read it first with calendar_get_event to keep it); left out, the description is not touched (and nothing is signed); when passed, code appends the agent signature to it. An id from calendar_list_events (one occurrence) changes only that occurrence, so passing a series master's id (recurringEventId, or the id calendar_get_event of the master returned) with recurrence changes the rule for the series. A new time another event holds is refused unless allow_conflict. Pass the `etag` you read the event with and the change is refused if the event changed since. Reviewed before it runs. With send_updates other than none, changing title, location or add_attendees needs a description (it carries the signature).",
    Update,
    async (a, c) => {
      const other = [a.title, a.start, a.end, a.add_attendees, a.remove_attendees, a.location, a.recurrence, a.description].some((v) => v !== undefined);
      if (!other) throw new Refused("nothing to change: pass a new title, time, description, location, recurrence or attendees");
      // A notified change to the title, location or guests is the agent's own words to guests: it must carry the signature.
      if (a.send_updates !== "none" && a.description === undefined && (a.title !== undefined || a.location !== undefined || a.add_attendees?.length)) throw new Refused("a change to the title, location or guests that notifies guests needs a description (the agent signature goes on it): add one, or set send_updates to none");
      const body = eventFields(a);
      const held = await c.g.get(GEvent, eventsUrl(c.g, a.id));
      if (a.etag && held.etag && a.etag !== held.etag) throw new Refused(CHANGED);
      // Only the organizer, or anyone where the organizer allows it, changes an event.
      if (!ownerCanModify(held)) throw new Refused(`This event is organized by ${held.organizer?.email ?? "someone else"}, and guests may not modify it, so it can't be moved or edited from here. Nothing was changed: ask the organizer to change it, or propose the times to them`);
      // Turning a timed event into a series: Google expands it from a zone, so start and end go out zoned, built from the held times.
      if (a.recurrence?.length && !held.recurrence?.length) {
        const [s0, e0] = [a.start ?? held.start?.dateTime, a.end ?? held.end?.dateTime];
        if (s0?.includes("T") && e0?.includes("T")) {
          const zone = a.timezone ?? held.start?.timeZone ?? held.end?.timeZone;
          if (!zone) throw new Refused("this event has no time zone on record: to make it a series pass timezone (an IANA zone, e.g. Asia/Dubai), or start and end with timezone");
          body.start = when(s0, zone);
          body.end = when(e0, zone);
        }
      }
      // A partial time change is checked as the whole interval it makes with the event's other boundary.
      const [start, end] = [a.start ?? held.start?.dateTime, a.end ?? held.end?.dateTime];
      if ((a.start || a.end) && start && end) {
        await assertFree(c, { start, end, timezone: a.timezone }, held.id, a.allow_conflict);
        if (held.recurrence?.length && a.recurrence?.length !== 0) await assertSeriesFree(c, held, { start, end, timezone: a.timezone }, a.allow_conflict);
      }
      if (a.add_attendees?.length || a.remove_attendees?.length) {
        // Google left some attendees out of the event it returned (a large event): a PATCH of the list would drop them.
        if (held.attendeesOmitted) throw new Refused("Google didn't return this event's full guest list, so attendees can't be changed safely here");
        const gone = new Set((a.remove_attendees ?? []).map((x) => x.toLowerCase()));
        const kept = (held.attendees ?? []).filter((x) => !gone.has(String(x.email).toLowerCase()));
        const have = new Set(kept.map((x) => String(x.email).toLowerCase()));
        const added = (a.add_attendees ?? []).filter((x) => !have.has(emailOf(x).toLowerCase())).map(guest);
        // An event with no guests that gets some: the owner joins the list too.
        body.attendees = [...kept, ...(held.attendees?.length || !added.length ? added : withOwner(added, await c.owner()))];
      }
      // The change applies only to the version it was checked against: Google answers 412 when the event moved on before the send.
      return { requests: [request("PATCH", eventsUrl(c.g, a.id), { query: { sendUpdates: a.send_updates }, body, ...(held.etag ? { headers: { "if-match": held.etag } } : {}) })] };
    },
  ),

  calendar_delete_event: write(
    "Cancel or delete an event: one you organise is cancelled for every attendee (Google tells them per send_updates); one you were invited to leaves your calendar (to say no, use calendar_respond). Reviewed before it runs.",
    z.object({ id: z.string().min(1).max(1024), send_updates: sendUpdates, account }),
    async (a, c) => ({ requests: [request("DELETE", eventsUrl(c.g, a.id), { query: { sendUpdates: a.send_updates } })] }),
  ),

  calendar_respond: write(
    "Answer an invite as you: accepted, declined or tentative (the organiser sees the answer; a note to them is an email). Reviewed before it runs.",
    z.object({ id: z.string().min(1).max(1024), response: z.enum(["accepted", "declined", "tentative"]), account }),
    async (a, c) => {
      const self = ((await c.g.get(GEvent, eventsUrl(c.g, a.id))).attendees ?? []).find((x) => x.self);
      if (!self) throw new Refused("you aren't an attendee of this event (an event you organise needs no answer)");
      // Only the owner's own entry, marked as a partial list, so no other guest is touched.
      return { requests: [request("PATCH", eventsUrl(c.g, a.id), { body: { attendees: [{ ...self, responseStatus: a.response }], attendeesOmitted: true } })] };
    },
  ),
};

// The two calendar changes a module makes by itself (manifest `tools.gated`): the gate is what their arguments can say. Each
// emails nobody, and can touch one guest of one event, or make one short call starting now.
calendarWrites.calendar_set_guest = write(
  "Put one guest on an event, or take them off (present), emailing nobody and changing nothing else. A series master's id changes the whole series. Refused where the owner may not edit the event. Reviewed before it runs.",
  z.strictObject({ id: z.string().min(1).max(1024), email: z.email().max(320), present: z.boolean(), account }),
  (a, c) => calendarWrites.calendar_update_event!.plan({ id: a.id, account: a.account, send_updates: "none", ...(a.present ? { add_attendees: [a.email] } : { remove_attendees: [a.email] }) }, c),
);
calendarWrites.calendar_create_call = write(
  "Make a short Google Meet call starting now on the owner's calendar with one guest, emailing nobody. request_key makes a retried call create one event. Reviewed before it runs.",
  z.strictObject({ title: z.string().trim().min(1).max(120), minutes: z.number().int().min(5).max(60), guest: z.email().max(320), request_key: z.string().min(8).max(100), account }),
  (a, c) => {
    const start = Date.now();
    return calendarWrites.calendar_create_event!.plan({ title: a.title, start: iso(start), end: iso(start + a.minutes * 60_000), attendees: [a.guest], meet: true, send_updates: "none", allow_conflict: true, request_key: a.request_key, account: a.account }, c);
  },
);
