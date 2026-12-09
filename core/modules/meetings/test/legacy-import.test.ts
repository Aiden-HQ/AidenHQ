import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDITED_NOTES as STAGED_NOTES, stageCopy } from "../../../src/cutover/index.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { EDITED_NOTES, MEETINGS_DB } from "../src/legacy-import.ts";
import { meetingsWorld } from "./world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";

// One world for the file, emptied before each journey.
const fresh = sharedWorld(() => meetingsWorld());

let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
}, 30_000);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const store = async (x: HostWorld, sql: string) => (await x.db.owner.tx((t) => t.query(sql))).rows;
const at = "2026-12-01T10:00:00.000Z";
const TEXT = "Sam Owner: I will send the budget to finance by Friday.";
const EXTRACTION = {
  summary: "Budget agreed.",
  decisions: [],
  actions: [{ owner: "Sam Owner", action: "Send the budget to finance", deadline: "Friday" }],
  open_questions: [],
  context: [],
  people: [],
  topics: [],
};

// A synthetic state.sqlite: one published meeting with its filed action, one matched source awaiting its publish, one
// waiting for the owner's pick, one open review task, a local transcript and the vault's tables.
function legacy() {
  const mini = buildLegacyMini({ stores: [MEETINGS_DB] });
  close = () => mini.close();
  const ins = (table: string, row: Record<string, string | number | null>) => mini.insert(MEETINGS_DB, table, row);
  const source = (id: string, file: string, text: string, status: string, extra: Record<string, string | number | null> = {}) => {
    ins("drive_registrations", { file_id: file, revision: "r1", content: text, updated_at: at });
    ins("sources", {
      id, source_type: "google_drive", external_id: file, content_hash: sha(text), revision: 1, modified_at: at, first_seen_at: at, status,
      metadata_json: JSON.stringify({ filename: `Launch ${file} - Transcript`, title_hint: "Launch", drive: { file_id: file, version: "r1", web_link: `https://docs.example.test/${file}` } }), ...extra,
    });
  };
  const meeting = (id: string, event: string, extra: Record<string, string | null> = {}) =>
    ins("meetings", {
      id, calendar_provider: "google", calendar_event_id: event, title: `Meeting ${event}`, start_at: at, end_at: "2026-12-01T10:30:00.000Z", timezone: "Asia/Dubai",
      attendees_json: JSON.stringify([{ name: "Dana Example", email: "dana@example.test" }, { email: "owner@example.test", self: true }]), match_status: "matched", created_at: at, updated_at: at, ...extra,
    });
  source("s1", "doc-1", TEXT, "processed");
  meeting("m1", "evt-1", { canonical_note_path: "Meetings/launch.md", canonical_note_hash: "h", extraction_json: JSON.stringify(EXTRACTION) });
  ins("meeting_sources", { meeting_id: "m1", source_id: "s1", linked_at: at, link_method: "auto" });
  ins("match_decisions", { source_id: "s1", status: "matched", score: 0.9, chosen_event_id: "evt-1", explanation: "Same time.", decided_by: "user", decided_at: at });
  ins("external_tasks", { marker: `source:meeting:evt-1:action:${"a".repeat(12)}`, kind: "action", issue_id: "legacy-issue-1", issue_ref: "PEN-1", status: "open", created_at: at, updated_at: at });
  ins("external_tasks", { marker: "review:evt-9", kind: "meeting_review", status: "open", created_at: at, updated_at: at });
  ins("external_tasks", { marker: "review:evt-8", kind: "meeting_review", status: "resolved", created_at: at, updated_at: at });
  source("s2", "doc-2", "Second talk.", "obsidian_write_pending", { status_detail: "vault unavailable" });
  meeting("m2", "evt-2", { extraction_json: JSON.stringify(EXTRACTION) });
  ins("meeting_sources", { meeting_id: "m2", source_id: "s2", linked_at: at, link_method: "auto" });
  source("s3", "doc-3", "Third talk.", "needs_review");
  ins("match_decisions", { source_id: "s3", status: "needs_review", score: 0.4, explanation: "Two events fit.", candidates_json: "[]", decided_by: "matcher", decided_at: at });
  ins("sources", { id: "s4", source_type: "local_transcript", external_id: "/vault/t.txt", content_hash: "x", revision: 1, first_seen_at: at, status: "processed" });
  ins("routing_memory", { key_type: "series", key: "k", target: "Meetings", confirmed_at: at });
  ins("processing_runs", { id: "p1", tool: "meeting_match", started_at: at, status: "ok" });
  return mini;
}

const run = (x: HostWorld, root: string) => legacyInvoke(x, "meetings", root, [MEETINGS_DB], { tasks: { "legacy-issue-1": "42" }, agents: {} });
const state = async (x: HostWorld) =>
  (await store(x, "select (select count(*)::int from mod_meetings.sources) s, (select count(*)::int from mod_meetings.decisions) d, (select count(*)::int from mod_meetings.meetings) m, (select count(*)::int from mod_meetings.meeting_sources) l, (select count(*)::int from mod_meetings.publications) p, (select count(*)::int from mod_meetings.actions_filed) a"))[0];

test("legacy state imports and re-imports idempotently", async () => {
  h = await fresh();
  const mini = legacy();
  const first = await run(h, mini.root);
  expect(first).toMatchObject({ ok: true, value: { counts: { sources: { carried: 3 }, match_decisions: { carried: 2 }, meetings: { carried: 2 }, meeting_sources: { carried: 2 }, external_tasks: { carried: 1 } } } });
  const after = await state(h);
  expect(after).toEqual({ s: 3, d: 2, m: 2, l: 2, p: 1, a: 1 });
  const value = (first as { value: { cursors?: unknown[]; obligations: { state: string }[]; dropped: { table: string }[] } }).value;
  // Sources still owed, and the open review task; the published one, the resolved task and the local transcript are not.
  expect(value.obligations.map((o) => o.state).sort()).toEqual(["external_task.meeting_review.open", "source.needs_review", "source.obsidian_write_pending"]);
  expect(value.dropped.map((d) => d.table)).toContain("sources");
  // The published note is stored whole, with its action filed once under the new task; the unpublished meeting has none.
  const [m1, m2] = await store(h, "select id, note, published_at is not null as published, pub_rev is not null as pub from mod_meetings.meetings order by id");
  expect(m1).toMatchObject({ id: "evt-1", published: true, pub: true });
  expect(String(m1?.note)).toContain("Send the budget to finance");
  expect(m2).toMatchObject({ id: "evt-2", published: false, note: null });
  expect(await store(h, "select task, key from mod_meetings.actions_filed")).toEqual([{ task: "42", key: "a".repeat(12) }]);
  expect((await store(h, "select status from mod_meetings.sources order by id")).map((r) => r.status)).toEqual(["processed", "matched", "needs_review"]);
  await run(h, mini.root);
  expect(await state(h)).toEqual(after);
});

test("a draft kept on a revision after a failed vault write is carried to its meeting", async () => {
  h = await fresh();
  const mini = buildLegacyMini({ stores: [MEETINGS_DB] });
  close = () => mini.close();
  const ins = (table: string, row: Record<string, string | number | null>) => mini.insert(MEETINGS_DB, table, row);
  ins("drive_registrations", { file_id: "doc-9", revision: "r1", content: TEXT, updated_at: at });
  // The envelope holds the extraction as a JSON string, as the legacy migration kept it.
  ins("sources", {
    id: "s9", source_type: "google_drive", external_id: "doc-9", content_hash: sha(TEXT), revision: 1, modified_at: at, first_seen_at: at, status: "matched",
    metadata_json: JSON.stringify({ filename: "Retry", drive: { version: "r1" }, pending_extraction: { extraction: JSON.stringify(EXTRACTION), hash: "h" } }),
  });
  ins("meetings", { id: "m9", calendar_provider: "google", calendar_event_id: "evt-9", title: "Retry", start_at: at, end_at: at, attendees_json: "[]", match_status: "matched", created_at: at, updated_at: at });
  ins("meeting_sources", { meeting_id: "m9", source_id: "s9", linked_at: at, link_method: "auto" });
  expect(await legacyInvoke(h, "meetings", mini.root, [MEETINGS_DB])).toMatchObject({ ok: true });
  const [m] = await store(h, "select extraction->>'summary' as summary, note from mod_meetings.meetings where id = 'evt-9'");
  expect(m).toEqual({ summary: "Budget agreed.", note: null });
});

test("a draft on a revision not yet matched is kept on its source, and a publish of the revision uses it", async () => {
  h = await fresh();
  const mini = buildLegacyMini({ stores: [MEETINGS_DB] });
  close = () => mini.close();
  const ins = (table: string, row: Record<string, string | number | null>) => mini.insert(MEETINGS_DB, table, row);
  ins("drive_registrations", { file_id: "doc-7", revision: "r1", content: TEXT, updated_at: at });
  ins("sources", {
    id: "s7", source_type: "google_drive", external_id: "doc-7", content_hash: sha(TEXT), revision: 1, modified_at: at, first_seen_at: at, status: "pending",
    metadata_json: JSON.stringify({ filename: "Rematch", drive: { version: "r1" }, pending_extraction: { extraction: JSON.stringify(EXTRACTION), hash: "h" } }),
  });
  // Migration 5 deleted the link: no meeting holds the draft.
  expect(await legacyInvoke(h, "meetings", mini.root, [MEETINGS_DB])).toMatchObject({ ok: true });
  expect(await store(h, "select id, draft->>'summary' as summary from mod_meetings.sources")).toEqual([{ id: "doc-7@" + sha(TEXT).slice(0, 12), summary: "Budget agreed." }]);
  expect(await store(h, "select count(*)::int n from mod_meetings.meetings")).toEqual([{ n: 0 }]);
});

test("a task completed before the cutover with only a marker still counts as a filed action", async () => {
  h = await fresh();
  const mini = legacy();
  const KEY = "b".repeat(12);
  const result = await legacyInvoke(h, "meetings", mini.root, [MEETINGS_DB], { tasks: { "legacy-issue-1": "42" }, markers: { [`meeting:evt-1:${KEY}`]: "17", [`meeting:evt-unknown:${KEY}`]: "18", "source:other": "19" } });
  expect(result).toMatchObject({ ok: true, value: { counts: { action_markers: { read: 2, carried: 1, skipped: { "a meeting not carried": 1 } } } } });
  expect(await store(h, "select meeting_id, key, task from mod_meetings.actions_filed order by key")).toEqual([
    { meeting_id: "evt-1", key: "a".repeat(12), task: "42" },
    { meeting_id: "evt-1", key: KEY, task: "17" },
  ]);
});

test("a revision already published keeps no draft, so a re-render keeps the published extraction", async () => {
  h = await fresh();
  const mini = buildLegacyMini({ stores: [MEETINGS_DB] });
  close = () => mini.close();
  mini.insert(MEETINGS_DB, "drive_registrations", { file_id: "doc-8", revision: "r1", content: TEXT, updated_at: at });
  mini.insert(MEETINGS_DB, "sources", {
    id: "s8", source_type: "google_drive", external_id: "doc-8", content_hash: sha(TEXT), revision: 1, modified_at: at, first_seen_at: at, status: "processed",
    metadata_json: JSON.stringify({ filename: "Done", drive: { version: "r1" }, pending_extraction: { extraction: JSON.stringify(EXTRACTION), hash: "h" } }),
  });
  expect(await legacyInvoke(h, "meetings", mini.root, [MEETINGS_DB])).toMatchObject({ ok: true });
  expect(await store(h, "select draft from mod_meetings.sources")).toEqual([{ draft: null }]);
});

test("a note the owner edited by hand in the vault is kept as written, and a publish never renders over it", async () => {
  h = await fresh();
  const mini = legacy();
  const vault = mkdtempSync(join(tmpdir(), "notes-vault-"));
  const to = mkdtempSync(join(tmpdir(), "notes-staged-"));
  try {
    const generated = "# generated\n";
    const edited = "# Launch\n\nMy own notes, rewritten by hand.\n";
    // m1's note was edited since it was generated; the legacy row records the generated version's hash.
    mini.insert(MEETINGS_DB, "meetings", { id: "m5", calendar_provider: "google", calendar_event_id: "evt-5", title: "Plain", start_at: at, end_at: at, attendees_json: "[]", match_status: "matched", created_at: at, updated_at: at, canonical_note_path: "Meetings/plain.md", canonical_note_hash: sha(generated), extraction_json: JSON.stringify(EXTRACTION) });
    mkdirSync(join(vault, "Meetings"), { recursive: true });
    writeFileSync(join(vault, "Meetings/launch.md"), edited);
    writeFileSync(join(vault, "Meetings/plain.md"), generated);
    // A note legacy adopted from the vault (it recorded no generated hash) is the owner's as well.
    mini.insert(MEETINGS_DB, "meetings", { id: "m7", calendar_provider: "google", calendar_event_id: "evt-7", title: "Adopted", start_at: at, end_at: at, attendees_json: "[]", match_status: "matched", created_at: at, updated_at: at, canonical_note_path: "Meetings/adopted.md", extraction_json: JSON.stringify(EXTRACTION) });
    writeFileSync(join(vault, "Meetings/adopted.md"), "Adopted by hand.");
    // An owner who cleared a generated note on purpose has an empty note, which is still theirs.
    mini.insert(MEETINGS_DB, "meetings", { id: "m8", calendar_provider: "google", calendar_event_id: "evt-8", title: "Cleared", start_at: at, end_at: at, attendees_json: "[]", match_status: "matched", created_at: at, updated_at: at, canonical_note_path: "Meetings/cleared.md", canonical_note_hash: sha(generated), extraction_json: JSON.stringify(EXTRACTION) });
    writeFileSync(join(vault, "Meetings/cleared.md"), "");
    // A hand-edited note whose meeting has no extraction or draft is still the owner's text.
    mini.insert(MEETINGS_DB, "meetings", { id: "m9", calendar_provider: "google", calendar_event_id: "evt-9", title: "Bare", start_at: at, end_at: at, attendees_json: "[]", match_status: "matched", created_at: at, updated_at: at, canonical_note_path: "Meetings/bare.md", canonical_note_hash: sha(generated) });
    writeFileSync(join(vault, "Meetings/bare.md"), "Bare note.");
    rmSync(to, { recursive: true, force: true });
    const copied = await stageCopy({ from: mini.root, to, now: new Date(), notesFrom: vault });
    expect(copied.notes).toBe(4);
    expect(STAGED_NOTES).toBe(EDITED_NOTES);
    const run2 = await legacyInvoke(h, "meetings", to, [MEETINGS_DB, EDITED_NOTES], { tasks: { "legacy-issue-1": "42" } });
    expect(run2).toMatchObject({ ok: true, value: { counts: { edited_notes: { read: 4, carried: 4 } } } });
    const rows = await store(h, "select id, note, note_hash, note_edited from mod_meetings.meetings where published_at is not null order by id");
    expect(rows.find((r) => r.id === "evt-1")).toMatchObject({ note: edited, note_hash: sha(edited), note_edited: true });
    expect(rows.find((r) => r.id === "evt-9")).toMatchObject({ note: "Bare note.", note_edited: true });
    expect(rows.find((r) => r.id === "evt-8")).toMatchObject({ note: "", note_hash: sha(""), note_edited: true });
    expect(rows.find((r) => r.id === "evt-7")).toMatchObject({ note: "Adopted by hand.", note_edited: true });
    expect(rows.find((r) => r.id === "evt-5")).toMatchObject({ note_edited: false });
    expect(String(rows.find((r) => r.id === "evt-5")?.note)).toContain("Budget agreed");
  } finally {
    rmSync(vault, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("the stage-copy reads only notes inside the vault, and none when the vault is not given", async () => {
  const mini = legacy();
  const vault = mkdtempSync(join(tmpdir(), "notes-vault-"));
  const outside = mkdtempSync(join(tmpdir(), "notes-outside-"));
  const to = mkdtempSync(join(tmpdir(), "notes-staged-"));
  try {
    writeFileSync(join(outside, "secret.md"), "outside the vault");
    mini.insert(MEETINGS_DB, "meetings", { id: "m6", calendar_provider: "google", calendar_event_id: "evt-6", title: "Escape", start_at: at, end_at: at, attendees_json: "[]", match_status: "matched", created_at: at, updated_at: at, canonical_note_path: `../${outside.split("/").at(-1)}/secret.md`, canonical_note_hash: "x" });
    expect((await stageCopy({ from: mini.root, to, now: new Date(), notesFrom: vault })).notes).toBe(0);
    rmSync(to, { recursive: true, force: true });
    expect((await stageCopy({ from: mini.root, to, now: new Date() })).notes).toBe(0);
  } finally {
    for (const d of [vault, outside, to]) rmSync(d, { recursive: true, force: true });
  }
});
