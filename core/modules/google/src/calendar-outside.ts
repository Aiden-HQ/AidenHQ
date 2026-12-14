import { DAY_MS, z, type Outside } from "@aidenhq/core-sdk";
import { GoogleApiError, Refused, request } from "./client.ts";
import { eventIdFor, eventsUrl, GEvent, rawEvents } from "./events.ts";
import { findTimes, type FindTimesArgs } from "./find-times.ts";
import { read, write, type Ctx, type Read, type Write } from "./tool.ts";

// The owner's calendar as a service to other people (Aria's `scheduling` offer). Each tool answers only a call the kernel
// made for someone other than the owner (`ctx.call.outside`, host-derived), and everything it reaches is bounded here, in
// code: the owner's working hours, a short horizon, a few slots that say nothing about the owner's events, a booking whose
// attendees are only the asker (by their verified email) and the owner, one outstanding booking per asker, and changes only
// to a booking that asker made.

/** Bookable: weekdays, 09:00-18:00 on the owner's calendar clock, at least this far ahead, at most this far out. */
const HOURS: [string, string][] = [["09:00", "18:00"]];
const NOTICE_HOURS = 2;
const HORIZON_DAYS = 14;
const MAX_SLOTS = 10;
const DURATIONS = [15, 30, 45, 60, 90] as const;
const DESCRIPTION_CHARS = 1_000;
/** The private marks a booking carries on the owner's calendar: it is a service booking, and whose. */
const MARK = "aidenhq_booking";
const WHO = "aidenhq_principal";
/** The asker's booking number (0, 1, ...): each booking's event id is made from it, so two booked at once name the same event. */
const SEQ = "aidenhq_seq";

const OUTSIDE_ONLY = "This tool answers a person the owner's agent serves, and this call serves no one. Use the owner's own calendar tools instead";
const asker = (o: Outside) => `${o.principal.subject.issuer}:${o.principal.subject.id}`;
function outsideOf(c: Ctx): Outside {
  const o = c.ctx.call.outside;
  if (!o) throw new Refused(OUTSIDE_ONLY);
  return o;
}
// The asker's email, as the identity source verified it: never an argument.
function emailOf(o: Outside): string {
  const email = z.email().safeParse(o.principal.email);
  if (!email.success) throw new Refused("no_verified_email: this person's email isn't verified by the workspace's identity source, so no invitation can be sent to them. Offer them times instead");
  return email.data;
}

const weekdays = { mon: HOURS, tue: HOURS, wed: HOURS, thu: HOURS, fri: HOURS, sat: [], sun: [] } satisfies FindTimesArgs["working_hours"];
const duration = z.number().int().refine((m) => DURATIONS.some((d) => d === m), `one of ${DURATIONS.join(", ")}`).describe(`Minutes: one of ${DURATIONS.join(", ")}`);
const instant = z.iso.datetime({ offset: true }).describe("ISO-8601 date-time with offset, as calendar_available_slots answered it");

// Every event on the calendar's own clock: the working hours offered are the calendar zone's, never a trip's or a stay's (an
// event's own zone is only what findTimes reads the owner's whereabouts from; its instants stay as they are).
const onCalendarClock = (events: GEvent[]): GEvent[] => events.map((e) => ({ ...e, ...(e.start ? { start: { ...e.start, timeZone: undefined } } : {}), ...(e.end ? { end: { ...e.end, timeZone: undefined } } : {}) }));

/** The owner's open slots of `minutes` in `[from, to]`, each at most one per day, within the bookable hours. */
async function openSlots(c: Ctx, minutes: number, { from, to, now }: { from: number; to: number; now: number }): Promise<{ timezone: string; slots: { start: string; end: string }[] }> {
  const { events: held, timeZone } = await rawEvents(c.g, new Date(from - DAY_MS).toISOString(), new Date(to + DAY_MS).toISOString());
  const args: FindTimesArgs = { duration_min: minutes, window_start: new Date(from).toISOString(), window_end: new Date(to).toISOString(), required: [], working_hours: weekdays, owner_hours: "strict", min_notice_hours: NOTICE_HOURS, one_per_day: true, timezone: timeZone };
  return { timezone: timeZone, slots: findTimes(args, onCalendarClock(held), [], now, timeZone).map((s) => ({ start: s.start, end: s.end })) };
}
// A time the asker may book: one the slots for its exact span would offer, inside the horizon.
async function assertBookable(c: Ctx, { start, end }: { start: string; end: string }, { except, now }: { except?: string; now: number }): Promise<void> {
  const [s, e] = [Date.parse(start), Date.parse(end)];
  const minutes = (e - s) / 60_000;
  if (!DURATIONS.some((d) => d === minutes)) throw new Refused(`a booking lasts one of ${DURATIONS.join(", ")} minutes`);
  if (s < now + NOTICE_HOURS * 3_600_000 || e > now + HORIZON_DAYS * DAY_MS) throw new Refused(`a booking starts at least ${NOTICE_HOURS} hours from now and ends within ${HORIZON_DAYS} days`);
  const { events: held, timeZone } = await rawEvents(c.g, new Date(s - DAY_MS).toISOString(), new Date(e + DAY_MS).toISOString());
  const args: FindTimesArgs = { duration_min: minutes, window_start: start, window_end: end, required: [], working_hours: weekdays, owner_hours: "strict", min_notice_hours: NOTICE_HOURS, timezone: timeZone, ...(except ? { movable_event_ids: [except] } : {}) };
  if (!findTimes(args, onCalendarClock(held), [], now, timeZone).some((x) => Date.parse(x.start) === s)) throw new Refused("that time isn't open on the owner's calendar: offer the times calendar_available_slots answers");
}

const MarkedEvent = GEvent.extend({ extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).loose().optional() });
const Marked = z.object({ items: z.array(MarkedEvent).optional(), nextPageToken: z.string().optional() }).loose();
// Every booking the asker made that Google still holds, cancelled ones too, by their private mark, every page.
async function bookingsOf(c: Ctx, who: string) {
  const out: z.infer<typeof MarkedEvent>[] = [];
  let pageToken: string | undefined;
  do {
    const page = await c.g.get(Marked, eventsUrl(c.g), { privateExtendedProperty: `${WHO}=${who}`, showDeleted: true, maxResults: 2500, ...(pageToken ? { pageToken } : {}) });
    out.push(...(page.items ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}
// The asker's next booking number: one past the highest Google still holds (and never below how many it holds), so a purged old
// booking never brings a used number back.
const nextSeq = (all: z.infer<typeof MarkedEvent>[]) => all.reduce((n, e) => Math.max(n, (z.coerce.number().int().min(0).safeParse(e.extendedProperties?.private?.[SEQ]).data ?? -1) + 1), all.length);

// A new booking still fits right before it is sent: the asker holds none ahead, and the time is still open.
async function checkBook(c: Ctx, a: { start: string; end: string }, o: Outside, now: number) {
  const all = await bookingsOf(c, asker(o));
  if (all.some((e) => e.status !== "cancelled" && Date.parse(e.end?.dateTime ?? "") > now)) throw new Refused("this person already has a meeting booked with the owner: move or cancel it with calendar_change_own_booking");
  await assertBookable(c, a, { now });
  return all;
}
// The booking a change acts on, still the asker's own and as it was booked; a move's new time still open.
async function checkChange(c: Ctx, a: z.infer<typeof Change>, o: Outside, now: number) {
  const held = await c.g.get(MarkedEvent, eventsUrl(c.g, a.id)).catch((err: unknown) => (err instanceof GoogleApiError && err.status === 404 ? undefined : Promise.reject(err)));
  const marks = held?.extendedProperties?.private ?? {};
  if (!held || held.status === "cancelled" || marks[MARK] !== "1" || marks[WHO] !== asker(o)) throw new Refused("not_own_booking: that isn't a meeting this person booked with the owner");
  // Still the meeting it was booked as: the owner's own, one time, between the owner and this person only.
  const owner = (await c.owner()).toLowerCase();
  const people = (held.attendees ?? []).map((x) => String(x.email ?? "").toLowerCase());
  const mine = emailOf(o).toLowerCase();
  if (held.recurrence?.length || held.recurringEventId || (held.organizer && held.organizer.self !== true) || !people.includes(mine) || people.some((p) => p !== owner && p !== mine)) {
    throw new Refused("not_own_booking: that meeting has changed since it was booked; the owner handles it now");
  }
  const start = held.start?.dateTime;
  if (!start || Date.parse(start) <= now) throw new Refused("that meeting has already started or passed");
  if (a.transition === "move") await assertBookable(c, a, { except: held.id, now });
  return held;
}

const Slots = z.strictObject({ duration_min: duration, days: z.number().int().min(1).max(HORIZON_DAYS).optional().describe(`How many days ahead to look; at most ${HORIZON_DAYS}, default 7`) });
const Book = z.strictObject({
  start: instant,
  end: instant,
  title: z.string().trim().min(1).max(120).describe("The meeting's name, as the person would put it"),
  // Room for the agent signature code appends before the plan reads it back.
  description: z.string().trim().min(1).max(DESCRIPTION_CHARS + 1_000).describe("What the meeting is for, in a sentence or two; the agent signature is added by code"),
});
const Change = z.discriminatedUnion("transition", [
  z.strictObject({ transition: z.literal("move"), id: z.string().min(1).max(1024), start: instant, end: instant }),
  z.strictObject({ transition: z.literal("cancel"), id: z.string().min(1).max(1024) }),
]);

export const outsideReads: Record<string, Read> = {
  calendar_available_slots: read(
    `Times the owner is free to meet the person you are helping: at most one per weekday in the owner's working hours, from ${NOTICE_HOURS} hours ahead to ${HORIZON_DAYS} days out, at most ${MAX_SLOTS}. Each is a start and end in the owner's time zone; nothing about the owner's other events is shown.`,
    Slots,
    async (a, c) => {
      outsideOf(c);
      const now = Date.now();
      const { timezone, slots } = await openSlots(c, a.duration_min, { from: now, to: now + (a.days ?? 7) * DAY_MS, now });
      // One per day, earliest first: what a person picks from.
      const days = new Set<string>();
      const out = slots.sort((x, y) => Date.parse(x.start) - Date.parse(y.start)).filter((s) => !days.has(s.start.slice(0, 10)) && Boolean(days.add(s.start.slice(0, 10)))).slice(0, MAX_SLOTS);
      return { timezone, slots: out };
    },
  ),
};

export const outsideWrites: Record<string, Write> = {
  calendar_book_with_owner: write(
    "Book a meeting between the person you are helping and the owner, at a time calendar_available_slots offered. The invitation goes to that person's verified email and the owner, no one else. One booking ahead per person: to change it, use calendar_change_own_booking. Reviewed before it runs.",
    Book,
    async (a, c) => {
      const o = outsideOf(c);
      const email = emailOf(o);
      const who = asker(o);
      const seq = nextSeq(await checkBook(c, a, o, Date.now()));
      // The asker's next booking has one id: two bookings planned at once name the same event, and Google creates only the first.
      const id = eventIdFor("primary", `outside:${who}:${seq}`);
      const owner = await c.owner();
      const body = {
        id,
        summary: a.title,
        description: a.description,
        start: { dateTime: a.start },
        end: { dateTime: a.end },
        attendees: [{ email: owner, responseStatus: "accepted" }, { email }],
        extendedProperties: { private: { [MARK]: "1", [WHO]: who, [SEQ]: String(seq) } },
      };
      return { requests: [request("POST", eventsUrl(c.g), { query: { sendUpdates: "all" }, body })] };
    },
    // Right before the send (`recheck`), after review: the asker still holds no booking ahead and the time is still open.
    async (a, c, recheck) => {
      if (recheck) await checkBook(c, a, outsideOf(c), Date.now());
      return a;
    },
  ),
  calendar_change_own_booking: write(
    "Move (`transition: move`, to a time calendar_available_slots offered) or cancel (`transition: cancel`) a meeting the person you are helping booked with the owner through you. Only their own booking, by its id. Reviewed before it runs.",
    Change,
    async (a, c) => {
      const held = await checkChange(c, a, outsideOf(c), Date.now());
      // The change applies only to the version checked here: Google answers 412 when the event moved on before the send.
      const ifMatch = held.etag ? { headers: { "if-match": held.etag } } : {};
      if (a.transition === "cancel") return { requests: [request("DELETE", eventsUrl(c.g, a.id), { query: { sendUpdates: "all" }, ...ifMatch })] };
      return { requests: [request("PATCH", eventsUrl(c.g, a.id), { query: { sendUpdates: "all" }, body: { start: { dateTime: a.start }, end: { dateTime: a.end } }, ...ifMatch })] };
    },
    // Right before the send (`recheck`), after review: still the asker's own booking as booked, and a move's time still open.
    async (a, c, recheck) => {
      if (recheck) await checkChange(c, a, outsideOf(c), Date.now());
      return a;
    },
  ),
};
