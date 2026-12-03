import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { event, EXTRACTION, makeEnv, people, writeAt } from "./helpers.js";

const CONTENT = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the recurring series notes.`).join("\n");
const SERIES = "series_product_weekly";

/**
 * A running Google Doc attached to a weekly series gets a revision for each occurrence. The same
 * document on a later date is this week's meeting, never last week's: carrying a revision forward (or
 * folding it back through the document's oldest link) must pass the revision's own date evidence.
 */
describe("a recurring series document's revision resolves to its own occurrence", () => {
  function weeklyEnv() {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-08T16:00:00+01:00");
    return env;
  }

  function occurrences() {
    return [
      event({
        id: "evt_week1",
        series_id: SERIES,
        title: "Product Weekly",
        start: "2026-12-01T14:00:00+01:00",
        end: "2026-12-01T15:00:00+01:00",
        attendees: people("Alice", "Bob", "Alex"),
      }),
      event({
        id: "evt_week2",
        series_id: SERIES,
        title: "Product Weekly",
        start: "2026-12-08T14:00:00+01:00",
        end: "2026-12-08T15:00:00+01:00",
        attendees: people("Alice", "Bob", "Alex"),
      }),
    ];
  }

  async function firstWeekPublished(env: ReturnType<typeof makeEnv>) {
    const [week1, week2] = occurrences();
    const v1 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-01T15:05:00+01:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const m1 = (await env.app.meetings.match({
      source_id: v1.source_id,
      calendar_status: "ok",
      events: [week1!, week2!],
      hints: { title_guesses: [], people: [] },
      source_text: CONTENT,
    })) as { status: string; event_id?: string };
    expect(m1.status).toBe("matched");
    expect(m1.event_id).toBe("evt_week1");
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    return v1.source_id;
  }

  it("carries a second revision forward to its own week's occurrence, not the previous one", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const [week1, week2] = occurrences();

    const v2 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [week1!, week2!],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nWeek two notes.`,
    })) as { status: string; event_id?: string };

    expect(m2.event_id).not.toBe("evt_week1");
    if (m2.status === "matched") expect(m2.event_id).toBe("evt_week2");
    else expect(m2.status).toBe("needs_review");

    const onWeek1 = env.app.db
      .prepare(
        `SELECT COUNT(*) n FROM meeting_sources ms JOIN sources src ON src.id = ms.source_id
         JOIN meetings m ON m.id = ms.meeting_id WHERE src.id = ? AND m.calendar_event_id = 'evt_week1'`,
      )
      .get(v2.source_id) as { n: number };
    expect(onWeek1.n).toBe(0);
  });

  it("is not folded back onto the previous occurrence when scoring alone picks this week", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const [, week2] = occurrences();

    const v2 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    // Only this week's occurrence is offered, so scoring must land on evt_week2 by itself; the
    // Drive-document fold is the only way it could be pulled back to last week's meeting.
    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [week2!],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nWeek two notes.`,
    })) as { status: string; event_id?: string };

    expect(m2.status).toBe("matched");
    expect(m2.event_id).toBe("evt_week2");
  });

  it("does not trust a running document's title that still carries the previous occurrence's date", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const [week1, week2] = occurrences();

    // A running doc's title can keep the series' original date while this week's edit moves the mtime.
    const v2 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [week1!, week2!],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nWeek two notes.`,
    })) as { status: string; event_id?: string };

    // The title still names week 1 while the edit belongs to week 2: nothing may be published to
    // last week's note, so the revision must not carry forward and must not auto-match week 1 either.
    expect(m2.event_id).not.toBe("evt_week1");
    expect(["needs_review", "unmatched"]).toContain(m2.status);
    const link = env.app.db
      .prepare(
        `SELECT COUNT(*) n FROM meeting_sources ms JOIN sources src ON src.id = ms.source_id
         WHERE src.id = ? AND ms.link_method = 'carried_forward'`,
      )
      .get(v2.source_id) as { n: number };
    expect(link.n).toBe(0);
  });

  it("folds a later week's shifted event id onto that week's row, not the series' first row", async () => {
    const env = weeklyEnv();
    const [week1, week2] = occurrences();
    const v1 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-01T15:05:00+01:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    await env.app.meetings.match({
      source_id: v1.source_id,
      calendar_status: "ok",
      events: [week1!],
      hints: { title_guesses: [], people: [] },
      source_text: CONTENT,
    });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    const w2 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    const m2 = (await env.app.meetings.match({
      source_id: w2.source_id,
      calendar_status: "ok",
      events: [week1!, week2!],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nWeek two notes.`,
    })) as { status: string; event_id?: string };
    expect(m2.status).toBe("matched");
    expect(m2.event_id).toBe("evt_week2");
    await env.app.meetings.publish(w2.source_id, EXTRACTION);

    // The chain breaks at an unmatched revision, and week two's event id shifts by a character.
    const w2Shifted = event({
      id: "evt_week2b",
      series_id: SERIES,
      title: "Product Weekly",
      start: "2026-12-08T14:00:00+01:00",
      end: "2026-12-08T14:30:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const v4 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:30:00+01:00",
      version: "V4",
      content: `${CONTENT}\nWeek two, one more edit.`,
    }) as { source_id: string };
    const m4 = (await env.app.meetings.match({
      source_id: v4.source_id,
      calendar_status: "ok",
      events: [w2Shifted],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nWeek two, one more edit.`,
    })) as { status: string; event_id?: string };
    expect(m4.status).toBe("matched");
    expect(m4.event_id).toBe("evt_week2");
  });

  it("still carries a trivial re-save within the linked occurrence's window forward", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const [week1] = occurrences();
    const v1 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-01T15:05:00+01:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    await env.app.meetings.match({
      source_id: v1.source_id,
      calendar_status: "ok",
      events: [week1!],
      hints: { title_guesses: [], people: [] },
      source_text: CONTENT,
    });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    const v2 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-01T15:20:00+01:00",
      version: "V2",
      content: `${CONTENT}\nA trivial re-save.`,
    }) as { source_id: string };

    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [week1!],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nA trivial re-save.`,
    })) as { status: string; event_id?: string };

    expect(m2.status).toBe("matched");
    expect(m2.event_id).toBe("evt_week1");
    const decision = env.app.db.prepare("SELECT explanation FROM match_decisions WHERE source_id = ?").get(v2.source_id) as { explanation: string };
    expect(decision.explanation).toContain("Carried forward");
    const link = env.app.db
      .prepare(
        `SELECT COUNT(*) n FROM meeting_sources ms JOIN sources src ON src.id = ms.source_id
         WHERE src.id = ? AND ms.link_method = 'carried_forward'`,
      )
      .get(v2.source_id) as { n: number };
    expect(link.n).toBe(1);
  });

  it("refuses a stale-title match when only the earlier occurrence is offered", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const [week1] = occurrences();

    // The workflow centres its calendar window on the title's still-stale date, so this week's
    // occurrence is not among the offered events. The edit time (this week) contradicts the title
    // (last week), so no offered event may auto-match: last week's note would be overwritten.
    const v2 = env.app.meetings.registerDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [week1!],
      hints: { title_guesses: [], people: [] },
      source_text: `${CONTENT}\nWeek two notes.`,
    })) as { status: string; event_id?: string };

    expect(m2.event_id).not.toBe("evt_week1");
    expect(["needs_review", "unmatched"]).toContain(m2.status);
  });

  it("keeps an edited timestamped local transcript's association when the calendar is unavailable", async () => {
    const env = makeEnv();
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here.\n", "2026-10-04T14:32:00+02:00");
    const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
    const first = scan.work[0]!.source_id;
    const m1 = (await env.app.meetings.match({
      source_id: first,
      calendar_status: "ok",
      events: [event({ id: "evt_oms", title: "OMS <> Nimbus Integration", start: "2026-10-04T14:00:00+02:00", end: "2026-10-04T14:30:00+02:00", attendees: people("Alice", "Bob", "Alex") })],
      hints: { title_guesses: ["OMS Nimbus"], people: ["Alice"] },
    })) as { status: string; event_id?: string };
    expect(m1.status).toBe("matched");
    await env.app.meetings.publish(first, EXTRACTION);

    // The owner edits the transcript after the meeting; its filename still names 14:00 on the same
    // date, so the file mtime (a later edit of the same recording) must not break the association.
    writeAt(join(env.transcripts, "2026-10-04_1401.md"), "[Them] Alice here. Bob joined late.\n", "2026-10-04T14:40:00+02:00");
    env.now.ms = Date.parse("2026-10-04T15:00:00+02:00");
    const next = (await env.app.meetings.scan()) as { work: { source_id: string; status: string }[] };
    const second = next.work[0]!.source_id;
    expect(second).not.toBe(first);

    const m2 = (await env.app.meetings.match({ source_id: second, calendar_status: "unavailable", events: [], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };
    expect(m2.status).toBe("matched");
    expect(m2.event_id).toBe("evt_oms");
    const decision = env.app.db.prepare("SELECT explanation FROM match_decisions WHERE source_id = ?").get(second) as { explanation: string };
    expect(decision.explanation).toContain("Carried forward");
  });
});
