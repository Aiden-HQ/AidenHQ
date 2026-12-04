import { describe, expect, it } from "bun:test";
import { event, EXTRACTION, makeEnv, people, writeAt } from "./helpers.js";

const CONTENT = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the sales sync notes.`).join("\n");
const TITLE = "Sales Sync with Marc Boiron - 2025/10/23 15:00 MST - Notes by Gemini";

function makeEvent(title: string, start: string, end: string, id: string) {
  return event({ id, series_id: "series_weekly", title, start, end, attendees: people("Marc Boiron", "Alex") });
}

function oct23(overrides: { id?: string } = {}) {
  return event({
    id: overrides.id ?? "evt_oct23",
    title: "Sales Sync with Marc Boiron",
    start: "2025-10-23T15:00:00-07:00",
    end: "2025-10-23T16:00:00-07:00",
    attendees: people("Marc Boiron", "Alex"),
    attachments: [{ file_id: "drive_oct23" }],
  });
}

describe("a document first written the day after its meeting", () => {
  function env() {
    const e = makeEnv({ cfg: { timezone: "America/Phoenix" } });
    e.now.ms = Date.parse("2025-10-24T18:30:00Z");
    return e;
  }

  it("matches its own event when the edit time fits no occurrence", async () => {
    const e = env();
    const doc = e.app.meetings.storeDriveDocument({
      file_id: "drive_oct23",
      title: TITLE,
      modified_time: "2025-10-24T11:26:00-07:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };

    const m = (await e.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [oct23()],
      hints: { title_guesses: [], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.status).toBe("matched");
    expect(m.event_id).toBe("evt_oct23");
  });

  it("carries a later correction of that first write forward to the same event", async () => {
    const e = env();
    const v1 = e.app.meetings.storeDriveDocument({
      file_id: "drive_oct23",
      title: TITLE,
      modified_time: "2025-10-24T11:26:00-07:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const m1 = (await e.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [oct23()], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };
    expect(m1.status).toBe("matched");
    await e.app.meetings.publish(v1.source_id, EXTRACTION);

    e.now.ms = Date.parse("2025-10-24T19:10:00Z");
    const v2 = e.app.meetings.storeDriveDocument({
      file_id: "drive_oct23",
      title: TITLE,
      modified_time: "2025-10-24T12:05:00-07:00",
      version: "V2",
      content: `${CONTENT}\nA typo fix.`,
    }) as { source_id: string };
    const m2 = (await e.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [oct23()], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };

    expect(m2.status).toBe("matched");
    expect(m2.event_id).toBe("evt_oct23");
    const decision = e.app.db.prepare("SELECT explanation FROM match_decisions WHERE source_id = ?").get(v2.source_id) as { explanation: string };
    expect(decision.explanation).toContain("Carried forward");
  });

  it("does not claim an occurrence another file already represents", async () => {
    const e = env();
    e.now.ms = Date.parse("2025-10-23T23:30:00Z");
    writeAt(`${e.transcripts}/2025-10-23_1501.md`, "[Them] Marc here.\n", "2025-10-23T16:10:00-07:00");
    e.now.ms = Date.parse("2025-10-23T23:30:00Z");
    const scan = (await e.app.meetings.scan()) as { work: { source_id: string }[] };
    const transcript = scan.work[0]!.source_id;
    const tm = (await e.app.meetings.match({ source_id: transcript, calendar_status: "ok", events: [oct23()], hints: { title_guesses: ["Sales Sync with Marc Boiron"], people: ["Marc Boiron"] } })) as { status: string; event_id?: string };
    expect(tm.status).toBe("matched");
    await e.app.meetings.publish(transcript, EXTRACTION);

    e.now.ms = Date.parse("2025-10-24T18:30:00Z");
    const doc = e.app.meetings.storeDriveDocument({
      file_id: "drive_oct23",
      title: TITLE,
      modified_time: "2025-10-24T11:26:00-07:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const m = (await e.app.meetings.match({ source_id: doc.source_id, calendar_status: "ok", events: [oct23()], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_oct23");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("does not carry the next occurrence's notes back to the delayed meeting", async () => {
    const e = env();
    const week1 = makeEvent("Product Weekly", "2025-10-16T14:00:00-07:00", "2025-10-16T15:00:00-07:00", "evt_week1");
    const week2 = makeEvent("Product Weekly", "2025-10-23T14:00:00-07:00", "2025-10-23T15:00:00-07:00", "evt_week2");
    const week1Title = "Product Weekly - 2025/10/16 14:00 MST - Notes by Gemini";
    const v1 = e.app.meetings.storeDriveDocument({ file_id: "drive_weekly", title: week1Title, modified_time: "2025-10-17T09:00:00-07:00", version: "V1", content: CONTENT }) as { source_id: string };
    const m1 = (await e.app.meetings.match({ source_id: v1.source_id, calendar_status: "ok", events: [week1], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };
    expect(m1.event_id).toBe("evt_week1");
    await e.app.meetings.publish(v1.source_id, EXTRACTION);

    // Week two's notes land two days late on a running doc whose title still names week one.
    e.now.ms = Date.parse("2025-10-25T18:00:00Z");
    const v2 = e.app.meetings.storeDriveDocument({ file_id: "drive_weekly", title: week1Title, modified_time: "2025-10-24T09:00:00-07:00", version: "V2", content: `${CONTENT}\nWeek two notes.` }) as { source_id: string };
    const m2 = (await e.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [week1, week2], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };

    expect(m2.event_id).not.toBe("evt_week1");
    expect(["needs_review", "unmatched"]).toContain(m2.status);
  });

  it("does not trust a first-seen reused document whose title is a week stale", async () => {
    const e = env();
    const week1 = makeEvent("Product Weekly", "2025-10-16T14:00:00-07:00", "2025-10-16T15:00:00-07:00", "evt_week1");
    const week2 = makeEvent("Product Weekly", "2025-10-23T14:00:00-07:00", "2025-10-23T15:00:00-07:00", "evt_week2");
    // A running notes document never read before: its title still names the October 16 occurrence
    // while the October 24 edit carries the October 23 notes (the reported doc is ~20h late, not a week).
    const doc = e.app.meetings.storeDriveDocument({
      file_id: "drive_weekly",
      title: "Product Weekly - 2025/10/16 14:00 MST - Notes by Gemini",
      modified_time: "2025-10-24T09:00:00-07:00",
      version: "V7",
      content: `${CONTENT}\nOctober 23 notes.`,
    }) as { source_id: string };
    const m = (await e.app.meetings.match({ source_id: doc.source_id, calendar_status: "ok", events: [week1, week2], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_week1");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("matches a document whose earlier revision was superseded before it was ever matched", async () => {
    const e = env();
    const first = e.app.meetings.storeDriveDocument({ file_id: "drive_oct23", title: TITLE, modified_time: "2025-10-24T11:00:00-07:00", version: "V1", content: CONTENT }) as { source_id: string };
    const m1 = (await e.app.meetings.match({ source_id: first.source_id, calendar_status: "unavailable", events: [], hints: { title_guesses: [], people: [] } })) as { status: string };
    expect(m1.status).toBe("pending");

    const second = e.app.meetings.storeDriveDocument({ file_id: "drive_oct23", title: TITLE, modified_time: "2025-10-24T11:26:00-07:00", version: "V2", content: `${CONTENT}\nA typo fix.` }) as { source_id: string };
    const m2 = (await e.app.meetings.match({ source_id: second.source_id, calendar_status: "ok", events: [oct23()], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };

    expect(m2.status).toBe("matched");
    expect(m2.event_id).toBe("evt_oct23");
  });
});
