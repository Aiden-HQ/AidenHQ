import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { NO_CONTENT_SUMMARY } from "../src/render/extraction.js";
import { event, makeEnv, people } from "./helpers.js";

const LIQUIDITY = event({ id: "evt_liquidity", title: "Liquidity", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Alex") });
const TITLE = "Liquidity - 2026/10/04 14:00 GMT+02:00 - Notes by Gemini";

/** Register the Gemini notes document with the given text and match it to the Liquidity event. */
async function register(env: ReturnType<typeof makeEnv>, content: string, fileId = "drive_liquidity") {
  const reg = env.app.meetings.registerDriveDocument({ file_id: fileId, title: TITLE, modified_time: "2026-10-04T14:40:00+02:00", content }) as { source_id: string };
  const m = (await env.app.meetings.match({ source_id: reg.source_id, calendar_status: "ok", events: [LIQUIDITY], hints: { title_guesses: [], people: [] }, source_text: content })) as { status: string };
  return { sourceId: reg.source_id, match: m };
}

function meetingRows(env: ReturnType<typeof makeEnv>): { title: string; extraction_json: string | null; canonical_note_path: string | null }[] {
  return env.app.db.prepare("SELECT title, extraction_json, canonical_note_path FROM meetings").all() as unknown as { title: string; extraction_json: string | null; canonical_note_path: string | null }[];
}

describe("empty recording keeps the meeting in the record", () => {
  it("publishes a stub note for a matched source whose document has no usable text", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const { sourceId, match } = await register(env, "   \n\t\n");
    expect(match.status).toBe("matched");

    // No extraction supplied: the empty matched source publishes a stub instead of failing.
    const r = (await env.app.meetings.publish(sourceId)) as { status: string; canonical_note: { path: string; state: string } };
    expect(r.status).toBe("processed");
    expect(r.canonical_note.state).toBe("created");

    const [row] = meetingRows(env);
    expect(row!.title).toBe("Liquidity");
    expect(JSON.parse(row!.extraction_json!).summary).toBe(NO_CONTENT_SUMMARY);
    expect(row!.canonical_note_path).toBe(r.canonical_note.path);
    const note = readFileSync(join(env.vault, r.canonical_note.path), "utf8");
    expect(note).toContain(NO_CONTENT_SUMMARY);

    const src = env.app.db.prepare("SELECT status FROM sources WHERE id = ?").get(sourceId) as { status: string };
    expect(src.status).toBe("processed");
    // A stub meeting is no longer re-listed as work by later scans.
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    expect(scan.work.map((w) => w.source_id)).not.toContain(sourceId);
  });

  it("still requires an extraction for a matched source that has usable text", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    const { sourceId, match } = await register(env, "Liquidity review: Alice walked through the Q4 cash forecast.", "drive_liquidity_real");
    expect(match.status).toBe("matched");
    await expect(env.app.meetings.publish(sourceId)).rejects.toThrow(/An extraction is required/);
    expect(meetingRows(env)[0]!.extraction_json).toBeNull();
  });

  it("keeps a matched source matched when the unchanged document is re-matched", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    // Empty text matches on the document being attached to the event, but a plain re-match of the same
    // revision must not flip it back to unmatched (the same-revision decision row is the flapping one).
    const reg = env.app.meetings.registerDriveDocument({ file_id: "drive_liquidity", title: TITLE, modified_time: "2026-10-04T14:40:00+02:00", content: "" }) as { source_id: string };
    await env.app.meetings.match({ source_id: reg.source_id, calendar_status: "ok", events: [LIQUIDITY], hints: { title_guesses: [], people: [] }, source_text: "" });
    // Simulate the flapping state: the source is matched but its decision row says partial/unmatched.
    env.app.db.prepare("UPDATE match_decisions SET status = 'unmatched', chosen_event_id = ? WHERE source_id = ?").run(LIQUIDITY.id, reg.source_id);
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(reg.source_id);

    for (let i = 0; i < 3; i++) {
      const m = (await env.app.meetings.match({ source_id: reg.source_id, calendar_status: "ok", events: [LIQUIDITY], hints: { title_guesses: [], people: [] }, source_text: "" })) as { status: string };
      expect(m.status).toBe("matched");
      const src = env.app.db.prepare("SELECT status FROM sources WHERE id = ?").get(reg.source_id) as { status: string };
      expect(src.status).toBe("matched");
    }
  });

  it("gives a permanently empty unmatched source one terminal disposition and stops re-listing it", async () => {
    const env = makeEnv({ routing: "routes: []\n" });
    env.now.ms = Date.parse("2026-10-04T16:00:00+02:00");
    // No calendar event in the window, so an empty document can never match.
    const reg = env.app.meetings.registerDriveDocument({ file_id: "drive_lost_empty", title: TITLE, modified_time: "2026-10-04T14:40:00+02:00", content: " \n " }) as { source_id: string };
    // It stays eligible while its match attempts are unused: a calendar event the scan could not see yet may appear.
    const match = () => env.app.meetings.match({ source_id: reg.source_id, calendar_status: "ok", events: [], hints: { title_guesses: [], people: [] }, source_text: " \n " }) as Promise<{ status: string }>;
    expect((await match()).status).toBe("unmatched");
    expect((env.app.db.prepare("SELECT status FROM sources WHERE id = ?").get(reg.source_id) as { status: string }).status).toBe("unmatched");
    expect((await match()).status).toBe("unmatched");
    // Attempts used: one terminal disposition, not another failed row re-listed each scan.
    expect((await match()).status).toBe("unmatched");
    const src = env.app.db.prepare("SELECT status, status_detail FROM sources WHERE id = ?").get(reg.source_id) as { status: string; status_detail: string };
    expect(src).toEqual({ status: "failed", status_detail: "no usable content" });

    // Every later scan leaves it out of the work list, however many times it runs.
    for (let i = 0; i < 3; i++) {
      const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
      expect(scan.work.map((w) => w.source_id)).not.toContain(reg.source_id);
      env.now.ms += 60_000;
    }
    // Nothing was written for it.
    expect(meetingRows(env)).toHaveLength(0);
    expect(existsSync(join(env.vault, "Meetings"))).toBe(true);
  });
});
