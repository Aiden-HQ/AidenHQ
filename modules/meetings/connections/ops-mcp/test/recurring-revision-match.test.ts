import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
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
    const v1 = env.app.meetings.storeDriveDocument({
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

    const v2 = env.app.meetings.storeDriveDocument({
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

    const v2 = env.app.meetings.storeDriveDocument({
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
    })) as { status: string; event_id?: string };

    expect(m2.status).toBe("matched");
    expect(m2.event_id).toBe("evt_week2");
  });

  it("does not trust a running document's title that still carries the previous occurrence's date", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const [week1, week2] = occurrences();

    // A running doc's title can keep the series' original date while this week's edit moves the mtime.
    const v2 = env.app.meetings.storeDriveDocument({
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
    const v1 = env.app.meetings.storeDriveDocument({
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
    });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    const w2 = env.app.meetings.storeDriveDocument({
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
    const v4 = env.app.meetings.storeDriveDocument({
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
    })) as { status: string; event_id?: string };
    expect(m4.status).toBe("matched");
    expect(m4.event_id).toBe("evt_week2");
  });

  it("still carries a trivial re-save within the linked occurrence's window forward", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const [week1] = occurrences();
    const v1 = env.app.meetings.storeDriveDocument({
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
    });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    const v2 = env.app.meetings.storeDriveDocument({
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
    const v2 = env.app.meetings.storeDriveDocument({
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
    })) as { status: string; event_id?: string };

    expect(m2.event_id).not.toBe("evt_week1");
    expect(["needs_review", "unmatched"]).toContain(m2.status);
  });

  it("re-scores a revision whose stale user decision names another occurrence", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const [, week2] = occurrences();

    // Revision 2's own title and edit time place it in this week's occurrence.
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    // A user decision an earlier release wrote against this revision, pointing at last week.
    env.app.db
      .prepare(
        `INSERT INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?)`,
      )
      .run(v2.source_id, "2026-12-08T15:10:00.000Z");
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(v2.source_id);

    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [occurrences()[0]!, week2!],
      hints: { title_guesses: [], people: [] },
    })) as { status: string; event_id?: string };

    // The stale week-1 user decision must not be returned without scoring, and scoring another
    // occurrence is the owner's re-pick to make: it goes to review, never an auto-publish under week 2.
    expect(m2.event_id).not.toBe("evt_week1");
    expect(m2.status).toBe("needs_review");
    expect(m2.event_id).toBeUndefined();
    const decision = env.app.db.prepare("SELECT status, decided_by FROM match_decisions WHERE source_id = ?").get(v2.source_id) as { status: string; decided_by: string };
    expect(decision).toEqual({ status: "needs_review", decided_by: "matcher" });
    const onWeek1 = env.app.db
      .prepare(
        `SELECT COUNT(*) n FROM meeting_sources ms JOIN meetings m ON m.id = ms.meeting_id
         WHERE ms.source_id = ? AND m.calendar_event_id = 'evt_week1'`,
      )
      .get(v2.source_id) as { n: number };
    expect(onWeek1.n).toBe(0);
    const week1Still = env.app.db.prepare("SELECT COUNT(*) n FROM meetings WHERE calendar_event_id = 'evt_week1'").get() as { n: number };
    expect(week1Still.n).toBe(1);
  });

  it("refuses to resolve a revision to an earlier revision's user choice that no longer fits", async () => {
    const env = weeklyEnv();
    const week1Source = await firstWeekPublished(env);
    await env.app.meetings.resolve(week1Source, "evt_week1");

    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    // Before any re-match this revision has no decision of its own; week 1's choice is not applicable.
    await expect(env.app.meetings.resolve(v2.source_id, "evt_week1")).rejects.toThrow(/meeting_match/);
    const row = env.app.db.prepare("SELECT COUNT(*) n FROM match_decisions WHERE source_id = ?").get(v2.source_id) as { n: number };
    expect(row.n).toBe(0);
    const onWeek1 = env.app.db
      .prepare(
        `SELECT COUNT(*) n FROM meeting_sources ms JOIN meetings m ON m.id = ms.meeting_id
         WHERE ms.source_id = ? AND m.calendar_event_id = 'evt_week1'`,
      )
      .get(v2.source_id) as { n: number };
    expect(onWeek1.n).toBe(0);
  });

  it("still applies a user decision that fits the revision", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-01T16:00:00+01:00");
    const [week1] = occurrences();
    const v1 = env.app.meetings.storeDriveDocument({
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
    });
    await env.app.meetings.publish(v1.source_id, EXTRACTION);
    await env.app.meetings.resolve(v1.source_id, "evt_week1");

    // A trivial re-save within the chosen occurrence's window: the owner's decision still applies.
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-01T15:20:00+01:00",
      version: "V2",
      content: `${CONTENT}\nA trivial re-save.`,
    }) as { source_id: string };

    const resolved = (await env.app.meetings.resolve(v2.source_id, "evt_week1")) as { status: string; event_id: string };
    expect(resolved).toMatchObject({ status: "matched", event_id: "evt_week1" });
    const decision = env.app.db.prepare("SELECT decided_by, chosen_event_id FROM match_decisions WHERE source_id = ?").get(v2.source_id) as { decided_by: string; chosen_event_id: string };
    expect(decision).toEqual({ decided_by: "user", chosen_event_id: "evt_week1" });

    // And a match call keeps honouring the decision instead of re-scoring it away.
    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [week1!],
      hints: { title_guesses: [], people: [] },
    })) as { status: string; event_id?: string };
    expect(m2).toMatchObject({ status: "matched", event_id: "evt_week1" });
  });

  it("does not replay an applied review pick against a later revision's candidates", async () => {
    const env = weeklyEnv();
    const week1Source = await firstWeekPublished(env);
    const [week1] = occurrences();
    // A later revision goes to review, so the owner's reply names a candidate number.
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    const review = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [event({ id: "evt_other", title: "Facilities Review", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Zoe") })],
      hints: { title_guesses: [], people: [] },
    })) as { review_task?: { issue_id: string } };
    expect(review.review_task).toBeDefined();
    const issueId = review.review_task!.issue_id;
    env.paperclip.userComment(issueId, "pick 1");
    expect(await env.app.meetings.syncReviews()).toBe(1);
    // A further scan re-reads the same comment; it must not be applied to the newest revision again.
    expect(await env.app.meetings.syncReviews()).toBe(0);
    const week1SourceDecision = env.app.db.prepare("SELECT decided_by FROM match_decisions WHERE source_id = ?").get(v2.source_id) as { decided_by: string };
    expect(week1SourceDecision.decided_by).toBe("user");
    expect(week1Source).toBeDefined();
  });

  it("drops a stale user link when the revision is carried forward to another occurrence", async () => {
    const env = weeklyEnv();
    const week1Source = await firstWeekPublished(env);
    await env.app.meetings.resolve(week1Source, "evt_week1");
    const [week1, week2] = occurrences();

    // Revision 2 belongs to week 2's occurrence, but a stale user decision already linked it to week 1.
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    env.app.db
      .prepare(
        `INSERT INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?)`,
      )
      .run(v2.source_id, "2026-12-08T15:10:00.000Z");
    env.app.db
      .prepare("INSERT INTO meeting_sources (meeting_id, source_id, linked_at, link_method) SELECT id, ?, ?, 'manual' FROM meetings WHERE calendar_event_id = 'evt_week1'")
      .run(v2.source_id, "2026-12-08T15:10:00.000Z");

    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [week1!, week2!],
      hints: { title_guesses: [], people: [] },
    })) as { status: string; event_id?: string };
    // A stale user link is dropped; the re-scored occurrence waits for the owner's pick, not auto-matched.
    expect(m2).toMatchObject({ status: "needs_review" });
    expect(m2.event_id).toBeUndefined();
    const links = env.app.db
      .prepare(
        `SELECT m.calendar_event_id FROM meeting_sources ms JOIN meetings m ON m.id = ms.meeting_id
         WHERE ms.source_id = ? ORDER BY m.calendar_event_id`,
      )
      .all(v2.source_id) as { calendar_event_id: string }[];
    expect(links).toEqual([]);
  });

  it("refuses to publish a matched source whose user decision no longer fits, and sends it back to match", async () => {
    const env = weeklyEnv();
    const week1Source = await firstWeekPublished(env);
    await env.app.meetings.resolve(week1Source, "evt_week1");
    const [, week2] = occurrences();

    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    // A matched, stale user decision an earlier release left on this revision: a scan would otherwise
    // send it straight to meeting_publish, under last week's occurrence.
    env.app.db
      .prepare(
        `INSERT INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?)`,
      )
      .run(v2.source_id, "2026-12-08T15:10:00.000Z");
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(v2.source_id);

    const described = env.app.meetings.describe(env.app.db.prepare("SELECT * FROM sources WHERE id = ?").get(v2.source_id) as never) as { next_step: string };
    expect(described.next_step).toContain("meeting_match");
    const gate = env.app.meetings as unknown as { assertPublishable: (id: string) => void };
    expect(() => gate.assertPublishable(v2.source_id)).toThrow(/no longer fits/);
    // `unmatched` keeps it in the scan's actionable set, so the next scan re-lists it for matching.
    const source = env.app.db.prepare("SELECT status FROM sources WHERE id = ?").get(v2.source_id) as { status: string };
    expect(source.status).toBe("unmatched");
    const next = (await env.app.meetings.scan()) as { work: { source_id: string; next_step: string }[] };
    const row = next.work.find((w) => w.source_id === v2.source_id);
    expect(row?.next_step).toContain("meeting_match");
    // Nothing was written for the earlier occurrence.
    const week1Note = env.app.db.prepare("SELECT canonical_note_path FROM meetings WHERE calendar_event_id = 'evt_week1'").get() as { canonical_note_path: string };
    expect(readFileSync(join(env.vault, week1Note.canonical_note_path), "utf8")).not.toContain("Week two notes.");

    // After a re-match the current window is offered, and its choice waits for the owner.
    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [occurrences()[0]!, week2!],
      hints: { title_guesses: [], people: [] },
    })) as { status: string };
    expect(m2.status).toBe("needs_review");
  });

  it("reopens a resolved review task when a newly stale decision is re-scored to another occurrence", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);

    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    // The owner already resolved this file's review task once; the task is closed.
    const review = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [event({ id: "evt_other", title: "Facilities Review", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Zoe") })],
      hints: { title_guesses: [], people: [] },
    })) as { review_task?: { issue_id: string } };
    const issueId = review.review_task!.issue_id;
    env.paperclip.userComment(issueId, "pick 1");
    expect(await env.app.meetings.syncReviews()).toBe(1);
    expect(env.paperclip.issues.get(issueId)!.status).toBe("done");

    // That resolved decision now points at last week while this revision belongs to this week.
    env.app.db
      .prepare(
        `INSERT OR REPLACE INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, review_issue_id, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?, ?)`,
      )
      .run(v2.source_id, issueId, "2026-12-08T15:12:00.000Z");
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(v2.source_id);

    // Two equally plausible events in this week's window: scoring is ambiguous, so the source waits
    // for a review, and the closed review task must come back to life with the current candidates.
    const twin = event({
      id: "evt_week2_twin",
      title: "Product Weekly",
      start: "2026-12-08T14:00:00+01:00",
      end: "2026-12-08T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const m2 = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [occurrences()[1]!, twin],
      hints: { title_guesses: [], people: [] },
    })) as { status: string; review_task?: { issue_id: string; state: string } };
    expect(m2.status).toBe("needs_review");
    expect(m2.review_task?.issue_id).toBe(issueId);
    expect(env.paperclip.issues.get(issueId)!.status).toBe("todo");
    expect(env.paperclip.comments.get(issueId)!.at(-1)!.body).toContain("no longer fits");
  });

  it("leaves a review reply unapplied when it fails for a reason that is not the user's", async () => {
    const env = makeEnv();
    const v1 = env.app.meetings.storeDriveDocument({
      file_id: "drive_broken_1",
      title: "Unrelated - 2026-12-08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const review = (await env.app.meetings.match({
      source_id: v1.source_id,
      calendar_status: "ok",
      events: [event({ id: "evt_other", title: "Facilities Review", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Zoe") })],
      hints: { title_guesses: [], people: [] },
    })) as { review_task?: { issue_id: string } };
    const issueId = review.review_task!.issue_id;
    env.paperclip.userComment(issueId, "pick 1");

    // A transient failure (as a busy database or a network error throws) must not drop the owner's pick.
    const resolve = env.app.meetings.resolve.bind(env.app.meetings);
    (env.app.meetings as unknown as { resolve: typeof resolve }).resolve = async () => {
      throw new Error("SQLITE_BUSY: database is locked");
    };
    expect(await env.app.meetings.syncReviews()).toBe(0);
    (env.app.meetings as unknown as { resolve: typeof resolve }).resolve = resolve;

    // The next scan reads the same reply again and applies it.
    expect(await env.app.meetings.syncReviews()).toBe(1);
    const decision = env.app.db.prepare("SELECT decided_by FROM match_decisions WHERE source_id = ?").get(v1.source_id) as { decided_by: string };
    expect(decision.decided_by).toBe("user");
  });

  it("ignores a reply that predates the review's reopen", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    const review = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [event({ id: "evt_other", title: "Facilities Review", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Zoe") })],
      hints: { title_guesses: [], people: [] },
    })) as { review_task?: { issue_id: string } };
    const issueId = review.review_task!.issue_id;
    // A historical "pick 1" from before the reopen must not authorize the new candidate 1.
    env.paperclip.comments.set(issueId, [{ id: "old", body: "pick 1", author: "user", created_at: "2026-01-01T00:00:00.000Z" }]);
    env.app.db
      .prepare(
        `INSERT OR REPLACE INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, review_issue_id, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?, ?)`,
      )
      .run(v2.source_id, issueId, "2026-12-08T15:12:00.000Z");
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(v2.source_id);
    const twin = event({ id: "evt_week2_twin", title: "Product Weekly", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [occurrences()[1]!, twin], hints: { title_guesses: [], people: [] } });
    expect(await env.app.meetings.syncReviews()).toBe(0);
    const decision = env.app.db.prepare("SELECT decided_by FROM match_decisions WHERE source_id = ?").get(v2.source_id) as { decided_by: string };
    expect(decision.decided_by).toBe("matcher");
  });

  it("retries a reopen Paperclip refused on the next scan", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    const review = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [event({ id: "evt_other", title: "Facilities Review", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Zoe") })],
      hints: { title_guesses: [], people: [] },
    })) as { review_task?: { issue_id: string } };
    const issueId = review.review_task!.issue_id;
    env.paperclip.userComment(issueId, "pick 1");
    await env.app.meetings.syncReviews();
    env.app.db
      .prepare(
        `INSERT OR REPLACE INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, review_issue_id, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?, ?)`,
      )
      .run(v2.source_id, issueId, "2026-12-08T15:12:00.000Z");
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(v2.source_id);
    const twin = event({ id: "evt_week2_twin", title: "Product Weekly", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });

    env.paperclip.refuseUpdates = true;
    await env.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [occurrences()[1]!, twin], hints: { title_guesses: [], people: [] } });
    expect(env.paperclip.issues.get(issueId)!.status).toBe("done");

    // The next scan retries the reopen instead of waking an agent on a closed task.
    env.paperclip.refuseUpdates = false;
    await env.app.meetings.scan();
    expect(env.paperclip.issues.get(issueId)!.status).toBe("todo");
  });

  it("keeps the owner's re-pick requirement across a retried match", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const [week1] = occurrences();
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    env.app.db
      .prepare(
        `INSERT INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?)`,
      )
      .run(v2.source_id, "2026-12-08T15:10:00.000Z");
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(v2.source_id);

    // First attempt with only last week offered: no confident match, still a review to make.
    const first = (await env.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [week1!], hints: { title_guesses: [], people: [] } })) as { status: string };
    expect(first.status).toBe("needs_review");

    // The reply to the first call was lost, and this time scoring would confidently pick week 2:
    // the owner's re-pick is still required, so nothing auto-matches.
    const retry = (await env.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [occurrences()[1]!], hints: { title_guesses: [], people: [] } })) as { status: string; event_id?: string };
    expect(retry.status).toBe("needs_review");
    expect(retry.event_id).toBeUndefined();

    // The owner's pick lifts the requirement and publication is allowed.
    await env.app.meetings.resolve(v2.source_id, "evt_week2");
    const gate = env.app.meetings as unknown as { assertPublishable: (id: string) => void };
    expect(() => gate.assertPublishable(v2.source_id)).not.toThrow();
  });

  it("updates the reopened review's visible candidate list", async () => {
    const env = weeklyEnv();
    await firstWeekPublished(env);
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/08 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };
    const review = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [event({ id: "evt_other", title: "Facilities Review", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Zoe") })],
      hints: { title_guesses: [], people: [] },
    })) as { review_task?: { issue_id: string } };
    const issueId = review.review_task!.issue_id;
    env.paperclip.userComment(issueId, "pick 1");
    await env.app.meetings.syncReviews();
    env.app.db
      .prepare(
        `INSERT OR REPLACE INTO match_decisions (source_id, status, score, chosen_event_id, components_json, explanation, candidates_json, decided_by, review_issue_id, decided_at)
         VALUES (?, 'matched', 40, 'evt_week1', '{}', 'Resolved by user', '[]', 'user', ?, ?)`,
      )
      .run(v2.source_id, issueId, "2026-12-08T15:12:00.000Z");
    env.app.db.prepare("UPDATE sources SET status = 'matched' WHERE id = ?").run(v2.source_id);
    const twin = event({ id: "evt_week2_twin", title: "Product Weekly", start: "2026-12-08T14:00:00+01:00", end: "2026-12-08T15:00:00+01:00", attendees: people("Alice", "Bob", "Alex") });
    await env.app.meetings.match({ source_id: v2.source_id, calendar_status: "ok", events: [occurrences()[1]!, twin], hints: { title_guesses: [], people: [] } });

    const description = env.paperclip.issues.get(issueId)!.input.description;
    expect(description).toContain("Likely matches");
    expect(description).toContain("Product Weekly");
    expect(description).not.toContain("Facilities Review");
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

  it("keeps an attached event when the note is edited a day later (AidenHQ#2746)", async () => {
    const env = makeEnv({ cfg: { timezone: "America/Los_Angeles" } });
    env.now.ms = Date.parse("2025-10-24T20:00:00Z");
    const notes = env.app.meetings.storeDriveDocument({
      file_id: "drive_notes_1",
      title: "Internal Cascade working session - 2025/10/23 14:57 PDT - Notes by Gemini",
      modified_time: "2025-10-24T11:26:00-07:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const session = event({
      id: "evt_cascade",
      title: "Internal Cascade working session",
      start: "2025-10-23T15:00:00-07:00",
      end: "2025-10-23T16:00:00-07:00",
      attendees: people("Alex", "Dana Example"),
      attachments: [
        {
          title: "Internal Cascade working session - Notes by Gemini",
          file_id: "drive_notes_1",
          url: "https://docs.google.com/document/d/drive_notes_1",
        },
      ],
    });
    const other = event({
      id: "evt_other",
      title: "Something else",
      start: "2025-10-24T11:00:00-07:00",
      end: "2025-10-24T12:00:00-07:00",
      attendees: people("Alex"),
    });

    const m = (await env.app.meetings.match({
      source_id: notes.source_id,
      calendar_status: "ok",
      events: [session, other],
      hints: { title_guesses: ["Internal Cascade working session"], people: ["Dana Example"] },
    })) as { status: string; event_id?: string };

    expect(m.status).toBe("matched");
    expect(m.event_id).toBe("evt_cascade");
  });

  it("keeps an attached event when a weaker later event only shares an attendee (AidenHQ#3282)", async () => {
    const env = makeEnv({ cfg: { timezone: "America/Los_Angeles" } });
    env.now.ms = Date.parse("2025-10-24T20:00:00Z");
    const notes = env.app.meetings.storeDriveDocument({
      file_id: "drive_notes_3282",
      title: "Internal Cascade working session - 2025/10/23 14:57 PDT - Notes by Gemini",
      modified_time: "2025-10-24T11:26:00-07:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const session = event({
      id: "evt_cascade",
      title: "Internal Cascade working session",
      start: "2025-10-23T15:00:00-07:00",
      end: "2025-10-23T16:00:00-07:00",
      attendees: people("Alex", "Dana Example"),
      attachments: [
        {
          title: "Internal Cascade working session - Notes by Gemini",
          file_id: "drive_notes_3282",
          url: "https://docs.google.com/document/d/drive_notes_3282",
        },
      ],
    });
    const later = event({
      id: "evt_later",
      title: "Something else",
      start: "2025-10-24T11:00:00-07:00",
      end: "2025-10-24T12:00:00-07:00",
      attendees: people("Dana Example"),
    });

    const m = (await env.app.meetings.match({
      source_id: notes.source_id,
      calendar_status: "ok",
      events: [session, later],
      hints: { title_guesses: ["Internal Cascade working session"], people: ["Dana Example"] },
    })) as { status: string; event_id?: string };

    expect(m.status).toBe("matched");
    expect(m.event_id).toBe("evt_cascade");
  });

  it("does not let the attachment win when a later occurrence of the same series fits the edit", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-08T16:00:00+01:00");
    const week1 = event({
      id: "evt_series_w1",
      series_id: "series_x",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Product Weekly - Notes by Gemini", file_id: "drive_series_1", url: "https://docs.google.com/document/d/drive_series_1" },
      ],
    });
    const week2 = event({
      id: "evt_series_w2",
      series_id: "series_x",
      title: "Product Weekly",
      start: "2026-12-08T14:00:00+01:00",
      end: "2026-12-08T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [week1, week2],
      hints: { title_guesses: ["Product Weekly"], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_series_w1");
    const onWeek1 = env.app.db
      .prepare(
        `SELECT COUNT(*) n FROM meeting_sources ms JOIN sources src ON src.id = ms.source_id
         WHERE src.id = ? AND ms.meeting_id IN (SELECT id FROM meetings WHERE calendar_event_id = 'evt_series_w1')`,
      )
      .get(doc.source_id) as { n: number };
    expect(onWeek1.n).toBe(0);
  });

  it("does not fall back to the attached earlier occurrence when no occurrence fits the edit", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-09T12:00:00+01:00");
    const week1 = event({
      id: "evt_series_w1",
      series_id: "series_x",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Product Weekly - Notes by Gemini", file_id: "drive_series_2", url: "https://docs.google.com/document/d/drive_series_2" },
      ],
    });
    const week2 = event({
      id: "evt_series_w2",
      series_id: "series_x",
      title: "Product Weekly",
      start: "2026-12-08T14:00:00+01:00",
      end: "2026-12-08T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_2",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-09T10:00:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWritten the day after.`,
    }) as { source_id: string };

    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [week1, week2],
      hints: { title_guesses: ["Product Weekly"], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_series_w1");
  });

  it("does not keep an attached series occurrence when a capped calendar page omits the later one", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-08T16:00:00+01:00");
    const week1 = event({
      id: "evt_series_w1",
      series_id: "series_x",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Product Weekly - Notes by Gemini", file_id: "drive_series_3", url: "https://docs.google.com/document/d/drive_series_3" },
      ],
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_series_3",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    // calendar_list_events caps its result: this page holds week 1 only, while week 2 (the occurrence
    // the edit is for) is past the cap. The attachment cannot bring last week's note back as the match.
    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [week1],
      hints: { title_guesses: ["Product Weekly"], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_series_w1");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("does not let a reused document's old attachment beat a later meeting the edit fits", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-08T16:00:00+01:00");
    const original = event({
      id: "evt_reuse_original",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Product Weekly - Notes by Gemini", file_id: "drive_reuse_1", url: "https://docs.google.com/document/d/drive_reuse_1" },
      ],
    });
    const reused = event({
      id: "evt_reuse_later",
      title: "Product Weekly",
      start: "2026-12-08T14:00:00+01:00",
      end: "2026-12-08T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_reuse_1",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-08T15:05:00+01:00",
      version: "V2",
      content: `${CONTENT}\nWeek two notes.`,
    }) as { source_id: string };

    // The document was attached to the Dec 1 meeting and reused for the Dec 8 one; its title still
    // names Dec 1. The edit time fits the later meeting, so last week's note must not be overwritten;
    // the later meeting is plausible but its stale title leaves it for review rather than a match.
    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [original, reused],
      hints: { title_guesses: ["Product Weekly"], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_reuse_original");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("does not let a reused document's old attachment win when a follow-up was edited even later", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-09T12:00:00+01:00");
    const original = event({
      id: "evt_reuse_original",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Product Weekly - Notes by Gemini", file_id: "drive_reuse_2", url: "https://docs.google.com/document/d/drive_reuse_2" },
      ],
    });
    const followUp = event({
      id: "evt_reuse_followup",
      title: "Product Weekly",
      start: "2026-12-08T14:00:00+01:00",
      end: "2026-12-08T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_reuse_2",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-09T10:00:00+01:00",
      version: "V2",
      content: `${CONTENT}\nFollow-up notes, written late.`,
    }) as { source_id: string };

    // Neither event fits an edit made on Dec 9. The follow-up shares the document's title and people,
    // so the old attachment cannot settle that last week's note is the target.
    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [original, followUp],
      hints: { title_guesses: ["Product Weekly"], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_reuse_original");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("does not let a published document's attachment overwrite its note when reused the next day", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-02T18:00:00+01:00");
    const monday = event({
      id: "evt_monday",
      title: "Internal Cascade working session",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alex", "Dana Example"),
      attachments: [
        { title: "Internal Cascade working session - Notes by Gemini", file_id: "drive_reused_published", url: "https://docs.google.com/document/d/drive_reused_published" },
      ],
    });
    // Monday's note is matched and published first.
    const v1 = env.app.meetings.storeDriveDocument({
      file_id: "drive_reused_published",
      title: "Internal Cascade working session - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-01T15:06:00+01:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };
    const first = (await env.app.meetings.match({
      source_id: v1.source_id,
      calendar_status: "ok",
      events: [monday],
      hints: { title_guesses: ["Internal Cascade working session"], people: ["Dana Example"] },
    })) as { status: string; event_id?: string };
    expect(first.status).toBe("matched");
    expect(first.event_id).toBe("evt_monday");
    await env.app.meetings.publish(v1.source_id, EXTRACTION);

    // The document is reused the next day for a differently titled meeting with the same attendee;
    // its title still names Monday. Monday's published note must not be overwritten by Tuesday's.
    const tuesday = event({
      id: "evt_tuesday",
      title: "Something else",
      start: "2026-12-02T14:00:00+01:00",
      end: "2026-12-02T15:00:00+01:00",
      attendees: people("Dana Example"),
    });
    const v2 = env.app.meetings.storeDriveDocument({
      file_id: "drive_reused_published",
      title: "Internal Cascade working session - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-02T14:10:00+01:00",
      version: "V2",
      content: `${CONTENT}\nTuesday notes.`,
    }) as { source_id: string };

    const m = (await env.app.meetings.match({
      source_id: v2.source_id,
      calendar_status: "ok",
      events: [monday, tuesday],
      hints: { title_guesses: ["Internal Cascade working session"], people: ["Dana Example"] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_monday");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("does not let an old attachment beat a differently named meeting weeks later", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-15T12:00:00+01:00");
    const kickoff = event({
      id: "evt_kickoff",
      title: "Project kickoff",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Project kickoff - Notes by Gemini", file_id: "drive_reuse_3", url: "https://docs.google.com/document/d/drive_reuse_3" },
      ],
    });
    const review = event({
      id: "evt_launch_review",
      title: "Launch review",
      start: "2026-12-15T11:00:00+01:00",
      end: "2026-12-15T12:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_reuse_3",
      title: "Project kickoff - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-15T11:30:00+01:00",
      version: "V2",
      content: `${CONTENT}\nLaunch review notes.`,
    }) as { source_id: string };

    // Weeks later, the edit is not a late export of the kickoff: its own attachment cannot make it
    // overwrite the kickoff's note, even when the later meeting's title and people are not in the text.
    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [kickoff, review],
      hints: { title_guesses: [], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_kickoff");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("does not let a stopwords-only title hide a later reused meeting from the attachment guard", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-02T16:00:00+01:00");
    const original = event({
      id: "evt_sync_original",
      title: "Weekly Sync",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Weekly Sync - Notes by Gemini", file_id: "drive_sync", url: "https://docs.google.com/document/d/drive_sync" },
      ],
    });
    const reused = event({
      id: "evt_sync_later",
      title: "Weekly Sync",
      start: "2026-12-02T13:30:00+01:00",
      end: "2026-12-02T14:30:00+01:00",
      attendees: people("Alice", "Bob", "Dana Example"),
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_sync",
      title: "Weekly Sync - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-02T14:00:00+01:00",
      version: "V2",
      content: `${CONTENT}\nDana Example and Bob Example joined. Next day notes.`,
    }) as { source_id: string };

    // "Weekly Sync" is all stopwords, so its title score is zero; a same-named later meeting is still
    // the document's plausible revision target and last week's note must not be overwritten.
    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [original, reused],
      hints: { title_guesses: ["Weekly Sync"], people: ["Dana Example", "Bob Example"] },
    })) as { status: string; event_id?: string };

    expect(m.event_id).not.toBe("evt_sync_original");
    expect(["needs_review", "unmatched"]).toContain(m.status);
  });

  it("keeps an attached day-late export when only an earlier same-titled meeting is offered", async () => {
    const env = makeEnv();
    env.now.ms = Date.parse("2026-12-08T18:00:00+01:00");
    const earlier = event({
      id: "evt_same_name_earlier",
      title: "Product Weekly",
      start: "2026-12-01T14:00:00+01:00",
      end: "2026-12-01T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
    });
    const attached = event({
      id: "evt_same_name_attached",
      title: "Product Weekly",
      start: "2026-12-08T14:00:00+01:00",
      end: "2026-12-08T15:00:00+01:00",
      attendees: people("Alice", "Bob", "Alex"),
      attachments: [
        { title: "Product Weekly - Notes by Gemini", file_id: "drive_later_export", url: "https://docs.google.com/document/d/drive_later_export" },
      ],
    });
    const doc = env.app.meetings.storeDriveDocument({
      file_id: "drive_later_export",
      title: "Product Weekly - 2026/12/01 14:00 GMT+01:00 - Notes by Gemini",
      modified_time: "2026-12-09T10:00:00+01:00",
      version: "V1",
      content: CONTENT,
    }) as { source_id: string };

    // An earlier same-titled meeting cannot be where a edit made after the attached occurrence belongs.
    const m = (await env.app.meetings.match({
      source_id: doc.source_id,
      calendar_status: "ok",
      events: [earlier, attached],
      hints: { title_guesses: ["Product Weekly"], people: [] },
    })) as { status: string; event_id?: string };

    expect(m.status).toBe("matched");
    expect(m.event_id).toBe("evt_same_name_attached");
  });
});
