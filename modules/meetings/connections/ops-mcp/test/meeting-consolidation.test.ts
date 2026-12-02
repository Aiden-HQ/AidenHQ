import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { renderMeetingLogEntry } from "../src/render/notes.js";
import { sha256 } from "../src/util/ids.js";
import { syncMeetings } from "../src/warehouse.js";
import { event, EXTRACTION, makeEnv, people } from "./helpers.js";

const TITLE = "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini";
const ROUTING = 'routes:\n  - calendar_title_regex: "(?i)product weekly"\n    target: "Projects/Product.md"\n';
const CONTENT = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the Product Weekly notes.`).join("\n");
const PATH = "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md";
const FIRST = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });

async function published(env: ReturnType<typeof makeEnv>): Promise<{ meetingId: string; sourceId: string }> {
  const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
  await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [FIRST], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
  const pub = (await env.app.meetings.publish(v1.source_id, EXTRACTION)) as { meeting_id: string };
  return { meetingId: pub.meeting_id, sourceId: v1.source_id };
}

/** A duplicate row the old path created for the same Drive document, matched to a shifted event id. */
function duplicateMeeting(env: ReturnType<typeof makeEnv>, sourceId: string, path: string | null, extraction: unknown | null = EXTRACTION): void {
  const ts = new Date().toISOString();
  env.app.db
    .prepare(
      `INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, timezone, attendees_json, match_status,
         canonical_note_path, extraction_json, extraction_hash, extraction_at, created_at, updated_at)
       VALUES ('mtg_ab', 'google', 'evt_ab', 'Product Weekly', '2026-12-01T13:00:00.000Z', '2026-12-01T13:30:00.000Z', 'Europe/Madrid', '[]', 'matched', ?, ?, ?, ?, ?, ?)`,
    )
    .run(path, extraction ? JSON.stringify(extraction) : null, extraction ? sha256(JSON.stringify(extraction)) : null, extraction ? ts : null, ts, ts);
  env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES ('mtg_ab', ?, ?, 'auto')").run(sourceId, ts);
  env.app.db.prepare("UPDATE match_decisions SET chosen_event_id = 'evt_ab' WHERE source_id = ?").run(sourceId);
}

describe("consolidation of a duplicate meeting for one Drive document", () => {
  it("does not adopt a note another live meeting still owns", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const { meetingId, sourceId } = await published(env);
    // The first meeting also links a second Drive document, so consolidation rightly leaves the rows
    // apart; the shifted row must then not take the first meeting's note as its own.
    const ts = new Date().toISOString();
    env.app.db
      .prepare("INSERT INTO sources (id, source_type, external_id, content_hash, size, revision, first_seen_at, status, metadata_json) VALUES ('src_other_doc', 'google_drive', 'drive_other', 'h', 1, 1, ?, 'matched', '{}')")
      .run(ts);
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES (?, 'src_other_doc', ?, 'auto')").run(meetingId, ts);

    // A legacy row for the shifted event id, linked to the same document and with no note of its own.
    duplicateMeeting(env, sourceId, null, null);
    const pub = (await env.app.meetings.publish(sourceId, EXTRACTION)) as { canonical_note: { path: string } };
    expect(pub.canonical_note.path).toBe("Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md");
    const ownerNote = readFileSync(join(env.vault, PATH), "utf8");
    expect(ownerNote).toContain("paperclip-meeting:evt_a");
    expect(ownerNote).not.toContain("drive_other");
    const second = readFileSync(join(env.vault, pub.canonical_note.path), "utf8");
    expect(second).not.toBe(ownerNote);
  });

  it("keeps the newer revision's extraction when the older row's link refreshed its updated_at", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const { meetingId, sourceId } = await published(env);
    // The newer revision stored its extraction on the duplicate row while the vault was down.
    const newer = { ...EXTRACTION, summary: "The newer revision's summary, stored while the vault was down." };
    duplicateMeeting(env, sourceId, null, newer);
    // The older row keeps a stale summary, but a transcript matched it and refreshed its updated_at
    // afterwards — so the row's own timestamp is newer than the extraction the duplicate holds.
    const stale = { ...EXTRACTION, summary: "The older revision's summary." };
    env.app.db
      .prepare("UPDATE meetings SET extraction_json = ?, extraction_hash = ?, extraction_at = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(stale), sha256(JSON.stringify(stale)), "2026-12-01T15:10:00.000Z", "2026-12-01T15:40:00.000Z", meetingId);
    env.app.db.prepare("UPDATE meetings SET updated_at = ? WHERE id = 'mtg_ab'").run("2026-12-01T15:20:00.000Z");

    // The newer revision retries a publish without its extraction: the fold must keep the newer one.
    env.app.db.prepare("DELETE FROM match_decisions WHERE source_id = ?").run(sourceId);
    env.app.db.prepare("INSERT INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at) VALUES (?, 'matched', 1, 'evt_ab', '{}', 'retry', '[]', 'matcher', ?)").run(sourceId, "2026-12-01T15:40:00.000Z");
    const pub = (await env.app.meetings.publish(sourceId)) as { canonical_note: { path: string; state: string } };
    expect(pub.canonical_note.path).toBe(PATH);
    const kept = env.app.db.prepare("SELECT extraction_json FROM meetings").get() as { extraction_json: string };
    expect(JSON.parse(kept.extraction_json).summary).toBe(newer.summary);
    expect(readFileSync(join(env.vault, PATH), "utf8")).toContain(newer.summary);
  });

  it("folds a duplicate whose old note is outside the read roots instead of failing every publish", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const { sourceId } = await published(env);
    // The duplicate's note is on disk, but the owner narrowed the read roots so it can no longer be read.
    const outside = "Archive/2026/2026-12-01 1400 - Product Weekly.md";
    mkdirSync(join(env.vault, "Archive", "2026"), { recursive: true });
    writeFileSync(join(env.vault, outside), "---\ntype: meeting\n---\n\n# Product Weekly\n");
    duplicateMeeting(env, sourceId, outside, null);

    const pub = (await env.app.meetings.publish(sourceId, EXTRACTION)) as { canonical_note: { path: string } };
    expect(pub.canonical_note.path).toBe(PATH);
    expect((env.app.db.prepare("SELECT COUNT(*) AS n FROM meetings").get() as { n: number }).n).toBe(1);
  });

  it("queues the warehouse deletion with the row, so a vault outage cannot leave the folded meeting live", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const { sourceId } = await published(env);
    // The duplicate reached the warehouse (its extraction was synced) and its note is gone. The vault
    // is down for the retried publish, so reconciliation cannot run; the deletion must still be queued.
    duplicateMeeting(env, sourceId, "Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md", EXTRACTION);
    const { renameSync } = await import("node:fs");
    const hidden = `${env.vault}.hidden`;
    renameSync(env.vault, hidden);
    try {
      await env.app.meetings.publish(sourceId, EXTRACTION);
    } finally {
      renameSync(hidden, env.vault);
    }
    expect(env.app.db.prepare("SELECT name FROM sync_cursors WHERE name LIKE 'warehouse:tombstone:%'").all()).toHaveLength(1);
  });

  it("leaves an owner's follow-up under a duplicate Meeting Log entry in place", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    writeFileSync(join(env.vault, "Projects", "Product.md"), "# Product\n\n## Meeting Log\n\n## Links\n");
    const { sourceId } = await published(env);
    duplicateMeeting(env, sourceId, "Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md");
    env.app.db
      .prepare("INSERT INTO meeting_targets (meeting_id, obsidian_path, routing_method, routing_confidence, write_status, written_at) VALUES ('mtg_ab', 'Projects/Product.md', 'rule', 1, 'written', ?)")
      .run(new Date().toISOString());
    const duplicateEntry = renderMeetingLogEntry(
      { calendar_event_id: "evt_ab", title: "Product Weekly", start_at: "2026-12-01T13:00:00.000Z", end_at: "2026-12-01T13:30:00.000Z", timezone: "Europe/Madrid", attendees: ["Alice", "Bob", "Alex"], tags: [] },
      EXTRACTION,
      "Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md",
    );
    const project = join(env.vault, "Projects", "Product.md");
    writeFileSync(project, `${readFileSync(project, "utf8")}\n${duplicateEntry}\n\nOwner follow-up: ask Alice about the diagram.\n`);

    await env.app.meetings.publish(sourceId, EXTRACTION);
    const note = readFileSync(project, "utf8");
    expect(note).toContain("Owner follow-up: ask Alice about the diagram.");
    expect(note).toContain("## Links");
  });

  it("clears a queued reconcile job whose survivor was folded into another meeting", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const { meetingId, sourceId } = await published(env);
    duplicateMeeting(env, sourceId, null, EXTRACTION);
    // A reconcile job for the duplicate's fold whose survivor (the document's meeting) is gone: a later
    // fold absorbed it, leaving only its event id in match_decisions.
    env.app.db
      .prepare("INSERT INTO sync_cursors (name, cursor, updated_at) VALUES ('reconcile:merge:stale', ?, ?)")
      .run(
        JSON.stringify({
          survivor: "gone",
          survivor_event_id: "evt_a",
          old_event_id: "evt_ab",
          from: null,
          to: null,
          targets: [],
          warehouse_tombstone: { meeting: { id: "mtg_gone" }, note: null },
        }),
        new Date().toISOString(),
      );
    // The scan flushes queued reconcile work before publishing anything.
    await env.app.meetings.scan();
    expect(env.app.db.prepare("SELECT COUNT(*) AS n FROM sync_cursors WHERE name LIKE 'reconcile:merge:%'").get()).toEqual({ n: 0 });
    const tombstones = env.app.db.prepare("SELECT name FROM sync_cursors WHERE name LIKE 'warehouse:tombstone:%'").all() as { name: string }[];
    expect(tombstones.map((t) => t.name)).toEqual(["warehouse:tombstone:mtg_gone"]);
    expect((env.app.db.prepare("SELECT id FROM meetings").all() as { id: string }[]).map((m) => m.id)).toContain(meetingId);
  });

  it("tombstones a folded meeting's warehouse row from the sync, even when its note is gone", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const { sourceId } = await published(env);
    duplicateMeeting(env, sourceId, "Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md", null);
    await env.app.meetings.publish(sourceId, EXTRACTION);

    const writes: { row: Record<string, unknown>; baseline: boolean }[] = [];
    const scopes = new Map<string, boolean>();
    const store = {
      migrate: async () => undefined,
      scope: async (s: string) => ({ baselined: !!scopes.get(s), cursor: null }),
      saveScope: async (s: string, _c: string | null, baselined = false) => void scopes.set(s, baselined || !!scopes.get(s)),
      upsert: async (_t: unknown, row: Record<string, unknown>, o: { baseline: boolean }) => (writes.push({ row, baseline: o.baseline }), "new"),
      run: async (_s: string, _sc: string, fn: () => Promise<number>) => fn(),
    };
    await syncMeetings(store as never, { db: env.app.db, vault: env.app.vault }, new Map());
    const gone = writes.filter((w) => w.row.meeting_id === "mtg_ab");
    expect(gone).toHaveLength(1);
    expect(gone[0]!.row.deleted).toBe(true);
    expect(env.app.db.prepare("SELECT COUNT(*) AS n FROM sync_cursors WHERE name LIKE 'warehouse:tombstone:%'").get()).toEqual({ n: 0 });
  });
});
