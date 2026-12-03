import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { MIGRATIONS } from "../src/db/migrations.js";
import { renderMeetingLogEntry } from "../src/render/notes.js";
import { sha256 } from "../src/util/ids.js";
import { event, EXTRACTION, makeEnv, people } from "./helpers.js";

const TITLE = "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini";
const ROUTING = 'routes:\n  - calendar_title_regex: "(?i)product weekly"\n    target: "Projects/Product.md"\n';
const CONTENT = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the Product Weekly notes.`).join("\n");

/**
 * One Drive document can be matched to two calendar events when the event id shifts by a character:
 * a new revision must not become a second meeting row (and so a second `<title> (2).md` note).
 */
describe("one Drive document, one meeting", () => {
  it("keeps a single meeting row and note when the calendar event id shifts and intermediate revisions were never matched", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");

    const first = event({
      id: "evt_a",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const shifted = event({
      id: "evt_ab",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T14:30:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });

    // V1 matches evt_a and is published.
    const v1 = env.app.meetings.registerDriveDocument({
      file_id: "drive_2480",
      title: TITLE,
      modified_time: "2026-12-01T15:05:00+01:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const m1 = (await env.app.meetings.match({
      source_id: v1.source_id,
      calendar_status: "ok",
      events: [first],
      hints: { title_guesses: [], people: [] },
      source_text: CONTENT,
    })) as { status: string };
    expect(m1.status).toBe("matched");
    const p1 = (await env.app.meetings.publish(v1.source_id, EXTRACTION)) as { canonical_note: { path: string; state: string } };
    expect(p1.canonical_note.state).toBe("created");
    expect(p1.canonical_note.path).toBe("Meetings/2026/12/2026-12-01 1400 - Product Weekly.md");

    // V2 and V3 are re-registrations of the same document, never matched: the chain breaks at V3.
    env.app.meetings.registerDriveDocument({
      file_id: "drive_2480",
      title: TITLE,
      modified_time: "2026-12-01T15:10:00+01:00",
      version: "V2",
      content: `${CONTENT}\nOne more line.`,
    });
    const v3 = env.app.meetings.registerDriveDocument({
      file_id: "drive_2480",
      title: TITLE,
      modified_time: "2026-12-01T15:15:00+01:00",
      version: "V3",
      content: `${CONTENT}\nTwo more lines.`,
    }) as { source_id: string };

    // The shifted event id no longer matches the chain, so it must resolve to the Drive document's meeting.
    const m3 = (await env.app.meetings.match({
      source_id: v3.source_id,
      calendar_status: "ok",
      events: [shifted],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nTwo more lines.`,
    })) as { status: string; event_id?: string };
    expect(m3.status).toBe("matched");
    expect(m3.event_id).toBe("evt_a");
    const p3 = (await env.app.meetings.publish(v3.source_id, EXTRACTION)) as { canonical_note: { path: string; state: string } };

    const counts = env.app.db.prepare("SELECT (SELECT COUNT(*) FROM meetings) meetings, (SELECT COUNT(DISTINCT meeting_id) FROM meeting_sources) meetings_linked").get() as { meetings: number; meetings_linked: number };
    expect(counts).toEqual({ meetings: 1, meetings_linked: 1 });
    expect(p3.canonical_note.path).toBe("Meetings/2026/12/2026-12-01 1400 - Product Weekly.md");
    expect(["updated", "unchanged"]).toContain(p3.canonical_note.state);
    const files = readdirSync(join(env.vault, "Meetings", "2026", "12"));
    expect(files).toEqual(["2026-12-01 1400 - Product Weekly.md"]);
    expect(files.some((f) => f.includes("(2)"))).toBe(false);
    const note = readFileSync(join(env.vault, "Meetings", "2026", "12", "2026-12-01 1400 - Product Weekly.md"), "utf8");
    expect(note).toContain('id: "drive_2480"');
  });

  it("adopts an existing note that already lists the Drive document instead of writing a (2) copy", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const base = { file_id: "drive_2480", title: TITLE, content: CONTENT };
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ ...base, modified_time: "2026-12-01T15:05:00+01:00", version: "V1" }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    const path = "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md";
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    expect(existsSync(join(env.vault, path))).toBe(true);

    // A duplicate meeting left by the old behaviour, for a shifted event id and the same note path.
    env.app.db
      .prepare(
        `INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, timezone, attendees_json, match_status, created_at, updated_at)
         VALUES ('mtg_dup', 'google', 'evt_ab', 'Product Weekly', ?, ?, 'Europe/Madrid', '[]', 'matched', ?, ?)`,
      )
      .run("2026-12-01T13:00:00.000Z", "2026-12-01T13:30:00.000Z", new Date().toISOString(), new Date().toISOString());
    const src = env.app.db.prepare("SELECT id FROM sources WHERE external_id = 'drive_2480'").get() as { id: string };
    env.app.db
      .prepare("UPDATE match_decisions SET chosen_event_id = 'evt_ab' WHERE source_id = ?")
      .run(src.id);

    const pub = (await env.app.meetings.publish(src.id, EXTRACTION)) as { canonical_note: { path: string; state: string } };
    expect(pub.canonical_note.path).toBe(path);
    expect(readdirSync(join(env.vault, "Meetings", "2026", "12"))).toEqual(["2026-12-01 1400 - Product Weekly.md"]);
  });

  it("folds a duplicate row the old path created for the same document into one meeting", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const shifted = event({ id: "evt_ab", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    // The old behaviour: a second revision of the same document created its own meeting for evt_ab.
    const v2 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:10:00+01:00", version: "V2", content: `${CONTENT}\nOne more line.` }) as { source_id: string };
    env.app.db
      .prepare(
        `INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, timezone, attendees_json, match_status, created_at, updated_at)
         VALUES ('mtg_ab', 'google', 'evt_ab', 'Product Weekly', ?, ?, 'Europe/Madrid', '[]', 'matched', ?, ?)`,
      )
      .run("2026-12-01T13:00:00.000Z", "2026-12-01T14:00:00.000Z", "2026-12-01T15:20:00.000Z", "2026-12-01T15:20:00.000Z");
    env.app.db
      .prepare("INSERT INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at) VALUES (?, 'matched', 1, 'evt_ab', '{}', 'old path', '[]', 'matcher', ?)")
      .run(v2.source_id, "2026-12-01T15:20:00.000Z");
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES ('mtg_ab', ?, ?, 'auto')").run(v2.source_id, "2026-12-01T15:20:00.000Z");
    // A transcript linked to that duplicate moves with it, so the one note keeps both sources.
    env.app.db
      .prepare("INSERT INTO sources (id, source_type, external_id, content_hash, size, revision, first_seen_at, status, metadata_json) VALUES ('src_notes', 'manual', 'notes_1', 'h', 1, 1, ?, 'matched', '{}')")
      .run("2026-12-01T15:20:00.000Z");
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES ('mtg_ab', 'src_notes', ?, 'auto')").run("2026-12-01T15:20:00.000Z");
    const pub = (await env.app.meetings.publish(v2.source_id, EXTRACTION)) as { canonical_note: { path: string } };
    const counts = env.app.db.prepare("SELECT (SELECT COUNT(*) FROM meetings) meetings").get() as { meetings: number };
    expect(counts.meetings).toBe(1);
    expect(pub.canonical_note.path).toBe("Meetings/2026/12/2026-12-01 1400 - Product Weekly.md");
    expect(readdirSync(join(env.vault, "Meetings", "2026", "12"))).toEqual(["2026-12-01 1400 - Product Weekly.md"]);
    const note = readFileSync(join(env.vault, pub.canonical_note.path), "utf8");
    expect(note).toContain('id: "drive_2480"');
    expect(note).toContain('id: "src_notes"');
  });

  it("keeps the owner's edits when adopting an existing note", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    const path = "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md";
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    const edited = `${readFileSync(join(env.vault, path), "utf8")}\nA sentence the owner added.\n`;
    writeFileSync(join(env.vault, path), edited);

    // A duplicate meeting for the same document, whose publish adopts the owner-edited note.
    env.app.db
      .prepare(
        `INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, timezone, attendees_json, match_status, created_at, updated_at)
         VALUES ('mtg_dup', 'google', 'evt_ab', 'Product Weekly', ?, ?, 'Europe/Madrid', '[]', 'matched', ?, ?)`,
      )
      .run("2026-12-01T13:00:00.000Z", "2026-12-01T13:30:00.000Z", new Date().toISOString(), new Date().toISOString());
    const src = env.app.db.prepare("SELECT id FROM sources WHERE external_id = 'drive_2480'").get() as { id: string };
    env.app.db.prepare("UPDATE match_decisions SET chosen_event_id = 'evt_ab' WHERE source_id = ?").run(src.id);

    const pub = (await env.app.meetings.publish(src.id, EXTRACTION)) as { canonical_note: { path: string; state: string } };
    expect(pub.canonical_note).toEqual({ path, state: "kept_user_edits" });
    expect(readFileSync(join(env.vault, path), "utf8")).toBe(edited);
    expect(readdirSync(join(env.vault, "Meetings", "2026", "12"))).toEqual(["2026-12-01 1400 - Product Weekly.md"]);
  });
  it("does not fold a meeting that holds a different Drive document into this one", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const shifted = event({ id: "evt_ab", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T14:30:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    // evt_ab already has a meeting of its own, but only a local transcript — no Drive document at all.
    env.app.db
      .prepare("INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, timezone, attendees_json, match_status, created_at, updated_at) VALUES ('mtg_b', 'google', 'evt_ab', 'Product Weekly', '2026-12-01T13:00:00.000Z', '2026-12-01T13:30:00.000Z', 'Europe/Madrid', '[]', 'matched', ?, ?)")
      .run(new Date().toISOString(), new Date().toISOString());
    env.app.db
      .prepare("INSERT INTO sources (id, source_type, external_id, content_hash, size, revision, first_seen_at, status, metadata_json) VALUES ('src_notes', 'manual', 'notes_1', 'h', 1, 1, ?, 'matched', '{}')")
      .run(new Date().toISOString());
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES ('mtg_b', 'src_notes', ?, 'manual')").run(new Date().toISOString());

    // An intermediate revision nobody matched breaks the carry-forward chain, so the newest revision
    // is matched afresh — to the shifted event, which must still resolve to the document's meeting.
    env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:08:00+01:00", version: "V2", content: `${CONTENT}\nIntermediate line.` });
    const v3 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:10:00+01:00", version: "V3", content: `${CONTENT}\nNew line.` }) as { source_id: string };
    const m3 = (await env.app.meetings.match({ source_id: v3.source_id, calendar_status: "ok", events: [shifted], hints: { title_guesses: [], people: [] }, source_text: CONTENT })) as { event_id?: string };
    expect(m3).toMatchObject({ event_id: "evt_a" });
    await env.app.meetings.publish(v3.source_id, EXTRACTION);

    expect((env.app.db.prepare("SELECT COUNT(*) AS n FROM meetings").get() as { n: number }).n).toBe(2);
    const kept = env.app.db.prepare("SELECT COUNT(*) AS n FROM meeting_sources WHERE meeting_id = 'mtg_b' AND source_id = 'src_notes'").get() as { n: number };
    expect(kept.n).toBe(1);
  });

  it("keeps a user's explicit choice of the shifted event when consolidating", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const path = "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md";
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    // The document's newer revision was matched to evt_ab by a person, so evt_ab is the meeting to keep.
    const v2 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:10:00+01:00", version: "V2", content: `${CONTENT}\nNew line.` }) as { source_id: string };
    env.app.db
      .prepare("INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, timezone, attendees_json, match_status, created_at, updated_at) VALUES ('mtg_b', 'google', 'evt_ab', 'Product Weekly', '2026-12-01T13:00:00.000Z', '2026-12-01T13:30:00.000Z', 'Europe/Madrid', '[]', 'matched', ?, ?)")
      .run(new Date().toISOString(), new Date().toISOString());
    env.app.db
      .prepare("INSERT INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at) VALUES (?, 'matched', 1, 'evt_ab', '{}', 'Resolved by user', '[]', 'user', ?)")
      .run(v2.source_id, new Date().toISOString());
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES ('mtg_b', ?, ?, 'manual')").run(v2.source_id, new Date().toISOString());

    const pub = (await env.app.meetings.publish(v2.source_id, EXTRACTION)) as { canonical_note: { path: string } };
    const rows = env.app.db.prepare("SELECT calendar_event_id FROM meetings").all() as { calendar_event_id: string }[];
    expect(rows).toEqual([{ calendar_event_id: "evt_ab" }]);
    expect(pub.canonical_note.path).toBe(path);
    expect(readdirSync(join(env.vault, "Meetings", "2026", "12"))).toEqual(["2026-12-01 1400 - Product Weekly.md"]);
  });

  it("reports the unapplied summary when a first extraction lands on an existing note after a retry", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const path = "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md";
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    const edited = `${readFileSync(join(env.vault, path), "utf8")}\nA sentence the owner added.\n`;
    writeFileSync(join(env.vault, path), edited);
    // The database was recreated: the same extraction is stored, but the note's write hash is gone.
    const { sha256 } = await import("../src/util/ids.js");
    env.app.db.prepare("UPDATE meetings SET extraction_json = ?, extraction_hash = ?, canonical_note_hash = NULL").run(JSON.stringify(EXTRACTION), sha256(JSON.stringify(EXTRACTION)));

    const pub = (await env.app.meetings.publish(v1.source_id)) as { canonical_note: { state: string } };
    expect(pub.canonical_note.state).toBe("kept_user_edits");
    expect(env.paperclip.byLabel("needs-review")).toHaveLength(1);
  });
  it("moves a duplicate's Meeting Log entry into the one note without leaving two", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    writeFileSync(join(env.vault, "Projects", "Product.md"), "# Product\n\n## Meeting Log\n\n## Links\n");
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const shifted = event({ id: "evt_ab", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T14:30:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    // The old path published a duplicate for evt_ab, so the project note holds a second entry.
    const v1row = env.app.db.prepare("SELECT id FROM sources WHERE external_id = 'drive_2480'").get() as { id: string };
    const v2 = { source_id: v1row.id };
    env.app.db
      .prepare("INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, timezone, attendees_json, match_status, canonical_note_path, extraction_json, extraction_hash, created_at, updated_at) VALUES ('mtg_ab', 'google', 'evt_ab', 'Product Weekly', '2026-12-01T13:00:00.000Z', '2026-12-01T13:30:00.000Z', 'Europe/Madrid', '[]', 'matched', 'Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md', ?, ?, ?, ?)")
      .run(JSON.stringify(EXTRACTION), sha256(JSON.stringify(EXTRACTION)), new Date().toISOString(), new Date().toISOString());
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES ('mtg_ab', ?, ?, 'auto')").run(v2.source_id, new Date().toISOString());
    env.app.db.prepare("UPDATE match_decisions SET chosen_event_id = 'evt_ab' WHERE source_id = ?").run(v2.source_id);
    env.app.db.prepare("INSERT INTO meeting_targets (meeting_id, obsidian_path, routing_method, routing_confidence, write_status, written_at) VALUES ('mtg_ab', 'Projects/Product.md', 'rule', 1, 'written', ?)").run(new Date().toISOString());
    const project = join(env.vault, "Projects", "Product.md");
    // The duplicate's Meeting Log entry, as the old path rendered it for its own event and `(2)` note.
    const duplicateEntry = renderMeetingLogEntry(
      { calendar_event_id: "evt_ab", title: "Product Weekly", start_at: "2026-12-01T13:00:00.000Z", end_at: "2026-12-01T13:30:00.000Z", timezone: "Europe/Madrid", attendees: ["Alice", "Bob", "Alex"], tags: [] },
      EXTRACTION,
      "Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md",
    );
    writeFileSync(project, `${readFileSync(project, "utf8")}\n${duplicateEntry}\n`);
    // A leftover duplicate canonical note too.
    writeFileSync(join(env.vault, "Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md"), "---\ntype: meeting\n---\n\n# Product Weekly\n\n<!-- paperclip-meeting:evt_ab -->\n");

    const pub = (await env.app.meetings.publish(v2.source_id, EXTRACTION)) as { canonical_note: { path: string } };
    const note = readFileSync(project, "utf8");
    expect(note.split("paperclip-meeting:evt_a").length - 1).toBe(1);
    expect(note).not.toContain("paperclip-meeting:evt_ab");
    expect(note).not.toContain("Product Weekly (2)");
    expect(pub.canonical_note.path).toBe("Meetings/2026/12/2026-12-01 1400 - Product Weekly.md");
    const copy = readFileSync(join(env.vault, "Meetings/2026/12/2026-12-01 1400 - Product Weekly (2).md"), "utf8");
    expect(copy).toContain("no longer updated by AidenHQ");
  });
  it("records the note as ours when a recreated database finds an identical note", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const path = "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md";
    const first = event({ id: "evt_a", title: "Product Weekly", start: "2026-12-01T14:00:00+01:00", end: "2026-12-01T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    const v1 = env.app.meetings.registerDriveDocument({ file_id: "drive_2480", title: TITLE, modified_time: "2026-12-01T15:05:00+01:00", version: "V1", content: CONTENT }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [first], hints: { title_guesses: [], people: [] }, source_text: CONTENT });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    // The database was recreated: no note hash, but the file on disk is exactly what we render.
    env.app.db.prepare("UPDATE meetings SET canonical_note_hash = NULL").run();
    const again = (await env.app.meetings.publish(v1.source_id, EXTRACTION)) as { canonical_note: { path: string; state: string } };
    expect(again.canonical_note).toEqual({ path, state: "unchanged" });
    const hash = (env.app.db.prepare("SELECT canonical_note_hash FROM meetings").get() as { canonical_note_hash: string | null }).canonical_note_hash;
    expect(hash).not.toBeNull();

    // A later, different summary now reaches the note instead of being kept as if edited.
    const next = (await env.app.meetings.publish(v1.source_id, { ...EXTRACTION, summary: "A newer summary of the meeting." })) as {
      canonical_note: { path: string; state: string };
    };
    expect(next.canonical_note).toEqual({ path, state: "updated" });
    expect(readFileSync(join(env.vault, path), "utf8")).toContain("A newer summary of the meeting.");
  });

  it("gives each occurrence of a recurring meeting its own meeting and note when it reuses one document", async () => {
    const env = makeEnv({ routing: ROUTING });
    const weekly = (id: string, day: string) =>
      event({ id, series_id: "series", title: "Product Weekly", start: `${day}T14:00:00+01:00`, end: `${day}T15:00:00+01:00`, attendees: people("Alice", "Bob"), attachments: [{ file_id: "running_doc" }] });
    const doc = { file_id: "running_doc", title: "Notes - Product Weekly" };
    const hints = { title_guesses: [], people: [] };

    env.now.ms = Date.parse("2026-11-24T16:00:00+01:00");
    const v1 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-11-24T14:55:00+01:00", version: "1", content: "Nov 24 notes" }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [weekly("evt_1124", "2026-11-24")], hints });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    const first = "Meetings/2026/11/2026-11-24 1400 - Product Weekly.md";
    const firstNote = readFileSync(join(env.vault, first), "utf8");

    // A small re-save inside the first occurrence's window matches nothing new and stays with it.
    env.now.ms = Date.parse("2026-11-24T16:10:00+01:00");
    const edit = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-11-24T16:00:00+01:00", version: "2", content: "Nov 24 notes, typo fixed" }) as { source_id: string };
    const e = (await env.app.meetings.match({ source_id: edit.source_id, calendar_status: "ok", events: [], hints })) as { event_id?: string };
    expect(e.event_id).toBe("evt_1124");

    // The next week's notes go into the same file: that revision is the next occurrence, not the first one.
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const v2 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-12-01T14:55:00+01:00", version: "3", content: "Dec 1 notes\nNov 24 notes" }) as { source_id: string };
    const m2 = (await env.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [weekly("evt_1201", "2026-12-01")], hints })) as { status: string; event_id?: string };
    expect(m2).toMatchObject({ status: "matched", event_id: "evt_1201", date: "2026-12-01" });
    const p2 = (await env.app.meetings.publish(v2.source_id, { ...EXTRACTION, summary: "The December meeting." })) as { canonical_note: { path: string; state: string } };
    expect(p2.canonical_note).toEqual({ path: "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md", state: "created" });

    expect((env.app.db.prepare("SELECT COUNT(*) n FROM meetings").get() as { n: number }).n).toBe(2);
    expect(readFileSync(join(env.vault, first), "utf8")).toBe(firstNote);
  });

  it("does not finalize a later occurrence whose event is not yet on the calendar", async () => {
    const env = makeEnv({ routing: ROUTING });
    const weekly = (id: string, day: string) =>
      event({ id, series_id: "series", title: "Product Weekly", start: `${day}T14:00:00+01:00`, end: `${day}T15:00:00+01:00`, attendees: people("Alice", "Bob"), attachments: [{ file_id: "running_doc" }] });
    const doc = { file_id: "running_doc", title: "Notes - Product Weekly" };
    const hints = { title_guesses: [], people: [] };

    env.now.ms = Date.parse("2026-11-24T16:00:00+01:00");
    const v1 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-11-24T14:55:00+01:00", version: "1", content: "Nov 24 notes" }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [weekly("evt_1124", "2026-11-24")], hints });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    // The document gains next week's section before that occurrence is visible on the calendar. With no
    // event to match it must not be carried to the earlier meeting (that would publish over its note).
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const v2 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-12-01T14:55:00+01:00", version: "2", content: "Dec 1 notes\nNov 24 notes" }) as { source_id: string };
    const m2 = (await env.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [], hints })) as { status: string; event_id?: string };
    expect(m2.event_id).not.toBe("evt_1124");
    expect(["needs_review", "unmatched"]).toContain(m2.status);
    const link = env.app.db.prepare("SELECT COUNT(*) n FROM meeting_sources WHERE source_id = ?").get(v2.source_id) as { n: number };
    expect(link.n).toBe(0);
  });

  it("fetches the later occurrence's window when a reused document's title keeps an earlier date", async () => {
    const env = makeEnv({ routing: ROUTING });
    const doc = { file_id: "running_doc", title: "Product Weekly - 2026/11/24 14:00 GMT+01:00 - Notes by Gemini" };
    const v = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-12-01T14:55:00+01:00", version: "1", content: "Dec 1 notes" }) as { source_id: string; calendar_window: { start: string; end: string } };
    // The window reaches the Dec 1 occurrence even though the title still names Nov 24.
    expect(Date.parse(v.calendar_window.start)).toBeLessThanOrEqual(Date.parse("2026-12-01T14:00:00+01:00"));
    expect(Date.parse(v.calendar_window.end)).toBeGreaterThanOrEqual(Date.parse("2026-12-01T14:00:00+01:00"));
  });

  it("keeps a vault-pending revision's extraction on the source so its own occurrence still gets it", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-11-24T16:00:00+01:00");
    const doc = { file_id: "running_doc", title: "Notes - Product Weekly" };
    const v1 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-11-24T14:55:00+01:00", version: "1", content: "Nov 24 notes" }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [event({ id: "evt_1124", title: "Product Weekly", start: "2026-11-24T14:00:00+01:00", end: "2026-11-24T15:00:00+01:00", attachments: [{ file_id: "running_doc" }] })], hints: { title_guesses: [], people: [] } });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    const v2 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-12-01T14:55:00+01:00", version: "2", content: "Dec 1 notes" }) as { source_id: string };
    // The old carry-forward published the Dec 1 revision while the vault was down: its extraction landed on the
    // Nov 24 meeting and the source is obsidian_write_pending.
    const meeting = env.app.db.prepare("SELECT id FROM meetings").get() as { id: string };
    const dec = { ...EXTRACTION, summary: "The December meeting." };
    env.app.db.prepare("UPDATE meetings SET extraction_json = ?, extraction_hash = ? WHERE id = ?").run(JSON.stringify(dec), sha256(JSON.stringify(dec)), meeting.id);
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES (?, ?, 'x', 'carried_forward')").run(meeting.id, v2.source_id);
    env.app.db.prepare("INSERT INTO match_decisions (source_id, status, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at) VALUES (?, 'matched', 'evt_1124', '{}', 'Carried forward', '[]', 'matcher', 'x')").run(v2.source_id);
    env.app.db.prepare("UPDATE sources SET status = 'obsidian_write_pending' WHERE id = ?").run(v2.source_id);

    env.app.db.exec(MIGRATIONS.find((m) => m.version === 5)!.sql);
    // The source is back to matching and carries the extraction its own occurrence will publish.
    expect(env.app.db.prepare("SELECT status FROM sources WHERE id = ?").get(v2.source_id)).toEqual({ status: "pending" });
    const md = JSON.parse((env.app.db.prepare("SELECT metadata_json FROM sources WHERE id = ?").get(v2.source_id) as { metadata_json: string }).metadata_json) as { pending_extraction?: { extraction?: string } };
    expect(JSON.parse(md.pending_extraction!.extraction!).summary).toBe("The December meeting.");
    // The earlier occurrence keeps its written note and no longer holds the later occurrence's extraction,
    // so a stray republish of it cannot write December's summary over November's note.
    const nov = env.app.db.prepare("SELECT extraction_json, canonical_note_path FROM meetings WHERE id = ?").get(meeting.id) as { extraction_json: string | null; canonical_note_path: string | null };
    expect(nov.extraction_json).toBeNull();
    expect(nov.canonical_note_path).toBe("Meetings/2026/11/2026-11-24 1400 - Product Weekly.md");
  });

  it("sends an unpublished revision carried forward before the occurrence check back to matching", async () => {
    const env = makeEnv({ routing: ROUTING });
    env.now.ms = Date.parse("2026-11-24T16:00:00+01:00");
    const doc = { file_id: "running_doc", title: "Notes - Product Weekly" };
    const v1 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-11-24T14:55:00+01:00", version: "1", content: "Nov 24 notes" }) as { source_id: string };
    await env.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [event({ id: "evt_1124", title: "Product Weekly", start: "2026-11-24T14:00:00+01:00", end: "2026-11-24T15:00:00+01:00", attachments: [{ file_id: "running_doc" }] })], hints: { title_guesses: [], people: [] } });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    const v2 = env.app.meetings.registerDriveDocument({ ...doc, modified_time: "2026-12-01T14:55:00+01:00", version: "2", content: "Dec 1 notes" }) as { source_id: string };
    // The state the old carry-forward left: matched to the earlier occurrence, then marked failed.
    const meeting = env.app.db.prepare("SELECT id FROM meetings").get() as { id: string };
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES (?, ?, 'x', 'carried_forward')").run(meeting.id, v2.source_id);
    env.app.db.prepare("INSERT INTO match_decisions (source_id, status, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at) VALUES (?, 'matched', 'evt_1124', '{}', 'Carried forward', '[]', 'matcher', 'x')").run(v2.source_id);
    env.app.db.prepare("UPDATE sources SET status = 'failed', attempts = 1 WHERE id = ?").run(v2.source_id);

    env.app.db.exec(MIGRATIONS.find((m) => m.version === 5)!.sql);
    expect(env.app.db.prepare("SELECT status, attempts FROM sources WHERE id = ?").get(v2.source_id)).toEqual({ status: "pending", attempts: 0 });
    expect(env.app.db.prepare("SELECT COUNT(*) n FROM match_decisions WHERE source_id = ?").get(v2.source_id)).toEqual({ n: 0 });
    expect(env.app.db.prepare("SELECT status FROM sources WHERE id = ?").get(v1.source_id)).toEqual({ status: "processed" });
  });
});
