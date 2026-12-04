import { describe, expect, it } from "bun:test";
import { event, makeEnv, people } from "./helpers.js";

const CONTENT = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the sales sync notes.`).join("\n");

describe("a document first written the day after its meeting", () => {
  it("matches its own event when the edit time fits no occurrence", async () => {
    const env = makeEnv({ cfg: { timezone: "America/Phoenix" } });
    env.now.ms = Date.parse("2025-10-24T18:30:00Z");

    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_oct23",
      title: "Sales Sync with Marc Boiron - 2025/10/23 15:00 MST - Notes by Gemini",
      modified_time: "2025-10-24T11:26:00-07:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };

    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [
        event({
          id: "evt_oct23",
          title: "Sales Sync with Marc Boiron",
          start: "2025-10-23T15:00:00-07:00",
          end: "2025-10-23T16:00:00-07:00",
          attendees: people("Marc Boiron", "Alex"),
          attachments: [{ file_id: "drive_oct23" }],
        }),
      ],
      hints: { title_guesses: [], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.status).toBe("matched");
    expect(m.event_id).toBe("evt_oct23");
  });
});
