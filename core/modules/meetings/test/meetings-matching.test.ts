import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { saveSetting } from "../../../test/module-world.ts";
import { meetingsWorld } from "./world.ts";
import { type Dict, EVENT, EXTRACTION, run, setCalendarEvent, store, published, attachedTo, attachment, dana, type Ev, cal, lg, weekly, type MatchRow, MATCH_ROWS, WORKLIST, sha256, worklistShape, ledger, worklist, shipped, release, LEDGER_ROWS } from "./meetings-kit.ts";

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

// A source registered before ambiguous IST/CST abbreviations resolved keeps its stale hints in the row; a scan, an
// unchanged re-registration and matching all read the title through the current parser and save the refreshed hints.
test("a source with stale title hints is re-windowed, re-matched and has its hints refreshed", async () => {
  h = await fresh();
  await saveSetting(h, "timezone", "America/New_York");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-ist" } }]);
  const id = String(reg?.source_id);
  const window = { start: "2026-06-16T15:29:00.000Z", end: "2026-06-16T18:29:00.000Z" };
  expect(reg).toMatchObject({ date_hint: "2026-06-16", calendar_window: window });
  const oldHints = { title_hint: "Atlas", date_hint: "2026-06-16", start_hint: "2026-06-17T02:29:00.000Z" };
  const freshHints = { title_hint: "Atlas", date_hint: "2026-06-16", start_hint: "2026-06-16T16:59:00.000Z" };
  const stored = async () => (await store(h!, `select hints from mod_meetings.sources where id = '${id}'`))[0]?.hints;
  const stale = async () => void (await store(h, `update mod_meetings.sources set hints = '${JSON.stringify(oldHints)}' where id = '${id}'`));

  await stale();
  // Scanning builds the calendar window from the title, not the stale stored hints.
  const [scan] = await run(h, [{ tool: "meetings_scan", args: {} }]);
  expect(((scan?.work ?? []) as Dict[]).find((w) => w.source_id === id)?.calendar_window).toEqual(window);
  expect(await stored()).toEqual(oldHints);

  // Re-registering unchanged content refreshes the stored hints.
  await stale();
  const [again] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-ist" } }]);
  expect(again).toMatchObject({ created: false, source_id: id, calendar_window: window });
  expect(await stored()).toEqual(freshHints);

  // Matching uses the fresh hints and persists them even when the row is stale.
  await stale();
  const event = cal({ id: "evt-atlas", title: "Atlas", start: "2026-06-16T17:00:00Z", end: "2026-06-16T17:30:00Z" });
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-atlas" });
  expect(await stored()).toEqual(freshHints);
}, 90_000);

// Resolving an off-calendar source places the meeting at the title's instant: a stale hint would put it on the wrong day.
test("resolving an off-calendar source refreshes its stale title hints", async () => {
  h = await fresh();
  await saveSetting(h, "timezone", "America/New_York");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-ist" } }]);
  const id = String(reg?.source_id);
  await store(h, `update mod_meetings.sources set hints = '{"title_hint":"Atlas","date_hint":"2026-06-16","start_hint":"2026-06-17T02:29:00.000Z"}' where id = '${id}'`);
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "unscheduled", note: "Atlas launch review with Dana" } }]);
  expect(resolved).toMatchObject({ status: "matched", unscheduled: true });
  expect(await store(h, `select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at from mod_meetings.meetings where id = 'unscheduled:${id}'`)).toEqual([
    { start_at: "2026-06-16T16:59:00.000Z" },
  ]);
  expect((await store(h, `select hints from mod_meetings.sources where id = '${id}'`))[0]?.hints).toEqual({
    title_hint: "Atlas",
    date_hint: "2026-06-16",
    start_hint: "2026-06-16T16:59:00.000Z",
  });
}, 90_000);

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
  // A review waits for the owner's answer: the agent cannot set it aside.
  const [aside] = await run(h, [{ tool: "source_set_aside", args: { source_id: String(d?.source_id), reason: "no note needed" } }]);
  expect(String(aside?.refused)).toMatch(/needs_review/);
  expect(await store(h, `select status from mod_meetings.sources where id = '${String(d?.source_id)}'`)).toEqual([{ status: "needs_review" }]);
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
  const [emptyMatch] = await run(h, [{ tool: "meeting_match", args: { source_id: String(empty?.source_id), calendar_status: "ok", events: [] } }]);
  expect(emptyMatch).toMatchObject({ status: "ignored", next_step: "none (write nothing for this source)" });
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

test("a pending revision can be set aside on the agent's decision and is no longer listed", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const [aside] = await run(h, [{ tool: "source_set_aside", args: { source_id: id, reason: "historical resync older than the last processed meeting" } }]);
  expect(aside).toMatchObject({ source_id: id, status: "ignored" });
  expect(await store(h, "select status, next_at from mod_meetings.sources where id = '" + id + "'")).toEqual([{ status: "ignored", next_at: null }]);
  const [decided] = await store(h, "select decided_by, explanation from mod_meetings.decisions where source_id = '" + id + "'");
  expect(decided).toMatchObject({ decided_by: "agent" });
  expect(String(decided?.explanation)).toContain("historical resync older than the last processed meeting");
  const [scan] = await run(h, [{ tool: "meetings_scan", args: { claim: "pending-aside" } }]);
  expect((scan?.work as Dict[]).some((w) => w.source_id === id)).toBe(false);
}, 60_000);

test("a pending revision holding the owner's stale review decision cannot be set aside by the agent", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const x = { ...EVENT, id: "evt-x" };
  const y = { ...EVENT, id: "evt-y" };
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [x, y] } }]);
  const n = ((review?.candidates ?? []) as Dict[]).find((c) => c.event_id === "evt-x")?.n;
  const [picked] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: `pick ${String(n)}` } }]);
  expect(picked).toMatchObject({ status: "matched", event_id: "evt-x" });
  // The owner's chosen occurrence moves off the source's title time; matching without the calendar keeps the owner's review pending.
  await store(h, `update mod_meetings.decisions set candidates = (select jsonb_agg(case when c->>'event_id' = 'evt-x' then jsonb_set(jsonb_set(c, '{start}', '"2026-12-07T12:00:00Z"'), '{end}', '"2026-12-07T13:00:00Z"') else c end order by ord) from jsonb_array_elements(candidates) with ordinality as t(c, ord)) where source_id = '${id}'`);
  const [pending] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } }]);
  expect(pending).toMatchObject({ status: "pending" });
  expect(await store(h, `select status from mod_meetings.sources where id = '${id}'`)).toEqual([{ status: "pending" }]);
  expect(await store(h, `select status, decided_by from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "needs_review", decided_by: "owner" }]);
  const [aside] = await run(h, [{ tool: "source_set_aside", args: { source_id: id, reason: "historical resync older than the last processed meeting" } }]);
  expect(String(aside?.refused)).toMatch(/needs_review/);
  expect(await store(h, `select status from mod_meetings.sources where id = '${id}'`)).toEqual([{ status: "pending" }]);
  expect(await store(h, `select status, decided_by from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "needs_review", decided_by: "owner" }]);
}, 60_000);

test("setting aside a matched revision unlinks it without tombstoning a published meeting held by another source", async () => {
  h = await fresh();
  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const firstId = String(first?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: firstId, extraction: EXTRACTION } },
  ]);
  const [other] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-notes" } }]);
  const otherId = String(other?.source_id);
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: otherId, calendar_status: "ok", events: [EVENT] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-1" });
  const [aside] = await run(h, [{ tool: "source_set_aside", args: { source_id: otherId, reason: "historical resync older than the last processed meeting" } }]);
  expect(aside).toMatchObject({ source_id: otherId, status: "ignored" });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${otherId}'`)).toEqual([]);
  expect(await store(h, `select count(*)::int as n from mod_meetings.meeting_sources where meeting_id = 'evt-1' and source_id = '${firstId}'`)).toEqual([{ n: 1 }]);
  expect(await store(h, "select deleted from mod_meetings.meetings where id = 'evt-1'")).toEqual([{ deleted: false }]);
  const [decided] = await store(h, `select decided_by, explanation from mod_meetings.decisions where source_id = '${otherId}'`);
  expect(decided).toMatchObject({ decided_by: "agent" });
  expect(String(decided?.explanation)).toContain("historical resync older than the last processed meeting");
  // The published revision stays settled.
  const [processed] = await run(h, [{ tool: "source_set_aside", args: { source_id: firstId, reason: "set aside again" } }]);
  expect(String(processed?.refused)).toMatch(/processed/);
}, 90_000);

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

type StoredEvent = ReturnType<typeof cal>;

const storedCandidate = (e: StoredEvent) => ({
  event_id: e.id,
  title: e.title,
  start: e.start,
  end: e.end,
  score: 80,
  components: { temporal: 50, title: 20, attendees: 15, filename: 5, link: 0 },
  explicit_link: false,
  notes: [],
  event: e,
});

// A stored match decision pointing at an occurrence, without going through the matcher (a legacy wrong match).
const seedStaleMatch = async (x: HostWorld, sourceId: string, e: StoredEvent, opts: { candidates?: StoredEvent[]; decidedBy?: "matcher" | "owner" } = {}) => {
  const candidates = opts.candidates ?? [e];
  const decidedBy = opts.decidedBy ?? "matcher";
  await x.db.owner.tx(async (t) => {
    await t.query(
      `insert into mod_meetings.meetings (id, title, start_at, end_at, attendees, dated) values ($1, $2, $3, $4, '[]', true)
       on conflict (id) do update set title = excluded.title, start_at = excluded.start_at, end_at = excluded.end_at, deleted = false`,
      [e.id, e.title, e.start, e.end],
    );
    await t.query(
      `insert into mod_meetings.decisions (source_id, status, score, event_id, candidates, explanation, decided_by) values ($1, 'matched', 80, $2, $3, 'stale stored match', $4)
       on conflict (source_id) do update set status = excluded.status, score = excluded.score, event_id = excluded.event_id, candidates = excluded.candidates, explanation = excluded.explanation, decided_by = excluded.decided_by`,
      [sourceId, e.id, JSON.stringify(candidates.map(storedCandidate)), decidedBy],
    );
    await t.query("delete from mod_meetings.meeting_sources where source_id = $1", [sourceId]);
    await t.query("insert into mod_meetings.meeting_sources (meeting_id, source_id) values ($1, $2) on conflict do nothing", [e.id, sourceId]);
    await t.query("update mod_meetings.sources set status = 'matched', detail = null, next_at = '-infinity', fails = 0, claim = null, claim_until = null where id = $1", [sourceId]);
  });
};

test("a stale matcher match is re-scored to the offered event and unlinked from the stale occurrence", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const x = { ...EVENT, id: "evt-x" };
  const [first] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [x] } }]);
  expect(first).toMatchObject({ status: "matched", event_id: "evt-x" });
  // X is still offered but moved off this source's date/start evidence; Y fits.
  const movedX = { ...x, start: "2026-12-07T12:00:00Z", end: "2026-12-07T13:00:00Z" };
  const y = { ...EVENT, id: "evt-y" };
  const [second] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [movedX, y] } }]);
  expect(second).toMatchObject({ status: "matched", event_id: "evt-y" });
  expect(await store(h, `select event_id, decided_by from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ event_id: "evt-y", decided_by: "matcher" }]);
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${id}'`)).toEqual([{ meeting_id: "evt-y" }]);
  // X absent from the next calendar: the stored occurrence cannot pin the source.
  const z = { ...EVENT, id: "evt-z" };
  const [third] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [z] } }]);
  expect(third).toMatchObject({ status: "matched", event_id: "evt-z" });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${id}'`)).toEqual([{ meeting_id: "evt-z" }]);
}, 90_000);

test("a stale owner pick re-scores to review, never an automatic match under another event, and can be resolved and published", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const x = { ...EVENT, id: "evt-x" };
  const y = { ...EVENT, id: "evt-y" };
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [x, y] } }]);
  expect(review?.status).toBe("needs_review");
  const n = ((review?.candidates ?? []) as Dict[]).find((c) => c.event_id === "evt-x")?.n;
  const [picked] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: `pick ${String(n)}` } }]);
  expect(picked).toMatchObject({ status: "matched", event_id: "evt-x" });
  // Another source of the same occurrence stays linked when this one moves.
  const [other] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-notes" } }]);
  const otherId = String(other?.source_id);
  const [otherReview] = await run(h, [{ tool: "meeting_match", args: { source_id: otherId, calendar_status: "ok", events: [x] } }]);
  const otherN = ((otherReview?.candidates ?? []) as Dict[])[0]?.n;
  await run(h, [{ tool: "meeting_resolve", args: { source_id: otherId, choice: `pick ${String(otherN)}` } }]);
  // X moves off the source evidence and Y is a decisive match: the stale owner pick must go to review, not auto-match to Y.
  const movedX = { ...x, start: "2026-12-07T12:00:00Z", end: "2026-12-07T13:00:00Z" };
  const [rescore] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [movedX, y] } }]);
  expect(rescore).toMatchObject({ status: "needs_review" });
  expect(rescore?.event_id).toBeUndefined();
  const candidates = (rescore?.candidates ?? []) as Dict[];
  expect(candidates[0]).toMatchObject({ n: 1, event_id: "evt-y" });
  expect(await store(h, `select status, event_id, decided_by from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "needs_review", event_id: null, decided_by: "owner" }]);
  // Repeating the match keeps the owner-confirmation review instead of auto-matching to Y.
  const [again] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [movedX, y] } }]);
  expect(again).toMatchObject({ status: "needs_review" });
  expect(again?.event_id).toBeUndefined();
  expect(((again?.candidates ?? []) as Dict[])[0]).toMatchObject({ n: 1, event_id: "evt-y" });
  // Only this source's link to X is dropped; the meeting and the other source's link stay.
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${id}'`)).toEqual([]);
  expect(await store(h, `select count(*)::int as n from mod_meetings.meeting_sources where meeting_id = 'evt-x' and source_id = '${otherId}'`)).toEqual([{ n: 1 }]);
  expect(await store(h, "select count(*)::int as n from mod_meetings.meetings where id = 'evt-x' and not deleted")).toEqual([{ n: 1 }]);
  // Picking the fresh candidate resolves and publishes to Y.
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "pick 1" } }]);
  expect(resolved).toMatchObject({ status: "matched", event_id: "evt-y" });
  const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  expect(pub).toMatchObject({ meeting_id: "evt-y", state: "published" });
}, 90_000);

test("a stale owner pick is not re-pinned when the offered event no longer fits its source", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-attached" } }]);
  const id = String(d?.source_id);
  const event = cal({ id: "evt-cascade", title: "Cascade session", start: "2026-12-06T11:00:00Z", end: "2026-12-06T12:00:00Z", attached: "doc-attached" });
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-cascade" });
  // An explicit owner pick on the attached occurrence.
  const [picked] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "evt-cascade" } }]);
  expect(picked).toMatchObject({ status: "matched", event_id: "evt-cascade" });
  // The same (attached) event is offered at a time that no longer fits the source's title date/start.
  const moved = { ...event, start: "2026-12-07T12:00:00Z", end: "2026-12-07T13:00:00Z" };
  const [rescore] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [moved] } }]);
  expect(rescore).toMatchObject({ status: "needs_review" });
  expect(rescore?.event_id).toBeUndefined();
}, 90_000);

test("a later revision of a document without a title date still carries within the first-write lag", async () => {
  h = await fresh();
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-undated-rev" } }]);
  const first = String(v1?.source_id);
  const [m1] = await run(h, [{ tool: "meeting_match", args: { source_id: first, calendar_status: "ok", events: [EVENT] } }]);
  // A 45-point temporal-only candidate is below review and uncorroborated: unmatched, not an owner question.
  expect(m1).toMatchObject({ status: "unmatched" });
  const [picked] = await run(h, [{ tool: "meeting_resolve", args: { source_id: first, choice: "pick 1" } }]);
  expect(picked).toMatchObject({ status: "matched", event_id: "evt-1" });
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-undated-rev" } }]);
  const second = String(v2?.source_id);
  expect(second).not.toBe(first);
  // v2 was edited 09:30, within the 48-hour carry window though outside the meeting's 90-minute window.
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: second, calendar_status: "ok", events: [] } }]);
  expect(m2).toMatchObject({ status: "matched", event_id: "evt-1" });
}, 60_000);

test("a temporal-only candidate near review is unmatched, even when two close candidates share a weak title word", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-weak-overlap" } }]);
  const id = String(reg?.source_id);
  const review = cal({ id: "evt-launch-review", title: "Launch review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] });
  const roadmap = cal({ id: "evt-launch-roadmap", title: "Launch roadmap", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] });
  const [single] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [review] } }]);
  expect(single).toMatchObject({ status: "unmatched" });
  expect(Number(single?.score)).toBeGreaterThanOrEqual(55);
  expect(Number(single?.score)).toBeLessThan(75);
  const [pair] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [review, roadmap] } }]);
  expect(pair).toMatchObject({ status: "unmatched" });
  expect(Number(pair?.score)).toBeGreaterThanOrEqual(55);
  // A corroborated second candidate near an uncorroborated top is genuinely ambiguous.
  const danaCall = cal({ id: "evt-dana-call", title: "Something else", start: "2026-12-07T06:08:00Z", end: "2026-12-07T06:48:00Z", attendees: [dana] });
  const [corroboratedSecond] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [review, danaCall] } }]);
  expect(corroboratedSecond).toMatchObject({ status: "needs_review" });
}, 60_000);

test("an uncorroborated top candidate does not hide a corroborated lower one", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-weak-overlap-link" } }]);
  const id = String(reg?.source_id);
  const unrelated = cal({ id: "evt-launch-review", title: "Launch review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] });
  const linked = { ...cal({ id: "evt-meet-code", title: "Something else", start: "2026-12-07T06:10:00Z", end: "2026-12-07T06:50:00Z", attendees: [] }), meet_link: "https://meet.google.com/abc-defg-hij" };
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [unrelated, linked] } }]);
  expect(review).toMatchObject({ status: "needs_review" });
  expect(review?.event_id).toBeUndefined();
  expect(((review?.candidates ?? []) as Dict[]).map((c) => c.event_id).sort()).toEqual(["evt-launch-review", "evt-meet-code"]);
}, 60_000);

test("a corroborated candidate in the review range still goes to the owner", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-boundary-review" } }]);
  const id = String(reg?.source_id);
  const event = cal({ id: "evt-launch-review", title: "Launch review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] });
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event] } }]);
  expect(review).toMatchObject({ status: "needs_review", score: 60 });
  expect(review?.event_id).toBeUndefined();
}, 60_000);

test("a corroborated candidate with strong temporal proximity stays in review below the score threshold", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-meet-code" } }]);
  const id = String(reg?.source_id);
  const event = { ...EVENT, id: "evt-meet-code", title: "Launch review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [], meet_link: "https://meet.google.com/abc-defg-hij", attachments: [] };
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event] } }]);
  expect(review).toMatchObject({ status: "needs_review", score: 50 });
  expect(review?.event_id).toBeUndefined();
}, 60_000);

test("two corroborated candidates within the ambiguity margin stay in review", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-undated" } }]);
  const id = String(reg?.source_id);
  const a = cal({ id: "evt-coffee-a", title: "Coffee chat", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] });
  const b = cal({ id: "evt-coffee-b", title: "Coffee chat", start: "2026-12-07T06:05:00Z", end: "2026-12-07T06:50:00Z", attendees: [] });
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [a, b] } }]);
  expect(review).toMatchObject({ status: "needs_review" });
  expect(review?.event_id).toBeUndefined();
  expect(((review?.candidates ?? []) as Dict[]).map((c) => c.event_id).sort()).toEqual(["evt-coffee-a", "evt-coffee-b"]);
}, 60_000);

test("an agent resolves a document matching no calendar event off-calendar under its document title", async () => {
  h = await fresh();
  const [dated, undated] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-off-calendar-dated" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-undated" } },
  ]);
  const datedId = String(dated?.source_id);
  const undatedId = String(undated?.source_id);
  const [pending] = await run(h, [{ tool: "meeting_resolve", args: { source_id: datedId, choice: "off_calendar" } }]);
  expect(String(pending?.refused)).toMatch(/pending/);
  const [m1, m2] = await run(h, [
    { tool: "meeting_match", args: { source_id: datedId, calendar_status: "ok", calendar_complete: true, events: [] } },
    { tool: "meeting_match", args: { source_id: undatedId, calendar_status: "ok", calendar_complete: true, events: [] } },
  ]);
  expect(m1).toMatchObject({ status: "unmatched" });
  expect(m2).toMatchObject({ status: "unmatched" });
  const [resolvedDated, resolvedUndated] = await run(h, [
    { tool: "meeting_resolve", args: { source_id: datedId, choice: "off_calendar" } },
    { tool: "meeting_resolve", args: { source_id: undatedId, choice: "off_calendar" } },
  ]);
  expect(resolvedDated).toMatchObject({ status: "matched", event_id: `unscheduled:${datedId}`, unscheduled: true });
  expect(resolvedUndated).toMatchObject({ status: "matched", event_id: `unscheduled:${undatedId}`, unscheduled: true });
  expect(String(resolvedDated?.next_step)).toMatch(/meeting_publish/);
  expect(await store(h, `select title, to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at, dated from mod_meetings.meetings where id = 'unscheduled:${datedId}'`)).toEqual([
    { title: "Budget planning", start_at: "2026-12-08T06:00:00.000Z", dated: true },
  ]);
  expect(await store(h, `select title, to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at, dated from mod_meetings.meetings where id = 'unscheduled:${undatedId}'`)).toEqual([
    { title: "Coffee chat", start_at: "2026-12-07T06:20:00.000Z", dated: false },
  ]);
  expect(await store(h, `select user_note from mod_meetings.sources where id = '${datedId}'`)).toEqual([{ user_note: null }]);
  expect(await store(h, `select status, event_id, decided_by from mod_meetings.decisions where source_id = '${datedId}'`)).toEqual([
    { status: "matched", event_id: `unscheduled:${datedId}`, decided_by: "agent" },
  ]);
  const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: datedId, extraction: EXTRACTION } }]);
  expect(pub).toMatchObject({ meeting_id: `unscheduled:${datedId}`, title: "Budget planning", state: "published" });
  expect(await store(h, `select user_note from mod_meetings.sources where id = '${datedId}'`)).toEqual([{ user_note: null }]);
  const [processed] = await run(h, [{ tool: "meeting_resolve", args: { source_id: datedId, choice: "off_calendar" } }]);
  expect(String(processed?.refused)).toMatch(/processed/);
}, 60_000);

test("off_calendar refuses an unmatched result from an incomplete calendar", async () => {
  h = await fresh();
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-off-calendar-dated" } }]);
  const id = String(reg?.source_id);
  const [incomplete] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [] } }]);
  expect(incomplete).toMatchObject({ status: "unmatched" });
  expect(String(incomplete?.next_step)).toMatch(/incomplete/);
  const [refused] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "off_calendar" } }]);
  expect(String(refused?.refused)).toMatch(/complete calendar/);
  const [complete] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(complete).toMatchObject({ status: "unmatched" });
  expect(String(complete?.next_step)).toMatch(/off_calendar/);
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "off_calendar" } }]);
  expect(resolved).toMatchObject({ status: "matched", event_id: `unscheduled:${id}`, unscheduled: true });
}, 60_000);

test("the owner applies an unmatched later revision to a published note and it updates that note", async () => {
  h = await fresh();
  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const firstId = String(first?.source_id);
  const [m, p] = await run(h, [
    { tool: "meeting_match", args: { source_id: firstId, calendar_status: "ok", calendar_complete: true, events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: firstId, extraction: EXTRACTION } },
  ]);
  expect(m).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(p).toMatchObject({ meeting_id: "evt-1", state: "published" });
  const [notes] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-notes" } }]);
  const notesId = String(notes?.source_id);
  const [unmatched] = await run(h, [{ tool: "meeting_match", args: { source_id: notesId, calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(unmatched).toMatchObject({ status: "unmatched" });
  const [missing] = await run(h, [{ tool: "meeting_resolve", args: { source_id: notesId, choice: "apply evt-nope" } }]);
  expect(String(missing?.refused)).toMatch(/no meeting/);
  const [applied] = await run(h, [{ tool: "meeting_resolve", args: { source_id: notesId, choice: "apply evt-1" } }]);
  expect(applied).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(await store(h, `select status, event_id, decided_by from mod_meetings.decisions where source_id = '${notesId}'`)).toEqual([{ status: "matched", event_id: "evt-1", decided_by: "owner" }]);
  const revised = { ...EXTRACTION, summary: "The revised notes correct the summary." };
  const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: notesId, extraction: revised } }]);
  expect(pub).toMatchObject({ meeting_id: "evt-1", state: "published" });
  expect(await store(h, "select count(*)::int as n from mod_meetings.meetings where not deleted")).toEqual([{ n: 1 }]);
  const [again] = await run(h, [{ tool: "meeting_resolve", args: { source_id: notesId, choice: "apply evt-1" } }]);
  expect(String(again?.refused)).toMatch(/processed/);
}, 60_000);

test("off_calendar refuses a source that is not unmatched", async () => {
  h = await fresh();
  const [review] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-boundary-review" } }]);
  const reviewId = String(review?.source_id);
  const event = cal({ id: "evt-launch-review", title: "Launch review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] });
  await run(h, [
    { tool: "meeting_match", args: { source_id: reviewId, calendar_status: "ok", events: [event] } },
  ]);
  const [fromReview] = await run(h, [{ tool: "meeting_resolve", args: { source_id: reviewId, choice: "off_calendar" } }]);
  expect(String(fromReview?.refused)).toMatch(/needs_review/);

  const [ignored] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-off-calendar-dated" } }]);
  const ignoredId = String(ignored?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: ignoredId, calendar_status: "ok", events: [] } },
    { tool: "source_set_aside", args: { source_id: ignoredId, reason: "no note needed" } },
  ]);
  const [fromIgnored] = await run(h, [{ tool: "meeting_resolve", args: { source_id: ignoredId, choice: "off_calendar" } }]);
  expect(String(fromIgnored?.refused)).toMatch(/ignored/);

  const [first] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const firstId = String(first?.source_id);
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const [fromSuperseded] = await run(h, [{ tool: "meeting_resolve", args: { source_id: firstId, choice: "off_calendar" } }]);
  expect(String(fromSuperseded?.refused)).toMatch(/replaced/);
}, 60_000);

test("a stale owner review with no candidates refreshes when the calendar comes back", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const x = { ...EVENT, id: "evt-x" };
  const y = { ...EVENT, id: "evt-y" };
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [x, y] } }]);
  const n = ((review?.candidates ?? []) as Dict[]).find((c) => c.event_id === "evt-x")?.n;
  await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: `pick ${String(n)}` } }]);
  // The next calendar offers no events: the owner's stale pick becomes a review with nothing to choose.
  const [empty] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [] } }]);
  expect(empty).toMatchObject({ status: "needs_review" });
  expect(empty?.candidates).toEqual([]);
  // The calendar returns: the review refreshes its candidates instead of staying stuck empty, and never auto-matches.
  const [refreshed] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [x, y] } }]);
  expect(refreshed).toMatchObject({ status: "needs_review" });
  expect(refreshed?.event_id).toBeUndefined();
  expect(((refreshed?.candidates ?? []) as Dict[]).map((c) => c.event_id).sort()).toEqual(["evt-x", "evt-y"]);
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "pick 1" } }]);
  expect(resolved).toMatchObject({ status: "matched" });
}, 60_000);

test("a next-day correction of a late-attached document carries its occurrence forward", async () => {
  h = await fresh();
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-attached-rev" } }]);
  const first = String(v1?.source_id);
  const cascade = cal({ id: "evt-cascade", title: "Cascade session", start: "2026-12-06T11:00:00Z", end: "2026-12-06T12:00:00Z", attached: "doc-attached-rev" });
  const [m1] = await run(h, [{ tool: "meeting_match", args: { source_id: first, calendar_status: "ok", events: [cascade] } }]);
  expect(m1).toMatchObject({ status: "matched", event_id: "evt-cascade" });
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-attached-rev" } }]);
  const second = String(v2?.source_id);
  expect(second).not.toBe(first);
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: second, calendar_status: "ok", events: [] } }]);
  expect(m2).toMatchObject({ status: "matched", event_id: "evt-cascade" });
  // Re-checking the carried revision keeps the occurrence, with or without the calendar.
  const [m3, m4] = await run(h, [
    { tool: "meeting_match", args: { source_id: second, calendar_status: "ok", events: [cascade] } },
    { tool: "meeting_match", args: { source_id: second, calendar_status: "unavailable", events: [] } },
  ]);
  expect(m3).toMatchObject({ status: "matched", event_id: "evt-cascade" });
  expect(m4).toMatchObject({ status: "matched", event_id: "evt-cascade" });
}, 60_000);

test("a rescued late recurring-series notes match keeps publishing and survives re-matching without the calendar", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring-notes-late" } }]);
  const id = String(d?.source_id);
  const events = [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120")].map(cal);
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
  const [scan, again, noCalendar, pub] = await run(h, [
    { tool: "meetings_scan", args: {} },
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events } },
    { tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  expect(((scan?.work ?? []) as Dict[]).find((w) => w.source_id === id)?.next_step).toMatch(/meeting_publish/);
  expect(again).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
  expect(noCalendar).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
  expect(pub).toMatchObject({ meeting_id: "evt-weekly-20260106", state: "published" });
}, 90_000);

test("a correction to a rescued late recurring-series notes document keeps its occurrence", async () => {
  h = await fresh();
  const events = [weekly("2026-01-06", "doc-recurring-notes-fix"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120")].map(cal);
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring-notes-fix" } }]);
  const first = String(v1?.source_id);
  const [m1] = await run(h, [{ tool: "meeting_match", args: { source_id: first, calendar_status: "ok", events } }]);
  expect(m1).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
  await run(h, [{ tool: "meeting_publish", args: { source_id: first, extraction: EXTRACTION } }]);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring-notes-fix" } }]);
  const second = String(v2?.source_id);
  expect(second).not.toBe(first);
  const [m2, scan] = await run(h, [
    { tool: "meeting_match", args: { source_id: second, calendar_status: "ok", events } },
    { tool: "meetings_scan", args: {} },
  ]);
  expect(m2).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
  expect(((scan?.work ?? []) as Dict[]).find((w) => w.source_id === second)?.next_step).toMatch(/meeting_publish/);
}, 90_000);

test("a correction to a rescued late recurring-series notes document keeps its occurrence while an unrelated meeting fits the edit", async () => {
  h = await fresh();
  const atEdit = cal({ id: "evt-payroll", title: "Payroll", start: "2026-02-03T09:45:00Z", end: "2026-02-03T10:30:00Z", attendees: [] });
  const events = [weekly("2026-01-06", "doc-recurring-notes-fix-edit"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120"), atEdit].map(cal);
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring-notes-fix-edit" } }]);
  const first = String(v1?.source_id);
  const [m1] = await run(h, [{ tool: "meeting_match", args: { source_id: first, calendar_status: "ok", events } }]);
  expect(m1).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
  await run(h, [{ tool: "meeting_publish", args: { source_id: first, extraction: EXTRACTION } }]);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring-notes-fix-edit" } }]);
  const second = String(v2?.source_id);
  expect(second).not.toBe(first);
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: second, calendar_status: "ok", events } }]);
  expect(m2).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
}, 90_000);

test("a reused rescued notes document edited during a later occurrence does not reclaim its first occurrence", async () => {
  h = await fresh();
  const events = [weekly("2026-01-06", "doc-recurring-notes-reuse"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120"), weekly("2026-02-10", "doc-weekly-0210")].map(cal);
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring-notes-reuse" } }]);
  const first = String(v1?.source_id);
  const [m1] = await run(h, [{ tool: "meeting_match", args: { source_id: first, calendar_status: "ok", events } }]);
  expect(m1).toMatchObject({ status: "matched", event_id: "evt-weekly-20260106" });
  await run(h, [{ tool: "meeting_publish", args: { source_id: first, extraction: EXTRACTION } }]);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-recurring-notes-reuse" } }]);
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", events } }]);
  expect(m2?.event_id).not.toBe("evt-weekly-20260106");
}, 90_000);

const REVISED = {
  ...EXTRACTION,
  summary: "The team reviewed the launch checklist and added the Q1 roadmap.",
  actions: [
    ...EXTRACTION.actions,
    { owner: "Sam Owner", action: "Finalize the Q1 roadmap", deadline: "Friday", source_quote: "I will finalize the Q1 roadmap by Friday.", mine: true, due: "2026-12-18" },
  ],
};

async function firstRevision(x: HostWorld, file: string, event: ReturnType<typeof cal>): Promise<string> {
  const [v1] = await run(x, [{ tool: "source_register_drive_document", args: { file_id: file } }]);
  const id = String(v1?.source_id);
  const [matched] = await run(x, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", calendar_complete: true, events: [event] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: event.id });
  await run(x, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  return id;
}

test("a later revision of a published dated Gemini notes doc carries to its meeting beyond 48 hours and updates the note once", async () => {
  h = await fresh();
  const meeting = cal({
    id: "evt-all-hands-1214",
    series_id: "series-all-hands",
    title: "All Hands",
    start: "2026-12-14T15:30:00Z",
    end: "2026-12-14T17:00:00Z",
    attendees: [],
    attached: "doc-all-hands-late",
  });
  await firstRevision(h, "doc-all-hands-late", meeting);
  const [before] = await store(h, `select extraction from mod_meetings.meetings where id = '${meeting.id}'`);
  const keysBefore = (before?.extraction as { actions: { key: string }[] }).actions.map((a) => a.key);

  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-all-hands-late" } }]);
  const v2Id = String(v2?.source_id);
  const [m2, scan] = await run(h, [
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } },
    { tool: "meetings_scan", args: {} },
  ]);
  expect(m2).toMatchObject({ status: "matched", event_id: meeting.id });
  const item = ((scan?.work ?? []) as Dict[]).find((w) => w.source_id === v2Id);
  expect(item?.next_step).toMatch(/meeting_publish/);
  expect(((item?.known_actions ?? []) as Dict[]).map((a) => a.key)).toEqual(keysBefore);

  const [pub, again] = await run(h, [
    { tool: "meeting_publish", args: { source_id: v2Id, extraction: REVISED, ...(item?.known_rev !== undefined ? { known_rev: item.known_rev } : {}) } },
    { tool: "meeting_publish", args: { source_id: v2Id, extraction: REVISED } },
  ]);
  expect(pub).toMatchObject({ meeting_id: meeting.id, state: "published", actions: 3 });
  expect(again).toMatchObject({ meeting_id: meeting.id, state: "unchanged", actions: 3 });
  const [after] = await store(h, `select extraction, note from mod_meetings.meetings where id = '${meeting.id}'`);
  const actions = (after?.extraction as { actions: { key: string; action: string }[] }).actions;
  expect(actions.slice(0, 2).map((a) => a.key)).toEqual(keysBefore);
  expect(actions[2]?.action).toBe("Finalize the Q1 roadmap");
  expect(new Set(actions.map((a) => a.key)).size).toBe(3);
  expect(String(after?.note).match(/Finalize the Q1 roadmap/g)).toHaveLength(1);
  expect(await store(h, `select status, next_at from mod_meetings.sources where id = '${v2Id}'`)).toEqual([{ status: "processed", next_at: null }]);
  expect(await store(h, `select count(*)::int as n from mod_meetings.publications where meeting_id = '${meeting.id}'`)).toEqual([{ n: 2 }]);
  const [scanAfter] = await run(h, [{ tool: "meetings_scan", args: {} }]);
  expect(((scanAfter?.work ?? []) as Dict[]).some((w) => w.source_id === v2Id)).toBe(false);
}, 90_000);

test("re-matching a carried late Gemini notes revision against an occurrence-less calendar preserves the match and publishes once", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-rematch"));
  await firstRevision(h, "doc-late-rematch", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-rematch" } }]);
  const v2Id = String(v2?.source_id);
  const [first, again, noCalendar, scan] = await run(h, [
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } },
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } },
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "unavailable", events: [] } },
    { tool: "meetings_scan", args: {} },
  ]);
  expect(first).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(again).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(noCalendar).toMatchObject({ status: "matched", event_id: meeting.id });
  const item = ((scan?.work ?? []) as Dict[]).find((w) => w.source_id === v2Id);
  expect(item?.next_step).toMatch(/meeting_publish/);
  const [pub, repeated] = await run(h, [
    { tool: "meeting_publish", args: { source_id: v2Id, extraction: REVISED } },
    { tool: "meeting_publish", args: { source_id: v2Id, extraction: REVISED } },
  ]);
  expect(pub).toMatchObject({ meeting_id: meeting.id, state: "published", actions: 3 });
  expect(repeated).toMatchObject({ meeting_id: meeting.id, state: "unchanged", actions: 3 });
  const [after] = await store(h, `select extraction, note from mod_meetings.meetings where id = '${meeting.id}'`);
  expect(((after?.extraction as { actions: unknown[] }).actions).length).toBe(3);
  expect(String(after?.note).match(/Finalize the Q1 roadmap/g)).toHaveLength(1);
  expect(await store(h, `select count(*)::int as n from mod_meetings.publications where meeting_id = '${meeting.id}'`)).toEqual([{ n: 2 }]);
}, 90_000);

test("later series occurrences carrying their own distinct notes permit the late carry", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-distinct"));
  await firstRevision(h, "doc-late-distinct", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-distinct" } }]);
  const events = [weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120")].map(cal);
  const [matched, scan] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events } },
    { tool: "meetings_scan", args: {} },
  ]);
  expect(matched).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(((scan?.work ?? []) as Dict[]).find((w) => w.source_id === String(v2?.source_id))?.next_step).toMatch(/meeting_publish/);
}, 90_000);

test("a future series occurrence without notes does not veto the carry", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-future"));
  await firstRevision(h, "doc-late-future", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-future" } }]);
  const events = [weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-02-10")].map(cal);
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: meeting.id });
}, 90_000);

test("later series occurrences reusing this file or an ambiguous elapsed occurrence leave the old note untouched", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-reuse"));
  await firstRevision(h, "doc-late-reuse", meeting);
  const [before] = await store(h, `select note, note_hash, rev from mod_meetings.meetings where id = '${meeting.id}'`);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-reuse" } }]);
  const v2Id = String(v2?.source_id);

  const ambiguous = [weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20")].map(cal);
  const [mAmbiguous] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: ambiguous } }]);
  expect(mAmbiguous).toMatchObject({ status: "unmatched" });
  expect(mAmbiguous?.event_id).toBeUndefined();

  const reused = [weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-late-reuse")].map(cal);
  const [mReused] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: reused } }]);
  expect(mReused).toMatchObject({ status: "unmatched" });
  expect(mReused?.event_id).toBeUndefined();

  const otherReuse = [
    weekly("2026-01-13", "doc-weekly-0113"),
    { id: "evt-other-reuse", series_id: "other-series", title: "Other meeting", start: "2026-01-21T10:00:00Z", end: "2026-01-21T11:00:00Z", attendees: [], attached: "doc-late-reuse" },
  ].map(cal);
  const [mOtherReuse] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: otherReuse } }]);
  expect(mOtherReuse).toMatchObject({ status: "unmatched" });
  expect(mOtherReuse?.event_id).toBeUndefined();
  expect(await store(h, `select note, note_hash, rev from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([before]);
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
}, 90_000);

test("a later same-title meeting without a series ID still blocks the late carry when it has no notes", async () => {
  h = await fresh();
  const meeting = cal({ id: "evt-no-series-jan6", title: "Weekly sync", start: "2026-01-06T17:55:00Z", end: "2026-01-06T18:25:00Z", attendees: [], attached: "doc-late-no-series" });
  await firstRevision(h, "doc-late-no-series", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-no-series" } }]);
  const later = cal({ id: "evt-no-series-jan20", title: "Weekly sync", start: "2026-01-20T17:55:00Z", end: "2026-01-20T18:25:00Z", attendees: [] });
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [later] } }]);
  expect(m2).toMatchObject({ status: "unmatched" });
  expect(m2?.event_id).toBeUndefined();
}, 90_000);

test("an offered event fitting the edit time stops the late carry and re-scores, while all-day and cancelled events are ignored", async () => {
  h = await fresh();
  const fitMeeting = cal(weekly("2026-01-06", "doc-late-fit"));
  await firstRevision(h, "doc-late-fit", fitMeeting);
  const [fitV2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-fit" } }]);
  const fitting = cal({ id: "evt-fit", title: "Payroll", start: "2026-02-10T09:45:00Z", end: "2026-02-10T10:30:00Z", attendees: [] });
  const [rescored] = await run(h, [{ tool: "meeting_match", args: { source_id: String(fitV2?.source_id), calendar_status: "ok", calendar_complete: true, events: [fitting] } }]);
  expect(rescored).toMatchObject({ status: "unmatched" });
  expect(rescored?.event_id).toBeUndefined();
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${String(fitV2?.source_id)}'`)).toEqual([]);

  const ignoreMeeting = cal(weekly("2026-01-06", "doc-late-ignore"));
  await firstRevision(h, "doc-late-ignore", ignoreMeeting);
  const [ignoreV2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-ignore" } }]);
  const ignored = [
    { ...cal({ id: "evt-allday", title: "Offsite", start: "2026-02-10T00:00:00Z", end: "2026-02-11T00:00:00Z", attendees: [] }), all_day: true },
    { ...fitting, id: "evt-cancelled", status: "cancelled" },
  ];
  const [carried] = await run(h, [{ tool: "meeting_match", args: { source_id: String(ignoreV2?.source_id), calendar_status: "ok", calendar_complete: true, events: ignored } }]);
  expect(carried).toMatchObject({ status: "matched", event_id: ignoreMeeting.id });
}, 90_000);

test("calendar unavailable keeps a late Gemini notes revision pending with no guessed carry", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-unavailable"));
  await firstRevision(h, "doc-late-unavailable", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-unavailable" } }]);
  const v2Id = String(v2?.source_id);
  const [pending] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "unavailable", events: [] } }]);
  expect(pending).toMatchObject({ status: "pending" });
  expect(pending?.event_id).toBeUndefined();
  expect(await store(h, `select status, next_at > now() as later from mod_meetings.sources where id = '${v2Id}'`)).toEqual([{ status: "pending", later: true }]);
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
}, 90_000);

test("a changed title date does not carry a late Gemini notes revision", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-title"));
  await firstRevision(h, "doc-late-title", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-title" } }]);
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(m2).toMatchObject({ status: "unmatched" });
  expect(m2?.event_id).toBeUndefined();
}, 90_000);

test("a same-date title naming a different time does not carry", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-time"));
  await firstRevision(h, "doc-late-time", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-time" } }]);
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(m2).toMatchObject({ status: "unmatched" });
  expect(m2?.event_id).toBeUndefined();
}, 90_000);

test("a title date in a different local timezone from the meeting does not carry", async () => {
  h = await fresh();
  await saveSetting(h, "timezone", "Asia/Dubai");
  const meeting = cal({
    id: "evt-all-hands-tz",
    series_id: "series-all-hands",
    title: "All Hands",
    start: "2026-12-14T22:30:00Z",
    end: "2026-12-14T23:30:00Z",
    attendees: [],
    attached: "doc-late-tz",
  });
  await firstRevision(h, "doc-late-tz", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-tz" } }]);
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(m2).toMatchObject({ status: "unmatched" });
  expect(m2?.event_id).toBeUndefined();
}, 90_000);

test("prior revisions linked to different meetings do not auto-carry a late revision to either", async () => {
  h = await fresh();
  const first = cal({ id: "evt-all-hands-1214b", series_id: "series-all-hands", title: "All Hands", start: "2026-12-14T15:30:00Z", end: "2026-12-14T17:00:00Z", attendees: [], attached: "doc-late-diff" });
  const second = cal({ id: "evt-all-hands-1221", series_id: "series-all-hands", title: "All Hands", start: "2026-12-21T15:30:00Z", end: "2026-12-21T17:00:00Z", attendees: [], attached: "doc-late-diff" });
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-diff" } }]);
  const [m1, v2] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(v1?.source_id), calendar_status: "ok", calendar_complete: true, events: [first] } },
    { tool: "source_register_drive_document", args: { file_id: "doc-late-diff" } },
  ]);
  expect(m1).toMatchObject({ status: "matched", event_id: first.id });
  const [m2, v3] = await run(h, [
    { tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [second] } },
    { tool: "source_register_drive_document", args: { file_id: "doc-late-diff" } },
  ]);
  expect(m2).toMatchObject({ status: "matched", event_id: second.id });
  const v3Id = String(v3?.source_id);
  const [m3] = await run(h, [{ tool: "meeting_match", args: { source_id: v3Id, calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(m3).toMatchObject({ status: "unmatched" });
  expect(m3?.event_id).toBeUndefined();
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v3Id}'`)).toEqual([]);
}, 90_000);

test("a rescheduled offered occurrence keeps a late Gemini notes carry matched to its event", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-reschedule"));
  await firstRevision(h, "doc-late-reschedule", meeting);
  const [before] = await store(h, `select note, note_hash from mod_meetings.meetings where id = '${meeting.id}'`);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-reschedule" } }]);
  const v2Id = String(v2?.source_id);
  const [carried] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [meeting] } }]);
  expect(carried).toMatchObject({ status: "matched", event_id: meeting.id });
  const moved = cal({ ...weekly("2026-01-07", "doc-late-reschedule"), id: meeting.id });
  const [rematched] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [moved] } }]);
  expect(rematched).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([{ meeting_id: meeting.id }]);
  const [after] = await store(h, `select note, note_hash from mod_meetings.meetings where id = '${meeting.id}'`);
  expect(after?.note_hash).not.toBe(before?.note_hash);
  expect(String(after?.note)).toContain("2026-01-07 17:55–18:25 (UTC)");
  expect(String(after?.note)).not.toContain("2026-01-06 17:55–18:25 (UTC)");
  expect(String(after?.note)).toContain(EXTRACTION.summary);
  expect(await store(h, `select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([{ start_at: "2026-01-07T17:55:00.000Z" }]);
}, 90_000);

test("a late revision stays matched when its occurrence moved to within 48 hours of the edit", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-moved-near-edit"));
  await firstRevision(h, "doc-late-moved-near-edit", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-moved-near-edit" } }]);
  const v2Id = String(v2?.source_id);
  const moved = cal({ ...weekly("2026-01-20", "doc-late-moved-near-edit"), id: meeting.id, start: "2026-01-20T08:00:00Z", end: "2026-01-20T08:30:00Z" });
  const [rematched, again] = await run(h, [
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [moved] } },
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [moved] } },
  ]);
  expect(rematched).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(again).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([{ meeting_id: meeting.id }]);
  expect(await store(h, `select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([{ start_at: "2026-01-20T08:00:00.000Z" }]);
  // A cancellation offered after the move still clears the match.
  const [cancelled] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [{ ...moved, status: "cancelled" }] } }]);
  expect(cancelled).toMatchObject({ status: "unmatched" });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
}, 90_000);

test("a late Gemini notes revision stays matched when its occurrence moved outside the title's date window", async () => {
  h = await fresh();
  const meeting = cal({
    id: "evt-all-hands-moved",
    series_id: "series-all-hands",
    title: "All Hands",
    start: "2026-12-14T15:30:00Z",
    end: "2026-12-14T17:00:00Z",
    attendees: [],
    attached: "doc-all-hands-moved",
  });
  await firstRevision(h, "doc-all-hands-moved", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-all-hands-moved" } }]);
  const v2Id = String(v2?.source_id);
  const moved = cal({ ...meeting, start: "2026-08-31T15:30:00Z", end: "2026-08-31T17:00:00Z" });
  const others = [
    cal({ id: "evt-all-hands-1207", series_id: "series-all-hands", title: "All Hands", start: "2026-12-07T15:30:00Z", end: "2026-12-07T17:00:00Z", attendees: [] }),
    cal({ id: "evt-all-hands-0907", series_id: "series-all-hands", title: "All Hands", start: "2026-09-07T15:30:00Z", end: "2026-09-07T17:00:00Z", attendees: [] }),
    cal({ id: "evt-design-review", title: "Design review", start: "2026-12-15T09:00:00Z", end: "2026-12-15T10:00:00Z", attendees: [] }),
    cal({ id: "evt-budget-review", title: "Budget review", start: "2026-12-16T11:00:00Z", end: "2026-12-16T12:00:00Z", attendees: [] }),
  ];
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [moved, ...others] } }]);
  expect(m2).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(String(m2?.explanation)).not.toMatch(/No calendar candidates in the window/);
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([{ meeting_id: meeting.id }]);
  expect(await store(h, `select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([{ start_at: "2026-08-31T15:30:00.000Z" }]);
}, 90_000);

test("a late Gemini notes revision matches an occurrence that moved outside its calendar window", async () => {
  h = await fresh();
  const meeting = cal({
    id: "evt-all-hands-fetched",
    series_id: "series-all-hands",
    title: "All Hands",
    start: "2026-12-14T15:30:00Z",
    end: "2026-12-14T17:00:00Z",
    attendees: [],
    attached: "doc-all-hands-fetched",
  });
  await firstRevision(h, "doc-all-hands-fetched", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-all-hands-fetched" } }]);
  const v2Id = String(v2?.source_id);
  // The occurrence moved to August, outside the document's December calendar window; the window lists only December's events.
  const moved = cal({ ...meeting, start: "2026-08-31T15:30:00Z", end: "2026-08-31T17:00:00Z" });
  await setCalendarEvent(h, moved.id, moved);
  const windowEvents = [
    cal({ id: "evt-window-1215", title: "Design review", start: "2026-12-15T09:00:00Z", end: "2026-12-15T10:00:00Z", attendees: [] }),
    cal({ id: "evt-window-1216", title: "Budget review", start: "2026-12-16T11:00:00Z", end: "2026-12-16T12:00:00Z", attendees: [] }),
  ];
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: windowEvents } }]);
  expect(m2).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([{ meeting_id: meeting.id }]);
  expect(await store(h, `select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([{ start_at: "2026-08-31T15:30:00.000Z" }]);

  // A cancellation outside the window is read by id too and clears the match.
  await setCalendarEvent(h, moved.id, { ...moved, status: "cancelled" });
  const [cancelled] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: windowEvents } }]);
  expect(cancelled).toMatchObject({ status: "unmatched" });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
}, 90_000);

test("a deleted linked occurrence outside the window does not carry the revision", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-deleted"));
  await firstRevision(h, "doc-late-deleted", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-deleted" } }]);
  const v2Id = String(v2?.source_id);
  // The calendar no longer holds the occurrence, so a lookup by id answers 404.
  await setCalendarEvent(h, meeting.id, null);
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(m2).toMatchObject({ status: "unmatched" });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
}, 90_000);

test("a linked occurrence that cannot be read keeps the revision pending instead of trusting the stored row", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-unreadable"));
  await firstRevision(h, "doc-late-unreadable", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-unreadable" } }]);
  const v2Id = String(v2?.source_id);
  // The lookup answers an unexpected shape for the linked id (an unreadable or transient calendar answer).
  await setCalendarEvent(h, meeting.id, { unexpected: true });
  const [m2] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(m2).toMatchObject({ status: "pending" });
  expect(m2?.event_id).toBeUndefined();
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
}, 90_000);

test("a revision after a late carry near the edit still consults the calendar against its recorded start", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-subsequent-near-edit"));
  await firstRevision(h, "doc-late-subsequent-near-edit", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-subsequent-near-edit" } }]);
  const moved = cal({ ...weekly("2026-01-20", "doc-late-subsequent-near-edit"), id: meeting.id, start: "2026-01-20T08:00:00Z", end: "2026-01-20T08:30:00Z" });
  const [rematched] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [moved] } }]);
  expect(rematched).toMatchObject({ status: "matched", event_id: meeting.id });
  // The next revision lands within the moved occurrence's window and within 48 hours of the refreshed row, but the document
  // still belongs to its recorded January 6 occurrence: a cancellation offered now must clear the match.
  const [v3] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-subsequent-near-edit" } }]);
  const v3Id = String(v3?.source_id);
  const [cancelled] = await run(h, [{ tool: "meeting_match", args: { source_id: v3Id, calendar_status: "ok", calendar_complete: true, events: [{ ...moved, status: "cancelled" }] } }]);
  expect(cancelled).toMatchObject({ status: "unmatched" });
  expect(cancelled?.event_id).toBeUndefined();
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v3Id}'`)).toEqual([]);
  // A further move offered for the same revision goes through the late-carry path and refreshes the meeting.
  const later = cal({ ...moved, start: "2026-02-10T08:00:00Z", end: "2026-02-10T08:30:00Z" });
  await setCalendarEvent(h, later.id, later);
  const [removed] = await run(h, [{ tool: "meeting_match", args: { source_id: v3Id, calendar_status: "ok", calendar_complete: true, events: [later] } }]);
  expect(removed).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(await store(h, `select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([{ start_at: "2026-02-10T08:00:00.000Z" }]);
}, 90_000);

test("a cancelled offered occurrence cannot carry or keep a late Gemini notes match", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-cancelled"));
  await firstRevision(h, "doc-late-cancelled", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-cancelled" } }]);
  const v2Id = String(v2?.source_id);
  const cancelled = { ...meeting, status: "cancelled" };
  const [first, emptyWindow] = await run(h, [
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [cancelled] } },
    // The calendar still holds the cancelled occurrence, so an empty window does not carry it either.
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } },
  ]);
  expect(first).toMatchObject({ status: "unmatched" });
  expect(emptyWindow).toMatchObject({ status: "unmatched" });
  // Once the calendar holds the occurrence again it carries, and a later cancellation clears the match.
  await setCalendarEvent(h, meeting.id, meeting);
  const [carried] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } }]);
  expect(carried).toMatchObject({ status: "matched", event_id: meeting.id });
  const [invalidated] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [cancelled] } }]);
  expect(invalidated).toMatchObject({ status: "unmatched" });
  expect(invalidated?.event_id).toBeUndefined();
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
}, 90_000);

test("an initially carried late Gemini notes match is invalidated when later reuse evidence is offered", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-invalidate"));
  await firstRevision(h, "doc-late-invalidate", meeting);
  const [before] = await store(h, `select note, note_hash, rev from mod_meetings.meetings where id = '${meeting.id}'`);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-invalidate" } }]);
  const v2Id = String(v2?.source_id);

  const carriedEvents = [weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-02-10")].map(cal);
  const [carried] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: carriedEvents } }]);
  expect(carried).toMatchObject({ status: "matched", event_id: meeting.id });

  const reuseEvents = [weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-late-invalidate")].map(cal);
  const [invalidated] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: reuseEvents } }]);
  expect(invalidated).toMatchObject({ status: "unmatched" });
  expect(invalidated?.event_id).toBeUndefined();
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${v2Id}'`)).toEqual([]);
  expect(await store(h, `select note, note_hash, rev from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([before]);
}, 90_000);

test("an attachment inherited by a recurring series's later occurrences does not block the late carry", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-inherited"));
  await firstRevision(h, "doc-late-inherited", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-inherited" } }]);
  const future = cal(weekly("2026-02-10", "doc-late-inherited"));
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [meeting, future] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: meeting.id });
}, 90_000);

test("a later same-title occurrence outside the series carrying the file still blocks the late carry", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-outside-series"));
  await firstRevision(h, "doc-late-outside-series", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-outside-series" } }]);
  const outside = cal({ id: "evt-weekly-outside-0203", title: "Weekly sync", start: "2026-02-03T17:55:00Z", end: "2026-02-03T18:25:00Z", attendees: [], attached: "doc-late-outside-series" });
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [meeting, outside] } }]);
  expect(matched).toMatchObject({ status: "unmatched" });
  expect(matched?.event_id).toBeUndefined();
}, 90_000);

test("a later series occurrence carrying the file when the original occurrence does not blocks the late carry", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-direct"));
  await firstRevision(h, "doc-late-direct", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-direct" } }]);
  const future = cal(weekly("2026-02-10", "doc-late-direct"));
  const originalWithoutFile = cal(weekly("2026-01-06"));
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [originalWithoutFile, future] } }]);
  expect(matched).toMatchObject({ status: "unmatched" });
  expect(matched?.event_id).toBeUndefined();
}, 90_000);

test("a later occurrence of another series with the same title does not block the late carry", async () => {
  h = await fresh();
  const meeting = cal({ id: "evt-weekly-a-0106", series_id: "series-weekly-a", title: "Weekly sync", start: "2026-01-06T17:55:00Z", end: "2026-01-06T18:25:00Z", attendees: [], attached: "doc-late-series-title" });
  await firstRevision(h, "doc-late-series-title", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-series-title" } }]);
  const other = cal({ id: "evt-weekly-b-0120", series_id: "series-weekly-b", title: "Weekly sync", start: "2026-01-20T17:55:00Z", end: "2026-01-20T18:25:00Z", attendees: [] });
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [meeting, other] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: meeting.id });
}, 90_000);

test("a late carry is refused without a complete calendar and accepted once the whole window is offered", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-incomplete"));
  await firstRevision(h, "doc-late-incomplete", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-incomplete" } }]);
  const v2Id = String(v2?.source_id);
  const [omitted, partial, complete] = await run(h, [
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", events: [] } },
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: false, events: [] } },
    { tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: true, events: [] } },
  ]);
  expect(omitted).toMatchObject({ status: "unmatched" });
  expect(partial).toMatchObject({ status: "unmatched" });
  expect(complete).toMatchObject({ status: "matched", event_id: meeting.id });
  const [stillMatched] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: false, events: [] } }]);
  expect(stillMatched).toMatchObject({ status: "matched", event_id: meeting.id });
  // A conflict visible even in a partial calendar still clears the stored carry.
  const fitting = cal({ id: "evt-fit-incomplete", title: "Payroll", start: "2026-02-10T09:45:00Z", end: "2026-02-10T10:30:00Z", attendees: [] });
  const [vetoed] = await run(h, [{ tool: "meeting_match", args: { source_id: v2Id, calendar_status: "ok", calendar_complete: false, events: [fitting] } }]);
  expect(vetoed).toMatchObject({ status: "unmatched" });
  expect(vetoed?.event_id).toBeUndefined();
}, 90_000);

test("a late carry to an offered occurrence refreshes the stored meeting from the calendar", async () => {
  h = await fresh();
  const meeting = cal(weekly("2026-01-06", "doc-late-refresh"));
  await firstRevision(h, "doc-late-refresh", meeting);
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-late-refresh" } }]);
  const shifted = cal({
    id: meeting.id,
    series_id: "series-weekly",
    title: "Weekly sync (moved)",
    start: "2026-01-06T18:10:00Z",
    end: "2026-01-06T18:40:00Z",
    attendees: [dana],
    attached: "doc-late-refresh",
  });
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "ok", calendar_complete: true, events: [shifted] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: meeting.id });
  expect(await store(h, `select title, to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as start_at, to_char(end_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as end_at, attendees from mod_meetings.meetings where id = '${meeting.id}'`)).toEqual([
    { title: "Weekly sync (moved)", start_at: "2026-01-06T18:10:00.000Z", end_at: "2026-01-06T18:40:00.000Z", attendees: [{ name: "Dana Example", email: "dana@example.test" }] },
  ]);
}, 90_000);

test("an undated document's late-attached candidate can be resolved", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-undated" } }]);
  const id = String(d?.source_id);
  const events = [
    cal({ id: "evt-a", title: "Coffee chat", start: "2026-12-01T06:00:00Z", end: "2026-12-01T07:00:00Z", attached: "doc-undated" }),
    cal({ id: "evt-b", title: "Coffee chat", start: "2026-12-02T06:00:00Z", end: "2026-12-02T07:00:00Z", attached: "doc-undated" }),
  ];
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events } }]);
  expect(m?.event_id).toBeUndefined();
  expect(((m?.candidates ?? []) as Dict[]).map((c) => c.event_id).sort()).toEqual(["evt-a", "evt-b"]);
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "evt-a" } }]);
  expect(resolved).toMatchObject({ status: "matched", event_id: "evt-a" });
}, 60_000);

test("a fitting owner pick is returned unchanged by meeting_match and meeting_resolve", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const x = { ...EVENT, id: "evt-x" };
  const y = { ...EVENT, id: "evt-y" };
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [x, y] } }]);
  const n = ((review?.candidates ?? []) as Dict[]).find((c) => c.event_id === "evt-x")?.n;
  const [picked] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: `pick ${String(n)}` } }]);
  expect(picked).toMatchObject({ status: "matched", event_id: "evt-x" });
  const [again, resolved] = await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [x, y] } },
    { tool: "meeting_resolve", args: { source_id: id, choice: "evt-x" } },
  ]);
  expect(again).toMatchObject({ status: "matched", event_id: "evt-x" });
  expect(resolved).toMatchObject({ status: "matched", event_id: "evt-x" });
  expect(await store(h, `select status, event_id, decided_by from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "matched", event_id: "evt-x", decided_by: "owner" }]);
}, 90_000);

test("meetings_scan tells a stale matched source to re-match and a fitting one to publish", async () => {
  h = await fresh();
  const [fit] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const fitId = String(fit?.source_id);
  await run(h, [{ tool: "meeting_match", args: { source_id: fitId, calendar_status: "ok", events: [EVENT] } }]);
  const [stale] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-notes" } }]);
  const staleId = String(stale?.source_id);
  await seedStaleMatch(h, staleId, cal({ id: "evt-stale", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z" }));
  const [scan] = await run(h, [{ tool: "meetings_scan", args: {} }]);
  const steps = ((scan?.work ?? []) as Dict[]).map((w) => [w.source_id, w.next_step]);
  expect(steps).toEqual([
    [fitId, "read the source with source_read, then call meeting_publish with the extraction"],
    [staleId, "fetch calendar events in calendar_window (as drive_account), then call meeting_match"],
  ]);
}, 90_000);

test("a stale stored match waits as pending when the calendar is unavailable, while a fitting one still short-circuits", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  await seedStaleMatch(h, id, cal({ id: "evt-stale", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z" }));
  const [m] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } }]);
  expect(m).toMatchObject({ status: "pending" });
  expect(m?.event_id).toBeUndefined();
  expect(await store(h, `select status, next_at > now() as later from mod_meetings.sources where id = '${id}'`)).toEqual([{ status: "pending", later: true }]);
  // The stale link is dropped so publish cannot write to the old occurrence; the meeting row itself stays.
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${id}'`)).toEqual([]);
  expect(await store(h, "select count(*)::int as n from mod_meetings.meetings where id = 'evt-stale'")).toEqual([{ n: 1 }]);
  const [refused] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  expect(refused).toEqual({ refused: "this source is not matched to a meeting: nothing may be written" });

  const [other] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-notes" } }]);
  const otherId = String(other?.source_id);
  await seedStaleMatch(h, otherId, cal(EVENT));
  const [kept] = await run(h, [{ tool: "meeting_match", args: { source_id: otherId, calendar_status: "unavailable", events: [] } }]);
  expect(kept).toMatchObject({ status: "matched", event_id: "evt-1" });
}, 60_000);

test("meeting_resolve refuses a stale stored candidate and still accepts a fitting one", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const stale = cal({ id: "evt-stale", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z" });
  const fit = cal({ id: "evt-fit", title: "Launch review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z" });
  await h.db.owner.tx(async (t) => {
    await t.query(
      `insert into mod_meetings.decisions (source_id, status, score, event_id, candidates, explanation, decided_by) values ($1, 'needs_review', 80, null, $2, 'review', 'matcher')`,
      [id, JSON.stringify([storedCandidate(stale), storedCandidate(fit)])],
    );
    await t.query("update mod_meetings.sources set status = 'needs_review', next_at = null where id = $1", [id]);
  });
  const [refusedPick, refusedId] = await run(h, [
    { tool: "meeting_resolve", args: { source_id: id, choice: "pick 1" } },
    { tool: "meeting_resolve", args: { source_id: id, choice: "evt-stale" } },
  ]);
  expect(String(refusedPick?.refused)).toMatch(/rematch_required/);
  expect(String(refusedPick?.refused)).toMatch(/meeting_match/);
  expect(String(refusedId?.refused)).toMatch(/meeting_match/);
  expect(await store(h, `select status, event_id from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "needs_review", event_id: null }]);
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "evt-fit" } }]);
  expect(resolved).toMatchObject({ status: "matched", event_id: "evt-fit" });
  expect(await store(h, `select status, event_id, decided_by from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "matched", event_id: "evt-fit", decided_by: "owner" }]);
}, 60_000);

test("valid stored matches keep short-circuiting for a late attachment, a late transcript and a running series document", async () => {
  h = await fresh();
  const [a, b, c] = await run(h, [
    { tool: "source_register_drive_document", args: { file_id: "doc-attached" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-lg" } },
    { tool: "source_register_drive_document", args: { file_id: "doc-weekly" } },
  ]);
  const cascade = cal({ id: "evt-cascade", title: "Cascade session", start: "2026-12-06T11:00:00Z", end: "2026-12-06T12:00:00Z", attached: "doc-attached" });
  const [am] = await run(h, [{ tool: "meeting_match", args: { source_id: String(a?.source_id), calendar_status: "ok", events: [cascade] } }]);
  expect(am).toMatchObject({ status: "matched", event_id: "evt-cascade" });
  const [am2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(a?.source_id), calendar_status: "ok", events: [cascade] } }]);
  expect(am2).toMatchObject({ status: "matched", event_id: "evt-cascade" });

  const lgEvent = cal(lg("2025-02-10", "doc-lg"));
  const [bm] = await run(h, [{ tool: "meeting_match", args: { source_id: String(b?.source_id), calendar_status: "ok", events: [lgEvent] } }]);
  expect(bm).toMatchObject({ status: "matched", event_id: lgEvent.id });
  const [bm2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(b?.source_id), calendar_status: "ok", events: [lgEvent] } }]);
  expect(bm2).toMatchObject({ status: "matched", event_id: lgEvent.id });

  const lastWeek = { ...EVENT, id: "evt-w1", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z" };
  const [cm] = await run(h, [{ tool: "meeting_match", args: { source_id: String(c?.source_id), calendar_status: "ok", events: [lastWeek, EVENT] } }]);
  expect(cm?.status).toBe("needs_review");
  await run(h, [{ tool: "meeting_resolve", args: { source_id: String(c?.source_id), choice: "pick 1" } }]);
  const [cm2] = await run(h, [{ tool: "meeting_match", args: { source_id: String(c?.source_id), calendar_status: "ok", events: [lastWeek, EVENT] } }]);
  expect(cm2).toMatchObject({ status: "matched", event_id: "evt-1" });
}, 90_000);

test("a first-time unattached document saved the day after its occurrence stays matched and can publish", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-unattached-late" } }]);
  const id = String(d?.source_id);
  const event = cal({ id: "evt-unattached", title: "Cascade session", start: "2026-12-06T10:57:00Z", end: "2026-12-06T11:57:00Z" });
  const hints = { title_guesses: ["Cascade session"], people: ["Dana Example"] };
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event], hints } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-unattached" });
  // The next scan sends it to publish, not back to matching, and re-checking keeps the match with or without the calendar.
  const [scan, again, noCalendar] = await run(h, [
    { tool: "meetings_scan", args: {} },
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event], hints } },
    { tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } },
  ]);
  expect(((scan?.work ?? []) as Dict[]).find((w) => w.source_id === id)?.next_step).toMatch(/meeting_publish/);
  expect(again).toMatchObject({ status: "matched", event_id: "evt-unattached" });
  expect(noCalendar).toMatchObject({ status: "matched", event_id: "evt-unattached" });
}, 90_000);

test("an unattached candidate saved the day after its occurrence can be resolved from review", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-unattached-review" } }]);
  const id = String(d?.source_id);
  const event = cal({ id: "evt-sync", title: "Cascade sync", start: "2026-12-06T10:57:00Z", end: "2026-12-06T11:57:00Z" });
  const hints = { title_guesses: ["Cascade session"], people: [] };
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event], hints } }]);
  expect(review).toMatchObject({ status: "needs_review" });
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "pick 1" } }]);
  expect(resolved).toMatchObject({ status: "matched", event_id: "evt-sync" });
  const [pub] = await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  expect(pub).toMatchObject({ meeting_id: "evt-sync", state: "published" });
}, 90_000);

test("a stale carried match with no stored candidates stays pending when the calendar is unavailable again", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const stale = cal({ id: "evt-stale", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z" });
  await seedStaleMatch(h, id, stale, { candidates: [] });
  const [first] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } }]);
  expect(first).toMatchObject({ status: "pending" });
  expect(await store(h, `select status, event_id from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "unmatched", event_id: null }]);
  // Retrying without the calendar must not revive the unlinked matched decision.
  const [retry] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } }]);
  expect(retry).toMatchObject({ status: "pending" });
  expect(retry?.event_id).toBeUndefined();
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${id}'`)).toEqual([]);
  // With the calendar back, a fitting event links and matches.
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [cal(EVENT)] } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-1" });
  expect(await store(h, `select meeting_id from mod_meetings.meeting_sources where source_id = '${id}'`)).toEqual([{ meeting_id: "evt-1" }]);
}, 90_000);

test("a stale owner match waits when the calendar is unavailable and returns to owner review, never auto-matching elsewhere", async () => {
  h = await fresh();
  const [d] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(d?.source_id);
  const stale = cal({ id: "evt-stale", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z" });
  await seedStaleMatch(h, id, stale, { decidedBy: "owner" });
  const [pending] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } }]);
  expect(pending).toMatchObject({ status: "pending" });
  expect(await store(h, `select status, event_id, decided_by from mod_meetings.decisions where source_id = '${id}'`)).toEqual([{ status: "needs_review", event_id: null, decided_by: "owner" }]);
  const [retry] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "unavailable", events: [] } }]);
  expect(retry).toMatchObject({ status: "pending" });
  // A decisive scoring match still goes to the owner, because the earlier owner choice has not been confirmed for this calendar.
  const [review] = await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [cal(EVENT)] } }]);
  expect(review).toMatchObject({ status: "needs_review" });
  expect(review?.event_id).toBeUndefined();
  expect(((review?.candidates ?? []) as Dict[])[0]).toMatchObject({ event_id: "evt-1" });
  const [resolved] = await run(h, [{ tool: "meeting_resolve", args: { source_id: id, choice: "pick 1" } }]);
  expect(resolved).toMatchObject({ status: "matched", event_id: "evt-1" });
}, 90_000);

test("a running document whose stale title matched a later occurrence carries a correction to that occurrence", async () => {
  h = await fresh();
  const [v1] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-running-fix" } }]);
  const first = String(v1?.source_id);
  const early = cal({ id: "evt-running-early", title: "Cascade session", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z" });
  const later = cal({ id: "evt-running-later", title: "Cascade session", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z" });
  const hints = { title_guesses: ["Cascade session"], people: ["Dana Example"] };
  const [matched] = await run(h, [{ tool: "meeting_match", args: { source_id: first, calendar_status: "ok", events: [early, later], hints } }]);
  expect(matched).toMatchObject({ status: "matched", event_id: "evt-running-later" });
  const [v2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-running-fix" } }]);
  expect(String(v2?.source_id)).not.toBe(first);
  // The correction is edited during the later occurrence: the stale title must not stop it carrying without the calendar.
  const [carried] = await run(h, [{ tool: "meeting_match", args: { source_id: String(v2?.source_id), calendar_status: "unavailable", events: [], hints } }]);
  expect(carried).toMatchObject({ status: "matched", event_id: "evt-running-later" });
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
