// The calls add-on on the real module host and Postgres, beside Meeting notes, over a fake meeting service that keeps the contract
// (meet.ts) and a stub calendar. Calendar times are set around now; the pass runs on a tick event, as the schedule raises it.
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { append } from "../../../src/events/index.ts";
import { AgentId } from "../../../src/kinds/index.ts";
import type { AttemptCtx } from "../../../src/work/index.ts";
import { drainModule, type HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleWorld, saveSetting, type Stub } from "../../../test/module-world.ts";
import { until } from "../../../test/until.ts";
import { EXTRACTION } from "../../meetings/test/meetings-kit.ts";
import { fakeMeet } from "./meet.ts";

setDefaultTimeout(60_000);

const AIDEN = "aiden@example.test";
const DRIVE_TEXT = "Launch review transcript.\nSam Owner: I will send the budget to finance by Friday.";

// `later` is what the event has become by the time it is read again (moved, cancelled).
const GOOGLE: Stub = {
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

let h: HostWorld;
let nora: AgentId;
/** What Nora's runs do, while a test has something for her. */
let script: ((a: AttemptCtx) => Promise<void>) | undefined;
const meet = fakeMeet();
beforeAll(async () => {
  // As the owner has it after turning it on.
  h = await moduleWorld({ module: "calls", edit: { "manifest.yaml": (t) => t.replace("opt_in: true\n", "") }, real: ["meetings", "tasks"], stubs: { google: GOOGLE, "chief-of-staff": CHIEF_OF_STAFF }, serviceUrl: () => meet.url });
  h.vault.put("calls_meet_token", meet.credential);
  nora = AgentId.parse((await h.q("select id from core.agents where workspace_id = $1 and key = 'meetings'", [h.ws]))[0]?.id);
  h.bodies.set(nora, async (a) => {
    await script?.(a);
    return {};
  });
  await saveSetting(h, "owner_name", "Sam Owner");
}, 90_000);
afterAll(async () => {
  await h?.close();
  await meet.close();
}, 30_000);

const sql = async (text: string, params: unknown[] = []) => (await h.db.owner.pool.query(text, params)).rows;
beforeEach(async () => {
  await sql("delete from mod_google.calendar_events");
  for (const table of ["calls", "wanted", "upcoming"]) await sql(`delete from mod_calls.${table}`);
  await sql("update mod_calls.control set paused = false, refusals = 0, signed_out_told = false");
  meet.reset();
});

const MINUTE = 60_000;
const inMinutes = (n: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + n * MINUTE).toISOString();
type Event = { id: string; title: string; start: string; end: string; meet_link: string; attendees: { email: string; name?: string; self?: boolean }[]; attachments: unknown[]; series_id?: string; organizer?: { name?: string; email: string; self?: boolean }; owner_can_modify?: boolean };
const event = (id: string, from: number, to: number, code = "abc-defg-hij"): Event => ({
  id,
  title: `Launch review ${id}`,
  start: inMinutes(from),
  end: inMinutes(to),
  meet_link: `https://meet.google.com/${code}`,
  attendees: [{ email: "owner@example.test", self: true }, { email: AIDEN }],
  attachments: [],
});
const calendar = (e: Event, later?: Partial<Event> & { status?: string }) =>
  sql("insert into mod_google.calendar_events (id, event, later, title) values ($1, $2, $3, $4) on conflict (id) do update set event = excluded.event, later = excluded.later", [e.id, JSON.stringify(e), later ? JSON.stringify({ ...e, ...later }) : null, `${e.title} (${e.start.slice(0, 10)} ${e.start.slice(11, 16)} UTC) - Transcript`]);

/** The minute tick, and everything it leads to. */
async function tick() {
  await drainModule(h, "calls");
  await h.tx((w) => append(w.tx, w.ws, { source: "calls", sourceId: `tick:${randomUUID()}`, kind: "calls.tick", actor: { kind: "system" }, body: { name: "minute", slot: "1" } }));
  await drainModule(h, "calls");
}
type Row = { id: string; event_id: string | null; state: string; phase: string | null; outcome: string | null };
const rows = async (): Promise<Row[]> => (await sql("select id, event_id, state, phase, outcome from mod_calls.calls order by starts_at, created_at")) as Row[];
const outcome = (id: string, want: string) => until(`the call to end as ${want}`, async () => (await rows()).find((r) => r.event_id === id && r.outcome === want), 30_000);
const alerts = async (since: string) => (await sql("select body::text as body from events.log where kind = 'notice.owner' and position > $1", [since])).map((r) => String(r.body));
const head = async () => String((await sql("select coalesce(max(position), 0) as p from events.log"))[0]?.p);
const press = (tool: string, args: Record<string, unknown> = {}) => h.core.writes.ownerWrite(h.ws, { connection: "calls", tool, args, user: h.ownerId, key: `page:calls:${tool}:${randomUUID()}` });
const guests = async (id: string) => ((await sql("select event from mod_google.calendar_events where id = $1", [id]))[0]?.event as Event).attendees.map((g) => g.email); // as: the stand-in's own row
/** The pass a press on the page asks for, then what it leads to. */
const settle = async () => {
  await drainModule(h, "calls");
  await tick();
};

test("joins a call that invites Aiden as it starts, saying who it is, and no other", async () => {
  await calendar(event("evt-later", 30, 60));
  await calendar({ ...event("evt-uninvited", 0, 30), attendees: [{ email: "owner@example.test" }] });
  await tick();
  expect(meet.joins).toEqual([]);
  await calendar(event("evt-now", 0, 30));
  await tick();
  await tick();
  expect(meet.joins.map((j) => [j.url, j.name])).toEqual([["https://meet.google.com/abc-defg-hij", "Aiden"]]);
  expect(meet.joins[0]?.notice).toBe(`Hi, I'm Aiden, Sam Owner's AI assistant. I'm taking notes. Type "Aiden, leave" and I'll go.`);
});

test("a call moved or cancelled since it was listed is not joined", async () => {
  await calendar(event("evt-moved", 0, 30), { start: inMinutes(120), end: inMinutes(150) });
  await calendar(event("evt-cancelled", 0, 30, "xyz-abcd-efg"), { status: "cancelled" });
  await tick();
  expect(meet.joins).toEqual([]);
  expect(await rows()).toEqual([]);
});

test("the link is the one the calendar holds as Aiden joins", async () => {
  await calendar(event("evt-relinked", 0, 30), { meet_link: "https://meet.google.com/new-link-abc" });
  await tick();
  expect(meet.joins.map((j) => j.url)).toEqual(["https://meet.google.com/new-link-abc"]);
});

test("a start missed by downtime is not joined late", async () => {
  await calendar(event("evt-late", -20, 30));
  await tick();
  expect(meet.joins).toEqual([]);
  expect((await rows()).map((r) => [r.state, r.outcome])).toEqual([["done", "missed"]]);
});

test("one call at a time: Aiden stays past the end until the next is due, then leaves for it", async () => {
  const first = event("evt-first", -4, 20);
  await calendar(first);
  await tick();
  await calendar(event("evt-second", 0, 30, "xyz-abcd-efg"));
  await tick();
  // The first is still running, so the second waits.
  expect([meet.joins.length, meet.left.length]).toEqual([1, 0]);
  await calendar({ ...first, end: inMinutes(-1) });
  await tick();
  expect(meet.left).toEqual([meet.joins[0]?.id ?? ""]);
  await outcome("evt-first", "left");
  await tick();
  expect(meet.joins.map((j) => j.url)).toEqual(["https://meet.google.com/abc-defg-hij", "https://meet.google.com/xyz-abcd-efg"]);
});

test("asked to leave in the call, or from the page, Aiden never joins that call again", async () => {
  await calendar(event("evt-asked", 0, 30));
  await tick();
  meet.happens({ type: "state", state: "idle", reason: "asked_to_leave" });
  await outcome("evt-asked", "asked_to_leave");
  await tick();
  expect(meet.joins.length).toBe(1);

  await calendar(event("evt-page", 0, 30, "xyz-abcd-efg"));
  await tick();
  // The service can't be told at once; the next pass tells it.
  meet.deaf = 1;
  expect((await press("calls_leave")).kind).toBe("ok");
  await tick();
  expect([meet.joins.length, meet.left.length]).toEqual([2, 1]);
});

test("a service that restarts mid-call ends it: the partial transcript is kept, the owner is told once, and it is not rejoined", async () => {
  await calendar(event("evt-broke", 0, 30));
  await tick();
  meet.happens({ type: "state", state: "in_call" });
  meet.say(1, "Dana Example", "The checklist is");
  meet.happens({ type: "caption", line: 1, person: { name: "Dana Example", ref: "device-7" }, text: "The checklist is ready.", final: true });
  meet.say(2, "Dana Example", "Half a sen", false);
  meet.say(3, "Lee", "Aiden, pause notes");
  meet.say(4, "Lee", "This part stays off the record.");
  meet.happens({ type: "chat", message: "m0", person: { name: "Lee" }, text: "aiden resume notes" });
  meet.happens({ type: "people", people: [{ name: "Sam Owner" }] });
  meet.happens({ type: "people", people: null });
  meet.happens({ type: "chat", message: "m1", person: { name: "Lee" }, text: "Link is in the doc" });
  await until("the lines", async () => (await sql("select 1 from mod_calls.lines")).length === 2);
  await until("the two answers in the chat", async () => meet.chats.length === 2);
  expect(meet.chats.map((c) => c.text)).toEqual([`Notes are paused. Say "Aiden, resume notes" when you want them again.`, "I'm taking notes again."]);
  expect((await sql("select people from mod_calls.calls"))[0]?.people).toBeNull();
  const since = await head();
  meet.restart();
  await outcome("evt-broke", "broke");
  await tick();
  await tick();
  expect(meet.joins.length).toBe(1);
  expect((await alerts(since)).filter((a) => a.includes("broke off")).length).toBe(1);
  expect((await sql("select key, person, ref, chat, text from mod_calls.lines order by seq"))).toEqual([
    { key: "caption:1", person: "Dana Example", ref: "device-7", chat: false, text: "The checklist is ready." },
    { key: "chat:m1", person: "Lee", ref: null, chat: true, text: "Link is in the doc" },
  ]);
});

test("two refusals in a row stop it joining until the owner resumes", async () => {
  const since = await head();
  for (const [id, code, reason] of [["evt-r1", "abc-defg-hij", "refused"], ["evt-r2", "xyz-abcd-efg", "not_admitted"]] as const) {
    await calendar(event(id, 0, 30, code));
    await tick();
    meet.happens({ type: "state", state: "idle", reason });
    await outcome(id, reason);
    await tick();
  }
  await calendar(event("evt-r3", 0, 30, "qrs-tuvw-xyz"));
  await tick();
  expect(meet.joins.length).toBe(2);
  expect((await alerts(since)).filter((a) => a.includes("stopped joining")).length).toBe(1);
  expect((await press("calls_resume")).kind).toBe("ok");
  await tick();
  expect(meet.joins.length).toBe(3);
});

test("signed out, Aiden does not try; a pasted link is joined and filed under the calendar's event with that link", async () => {
  meet.signedIn = false;
  await calendar(event("evt-pasted", 40, 60));
  expect((await press("calls_join", { url: "https://example.com/abc" })).kind).not.toBe("ok");
  expect((await press("calls_join", { url: "meet me" })).kind).not.toBe("ok");
  expect((await press("calls_join", { url: "https://meet.google.com/qrs-tuvw-xyz?authuser=0" })).kind).toBe("ok");
  await tick();
  expect(meet.joins).toEqual([]);
  meet.signedIn = true;
  await tick();
  expect(meet.joins.map((j) => j.url)).toEqual(["https://meet.google.com/qrs-tuvw-xyz"]);
});

test("a finished call becomes the meeting's source, matched by the event it joined, and Google's transcript joins the same meeting", async () => {
  const e = event("evt-notes", 0, 30);
  await calendar(e);
  await tick();
  meet.say(1, "Sam Owner", "I will send the budget to finance by Friday.");
  meet.happens({ type: "state", state: "idle", reason: "ended" });
  await outcome("evt-notes", "ended");
  await tick();
  await drainModule(h, "meetings");
  const mine = await sql("select s.status, s.content, l.meeting_id from mod_meetings.sources s join mod_meetings.meeting_sources l on l.source_id = s.id where l.meeting_id = 'evt-notes'");
  expect(mine).toEqual([{ status: "matched", content: "Sam Owner: I will send the budget to finance by Friday.", meeting_id: "evt-notes" }]);
  await tick();
  await drainModule(h, "meetings");
  expect((await sql("select 1 from mod_meetings.meeting_sources where meeting_id = 'evt-notes'")).length).toBe(1);

  const since = await head();
  const [own] = await sql("select source_id as id from mod_meetings.meeting_sources where meeting_id = 'evt-notes'");
  let out: unknown[] | undefined;
  const task = Promise.withResolvers<string>();
  script = async (a) => {
    if (a.task !== (await task.promise) || out) return;
    const call = async (tool: string, args: unknown) => {
      const r = await a.tool(`${tool}:${randomUUID()}`, { connection: "meetings", tool, args });
      if (r.kind !== "ok") throw new Error(JSON.stringify(r));
      return (typeof r.result === "string" ? JSON.parse(r.result) : r.result) as Record<string, unknown>;
    };
    const theirs = await call("source_register_drive_document", { file_id: "doc-1" });
    const matched = await call("meeting_match", { source_id: theirs.source_id, calendar_status: "ok", events: [{ id: e.id, title: e.title, start: e.start, end: e.end, attendees: e.attendees, attachments: [] }] });
    await call("meeting_publish", { source_id: own?.id, extraction: EXTRACTION });
    out = [matched.status, matched.event_id];
  };
  task.resolve(await h.task(nora));
  expect(await until("Nora's match", async () => out, 30_000)).toEqual(["matched", "evt-notes"]);
  const told = await until("the after-call message", async () => {
    h.clock.offsetMs += 120_000;
    await h.core.sources?.due();
    await drainModule(h, "meetings");
    await drainModule(h, "calls");
    const got = (await alerts(since)).filter((a) => a.includes("Notes from"));
    return got.length > 0 && got;
  }, 30_000);
  expect(told.length).toBe(1);
  expect(told[0]).toContain("Send the budget to finance");
  expect(String((await sql("select recap from mod_calls.calls"))[0]?.recap)).toContain("Ship the beta on Monday");
});

test("on somebody else's event Aiden asks once for the series, and joins only on the owner's word", async () => {
  const theirs = (id: string, at: number): Event => ({ ...event(id, at, at + 30), series_id: "series-tom", organizer: { name: "Tom", email: "tom@example.test" } });
  await calendar(theirs("evt-tom-1", 0));
  await calendar(theirs("evt-tom-2", 60 * 24));
  const since = await head();
  await tick();
  await tick();
  expect(meet.joins).toEqual([]);
  expect((await alerts(since)).filter((a) => a.includes("Should I join?")).length).toBe(1);
  expect((await press("calls_join", { event_id: "evt-tom-1", every: true })).kind).toBe("ok");
  await settle();
  expect(meet.joins.length).toBe(1);
});

test("the owner's own event is joined once they ask: Aiden is added as a guest, or joins by the link where nobody may add one", async () => {
  const plain = (id: string, from: number, code: string): Event => ({ ...event(id, from, from + 30, code), attendees: [{ email: "owner@example.test", self: true }] });
  await calendar(plain("evt-mine", 60, "abc-defg-hij"));
  await calendar({ ...plain("evt-locked", 0, "xyz-abcd-efg"), organizer: { email: "tom@example.test" }, owner_can_modify: false });
  await tick();
  expect((await press("calls_join", { event_id: "evt-mine" })).kind).toBe("ok");
  await settle();
  expect(await guests("evt-mine")).toContain(AIDEN);
  // Undone before it starts: off the guest list again.
  expect((await press("calls_skip", { event_id: "evt-mine" })).kind).toBe("ok");
  await settle();
  expect(await guests("evt-mine")).not.toContain(AIDEN);
  expect((await press("calls_join", { event_id: "evt-locked" })).kind).toBe("ok");
  await settle();
  expect(await guests("evt-locked")).not.toContain(AIDEN);
  expect(meet.joins.map((j) => j.url)).toEqual(["https://meet.google.com/xyz-abcd-efg"]);
});

test("asked into a running call while in another, Aiden says so; a guest it could not add is said once", async () => {
  await calendar(event("evt-busy", -1, 30));
  await tick();
  const plain = (id: string, from: number, code: string): Event => ({ ...event(id, from, from + 30, code), attendees: [{ email: "owner@example.test", self: true }] });
  await calendar(plain("evt-second-mine", -1, "xyz-abcd-efg"));
  await calendar({ ...plain("evt-refused", 60, "qrs-tuvw-xyz"), locked: true } as Event); // as: a flag only the stand-in reads
  await tick();
  expect((await press("calls_join", { event_id: "evt-second-mine" })).kind).not.toBe("ok");
  expect(await guests("evt-second-mine")).not.toContain(AIDEN);
  const since = await head();
  expect((await press("calls_join", { event_id: "evt-refused" })).kind).toBe("ok");
  const said = await until("the word about the guest list", async () => {
    await drainModule(h, "calls");
    const got = (await alerts(since)).filter((a) => a.includes("couldn't add myself"));
    return got.length > 0 && got;
  }, 30_000);
  expect(said.length).toBe(1);
});

test("Try a call makes a short call with Aiden on the calendar and joins it", async () => {
  await tick();
  expect((await press("calls_try")).kind).toBe("ok");
  await settle();
  await tick();
  expect(meet.joins.map((j) => j.url)).toEqual(["https://meet.google.com/try-abcd-efg"]);
});
