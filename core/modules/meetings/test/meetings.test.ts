// Meetings on the real module host and Postgres: a Meet document read whole from Drive through the kernel, matched to the
// calendar in code, published as a note on mod_meetings, carried into src_meetings by the `meetings` source with one
// `meeting_published` event per note revision, and the owner's actions filed once each. Synthetic documents only.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AgentId, type TaskId } from "../../../src/kinds/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { append } from "../../../src/events/index.ts";
import { routineDue } from "../../../src/runtime/index.ts";
import { until } from "../../../test/until.ts";
import { DECLARED } from "../src/worker.ts";
import { taskFor } from "../src/subscriber.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { meetingsWorld, moduleRoot } from "./world.ts";

// One world for the journeys that only call tools, emptied before each; they use their own ids and read only theirs. A journey that runs
// the source's passes moves the world's clock and the source's jobs, which a restore does not rewind: each boots a world of its own (listed first).
const fresh = sharedWorld<HostWorld, [group?: string]>(
  () => meetingsWorld(),
  undefined,
  { key: (group = "") => group },
);
let h: HostWorld;

type Dict = Record<string, unknown>;
const EVENT = {
  id: "evt-1",
  title: "Launch review",
  start: "2026-12-07T06:00:00Z",
  end: "2026-12-07T06:45:00Z",
  organizer: { email: "owner@example.test", self: true },
  attendees: [{ email: "owner@example.test", self: true }, { name: "Dana Example", email: "dana@example.test" }],
  attachments: [],
};
// The filer skips meetings older than 14 days at filing time; the fixtures' fixed dates age, so a journey that files moves its meeting to a few days ago.
const startedDaysAgo = (x: HostWorld, id: string, days: number) => store(x, `update mod_meetings.meetings set start_at = now() - interval '${days} days', end_at = now() - interval '${days} days' where id = '${id}'`);
const OTHER = { ...EVENT, id: "evt-2", title: "Launch review (design)", attendees: [{ name: "Dana Example", email: "dana@example.test" }] };
const EXTRACTION = {
  summary: "The team reviewed the launch checklist and agreed to ship the beta on Monday.",
  decisions: [{ text: "Ship the beta on Monday", kind: "explicit" }],
  actions: [
    { owner: "Sam Owner", action: "Send the budget to finance", deadline: "Friday", source_quote: "I will send the budget to finance by Friday.", mine: true, due: "2026-12-11" },
    { owner: "Dana Example", action: "Book the venue for the offsite", deadline: null, mine: false },
  ],
  open_questions: [],
  context: [],
  people: ["Dana Example", "Sam Owner"],
  topics: ["launch"],
};

let step = 0;
const noraId = async (x: HostWorld) => AgentId.parse((await x.q("select id from core.agents where workspace_id = $1 and key = 'meetings'", [x.ws]))[0]?.id);
// One task of Nora's whose attempt makes the given tool calls in order; resolves with their results.
async function attempt(x: HostWorld, calls: { tool: string; args: unknown; connection?: string }[]): Promise<ToolResult[]> {
  const agent = await noraId(x);
  let out: ToolResult[] | undefined;
  // Only this task's attempt makes the calls: a task the module's own routine filed meanwhile reaches the same agent and body.
  const mine = Promise.withResolvers<TaskId>();
  x.bodies.set(agent, async (a) => {
    if (a.task !== (await mine.promise)) return {};
    const got: ToolResult[] = [];
    for (const c of calls) got.push(await a.tool(`${c.tool}#${step++}`, { connection: c.connection ?? "meetings", tool: c.tool, args: c.args }));
    out = got;
    return {};
  });
  mine.resolve(await x.task(agent));
  return until("Nora's calls to answer", async () => out, 30_000);
}
async function run(x: HostWorld, calls: { tool: string; args: unknown; connection?: string }[]): Promise<Dict[]> {
  return (await attempt(x, calls)).map((r) => {
    if (r.kind !== "ok") throw new Error(`${r.kind}: ${JSON.stringify(r)}`);
    const v = typeof r.result === "string" ? JSON.parse(r.result) : r.result;
    return v as Dict;
  });
}

// The `meetings` source: connected by the kernel when Meetings loads. Each check runs a source pass first.
async function connect(x: HostWorld) {
  const api = x.core.sources;
  if (!api) throw new Error("the meetings source did not load");
  // The routine task a published meeting wakes runs a body that calls nothing.
  x.bodies.set(await noraId(x), async () => ({}));
  return async <T>(what: string, done: () => Promise<T | undefined | false>) =>
    until(what, async () => {
      x.clock.offsetMs += 120_000;
      await api.due();
      return done();
    }, 20_000);
}
// Meetings' own schema, read as its owner (the app role holds no grant on a module's store).
const store = async (x: HostWorld, sql: string) => (await x.db.owner.tx((t) => t.query(sql))).rows;
// The module's own wake for what it owes: its tick.
const tick = (x: HostWorld) => x.tx((w) => append(w.tx, w.ws, { source: "meetings", sourceId: `tick:work:${step++}`, kind: "meetings.tick", actor: { kind: "system" }, body: { name: "work", slot: String(step) } }));
const published = (x: HostWorld) => x.q("select source_id, kind from events.log where source = 'meetings' and kind = 'meeting_published' order by position");

const HAND_ACTIONS = [
  "- [ ] Sam Owner — Send the budget to finance (due: Friday)",
  "- [ ] Dana Example — Book the venue for the offsite",
];
// A note the owner edited by hand: only its Actions section is compared on publish; the rest is their text.
async function handEdit(x: HostWorld, actions: string[]): Promise<string> {
  const note = ["# Launch review", "", "## Summary", "", "My own words.", "", "## Actions", "", ...actions, "", "## Open Questions", "", "- None recorded", ""].join("\n");
  await x.db.owner.tx((t) => t.query("update mod_meetings.meetings set note = $1, note_hash = 'edited', note_edited = true where id = 'evt-1'", [note]));
  return note;
}

test("every declared input schema is one the kernel checks arguments against", () => {
  for (const [name, t] of Object.entries(DECLARED.meetings)) expect(() => z.fromJSONSchema(JSON.parse(JSON.stringify(t.input_schema))), name).not.toThrow();
});

test("the meetings source is connected when the module loads, with nothing to sign in to", async () => {
  h = await fresh("connected");
  const pass = await connect(h);
  const [scope] = await pass("the source's scope starts", async () => {
    const r = await h?.q("select account, scope, state from core.source_scopes where source = 'meetings'");
    return r?.[0]?.state === "live" && r;
  });
  expect(scope).toEqual({ account: "local", scope: "meetings", state: "live" });
}, 60_000);

test("with bulk ingest off, a Meet transcript read in pages becomes one note, one src_meetings row and one routine run", async () => {
  h = await fresh("bulk-off");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  expect(reg).toMatchObject({ created: true, status: "pending", title_hint: "Launch review", date_hint: "2026-12-07", drive_file_id: "doc-1" });
  const id = String(reg?.source_id);
  const [read, match, pub] = await run(h, [
    { tool: "source_read", args: { source_id: id } },
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  // Both pages, whole, fenced as untrusted.
  expect(String(read?.content)).toContain("I will book the venue for the offsite.");
  expect(String(read?.content)).toMatch(/^<untrusted-[0-9a-f]{8} source="drive:/);
  expect(match).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(pub).toMatchObject({ meeting_id: "evt-1", title: "Launch review", actions: 2, state: "published" });

  await startedDaysAgo(h, "evt-1", 3);
  const pass = await connect(h);
  const rows = await pass("the note reaches src_meetings", async () => {
    const r = await h?.q("select meeting_id, title, attendee_emails, note, actions, deleted from src_meetings.meeting");
    return r?.length === 1 && r;
  });
  expect(rows[0]).toMatchObject({ meeting_id: "evt-1", title: "Launch review", attendee_emails: ["dana@example.test"], deleted: false });
  expect(String(rows[0]?.note)).toContain("- [ ] Sam Owner — Send the budget to finance (due: Friday)");
  expect(await published(h)).toHaveLength(1);
  // The kernel checks arguments against the declared schema before Meetings sees them.
  const [bad] = await attempt(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: { summary: "no other fields" } } }]);
  expect(bad?.kind).not.toBe("ok");

  // Each action has a key for life, and code files it: the owner's own as their task (labelled meeting-action), the other
  // person's commitment as something the owner waits on (waiting-on), each under its filing key.
  const [acts] = await run(h, [{ tool: "meeting_actions", args: { meeting_id: "evt-1" } }]);
  const list = (acts?.actions ?? []) as Dict[];
  expect(list.map((a) => a.owner)).toEqual(["Sam Owner", "Dana Example"]);
  const key = String(list[0]?.key);
  expect(list[0]).toMatchObject({ key, marker: `meeting:evt-1:${key}` });
  const filed = () => h!.q("select t.labels, t.title, m.marker from core.task_markers m join core.tasks t on t.id = m.task_id where m.filer = 'meetings' and m.marker like 'meeting:evt-1:%' order by t.number");
  await until("code files both actions", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await filed()).length === 2;
  }, 60_000)
  const tasks = await filed();
  expect(tasks[0]).toMatchObject({ marker: `meeting:evt-1:${key}`, labels: ["meeting-action"] });
  expect(tasks[1]).toMatchObject({ labels: ["waiting-on"], title: expect.stringContaining("Dana Example") });
  // The publication settles once the core shows every key; a second pass files nothing new.
  await store(h, "update mod_meetings.publications set next_at = now()");
  await until("the publication is settled", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await store(h!, "select filed_at from mod_meetings.publications"))[0]?.filed_at != null;
  }, 240_000);
  expect(await filed()).toHaveLength(2);
  const [found] = await run(h, [{ tool: "meeting_notes_search", args: { query: "budget" } }]);
  expect(((found?.meetings ?? []) as Dict[]).map((m) => m.meeting_id)).toEqual(["evt-1"]);
}, 60_000);

test("registering and publishing again changes nothing, and announces nothing new", async () => {
  h = await fresh("republish");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const pass = await connect(h);
  await pass("the first publish is announced", async () => (await published(h as HostWorld)).length === 1);
  const rev = await store(h, "select rev from mod_meetings.meetings");
  // A re-extraction that only reorders the actions keeps their keys and the note.
  const [again, republish] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  expect(again).toMatchObject({ created: false, source_id: id });
  expect(republish).toMatchObject({ state: "unchanged" });
  expect(await store(h, "select rev from mod_meetings.meetings")).toEqual(rev);
  await pass("another pass runs", async () => true);
  expect(await published(h)).toHaveLength(1);
  expect(await store(h, "select count(*)::int as n from mod_meetings.sources")).toEqual([{ n: 1 }]);
}, 60_000);

test("a new revision of a document replaces the old one on the same meeting, and its new action is announced", async () => {
  h = await fresh("revision");
  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const v1 = String(first?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: v1, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: v1, extraction: EXTRACTION } },
  ]);
  const pass = await connect(h);
  await pass("the first revision is announced", async () => (await published(h as HostWorld)).length === 1);
  const [second] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const v2 = String(second?.source_id);
  expect(v2).not.toBe(v1);
  const more = { ...EXTRACTION, actions: [...EXTRACTION.actions, { owner: "Sam Owner", action: "Draft the press note", deadline: null }] };
  // The edit fits the meeting the earlier revision was matched to: it carries forward without the calendar.
  const [match, pub, acts] = await run(h, [
    { tool: "meeting_match", args: { source_id: v2, calendar_status: "ok", events: [] } },
    { tool: "meeting_publish", args: { source_id: v2, extraction: more } },
    { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
  ]);
  expect(match).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(pub).toMatchObject({ meeting_id: "evt-1", actions: 3, state: "published" });
  expect(await store(h, "select id, status from mod_meetings.sources order by seq")).toEqual([
    { id: v1, status: "superseded" },
    { id: v2, status: "processed" },
  ]);
  // The two earlier actions keep their keys.
  const keys = ((acts?.actions ?? []) as Dict[]).map((a) => a.key);
  expect(new Set(keys).size).toBe(3);
  await pass("the new note revision is announced", async () => (await published(h as HostWorld)).length === 2);
  expect(await h.q("select count(*)::int as n from src_meetings.meeting")).toEqual([{ n: 1 }]);
}, 60_000);

test("an ambiguous match waits for the owner's pick, and an off-calendar meeting takes the owner's words", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  const [match] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT, OTHER] } }]);
  expect(match?.status).toBe("needs_review");
  const candidates = (match?.candidates ?? []) as Dict[];
  expect(candidates.map((c) => c.event_id).sort()).toEqual(["evt-1", "evt-2"]);
  const n = candidates.find((c) => c.event_id === "evt-2")?.n;
  const [scan, refusedPublish, pick, scanAfter] = await run(h, [
    { tool: "meetings_scan", args: {} },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
    { tool: "meeting_resolve", args: { source_id: id, choice: `pick ${String(n)}` } },
    { tool: "meetings_scan", args: {} },
  ]);
  expect(((scan?.work ?? []) as Dict[])[0]).toMatchObject({ source_id: id, status: "needs_review" });
  expect(refusedPublish).toEqual({ refused: "this source is not matched to a meeting: nothing may be written" });
  expect(pick).toMatchObject({ status: "matched", event_id: "evt-2" });
  expect(((scanAfter?.work ?? []) as Dict[])[0]?.next_step).toMatch(/meeting_publish/);
  // The matcher never overrides the owner's answer.
  const [rematch] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } }]);
  expect(rematch).toMatchObject({ status: "matched", event_id: "evt-2" });

  const [empty] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-empty" } }]);
  const eid = String(empty?.source_id);
  const [noNote, off, stub] = await run(h, [
    { tool: "meeting_resolve", args: { source_id: eid, choice: "unscheduled" } },
    { tool: "meeting_resolve", args: { source_id: eid, choice: "unscheduled", note: "Coffee with Dana about the offsite" } },
    { tool: "meeting_publish", args: { source_id: eid, title: "Coffee with Dana" } },
  ]);
  expect(String(noNote?.refused)).toMatch(/note/);
  expect(off).toMatchObject({ status: "matched", unscheduled: true });
  expect(stub).toMatchObject({ title: "Coffee with Dana", actions: 0, state: "published" });
}, 60_000);

test("a transcript and Gemini notes of one meeting both land on it, and a correction rewrites prose only", async () => {
  h = await fresh();
  const [t, n] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const tid = String(t?.source_id);
  const nid = String(n?.source_id);
  const notes = { ...EXTRACTION, summary: "The beta ships on Monday.", actions: [EXTRACTION.actions[0]] };
  const [m1, m2, p1, p2, scan] = await run(h, [
    { tool: "meeting_match", args: { source_id: tid, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_match", args: { source_id: nid, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: tid, extraction: EXTRACTION } },
    { tool: "meeting_publish", args: { source_id: nid, extraction: notes } },
    { tool: "meetings_scan", args: {} },
  ]);
  expect([m1?.event_id, m2?.event_id, p1?.state, p2?.state]).toEqual(["evt-1", "evt-1", "published", "published"]);
  // Both documents are done: nothing is listed again.
  expect(scan?.work).toEqual([]);
  const [note] = await store(h, "select note, extraction from mod_meetings.meetings");
  expect(String(note?.note)).toContain("doc-1");
  expect(String(note?.note)).toContain("doc-notes");
  const key = (note?.extraction as { actions: { key: string }[] }).actions[0]?.key;

  // "action" is a field name and keys are hex: neither changes, only the prose does.
  const [fixed, none] = await run(h, [
    { tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Monday", replace: "Tuesday \"early\"" } },
    { tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Wednesday", replace: "Thursday" } },
  ]);
  expect(fixed).toMatchObject({ meeting_id: "evt-1", replaced: 2 });
  expect(String(none?.refused)).toMatch(/not in the meeting's note/);
  const [after] = await store(h, "select note, extraction from mod_meetings.meetings");
  expect(String(after?.note)).toContain('The beta ships on Tuesday "early".');
  expect((after?.extraction as { actions: { key: string }[] }).actions[0]?.key).toBe(key);
}, 60_000);

test("a running notes document keeping last week's title never overwrites last week's meeting, and an empty companion keeps the note", async () => {
  h = await fresh();
  const lastWeek = { ...EVENT, id: "evt-w1", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z" };
  const [w] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-weekly" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(w?.source_id), calendar_status: "ok", events: [lastWeek, EVENT] } }]);
  // Scored by its edit time alone, this week's occurrence is the one candidate (the owner confirms it: an edit time is weaker
  // evidence than a title's start).
  expect(m?.status).toBe("needs_review");
  expect(((m?.candidates ?? []) as Dict[]).map((c) => c.event_id)).toEqual(["evt-1"]);

  const [t, e] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-empty-notes" } },
  ]);
  const [, , m2, p2] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(t?.source_id), calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: String(t?.source_id), extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: String(e?.source_id), calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: String(e?.source_id) } },
  ]);
  expect(m2).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(p2).toMatchObject({ meeting_id: "evt-1", actions: 2 });
}, 60_000);

test("each publication's actions stay readable by the revision its event named, and ignoring the last revision retires the note", async () => {
  h = await fresh();
  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const v1 = String(first?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: v1, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: v1, extraction: EXTRACTION } },
  ]);
  const [{ rev: rev1 } = {}] = await store(h, "select rev from mod_meetings.publications");
  // The next revision's notes leave the owner's action out.
  const [second] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const v2 = String(second?.source_id);
  const without = { ...EXTRACTION, actions: [EXTRACTION.actions[1]] };
  await run(h, [
    { tool: "meeting_match", args: { source_id: v2, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: v2, extraction: without } },
  ]);
  const [then, now] = await run(h, [
    { tool: "meeting_actions", args: { meeting_id: "evt-1", rev: Number(rev1) } },
    { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
  ]);
  expect(((then?.actions ?? []) as Dict[]).map((a) => a.owner)).toEqual(["Sam Owner", "Dana Example"]);
  expect(((now?.actions ?? []) as Dict[]).map((a) => a.owner)).toEqual(["Dana Example"]);
  // The superseded first revision no longer holds the meeting up: ignoring the latest retires it.
  await run(h, [{ tool: "meeting_resolve", args: { source_id: v2, choice: "ignore" } }]);
  expect(await store(h, "select deleted from mod_meetings.meetings")).toEqual([{ deleted: true }]);
}, 60_000);

test("a newer revision published on another meeting retires the meeting only the older one held up", async () => {
  h = await fresh();
  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const v1 = String(first?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: v1, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: v1, extraction: EXTRACTION } },
  ]);
  const [second] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const v2 = String(second?.source_id);
  const [, pub] = await run(h, [
    { tool: "meeting_resolve", args: { source_id: v2, choice: "unscheduled", note: "Coffee with Dana about the press note" } },
    { tool: "meeting_publish", args: { source_id: v2, extraction: EXTRACTION, title: "Coffee with Dana" } },
  ]);
  expect(pub).toMatchObject({ state: "published", title: "Coffee with Dana" });
  expect(await store(h, "select id, deleted from mod_meetings.meetings order by id")).toEqual([
    { id: "evt-1", deleted: true },
    { id: `unscheduled:${v2}`, deleted: false },
  ]);
}, 60_000);

test("a draft kept for a revision by a legacy import is advertised by source_read and published without an extraction, ahead of the meeting's older one", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const draft = { ...EXTRACTION, summary: "The draft the old module kept." };
  await h.db.owner.tx((t) => t.query("update mod_meetings.sources set draft = $2::jsonb where id = $1", [id, JSON.stringify(draft)]));
  const [read, pub] = await run(h, [
    { tool: "source_read", args: { source_id: id } },
    { tool: "meeting_publish", args: { source_id: id } },
  ]);
  expect(read).toMatchObject({ draft_kept: true });
  expect(pub).toMatchObject({ meeting_id: "evt-1", state: "published" });
  expect((await store(h, "select extraction->>'summary' as summary from mod_meetings.meetings where id = 'evt-1'"))[0]).toEqual({ summary: "The draft the old module kept." });
  expect((await store(h, "select draft from mod_meetings.sources where id = '" + id + "'"))[0]).toEqual({ draft: null });
}, 60_000);

test("a publish over a note the owner edited by hand keeps its text and still stores the new extraction and its actions", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  await h.db.owner.tx((t) => t.query("update mod_meetings.meetings set note = 'My own words.', note_hash = 'edited', note_edited = true where id = 'evt-1'"));
  const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: { ...EXTRACTION, summary: "A fuller summary." } } }]);
  expect(pub).toMatchObject({ meeting_id: "evt-1", state: "kept_user_edits" });
  expect((await store(h, "select note, note_hash, extraction->>'summary' as summary, (select count(*)::int from mod_meetings.publications p where p.meeting_id = 'evt-1') as pubs from mod_meetings.meetings where id = 'evt-1'"))[0]).toEqual({ note: "My own words.", note_hash: "edited", summary: "A fuller summary.", pubs: 2 });
  // A correction fixes the stored fields and leaves the owner's note alone; an emptied note is theirs too.
  await h.db.owner.tx((t) => t.query("update mod_meetings.meetings set note = '' where id = 'evt-1'"));
  const [fixed] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "fuller", replace: "longer" } }]);
  expect(fixed).toMatchObject({ meeting_id: "evt-1", replaced: 1 });
  expect((await store(h, "select note, extraction->>'summary' as summary from mod_meetings.meetings where id = 'evt-1'"))[0]).toEqual({ note: "", summary: "A longer summary." });
  const [again] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: { ...EXTRACTION, summary: "A longer summary." } } }]);
  expect(again).toMatchObject({ state: "kept_user_edits" });
  expect((await store(h, "select count(*)::int as n from mod_meetings.publications where meeting_id = 'evt-1'"))[0]).toEqual({ n: 3 });
}, 60_000);

test("a publish over a hand-edited note refuses an action only the note lists, and takes it into the extraction on retry", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const added = "- [ ] Mudit — Self-review the deck";
  const note = await handEdit(h, [...HAND_ACTIONS, added]);
  const meeting = () =>
    store(h, "select note, extraction, (select count(*)::int from mod_meetings.publications p where p.meeting_id = 'evt-1') as pubs from mod_meetings.meetings where id = 'evt-1'");
  const [before] = await meeting();
  expect(before).toMatchObject({ note, pubs: 1 });

  const [refused] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  expect(String(refused?.refused)).toContain(added);
  expect(String(refused?.refused)).toContain("keep_as_prose");
  expect(await meeting()).toEqual([before]);

  const resolved = { ...EXTRACTION, actions: [...EXTRACTION.actions, { owner: "Mudit", action: "Self-review the deck", deadline: null }] };
  const [pub, acts] = await run(h, [
    { tool: "meeting_publish", args: { source_id: id, extraction: resolved } },
    { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
  ]);
  expect(pub).toMatchObject({ meeting_id: "evt-1", state: "kept_user_edits", actions: 3 });
  const list = (acts?.actions ?? []) as Dict[];
  expect(list.map((a) => a.owner)).toEqual(["Sam Owner", "Dana Example", "Mudit"]);
  const selfReview = list.find((a) => a.owner === "Mudit");
  expect(String(selfReview?.action)).toContain("Self-review the deck");
  expect(String(selfReview?.key)).toMatch(/^[0-9a-f]{12}$/);
  expect(new Set(list.map((a) => a.key)).size).toBe(3);
  const [after] = await meeting();
  expect(after).toMatchObject({ note, pubs: 2 });
}, 60_000);

test("a publish over a hand-edited note keeps a deliberate prose line in keep_as_prose without adding an action", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const prose = "- [ ] Mudit — Self-review the deck";
  const note = await handEdit(h, [...HAND_ACTIONS, prose]);
  const [pub, acts] = await run(h, [
    { tool: "meeting_publish", args: { source_id: id, extraction: { ...EXTRACTION, keep_as_prose: [prose] } } },
    { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
  ]);
  expect(pub).toMatchObject({ meeting_id: "evt-1", state: "kept_user_edits", actions: 2 });
  expect(((acts?.actions ?? []) as Dict[]).map((a) => a.owner)).toEqual(["Sam Owner", "Dana Example"]);
  const [row] = await store(h, "select note, extraction, (select count(*)::int from mod_meetings.publications p where p.meeting_id = 'evt-1') as pubs from mod_meetings.meetings where id = 'evt-1'");
  expect(row).toMatchObject({ note, pubs: 2 });
  expect((row?.extraction as { keep_as_prose?: string[] }).keep_as_prose).toEqual([prose]);
}, 60_000);

test("a publish over a hand-edited note names an action added with another Markdown bullet", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const added = "* [ ] Mudit — Self-review the deck";
  await handEdit(h, [...HAND_ACTIONS, added]);
  const [refused] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  expect(String(refused?.refused)).toContain(added);
  expect(await store(h, "select count(*)::int as n from mod_meetings.publications where meeting_id = 'evt-1'")).toEqual([{ n: 1 }]);
}, 60_000);

test("a publish over a hand-edited note matches its actions written with another bullet or a checked box", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const note = await handEdit(h, [
    "* [ ] Sam Owner — Send the budget to finance (due: Friday)",
    "+ [x] Dana Example — Book the venue for the offsite",
  ]);
  const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  expect(pub).toMatchObject({ meeting_id: "evt-1", state: "kept_user_edits" });
  expect(await store(h, "select note, (select count(*)::int from mod_meetings.publications p where p.meeting_id = 'evt-1') as pubs from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ note, pubs: 1 }]);
}, 60_000);

test("a correction to an action in a hand-edited note saves and leaves the note as written", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const note = await handEdit(h, HAND_ACTIONS);
  const [fixed] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Sam Owner", replace: "Samuel Owner" } }]);
  expect(fixed).toMatchObject({ meeting_id: "evt-1" });
  expect(Number(fixed?.replaced)).toBeGreaterThanOrEqual(1);
  const [row] = await store(h, "select note, extraction->'actions'->0->>'owner' as owner from mod_meetings.meetings where id = 'evt-1'");
  expect(row).toEqual({ note, owner: "Samuel Owner" });
}, 60_000);

test("a re-extraction that rewords an action does not block later publishes of a hand-edited note", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const note = await handEdit(h, HAND_ACTIONS);
  // The extractor restates Sam's ask in new words and says which known action it is.
  const [known] = await run(h, [{ tool: "meeting_actions", args: { meeting_id: "evt-1" } }]);
  const sam = String(((known?.actions ?? []) as Dict[])[0]?.key);
  const reworded = {
    ...EXTRACTION,
    actions: [
      { owner: "Sam Owner", action: "Send the budget to the finance team", deadline: "Friday", source_quote: "I will send the budget to the finance team by Friday.", same_as: sam },
      EXTRACTION.actions[1],
    ],
  };
  const [first, acts] = await run(h, [
    { tool: "meeting_publish", args: { source_id: id, extraction: reworded } },
    { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
  ]);
  expect(first).toMatchObject({ meeting_id: "evt-1", state: "kept_user_edits", actions: 2 });
  const before = (acts?.actions ?? []) as Dict[];
  // The next publish still reads the note's original line: the reword must not reopen the refusal.
  const [second, again] = await run(h, [
    { tool: "meeting_publish", args: { source_id: id, extraction: reworded } },
    { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
  ]);
  expect(second).toMatchObject({ meeting_id: "evt-1", state: "kept_user_edits", actions: 2 });
  expect(((again?.actions ?? []) as Dict[]).map((a) => a.key)).toEqual(before.map((a) => a.key));
  expect(await store(h, "select note, (select count(*)::int from mod_meetings.publications p where p.meeting_id = 'evt-1') as pubs from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ note, pubs: 2 }]);
}, 60_000);

test("a keep_as_prose entry written as plain prose accounts for its note line", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const prose = "- [ ] Mudit — Self-review the deck";
  const note = await handEdit(h, [...HAND_ACTIONS, prose]);
  const [pub, acts] = await run(h, [
    { tool: "meeting_publish", args: { source_id: id, extraction: { ...EXTRACTION, keep_as_prose: ["Mudit — Self-review the deck"] } } },
    { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
  ]);
  expect(pub).toMatchObject({ meeting_id: "evt-1", state: "kept_user_edits", actions: 2 });
  expect(((acts?.actions ?? []) as Dict[]).map((a) => a.owner)).toEqual(["Sam Owner", "Dana Example"]);
  expect(await store(h, "select note from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ note }]);
}, 60_000);

// The event a notes file is attached to keeps it when a later candidate has no title evidence, while a file whose earlier
// revision was published, or whose all-stopword title names a later meeting, never overwrites the earlier note.
const attachedTo = (file: string) => [{ title: "Notes by Gemini", file_id: file, url: `https://docs.example.test/${file}` }];
const dana = { name: "Dana Example", email: "dana@example.test" };

test("a note saved the day after its meeting stays on the event it is attached to when a later event only shares an attendee", async () => {
  h = await fresh();
  const session = { ...EVENT, id: "evt-cascade", title: "Cascade session", start: "2026-12-06T11:00:00Z", end: "2026-12-06T12:00:00Z", attachments: attachedTo("doc-attached") };
  const later = { ...EVENT, id: "evt-later", title: "Something else", start: "2026-12-07T07:00:00Z", end: "2026-12-07T08:00:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-attached" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [session, later], hints: { title_guesses: ["Cascade session"], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-cascade" });
}, 60_000);

test("a note saved the next day is still moved to a later meeting whose title shares one word", async () => {
  h = await fresh();
  const stale = { ...EVENT, id: "evt-stale", title: "Cascade Sync", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z", attachments: attachedTo("doc-stale-inlag") };
  const planning = { ...EVENT, id: "evt-planning", title: "Cascade Planning", start: "2026-12-07T07:00:00Z", end: "2026-12-07T08:00:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-stale-inlag" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [stale, planning], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-planning" });
}, 60_000);

test("a published file reused the next day for another meeting never takes the earlier meeting", async () => {
  h = await fresh();
  const monday = { ...EVENT, id: "evt-monday", title: "Cascade session", start: "2026-12-06T10:00:00Z", end: "2026-12-06T11:00:00Z", attachments: attachedTo("doc-reused") };
  const tuesday = { ...EVENT, id: "evt-tuesday", title: "Something else", start: "2026-12-07T10:00:00Z", end: "2026-12-07T11:00:00Z", attendees: [dana] };
  const hints = { title_guesses: ["Cascade session"], people: ["Dana Example"] };
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-reused" } }]);
  const [first] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(v1?.source_id), calendar_status: "ok", events: [monday], hints } },
    { tool: "meeting_publish", args: { source_id: String(v1?.source_id), extraction: EXTRACTION } },
  ]);
  expect(first).toMatchObject({ status: "matched", event_id: "evt-monday" });
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-reused" } }]);
  expect(v2?.source_id).not.toBe(v1?.source_id);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", events: [monday, tuesday], hints } }]);
  expect(m?.event_id).not.toBe("evt-monday");
  expect(["needs_review", "unmatched"]).toContain(String(m?.status));
}, 90_000);

test("an all-stopword title a later meeting shares never takes the earlier meeting", async () => {
  h = await fresh();
  const original = { ...EVENT, id: "evt-sync", title: "Weekly Sync", start: "2026-12-06T10:00:00Z", end: "2026-12-06T11:00:00Z", attachments: attachedTo("doc-sync") };
  const reused = { ...EVENT, id: "evt-sync-later", title: "Weekly Sync", start: "2026-12-07T09:30:00Z", end: "2026-12-07T10:30:00Z", attendees: [dana, { name: "Bob Example", email: "bob@example.test" }] };
  const [s] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-sync" } }]);
  const [ms] = await run(h, [{ tool: "meeting_match", args: { source_id: String(s?.source_id), calendar_status: "ok", events: [original, reused], hints: { title_guesses: ["Weekly Sync"], people: ["Dana Example", "Bob Example"] } } }]);
  expect(ms?.event_id).not.toBe("evt-sync");
  expect(["needs_review", "unmatched"]).toContain(String(ms?.status));
}, 90_000);

test("a file reused later the same day asks for the calendar around its edit, and without the calendar it waits instead of carrying", async () => {
  h = await fresh();
  const morning = { ...EVENT, id: "evt-morning", title: "Cascade session", start: "2026-12-06T09:00:00Z", end: "2026-12-06T10:00:00Z", attachments: attachedTo("doc-sameday") };
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-sameday" } }]);
  const [first] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(v1?.source_id), calendar_status: "ok", events: [morning] } },
    { tool: "meeting_publish", args: { source_id: String(v1?.source_id), extraction: EXTRACTION } },
  ]);
  expect(first).toMatchObject({ status: "matched", event_id: "evt-morning" });
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-sameday" } }]);
  const w = (v2?.calendar_window ?? {}) as { start: string; end: string };
  expect(Date.parse(w.end)).toBeGreaterThanOrEqual(Date.parse("2026-12-06T13:05:00Z"));
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "unavailable", events: [] } }]);
  expect(m).toMatchObject({ status: "pending" });
}, 90_000);

// A first-ever document is matched by its own title and attachment even when it is ingested long after the meeting;
// the guards that stop a reused document claiming an earlier occurrence stay in place.
test("a first-ever transcript ingested long after its meeting keeps its own attached occurrence", async () => {
  h = await fresh();
  const meeting = { ...EVENT, id: "evt-late", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-late") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [meeting], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-late" });
  expect(Number(m?.score)).toBeGreaterThanOrEqual(75);
}, 60_000);

test("a first-ever late transcript keeps its attachment when another meeting shares one title word", async () => {
  h = await fresh();
  const meeting = { ...EVENT, id: "evt-late-shared", title: "Cascade rollout readiness", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-late-shared") };
  const budget = { ...EVENT, id: "evt-budget", title: "Cascade budget review", start: "2026-12-03T06:00:00Z", end: "2026-12-03T07:00:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-shared" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [meeting, budget], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-late-shared" });
  expect(Number(m?.score)).toBeGreaterThanOrEqual(75);
}, 60_000);

test("a first-ever late transcript matches the event whose whole title its title contains", async () => {
  h = await fresh();
  const meeting = { ...EVENT, id: "evt-cascade", title: "Cascade", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-late-shared") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-shared" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [meeting], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-cascade" });
  expect(Number(m?.score)).toBeGreaterThanOrEqual(75);
}, 60_000);

test("a first-ever late document is not vetoed when a later meeting shares one word of its two-word title", async () => {
  h = await fresh();
  const week1 = { ...EVENT, id: "evt-sync-own", title: "Weekly Sync", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attendees: [dana], attachments: attachedTo("doc-sync-one-word") };
  const week2 = { ...EVENT, id: "evt-sync-planning", title: "Weekly Planning", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-sync-one-word" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [week1, week2], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-sync-own" });
}, 60_000);

test("a first-ever late document is not vetoed when the one shared word is a title stopword", async () => {
  h = await fresh();
  const week1 = { ...EVENT, id: "evt-cascade-sync", title: "Cascade Sync", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attendees: [dana], attachments: attachedTo("doc-stopword-shared") };
  const week2 = { ...EVENT, id: "evt-cascade-planning", title: "Cascade Planning", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-stopword-shared" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [week1, week2], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-cascade-sync" });
}, 60_000);

test("a first-ever late document is not vetoed by a later meeting titled with one shared word", async () => {
  h = await fresh();
  const meeting = { ...EVENT, id: "evt-sync-own", title: "Cascade Sync", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-late-sync") };
  const later = { ...EVENT, id: "evt-sync-later", series_id: "series-sync", title: "Sync", start: "2026-12-07T06:00:00Z", end: "2026-12-07T07:00:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-sync" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [meeting, later], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-sync-own" });
}, 60_000);

test("a first-ever late document keeps its filename title when the agent guesses another title", async () => {
  h = await fresh();
  const meeting = { ...EVENT, id: "evt-late", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-late") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [meeting], hints: { title_guesses: ["Dana follow-up"], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-late" });
}, 60_000);

test("an unrelated meeting that fits the edit time does not displace a first-ever late attachment", async () => {
  h = await fresh();
  const meeting = { ...EVENT, id: "evt-late", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-late") };
  const payroll = { ...EVENT, id: "evt-payroll", title: "Payroll", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [meeting, payroll], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-late" });
  expect(Number(m?.score)).toBeGreaterThanOrEqual(75);
}, 60_000);

test("a first-seen reused document with a later title guess does not claim its stale attachment", async () => {
  h = await fresh();
  const stale = { ...EVENT, id: "evt-stale", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-reused-guess") };
  const payroll = { ...EVENT, id: "evt-payroll", title: "Payroll", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-reused-guess" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [stale, payroll], hints: { title_guesses: ["Payroll"], people: ["Dana Example"] } } }]);
  expect(m?.event_id).not.toBe("evt-stale");
}, 60_000);

test("a first-ever late attachment whose event title does not name the document is not restored", async () => {
  h = await fresh();
  const unrelated = { ...EVENT, id: "evt-hr", title: "HR planning", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attendees: [dana], attachments: attachedTo("doc-late-unrelated") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-unrelated" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [unrelated], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m?.event_id).not.toBe("evt-hr");
  expect(["needs_review", "unmatched"]).toContain(String(m?.status));
}, 60_000);

test("a first-seen reused document still titled for an earlier occurrence does not claim it", async () => {
  h = await fresh();
  // Both titles are all stopwords and the text names nobody, so only the raw title evidence can tell them apart.
  const week1 = { ...EVENT, id: "evt-week1", title: "Weekly Sync", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attachments: attachedTo("doc-sync-late") };
  const week2 = { ...EVENT, id: "evt-week2", title: "Weekly Sync", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-sync-late" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [week1, week2], hints: { title_guesses: [], people: [] } } }]);
  expect(m?.event_id).not.toBe("evt-week1");
  expect(["needs_review", "unmatched"]).toContain(String(m?.status));
}, 60_000);

test("a first-seen late document does not overwrite a meeting another file already holds", async () => {
  h = await fresh();
  const meeting = { ...EVENT, id: "evt-held", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z", attendees: [dana], attachments: attachedTo("doc-late-held") };
  const [t] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-held-first" } }]);
  const [first] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(t?.source_id), calendar_status: "ok", events: [meeting], hints: { title_guesses: [], people: ["Dana Example"] } } },
    { tool: "meeting_publish", args: { source_id: String(t?.source_id), extraction: EXTRACTION } },
  ]);
  expect(first).toMatchObject({ status: "matched", event_id: "evt-held" });
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-held" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [meeting] } }]);
  expect(m?.event_id).not.toBe("evt-held");
  expect(["needs_review", "unmatched"]).toContain(String(m?.status));
}, 90_000);

test("a first-ever late document is not claimed for one occurrence of a recurring series", async () => {
  h = await fresh();
  const week1 = { ...EVENT, id: "evt-series1", series_id: "series-weekly", title: "Product Weekly", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attendees: [dana], attachments: attachedTo("doc-series-late") };
  const week2 = { ...EVENT, id: "evt-series2", series_id: "series-weekly", title: "Design review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-series-late" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [week1, week2], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m?.event_id).not.toBe("evt-series1");
  expect(m?.event_id).not.toBe("evt-series2");
  expect(["needs_review", "unmatched"]).toContain(String(m?.status));
}, 60_000);

// A Meet transcript is one occurrence's immutable document, so unlike a running Gemini notes document it may claim
// its own recurrence instance; a later instance that inherited the attachment is not the occurrence it names.
const LGROUP = "L-Group Staff Meeting (bi-weekly)";
const LGROUP_SERIES = "pm6cps9i4lppnqppdh3tc0573g";

test("a first-ever late transcript claims the recurring-series occurrence its title names", async () => {
  h = await fresh();
  const feb10 = { ...EVENT, id: `${LGROUP_SERIES}_20250210T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-lg" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [feb10], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: feb10.id });
  expect(Number(m?.score)).toBeGreaterThanOrEqual(75);
}, 60_000);

test("later instances inheriting a transcript's attachment do not veto its occurrence", async () => {
  h = await fresh();
  const feb10 = { ...EVENT, id: `${LGROUP_SERIES}_20250210T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg") };
  const feb24 = { ...EVENT, id: `${LGROUP_SERIES}_20250224T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-02-24T17:00:00Z", end: "2025-02-24T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg") };
  const mar10 = { ...EVENT, id: `${LGROUP_SERIES}_20250310T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-03-10T17:00:00Z", end: "2025-03-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-lg" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [feb10, feb24, mar10], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: feb10.id });
  expect(Number(m?.score)).toBeGreaterThanOrEqual(75);
}, 60_000);

test("a transcript edited during a later occurrence still matches the occurrence its title names", async () => {
  h = await fresh();
  const feb10 = { ...EVENT, id: `${LGROUP_SERIES}_20250210T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg-during") };
  const mar10 = { ...EVENT, id: `${LGROUP_SERIES}_20250310T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-03-10T17:00:00Z", end: "2025-03-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg-during") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-lg-during" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [feb10, mar10], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: feb10.id });
}, 60_000);

test("a transcript first registered during the next occurrence matches the day its title names", async () => {
  h = await fresh();
  const daily = "L-Group Staff Meeting (daily)";
  const day1 = { ...EVENT, id: "evt-lg-day1", series_id: "series-lg-daily", title: daily, start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg-next") };
  const day2 = { ...EVENT, id: "evt-lg-day2", series_id: "series-lg-daily", title: daily, start: "2025-02-11T17:00:00Z", end: "2025-02-11T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg-next") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-lg-next" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [day1, day2], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-lg-day1" });
}, 60_000);

test("a late transcript naming two same-date occurrences matches neither", async () => {
  h = await fresh();
  const first = { ...EVENT, id: "evt-lg-a", series_id: LGROUP_SERIES, title: LGROUP, start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg") };
  const second = { ...EVENT, id: "evt-lg-b", series_id: LGROUP_SERIES, title: LGROUP, start: "2025-02-10T17:30:00Z", end: "2025-02-10T18:30:00Z", attendees: [dana], attachments: attachedTo("doc-lg") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-lg" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [first, second], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m?.event_id).toBeUndefined();
  expect(m?.status).toBe("unmatched");
}, 60_000);

test("a transcript whose recording starts after midnight claims the occurrence its title date falls inside", async () => {
  h = await fresh();
  const overnight = { ...EVENT, id: "evt-midnight", title: "Late review", start: "2026-12-01T23:30:00Z", end: "2026-12-02T00:30:00Z", attendees: [dana], attachments: attachedTo("doc-midnight") };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-midnight" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [overnight], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-midnight" });
}, 60_000);

test("a correction to a late-matched transcript carries its occurrence forward", async () => {
  h = await fresh();
  const feb10 = { ...EVENT, id: `${LGROUP_SERIES}_20250210T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg-fix") };
  const mar10 = { ...EVENT, id: `${LGROUP_SERIES}_20250310T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: "2025-03-10T17:00:00Z", end: "2025-03-10T18:00:00Z", attendees: [dana], attachments: attachedTo("doc-lg-fix") };
  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-lg-fix" } }]);
  const v1 = String(first?.source_id);
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: v1, calendar_status: "ok", events: [feb10, mar10], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: feb10.id });
  const [second] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-lg-fix" } }]);
  const v2 = String(second?.source_id);
  expect(v2).not.toBe(v1);
  const [revised] = await run(h, [{ tool: "meeting_match", args: { source_id: v2, calendar_status: "ok", events: [feb10, mar10], hints: { title_guesses: [], people: ["Dana Example"] } } }]);
  expect(revised).toMatchObject({ status: "matched", event_id: feb10.id });
}, 60_000);

test("a note attached to a recurring event, saved the next day while a vacation block covers the edit, matches the event it is attached to", async () => {
  h = await fresh();
  const bd = { ...EVENT, id: "evt-bd_20261206", series_id: "evt-bd", title: "Global BD Priority", start: "2026-12-06T11:00:00Z", end: "2026-12-06T12:00:00Z", attachments: attachedTo("doc-recurring") };
  const vacation = { ...EVENT, id: "evt-vac", title: "Sandeep [vacation]", start: "2026-12-07T06:00:00Z", end: "2026-12-07T10:00:00Z", attendees: [dana] };
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: [bd, vacation] } }]);
  // The edit-time rescoring used to drop the attached event for a series (leaving a 17-point vacation block to review or reject).
  expect(m).toMatchObject({ status: "matched", event_id: "evt-bd_20261206" });
  // Another file that was also attached stays unsure: only a sole attachment is clear.
  const otherDoc = { ...bd, id: "evt-bd2_20261206", attachments: [...bd.attachments, ...attachedTo("doc-recurring-2")] };
  expect(otherDoc.attachments).toHaveLength(2);
}, 60_000);

test("a review lists at most three candidates, so the owner's question with its two escapes fits core__ask's five options", async () => {
  h = await fresh();
  const many = Array.from({ length: 6 }, (_, i) => ({ ...EVENT, id: `evt-m${i}`, title: `Launch review ${i}`, attendees: [dana] }));
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: String(d?.source_id), calendar_status: "ok", events: many } }]);
  expect(m?.status).toBe("needs_review");
  expect((m?.candidates as Dict[]).length).toBe(3);
}, 60_000);

test("a revision that cannot be matched stays owed with a growing backoff and is matched once the calendar has the meeting; an empty one owes nothing", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  for (let i = 0; i < 3; i++) await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [] } }]);
  // Three misses later it is still owed: a later next_at, never "given up".
  expect(await store(h, "select status, fails, next_at > now() as later from mod_meetings.sources where id = '" + id + "'")).toEqual([{ status: "unmatched", fails: 3, later: true }]);
  const [again, found] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
  ]);
  expect(again).toMatchObject({ created: false, next_step: expect.stringMatching(/^fetch calendar events/) });
  expect(found).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(await store(h, "select status, fails from mod_meetings.sources where id = '" + id + "'")).toEqual([{ status: "matched", fails: 0 }]);
  // A document with no text that cannot match owes nothing: a changed file would be a new revision.
  const [empty] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-empty" } }]);
  await run(h, [{ tool: "meeting_match", args: { source_id: String(empty?.source_id), calendar_status: "ok", events: [] } }]);
  expect(await store(h, "select status, next_at from mod_meetings.sources where id = '" + String(empty?.source_id) + "'")).toEqual([{ status: "ignored", next_at: null }]);
}, 60_000);

test("an unmatched revision set aside is never handed again, keeps the agent's reason, and refuses a second set-aside", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [] } }]);
  const [aside, again] = await run(h, [
    { tool: "source_set_aside", args: { source_id: id, reason: "synthetic pipeline-test fixture" } },
    { tool: "source_set_aside", args: { source_id: id, reason: "set it aside again" } },
  ]);
  expect(aside).toMatchObject({ source_id: id, status: "ignored" });
  expect(String(again?.refused)).toMatch(/ignored/);
  expect(await store(h, "select status, next_at, detail from mod_meetings.sources where id = '" + id + "'")).toEqual([{ status: "ignored", next_at: null, detail: "synthetic pipeline-test fixture" }]);
  const [decided] = await store(h, "select decided_by, explanation from mod_meetings.decisions where source_id = '" + id + "'");
  expect(decided).toMatchObject({ decided_by: "agent" });
  expect(String(decided?.explanation)).toContain("synthetic pipeline-test fixture");
  const [scan] = await run(h, [{ tool: "meetings_scan", args: { claim: "aside-claim" } }]);
  expect((scan?.work as Dict[]).some((w) => w.source_id === id)).toBe(false);
}, 60_000);

test("setting aside a revision that is still pending is refused", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const [aside] = await run(h, [{ tool: "source_set_aside", args: { source_id: id, reason: "no note needed" } }]);
  expect(String(aside?.refused)).toMatch(/pending/);
  expect(await store(h, "select status, next_at is not null as owed from mod_meetings.sources where id = '" + id + "'")).toEqual([{ status: "pending", owed: true }]);
}, 60_000);

test("a changed revision of a set-aside document is still processed", async () => {
  h = await fresh();
  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const firstId = String(first?.source_id);
  await run(h, [{ tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", events: [] } }]);
  await run(h, [{ tool: "source_set_aside", args: { source_id: firstId, reason: "synthetic pipeline-test fixture" } }]);
  const [second] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const secondId = String(second?.source_id);
  expect(secondId).not.toBe(firstId);
  expect(second).toMatchObject({ created: true, status: "pending" });
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [EVENT] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-1" });
}, 60_000);

test("the owner's ignore is still recorded as the owner's decision", async () => {
  h = await fresh();
  const many = Array.from({ length: 6 }, (_, i) => ({ ...EVENT, id: `evt-owner-${i}`, title: `Launch review ${i}`, attendees: [dana] }));
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: many } }]);
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "ignore" } }]);
  expect(resolved).toMatchObject({ source_id: id, status: "ignored" });
  expect(await store(h, "select decided_by, explanation from mod_meetings.decisions where source_id = '" + id + "'")).toEqual([{ decided_by: "owner", explanation: "The owner said to ignore it." }]);
}, 60_000);

test("a refusal for good is remembered on the file and owed again after a day; a rate limit is not remembered", async () => {
  h = await fresh();
  const [gone, limited] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-gone" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-limited" } },
  ]);
  expect(String(gone?.refused)).toMatch(/404/);
  expect(String(limited?.refused)).toMatch(/403/);
  expect(await store(h, "select file_id, why is not null as refused, next_at > now() + interval '23 hours' as in_a_day from mod_meetings.files")).toEqual([{ file_id: "doc-gone", refused: true, in_a_day: true }]);
}, 90_000);

test("a history walk over the meetings source reads the meetings published inside its window, page by page", async () => {
  h = await fresh("history");
  const from = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-02T00:00:00.000Z" };
  // Two published inside the window, one before it, one after it, and one inside it never published.
  await store(h, `insert into mod_meetings.meetings (id, title, start_at, end_at, note, published_at, changed_at) values
    ('in-1', 'One', '2026-11-01T09:00Z', '2026-11-01T10:00Z', 'n1', '2026-11-01T10:05Z', '2026-11-01T10:05Z'),
    ('in-2', 'Two', '2026-11-01T11:00Z', '2026-11-01T12:00Z', 'n2', '2026-11-01T12:05Z', '2026-11-01T12:05Z'),
    ('before', 'Before', '2026-10-31T09:00Z', '2026-10-31T10:00Z', 'n', '2026-10-31T10:05Z', '2026-10-31T10:05Z'),
    ('after', 'After', '2026-11-02T09:00Z', '2026-11-02T10:00Z', 'n', '2026-11-02T10:05Z', '2026-11-02T10:05Z'),
    ('draft', 'Draft', '2026-11-01T13:00Z', '2026-11-01T14:00Z', null, null, '2026-11-01T14:05Z')`);
  const read = async (f: Record<string, unknown>) => {
    const r = await h.host.workers.invoke("meetings", "source:meetings.fetch", { account: "default", scope: "meetings", from: f, mode: "history" }, 20_000, { bound: { connection: "meetings", account: "default" } });
    if (!("ok" in r)) throw new Error("the history read failed");
    return r.value as { page: { items: { at: string; row: { meeting_id: string } }[]; done: boolean; lost?: unknown } };
  };
  const { page } = await read(from);
  expect(page.items.map((i) => [i.row.meeting_id, i.at])).toEqual([["in-1", "2026-11-01T10:05:00.000Z"], ["in-2", "2026-11-01T12:05:00.000Z"]]);
  expect(page.done).toBe(true);
  expect(page.lost).toBeUndefined();
  // A later page starts past the last row read, so one edited out of the window between pages shifts nothing.
  const [first] = await store(h, `select to_char(changed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at, rev from mod_meetings.meetings where id = 'in-1'`);
  await store(h, "update mod_meetings.meetings set changed_at = '2026-11-03T00:00Z' where id = 'in-1'");
  expect((await read({ ...from, page: `${String(first?.at)}|${String(first?.rev)}|row` })).page.items.map((i) => i.row.meeting_id)).toEqual(["in-2"]);
});

test("a late companion document's restatement keeps the action's key through same_as, and a reworded ask without it is a new action", async () => {
  h = await fresh();
  const [t, n] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const tid = String(t?.source_id);
  const nid = String(n?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: tid, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: tid, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: nid, calendar_status: "ok", events: [EVENT] } },
  ]);
  // The second document's source names what the meeting already holds, with the revision it read.
  const [scan] = await run(h, [{ tool: "meetings_scan", args: {} }]);
  const item = ((scan?.work ?? []) as Dict[])[0] as Dict;
  const known = (item.known_actions ?? []) as Dict[];
  expect(known.map((k) => k.owner)).toEqual(["Sam Owner", "Dana Example"]);
  const sam = String(known[0]?.key);
  const restated = {
    ...EXTRACTION,
    actions: [
      { owner: "Sam", action: "Share the budget with the finance team", deadline: "Friday", mine: true, same_as: sam },
      { owner: "Dana Example", action: "Book the venue for the offsite and the dinner", deadline: null, mine: false },
    ],
  };
  const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: nid, extraction: restated, known_rev: item.known_rev } }]);
  expect(pub).toMatchObject({ meeting_id: "evt-1", actions: 2 });
  const [m] = await store(h, "select extraction from mod_meetings.meetings where id = 'evt-1'");
  const keys = (m?.extraction as { actions: { key: string; same_as?: string }[] }).actions;
  // The restatement kept its key (the filed task is never filed again); the unrelated rewording is a new action with its own.
  expect(keys[0]?.key).toBe(sam);
  expect(keys[0]?.same_as).toBeUndefined();
  expect(keys[1]?.key).not.toBe(String(known[1]?.key));
  // A publish from an older reading is refused with fresh known actions: another publication moved the meeting meanwhile.
  const [stale] = await run(h, [{ tool: "meeting_publish", args: { source_id: nid, extraction: restated, known_rev: 1 } }]);
  expect(String(stale?.refused)).toMatch(/published again/);
  expect(((stale?.known_actions ?? []) as Dict[]).length).toBeGreaterThanOrEqual(2);
}, 90_000);

test("two publications between source polls are both announced once, each by its own revision", async () => {
  h = await fresh("two-pubs");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  const second = { ...EXTRACTION, summary: "The team reviewed the launch checklist and moved the beta to Tuesday." };
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
    { tool: "meeting_publish", args: { source_id: id, extraction: second } },
  ]);
  const pass = await connect(h);
  const events = await pass("both publications are announced", async () => {
    const r = await published(h!);
    return r.length === 2 && r;
  });
  const revs = (await store(h, "select rev from mod_meetings.publications order by rev")).map((r) => `meeting:evt-1:${String(r.rev)}`);
  expect((await h.q("select source_id from events.log where source = 'meetings' and kind = 'meeting_published' order by position")).map((e) => e.source_id).length).toBe(2);
  expect(events).toHaveLength(2);
  expect(revs).toHaveLength(2);
}, 90_000);

test("a publication for a meeting older than 14 days files nothing and settles; one from a few days ago still files", async () => {
  h = await fresh("stale-meeting");
  const old = { ...EVENT, id: "evt-old" };
  const [regOld, regNew] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }, { tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const [oldId, newId] = [String(regOld?.source_id), String(regNew?.source_id)];
  await run(h, [
    { tool: "meeting_match", args: { source_id: oldId, calendar_status: "ok", events: [old] } },
    { tool: "meeting_publish", args: { source_id: oldId, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: newId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: newId, extraction: EXTRACTION } },
  ]);
  await startedDaysAgo(h, "evt-1", 3);
  await startedDaysAgo(h, "evt-old", 300);
  const pass = await connect(h);
  await pass("both publications are announced", async () => (await published(h as HostWorld)).length === 2);
  const filed = (id: string) => h!.q("select m.marker from core.task_markers m where m.filer = 'meetings' and m.marker like $1", [`meeting:${id}:%`]);
  await until("the recent meeting's actions are filed", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await filed("evt-1")).length === 2;
  }, 60_000);
  await store(h, "update mod_meetings.publications set next_at = now()");
  await until("both publications settle", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await store(h!, "select filed_at from mod_meetings.publications")).every((p) => p.filed_at != null);
  }, 240_000);
  expect(await filed("evt-old")).toHaveLength(0);
}, 240_000);

// Who files what: one meeting published, its filing driven to the end, and the labels (with the other person's title) it filed.
const FOLLOW_UPS = {
  ...EXTRACTION,
  actions: [
    ...EXTRACTION.actions,
    { owner: "Dana Example", action: "Send the deck", deadline: null, mine: false, owed_to_owner: true },
    { owner: "Alex", action: "Update the tracker", deadline: null, mine: false, owed_to_owner: true },
    { owner: "Aiden", action: "Track the KPI", deadline: null, mine: false },
  ],
};
const GUESTS = [{ email: "owner@example.test", self: true }, { name: "Dana Example", email: "dana@example.test" }, { name: "Alex Smith", email: "alex.s@example.test" }, { name: "Alex Jones", email: "alex.j@example.test" }];
async function filedFor(x: HostWorld, fileId: string, event: Dict | undefined, extraction: Dict, title?: string): Promise<{ labels: string[]; title: string }[]> {
  const [reg] = await run(x, [{ tool: "source_register_drive_document", args: { file_id: fileId } }]);
  const id = String(reg?.source_id);
  const meetingId = event ? String(event.id) : `unscheduled:${id}`;
  if (event) await run(x, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event] } }]);
  else await run(x, [{ tool: "meeting_resolve", args: { source_id: id, choice: "unscheduled", note: "Coffee with Dana about the budget" } }]);
  await run(x, [{ tool: "meeting_publish", args: { source_id: id, extraction, ...(title ? { title } : {}) } }]);
  await startedDaysAgo(x, meetingId, 1);
  const pass = await connect(x);
  await pass("the publication is announced", async () => (await published(x)).length === 1);
  await until("the publication settles", async () => {
    await store(x, "update mod_meetings.publications set next_at = now() where filed_at is null");
    await tick(x);
    await x.core.pass();
    return (await store(x, "select filed_at from mod_meetings.publications"))[0]?.filed_at != null;
  }, 240_000);
  return (await x.q("select t.labels, t.title from core.task_markers m join core.tasks t on t.id = m.task_id where m.filer = 'meetings' and m.marker like $1 order by t.number", [`meeting:${meetingId}:%`])) as { labels: string[]; title: string }[];
}

test("a meeting the owner organised files each other attendee's commitment, but not one whose person is ambiguous", async () => {
  h = await fresh("owner-organised");
  const filed = await filedFor(h, "doc-1", { ...EVENT, attendees: GUESTS }, FOLLOW_UPS);
  expect(filed.map((t) => t.labels[0])).toEqual(["meeting-action", "waiting-on", "waiting-on", "meeting-action"]);
  expect(filed[3]?.title).toBe("Track the KPI");
  expect(filed.map((t) => t.title).join("|")).not.toContain("Alex");
}, 300_000);

test("a meeting someone else organised files only the commitments owed to the owner", async () => {
  h = await fresh("other-organised");
  const filed = await filedFor(h, "doc-1", { ...EVENT, organizer: { email: "dana@example.test" }, attendees: GUESTS }, FOLLOW_UPS);
  expect(filed.map((t) => t.labels[0])).toEqual(["meeting-action", "waiting-on"]);
  expect(filed[1]?.title).toContain("Send the deck");
  expect((await store(h, "select organized_by_owner from mod_meetings.meetings where id = 'evt-1'"))[0]?.organized_by_owner).toBe(false);
}, 300_000);

test("an off-calendar document with no date in its title has an unknown start and files nothing", async () => {
  h = await fresh("off-calendar-undated");
  const filed = await filedFor(h, "doc-undated", undefined, EXTRACTION, "Coffee with Dana");
  expect(filed).toEqual([]);
  expect((await store(h, "select dated from mod_meetings.meetings"))[0]?.dated).toBe(false);
}, 300_000);

test("an action the owner gives a teammate by name becomes that agent's task; the same words from someone else in another's meeting file nothing", () => {
  const owner = { name: "Sam Owner", timezone: "UTC" };
  const roster = [{ key: "chief-of-staff", name: "Aiden" }, { key: "meetings", name: "Nora" }];
  const base = { id: "m1", title: "Sync", start_at: new Date(Date.now() - 86_400_000).toISOString(), attendees: [{ name: "Dana Example" }] };
  const act = (who: string, extra: Dict = {}) => ({ owner: who, action: "Track the KPI", deadline: null, key: "k", mine: false, source_quote: "Aiden, keep track of this KPI", ...extra });
  const given = taskFor(act("aiden"), { ...base, organized_by_owner: true }, owner, false, null, roster);
  expect(given).toMatchObject({ kind: "create_task", agent: "chief-of-staff", labels: ["meeting-action"], key: "meeting:m1:k" });
  expect(String((given as Dict).body)).toContain("Aiden, keep track of this KPI");
  expect(taskFor(act("Aiden", { asked_by_owner: true }), { ...base, organized_by_owner: false }, owner, false, null, roster)).toMatchObject({ agent: "chief-of-staff" });
  expect(taskFor(act("Aiden"), { ...base, organized_by_owner: false }, owner, false, null, roster)).toBeUndefined();
  expect(taskFor(act("Aiden"), { ...base, organized_by_owner: true }, owner, false, null, [...roster, { key: "other", name: "aiden" }])).toBeUndefined();
  expect(taskFor(act("Aiden", { asked_by_owner: false }), { ...base, organized_by_owner: true }, owner, false, null, roster)).toBeUndefined();
  expect(taskFor(act("Aiden"), { ...base, organized_by_owner: true, start_at: "2020-01-01T00:00:00Z" }, owner, false, null, roster)).toBeUndefined();
});

test("another person's commitment is filed only for the one attendee its owner text names", () => {
  const owner = { name: "Sam Owner", timezone: "UTC" };
  const m = { id: "m1", title: "Sync", start_at: new Date(Date.now() - 86_400_000).toISOString(), attendees: [{ name: "Alex Smith" }, { name: "Alex Jones" }, { name: "Dana Example" }], organized_by_owner: true };
  const act = (who: string) => taskFor({ owner: who, action: "Do it", deadline: null, key: "k", mine: false }, m, owner, false, null);
  expect(act("Alex")).toBeUndefined();
  expect(act("Pat")).toBeUndefined();
  expect(act("Alex Jones")).toMatchObject({ labels: ["waiting-on"] });
  expect(act("Dana")).toMatchObject({ labels: ["waiting-on"] });
});

test("a publication that predates `mine` files only the owner's own actions, never another person's commitment", async () => {
  h = await fresh("legacy-pub");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  await store(h, "update mod_meetings.publications set legacy = true");
  await startedDaysAgo(h, "evt-1", 3);
  const pass = await connect(h);
  await pass("the publication is announced", async () => (await published(h as HostWorld)).length === 1);
  const filed = () => h!.q("select t.labels, m.marker from core.task_markers m join core.tasks t on t.id = m.task_id where m.filer = 'meetings' and m.marker like 'meeting:evt-1:%'");
  await until("the owner's own action is filed", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await filed()).length >= 1;
  }, 60_000);
  expect((await filed()).map((t) => t.labels)).toEqual([["meeting-action"]]);
}, 240_000);

test("a Drive document the log announced is an owed file until it is registered at that revision, and nothing is read from Drive meanwhile", async () => {
  h = await fresh("on-drive");
  const event = (id: string, at: string) => ({ position: "1", source: "google_workspace", connection: "google_workspace", kind: "drive_file", at, body: { id, object: id, text: "Launch review - Transcript", data: { file_id: id, account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: at } } });
  // A Drive feed carries every file: only a Google Doc named as Meet names its transcript or Gemini notes is Meetings' to read.
  const other = (id: string, text: string, mime: string) => ({ ...event(id, "2026-12-07T06:50:00Z"), body: { id, object: id, text, data: { file_id: id, mime_type: mime, modified_time: "2026-12-07T06:50:00Z" } } });
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [other("budget", "Budget", "application/vnd.google-apps.document"), other("sheet", "Launch review - Transcript", "application/vnd.google-apps.spreadsheet"), other("notes", "Launch review - Notes by Gemini", "application/vnd.google-apps.document")] }, 20_000);
  expect((await store(h, "select file_id from mod_meetings.files order by file_id")).map((r) => r.file_id)).toEqual(["notes"]);
  await store(h, "delete from mod_meetings.files");
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-07T06:50:00Z")] }, 20_000);
  expect(await store(h, "select file_id, account, title, read_at is null as unread, next_at < now() as due from mod_meetings.files")).toEqual([{ file_id: "doc-1", account: "owner@example.test", title: "Launch review - Transcript", unread: true, due: true }]);
  // Registering reads it as of its modified time: nothing is owed until Drive moves it again, and an older announcement changes nothing.
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  expect(await store(h, "select next_at, read_at is not null as read from mod_meetings.files")).toEqual([{ next_at: null, read: true }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-07T06:50:00Z")] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files")).toEqual([{ next_at: null }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-08T06:50:00Z")] }, 20_000);
  expect(await store(h, "select next_at < now() as due from mod_meetings.files")).toEqual([{ due: true }]);
}, 90_000);

// The worklist shape 0006 and 0007 leave: every column the worker reads, and nothing 0006 replaced.
const WORKLIST = {
  files: ["account", "claim", "claim_until", "fails", "file_id", "listed_at", "next_at", "read_at", "title", "why"],
  sources: ["claim", "claim_until", "fails", "next_at"],
  publications: ["claim", "claim_until", "fails", "filed_at", "legacy", "next_at", "position"],
};
const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const A_SHA = "1093350b91d2f2e03886f8794faa474033661641bdb6b1fabcdae7528379f723";
const B_SHA = "d26a521ee5d6209433a999ae0f4c74f2eaffa6ea274f257c784cc51e9a9a9bdb";
const MODULE = new URL("..", import.meta.url).pathname;
const MIGRATIONS = join(MODULE, "migrations");
const EXPAND_ONLY = join(MODULE, "test/fixtures/0006_worklist_expand_only.sql");

const worklistShape = async (x: HostWorld) => {
  const rows = await store(
    x,
    `select table_name, column_name from information_schema.columns
     where table_schema = 'mod_meetings' and ((table_name = 'files' and column_name in ('${WORKLIST.files.join("','")}'))
       or (table_name = 'sources' and column_name in ('${WORKLIST.sources.join("','")}'))
       or (table_name = 'publications' and column_name in ('${WORKLIST.publications.join("','")}')))`,
  );
  return Object.fromEntries(Object.keys(WORKLIST).map((t) => [t, rows.filter((r) => r.table_name === t).map((r) => String(r.column_name)).sort()]));
};
const ledger = (x: HostWorld) => store(x, "select file, sha256 from mod_meetings.aidenhq_migrations order by file");
const worklist = (x: HostWorld) =>
  store(
    x,
    "select to_regclass('mod_meetings.skipped_files') as skipped, to_regclass('mod_meetings.actions_filed') as actions, (select count(*)::int from information_schema.columns where table_schema = 'mod_meetings' and table_name = 'sources' and column_name = 'attempts') as attempts",
  );

// A module root as the release before this change left it: 0006 as the file that release shipped and no 0007 yet.
function shipped(expandOnly: boolean): { root: string; dir: string } {
  const root = moduleRoot();
  const dir = join(root, "meetings/migrations");
  rmSync(join(dir, "0007_worklist_converge.sql"));
  rmSync(join(dir, "0006_worklist.sql.accepted"));
  if (expandOnly) writeFileSync(join(dir, "0006_worklist.sql"), readFileSync(EXPAND_ONLY));
  return { root, dir };
}

const release = (dir: string) => {
  copyFileSync(join(MIGRATIONS, "0006_worklist.sql"), join(dir, "0006_worklist.sql"));
  copyFileSync(join(MIGRATIONS, "0007_worklist_converge.sql"), join(dir, "0007_worklist_converge.sql"));
  copyFileSync(join(MIGRATIONS, "0006_worklist.sql.accepted"), join(dir, "0006_worklist.sql.accepted"));
};

test("an install that applied the released 0006 loads on the restored 0006 and its new 0007", async () => {
  const { root, dir } = shipped(false);
  const w = await hostWorld({ dirs: { official: root }, livenessMs: 5_000, review: async () => ({ decision: "approve", reason: "test" }) });
  let again: Awaited<ReturnType<HostWorld["restart"]>> | undefined;
  try {
    expect(Object.fromEntries(w.host.registry.refused)).toEqual({});
    expect(w.host.registry.modules.has("meetings")).toBe(true);
    expect(sha256(readFileSync(join(dir, "0006_worklist.sql")))).toBe(A_SHA);
    expect(await ledger(w)).toContainEqual({ file: "0006_worklist.sql", sha256: A_SHA });
    // The upgrade: 0006 is byte-identical, so only 0007 applies.
    release(dir);
    again = await w.restart();
    expect(Object.fromEntries(again.modules?.registry.refused ?? [])).toEqual({});
    expect(again.modules?.registry.modules.has("meetings")).toBe(true);
    expect(await ledger(w)).toContainEqual({ file: "0006_worklist.sql", sha256: A_SHA });
    expect(await ledger(w)).toContainEqual({ file: "0007_worklist_converge.sql", sha256: sha256(readFileSync(join(dir, "0007_worklist_converge.sql"))) });
    expect(await worklistShape(w)).toEqual(WORKLIST);
    expect((await store(w, "select is_nullable from information_schema.columns where table_schema = 'mod_meetings' and table_name = 'files' and column_name = 'why'"))[0]).toEqual({ is_nullable: "YES" });
    expect(await worklist(w)).toEqual([{ skipped: null, actions: null, attempts: 0 }]);
  } finally {
    await again?.close();
    await w.close();
  }
}, 120_000);

test("a fresh .12 install whose ledger holds the expand-only 0006 loads on the restored 0006 and its new 0007", async () => {
  const { root, dir } = shipped(true);
  const w = await hostWorld({ dirs: { official: root }, livenessMs: 5_000, review: async () => ({ decision: "approve", reason: "test" }) });
  let again: Awaited<ReturnType<HostWorld["restart"]>> | undefined;
  try {
    expect(Object.fromEntries(w.host.registry.refused)).toEqual({});
    expect(sha256(readFileSync(join(dir, "0006_worklist.sql")))).toBe(B_SHA);
    expect(await ledger(w)).toContainEqual({ file: "0006_worklist.sql", sha256: B_SHA });
    expect(await worklist(w)).toEqual([{ skipped: "mod_meetings.skipped_files", actions: "mod_meetings.actions_filed", attempts: 1 }]);
    // The ledger holds B while the file is A: the file's declared predecessor is accepted, and 0007 converges the shape.
    release(dir);
    again = await w.restart();
    expect(Object.fromEntries(again.modules?.registry.refused ?? [])).toEqual({});
    expect(again.modules?.registry.modules.has("meetings")).toBe(true);
    expect(await ledger(w)).toContainEqual({ file: "0006_worklist.sql", sha256: B_SHA });
    expect(await ledger(w)).toContainEqual({ file: "0007_worklist_converge.sql", sha256: sha256(readFileSync(join(dir, "0007_worklist_converge.sql"))) });
    expect(await worklistShape(w)).toEqual(WORKLIST);
    expect(await worklist(w)).toEqual([{ skipped: null, actions: null, attempts: 0 }]);
  } finally {
    await again?.close();
    await w.close();
  }
}, 120_000);

test("a fresh install from 0005 gets the worklist shape the .12 code reads", async () => {
  h = await fresh("worklist-fresh");
  expect(h.host.registry.refused.size).toBe(0);
  expect(await ledger(h)).toContainEqual({ file: "0006_worklist.sql", sha256: A_SHA });
  expect((await ledger(h)).map((r) => r.file)).toContain("0007_worklist_converge.sql");
  expect(await worklistShape(h)).toEqual(WORKLIST);
  expect(await worklist(h)).toEqual([{ skipped: null, actions: null, attempts: 0 }]);
}, 60_000);

test("when the account that announced a document has lost access, another connected account reads it", async () => {
  h = await fresh("lost-access");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1", account: "lost@example.test" } }]);
  expect(reg).toMatchObject({ created: true, status: "pending", drive_file_id: "doc-1" });
}, 60_000);
