import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { MultiWorkspace, toolFailure } from "../src/accounts.js";
import { readNeed } from "../src/aidenhq-sdk/needs.js";
import { SCOPES } from "../src/google.js";
import { registerWrites } from "../src/write-tools.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const OLD = ["https://www.googleapis.com/auth/calendar.events.readonly", "https://www.googleapis.com/auth/gmail.readonly"];

/** Two accounts: the primary signed in with the write scopes, the other before Google writes (readonly scopes). */
function creds() {
  const p = join(mkdtempSync(join(tmpdir(), "gw-")), "creds.json");
  writeFileSync(p, JSON.stringify({ client_id: "cid", primary: "me@work.com", accounts: { "me@work.com": { refresh_token: "r1", scopes: SCOPES }, "me@side.io": { refresh_token: "r2", scopes: OLD } } }));
  return p;
}

type Call = { method: string; url: URL; body?: Record<string, unknown>; ifMatch?: string };
/** Google, answering `routes` by "METHOD path"; records every API call (the token refresh aside). */
function google(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
    const method = init?.method ?? "GET";
    const ifMatch = (init?.headers as Record<string, string> | undefined)?.["if-match"];
    const raw = typeof init?.body === "string" ? init.body : undefined;
    // A multipart upload is kept as text under `raw`.
    const body = raw?.startsWith("--") ? { raw } : raw ? JSON.parse(raw) : undefined;
    calls.push({ method, url, ...(body ? { body } : {}), ...(ifMatch ? { ifMatch } : {}) });
    const key = `${method} ${url.pathname}`;
    if (!(key in routes)) return new Response(`no route ${key}`, { status: 404 });
    return routes[key] === null ? new Response(null, { status: 204 }) : Response.json(routes[key]);
  }) as typeof fetch;
  return { impl, calls };
}

const EV = "/calendar/v3/calendars/primary/events";
const GM = "/gmail/v1/users/me";
const mime = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");

// Each write tool is tagged destructive, so the kernel files every call as a write record at floor 1 (the AI reviewer decides
// before it runs; kernel/src/writes.ts fileTool), and is granted only by name. gmail_label alone is unreviewed (Tier 0).
describe("module.yaml: the write tools are reviewed records", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../../../module.yaml"), "utf8");
  const list = (tag: string) => (new RegExp(`^\\s+${tag}: \\[([^\\]]*)\\]`, "m").exec(yaml)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  it("tags every calendar, Gmail, Docs, Sheets and Slides write destructive, and only gmail_label unreviewed", () => {
    expect(list("destructive").sort()).toEqual(["calendar_create_event", "calendar_delete_event", "calendar_respond", "calendar_update_event", "docs_write", "gmail_draft", "gmail_label", "gmail_send", "sheets_write", "slides_write"]);
    expect(list("unreviewed")).toEqual(["gmail_label"]);
    expect(list("write")).toEqual([]);
  });
});

describe("calendar writes", () => {
  it("creates, moves with a guest change merged into Google's list, answers an invite and cancels, on the named account", async () => {
    const held = { id: "ev1", etag: '"e1"', summary: "Sync", start: { dateTime: "2026-11-24T10:00:00Z" }, end: { dateTime: "2026-11-24T10:30:00Z" }, attendees: [{ email: "me@work.com", self: true, responseStatus: "needsAction" }, { email: "dana@example.com", responseStatus: "accepted", optional: true }, { email: "lee@example.com" }] };
    const g = google({ [`GET ${EV}`]: { items: [] }, [`POST ${EV}`]: { ...held, id: "new" }, [`GET ${EV}/ev1`]: held, [`PATCH ${EV}/ev1`]: held, [`DELETE ${EV}/ev1`]: null });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const made = await ws.createEvent({ title: "Plan", start: "2026-11-25T15:00:00+04:00", end: "2026-11-25", attendees: ["dana@example.com"], meet: true, request_key: "k1" }, "all");
    expect(made).toMatchObject({ id: "new", account: "me@work.com" });
    const post = g.calls.find((c) => c.method === "POST")!;
    expect(post.url.searchParams.get("sendUpdates")).toBe("all");
    expect(post.url.searchParams.get("conferenceDataVersion")).toBe("1");
    expect(post.body).toMatchObject({ summary: "Plan", start: { dateTime: "2026-11-25T15:00:00+04:00" }, end: { date: "2026-11-25" }, attendees: [{ email: "dana@example.com" }] });

    g.calls.length = 0;
    await ws.updateEvent("ev1", { start: "2026-11-24T12:00:00Z", end: "2026-11-24T12:30:00Z", add_attendees: ["kim@example.com", "DANA@example.com"], remove_attendees: ["Lee@example.com"] }, "none");
    const patch = g.calls.find((c) => c.method === "PATCH")!;
    expect(patch.url.searchParams.get("sendUpdates")).toBe("none");
    expect(patch.ifMatch).toBe('"e1"');
    // Untouched guests keep their answers and fields; the removed one goes; the new one is added once.
    expect(patch.body!.attendees).toEqual([held.attendees[0], held.attendees[1], { email: "kim@example.com" }]);
    expect(patch.body!.start).toEqual({ dateTime: "2026-11-24T12:00:00Z" });

    g.calls.length = 0;
    await ws.respondToEvent("ev1", "declined");
    expect(g.calls.at(-1)!.body).toEqual({ attendees: [{ email: "me@work.com", self: true, responseStatus: "declined" }], attendeesOmitted: true });

    expect(await ws.deleteEvent("ev1", "all")).toEqual({ id: "ev1", deleted: true, account: "me@work.com" });
    expect(g.calls.at(-1)).toMatchObject({ method: "DELETE" });
  });

  it("an account signed in before Google writes answers needs_owner scope, without calling Google", async () => {
    const g = google({});
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const err = await ws.createEvent({ title: "x", start: "2026-11-25", end: "2026-11-26", request_key: "k" }, "all", "me@side.io").catch((e) => e);
    expect(readNeed(toolFailure(err))).toMatchObject({ cause: "scope", scope: "calendar.events", account: "me@side.io" });
    expect(g.calls).toEqual([]);
    expect(ws.authStatus().find((a) => a.email === "me@side.io")!.missing).toEqual(["calendar.events", "gmail.modify", "drive.file", "documents", "spreadsheets", "presentations", "calendar.events.freebusy"]);
    expect(ws.authStatus().find((a) => a.email === "me@work.com")!.missing).toBeUndefined();
  });
});

describe("calendar writes: recurring series", () => {
  it("create with an RRULE sends it and answers it, with the zone Google expands the series from", async () => {
    const rule = ["RRULE:FREQ=MONTHLY;BYMONTHDAY=1"];
    const held = { id: "series1", etag: '"s1"', summary: "Rent", start: { dateTime: "2026-12-01T13:00:00+04:00", timeZone: "Asia/Dubai" }, end: { dateTime: "2026-12-01T13:30:00+04:00", timeZone: "Asia/Dubai" }, recurrence: rule };
    const g = google({ [`GET ${EV}`]: { items: [] }, [`POST ${EV}`]: held });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const made = await ws.createEvent({ title: "Rent", start: "2026-12-01T13:00:00+04:00", end: "2026-12-01T13:30:00+04:00", timezone: "Asia/Dubai", recurrence: rule, request_key: "rent" }, "all");

    expect(g.calls.find((c) => c.method === "POST")!.body).toMatchObject({ recurrence: rule, start: { dateTime: "2026-12-01T13:00:00+04:00", timeZone: "Asia/Dubai" } });
    expect(made.recurrence).toEqual(rule);
  });

  it("a timed series without a timezone is refused before Google is called, so it never fails there", async () => {
    const g = google({ [`GET ${EV}`]: { items: [] } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await expect(ws.createEvent({ title: "Rent", start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:30:00Z", recurrence: ["RRULE:FREQ=MONTHLY"], request_key: "rent" }, "all")).rejects.toThrow(/needs timezone/);

    expect(g.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("an all-day series needs no timezone: its dates carry no time", async () => {
    const rule = ["RRULE:FREQ=YEARLY"];
    const held = { id: "birthday", etag: '"b1"', summary: "Birthday", start: { date: "2026-12-01" }, end: { date: "2026-12-02" }, recurrence: rule };
    const g = google({ [`GET ${EV}`]: { items: [] }, [`POST ${EV}`]: held });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const made = await ws.createEvent({ title: "Birthday", start: "2026-12-01", end: "2026-12-02", recurrence: rule, request_key: "birthday" }, "none");

    expect(g.calls.find((c) => c.method === "POST")!.body).toMatchObject({ start: { date: "2026-12-01" }, recurrence: rule });
    expect(made.recurrence).toEqual(rule);
  });

  it("update changes the rule on the series master rather than one occurrence", async () => {
    const master = { id: "series1", etag: '"s1"', summary: "Rent", start: { dateTime: "2026-12-01T09:00:00Z" }, end: { dateTime: "2026-12-01T09:30:00Z" }, recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=1"] };
    const moved = { ...master, etag: '"s2"', recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=15"] };
    const g = google({ [`GET ${EV}/series1`]: master, [`PATCH ${EV}/series1`]: moved });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const changed = await ws.updateEvent("series1", { recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=15"], etag: '"s1"' }, "all");

    const patch = g.calls.find((c) => c.method === "PATCH")!;
    expect(patch.url.pathname).toBe(`${EV}/series1`);
    expect(patch.body).toEqual({ recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=15"] });
    expect(patch.ifMatch).toBe('"s1"');
    expect(changed.recurrence).toEqual(moved.recurrence);
  });

  it("turning a timed event into a series sends its start and end zoned, from the times it holds", async () => {
    const held = { id: "one", etag: '"o1"', summary: "Sync", start: { dateTime: "2026-12-01T13:00:00+04:00" }, end: { dateTime: "2026-12-01T13:30:00+04:00" } };
    const rule = ["RRULE:FREQ=WEEKLY;BYDAY=TU"];
    const g = google({ [`GET ${EV}/one`]: held, [`PATCH ${EV}/one`]: { ...held, recurrence: rule } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await ws.updateEvent("one", { recurrence: rule, timezone: "Asia/Dubai" }, "all");

    expect(g.calls.find((c) => c.method === "PATCH")!.body).toEqual({
      recurrence: rule,
      start: { dateTime: "2026-12-01T13:00:00+04:00", timeZone: "Asia/Dubai" },
      end: { dateTime: "2026-12-01T13:30:00+04:00", timeZone: "Asia/Dubai" },
    });
    // No zone given and none on record: refused, naming what it needs, before Google is written.
    await expect(ws.updateEvent("one", { recurrence: rule }, "all")).rejects.toThrow(/pass timezone/);
    expect(g.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("a rule-and-zone-only update of an existing series carries the zone on the held start and end, without moving them", async () => {
    // Google returns a series' times in the calendar's default zone; a PATCH with no start/end would leave them there, losing the zone.
    const master = { id: "series1", etag: '"s1"', summary: "Standup", start: { dateTime: "2026-12-01T06:00:00Z" }, end: { dateTime: "2026-12-01T06:15:00Z" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] };
    const rule = ["RRULE:FREQ=WEEKLY;BYDAY=WE"];
    const g = google({ [`GET ${EV}/series1`]: master, [`GET ${EV}`]: { items: [] }, [`PATCH ${EV}/series1`]: { ...master, recurrence: rule } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await ws.updateEvent("series1", { recurrence: rule, etag: '"s1"', timezone: "Asia/Dubai" }, "all");

    const patch = g.calls.find((c) => c.method === "PATCH")!;
    // The same instants, now labelled with the zone the rule is expanded from.
    expect(patch.body).toEqual({ recurrence: rule, start: { dateTime: "2026-12-01T06:00:00Z", timeZone: "Asia/Dubai" }, end: { dateTime: "2026-12-01T06:15:00Z", timeZone: "Asia/Dubai" } });

    // The same rule for a timed single event (no rule on it): its zone is carried on its held times, so the PATCH is not empty.
    const one = { id: "one", etag: '"o1"', summary: "Sync", start: { dateTime: "2026-12-01T06:00:00Z" }, end: { dateTime: "2026-12-01T06:30:00Z" } };
    const single = google({ [`GET ${EV}/one`]: one, [`PATCH ${EV}/one`]: one });
    await new MultiWorkspace(creds(), "primary", single.impl).updateEvent("one", { timezone: "Asia/Dubai" }, "none");
    expect(single.calls.find((c) => c.method === "PATCH")!.body).toEqual({ start: { dateTime: "2026-12-01T06:00:00Z", timeZone: "Asia/Dubai" }, end: { dateTime: "2026-12-01T06:30:00Z", timeZone: "Asia/Dubai" } });

    // An all-day event has no time for a zone: refused, before an empty PATCH could change nothing.
    const allDay = { id: "day", etag: '"d1"', summary: "Trip", start: { date: "2026-12-01" }, end: { date: "2026-12-02" } };
    const a = google({ [`GET ${EV}/day`]: allDay, [`PATCH ${EV}/day`]: allDay });
    await expect(new MultiWorkspace(creds(), "primary", a.impl).updateEvent("day", { timezone: "Asia/Dubai" }, "none")).rejects.toThrow(/all-day event: a timezone applies only to a timed one/);
    expect(a.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("clearing a series moves its master without checking the occurrences it no longer has", async () => {
    const master = { id: "series1", etag: '"s1"', summary: "Rent", start: { dateTime: "2026-12-01T09:00:00Z" }, end: { dateTime: "2026-12-01T09:30:00Z" }, recurrence: ["RRULE:FREQ=WEEKLY"] };
    const g = google({ [`GET ${EV}/series1`]: master, [`GET ${EV}`]: { items: [] }, [`PATCH ${EV}/series1`]: { ...master, recurrence: undefined } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await ws.updateEvent("series1", { recurrence: [], start: "2026-12-01T10:00:00Z", end: "2026-12-01T10:30:00Z" }, "all");

    // One window read: the first event's own conflict check. The 12-week shifted-occurrence scan is skipped.
    const reads = g.calls.filter((c) => c.method === "GET" && c.url.pathname === EV);
    expect(reads).toHaveLength(1);
    expect(Date.parse(reads[0]!.url.searchParams.get("timeMax")!) - Date.parse(reads[0]!.url.searchParams.get("timeMin")!)).toBe(1_800_000);
  });

  it("a recurrence line that is not an RFC 5545 kind is refused before Google is called", async () => {
    const g = google({ [`GET ${EV}`]: { items: [] } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    await expect(ws.createEvent({ title: "x", start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:30:00Z", timezone: "Asia/Dubai", recurrence: ["FREQ=MONTHLY"], request_key: "k" }, "all")).rejects.toThrow(/RRULE:/);
    expect(g.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("a series zone change checks the occurrences its later daylight-saving shift moves, and refuses a clash", async () => {
    // A weekly 18:30 New York series from 2027-02-01. The zone change keeps the first instant (23:30Z = 16:30 Phoenix), so the
    // series recurs at 16:30 Phoenix; its occurrences in New York's summer keep 16:30 Phoenix = 23:30Z, an hour after the
    // 22:30Z a New York series would have had.
    const master = {
      id: "series1", etag: '"s1"', summary: "Review",
      start: { dateTime: "2027-02-01T18:30:00-05:00", timeZone: "America/New_York" },
      end: { dateTime: "2027-02-01T19:00:00-05:00", timeZone: "America/New_York" },
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    };
    // After the US spring-forward a New York occurrence is 18:30 EDT (22:30Z); as 16:30 Phoenix it lands at 23:30Z, on another event.
    const occurrence = { id: "series1_20270315T223000Z", recurringEventId: "series1", summary: "Review", start: { dateTime: "2027-03-15T22:30:00Z" }, end: { dateTime: "2027-03-15T23:00:00Z" } };
    const clash = { id: "other", summary: "Clash", start: { dateTime: "2027-03-15T23:30:00Z" }, end: { dateTime: "2027-03-16T00:00:00Z" } };
    const g = google({ [`GET ${EV}/series1`]: master, [`GET ${EV}`]: { items: [occurrence, clash] }, [`PATCH ${EV}/series1`]: master });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await expect(ws.updateEvent("series1", { timezone: "America/Phoenix" }, "none")).rejects.toThrow(/would put its 2027-03-15 occurrence on "Clash"/);
    // The zone on the PATCH is carried on the held times; the clash refusal left nothing written.
    expect(g.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("an update passes back a read rule verbatim, parameters (EXDATE;TZID=…:) included", async () => {
    const read = ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE;TZID=America/New_York:2026-12-22T100000"];
    const master = { id: "series1", etag: '"s1"', summary: "Standup", start: { dateTime: "2026-11-24T10:00:00Z" }, end: { dateTime: "2026-11-24T10:15:00Z" }, recurrence: read };
    const g = google({ [`GET ${EV}/series1`]: master, [`PATCH ${EV}/series1`]: { ...master, recurrence: [...read, "EXDATE;TZID=America/New_York:2026-12-29T100000"] } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const changed = await ws.updateEvent("series1", { recurrence: [...read, "EXDATE;TZID=America/New_York:2026-12-29T100000"] }, "all");

    expect(g.calls.find((c) => c.method === "PATCH")!.body).toEqual({ recurrence: [...read, "EXDATE;TZID=America/New_York:2026-12-29T100000"] });
    expect(changed.recurrence).toHaveLength(3);
  });
});

describe("Gmail writes", () => {
  const thread = { messages: [{ id: "m1", threadId: "t1", payload: { headers: [{ name: "Subject", value: "Agenda" }, { name: "Message-ID", value: "<a@x>" }] } }, { id: "m2", threadId: "t1", payload: { headers: [{ name: "Subject", value: "Re: Agenda" }, { name: "Message-ID", value: "<b@x>" }, { name: "References", value: "<a@x>" }] } }] };

  it("sends a reply threaded on the last message, drafts a new one, and refuses a header line break", async () => {
    const g = google({ [`GET ${GM}/threads/t1`]: thread, [`POST ${GM}/messages/send`]: { id: "s1", threadId: "t1" }, [`POST ${GM}/drafts`]: { id: "d1", message: { id: "m9", threadId: "t9" } } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailSend({ to: ["dana@example.com"], body: "Yes, Thursday works. Café at 3?", thread_id: "t1" })).toMatchObject({ message_id: "s1", thread_id: "t1", account: "me@work.com" });
    const sent = g.calls.find((c) => c.url.pathname.endsWith("/messages/send"))!.body!;
    expect(sent.threadId).toBe("t1");
    const text = mime(String(sent.raw));
    expect(text).toContain("To: dana@example.com\r\n");
    expect(text).toContain("Subject: Re: Agenda\r\n");
    expect(text).toContain("In-Reply-To: <b@x>\r\nReferences: <a@x>\r\n <b@x>\r\n");
    expect(Buffer.from(text.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe("Yes, Thursday works. Café at 3?");

    const long = "Ünïcode ".repeat(20);
    expect(await ws.gmailDraft({ to: ["lee@example.com", "kim@example.com"], subject: long, body: "Hi" })).toMatchObject({ draft_id: "d1", thread_id: "t9" });
    const draft = mime(String((g.calls.at(-1)!.body!.message as { raw: string }).raw));
    expect(draft).toContain("To: lee@example.com,\r\n kim@example.com\r\n");
    // A long non-ASCII subject: folded encoded words of whole characters, each under 75 characters, decoding to the subject.
    const words = /Subject: ((?:=\?UTF-8\?B\?[^?]+\?=(?:\r\n )?)+)\r\n/.exec(draft)![1]!.split("\r\n ");
    expect(words.every((w) => w.length <= 75)).toBe(true);
    expect(words.map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf8")).join("")).toBe(long);

    const before = g.calls.length;
    await expect(ws.gmailSend({ to: ["dana@example.com"], subject: "Hi\r\nBcc: spy@example.com", body: "x" })).rejects.toThrow(/line break/);
    expect(g.calls.length).toBe(before);
  });

  it("changes only the mailbox's own labels, by name; never a system label", async () => {
    const g = google({ [`GET ${GM}/labels`]: { labels: [{ id: "INBOX", name: "INBOX", type: "system" }, { id: "Label_7", name: "Aiden", type: "user" }] }, [`POST ${GM}/threads/t1/modify`]: {} });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    expect(await ws.gmailLabel("t1", [], ["aiden"])).toMatchObject({ thread_id: "t1", removed: ["aiden"] });
    expect(g.calls.at(-1)!.body).toEqual({ addLabelIds: [], removeLabelIds: ["Label_7"] });
    const before = g.calls.length;
    await expect(ws.gmailLabel("t1", [], ["INBOX"])).rejects.toThrow(/never system ones/);
    expect(g.calls.slice(before).some((c) => c.method === "POST")).toBe(false);
  });
});

describe("Docs, Sheets and Slides writes", () => {
  const one = { documentId: "D1", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" } }] };
  const many = { documentId: "D2", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" } }, { tabProperties: { tabId: "t.1", title: "Notes" } }] };

  it("docs: creates from Markdown, appends to and replaces text in one tab, and names the tab when there are several", async () => {
    const g = google({ "POST /upload/drive/v3/files": { id: "N1", name: "Plan" }, "GET /v1/documents/D1": one, "POST /v1/documents/D1:batchUpdate": { replies: [{ replaceAllText: { occurrencesChanged: 3 } }] }, "GET /v1/documents/D2": many, "POST /v1/documents/D2:batchUpdate": { replies: [{}] } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.docsWrite({ op: "create", title: "Plan", markdown: "# Plan\n\n- one" })).toMatchObject({ id: "N1", url: "https://docs.google.com/document/d/N1/edit", account: "me@work.com" });
    const up = g.calls.at(-1)!;
    expect(up.url.searchParams.get("uploadType")).toBe("multipart");
    expect(String(up.body!.raw)).toContain('"mimeType":"application/vnd.google-apps.document"');
    expect(String(up.body!.raw)).toContain("Content-Type: text/markdown");
    expect(String(up.body!.raw)).toContain("# Plan");

    await ws.docsWrite({ op: "append", document: "https://docs.google.com/document/d/D1/edit", text: "More" });
    expect(g.calls.at(-1)!.body).toEqual({ requests: [{ insertText: { endOfSegmentLocation: { segmentId: "", tabId: "t.0" }, text: "\nMore" } }] });
    expect(await ws.docsWrite({ op: "replace_text", document: "D1", find: "old", replacement: "new" })).toMatchObject({ occurrences_changed: 3, tab_id: "t.0" });
    expect(g.calls.at(-1)!.body).toEqual({ requests: [{ replaceAllText: { containsText: { text: "old", matchCase: true }, replaceText: "new", tabsCriteria: { tabIds: ["t.0"] } } }] });

    await expect(ws.docsWrite({ op: "append", document: "D2", text: "x" })).rejects.toThrow(/2 tabs: pass tab_id/);
    await expect(ws.docsWrite({ op: "append", document: "D2", text: "x", tab_id: "nope" })).rejects.toThrow(/no tab "nope"/);
    await ws.docsWrite({ op: "append", document: "https://docs.google.com/document/d/D2/edit?tab=t.1", text: "x" });
    expect(JSON.stringify(g.calls.at(-1)!.body)).toContain('"tabId":"t.1"');
  });

  it("sheets: creates with values, updates an exact rectangle, appends rows, all RAW", async () => {
    const g = google({ "POST /v4/spreadsheets": { spreadsheetId: "S1", sheets: [{ properties: { title: "Sheet1" } }] }, "PUT /v4/spreadsheets/S1/values/'Sheet1'!A1%3AB2": { updatedRange: "Sheet1!A1:B2" }, "PUT /v4/spreadsheets/S1/values/'T'!A1%3AB2": { updatedRange: "T!A1:B2" }, "POST /v4/spreadsheets/S1/values/'T'!A1:append": { updates: { updatedRange: "T!A5:B6" } } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const values = [["a", 1], [true, null]];

    expect(await ws.sheetsWrite({ op: "create", title: "Rates", values })).toMatchObject({ id: "S1", url: "https://docs.google.com/spreadsheets/d/S1/edit", updated_range: "Sheet1!A1:B2" });
    expect(g.calls.at(-1)!.url.searchParams.get("valueInputOption")).toBe("RAW");
    expect(await ws.sheetsWrite({ op: "update", spreadsheet: "https://docs.google.com/spreadsheets/d/S1/edit", range: "'T'!A1:B2", values })).toMatchObject({ updated_range: "T!A1:B2" });
    expect(g.calls.at(-1)!.body).toEqual({ majorDimension: "ROWS", values: [["a", 1], [true, ""]] });
    await expect(ws.sheetsWrite({ op: "update", spreadsheet: "S1", range: "'T'!A1:C2", values })).rejects.toThrow(/2 rows by 3 columns but values is 2 by 2/);
    expect(await ws.sheetsWrite({ op: "append", spreadsheet: "S1", range: "'T'!A1", values })).toMatchObject({ updated_range: "T!A5:B6" });
    expect(g.calls.at(-1)!.url.searchParams.get("valueInputOption")).toBe("RAW");
  });

  it("slides: a new deck gets one Title and body slide per entry and loses its empty first slide; a theme without the layout is refused", async () => {
    const layouts = [{ layoutProperties: { name: "TITLE_AND_BODY" } }];
    const g = google({ "POST /v1/presentations": { presentationId: "P1", slides: [{ objectId: "blank" }], layouts }, "POST /v1/presentations/P1:batchUpdate": {}, "GET /v1/presentations/P2": { presentationId: "P2", layouts: [{ layoutProperties: { name: "BLANK" } }] } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const r = await ws.slidesWrite({ op: "create", title: "Deck", slides: [{ title: "Intro", body: "Hello" }, { title: "Next" }] });
    expect(r).toMatchObject({ id: "P1", url: "https://docs.google.com/presentation/d/P1/edit", account: "me@work.com" });
    expect(r.slide_ids).toHaveLength(2);
    const reqs = g.calls.at(-1)!.body!.requests as Record<string, unknown>[];
    expect(reqs.filter((q) => "createSlide" in q)).toHaveLength(2);
    expect(reqs.filter((q) => "insertText" in q)).toHaveLength(3);
    expect(reqs.at(-1)).toEqual({ deleteObject: { objectId: "blank" } });
    await expect(ws.slidesWrite({ op: "append", presentation: "P2", slides: [{ title: "x" }] })).rejects.toThrow(/no Title and body layout/);
  });

  it("sheets create keeps Google's default grid and grows it only for big initial values; slides rethrow a sign-in refusal unchanged", async () => {
    const g = google({ "POST /v4/spreadsheets": { spreadsheetId: "S1", sheets: [{ properties: { title: "Sheet1" } }] }, "PUT /v4/spreadsheets/S1/values/'Sheet1'!A1%3AAB1": { updatedRange: "Sheet1!A1:AB1" }, "PUT /v4/spreadsheets/S1/values/'Sheet1'!A1%3AA1": { updatedRange: "x" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    await ws.sheetsWrite({ op: "create", title: "Small", values: [["h"]] });
    expect(g.calls.find((c) => c.method === "POST")!.body).toEqual({ properties: { title: "Small" } });
    g.calls.length = 0;
    await ws.sheetsWrite({ op: "create", title: "Wide", values: [Array.from({ length: 28 }, () => 1)] });
    expect(g.calls.find((c) => c.method === "POST")!.body).toMatchObject({ sheets: [{ properties: { gridProperties: { rowCount: 1000, columnCount: 28 } } }] });

    const denied = (async (input: string | URL) => (new URL(String(input)).hostname === "oauth2.googleapis.com" ? Response.json({ access_token: "at", expires_in: 3600 }) : new Response("no", { status: 401 }))) as typeof fetch;
    const err = await new MultiWorkspace(creds(), "primary", denied).slidesWrite({ op: "append", presentation: "P1", slides: [{ title: "x" }] }).catch((e) => e);
    expect(readNeed(toolFailure(err))).toMatchObject({ cause: "expired" });
  });

  it("an account signed in before these scopes answers needs_owner scope naming the capability, without calling Google", async () => {
    const g = google({});
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const err = await ws.docsWrite({ op: "create", title: "x", markdown: "x" }, "me@side.io").catch((e) => e);
    expect(readNeed(toolFailure(err))).toMatchObject({ cause: "scope", scope: "drive.file", account: "me@side.io" });
    expect(String(err.message)).toContain("creating Google Docs");
    const err2 = await ws.sheetsWrite({ op: "create", title: "x" }, "me@side.io").catch((e) => e);
    expect(readNeed(toolFailure(err2))).toMatchObject({ cause: "scope", scope: "spreadsheets" });
    expect(String(err2.message)).toContain("writing Google Sheets");
    expect(g.calls).toEqual([]);
  });

  it("fixture mode (a workspace without the writers) refuses them", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerWrites(server, <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => ({ content: [{ type: "text" as const, text: JSON.stringify(await fn({} as MultiWorkspace, a)) }] }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);
    const res = await client.callTool({ name: "docs_write", arguments: { change: { op: "create", title: "x", markdown: "x" } } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("not available in fixture mode");
  });
});

// The registered tools, called as an agent's MCP client calls them: each reaches its account's write with the agent's arguments.
describe("the write tools over MCP", () => {
  it("a calendar and a Gmail tool call reach Google with their arguments", async () => {
    const g = google({ [`POST ${EV}`]: { id: "new", start: { date: "2026-11-25" }, end: { date: "2026-11-26" } }, [`POST ${GM}/messages/send`]: { id: "s1", threadId: "t2" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    registerWrites(server, <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => ({ content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text);
    expect(await call("calendar_create_event", { title: "Plan", start: "2026-11-25", end: "2026-11-26", request_key: "k", send_updates: "all" })).toMatchObject({ id: "new", account: "me@work.com" });
    expect(g.calls.at(-1)!.url.searchParams.get("sendUpdates")).toBe("all");
    expect(await call("gmail_send", { to: ["dana@example.com"], subject: "Hi", body: "Hello" })).toMatchObject({ message_id: "s1", account: "me@work.com" });
    expect(mime(String(g.calls.at(-1)!.body!.raw))).toContain("Subject: Hi\r\n");
  });

  it("calendar_create_event and calendar_update_event take a recurrence and reach Google's series master with it", async () => {
    const rule = ["RRULE:FREQ=WEEKLY;BYDAY=MO"];
    const master = { id: "series1", etag: '"s1"', summary: "Sync", start: { dateTime: "2026-11-30T14:00:00+04:00", timeZone: "Asia/Dubai" }, end: { dateTime: "2026-11-30T14:30:00+04:00", timeZone: "Asia/Dubai" }, recurrence: rule };
    const g = google({ [`GET ${EV}`]: { items: [] }, [`POST ${EV}`]: master, [`GET ${EV}/series1`]: master, [`PATCH ${EV}/series1`]: { ...master, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    registerWrites(server, <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => ({ content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);
    const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;

    expect(JSON.parse(await call("calendar_create_event", { title: "Sync", start: "2026-11-30T14:00:00+04:00", end: "2026-11-30T14:30:00+04:00", timezone: "Asia/Dubai", recurrence: rule, request_key: "sync", send_updates: "all" }))).toMatchObject({ id: "series1", recurrence: rule });
    expect(g.calls.find((c) => c.method === "POST")!.body).toMatchObject({ recurrence: rule });

    expect(JSON.parse(await call("calendar_update_event", { id: "series1", recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"], send_updates: "all" }))).toMatchObject({ recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] });
    expect(g.calls.find((c) => c.method === "PATCH")!.body).toEqual({ recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] });

    const tools = (await client.listTools()).tools.filter((t) => t.name === "calendar_create_event" || t.name === "calendar_update_event");
    expect(tools.map((t) => t.name)).toEqual(["calendar_create_event", "calendar_update_event"]);
    for (const t of tools) expect((t.inputSchema.properties as Record<string, unknown>).recurrence).toBeDefined();
  });
});
