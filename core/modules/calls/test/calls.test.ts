// The calls add-on on the real module host and Postgres, beside Meeting notes, over a fake meeting service that keeps the contract
// (meet.ts) and a stub calendar. Calendar times are set around now; the pass runs on a tick event, as the schedule raises it.
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { append } from "../../../src/events/index.ts";
import { answerQuestion } from "../../../src/notify/index.ts";
import { AgentId } from "../../../src/kinds/index.ts";
import type { AttemptCtx } from "../../../src/work/index.ts";
import { drainModule, type HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleWorld, saveSetting } from "../../../test/module-world.ts";
import { until } from "../../../test/until.ts";
import { EXTRACTION } from "../../meetings/test/meetings-kit.ts";
import { AIDEN, calendar as put, event, GOOGLE, inMinutes, type Event } from "./kit.ts";
import { fakeMeet } from "./meet.ts";

setDefaultTimeout(60_000);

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
  await sql("delete from core.owner_questions");
  await sql("update mod_calls.control set paused = false, refusals = 0, signed_out_told = false");
  meet.reset();
});

const calendar = (e: Event, later?: Parameters<typeof put>[2]) => put(h, e, later);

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
  expect(meet.joins[0]?.notice).toBe(`Hi, I'm Aiden, Sam Owner's AI assistant. I'm taking notes. Say my name to ask me something, or "Aiden, leave" and I'll go.`);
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
  const since = await head();
  await calendar(event("evt-second", 0, 30, "xyz-abcd-efg"));
  await tick();
  // The first is still running, so the second waits, and queuing it asks nothing of the owner.
  expect([meet.joins.length, meet.left.length]).toEqual([1, 0]);
  expect(await alerts(since)).toEqual([]);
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

test("a service that restarts mid-call is asked back in, with what was heard so far kept", async () => {
  await calendar(event("evt-broke", 0, 30));
  await tick();
  meet.happens({ type: "state", state: "in_call" });
  meet.say(1, "Dana Example", "The checklist is");
  meet.say(1, "Dana Example", "The checklist is ready.");
  meet.say(2, "Dana Example", "Half a sen", false);
  meet.types("m1", "Lee", "Link is in the doc");
  await until("the lines", async () => (await sql("select 1 from mod_calls.lines")).length === 2);
  const since = await head();
  meet.restart();
  await until("the break to be noticed", async () => (await rows()).some((r) => r.phase === "rejoining"));
  await settle();
  expect(meet.joins.length).toBe(2);
  expect(meet.joins.map((j) => [j.id, j.again])).toEqual([[meet.joins[0]?.id, undefined], [meet.joins[0]?.id, true]]);
  await tick();
  expect([meet.joins.length, await alerts(since)]).toEqual([2, []]);
  expect((await sql("select key, person, chat, text from mod_calls.lines order by seq"))).toEqual([
    { key: "caption:1", person: "Dana Example", chat: false, text: "The checklist is ready." },
    { key: "chat:m1", person: "Lee", chat: true, text: "Link is in the doc" },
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

test("stopped by a check, the owner opens its browser on that call, does it, and it joins again", async () => {
  await calendar(event("evt-check", 0, 30));
  await tick();
  const since = await head();
  meet.happens({ type: "state", state: "idle", reason: "bot_check" });
  await outcome("evt-check", "bot_check");
  await tick();
  expect((await alerts(since)).join()).toContain("Ask the host to let me in, or [open my screen](#/agents/m/calls)");
  expect((await press("calls_signin", { check: true })).kind).toBe("ok");
  expect(meet.opened).toBe("https://meet.google.com/abc-defg-hij");
  expect((await press("calls_signin_done")).kind).toBe("ok");
  await settle();
  await until("the call again", async () => meet.joins.length === 2);
  expect(meet.joins[1]?.id).toBe(meet.joins[0]!.id);
});

test("two links pasted at once make one call, and an address nobody knows any more is forgotten", async () => {
  await tick();
  expect((await sql("select address from mod_calls.control"))[0]?.address).toBe("aiden@example.test");
  meet.address = undefined;
  await Promise.all(["abc-defg-hij", "xyz-abcd-efg"].map((code) => press("calls_join", { url: `https://meet.google.com/${code}` })));
  await settle();
  await tick();
  expect(meet.joins.length).toBe(1);
  expect((await rows()).filter((r) => r.state !== "done").length).toBe(1);
  expect((await sql("select address from mod_calls.control"))[0]?.address).toBeNull();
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
  const recap = await until("the recap", async () => {
    h.clock.offsetMs += 120_000;
    await h.core.sources?.due();
    await drainModule(h, "meetings");
    await drainModule(h, "calls");
    return (await sql("select recap from mod_calls.calls where recap is not null"))[0]?.recap;
  }, 30_000);
  expect(String(recap)).toContain("Send the budget to finance");
  expect(String(recap)).toContain("Ship the beta on Monday");
  // Nobody left a question for the owner, so they are not written to.
  await settle();
  expect((await alerts(since)).filter((a) => a.includes("Launch review"))).toEqual([]);
});

test("on somebody else's event Aiden asks once for the series, in the owner's chat, and joins only on their word", async () => {
  const theirs = (id: string, at: number): Event => ({ ...event(id, at, at + 30), series_id: `series-${"t".repeat(300)}`, organizer: { name: "Tom", email: "tom@example.test" } });
  await calendar(theirs("evt-tom-1", 0));
  await calendar(theirs("evt-tom-2", 60 * 24 - 10));
  await tick();
  await tick();
  expect(meet.joins).toEqual([]);
  const [asked, ...more] = await sql("select id, text, quote, options from core.owner_questions where state = 'open'");
  expect([asked, more]).toMatchObject([{ text: "I've been added to this repeating call. Should I join it every time?", options: ["Join", "Don't join"] }, []]);
  expect(String(asked?.quote)).toMatch(/^Launch review evt-tom-1, \w+,? \d\d:\d\d, from Tom$/);
  await h.tx((w) => answerQuestion(w.tx, w.ws, { id: String(asked?.id), option: 0, by: { user: h.ownerId } }));
  await settle();
  expect(meet.joins.length).toBe(1);

  // Said on the Calls page instead: the question closes.
  await calendar({ ...event("evt-ann", 60, 90, "xyz-abcd-efg"), organizer: { name: "Ann", email: "ann@example.test" } });
  await tick();
  expect((await press("calls_skip", { event_id: "evt-ann" })).kind).toBe("ok");
  await settle();
  expect((await sql("select state from core.owner_questions order by created_at desc limit 1"))[0]?.state).toBe("withdrawn");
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
  // Pressed again before the call is there: the same one.
  const since = await head();
  expect((await press("calls_try")).kind).toBe("ok");
  // Joined as soon as it is on the calendar, not at the next minute.
  await until("the test call to be joined", async () => (await drainModule(h, "calls"), meet.joins.length > 0), 15_000);
  expect(meet.joins.map((j) => j.url)).toEqual(["https://meet.google.com/try-abcd-efg"]);
  expect(await alerts(since)).toEqual([]);
});
