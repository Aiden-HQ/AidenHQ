// What the calls add-on's flows share: a stub calendar and Drive (no real Google), and the events on it, timed around now.
import type { HostWorld } from "../../../test/modhost-world.ts";
import type { Stub } from "../../../test/module-world.ts";

export const AIDEN = "aiden@example.test";
const DRIVE_TEXT = "Launch review transcript.\nSam Owner: I will send the budget to finance by Friday.";

// `later` is what the event has become by the time it is read again (moved, cancelled).
export const GOOGLE: Stub = {
  manifest: `connections:
  google_workspace:
    transport: { kind: worker }
    returns: untrusted
    tools:
      read: [calendar_list_events, calendar_get_event, drive_read_file]
      destructive: [calendar_set_guest, calendar_create_call]
      review: { calendar_set_guest: none, calendar_create_call: none }
    sends:
      calendar_set_guest: { none: "a stand-in, nothing leaves" }
      calendar_create_call: { none: "a stand-in, nothing leaves" }
worker: { entry: src/main.ts }
migrations: true
`,
  migration: "create table calendar_events (id text primary key, event jsonb not null, later jsonb, title text);",
  main: `export default { tools: { google_workspace: {
  calendar_list_events: async (a, ctx) => (await ctx.db.query("select event from calendar_events")).rows.map((r) => r.event).filter((e) => Date.parse(e.end) > Date.parse(a.start) && Date.parse(e.start) < Date.parse(a.end)),
  calendar_get_event: async (a, ctx) => {
    const r = (await ctx.db.query("select coalesce(later, event) as event from calendar_events where id = $1", [a.id])).rows[0];
    if (!r) throw new Error("Google API 404: Not Found");
    return r.event;
  },
  calendar_set_guest: async (a, ctx) => {
    const r = (await ctx.db.query("select event from calendar_events where id = $1", [a.id])).rows[0];
    if (r.event.locked) throw new Error("Google API 403: Forbidden");
    const rest = r.event.attendees.filter((g) => g.email !== a.email);
    await ctx.db.query("update calendar_events set event = $2 where id = $1", [a.id, JSON.stringify({ ...r.event, attendees: a.present ? [...rest, { email: a.email }] : rest })]);
    return { id: a.id };
  },
  calendar_create_call: async (a, ctx) => {
    const event = { id: "evt-try", title: "Test call with your assistant", start: new Date().toISOString(), end: new Date(Date.now() + a.minutes * 60_000).toISOString(), meet_link: "https://meet.google.com/try-abcd-efg", attendees: [{ email: a.guest }] };
    await ctx.db.query("insert into calendar_events (id, event) values ($1, $2)", [event.id, JSON.stringify(event)]);
    return { id: event.id };
  },
  drive_read_file: async (a, ctx) => {
    const { title } = (await ctx.db.query("select title from calendar_events limit 1")).rows[0];
    return { file: { id: a.id, name: title, modifiedTime: new Date().toISOString() }, revision: "r1", text: ${JSON.stringify(DRIVE_TEXT)}, truncated: false };
  },
} } };
`,
};

const MINUTE = 60_000;
export const inMinutes = (n: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + n * MINUTE).toISOString();
export type Event = { id: string; title: string; start: string; end: string; meet_link: string; attendees: { email: string; name?: string; self?: boolean }[]; attachments: unknown[]; series_id?: string; organizer?: { name?: string; email: string; self?: boolean }; owner_can_modify?: boolean };
export const event = (id: string, from: number, to: number, code = "abc-defg-hij"): Event => ({
  id,
  title: `Launch review ${id}`,
  start: inMinutes(from),
  end: inMinutes(to),
  meet_link: `https://meet.google.com/${code}`,
  attendees: [{ email: "owner@example.test", self: true }, { email: AIDEN }],
  attachments: [],
});
export const calendar = (h: HostWorld, e: Event, later?: Partial<Event> & { status?: string }) =>
  h.db.owner.pool.query("insert into mod_google.calendar_events (id, event, later, title) values ($1, $2, $3, $4) on conflict (id) do update set event = excluded.event, later = excluded.later", [e.id, JSON.stringify(e), later ? JSON.stringify({ ...e, ...later }) : null, `${e.title} (${e.start.slice(0, 10)} ${e.start.slice(11, 16)} UTC) - Transcript`]);
