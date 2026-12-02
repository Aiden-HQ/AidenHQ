import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { EXTRACTION, event, makeEnv, people, writeAt } from "./helpers.js";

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
});
