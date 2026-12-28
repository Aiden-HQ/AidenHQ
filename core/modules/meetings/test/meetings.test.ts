import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { DECLARED } from "../src/worker.ts";
import { taskFor } from "../src/subscriber.ts";
import { createTask } from "../../../src/work/index.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { saveSetting } from "../../../test/module-world.ts";
import { meetingsWorld } from "./world.ts";
import { type Dict, EVENT, startedDaysAgo, OTHER, EXTRACTION, attempt, run, connect, store, tick, published, HAND_ACTIONS, handEdit, HAND_ROWS, dana, WORKLIST, sha256, A_SHA, worklistShape, ledger, worklist, setCalendarEvent } from "./meetings-kit.ts";

// One world for the journeys that only call tools, emptied before each; they use their own ids and read only theirs. A journey that runs
// the source's passes moves the world's clock and the source's jobs, which a restore does not rewind: each boots a world of its own (listed first).
const fresh = sharedWorld<HostWorld, [group?: string]>(
  () => meetingsWorld(),
  undefined,
  { key: (group = "") => group },
);

let h: HostWorld;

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
  // A clean install records the restored 0006 and its 0007 together and has the worklist shape the code reads.
  expect(await ledger(h)).toContainEqual({ file: "0006_worklist.sql", sha256: A_SHA });
  expect((await ledger(h)).map((r) => r.file)).toContain("0007_worklist_converge.sql");
  expect(await worklistShape(h)).toEqual(WORKLIST);
  expect(await worklist(h)).toEqual([{ skipped: null, actions: null, attempts: 0 }]);
}, 60_000);

test("with bulk ingest off, a Meet transcript read in pages becomes one note, one src_meetings row and one routine run", async () => {
  h = await fresh("bulk-off");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  expect(reg).toMatchObject({ created: true, status: "pending", title_hint: "Launch review", date_hint: "2026-12-07", drive_file_id: "doc-1" });
  const id = String(reg?.source_id);
  // The owner's open to-dos: only one asked before the meeting can have been settled in it.
  const todo = async (title: string, when: string) => {
    const task = await h!.tx((w) => createTask(w, { title, assignee: { user: h!.ownerId }, by: { kind: "system" }, authority: "external" }));
    await h!.q("update core.tasks set created_at = $2 where id = $1", [task, when]);
  };
  await todo("Pick the launch venue", "2026-12-01T00:00:00Z");
  await todo("Asked after the meeting", "2027-01-01T00:00:00Z");
  const [read, match, pub] = await run(h, [
    { tool: "source_read", args: { source_id: id } },
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  // Both pages, whole, fenced as untrusted.
  expect(String(read?.content)).toContain("I will book the venue for the offsite.");
  expect(String(read?.content)).toMatch(/^<untrusted-[0-9a-f]{8} source="drive:/);
  expect(match).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(pub).toMatchObject({ meeting_id: "evt-1", title: "Launch review", actions: 2, state: "published", owner_tasks: [{ title: "Pick the launch venue", since: "2026-12-01T00:00:00.000Z" }] });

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
  // Every word must be there, in any order and across title and text; a word that is nowhere finds nothing.
  const search = async (query: string) => (((await run(h!, [{ tool: "meeting_notes_search", args: { query } }]))[0]?.meetings ?? []) as Dict[]).map((m) => m.meeting_id);
  expect(await search("budget")).toEqual(["evt-1"]);
  expect(await search('finance "Launch review" budget')).toEqual(["evt-1"]);
  expect(await search("budget zeppelin")).toEqual([]);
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
  // A to-do the meeting may have settled is answered again on a repeat publish: a run whose first answer was lost asks once more.
  const task = await h.tx((w) => createTask(w, { title: "Pick the launch venue", assignee: { user: (h as HostWorld).ownerId }, by: { kind: "system" }, authority: "external" }));
  await h.q("update core.tasks set created_at = '2026-12-01T00:00:00Z' where id = $1", [task]);
  // A re-extraction that only reorders the actions keeps their keys and the note.
  const [again, republish] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  expect(again).toMatchObject({ created: false, source_id: id });
  expect(republish).toMatchObject({ state: "unchanged", owner_tasks: [{ title: "Pick the launch venue" }] });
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
  // The matcher never overrides the owner's answer while the owner's event is still offered.
  const [rematch] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT, OTHER] } }]);
  expect(rematch).toMatchObject({ status: "matched", event_id: "evt-2" });

  const [empty] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-empty" } }]);
  const eid = String(empty?.source_id);
  const [noNote, off] = await run(h, [
    { tool: "meeting_resolve", args: { source_id: eid, choice: "unscheduled" } },
    { tool: "meeting_resolve", args: { source_id: eid, choice: "unscheduled", note: "Coffee with Dana about the offsite" } },
  ]);
  expect(String(noNote?.refused)).toMatch(/note/);
  expect(off).toMatchObject({ status: "matched", unscheduled: true });
  expect(await store(h, `select user_note from mod_meetings.sources where id = '${eid}'`)).toEqual([{ user_note: "Coffee with Dana about the offsite" }]);
  expect(await store(h, `select status, event_id, decided_by from mod_meetings.decisions where source_id = '${eid}'`)).toEqual([
    { status: "matched", event_id: `unscheduled:${eid}`, decided_by: "owner" },
  ]);
  expect(await store(h, `select title from mod_meetings.meetings where id = 'unscheduled:${eid}'`)).toEqual([{ title: "Coffee with Dana about the offsite" }]);
  const [stub] = await run(h, [{ tool: "meeting_publish", args: { source_id: eid, title: "Coffee with Dana" } }]);
  expect(stub).toMatchObject({ title: "Coffee with Dana", actions: 0, state: "published" });
  // The owner's words for an off-calendar meeting are content: an extraction built from them is kept, not stubbed.
  const [emptySecond] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-empty-second" } }]);
  const [ownerOff, ownerPub] = await run(h, [
    { tool: "meeting_resolve", args: { source_id: String(emptySecond?.source_id), choice: "unscheduled", note: "Agreed to send the budget to finance by Friday" } },
    { tool: "meeting_publish", args: { source_id: String(emptySecond?.source_id), title: "Budget catch-up", extraction: { ...EXTRACTION, actions: [EXTRACTION.actions[0]] } } },
  ]);
  expect(ownerOff).toMatchObject({ status: "matched", unscheduled: true });
  expect(ownerPub).toMatchObject({ title: "Budget catch-up", actions: 1, state: "published" });
  expect(await store(h, `select extraction->>'summary' as summary from mod_meetings.meetings where id = '${String(ownerPub?.meeting_id)}'`)).toEqual([
    { summary: EXTRACTION.summary },
  ]);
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

test("a Gemini notes document holding only generated-notes boilerplate publishes the no-content stub, while a real summary still needs an extraction", async () => {
  h = await fresh();
  const [real] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-summary-notes" } }]);
  const rid = String(real?.source_id);
  const [realMatch, refused] = await run(h, [
    { tool: "meeting_match", args: { source_id: rid, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: rid } },
  ]);
  expect(realMatch).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(refused).toEqual({ refused: "an extraction is required for the first publish" });

  // A notice followed by real content is content, never the boilerplate-only stub.
  const [action] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-none-but-action" } }]);
  const aid = String(action?.source_id);
  const [, actionRefused] = await run(h, [
    { tool: "meeting_match", args: { source_id: aid, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: aid } },
  ]);
  expect(actionRefused).toEqual({ refused: "an extraction is required for the first publish" });

  const [boilerplate] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-boilerplate-notes" } }]);
  const id = String(boilerplate?.source_id);
  const [match, pub, note] = await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id } },
    { tool: "meeting_note_read", args: { meeting_id: "evt-1" } },
  ]);
  expect(match).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(pub).toMatchObject({ meeting_id: "evt-1", actions: 0, state: "published" });
  expect(String(note?.content)).toContain("No content captured in this recording");
  expect(await store(h, "select published_at is not null as published, extraction->>'summary' as summary from mod_meetings.meetings where id = 'evt-1'")).toEqual([
    { published: true, summary: "No content captured in this recording; the source document was empty or contained no usable transcript." },
  ]);
  // A model-supplied extraction never turns boilerplate into content: the module publishes the stub.
  const secondEvent = { ...EVENT, id: "evt-board", title: "Board sync", start: "2026-12-08T06:00:00Z", end: "2026-12-08T06:45:00Z" };
  const [second] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-boilerplate-second" } }]);
  const [, secondPub] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(second?.source_id), calendar_status: "ok", events: [secondEvent] } },
    { tool: "meeting_publish", args: { source_id: String(second?.source_id), extraction: { ...EXTRACTION, actions: [EXTRACTION.actions[0]] } } },
  ]);
  expect(secondPub).toMatchObject({ meeting_id: "evt-board", actions: 0, state: "published" });
  expect(await store(h, "select extraction->>'summary' as summary from mod_meetings.meetings where id = 'evt-board'")).toEqual([
    { summary: "No content captured in this recording; the source document was empty or contained no usable transcript." },
  ]);
}, 60_000);

test("the backfill re-queues only the newest boilerplate revision linked to an unpublished meeting, never an owner's or agent's drop", async () => {
  h = await fresh();
  const boilerplate = [
    "Summary",
    "No summary, details, or next steps were generated because there was not enough conversation in a supported language.",
    "",
    "Details",
    "No details were generated because there was not enough conversation in a supported language.",
    "",
    "Next steps",
    "No next steps were generated because there was not enough conversation in a supported language.",
  ].join("\n");
  const meeting = (id: string, title: string, hour: string) => `('${id}','${title}','2026-11-26T${hour}:00:00Z','2026-11-26T${hour}:30:00Z')`;
  await store(h, `
    insert into mod_meetings.meetings (id, title, start_at, end_at) values
      ${meeting("evt-bf-new", "Liquidity", "09")},
      ${meeting("evt-bf-old", "Older revision", "10")},
      ${meeting("evt-bf-owner", "Owner ignored", "11")},
      ${meeting("evt-bf-agent", "Agent set aside", "12")},
      ${meeting("evt-bf-real", "Real summary", "13")},
      ${meeting("evt-bf-pub", "Already published", "14")},
      ${meeting("evt-bf-empty", "Whitespace empty", "15")},
      ${meeting("evt-bf-rematch", "Unmatched decision", "07")},
      ${meeting("evt-bf-trailing", "Trailing newline", "16")};
    insert into mod_meetings.sources (id, file_id, version, title, modified_at, content, content_hash, status, detail, fails, next_at) values
      ('bf-older','drive-bf','r1','Liquidity - Notes by Gemini','2026-11-26T08:00:00Z','${boilerplate}','h-older','ignored','no usable content',2,null),
      ('bf-newest','drive-bf','r2','Liquidity - Notes by Gemini','2026-11-26T08:00:00Z','${boilerplate}','h-newest','ignored','no usable content',3,null),
      ('bf-owner','drive-owner','r1','Owner ignored - Notes by Gemini','2026-11-26T10:00:00Z','${boilerplate}','h-owner','ignored','owner ignored it',0,null),
      ('bf-agent','drive-agent','r1','Agent set aside - Notes by Gemini','2026-11-26T11:00:00Z','${boilerplate}','h-agent','ignored','agent set it aside',0,null),
      ('bf-real','drive-real','r1','Real summary - Notes by Gemini','2026-11-26T12:00:00Z','Summary: The team agreed to ship the beta.','h-real','ignored','not matched',0,null),
      ('bf-published','drive-pub','r1','Already published - Notes by Gemini','2026-11-26T13:00:00Z','${boilerplate}','h-pub','processed','published',0,null),
      ('bf-empty','drive-empty','r1','Whitespace empty - Notes by Gemini','2026-11-26T14:00:00Z',E' \\n\\t ','h-empty','processed',null,0,null),
      ('bf-rematch','drive-rematch','r1','Unmatched decision - Notes by Gemini','2026-11-26T06:00:00Z','${boilerplate}','h-rematch','ignored','not matched',0,null),
      ('bf-trailing','drive-trailing','r1','Trailing newline - Notes by Gemini','2026-11-26T15:00:00Z',E'Summary\\nNo summary was generated.\\nDetails\\nNo details were generated.\\nNext steps\\nNo next steps were generated\\n','h-trailing','ignored','no usable content',0,null);
    insert into mod_meetings.decisions (source_id, status, decided_by) values
      ('bf-older','matched','matcher'),
      ('bf-newest','matched','matcher'),
      ('bf-owner','ignored','owner'),
      ('bf-agent','ignored','agent'),
      ('bf-real','ignored','matcher'),
      ('bf-published','matched','matcher'),
      ('bf-empty','matched','matcher'),
      ('bf-rematch','unmatched','matcher'),
      ('bf-trailing','matched','matcher');
    insert into mod_meetings.meeting_sources (meeting_id, source_id) values
      ('evt-bf-new','bf-newest'),
      ('evt-bf-old','bf-older'),
      ('evt-bf-owner','bf-owner'),
      ('evt-bf-agent','bf-agent'),
      ('evt-bf-real','bf-real'),
      ('evt-bf-pub','bf-published'),
      ('evt-bf-empty','bf-empty'),
      ('evt-bf-rematch','bf-rematch'),
      ('evt-bf-trailing','bf-trailing');
    insert into mod_meetings.publications (meeting_id, rev, actions) values ('evt-bf-pub', 1, '[]');
  `);

  const migration = readFileSync(new URL("../migrations/0010_backfill_boilerplate_sources.sql", import.meta.url), "utf8");
  await store(h, `set local search_path = mod_meetings;\n${migration}`);

  const rows = await store(h, `
    select id, status, detail, fails, claim, claim_until, coalesce(next_at = '-infinity'::timestamptz, false) as due, next_at is null as off
    from mod_meetings.sources order by id
  `);
  expect(rows).toEqual([
    { id: "bf-agent", status: "ignored", detail: "agent set it aside", fails: 0, claim: null, claim_until: null, due: false, off: true },
    { id: "bf-empty", status: "matched", detail: null, fails: 0, claim: null, claim_until: null, due: true, off: false },
    { id: "bf-newest", status: "matched", detail: null, fails: 0, claim: null, claim_until: null, due: true, off: false },
    { id: "bf-older", status: "ignored", detail: "no usable content", fails: 2, claim: null, claim_until: null, due: false, off: true },
    { id: "bf-owner", status: "ignored", detail: "owner ignored it", fails: 0, claim: null, claim_until: null, due: false, off: true },
    { id: "bf-published", status: "processed", detail: "published", fails: 0, claim: null, claim_until: null, due: false, off: true },
    { id: "bf-real", status: "ignored", detail: "not matched", fails: 0, claim: null, claim_until: null, due: false, off: true },
    { id: "bf-rematch", status: "unmatched", detail: null, fails: 0, claim: null, claim_until: null, due: true, off: false },
    { id: "bf-trailing", status: "matched", detail: null, fails: 0, claim: null, claim_until: null, due: true, off: false },
  ]);
  const [scan] = await run(h, [{ tool: "meetings_scan", args: {} }]);
  // A matched revision is owed a publish (the boilerplate now stubs); an unmatched one is re-matched.
  expect(((scan?.work ?? []) as Dict[]).map((w) => [w.source_id, w.next_step])).toEqual([
    ["bf-newest", "read the source with source_read, then call meeting_publish with the extraction"],
    ["bf-empty", "read the source with source_read, then call meeting_publish with the extraction"],
    ["bf-rematch", "fetch calendar events in calendar_window (as drive_account), then call meeting_match"],
    ["bf-trailing", "read the source with source_read, then call meeting_publish with the extraction"],
  ]);
}, 60_000);

test("the 0013 migration makes sources waiting on the matcher due now and leaves reviews and finished rows alone", async () => {
  h = await fresh("hint-requeue-migration");
  await store(h, `
    insert into mod_meetings.sources (id, file_id, version, title, modified_at, content, content_hash, status, next_at, claim, claim_until) values
      ('h-pending','doc-pending','r1','Atlas (2026-06-16 22:29 IST) - Notes by Gemini','2026-06-16T17:10:00Z','c','h1','pending', now() + interval '1 hour', 'run-1', now() + interval '10 minutes'),
      ('h-unmatched','doc-unmatched','r1','Atlas 2 (2026-06-16 22:29 IST) - Notes by Gemini','2026-06-16T17:10:00Z','c','h2','unmatched', now() + interval '2 hours', null, null),
      ('h-matched','doc-matched','r1','Atlas 3 (2026-06-16 22:29 IST) - Notes by Gemini','2026-06-16T17:10:00Z','c','h3','matched', null, null, null),
      ('h-review-matcher','doc-review-matcher','r1','Atlas 4 (2026-06-16 22:29 IST) - Notes by Gemini','2026-06-16T17:10:00Z','c','h4','needs_review', null, null, null),
      ('h-review-owner','doc-review-owner','r1','Atlas 5 (2026-06-16 22:29 IST) - Notes by Gemini','2026-06-16T17:10:00Z','c','h5','needs_review', null, null, null),
      ('h-processed','doc-processed','r1','Atlas 6 (2026-06-16 22:29 IST) - Notes by Gemini','2026-06-16T17:10:00Z','c','h6','processed', null, null, null);
    insert into mod_meetings.decisions (source_id, status, decided_by) values
      ('h-review-matcher','needs_review','matcher'),
      ('h-review-owner','needs_review','owner');
  `);
  const migration = readFileSync(new URL("../migrations/0013_refresh_title_hints.sql", import.meta.url), "utf8");
  await store(h, `set local search_path = mod_meetings;\n${migration}`);
  expect(await store(h, `select id, status, coalesce(next_at = '-infinity'::timestamptz, false) as due, next_at is null as off, claim, claim_until
    from mod_meetings.sources order by id`)).toEqual([
    { id: "h-matched", status: "matched", due: true, off: false, claim: null, claim_until: null },
    { id: "h-pending", status: "pending", due: true, off: false, claim: null, claim_until: null },
    { id: "h-processed", status: "processed", due: false, off: true, claim: null, claim_until: null },
    { id: "h-review-matcher", status: "needs_review", due: false, off: true, claim: null, claim_until: null },
    { id: "h-review-owner", status: "needs_review", due: false, off: true, claim: null, claim_until: null },
    { id: "h-unmatched", status: "unmatched", due: true, off: false, claim: null, claim_until: null },
  ]);
  // The matcher-waiting rows are due now; reviews stay listed waiting on the owner; a processed row is not handed out.
  const [scan] = await run(h, [{ tool: "meetings_scan", args: {} }]);
  expect(((scan?.work ?? []) as Dict[]).map((w) => w.source_id)).toEqual(["h-pending", "h-unmatched", "h-matched", "h-review-matcher", "h-review-owner"]);
}, 60_000);

test("the 0015 migration turns legacy worklist sentinels into real due times without disturbing live claims", async () => {
  h = await fresh("worklist-due-migration");
  await store(h, `
    insert into mod_meetings.meetings (id, title, start_at, end_at) values ('m-due', 'Due', now(), now());
    insert into mod_meetings.files (file_id, next_at, claim_until) values
      ('file-claimed', '-infinity', now() + interval '20 minutes'),
      ('file-open', '-infinity', null);
    insert into mod_meetings.sources (id, file_id, version, title, modified_at, content, content_hash, status, next_at, claim_until) values
      ('source-claimed', 'doc-claimed', 'r1', 'Doc', now(), 'c', 'h-claimed', 'pending', '-infinity', now() + interval '20 minutes'),
      ('source-open', 'doc-open', 'r1', 'Doc', now(), 'c', 'h-open', 'pending', '-infinity', null);
    insert into mod_meetings.publications (meeting_id, rev, actions, next_at, claim_until) values
      ('m-due', 1, '[]', '-infinity', now() + interval '20 minutes');
  `);
  const migration = readFileSync(new URL("../migrations/0015_worklist_due.sql", import.meta.url), "utf8");
  await store(h, `set local search_path = mod_meetings;\n${migration}`);
  const checks = "next_at = '-infinity'::timestamptz as legacy, next_at > now() - interval '1 minute' as recent, claim_until > now() as live_claim";
  expect(await store(h, `select file_id, ${checks} from mod_meetings.files order by file_id`)).toEqual([
    { file_id: "file-claimed", legacy: false, recent: true, live_claim: true },
    { file_id: "file-open", legacy: false, recent: true, live_claim: null },
  ]);
  expect(await store(h, `select id, ${checks} from mod_meetings.sources order by id`)).toEqual([
    { id: "source-claimed", legacy: false, recent: true, live_claim: true },
    { id: "source-open", legacy: false, recent: true, live_claim: null },
  ]);
  expect(await store(h, `select meeting_id, ${checks} from mod_meetings.publications`)).toEqual([
    { meeting_id: "m-due", legacy: false, recent: true, live_claim: true },
  ]);
}, 60_000);

test("the 0011 backfill settles a file read at its last announcement and keeps a later listing owed until it is read again", async () => {
  h = await fresh("file-revisions-migration");
  await store(h, `
    insert into mod_meetings.sources (id, file_id, version, title, modified_at, content, content_hash, status) values
      ('s-settled','doc-1','r1','Launch review - Transcript','2026-12-07T06:50:00Z','c','h1','processed'),
      ('s-rearmed','doc-notes','r1','Launch review - Notes by Gemini','2026-12-07T06:50:00Z','c','h2','processed'),
      ('s-refused','doc-refused','r1','Launch review - Notes by Gemini','2026-12-07T06:50:00Z','c','h3','processed');
    insert into mod_meetings.files (file_id, title, listed_at, read_at, next_at, fails, why) values
      ('doc-1','Launch review - Transcript','2026-12-07T06:50:00Z','2026-12-07T07:00:00Z',null,0,null),
      ('doc-notes','Launch review - Notes by Gemini','2026-12-07T08:00:00Z','2026-12-07T07:00:00Z','-infinity',3,null),
      ('doc-refused','Launch review - Notes by Gemini','2026-12-07T06:50:00Z','2026-12-07T07:30:00Z',now() + interval '24 hours',1,'Google API 404: File not found'),
      ('doc-unread','Launch review - Transcript',null,null,'-infinity',0,null);
  `);
  const migration = readFileSync(new URL("../migrations/0011_file_revisions.sql", import.meta.url), "utf8");
  await store(h, `set local search_path = mod_meetings;\n${migration}`);
  expect(await store(h, `select file_id, listed_revision, read_revision, next_at is null as off, coalesce(next_at = '-infinity'::timestamptz, false) as due,
      next_at > now() + interval '23 hours' as retry_kept
    from mod_meetings.files order by file_id`)).toEqual([
    { file_id: "doc-1", listed_revision: "r1", read_revision: "r1", off: true, due: false, retry_kept: null },
    { file_id: "doc-notes", listed_revision: null, read_revision: null, off: false, due: true, retry_kept: false },
    { file_id: "doc-refused", listed_revision: null, read_revision: null, off: false, due: false, retry_kept: true },
    { file_id: "doc-unread", listed_revision: null, read_revision: null, off: false, due: true, retry_kept: false },
  ]);
  // Drive versions order numerically, modified times chronologically, opaque ids in order; a mixed pair is unknown and due.
  expect(await store(h, `select mod_meetings.revision_newer('10', '9') as numeric_newer,
    mod_meetings.revision_newer('2026-12-07T07:00:00Z', '2026-12-07T06:50:00Z') as time_newer,
    mod_meetings.revision_newer('r2', 'r1') as opaque_newer,
    mod_meetings.revision_newer('9', '2026-12-07T06:50:00Z') as mixed_newer,
    mod_meetings.revision_comparable('9', '2026-12-07T06:50:00Z') as mixed_comparable,
    mod_meetings.revision_comparable('10', '9') as numeric_comparable`)).toEqual([{ numeric_newer: true, time_newer: true, opaque_newer: true, mixed_newer: true, mixed_comparable: false, numeric_comparable: true }]);
  // A confirming read settles the row the later log time re-armed; a replay of that revision does not re-arm it.
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-notes" } }]);
  expect(await store(h, "select read_revision, next_at from mod_meetings.files where file_id = 'doc-notes'")).toEqual([{ read_revision: "r1", next_at: null }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [{ position: "1", source: "google_workspace", connection: "google_workspace", kind: "drive_file", at: "2026-12-07T09:00:00Z", body: { id: "doc-notes", object: "doc-notes", text: "Launch review - Notes by Gemini", revision: "r1", data: { file_id: "doc-notes", mime_type: "application/vnd.google-apps.document" } } }] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files where file_id = 'doc-notes'")).toEqual([{ next_at: null }]);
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

for (const row of HAND_ROWS) {
  test(`a publish over a hand-edited note: ${row.name}`, async () => {
    h = await fresh();
    const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
    const id = String(reg?.source_id);
    await run(h, [
      { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
      { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
    ]);
    const note = await handEdit(h, row.lines);
    const meeting = () => store(h, "select note, extraction, (select count(*)::int from mod_meetings.publications p where p.meeting_id = 'evt-1') as pubs from mod_meetings.meetings where id = 'evt-1'");
    const [before] = await meeting();
    const [pub, acts] = await run(h, [
      { tool: "meeting_publish", args: { source_id: id, extraction: { ...EXTRACTION, ...row.extraction } } },
      { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
    ]);
    if (row.refused) {
      expect(String(pub?.refused)).toContain(row.refused);
      expect(String(pub?.refused)).toContain("keep_as_prose");
      expect(await meeting()).toEqual([before]);
      // The retry that names the action in the extraction takes it in, under its own key, and leaves the note as written.
      const resolved = { ...EXTRACTION, actions: [...EXTRACTION.actions, { owner: "Mudit", action: "Self-review the deck", deadline: null }] };
      const [again, list] = await run(h, [
        { tool: "meeting_publish", args: { source_id: id, extraction: resolved } },
        { tool: "meeting_actions", args: { meeting_id: "evt-1" } },
      ]);
      expect(again).toMatchObject({ state: "kept_user_edits", actions: 3 });
      const actions = (list?.actions ?? []) as Dict[];
      expect(actions.map((a) => a.owner)).toEqual(["Sam Owner", "Dana Example", "Mudit"]);
      expect(String(actions[2]?.key)).toMatch(/^[0-9a-f]{12}$/);
      expect(new Set(actions.map((a) => a.key)).size).toBe(3);
      expect((await meeting())[0]).toMatchObject({ note, pubs: 2 });
      return;
    }
    expect(pub).toMatchObject({ meeting_id: "evt-1", state: row.state, actions: 2 });
    expect(((acts?.actions ?? []) as Dict[]).map((a) => a.owner)).toEqual(row.owners ?? []);
    const [after] = await meeting();
    expect(after).toMatchObject({ note, pubs: row.pubs ?? 2 });
    const prose = row.extraction?.keep_as_prose as string[] | undefined;
    if (prose) expect((after?.extraction as { keep_as_prose?: string[] }).keep_as_prose).toEqual(prose);
  }, 60_000);
}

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

test("correcting an action's owner drops the earlier ownership flag, so filing reads the corrected name under the same key; other corrections keep it", async () => {
  h = await fresh();
  const [t] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(t?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const actions = async () => ((await store(h, "select extraction from mod_meetings.meetings where id = 'evt-1'"))[0]?.extraction as { actions: { owner: string; mine?: boolean; key: string }[] }).actions;
  const [sam, dana] = await actions();
  expect([sam, dana]).toMatchObject([{ owner: "Sam Owner", mine: true }, { owner: "Dana Example", mine: false }]);
  // A correction elsewhere in the action leaves the flags alone.
  await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Send the budget", replace: "Send the budget numbers" } }]);
  expect((await actions()).map((a) => a.mine)).toEqual([true, false]);
  // Handing Sam's action to Dana, and Dana's to Sam, drops each flag: filing reads the corrected owner.
  await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Sam Owner", replace: "Alex Smith" } }, { tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Dana Example", replace: "Sam Owner" } }]);
  const after = await actions();
  expect(after.map((a) => [a.owner, a.mine])).toEqual([["Alex Smith", undefined], ["Sam Owner", undefined]]);
  expect(after.map((a) => a.key)).toEqual([sam!.key, dana!.key]);
}, 60_000);

test("a correction to an action's deadline rewrites the (due: …) tail and keeps due in step", async () => {
  h = await fresh();
  const [t] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(t?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  type Stored = { actions: { owner: string; action: string; key: string; deadline: string | null; due?: string | null }[] };
  const row = async () => (await store(h, "select note, extraction from mod_meetings.meetings where id = 'evt-1'"))[0] as { note: string; extraction: Stored };
  const before = await row();
  const key = before.extraction.actions[0]!.key;
  const [sam, dana] = before.extraction.actions;

  // Wording inside the speaker's deadline matches both the field and its rendered tail, and counts once for the deadline.
  const [inner] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Friday", replace: "Monday" } }]);
  expect(inner).toMatchObject({ meeting_id: "evt-1", replaced: 2 });
  const afterInner = await row();
  expect(afterInner.note).toContain("- [ ] Sam Owner — Send the budget to finance (due: Monday)");
  expect(afterInner.note).not.toContain("(due: Friday)");
  expect(afterInner.extraction.actions[0]).toMatchObject({ owner: sam!.owner, action: sam!.action, deadline: "Monday", key });
  expect(afterInner.extraction.actions[0]).not.toHaveProperty("due");
  expect(afterInner.extraction.actions[1]).toEqual(dana);

  // A find naming the rendered wrapper updates the deadline, and an ISO deadline sets due to the same date.
  const [wrapped] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "(due: Monday)", replace: "(due: 2026-12-14)" } }]);
  expect(wrapped).toMatchObject({ meeting_id: "evt-1", replaced: 1 });
  const afterWrapper = await row();
  expect(afterWrapper.note).toContain("(due: 2026-12-14)");
  expect(afterWrapper.extraction.actions[0]).toMatchObject({ deadline: "2026-12-14", due: "2026-12-14", key });
  expect(afterWrapper.extraction.actions[1]).toEqual(dana);

  // A date-shaped but impossible deadline is stored as wording only, never promoted to due.
  const [badDate] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "(due: 2026-12-14)", replace: "(due: 2026-13-01)" } }]);
  expect(badDate).toMatchObject({ meeting_id: "evt-1", replaced: 1 });
  const afterBadDate = await row();
  expect(afterBadDate.note).toContain("(due: 2026-13-01)");
  expect(afterBadDate.extraction.actions[0]).toMatchObject({ deadline: "2026-13-01", key });
  expect(afterBadDate.extraction.actions[0]).not.toHaveProperty("due");

  // A replacement that would break the fixed `(due: …)` wrapper is refused and changes nothing.
  const [partial] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "due: ", replace: "deadline: " } }]);
  expect(String(partial?.refused)).toMatch(/replace the whole tail/);
  expect(await row()).toEqual(afterBadDate);
  const [broken] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "(due: 2026-13-01)", replace: "by Monday" } }]);
  expect(String(broken?.refused)).toMatch(/replace the whole tail/);
  expect(await row()).toEqual(afterBadDate);

  // Replacing the wrapper with nothing removes the action's deadline and its stale due.
  const [removed] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "(due: 2026-13-01)", replace: "" } }]);
  expect(removed).toMatchObject({ meeting_id: "evt-1", replaced: 1 });
  const afterRemoved = await row();
  expect(afterRemoved.note).toContain("- [ ] Sam Owner — Send the budget to finance\n");
  expect(afterRemoved.note).not.toContain("(due:");
  expect(afterRemoved.extraction.actions[0]).toMatchObject({ deadline: null, key });
  expect(afterRemoved.extraction.actions[0]).not.toHaveProperty("due");
  expect(afterRemoved.extraction.actions[1]).toEqual(dana);
}, 60_000);

test("a correction to an action's deadline in a hand-edited note corrects the extraction and leaves the note as written", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  const note = await handEdit(h, HAND_ACTIONS);
  const [fixed] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "(due: Friday)", replace: "(due: Monday)" } }]);
  expect(fixed).toMatchObject({ meeting_id: "evt-1", replaced: 1 });
  expect(String(fixed?.note)).toMatch(/hand is unchanged/);
  const [row] = await store(h, "select note, extraction from mod_meetings.meetings where id = 'evt-1'");
  expect(row?.note).toBe(note);
  const actions = (row?.extraction as { actions: { owner: string; deadline: string | null; key: string; due?: string }[] }).actions;
  expect(actions[0]).toMatchObject({ owner: "Sam Owner", deadline: "Monday" });
  expect(actions[0]).not.toHaveProperty("due");
  expect(actions[1]).toMatchObject({ owner: "Dana Example", deadline: null });
}, 60_000);

test("a published note exposes its edit surface and every rendered line stays clear of the false not-in-note refusal", async () => {
  h = await fresh();
  const [transcript, notes] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const tid = String(transcript?.source_id);
  const nid = String(notes?.source_id);
  const extraction = { ...EXTRACTION, decisions: [{ text: "Ship the beta on Monday", kind: "probable" as const }] };
  await run(h, [
    { tool: "meeting_match", args: { source_id: tid, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: tid, extraction } },
    { tool: "meeting_match", args: { source_id: nid, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: nid, extraction } },
  ]);
  const [read] = await run(h, [{ tool: "meeting_note_read", args: { meeting_id: "evt-1" } }]);
  expect(read?.edit_surface).toEqual({
    editable: ["title", "summary", "decisions", "actions", "open_questions", "context", "people"],
    generated: ["date/time/timezone/attendees header", "## Source section", "section headings", "list/checkbox/em-dash formatting", "(probable) prefixes", "None recorded"],
  });
  expect(read?.sources).toMatchObject([
    { source_id: tid, link: "https://docs.example.test/doc-1", status: "processed" },
    { source_id: nid, link: "https://docs.example.test/doc-notes", status: "processed" },
  ]);
  const content = String(read?.content);
  const note = content.slice(content.indexOf("\n") + 1, content.lastIndexOf("\n"));
  const lines = note.split("\n").filter((line) => line.trim().length > 0);
  const results = await run(
    h,
    lines.map((line) => ({ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: line, replace: line } })),
  );
  for (const result of results) expect(String(result?.refused ?? "")).not.toContain("not in the meeting's note");
  const refusedFor = (line: string) => String(results[lines.indexOf(line)]?.refused ?? "");
  expect(refusedFor(lines.find((line) => line.startsWith("# ")) ?? "")).toMatch(/title/i);
  expect(refusedFor(lines.find((line) => /^\d{4}-\d{2}-\d{2} /.test(line)) ?? "")).toMatch(/header.*meeting_refresh/i);
  expect(refusedFor("## Summary")).toMatch(/heading/i);
  expect(refusedFor("## Source")).toMatch(/meeting_source_unlink/);
  expect(refusedFor(lines.find((line) => line.startsWith("- Google Drive:")) ?? "")).toMatch(/meeting_source_unlink.*sources/);
  expect(refusedFor(lines.find((line) => line.startsWith("- [ ] ")) ?? "")).toMatch(/formatting/i);
  expect(refusedFor(lines.find((line) => line.startsWith("- (probable)")) ?? "")).toMatch(/probable/i);
  expect(refusedFor("- None recorded")).toMatch(/None recorded/);
  const [marker] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "- ", replace: "" } }]);
  expect(String(marker?.refused)).toMatch(/list|formatting/i);
  expect(String(marker?.refused)).not.toContain("not in the meeting's note");
  expect(await store(h, "select note from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ note }]);

  const [titleFix, bodyFix] = await run(h, [
    { tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Launch review", replace: "Launch review final" } },
    { tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Monday", replace: "Tuesday" } },
  ]);
  expect(titleFix).toMatchObject({ meeting_id: "evt-1" });
  expect(bodyFix).toMatchObject({ meeting_id: "evt-1" });
  expect(String((await store(h, "select note from mod_meetings.meetings where id = 'evt-1'"))[0]?.note)).toContain("# Launch review final");
  expect(await store(h, "select title from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ title: "Launch review final" }]);
}, 60_000);

test("a meeting-row refresh re-renders a published note, while a hand-edited note stays as written", async () => {
  h = await fresh();
  const [first, second] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const firstId = String(first?.source_id);
  const secondId = String(second?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: firstId, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [EVENT] } },
  ]);
  const [before] = await store(h, "select note, note_hash, extraction from mod_meetings.meetings where id = 'evt-1'");
  expect(String(before?.note)).not.toContain("doc-notes");
  const moved = {
    ...EVENT,
    title: "Launch review rescheduled",
    start: "2026-12-07T06:30:00Z",
    end: "2026-12-07T07:15:00Z",
    timezone: "Asia/Dubai",
    attendees: [...EVENT.attendees, { name: "Bob Example", email: "bob@example.test" }],
    html_link: "https://calendar.example.test/evt-1",
  };
  const [refreshed] = await run(h, [{ tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [moved] } }]);
  expect(refreshed).toMatchObject({ status: "matched", event_id: "evt-1" });
  const [after] = await store(h, "select note, note_hash, extraction, title from mod_meetings.meetings where id = 'evt-1'");
  expect(after?.note_hash).not.toBe(before?.note_hash);
  expect(String(after?.note)).toContain("# Launch review rescheduled");
  expect(String(after?.note)).toContain("2026-12-07 10:30–11:15 (Asia/Dubai) · Dana Example, Bob Example");
  expect(String(after?.note)).toContain("- calendar: https://calendar.example.test/evt-1");
  expect(String(after?.note)).toContain("doc-1");
  expect(String(after?.note)).not.toContain("doc-notes");
  expect(after?.extraction).toEqual(before?.extraction);
  const [readAfter] = await run(h, [{ tool: "meeting_note_read", args: { meeting_id: "evt-1" } }]);
  const calendarLine = String(readAfter?.content).split("\n").find((line) => line.startsWith("- calendar:")) ?? "";
  expect(calendarLine).toBe("- calendar: https://calendar.example.test/evt-1");
  const [calendarFix] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: calendarLine, replace: "" } }]);
  expect(String(calendarFix?.refused)).toMatch(/calendar/i);
  expect(String(calendarFix?.refused)).not.toContain("not in the meeting's note");

  const handWritten = await handEdit(h, HAND_ACTIONS);
  const movedAgain = { ...moved, title: "Launch review moved again", start: "2026-12-07T07:00:00Z", end: "2026-12-07T07:45:00Z" };
  await run(h, [{ tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [movedAgain] } }]);
  expect(await store(h, "select note, note_hash, title from mod_meetings.meetings where id = 'evt-1'")).toEqual([
    { note: handWritten, note_hash: "edited", title: "Launch review moved again" },
  ]);
}, 60_000);

test("unlinking a duplicate Drive source removes its Source line, survives a re-render, and refuses the last live source", async () => {
  h = await fresh();
  const [first, second] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const firstId = String(first?.source_id);
  const secondId = String(second?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: firstId, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: secondId, extraction: EXTRACTION } },
  ]);
  const [before] = await store(h, "select note from mod_meetings.meetings where id = 'evt-1'");
  expect(String(before?.note)).toContain("doc-1");
  expect(String(before?.note)).toContain("doc-notes");
  const [read] = await run(h, [{ tool: "meeting_note_read", args: { meeting_id: "evt-1" } }]);
  const linked = (read?.sources ?? []) as Dict[];
  const duplicate = linked.find((s) => String(s.link).endsWith("/doc-notes"));
  expect(duplicate).toMatchObject({ source_id: secondId, status: "processed" });

  const [unlinked] = await run(h, [{ tool: "meeting_source_unlink", args: { meeting_id: "evt-1", source_id: String(duplicate?.source_id) } }]);
  expect(unlinked).toMatchObject({ meeting_id: "evt-1", source_id: secondId, status: "unlinked" });
  const [afterUnlink] = await store(h, "select note, deleted from mod_meetings.meetings where id = 'evt-1'");
  expect(afterUnlink?.deleted).toBe(false);
  expect(String(afterUnlink?.note)).toContain("doc-1");
  expect(String(afterUnlink?.note)).not.toContain("doc-notes");
  expect(await store(h, `select status, next_at from mod_meetings.sources where id = '${secondId}'`)).toEqual([{ status: "processed", next_at: null }]);
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${secondId}'`)).toEqual([]);
  const [afterRead] = await run(h, [{ tool: "meeting_note_read", args: { meeting_id: "evt-1" } }]);
  expect(((afterRead?.sources ?? []) as Dict[]).map((s) => s.source_id)).toEqual([firstId]);

  const [republished] = await run(h, [{ tool: "meeting_publish", args: { source_id: firstId, extraction: { ...EXTRACTION, summary: "The team re-published after dedupe." } } }]);
  expect(republished).toMatchObject({ meeting_id: "evt-1", state: "published" });
  const republishedNote = String((await store(h, "select note from mod_meetings.meetings where id = 'evt-1'"))[0]?.note);
  expect(republishedNote).toContain("The team re-published after dedupe.");
  expect(republishedNote).not.toContain("doc-notes");

  const [refused] = await run(h, [{ tool: "meeting_source_unlink", args: { meeting_id: "evt-1", source_id: firstId } }]);
  expect(String(refused?.refused)).toMatch(/last live source/);
  expect(await store(h, "select deleted from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ deleted: false }]);
  expect(await store(h, "select count(*)::int as n from mod_meetings.meeting_sources where meeting_id = 'evt-1'")).toEqual([{ n: 1 }]);
  const [scan] = await run(h, [{ tool: "meetings_scan", args: {} }]);
  expect(((scan?.work ?? []) as Dict[]).some((w) => w.source_id === secondId)).toBe(false);
}, 60_000);

test("unlinking a source leaves a hand-edited note as written and still keeps the source processed", async () => {
  h = await fresh();
  const [first, second] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const firstId = String(first?.source_id);
  const secondId = String(second?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: firstId, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: secondId, extraction: EXTRACTION } },
  ]);
  const handWritten = await handEdit(h, HAND_ACTIONS);
  const [unlinked] = await run(h, [{ tool: "meeting_source_unlink", args: { meeting_id: "evt-1", source_id: secondId } }]);
  expect(unlinked).toMatchObject({ meeting_id: "evt-1", source_id: secondId, status: "unlinked" });
  expect(String(unlinked?.note)).toMatch(/hand is unchanged/i);
  expect(await store(h, "select note, note_hash from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ note: handWritten, note_hash: "edited" }]);
  expect(await store(h, `select status, next_at from mod_meetings.sources where id = '${secondId}'`)).toEqual([{ status: "processed", next_at: null }]);
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${secondId}'`)).toEqual([]);
}, 60_000);

test("unlinking refuses a matched source whose revision has not been published", async () => {
  h = await fresh();
  const [first, second] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const firstId = String(first?.source_id);
  const secondId = String(second?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: firstId, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [EVENT] } },
  ]);
  const [refused] = await run(h, [{ tool: "meeting_source_unlink", args: { meeting_id: "evt-1", source_id: secondId } }]);
  expect(String(refused?.refused)).toMatch(/only a processed source/);
  expect(await store(h, `select status from mod_meetings.sources where id = '${secondId}'`)).toEqual([{ status: "matched" }]);
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${secondId}'`)).toEqual([{ meeting_id: "evt-1" }]);
}, 60_000);

test("meeting_refresh re-renders a published note from its calendar event and preserves a corrected title", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  await store(h, "update mod_meetings.meetings set note = replace(note, '2026-12-07 06:00–06:45', '2026-12-07 05:00–05:45'), note_hash = 'stale' where id = 'evt-1'");
  const [repaired] = await run(h, [{ tool: "meeting_refresh", args: { meeting_id: "evt-1" } }]);
  expect(repaired).toMatchObject({ meeting_id: "evt-1", note_changed: true });
  const [repairedNote] = await store(h, "select note, note_hash from mod_meetings.meetings where id = 'evt-1'");
  expect(String(repairedNote?.note)).toContain("2026-12-07 06:00–06:45 (UTC)");
  expect(String(repairedNote?.note)).not.toContain("2026-12-07 05:00–05:45 (UTC)");
  expect(repairedNote?.note_hash).not.toBe("stale");

  const allDay = { ...EVENT, all_day: true, title: "Launch review (all day)", start: "2026-12-07", end: "2026-12-08" };
  await setCalendarEvent(h, "evt-1", allDay);
  const [allDayRefused] = await run(h, [{ tool: "meeting_refresh", args: { meeting_id: "evt-1" } }]);
  expect(String(allDayRefused?.refused)).toMatch(/all-day/i);
  expect(await store(h, `select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at, title from mod_meetings.meetings where id = 'evt-1'`)).toEqual([
    { start_at: "2026-12-07T06:00:00.000Z", title: "Launch review" },
  ]);

  const moved = {
    ...EVENT,
    title: "Launch review rescheduled",
    start: "2026-12-07T06:30:00Z",
    end: "2026-12-07T07:15:00Z",
    timezone: "Asia/Dubai",
    attendees: [...EVENT.attendees, { name: "Bob Example", email: "bob@example.test" }],
    html_link: "https://calendar.example.test/evt-1",
  };
  await setCalendarEvent(h, "evt-1", moved);
  const [refreshed] = await run(h, [{ tool: "meeting_refresh", args: { meeting_id: "evt-1" } }]);
  expect(refreshed).toMatchObject({ meeting_id: "evt-1", title: "Launch review rescheduled", timezone: "Asia/Dubai", note_changed: true });
  const [after] = await store(h, "select note, note_hash, extraction from mod_meetings.meetings where id = 'evt-1'");
  expect(String(after?.note)).toContain("# Launch review rescheduled");
  expect(String(after?.note)).toContain("2026-12-07 10:30–11:15 (Asia/Dubai) · Dana Example, Bob Example");
  expect(String(after?.note)).toContain("- calendar: https://calendar.example.test/evt-1");

  const [titleFix] = await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "Launch review rescheduled", replace: "Launch review final" } }]);
  expect(titleFix).toMatchObject({ meeting_id: "evt-1" });
  const movedAgain = {
    ...moved,
    title: "Calendar title should not overwrite",
    start: "2026-12-07T07:00:00Z",
    end: "2026-12-07T07:45:00Z",
    attendees: [...EVENT.attendees, { name: "Alex Smith", email: "alex@example.test" }],
  };
  await setCalendarEvent(h, "evt-1", movedAgain);
  const [again] = await run(h, [{ tool: "meeting_refresh", args: { meeting_id: "evt-1" } }]);
  expect(again).toMatchObject({ meeting_id: "evt-1", title: "Launch review final", note_changed: true });
  const [final] = await store(h, "select note, title, extraction from mod_meetings.meetings where id = 'evt-1'");
  expect(final?.title).toBe("Launch review final");
  const finalNote = String(final?.note);
  expect(finalNote).toContain("# Launch review final");
  expect(finalNote).toContain("2026-12-07 11:00–11:45 (Asia/Dubai) · Dana Example, Alex Smith");
  expect(finalNote).not.toContain("Calendar title should not overwrite");
  expect(final?.extraction).toEqual(after?.extraction);

  await store(h, "update mod_meetings.meetings set deleted = true where id = 'evt-1'");
  const [retired] = await run(h, [{ tool: "meeting_refresh", args: { meeting_id: "evt-1" } }]);
  expect(String(retired?.refused)).toMatch(/retired/);
  expect(await store(h, "select deleted from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ deleted: true }]);
}, 60_000);

test("a refresh never cites a matched revision that is not published, even after it is set aside", async () => {
  h = await fresh();
  const [first, second] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-1" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-notes" } },
  ]);
  const firstId = String(first?.source_id);
  const secondId = String(second?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: firstId, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: secondId, calendar_status: "ok", events: [EVENT] } },
  ]);
  const [readBefore] = await run(h, [{ tool: "meeting_note_read", args: { meeting_id: "evt-1" } }]);
  expect(((readBefore?.sources ?? []) as Dict[]).map((s) => s.source_id)).toEqual([firstId]);
  const moved = { ...EVENT, title: "Launch review rescheduled", start: "2026-12-07T06:30:00Z", end: "2026-12-07T07:15:00Z" };
  await setCalendarEvent(h, "evt-1", moved);
  const [refreshed] = await run(h, [{ tool: "meeting_refresh", args: { meeting_id: "evt-1" } }]);
  expect(refreshed).toMatchObject({ meeting_id: "evt-1", note_changed: true });
  expect(String((await store(h, "select note from mod_meetings.meetings where id = 'evt-1'"))[0]?.note)).not.toContain("doc-notes");

  const [aside] = await run(h, [{ tool: "source_set_aside", args: { source_id: secondId, reason: "duplicate notes document" } }]);
  expect(aside).toMatchObject({ source_id: secondId, status: "ignored" });
  await setCalendarEvent(h, "evt-1", { ...moved, start: "2026-12-07T07:00:00Z", end: "2026-12-07T07:45:00Z" });
  await run(h, [{ tool: "meeting_refresh", args: { meeting_id: "evt-1" } }]);
  const [row] = await store(h, "select note, deleted from mod_meetings.meetings where id = 'evt-1'");
  expect(row?.deleted).toBe(false);
  expect(String(row?.note)).toContain("doc-1");
  expect(String(row?.note)).not.toContain("doc-notes");
}, 60_000);

test("a call-ended refresh keeps the owner's timezone when the calendar event has none", async () => {
  h = await fresh();
  await saveSetting(h, "timezone", "Asia/Dubai");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  expect(String((await store(h, "select note from mod_meetings.meetings where id = 'evt-1'"))[0]?.note)).toContain("2026-12-07 10:00–10:45 (Asia/Dubai)");
  const moved = { ...EVENT, start: "2026-12-07T06:30:00Z", end: "2026-12-07T07:15:00Z" };
  const r = await h.host.workers.invoke("meetings", "subscriber:meetings.on_call", {
    events: [{
      position: "call-ended-1",
      source: "calls",
      connection: "meetings",
      kind: "calls.ended",
      body: { call: "call-1", title: "Launch review", start: "2026-12-07T06:00:00Z", ended: "2026-12-07T06:45:00Z", event: moved, text: "Dana Example: The launch checklist is ready." },
    }],
  }, 20_000);
  if (!("ok" in r)) throw new Error(`subscriber failed: ${r.why}`);
  const [after] = await store(h, "select note from mod_meetings.meetings where id = 'evt-1'");
  expect(String(after?.note)).toContain("2026-12-07 10:30–11:15 (Asia/Dubai)");
  expect(String(after?.note)).not.toContain("(UTC)");
}, 60_000);
