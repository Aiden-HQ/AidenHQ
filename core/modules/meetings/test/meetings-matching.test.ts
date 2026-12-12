import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { meetingsWorld } from "./world.ts";
import { type Dict, EVENT, EXTRACTION, run, store, published, attachedTo, dana, type Ev, cal, type MatchRow, MATCH_ROWS, WORKLIST, sha256, worklistShape, ledger, worklist, shipped, release, LEDGER_ROWS } from "./meetings-kit.ts";

// One world for the journeys that only call tools, emptied before each; they use their own ids and read only theirs. A journey that runs
// the source's passes moves the world's clock and the source's jobs, which a restore does not rewind: each boots a world of its own (listed first).
const fresh = sharedWorld<HostWorld, [group?: string]>(
  () => meetingsWorld(),
  undefined,
  { key: (group = "") => group },
);

let h: HostWorld;

for (const row of MATCH_ROWS) {
  test(`matching: ${row.name}`, async () => {
    h = await fresh();
    const registered: string[] = [];
    const match = async (file: string, events: Ev[], hints: MatchRow["hints"], publish = false) => {
      const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: file } }]);
      const source_id = String(d?.source_id);
      registered.push(source_id);
      const [m] = await run(h, [
        { tool: "meeting_match", args: { source_id, calendar_status: "ok", events: events.map(cal), ...(hints ? { hints } : {}) } },
        ...(publish ? [{ tool: "meeting_publish", args: { source_id, extraction: EXTRACTION } }] : []),
      ]);
      return m;
    };
    if (row.after) {
      const first = await match(row.after.file ?? row.file, row.after.events, row.after.hints, row.after.publish);
      expect(first).toMatchObject({ status: "matched", event_id: row.after.events[0]?.id });
    }
    const m = await match(row.file, row.events, row.hints);
    // A revised file is a new source, never the one already matched.
    if (row.after && (row.after.file ?? row.file) === row.file) expect(registered[1]).not.toBe(registered[0]);
    if (row.matches) {
      expect(m).toMatchObject({ status: "matched", event_id: row.matches });
      if (row.strong) expect(Number(m?.score)).toBeGreaterThanOrEqual(75);
      if (row.publish) {
        const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: String(registered.at(-1)), extraction: EXTRACTION } }]);
        expect(pub).toMatchObject({ meeting_id: row.matches, state: "published" });
      }
    } else if (row.status) {
      expect(m?.status).toBe(row.status);
      expect(m?.event_id).toBeUndefined();
    } else {
      for (const id of row.never ?? []) expect(m?.event_id).not.toBe(id);
      if (!row.anyStatus) expect(["needs_review", "unmatched"]).toContain(String(m?.status));
    }
  }, 90_000);
}

// A file reused later the same day asks for the calendar around its edit; without the calendar it waits instead of carrying.
test("matching: a file reused later the same day asks for the calendar around its edit, and without it waits instead of carrying", async () => {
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

for (const row of LEDGER_ROWS) {
  test(`an install whose ledger holds ${row.name} loads, and its upgrade converges the worklist on the new 0007`, async () => {
    const { root, dir } = shipped(row.expandOnly);
    const w = await hostWorld({ dirs: { official: root }, livenessMs: 5_000, review: async () => ({ decision: "approve", reason: "test" }) });
    let again: Awaited<ReturnType<HostWorld["restart"]>> | undefined;
    try {
      expect(Object.fromEntries(w.host.registry.refused)).toEqual({});
      expect(w.host.registry.modules.has("meetings")).toBe(true);
      expect(sha256(readFileSync(join(dir, "0006_worklist.sql")))).toBe(row.sha);
      expect(await ledger(w)).toContainEqual({ file: "0006_worklist.sql", sha256: row.sha });
      if (row.first) expect(await worklist(w)).toEqual([row.first]);
      release(dir);
      again = await w.restart();
      expect(Object.fromEntries(again.modules?.registry.refused ?? [])).toEqual({});
      expect(again.modules?.registry.modules.has("meetings")).toBe(true);
      expect(await ledger(w)).toContainEqual({ file: "0006_worklist.sql", sha256: row.sha });
      expect(await ledger(w)).toContainEqual({ file: "0007_worklist_converge.sql", sha256: sha256(readFileSync(join(dir, "0007_worklist_converge.sql"))) });
      expect(await worklistShape(w)).toEqual(WORKLIST);
      expect((await store(w, "select is_nullable from information_schema.columns where table_schema = 'mod_meetings' and table_name = 'files' and column_name = 'why'"))[0]).toEqual({ is_nullable: "YES" });
      expect(await worklist(w)).toEqual([{ skipped: null, actions: null, attempts: 0 }]);
    } finally {
      await again?.close();
      await w.close();
    }
  }, 120_000);
}
