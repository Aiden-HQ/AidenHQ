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
