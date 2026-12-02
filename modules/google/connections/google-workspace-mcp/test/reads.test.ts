import { describe, expect, it } from "bun:test";
import { Workspace } from "../src/workspace.js";
import { GoogleClient } from "../src/google.js";

const EV = "/calendar/v3/calendars/primary/events";

/** Google answering every calendar GET with `items`, recording each call. */
function google(items: unknown[]) {
  const calls: { url: URL }[] = [];
  const impl = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
    calls.push({ url });
    return Response.json({ items });
  }) as typeof fetch;
  return { impl, calls };
}

const ws = (impl: typeof fetch) => new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, impl), "primary");

describe("calendar reads: the organizer", () => {
  it("the list request asks Google for organizer(email,self), and a normalised event carries it", async () => {
    const g = google([
      { id: "mine", summary: "Plan", start: { dateTime: "2026-11-24T10:00:00Z" }, end: { dateTime: "2026-11-24T10:30:00Z" }, organizer: { email: "me@work.com", self: true } },
      { id: "theirs", summary: "Review", start: { dateTime: "2026-11-24T11:00:00Z" }, end: { dateTime: "2026-11-24T11:30:00Z" }, organizer: { email: "dana@example.com", self: false } },
      { id: "unknown", summary: "Lunch", start: { dateTime: "2026-11-24T12:00:00Z" }, end: { dateTime: "2026-11-24T12:30:00Z" } },
    ]);

    const events = await ws(g.impl).listEvents("2026-11-24T00:00:00Z", "2026-11-25T00:00:00Z");

    expect(g.calls[0]!.url.pathname).toBe(EV);
    expect(g.calls[0]!.url.searchParams.get("fields")).toContain("organizer(email,self)");
    expect(events.find((e) => e.id === "mine")!.organizer).toEqual({ email: "me@work.com", self: true });
    expect(events.find((e) => e.id === "theirs")!.organizer).toEqual({ email: "dana@example.com", self: false });
    // No organizer from Google: left undefined, not synthesised.
    expect(events.find((e) => e.id === "unknown")!.organizer).toBeUndefined();
  });
});

describe("calendar reads: the owner-zone time", () => {
  // A synthetic event at 10:00 UTC+2 for an owner in UTC: the owner-zone start is 08:00 (issue #2353).
  it("a list carries start/end in the owner's zone, converted from the event's own offset, next to the event-local clock", async () => {
    const prev = process.env.OWNER_TIMEZONE;
    process.env.OWNER_TIMEZONE = "UTC";
    try {
      const g = google([
        { id: "other", summary: "Their meeting", start: { dateTime: "2026-11-24T10:00:00+02:00", timeZone: "Europe/Athens" }, end: { dateTime: "2026-11-24T10:30:00+02:00", timeZone: "Europe/Athens" } },
        { id: "allday", summary: "Holiday", start: { date: "2026-11-24" }, end: { date: "2026-11-25" } },
      ]);
      const events = await ws(g.impl).listEvents("2026-11-24T00:00:00Z", "2026-11-25T00:00:00Z");

      const other = events.find((e) => e.id === "other")!;
      expect(other.start).toBe("2026-11-24T10:00:00+02:00");
      expect(other.owner_start).toBe("2026-11-24T08:00:00+00:00");
      expect(other.owner_end).toBe("2026-11-24T08:30:00+00:00");
      // All-day events are dates, not instants: no owner-zone conversion.
      const allday = events.find((e) => e.id === "allday")!;
      expect(allday.owner_start).toBeUndefined();
      expect(allday.owner_end).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.OWNER_TIMEZONE;
      else process.env.OWNER_TIMEZONE = prev;
    }
  });

  // Google may omit the offset when it sends `timeZone`; the string must be read on the event's clock, not the server's.
  it("an offsetless time is resolved in the event's own timezone", async () => {
    const prev = process.env.OWNER_TIMEZONE;
    process.env.OWNER_TIMEZONE = "UTC";
    try {
      const g = google([
        { id: "bare", summary: "Athens call", start: { dateTime: "2026-11-24T10:00:00", timeZone: "Europe/Athens" }, end: { dateTime: "2026-11-24T10:30:00", timeZone: "Europe/Athens" } },
      ]);
      const other = (await ws(g.impl).listEvents("2026-11-24T00:00:00Z", "2026-11-25T00:00:00Z"))[0]!;
      expect(other.start).toBe("2026-11-24T10:00:00+02:00");
      expect(other.owner_start).toBe("2026-11-24T08:00:00+00:00");
      expect(other.owner_end).toBe("2026-11-24T08:30:00+00:00");
    } finally {
      if (prev === undefined) delete process.env.OWNER_TIMEZONE;
      else process.env.OWNER_TIMEZONE = prev;
    }
  });
});

describe("calendar reads: the description", () => {
  it("a described event, one with no description and one with \"\" all read as their text or \"\", and the list asks Google for it", async () => {
    const g = google([
      { id: "agenda", summary: "1:1", description: "Agenda:\n- roadmap\n- hiring", start: { dateTime: "2026-11-24T10:00:00Z" }, end: { dateTime: "2026-11-24T10:30:00Z" } },
      { id: "bare", summary: "Lunch", start: { dateTime: "2026-11-24T11:00:00Z" }, end: { dateTime: "2026-11-24T11:30:00Z" } },
      { id: "empty", summary: "Focus", description: "", start: { dateTime: "2026-11-24T12:00:00Z" }, end: { dateTime: "2026-11-24T12:30:00Z" } },
    ]);

    const workspace = ws(g.impl);
    const events = await workspace.listEvents("2026-11-24T00:00:00Z", "2026-11-25T00:00:00Z");

    expect(g.calls[0]!.url.searchParams.get("fields")).toContain("description");
    expect(events.find((e) => e.id === "agenda")!.description).toBe("Agenda:\n- roadmap\n- hiring");
    // Google holding none (absent) and holding an explicit "": both answer "", never invented text.
    expect(events.find((e) => e.id === "bare")!.description).toBe("");
    expect(events.find((e) => e.id === "empty")!.description).toBe("");
    expect("description" in events.find((e) => e.id === "bare")!).toBe(true);

    // calendar_get_event reads the whole event through the same normaliser.
    const one = ws((async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ id: "agenda", summary: "1:1", description: "Agenda:\n- roadmap\n- hiring", start: { dateTime: "2026-11-24T10:00:00Z" }, end: { dateTime: "2026-11-24T10:30:00Z" } });
    }) as typeof fetch);
    expect((await one.getEvent("agenda")).description).toBe("Agenda:\n- roadmap\n- hiring");
    const bare = ws((async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ id: "bare", summary: "Lunch", start: { dateTime: "2026-11-24T11:00:00Z" }, end: { dateTime: "2026-11-24T11:30:00Z" } });
    }) as typeof fetch);
    const bareEvent = await bare.getEvent("bare");
    expect(bareEvent.description).toBe("");
    expect("description" in bareEvent).toBe(true);
  });
});

describe("calendar reads: a series' recurrence", () => {
  const master = {
    id: "weekly",
    etag: '"e1"',
    summary: "Standup",
    start: { dateTime: "2026-11-24T10:00:00Z" },
    end: { dateTime: "2026-11-24T10:15:00Z" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE;TZID=UTC:2026-12-22T100000Z"],
  };
  // An expanded occurrence holds no rule: only the master has it.
  const occurrence = { id: "weekly_20261201", recurringEventId: "weekly", summary: "Standup", start: { dateTime: "2026-12-01T10:00:00Z" }, end: { dateTime: "2026-12-01T10:15:00Z" } };
  /** The events list answers with expanded occurrences; a GET of a series master answers with the master. */
  function calendar(items: unknown[], masterFor: Record<string, unknown>) {
    const calls: URL[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      calls.push(url);
      const id = /^\/calendar\/v3\/calendars\/primary\/events\/(.+)$/.exec(url.pathname)?.[1];
      return Response.json(id ? masterFor[id] ?? { error: "not found" } : { items });
    }) as typeof fetch;
    return { impl, calls };
  }

  it("calendar_get_event returns a series master's rule and exclusions", async () => {
    const calls: URL[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      calls.push(url);
      return Response.json(master);
    }) as typeof fetch;

    const event = await ws(impl).getEvent("weekly");

    expect(calls[0]!.pathname).toBe(`${EV}/weekly`);
    expect(event.recurrence).toEqual(master.recurrence);
  });

  it("listing expanded occurrences asks for the rule and answers each series from its master", async () => {
    const g = calendar([occurrence], { weekly: master });

    const listed = await ws(g.impl).listEvents("2026-11-24T00:00:00Z", "2027-01-01T00:00:00Z");

    // Expanded, so the master's rule is fetched separately: the list request cannot return it.
    expect(g.calls[0]!.searchParams.get("singleEvents")).toBe("true");
    const masterRead = g.calls.find((u) => u.pathname === `${EV}/weekly`)!;
    expect(masterRead.searchParams.get("fields")).toBeNull();
    expect(listed[0]).toMatchObject({ id: "weekly_20261201", series_id: "weekly", recurrence: master.recurrence });
  });

  it("a series master that can't be read leaves its rows in the listing, without a rule", async () => {
    const gone = { ...occurrence, id: "gone_20261201", recurringEventId: "gone" };
    const calls: URL[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      calls.push(url);
      const id = /\/events\/(.+)$/.exec(url.pathname)?.[1];
      if (id === "gone") return new Response("rate limited", { status: 429 });
      return Response.json(id ? master : { items: [occurrence, gone] });
    }) as typeof fetch;

    const listed = await ws(impl).listEvents("2026-11-24T00:00:00Z", "2027-01-01T00:00:00Z");

    expect(listed.map((e) => e.id)).toEqual(["weekly_20261201", "gone_20261201"]);
    expect(listed[0]!.recurrence).toEqual(master.recurrence);
    expect(listed[1]!.recurrence).toBeUndefined();
  });
});

describe("sheets_read", () => {
  it("lists the tabs, then reads a tab-qualified range as formatted values, cut by whole rows when over the cap", async () => {
    const calls: URL[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      calls.push(url);
      return Response.json(url.pathname.includes("/values/") ? { range: "Pricing!A1:B4", values: [["a", "1"], ["b", "2"], ["c", "3"], ["d", "4"]] } : { spreadsheetId: "S1", properties: { title: "Rates" }, sheets: [{ properties: { sheetId: 7, title: "Pricing", gridProperties: { rowCount: 50, columnCount: 4 } } }] });
    }) as typeof fetch;
    const w = ws(impl);

    expect(await w.readSheet("https://docs.google.com/spreadsheets/d/S1/edit#gid=0")).toEqual({ id: "S1", title: "Rates", tabs: [{ title: "Pricing", sheet_id: 7, rows: 50, columns: 4 }] });
    expect(calls[0]!.pathname).toBe("/v4/spreadsheets/S1");

    expect(await w.readSheet("S1", "'Pricing'!A1:B4")).toEqual({ id: "S1", range: "Pricing!A1:B4", values: [["a", "1"], ["b", "2"], ["c", "3"], ["d", "4"]], truncated: false });
    expect(calls[1]!.pathname).toBe("/v4/spreadsheets/S1/values/'Pricing'!A1%3AB4");
    expect(calls[1]!.searchParams.get("valueRenderOption")).toBe("FORMATTED_VALUE");
    // The page is budgeted on the pretty-printed reply: two rows fit 880 characters (600 of envelope, 100 kept for the continuation), the third does not.
    expect(await w.readSheet("S1", "'Pricing'!A1:B4", 880)).toMatchObject({ values: [["a", "1"], ["b", "2"]], truncated: true, next_range: "'Pricing'!A3:B4" });
  });

  it("a single oversized cell is cut with a marker, so the read always moves on", async () => {
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ range: "T!A1:A1", values: [["x".repeat(5000)]] });
    }) as typeof fetch;
    const r = (await ws(impl).readSheet("S1", "'T'!A1:A1")) as { values: string[][] };
    expect(r.values[0]![0]).toEndWith("[cut: 3000 more chars]");
    expect(r.values[0]![0]!.length).toBeLessThan(2100);
  });
});

describe("docs_read", () => {
  it("answers the revision and every paragraph start, table cells included, so insert_section has an offset and a revision to bind it to", async () => {
    const content = [
      { startIndex: 1, paragraph: { elements: [{ textRun: { content: "Top\n" } }] } },
      { startIndex: 5, table: { tableRows: [{ tableCells: [{ content: [{ startIndex: 5, paragraph: { elements: [{ textRun: { content: "Cell\n" } }] } }] }] }] } },
      { startIndex: 11, paragraph: { elements: [{ textRun: { content: "Next\n" } }] } },
    ];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ documentId: "D1", title: "Plan", revisionId: "R7", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content } } }] });
    }) as typeof fetch;

    const r = await ws(impl).readDoc("D1");

    expect(r).toMatchObject({ id: "D1", revision_id: "R7", tab: { id: "t.0", revision_id: "R7", paragraphs: [{ index: 1, text: "Top" }, { index: 5, text: "Cell" }, { index: 11, text: "Next" }] } });
  });

  it("sends suggestions_view_mode as suggestionsViewMode, and omits the parameter when not asked", async () => {
    const urls: URL[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      urls.push(url);
      return Response.json({ documentId: "D1", title: "Plan", revisionId: "R1", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content: [{ startIndex: 1, paragraph: { elements: [{ textRun: { content: "Top\n" } }] } }] } } }] });
    }) as typeof fetch;
    const w = ws(impl);

    await w.readDoc("D1", undefined, undefined, 0, undefined, "SUGGESTIONS_INLINE");
    expect(urls[0]!.pathname).toBe("/v1/documents/D1");
    expect(urls[0]!.searchParams.get("suggestionsViewMode")).toBe("SUGGESTIONS_INLINE");
    expect(urls[0]!.searchParams.get("includeTabsContent")).toBe("true");

    await w.readDoc("D1");
    expect(urls[1]!.searchParams.has("suggestionsViewMode")).toBe(false);
  });

  it("marks suggested runs in an inline read only, so a proposed term is told apart from the current one", async () => {
    // The paragraph's current text is "term is 30 days", with "30" suggested for deletion and "60" suggested to insert.
    const content = [
      { startIndex: 1, paragraph: { elements: [
        { textRun: { content: "term is " } },
        { textRun: { content: "30", suggestedDeletionIds: ["d1"] } },
        { textRun: { content: " " } },
        { textRun: { content: "60", suggestedInsertionIds: ["i1"] } },
        { textRun: { content: " days\n" } },
      ] } },
    ];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ documentId: "D1", title: "Contract", revisionId: "R3", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content } } }] });
    }) as typeof fetch;
    const w = ws(impl);

    const inline = await w.readDoc("D1", undefined, undefined, 0, undefined, "SUGGESTIONS_INLINE");
    expect(inline.tab.content).toBe("term is [-30-] {+60+} days");
    // The offsets are the document's own text, unmarked: a marker is not in the document, so a length counted through it would index other text.
    expect(inline.tab.paragraphs).toEqual([{ index: 1, text: "term is 30 60 days" }]);

    // The ids in the reply decide, not the parameter: Google's default for an editor is inline too, so its marks are not shown as current text.
    const byDefault = await w.readDoc("D1");
    expect(byDefault.tab.content).toBe("term is [-30-] {+60+} days");
    expect(byDefault.tab.paragraphs).toEqual([{ index: 1, text: "term is 30 60 days" }]);
  });

  it("pages a long tab's text and offsets together, so every offset is reachable within the reply budget", async () => {
    const content = Array.from({ length: 400 }, (_, i) => ({ startIndex: 1 + i * 60, paragraph: { elements: [{ textRun: { content: `${"x".repeat(50)}\n` } }] } }));
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ documentId: "D1", title: "Long", revisionId: "R9", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content } } }] });
    }) as typeof fetch;
    const w = ws(impl);

    const first = (await w.readDoc("D1")) as { tab: { content: string; truncated: boolean; paragraphs: { index: number }[]; next_paragraph_cursor?: number } };
    expect(first.tab.paragraphs.length).toBeGreaterThan(0);
    expect(first.tab.paragraphs.length).toBeLessThan(400);
    expect(first.tab.truncated).toBe(true);
    expect(JSON.stringify(first).length).toBeLessThan(8_000);
    // The cursor continues where the page stopped, and the last page reaches the last paragraph with no cursor left.
    const last = (await w.readDoc("D1", undefined, undefined, 399)) as unknown as { tab: { content: string; paragraphs: { index: number; text: string }[]; next_paragraph_cursor?: number } };
    expect(last.tab.paragraphs).toEqual([{ index: 1 + 399 * 60, text: "x".repeat(50) }]);
    expect(last.tab.content).toBe("x".repeat(50));
    expect(last.tab.next_paragraph_cursor).toBeUndefined();
  });

  it("cuts a single paragraph too large for one reply and still pages past it, and pages a huge table row by row", async () => {
    const huge = { startIndex: 1, paragraph: { elements: [{ textRun: { content: `${"y".repeat(20_000)}\n` } }] } };
    const after = { startIndex: 20_002, paragraph: { elements: [{ textRun: { content: "After\n" } }] } };
    const table = { startIndex: 20_008, table: { tableRows: Array.from({ length: 3 }, (_, i) => ({ tableCells: [{ content: [{ startIndex: 20_008 + i * 5, paragraph: { elements: [{ textRun: { content: `r${i}\n` } }] } }] }] })) } };
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ documentId: "D1", title: "Big", revisionId: "R1", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content: [huge, after, table] } } }] });
    }) as typeof fetch;
    const w = ws(impl);

    const first = (await w.readDoc("D1")) as unknown as { tab: { content: string; truncated: boolean; paragraphs: { index: number }[]; next_paragraph_cursor?: number } };
    expect(JSON.stringify(first).length).toBeLessThan(8_000);
    expect(first.tab.content).toContain("[cut:");
    expect(first.tab.next_paragraph_cursor).toBe(1);
    // The offsets after the huge paragraph are reachable: the next page starts at the paragraph after it.
    const rest = (await w.readDoc("D1", undefined, undefined, first.tab.next_paragraph_cursor!)) as unknown as { tab: { paragraphs: { index: number; text: string }[]; next_paragraph_cursor?: number } };
    expect(rest.tab.paragraphs.map((p) => p.index)).toEqual([20_002, 20_008, 20_013, 20_018]);
  });

  it("falls back to the Drive export when the Docs API is disabled, and pages it on paragraph_cursor so the whole text is reachable", async () => {
    const original = Array.from({ length: 400 }, (_, i) => `Line ${i}: ${"z".repeat(40)}\n`).join("");
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if (url.hostname === "docs.googleapis.com") return new Response("Docs API has not been used in project 1 before or it is disabled.", { status: 403 });
      if (url.pathname === "/drive/v3/files/D1") return Response.json({ id: "D1", name: "Plan", mimeType: "application/vnd.google-apps.document" });
      return new Response(original);
    }) as typeof fetch;
    const w = ws(impl);

    let cursor: number | undefined = 0;
    let text = "";
    for (;;) {
      const r = (await w.readDoc("D1", undefined, 3_000, cursor)) as { tab: { content: string; truncated: boolean; next_paragraph_cursor?: number } };
      expect(JSON.stringify(r).length).toBeLessThan(8_000);
      text += r.tab.content;
      if (!r.tab.truncated) {
        expect(r.tab.next_paragraph_cursor).toBeUndefined();
        break;
      }
      expect(r.tab.next_paragraph_cursor).toBeGreaterThan(cursor!);
      cursor = r.tab.next_paragraph_cursor;
    }
    expect(text).toBe(original);
  });

  it("pages a table row by row, so a table taller than one reply is never cut", async () => {
    const rows = Array.from({ length: 600 }, (_, i) => ({ tableCells: [{ content: [{ startIndex: 1 + i * 20, paragraph: { elements: [{ textRun: { content: `${"z".repeat(12)}\n` } }] } }] }] }));
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ documentId: "D1", title: "Table", revisionId: "R1", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content: [{ startIndex: 1, table: { tableRows: rows } }] } } }] });
    }) as typeof fetch;
    const w = ws(impl);

    const first = (await w.readDoc("D1")) as unknown as { tab: { content: string; paragraphs: { index: number }[]; next_paragraph_cursor?: number } };
    expect(JSON.stringify(first).length).toBeLessThan(8_000);
    expect(first.tab.paragraphs.length).toBeGreaterThan(0);
    expect(first.tab.paragraphs.length).toBeLessThan(600);
    expect(first.tab.next_paragraph_cursor).toBe(first.tab.paragraphs.length);
  });
});

describe("drive_read_file", () => {
  it("pages a text file larger than one page: every page under 8,000 characters, and the pages concatenated are the whole text", async () => {
    // A long document whose characters are cheap to check: each row is numbered, so a lost or doubled middle is visible.
    const original = Array.from({ length: 1_200 }, (_, i) => `Paragraph ${i}: ${"abcdefghij".repeat(6)}\n`).join("");
    expect(original.length).toBeGreaterThan(60_000);
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if (!url.searchParams.has("alt")) return Response.json({ id: "F1", name: "Long.txt", mimeType: "text/plain" });
      return new Response(original, { headers: { "content-type": "text/plain" } });
    }) as typeof fetch;
    const w = ws(impl);

    let offset = 0;
    let pages = 0;
    let text = "";
    for (;;) {
      const r = (await w.readFile("F1", 7_000, offset)) as { file: { name: string }; text: string; truncated: boolean; next_offset?: number };
      pages++;
      // The engine drops a long reply's middle, so no page may reach it.
      expect(JSON.stringify(r).length).toBeLessThan(8_000);
      expect(r.file.name).toBe("Long.txt");
      text += r.text;
      if (!r.truncated) {
        expect(r.next_offset).toBeUndefined();
        break;
      }
      // A cut page names where the next one starts, ahead of this one; concatenating the pages reaches the end.
      expect(typeof r.next_offset).toBe("number");
      expect(r.next_offset!).toBeGreaterThan(offset);
      offset = r.next_offset!;
    }
    expect(pages).toBeGreaterThan(1);
    expect(text).toBe(original);
  });

  it("never splits a character or a surrogate pair across pages, so the pages still rebuild the text exactly", async () => {
    const original = "a😀b".repeat(3_000);
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if (!url.searchParams.has("alt")) return Response.json({ id: "F2", name: "Emoji.txt", mimeType: "text/plain" });
      return new Response(original);
    }) as typeof fetch;
    const w = ws(impl);
    for (const size of [7, 1]) {
      let offset = 0;
      let text = "";
      for (let pages = 0; ; pages++) {
        // A page too small for one character still moves on: one pair is two units, so a page never repeats.
        expect(pages).toBeLessThan(20_000);
        const r = (await w.readFile("F2", size, offset)) as { text: string; truncated: boolean; next_offset?: number };
        text += r.text;
        if (!r.truncated) break;
        expect(r.next_offset!).toBeGreaterThan(offset);
        offset = r.next_offset!;
      }
      expect(text).toBe(original);
    }
  });
});

describe("drive_read_file: a continuation is bound to one revision", () => {
  /** A text file whose `version` the test moves: the pages of a document edited mid-read would otherwise mix revisions. */
  function pagedFile(original: string) {
    const state = { version: "V1" };
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if (!url.searchParams.has("alt")) return Response.json({ id: "F3", name: "Long.txt", mimeType: "text/plain", version: state.version, modifiedTime: "2026-11-24T10:00:00Z" });
      return new Response(original);
    }) as typeof fetch;
    return { w: ws(impl), state };
  }

  it("pages a file whose revision did not move, and concatenates to the whole text", async () => {
    const original = "line\n".repeat(4_000);
    const { w } = pagedFile(original);
    let offset = 0;
    let text = "";
    for (;;) {
      const r = (await w.readFile("F3", 5_000, offset, offset === 0 ? undefined : "V1")) as { file: { version?: string }; revision: string; text: string; truncated: boolean; next_offset?: number };
      expect(r.file.version).toBe("V1");
      // Every page names the revision it was read from, so a continuation has something to bind to even without `version`.
      expect(r.revision).toBe("V1");
      text += r.text;
      if (!r.truncated) break;
      offset = r.next_offset!;
    }
    expect(text).toBe(original);
  });

  it("refuses a page once the file was edited, rather than applying an offset counted in the old text", async () => {
    const original = "abcdefghij".repeat(2_000);
    const { w, state } = pagedFile(original);
    const first = (await w.readFile("F3", 5_000, 0)) as { file: { version?: string }; next_offset?: number };
    expect(first.next_offset).toBe(5_000);
    // Edited between pages: the pages would no longer join, so the next one is refused instead of silently losing text.
    state.version = "V2";
    expect(() => w.readFile("F3", 5_000, first.next_offset!, "V1")).toThrow(/changed while it was being read/);
    // Restarting at offset 0 reads the new revision.
    const restart = (await w.readFile("F3", 5_000, 0)) as { file: { version?: string } };
    expect(restart.file.version).toBe("V2");
  });
});

describe("drive_read_file: a download cut short is not the text's end", () => {
  it("keeps reporting truncated past the fetched prefix, and the next page fetches further and reaches the whole text", async () => {
    // 1.2 MB of text: larger than the reader's first download, so a page near the end needs a second, bigger fetch.
    const original = "abcdefghij".repeat(120_000);
    const fetches: number[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if (!url.searchParams.has("alt")) return Response.json({ id: "F4", name: "Big.txt", mimeType: "text/plain", version: "V1" });
      fetches.push(1);
      return new Response(original);
    }) as typeof fetch;
    const w = ws(impl);

    // Start beyond what the first download held: the cache cannot answer this page, and truncation must still be reported.
    let offset = 0;
    let text = "";
    for (let pages = 0; ; pages++) {
      expect(pages).toBeLessThan(400);
      const r = (await w.readFile("F4", 7_000, offset, offset === 0 ? undefined : "V1")) as { text: string; truncated: boolean; next_offset?: number };
      text += r.text;
      if (!r.truncated) break;
      expect(r.next_offset!).toBeGreaterThan(offset);
      offset = r.next_offset!;
    }
    expect(text).toBe(original);
    // Consecutive pages of one revision share a download rather than fetching the whole file each time.
    expect(fetches.length).toBeLessThan(20);
  });
});
