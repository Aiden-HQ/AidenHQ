import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { openDb } from "../src/db/db.js";
import { TaskService } from "../src/paperclip/tasks.js";
import { sha256 } from "../src/util/ids.js";
import { EXTRACTION, FakePaperclip, event, makeEnv, people, silentLog, writeAt } from "./helpers.js";

describe("resolving a meeting as off-calendar without an open review task", () => {
  it("publishes a needs_review source whose review task was closed first", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] Kinexys...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const weekly = event({ id: "w", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00", attendees: people("Carol", "Alex") });
    const partner = event({ id: "p", title: "Partner Wallet Call", start: "2026-10-04T15:00:00+02:00", end: "2026-10-04T15:30:00+02:00", attendees: people("Dan", "Alex") });
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const m = (await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly, partner], hints: { title_guesses: [], people: [] } })) as { status: string; review_task: { issue_id: string } };
    expect(m.status).toBe("needs_review");
    expect(env.paperclip.issues.get(m.review_task.issue_id)!.status).toBe("todo");
    // The review task is closed before any off-calendar reply is applied.
    env.paperclip.issues.get(m.review_task.issue_id)!.status = "done";

    const resolved = (await env.app.meetings.resolve(sourceId, "unscheduled", "Impromptu Kinexys call with JPM.")) as { status: string; unscheduled?: boolean };
    expect(resolved.status).toBe("matched");
    expect(resolved.unscheduled).toBe(true);
    expect(env.paperclip.comments.get(m.review_task.issue_id) ?? []).toHaveLength(0);
    expect(env.app.db.prepare("SELECT calendar_provider, calendar_event_id FROM meetings").get()).toMatchObject({ calendar_provider: "none" });

    const pub = await env.app.meetings.publish(sourceId, EXTRACTION, "none", "Kinexys call with JPM");
    expect(pub.status).toBe("processed");
    const path = `Meetings/2026/10/${pub.canonical_note.path.split("/").pop()!}`;
    expect(pub.canonical_note.path).toMatch(/^Meetings\/2026\/10\/2026-10-04 \d{4} - Kinexys call with JPM\.md$/);
    expect(readFileSync(join(env.vault, path), "utf8")).toContain("Nimbus embedded wallets");
  });

  it("publishes an unmatched Drive document whose score is below the review range", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const reg = env.app.meetings.registerDriveDocument({
      file_id: "drive_file_1",
      title: "Kinexys 2026/10/04 14:00 GMT+02:00",
      modified_time: "2026-10-04T15:40:00+02:00",
      web_link: "https://drive.example.com/drive_file_1",
      content: "A short note about a Kinexys transaction evidence report.",
    }) as { source_id: string };
    const unrelated = event({ id: "unrelated", title: "Quarterly Facilities Review", start: "2026-10-05T09:00:00+02:00", end: "2026-10-05T10:00:00+02:00", attendees: people("Zoe") });
    const m = (await env.app.meetings.match({ source_id: reg.source_id, calendar_status: "ok", events: [unrelated], hints: { title_guesses: [], people: [] }, source_text: "A short note about a Kinexys transaction evidence report." })) as { status: string; review_task?: unknown };
    expect(m.status).toBe("unmatched");
    expect(m.review_task).toBeUndefined();
    expect(env.paperclip.issues.size).toBe(0);

    const resolved = (await env.app.meetings.resolve(reg.source_id, "off-calendar", "Impromptu Kinexys call with JPM.")) as { status: string; unscheduled?: boolean };
    expect(resolved.status).toBe("matched");
    expect(resolved.unscheduled).toBe(true);

    const pub = await env.app.meetings.publish(reg.source_id, EXTRACTION, "none", "Kinexys evidence with JPM");
    expect(pub.status).toBe("processed");
    const path = pub.canonical_note.path;
    expect(path).toMatch(/^Meetings\/2026\/10\/2026-10-04 \d{4} - Kinexys evidence with JPM\.md$/);
    const note = readFileSync(join(env.vault, path), "utf8");
    expect(note).toContain("Nimbus embedded wallets");
    expect(env.app.db.prepare("SELECT calendar_provider, title FROM meetings").get()).toMatchObject({ calendar_provider: "none", title: "Kinexys evidence with JPM" });
  });

  it("keeps the published title and dates when the same resolution is repeated", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] Kinexys...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const weekly = event({ id: "w", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00" });
    const partner = event({ id: "p", title: "Partner Wallet Call", start: "2026-10-04T15:00:00+02:00", end: "2026-10-04T15:30:00+02:00" });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly, partner], hints: { title_guesses: [], people: [] } });
    await env.app.meetings.resolve(sourceId, "unscheduled", "Impromptu call.");
    const first = await env.app.meetings.publish(sourceId, EXTRACTION, "none", "Kinexys call with JPM");
    const before = env.app.db.prepare("SELECT title, start_at, end_at FROM meetings").get() as { title: string; start_at: string; end_at: string };
    expect(before.title).toBe("Kinexys call with JPM");

    env.now.ms += 60_000;
    const again = (await env.app.meetings.resolve(sourceId, "unscheduled", "Still the impromptu call.")) as { status: string; unscheduled?: boolean };
    expect(again).toMatchObject({ status: "matched", unscheduled: true });
    const after = env.app.db.prepare("SELECT title, start_at, end_at FROM meetings").get() as { title: string; start_at: string; end_at: string };
    expect(after).toEqual(before);
    expect(JSON.parse((env.app.db.prepare("SELECT metadata_json FROM sources WHERE id = ?").get(sourceId) as { metadata_json: string }).metadata_json).user_note).toBe("Still the impromptu call.");
    expect(first.status).toBe("processed");
  });

  it("keeps the stored note when a repeat resolution omits one", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] Kinexys...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const weekly = event({ id: "w", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00" });
    const partner = event({ id: "p", title: "Partner Wallet Call", start: "2026-10-04T15:00:00+02:00", end: "2026-10-04T15:30:00+02:00" });
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly, partner], hints: { title_guesses: [], people: [] } });
    await env.app.meetings.resolve(sourceId, "unscheduled", "Impromptu call with Sarthak from JPM.");
    await env.app.meetings.resolve(sourceId, "unscheduled");
    const md = JSON.parse((env.app.db.prepare("SELECT metadata_json FROM sources WHERE id = ?").get(sourceId) as { metadata_json: string }).metadata_json) as { user_note?: string };
    expect(md.user_note).toBe("Impromptu call with Sarthak from JPM.");
  });

  it("drops the old calendar link when a matched transcript is corrected to unscheduled", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    const m = (await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } })) as { status: string };
    expect(m.status).toBe("matched");
    expect((env.app.db.prepare("SELECT COUNT(*) AS n FROM meeting_sources").get() as { n: number }).n).toBe(1);

    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    const links = env.app.db.prepare("SELECT m.calendar_event_id FROM meeting_sources ms JOIN meetings m ON m.id = ms.meeting_id WHERE ms.source_id = ?").all(sourceId) as { calendar_event_id: string }[];
    expect(links).toEqual([{ calendar_event_id: expect.stringContaining("unscheduled:") }]);
  });

  it("does not create a review task for a decision already made while Paperclip was down", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] wallet...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const weekly = event({ id: "weekly_1", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00" });
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    env.paperclip.up = false;
    const m = (await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly], hints: { title_guesses: [], people: [] } })) as { status: string; review_task: { state: string } };
    expect(m.status).toBe("needs_review");
    expect(m.review_task.state).toBe("pending_create");
    await env.app.meetings.resolve(sourceId, "unscheduled", "Impromptu call.");
    env.paperclip.up = true;
    const next = (await env.app.meetings.scan()) as { work: { source_id: string; status: string }[] };
    expect(env.paperclip.issues.size).toBe(0);
    expect(next.work).toEqual([expect.objectContaining({ source_id: sourceId, status: "matched" })]);
  });

  it("still applies a candidate number and 'ignore'", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] wallet...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const weekly = event({ id: "weekly_1", series_id: "weekly", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00", attendees: people("Carol", "Alex") });
    const partner = event({ id: "partner_1", title: "Partner Wallet Call", start: "2026-10-04T15:00:00+02:00", end: "2026-10-04T15:30:00+02:00", attendees: people("Dan", "Alex") });
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly, partner], hints: { title_guesses: [], people: [] } });
    const picked = (await env.app.meetings.resolve(sourceId, "2")) as { status: string; event_id: string };
    expect(picked).toMatchObject({ status: "matched", event_id: "weekly_1" });
    const ignored = (await env.app.meetings.resolve(sourceId, "ignore")) as { status: string };
    expect(ignored.status).toBe("ignored");
  });

  it("keeps the published meeting when a renamed transcript is resolved off-calendar again", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] Kinexys...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const weekly = event({ id: "w", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00" });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly], hints: { title_guesses: [], people: [] } });
    await env.app.meetings.resolve(sourceId, "unscheduled", "Impromptu call.");
    const first = await env.app.meetings.publish(sourceId, EXTRACTION, "none", "Kinexys call with JPM");
    expect(first.status).toBe("processed");
    const before = env.app.db.prepare("SELECT id, title, start_at, end_at FROM meetings").all();
    // Publishing renamed the recorder-named transcript, so repeating the resolution no longer computes the same event id.
    const externalId = (env.app.db.prepare("SELECT external_id FROM sources WHERE id = ?").get(sourceId) as { external_id: string }).external_id;
    expect(externalId).not.toBe("2026-10-04_1501.md");

    await env.app.meetings.resolve(sourceId, "unscheduled", "Still the impromptu call.");
    expect(env.app.db.prepare("SELECT id, title, start_at, end_at FROM meetings").all()).toEqual(before);
    const again = await env.app.meetings.publish(sourceId, EXTRACTION, "none", "A different title");
    expect(again.canonical_note.path).toBe(first.canonical_note.path);
  });

  it("takes a corrected match's own published meeting and Meeting Log entry out of the record", async () => {
    const env = makeEnv();
    writeFileSync(join(env.vault, "Projects", "Open Merchant Stack.md"), "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    const matched = (await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } })) as { status: string };
    expect(matched.status).toBe("matched");
    const pub = await env.app.meetings.publish(sourceId, EXTRACTION);
    expect(pub.targets).toEqual([{ path: "Projects/Open Merchant Stack.md", method: "rule", state: "written" }]);
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).toContain("paperclip-meeting:evt_oms_nimbus_20261004");

    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    // The old calendar meeting had only this transcript: it is gone from the published record, and its note says so.
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE calendar_event_id = ?").get("evt_oms_nimbus_20261004")).toBeUndefined();
    expect(env.app.db.prepare("SELECT COUNT(*) AS n FROM meeting_sources WHERE source_id = ?").get(sourceId)).toEqual({ n: 1 });
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).toContain("no longer reflects a published meeting");
    const log = readFileSync(join(env.vault, "Projects", "Open Merchant Stack.md"), "utf8");
    expect(log).not.toContain("paperclip-meeting:evt_oms_nimbus_20261004");
    expect(log).toContain("Human notes here.");
    expect(log).toContain("## Links");
  });

  it("cancels a review task still waiting to be created and never files it", async () => {
    const db = openDb(":memory:");
    const paperclip = new FakePaperclip();
    const tasks = new TaskService(db, paperclip, silentLog);
    const draft = { title: "Review match", provenance: [], reason: "check", labels: ["needs_review"] };
    paperclip.up = false;
    expect((await tasks.upsert("review:match:local:abc", "meeting_review", draft)).state).toBe("pending_create");
    await tasks.resolve("review:match:local:abc", "Resolved off-calendar.");
    paperclip.up = true;
    expect(await tasks.retryPending()).toHaveLength(0);
    expect(paperclip.issues.size).toBe(0);
  });

  it("closes the idempotent issue a concurrent creation returned, and keeps its id when the close is refused", async () => {
    const db = openDb(":memory:");
    const paperclip = new FakePaperclip();
    const tasks = new TaskService(db, paperclip, silentLog);
    const draft = { title: "Review match", provenance: [], reason: "check", labels: ["needs_review"] };
    const marker = "review:match:local:shared";
    const ts = new Date().toISOString();
    // Paperclip returns the same issue to two creations. The other caller marks the row open after this call gets the issue back.
    paperclip.byKey.set(`pw-${sha256(marker).slice(0, 32)}`, "iss_shared");
    paperclip.issues.set("iss_shared", { id: "iss_shared", identifier: "PEN-9", status: "todo", input: { title: "Review match", description: "", labels: ["needs_review"], idempotency_key: "" } });
    db.prepare("INSERT INTO external_tasks (marker, kind, status, payload_json, created_at, updated_at) VALUES (?, 'meeting_review', 'pending_create', ?, ?, ?)").run(marker, JSON.stringify({ draft, context: {} }), ts, ts);
    const create = paperclip.createIssue.bind(paperclip);
    paperclip.createIssue = async (input) => {
      const issue = await create(input);
      db.prepare("UPDATE external_tasks SET status = 'open' WHERE marker = ?").run(marker);
      return issue;
    };
    expect((await tasks.upsert(marker, "meeting_review", draft)).state).toBe("created");
    // The row is open, so this is a concurrent creation, not a resolution: the issue must stay open.
    expect(paperclip.issues.get("iss_shared")!.status).toBe("todo");
    expect(tasks.get(marker)!.status).toBe("open");

    // A resolution that lands after the issue was created keeps the issue id even when the direct close is refused.
    paperclip.refuseUpdates = true;
    const refused = "review:match:local:refused";
    db.prepare("INSERT INTO external_tasks (marker, kind, status, payload_json, created_at, updated_at) VALUES (?, 'meeting_review', 'pending_create', ?, ?, ?)").run(refused, JSON.stringify({ draft, context: {} }), ts, ts);
    const created = await tasks.upsert(refused, "meeting_review", draft);
    expect(created.issue_id).toBeDefined();
    await tasks.resolve(refused, "Resolved off-calendar.");
    const row = tasks.get(refused)!;
    expect(row.status).toBe("resolved");
    expect(row.issue_id).toBe(created.issue_id!);
    expect((await tasks.pendingCloses()).map((c) => c.issue_id)).toContain(created.issue_id!);
  });
  it("reconciles a calendar match when the transcript was edited into a new revision first", async () => {
    const env = makeEnv();
    const target = join(env.vault, "Projects", "Open Merchant Stack.md");
    writeFileSync(target, "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const oldId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: oldId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    const pub = await env.app.meetings.publish(oldId, EXTRACTION);
    // The file changes, so the next scan registers a new revision that is not matched yet.
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here. Bob joined late.\n", "2026-10-04T14:35:00+02:00");
    const next = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const newId = next.work[0]!.source_id;
    expect(newId).not.toBe(oldId);

    await env.app.meetings.resolve(newId, "unscheduled", "Actually an impromptu call.");
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE calendar_event_id = ?").get("evt_oms_nimbus_20261004")).toBeUndefined();
    const links = env.app.db.prepare("SELECT m.calendar_event_id FROM meeting_sources ms JOIN meetings m ON m.id = ms.meeting_id WHERE ms.source_id IN (?, ?)").all(oldId, newId);
    expect(links).toEqual([{ calendar_event_id: expect.stringContaining("unscheduled:") }]);
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).toContain("no longer reflects a published meeting");
    expect(readFileSync(target, "utf8")).not.toContain("paperclip-meeting:evt_oms_nimbus_20261004");
  });

  it("reuses the off-calendar meeting when an edited transcript is never matched", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] Kinexys...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string; status: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const weekly = event({ id: "w", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00" });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly], hints: { title_guesses: [], people: [] } });
    await env.app.meetings.resolve(sourceId, "unscheduled", "Impromptu call.");
    const first = await env.app.meetings.publish(sourceId, EXTRACTION, "none", "Kinexys call with JPM");
    const meeting = env.app.db.prepare("SELECT id, title, start_at, end_at FROM meetings").get();
    expect(first.status).toBe("processed");
    // The (renamed) transcript changes and is resolved off-calendar before its new revision is matched.
    const path = (env.app.db.prepare("SELECT path FROM sources WHERE id = ?").get(sourceId) as { path: string }).path;
    writeAt(path, "[Them] Kinexys... and more.\n");
    env.now.ms += 60_000;
    await env.app.meetings.scan();
    const newId = (env.app.db.prepare("SELECT id FROM sources WHERE external_id = ? ORDER BY revision DESC LIMIT 1").get(path) as { id: string }).id;
    expect(newId).not.toBe(sourceId);
    await env.app.meetings.resolve(newId, "unscheduled", "Still the impromptu call.");
    expect(env.app.db.prepare("SELECT id FROM meetings").all()).toHaveLength(1);
    expect(env.app.db.prepare("SELECT id, title, start_at, end_at FROM meetings").get()).toEqual(meeting);
    const again = await env.app.meetings.publish(newId, EXTRACTION, "none", "Kinexys call with JPM");
    expect(again.canonical_note.path).toBe(first.canonical_note.path);
  });

  it("keeps a Meeting Log entry the owner edited instead of removing it", async () => {
    const env = makeEnv();
    const target = join(env.vault, "Projects", "Open Merchant Stack.md");
    writeFileSync(target, "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    await env.app.meetings.publish(sourceId, EXTRACTION);
    // The owner adds a follow-up inside the entry, and edits the attendee line.
    const log = readFileSync(target, "utf8");
    writeFileSync(target, log.replace("**Attendees:** Alice, Bob, Alex", "**Attendees:** Alice, Bob, Alex, and Dana").replace("[[Meetings/2026/10/2026-10-04 1400 - OMS Nimbus Integration]]", "[[Meetings/2026/10/2026-10-04 1400 - OMS Nimbus Integration]]\n\nFollow-up next week with Bob."));
    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    const kept = readFileSync(target, "utf8");
    expect(kept).toContain("Follow-up next week with Bob.");
    expect(kept).toContain("and Dana");
  });

  it("retries the old note's retirement after a vault outage during the correction", async () => {
    const env = makeEnv();
    const target = join(env.vault, "Projects", "Open Merchant Stack.md");
    writeFileSync(target, "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    const pub = await env.app.meetings.publish(sourceId, EXTRACTION);
    const offline = `${env.vault}-offline`;
    renameSync(env.vault, offline);
    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    expect(env.app.db.prepare("SELECT 1 FROM sync_cursors WHERE name LIKE 'reconcile:merge:%'").get()).toBeDefined();
    renameSync(offline, env.vault);
    await env.app.meetings.scan();
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).toContain("no longer reflects a published meeting");
    expect(readFileSync(target, "utf8")).not.toContain("paperclip-meeting:evt_oms_nimbus_20261004");
  });
  it("keeps a log entry whose wiki link the owner edited", async () => {
    const env = makeEnv();
    const target = join(env.vault, "Projects", "Open Merchant Stack.md");
    writeFileSync(target, "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    await env.app.meetings.publish(sourceId, EXTRACTION);
    const log = readFileSync(target, "utf8");
    writeFileSync(target, log.replace("[[Meetings/2026/10/2026-10-04 1400 - OMS Nimbus Integration]]", "[[Projects/Open Merchant Stack|the stack]]"));
    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    expect(readFileSync(target, "utf8")).toContain("the stack");
  });

  it("tombstones the corrected meeting in the warehouse even while the vault is down", async () => {
    const env = makeEnv();
    writeFileSync(join(env.vault, "Projects", "Open Merchant Stack.md"), "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    await env.app.meetings.publish(sourceId, EXTRACTION);
    const before = env.app.db.prepare("SELECT id FROM meetings WHERE calendar_event_id = ?").get("evt_oms_nimbus_20261004") as { id: string };
    renameSync(env.vault, `${env.vault}-offline`);
    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    expect(env.app.db.prepare("SELECT 1 FROM sync_cursors WHERE name = ?").get(`warehouse:tombstone:${before.id}`)).toBeDefined();
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE id = ?").get(before.id)).toBeUndefined();
    renameSync(`${env.vault}-offline`, env.vault);
  });

  it("finds the calendar match across several unmatched revisions", async () => {
    const env = makeEnv();
    writeFileSync(join(env.vault, "Projects", "Open Merchant Stack.md"), "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    const pub = await env.app.meetings.publish(sourceId, EXTRACTION);
    // Two revisions land before either is matched.
    for (const body of ["[Them] Alice here, one edit.\n", "[Them] Alice here, second edit.\n"]) {
      writeAt(join(env.transcripts, "2026-10-04_1401.md"), body);
      env.now.ms += 60_000;
      await env.app.meetings.scan();
    }
    const newest = env.app.db.prepare("SELECT id FROM sources WHERE external_id = ? ORDER BY revision DESC LIMIT 1").get(join(env.transcripts, "2026-10-04_1401.md")) as { id: string };
    await env.app.meetings.resolve(newest.id, "unscheduled", "Actually an impromptu call.");
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE calendar_event_id = ?").get("evt_oms_nimbus_20261004")).toBeUndefined();
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).toContain("no longer reflects a published meeting");
  });

  it("keeps the owner's note when an edited revision is resolved without one", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] Kinexys...\n", "2026-10-04T15:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const weekly = event({ id: "w", title: "Wallet Weekly", start: "2026-10-04T14:45:00+02:00", end: "2026-10-04T15:15:00+02:00" });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [weekly], hints: { title_guesses: [], people: [] } });
    await env.app.meetings.resolve(sourceId, "unscheduled", "Impromptu call with Sarthak from JPM.");
    await env.app.meetings.publish(sourceId, EXTRACTION, "none", "Kinexys call with JPM");
    const path = (env.app.db.prepare("SELECT path FROM sources WHERE id = ?").get(sourceId) as { path: string }).path;
    writeAt(path, "[Them] Kinexys... and more.\n");
    env.now.ms += 60_000;
    await env.app.meetings.scan();
    const newId = (env.app.db.prepare("SELECT id FROM sources WHERE external_id = ? ORDER BY revision DESC LIMIT 1").get(path) as { id: string }).id;
    await env.app.meetings.resolve(newId, "unscheduled");
    const md = JSON.parse((env.app.db.prepare("SELECT metadata_json FROM sources WHERE id = ?").get(newId) as { metadata_json: string }).metadata_json) as { user_note?: string };
    expect(md.user_note).toBe("Impromptu call with Sarthak from JPM.");
  });

  it("keeps a meeting that another usable source still supports", async () => {
    const env = makeEnv();
    const target = join(env.vault, "Projects", "Open Merchant Stack.md");
    writeFileSync(target, "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    const pub = await env.app.meetings.publish(sourceId, EXTRACTION);
    // Another readable transcript still supports the meeting, so it stays published; the correction only unlinks this one.
    const meeting = env.app.db.prepare("SELECT id FROM meetings").get() as { id: string };
    const other = join(env.transcripts, "2026-10-04_1402.md");
    writeAt(other, "[Them] Alice here too.\n", "2026-10-04T12:06:00+02:00");
    await env.app.meetings.scan();
    const otherId = (env.app.db.prepare("SELECT id FROM sources WHERE external_id = ?").get(other) as { id: string }).id;
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES (?, ?, ?, 'auto')").run(meeting.id, otherId, new Date().toISOString());

    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).not.toContain("no longer reflects a published meeting");
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE id = ?").get(meeting.id)).toBeDefined();
    expect(env.app.db.prepare("SELECT COUNT(*) AS n FROM meeting_sources WHERE meeting_id = ? AND source_id = ?").get(meeting.id, sourceId)).toEqual({ n: 0 });
  });
});

describe("a corrected match's remaining record", () => {
  it("refreshes a calendar meeting that another source still supports", async () => {
    const env = makeEnv();
    writeFileSync(join(env.vault, "Projects", "Open Merchant Stack.md"), "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const firstId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: firstId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    const pub = await env.app.meetings.publish(firstId, EXTRACTION);
    const meeting = env.app.db.prepare("SELECT id FROM meetings").get() as { id: string };
    // A second, readable transcript is published against the same event and supplies the newer summary.
    const other = join(env.transcripts, "2026-10-04_1402.md");
    writeAt(other, "[Them] Alice here too.\n", "2026-10-04T12:06:00+02:00");
    await env.app.meetings.scan();
    const otherId = (env.app.db.prepare("SELECT id FROM sources WHERE external_id = ?").get(other) as { id: string }).id;
    const m2 = (await env.app.meetings.match({ source_id: otherId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } })) as { status: string; event_id?: string };
    expect(m2.status).toBe("matched");
    const second = { ...EXTRACTION, summary: "Second transcript's summary of the call." };
    await env.app.meetings.publish(otherId, second);

    // The newest transcript is corrected away: the meeting stays, and its other source is queued to republish.
    await env.app.meetings.resolve(otherId, "unscheduled", "Actually an impromptu call.");
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE id = ?").get(meeting.id)).toBeDefined();
    const remaining = env.app.db.prepare("SELECT status, status_detail FROM sources WHERE id = ?").get(firstId) as { status: string; status_detail: string };
    expect(remaining.status).toBe("matched");
    expect(remaining.status_detail).toContain("republish");
    // That republish replaces the removed transcript's summary in the note the event owns.
    await env.app.meetings.publish(firstId, EXTRACTION);
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).not.toContain("Second transcript's summary");
  });

  it("removes the Meeting Log entry a first publish wrote after a revised transcript was republished", async () => {
    const env = makeEnv();
    const target = join(env.vault, "Projects", "Open Merchant Stack.md");
    writeFileSync(target, "# Open Merchant Stack\n\nHuman notes here.\n\n## Meeting Log\n\n## Links\n\n- keep\n");
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const sourceId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    const pub = await env.app.meetings.publish(sourceId, EXTRACTION);
    expect(pub.targets[0]).toMatchObject({ state: "written" });
    // A revised transcript is republished with a different summary: its marker exists, so the entry stays as written.
    const revised = { ...EXTRACTION, summary: "The revised transcript's summary." };
    const again = await env.app.meetings.publish(sourceId, revised);
    expect(again.targets[0]).toMatchObject({ state: "exists" });
    expect(readFileSync(target, "utf8")).toContain("Discussed integrating Nimbus embedded wallets");

    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    expect(readFileSync(target, "utf8")).not.toContain("paperclip-meeting:evt_oms_nimbus_20261004");
    expect(readFileSync(target, "utf8")).toContain("Human notes here.");
  });

  it("moves older revisions' decisions to the off-calendar meeting instead of leaving them dangling", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const oldId = scan.work[0]!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: oldId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    await env.app.meetings.publish(oldId, EXTRACTION);
    // Revision 2 lands and is the one corrected.
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here. Bob joined late.\n", "2026-10-04T14:35:00+02:00");
    const next = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const newId = next.work[0]!.source_id;
    const resolved = (await env.app.meetings.resolve(newId, "unscheduled", "Actually an impromptu call.")) as { event_id: string };
    // The deleted calendar row must not be named by any decision: revision 1's retry finds the live meeting.
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE calendar_event_id = ?").get("evt_oms_nimbus_20261004")).toBeUndefined();
    const stale = env.app.db.prepare("SELECT chosen_event_id FROM match_decisions WHERE source_id = ?").get(oldId) as { chosen_event_id: string };
    expect(stale.chosen_event_id).toBe(resolved.event_id);
    const retried = await env.app.meetings.publish(oldId, EXTRACTION, "none", "OMS Nimbus");
    expect(retried.status).toBe("processed");
  });

  it("writes a fresh note instead of adopting the retired one it shares a path with", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const cal = event({ id: "drive_cal_1", title: "Kinexys Review", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alex", "Dan") });
    const reg = env.app.meetings.registerDriveDocument({
      file_id: "drive_file_2",
      title: "Kinexys 2026/10/04 14:00 GMT+02:00",
      modified_time: "2026-10-04T15:40:00+02:00",
      web_link: "https://drive.example.com/drive_file_2",
      content: "A short note about the Kinexys review with Dan from JPM.",
    }) as { source_id: string };
    // The event is explicitly linked to the document, so the match is not a judgement call.
    const linked = event({ ...cal, attachments: [{ title: "Kinexys 2026/10/04 14:00 GMT+02:00", url: "https://drive.example.com/drive_file_2" }] });
    const matched = (await env.app.meetings.match({ source_id: reg.source_id, calendar_status: "ok", events: [linked], hints: { title_guesses: ["Kinexys"], people: ["Alex", "Dan"] }, source_text: "A short note about the Kinexys review with Dan from JPM." })) as { status: string };
    expect(matched.status).toBe("matched");
    const pub = await env.app.meetings.publish(reg.source_id, EXTRACTION, "none", "Kinexys Review");
    expect(pub.canonical_note.path).toContain("Kinexys Review");
    await env.app.meetings.resolve(reg.source_id, "unscheduled", "Actually an impromptu call.");
    // Republished with the same title and start minute, so it computes the retired note's path again.
    const again = await env.app.meetings.publish(reg.source_id, EXTRACTION, "none", "Kinexys Review");
    expect(again.canonical_note.path).not.toBe(pub.canonical_note.path);
    const fresh = readFileSync(join(env.vault, again.canonical_note.path), "utf8");
    expect(fresh).not.toContain("no longer reflects a published meeting");
    expect(fresh).not.toContain("paperclip-meeting:drive_cal_1");
    expect(fresh).toContain("Nimbus embedded wallets");
    expect(readFileSync(join(env.vault, pub.canonical_note.path), "utf8")).toContain("no longer reflects a published meeting");
  });

  it("keeps two recordings with identical bytes as separate off-calendar meetings", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    // Two distinct recordings whose transcripts are byte-identical (a short, boilerplate body).
    writeAt(join(env.transcripts, "2026-10-04_1201.md"), "[Them] Ready when you are.\n", "2026-10-04T11:40:00+02:00");
    writeAt(join(env.transcripts, "2026-10-04_1501.md"), "[Them] Ready when you are.\n", "2026-10-04T15:40:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string; label: string }[] };
    expect(scan.work).toHaveLength(2);
    const byLabel = (name: string) => scan.work.find((w) => w.label === name)!.source_id;
    const first = byLabel("2026-10-04_1201.md");
    const second = byLabel("2026-10-04_1501.md");
    expect(env.app.db.prepare("SELECT content_hash FROM sources WHERE id = ?").get(first)).toEqual(env.app.db.prepare("SELECT content_hash FROM sources WHERE id = ?").get(second));

    const one = (await env.app.meetings.resolve(first, "unscheduled", "Morning standup with JPM.")) as { event_id: string };
    const two = (await env.app.meetings.resolve(second, "unscheduled", "Afternoon call with JPM.")) as { event_id: string };
    expect(two.event_id).not.toBe(one.event_id);
    expect(env.app.db.prepare("SELECT COUNT(*) AS n FROM meetings").get()).toEqual({ n: 2 });
    // Each keeps its own note and title.
    expect(JSON.parse((env.app.db.prepare("SELECT metadata_json FROM sources WHERE id = ?").get(second) as { metadata_json: string }).metadata_json).user_note).toBe("Afternoon call with JPM.");
    const pubOne = await env.app.meetings.publish(first, EXTRACTION, "none", "Morning standup");
    const pubTwo = await env.app.meetings.publish(second, EXTRACTION, "none", "Afternoon call");
    expect(pubTwo.canonical_note.path).not.toBe(pubOne.canonical_note.path);
    expect(pubTwo.canonical_note.path).toContain("Afternoon call");
  });

  it("keeps another file with identical bytes linked when only one is corrected", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string; label: string }[] };
    const sourceId = scan.work.find((w) => w.label === "2026-10-04_1401.md")!.source_id;
    const cal = event({ id: "evt_oms_nimbus_20261004", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [cal], hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] } });
    await env.app.meetings.publish(sourceId, EXTRACTION);
    // A different file with byte-identical content is linked to the same calendar meeting (a duplicate upload).
    const sibling = join(env.transcripts, "2026-10-04_1402.md");
    writeAt(sibling, "[Them] Alice here.\n", "2026-10-04T12:05:00+02:00");
    await env.app.meetings.scan();
    const siblingId = (env.app.db.prepare("SELECT id FROM sources WHERE external_id = ?").get(sibling) as { id: string }).id;
    const meeting = env.app.db.prepare("SELECT id FROM meetings WHERE calendar_event_id = ?").get("evt_oms_nimbus_20261004") as { id: string };
    env.app.db.prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) VALUES (?, ?, ?, 'auto')").run(meeting.id, siblingId, new Date().toISOString());

    await env.app.meetings.resolve(sourceId, "unscheduled", "Actually an impromptu call.");
    // The sibling is not this file's revision: the meeting survives with it still linked.
    expect(env.app.db.prepare("SELECT 1 FROM meetings WHERE id = ?").get(meeting.id)).toBeDefined();
    expect(env.app.db.prepare("SELECT COUNT(*) AS n FROM meeting_sources WHERE meeting_id = ? AND source_id = ?").get(meeting.id, siblingId)).toEqual({ n: 1 });
  });
});
