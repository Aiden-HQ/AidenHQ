import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { MultiWorkspace, toolFailure } from "../src/accounts.js";
import { readNeed } from "@aidenhq/sdk/vendor/needs";
import { SCOPES } from "../src/google.js";
import { mailText } from "../src/workspace.js";
import { registerWrites } from "../src/write-tools.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const OLD = ["https://www.googleapis.com/auth/calendar.events.readonly", "https://www.googleapis.com/auth/gmail.readonly"];

/** Two accounts: the primary signed in with the write scopes, the other before Google writes (readonly scopes). */
function creds() {
  const p = join(mkdtempSync(join(tmpdir(), "gw-")), "creds.json");
  writeFileSync(p, JSON.stringify({ client_id: "cid", primary: "me@work.com", accounts: { "me@work.com": { refresh_token: "r1", scopes: SCOPES }, "me@side.io": { refresh_token: "r2", scopes: OLD } } }));
  return p;
}

/** `bytes` holds a binary body (a multipart upload of file bytes) exactly as sent; `raw` its text (a UTF-8 multipart upload). */
type Call = { method: string; url: URL; body?: Record<string, unknown>; bytes?: Buffer; ifMatch?: string };
/** Google, answering `routes` by "METHOD path"; records every API call (the token refresh aside). */
function google(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
    const method = init?.method ?? "GET";
    const ifMatch = (init?.headers as Record<string, string> | undefined)?.["if-match"];
    const sent = init?.body;
    const bytes = sent instanceof Uint8Array ? Buffer.from(sent) : typeof sent === "string" ? Buffer.from(sent, "utf8") : undefined;
    // A multipart upload is kept whole (its exact bytes under `bytes`, its text under `raw`); JSON is parsed.
    const multipart = bytes?.subarray(0, 2).toString("latin1") === "--";
    const raw = multipart && bytes ? bytes.toString("utf8") : typeof sent === "string" ? sent : undefined;
    const body = multipart ? { raw, bytes } : raw ? JSON.parse(raw) : undefined;
    calls.push({ method, url, ...(body ? { body } : {}), ...(bytes ? { bytes } : {}), ...(ifMatch ? { ifMatch } : {}) });
    const key = `${method} ${url.pathname}`;
    if (!(key in routes)) return new Response(`no route ${key}`, { status: 404 });
    return routes[key] === null ? new Response(null, { status: 204 }) : Response.json(routes[key]);
  }) as typeof fetch;
  return { impl, calls };
}

const EV = "/calendar/v3/calendars/primary/events";
const GM = "/gmail/v1/users/me";
const mime = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");

describe("mailText: links around fences and code spans", () => {
  it("leaves a body with a tilde fence followed by a backtick run unchanged", () => {
    expect(mailText("~~~\n~~~`a`")).toBe("~~~\n~~~`a`");
    expect(mailText("~~~\n~~~``a``")).toBe("~~~\n~~~``a``");
  });

  it("keeps a link inside a closed tilde fence literal while a link outside it renders", () => {
    const body = "~~~\n[x](https://example.com/in)\n~~~\n[y](https://example.com/out)";
    expect(mailText(body)).toBe("~~~\n[x](https://example.com/in)\n~~~\ny (https://example.com/out)");
  });

  it("a run of one fence character followed by the other does not close the fence", () => {
    for (const body of ["~~~\n~~~`[x](https://example.com/in)\n~~~", "```\n```~[x](https://example.com/in)\n```"]) expect(mailText(body)).toBe(body);
  });
});

// Each write tool is tagged destructive, so the kernel files every call as a write record at floor 1 (the AI reviewer decides
// before it runs; kernel/src/writes.ts fileTool), and is granted only by name. gmail_label, gmail_mark_read and the two
// restores are unreviewed (Tier 0): a restore is reversible in one call.
describe("module.yaml: the write tools are reviewed records", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../../../module.yaml"), "utf8");
  const list = (tag: string) => (new RegExp(`^\\s+${tag}: \\[([^\\]]*)\\]`, "m").exec(yaml)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  it("tags every calendar, Gmail, Docs, Sheets and Slides write destructive, and only labels, read marks and the two restores unreviewed", () => {
    expect(list("destructive").sort()).toEqual(["calendar_create_event", "calendar_delete_event", "calendar_respond", "calendar_update_event", "docs_write", "drive_create_file", "gmail_archive", "gmail_draft", "gmail_draft_delete", "gmail_label", "gmail_mark_read", "gmail_restore_to_inbox", "gmail_send", "gmail_trash", "gmail_untrash", "sheets_share", "sheets_write", "slides_write"]);
    expect(list("unreviewed")).toEqual(["gmail_label", "gmail_mark_read", "gmail_untrash", "gmail_restore_to_inbox"]);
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
    expect(post.body).toMatchObject({ summary: "Plan", start: { dateTime: "2026-11-25T15:00:00+04:00" }, end: { date: "2026-11-25" }, attendees: [{ email: "me@work.com", responseStatus: "accepted" }, { email: "dana@example.com" }] });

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

  it("puts the account's own email on the guest list, accepted, once, whatever its case", async () => {
    const empty = { id: "ev2", etag: '"e2"', summary: "Sync", start: { dateTime: "2026-11-24T10:00:00Z" }, end: { dateTime: "2026-11-24T10:30:00Z" } };
    const g = google({ [`GET ${EV}`]: { items: [] }, [`POST ${EV}`]: { ...empty, id: "new" }, [`GET ${EV}/ev2`]: empty, [`PATCH ${EV}/ev2`]: empty });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    await ws.createEvent({ title: "Plan", start: "2026-11-25T15:00:00+04:00", end: "2026-11-25T15:30:00+04:00", attendees: ["dana@example.com"], request_key: "own1" }, "all");
    expect(g.calls.find((c) => c.method === "POST")!.body!.attendees).toEqual([{ email: "me@work.com", responseStatus: "accepted" }, { email: "dana@example.com" }]);
    g.calls.length = 0;
    await ws.createEvent({ title: "Plan", start: "2026-11-25T15:00:00+04:00", end: "2026-11-25T15:30:00+04:00", attendees: ["ME@Work.com", "dana@example.com"], request_key: "own2" }, "all");
    expect(g.calls.find((c) => c.method === "POST")!.body!.attendees).toEqual([{ email: "ME@Work.com" }, { email: "dana@example.com" }]);
    g.calls.length = 0;
    await ws.updateEvent("ev2", { add_attendees: ["dana@example.com"] }, "none");
    expect(g.calls.find((c) => c.method === "PATCH")!.body!.attendees).toEqual([{ email: "me@work.com", responseStatus: "accepted" }, { email: "dana@example.com" }]);
  });

  it("a delegated calendar gets no automatic guest", async () => {
    const g = google({ [`GET /calendar/v3/calendars/team%40work.com/events`]: { items: [] }, [`POST /calendar/v3/calendars/team%40work.com/events`]: { id: "new" } });
    await new MultiWorkspace(creds(), "team@work.com", g.impl).createEvent({ title: "Plan", start: "2026-11-25T15:00:00+04:00", end: "2026-11-25T15:30:00+04:00", attendees: ["dana@example.com"], request_key: "d1" }, "all");
    expect(g.calls.find((c) => c.method === "POST")!.body!.attendees).toEqual([{ email: "dana@example.com" }]);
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
  /** The search supplement's rows: one page (the harness keys routes by path, so it serves every page), each in thread `t1` unless given. */
  const search = (...rows: (string | { id: string; threadId: string })[]) => ({ [`GET ${GM}/messages`]: { messages: rows.map((r) => (typeof r === "string" ? { id: r, threadId: "t1" } : r)) } });
  /** A full-message route for `id`, `chars` of body text, in thread `t1`. */
  const full = (id: string, at: string, chars = 10) => ({ [`GET ${GM}/messages/${id}`]: { id, threadId: "t1", internalDate: at, payload: { mimeType: "text/plain", headers: [{ name: "Subject", value: `Message ${id}` }], body: { data: Buffer.from("x".repeat(chars)).toString("base64url") } } } });

  it("sends a reply threaded on the last message, drafts a new one, and refuses a header line break", async () => {
    const g = google({ ...search("m1", "m2"), [`GET ${GM}/threads/t1`]: thread, [`POST ${GM}/messages/send`]: { id: "s1", threadId: "t1" }, [`POST ${GM}/drafts`]: { id: "d1", message: { id: "m9", threadId: "t9" } } });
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

  it("sends a plain gmail_send to messages/send, and a draft_id send through drafts/send so Gmail consumes the draft", async () => {
    // The draft was written as a reply: its own In-Reply-To/References are kept in the sent message.
    const held = { message: { threadId: "t9", payload: { headers: [{ name: "Subject", value: "Agenda" }, { name: "Message-ID", value: "<d@x>" }, { name: "In-Reply-To", value: "<a@x>" }, { name: "References", value: "<a@x>" }] } } };
    const g = google({ [`POST ${GM}/messages/send`]: { id: "s1", threadId: "t1" }, [`GET ${GM}/drafts/d9`]: held, [`POST ${GM}/drafts/send`]: { id: "s9", threadId: "t9" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    // No draft_id: a new message still goes to messages/send, exactly as before.
    await ws.gmailSend({ to: ["dana@example.com"], subject: "Plan", body: "See you at five." });
    expect(g.calls.filter((c) => c.method === "POST").map((c) => c.url.pathname)).toEqual([`${GM}/messages/send`]);
    const plain = mime(String(g.calls.at(-1)!.body!.raw));
    expect(plain).toContain("Subject: Plan\r\n");

    // draft_id: the approved text goes through drafts/send, addressed to the draft by id, keeping its thread; Gmail removes the draft.
    g.calls.length = 0;
    expect(await ws.gmailSend({ to: ["dana@example.com"], body: "Yes, Thursday works.", draft_id: "d9" })).toMatchObject({ message_id: "s9", thread_id: "t9" });
    expect(g.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([`GET ${GM}/drafts/d9`, `POST ${GM}/drafts/send`]);
    const sent = g.calls.at(-1)!.body as { id: string; message: { raw: string; threadId?: string } };
    expect(sent.id).toBe("d9");
    expect(sent.message.threadId).toBe("t9");
    // The sent message carries the approved text under the draft's own subject.
    const text = mime(sent.message.raw);
    expect(text).toContain("Subject: Agenda\r\n");
    expect(text).toContain("In-Reply-To: <a@x>\r\n");
    expect(text).toContain("References: <a@x>\r\n");
    expect(Buffer.from(text.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe("Yes, Thursday works.");
  });

  it("gmail_send with a draft_id refuses a subject or a thread that is not the draft's, sending nothing", async () => {
    const held = { message: { threadId: "t9", payload: { headers: [{ name: "Subject", value: "Agenda" }] } } };
    const g = google({ [`GET ${GM}/drafts/d9`]: held, [`POST ${GM}/drafts/send`]: { id: "s9", threadId: "t9" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    await expect(ws.gmailSend({ to: ["dana@example.com"], subject: "Other", body: "x", draft_id: "d9" })).rejects.toThrow(/keeps the draft's own subject/);
    await expect(ws.gmailSend({ to: ["dana@example.com"], body: "x", thread_id: "t1", draft_id: "d9" })).rejects.toThrow(/is in thread t9, not t1/);
    expect(g.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("deletes exactly one draft by its id, and nothing else", async () => {
    const g = google({ [`DELETE ${GM}/drafts/d9`]: null });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    expect(await ws.gmailDraftDelete("d9")).toEqual({ draft_id: "d9", deleted: true, account: "me@work.com" });
    expect(g.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([`DELETE ${GM}/drafts/d9`]);
  });

  it("sends an agent signature's markdown link as readable words, and leaves a draft's body as written", async () => {
    const sig = "Sent by Aria from [AidenHQ](https://aidenhq.ai)";
    const g = google({ [`POST ${GM}/messages/send`]: { id: "s1", threadId: "t1" }, [`POST ${GM}/drafts`]: { id: "d1", message: { id: "m9", threadId: "t9" } } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const body = `Here are the notes, in [the doc](https://docs.example.com/notes).\n\n\`[raw](https://example.com/raw)\`\n\n\`\`\`\n[fenced](https://example.com/f)\n\`\`\`\n\n${sig}`;

    await ws.gmailSend({ to: ["dana@example.com"], subject: "Notes", body });
    const sent = Buffer.from(mime(String(g.calls.find((c) => c.method === "POST")!.body!.raw)).split("\r\n\r\n")[1]!, "base64").toString("utf8");
    expect(sent).toContain("Sent by Aria from AidenHQ (https://aidenhq.ai)");
    expect(sent).not.toContain("[AidenHQ](https://aidenhq.ai)");
    expect(sent).toContain("in the doc (https://docs.example.com/notes)");
    expect(sent).toContain("`[raw](https://example.com/raw)`");
    expect(sent).toContain("[fenced](https://example.com/f)");

    await ws.gmailDraft({ to: ["dana@example.com"], subject: "Notes", body });
    const draft = Buffer.from(mime(String((g.calls.at(-1)!.body!.message as { raw: string }).raw)).split("\r\n\r\n")[1]!, "base64").toString("utf8");
    expect(draft).toContain("[AidenHQ](https://aidenhq.ai)");
    expect(draft).not.toContain("AidenHQ (https://aidenhq.ai)");
  });

  it("anchors a reply on the last message that went out, never on a draft left in the thread", async () => {
    const withDraft = { messages: [
      { id: "m1", threadId: "t1", payload: { headers: [{ name: "Subject", value: "Agenda" }, { name: "Message-ID", value: "<a@x>" }] } },
      { id: "m2", threadId: "t1", labelIds: ["SENT"], payload: { headers: [{ name: "Subject", value: "Re: Agenda" }, { name: "Message-ID", value: "<b@x>" }, { name: "References", value: "<a@x>" }] } },
      { id: "m3", threadId: "t1", labelIds: ["DRAFT"], payload: { headers: [{ name: "Subject", value: "Re: Agenda" }, { name: "Message-ID", value: "<never@x>" }, { name: "References", value: "<a@x> <b@x>" }] } },
    ] };
    const g = google({ ...search("m1", "m2", "m3"), [`GET ${GM}/threads/t1`]: withDraft, [`POST ${GM}/messages/send`]: { id: "s1", threadId: "t1" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    await ws.gmailSend({ to: ["dana@example.com"], body: "Yes", thread_id: "t1" });
    const text = mime(String(g.calls.find((c) => c.url.pathname.endsWith("/messages/send"))!.body!.raw));
    expect(text).toContain("In-Reply-To: <b@x>\r\n");
    expect(text).not.toContain("never@x");
  });

  it("refuses a reply to a thread that holds only an unsent draft", async () => {
    const draftsOnly = { messages: [{ id: "m1", threadId: "t1", labelIds: ["DRAFT"], payload: { headers: [{ name: "Subject", value: "Agenda" }, { name: "Message-ID", value: "<d@x>" }] } }] };
    const g = google({ ...search(), [`GET ${GM}/threads/t1`]: draftsOnly });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    await expect(ws.gmailSend({ to: ["dana@example.com"], body: "Yes", thread_id: "t1" })).rejects.toThrow(/no message anyone received/);
    expect(g.calls.some((c) => c.url.pathname.endsWith("/messages/send"))).toBe(false);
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

  it("reads every message of a thread whose format=full answer is a partial subset, from the thread's minimal id list", async () => {
    // The reported shape: threads.get?format=full answered 3 of 16, while the documented minimal ids have all of them. Each
    // id is then fetched in full; the id list, never the full response, decides which messages the thread holds.
    const g = google({
      [`GET ${GM}/profile`]: { emailAddress: "me@work.com" },
      ...full("m1", "1700000000000"),
      ...full("m2", "1710000000000"),
      ...full("m3", "1720000000000"),
    });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ messages: [] });
      }
      if (url.pathname === `${GM}/threads/t1` || url.pathname === `${GM}/threads/t1/modify`) {
        g.calls.push({ method: "GET", url });
        const format = url.searchParams.get("format");
        // `full` is the partial answer the bug trusted; `minimal` lists every id here, and the search adds none.
        return Response.json(format === "full" ? { id: "t1", messages: [{ id: "m1" }, { id: "m3" }] } : { id: "t1", messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const read = (await ws.gmailThread("t1")) as unknown as { messages: { id: string; subject: string }[]; message_ids: string[] };
    expect(read.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(read.messages.map((m) => m.subject)).toEqual(["Message m1", "Message m2", "Message m3"]);
    expect(read.message_ids).toEqual(["m1", "m2", "m3"]);
    // The read took the documented minimal list and fetched each message itself; it never served a format=full response.
    expect(g.calls.some((c) => c.url.pathname === `${GM}/threads/t1` && c.url.searchParams.get("format") === "minimal")).toBe(true);
  });

  it("reads and untrashes the reported 16-message thread when only the search has every id", async () => {
    // threads.get answers 3 of 16 (as `full` and as `minimal`), and only messages.list has all 16. The read must
    // return every message and gmailUntrash must accept the same 16 ids, so the union — not either source alone — is the set.
    const ids = Array.from({ length: 16 }, (_, i) => `m${i + 1}`);
    const partial = ids.filter((_, i) => i === 0 || i === 7 || i === 15);
    const g = google({
      [`GET ${GM}/profile`]: { emailAddress: "me@work.com" },
      ...ids.map((id, i) => full(id, String(1700000000000 + i * 1000), 20)).reduce((a, b) => ({ ...a, ...b }), {}),
      [`POST ${GM}/threads/t1/modify`]: {},
    });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) {
        g.calls.push({ method: "GET", url });
        // Two pages, newest first as Gmail answers, one row from another thread that must be dropped.
        if (url.searchParams.get("pageToken") === "p2") return Response.json({ messages: ids.slice(8).map((id) => ({ id, threadId: "t1" })) });
        return Response.json({ messages: [...ids.slice(0, 8).map((id) => ({ id, threadId: "t1" })), { id: "other", threadId: "t2" }], nextPageToken: "p2" });
      }
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ id: "t1", messages: partial.map((id) => ({ id })) });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const read = (await ws.gmailThread("t1")) as unknown as { messages: { id: string }[]; message_ids: string[] };
    expect(read.messages.map((m) => m.id)).toEqual(ids);
    expect(read.message_ids).toEqual(ids);
    // The search was read across both pages with Trash included, and the thread resource answered only its 3.
    const search = g.calls.filter((c) => c.url.pathname === `${GM}/messages`);
    expect(search.every((c) => c.url.searchParams.get("q") === "thread:t1" && c.url.searchParams.get("includeSpamTrash") === "true")).toBe(true);
    expect(search.map((c) => c.url.searchParams.get("pageToken"))).toEqual([null, "p2"]);

    expect(await ws.gmailUntrash("t1", read.message_ids)).toMatchObject({ thread_id: "t1", untrashed: true });
    expect(g.calls.at(-1)!.body).toEqual({ removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  });

  it("pages a long thread under the engine's cut, and only a read of every page has the full id set", async () => {
    // One message far larger than a page: the read keeps whole messages and continues with a cursor on the next id, so no id
    // is ever lost to the engine cutting the reply. The id list on every page is the thread's whole set.
    const ids = Array.from({ length: 6 }, (_, i) => `m${i + 1}`);
    const g = google({ [`GET ${GM}/profile`]: { emailAddress: "me@work.com" }, ...ids.map((id, i) => full(id, String(1700000000000 + i * 1000), 6000)).reduce((a, b) => ({ ...a, ...b }), {}) });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) return Response.json({ messages: [] });
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ id: "t1", messages: ids.map((id) => ({ id })) });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const pages: { messages: { id: string; truncated: boolean }[]; message_ids: string[]; next_cursor?: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = (await ws.gmailThread("t1", undefined, undefined, cursor)) as unknown as typeof pages[number];
      pages.push(page);
      cursor = page.next_cursor;
    } while (cursor);
    // Every message is on exactly one page, and each page's `message_ids` are exactly the messages it showed; together they are
    // the whole thread, which is the set a write guard needs.
    expect(pages.flatMap((p) => p.messages.map((m) => m.id))).toEqual(ids);
    expect(pages.every((p) => p.message_ids.join() === p.messages.map((m) => m.id).join())).toBe(true);
    expect(pages.flatMap((p) => p.message_ids)).toEqual(ids);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.at(-1)!.next_cursor).toBeUndefined();
  });

  it("fetches only the current page's message bodies, not the whole thread on every page", async () => {
    // Ordering comes from metadata reads; the big full-message reads happen only for the page being returned, so reading a long
    // thread page by page does not re-download every body each time.
    const ids = Array.from({ length: 6 }, (_, i) => `m${i + 1}`);
    const g = google({ [`GET ${GM}/profile`]: { emailAddress: "me@work.com" }, ...ids.map((id, i) => full(id, String(1700000000000 + i * 1000), 6000)).reduce((a, b) => ({ ...a, ...b }), {}) });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) return Response.json({ messages: [] });
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ id: "t1", messages: ids.map((id) => ({ id })) });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    await ws.gmailThread("t1");
    const fullReads = g.calls.filter((c) => /^\/gmail\/v1\/users\/me\/messages\/m\d+$/.test(c.url.pathname) && c.url.searchParams.get("format") === "full");
    const metaReads = g.calls.filter((c) => /^\/gmail\/v1\/users\/me\/messages\/m\d+$/.test(c.url.pathname) && c.url.searchParams.get("format") === "metadata");
    // Page 1 of a 6-message thread: every id is dated once from metadata, and only this page's bodies are fetched in full.
    expect(metaReads).toHaveLength(ids.length);
    expect(fullReads.length).toBeLessThan(ids.length);
  });

  it("pages a thread without re-reading every message's metadata on each page", async () => {
    // The order is taken from one metadata pass for the id set and kept for its continuation pages, so paging a long thread costs
    // one metadata read per message in total, not one per message per page (a 100-message thread would otherwise issue thousands).
    const ids = Array.from({ length: 6 }, (_, i) => `m${i + 1}`);
    const g = google({ [`GET ${GM}/profile`]: { emailAddress: "me@work.com" }, ...ids.map((id, i) => full(id, String(1700000000000 + i * 1000), 6000)).reduce((a, b) => ({ ...a, ...b }), {}) });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) return Response.json({ messages: [] });
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ id: "t1", messages: ids.map((id) => ({ id })) });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const pages: { message_ids: string[]; next_cursor?: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = (await ws.gmailThread("t1", undefined, undefined, cursor)) as unknown as { message_ids: string[]; next_cursor?: string };
      pages.push(page);
      cursor = page.next_cursor;
    } while (cursor);

    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap((p) => p.message_ids)).toEqual(ids);
    const metaReads = g.calls.filter((c) => /^\/gmail\/v1\/users\/me\/messages\/m\d+$/.test(c.url.pathname) && c.url.searchParams.get("format") === "metadata");
    // Every message's date is read once for the whole read, not once per page.
    expect(metaReads).toHaveLength(ids.length);
    expect(new Set(metaReads.map((c) => c.url.pathname)).size).toBe(ids.length);
  });

  it("fails closed when the search is rejected, rather than serve a thread resource that may be partial", async () => {
    // If the supplemental search is refused, nothing proves the thread resource's list is whole; a read or a guard on that subset
    // could move unseen messages to Trash. The call refuses instead.
    const g = google({ [`GET ${GM}/profile`]: { emailAddress: "me@work.com" } });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) return new Response("thread: is not a supported query", { status: 400 });
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ id: "t1", messages: [{ id: "m1" }] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    await expect(ws.gmailThread("t1")).rejects.toThrow(/not a supported query/);
    await expect(ws.gmailUntrash("t1", ["m1"])).rejects.toThrow(/not a supported query/);
  });

  it("keeps one message with huge headers under the page budget, with its next_cursor present", async () => {
    // A first message whose Cc lists thousands of addresses: uncapped it would push the cursor past the engine's cut, and the
    // caller would see a partial thread with no cursor. The row's headers are bounded, so the page fits and the cursor survives.
    const cc = Array.from({ length: 2_000 }, (_, i) => `someone${i}@example.com`).join(", ");
    const huge = { [`GET ${GM}/messages/m1`]: { id: "m1", threadId: "t1", internalDate: "1700000000000", payload: { mimeType: "text/plain", headers: [{ name: "Cc", value: cc }, { name: "Subject", value: "Big" }], body: { data: Buffer.from("y".repeat(3000)).toString("base64url") } } } };
    const g = google({ [`GET ${GM}/profile`]: { emailAddress: "me@work.com" }, ...huge, ...full("m2", "1700000001000", 3000), ...full("m3", "1700000002000", 3000) });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) return Response.json({ messages: [] });
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ id: "t1", messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const first = (await ws.gmailThread("t1")) as unknown as { messages: { id: string; cc: string }[]; next_cursor?: string };
    expect(first.next_cursor).toBeDefined();
    expect(first.messages[0]!.cc.length).toBeLessThanOrEqual(500);
    // As main.ts sends it: pretty-printed, with the reply envelope, this page stays under the engine's cut.
    expect(600 + JSON.stringify(first, null, 2).length).toBeLessThan(8_000);
  });

  it("refuses to continue a page when the thread changed in a way the cursor's message does not show", async () => {
    // A reply arrived after page 1: the cursor's own message still exists, but the id set (and so the fingerprint) changed, so
    // the continuation is refused rather than resumed onto a set the caller never read.
    const ids = ["m1", "m2", "m3", "m4"];
    let grown = false;
    const g = google({ [`GET ${GM}/profile`]: { emailAddress: "me@work.com" }, ...ids.map((id, i) => full(id, String(1700000000000 + i * 1000), 6000)).reduce((a, b) => ({ ...a, ...b }), {}), ...full("m5", "1700000009000", 6000) });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) return Response.json({ messages: [] });
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        const set = grown ? [...ids, "m5"] : ids;
        return Response.json({ id: "t1", messages: set.map((id) => ({ id })) });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const first = (await ws.gmailThread("t1")) as unknown as { next_cursor?: string };
    expect(first.next_cursor).toBeDefined();
    grown = true;
    await expect(ws.gmailThread("t1", undefined, undefined, first.next_cursor)).rejects.toThrow(/thread t1 changed since that page/);
  });

  it("untrashes, archives, marks read and trashes a thread unchanged since the read, on the full id set", async () => {
    const g = google({
      // The documented full id set: the partial format=full answer is not what either the read or the guard trusts.
      ...search("m1", "m2", "m3"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] },
      [`POST ${GM}/threads/t1/modify`]: {},
      [`POST ${GM}/threads/t1/trash`]: {},
      [`POST ${GM}/messages/m1/modify`]: {},
      [`POST ${GM}/messages/m2/modify`]: {},
      [`POST ${GM}/messages/m3/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailUntrash("t1", ["m1", "m2", "m3"])).toMatchObject({ thread_id: "t1", untrashed: true });
    expect(g.calls.at(-1)!.body).toEqual({ removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
    expect(await ws.gmailArchive("t1", ["m1", "m2", "m3"])).toMatchObject({ thread_id: "t1", archived: true });
    expect(await ws.gmailMarkRead("t1", ["m1", "m2", "m3"], true)).toMatchObject({ thread_id: "t1", read: true });
    expect(await ws.gmailTrash("t1", ["m1", "m2", "m3"])).toMatchObject({ thread_id: "t1", trashed: true });
    expect(g.calls.at(-1)!.url.pathname).toBe(`${GM}/threads/t1/trash`);
  });

  it("refuses a permanent delete from a caller that read only the first page of a long thread", async () => {
    // The first page's `message_ids` cover only its own messages: the rest were never returned, so the guard must refuse rather
    // than let a permanent delete reach a message whose body nobody read.
    const ids = Array.from({ length: 6 }, (_, i) => `m${i + 1}`);
    const g = google({ [`GET ${GM}/profile`]: { emailAddress: "me@work.com" }, ...ids.map((id, i) => full(id, String(1700000000000 + i * 1000), 6000)).reduce((a, b) => ({ ...a, ...b }), {}), ...Object.fromEntries(ids.map((id) => [`DELETE ${GM}/messages/${id}`, null])) });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === `${GM}/messages`) return Response.json({ messages: [] });
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method: "GET", url });
        return Response.json({ id: "t1", messages: ids.map((id) => ({ id })) });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const first = (await ws.gmailThread("t1")) as unknown as { message_ids: string[]; next_cursor?: string };
    expect(first.next_cursor).toBeDefined();
    expect(first.message_ids.length).toBeLessThan(ids.length);
    await expect(ws.gmailTrash("t1", first.message_ids, "permanent")).rejects.toThrow(/thread gained a message since you read it/);
    expect(g.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("untrashes a thread that gained a reply after the read, removing TRASH in one threads.modify", async () => {
    // A trashed thread cannot gain a message (Gmail returns a replied thread to the Inbox), so a gained one never hides content
    // from the restore: the read ids still bind it, and the write goes out.
    const g = google({
      ...search("m1", "m2"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] },
      [`GET ${GM}/messages/m1`]: { id: "m1", threadId: "t1", labelIds: ["TRASH", "INBOX"] },
      [`POST ${GM}/threads/t1/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailUntrash("t1", ["m1"])).toMatchObject({ thread_id: "t1", untrashed: true });
    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]!.url.pathname).toBe(`${GM}/threads/t1/modify`);
    expect(writes[0]!.body).toEqual({ removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  });

  it("untrashes a thread that lost a message, removing TRASH in one threads.modify", async () => {
    // A message purged from Trash after the read is no reason to refuse the restore: the caller's remaining ids are all there.
    const g = google({
      ...search("m1", "m2"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] },
      [`GET ${GM}/messages/m1`]: { id: "m1", threadId: "t1", labelIds: ["TRASH"] },
      [`POST ${GM}/threads/t1/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailUntrash("t1", ["m1", "m2"])).toMatchObject({ thread_id: "t1", untrashed: true });
    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]!.url.pathname).toBe(`${GM}/threads/t1/modify`);
    expect(writes[0]!.body).toEqual({ removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  });

  it("answers an untrash of a thread already out of Trash as success, with no threads.modify", async () => {
    // Gmail returns a replied thread to the Inbox; untrashing it again must report the restore, not refuse it.
    const g = google({
      ...search("m1"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] },
      [`GET ${GM}/messages/m1`]: { id: "m1", threadId: "t1", labelIds: ["INBOX", "SENT"] },
      [`POST ${GM}/threads/t1/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailUntrash("t1", ["m1"])).toMatchObject({ thread_id: "t1", untrashed: true });
    expect(g.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("still writes an untrash when the thread left Trash but sits archived, outside the Inbox", async () => {
    // Out of Trash is not the destination: an archived thread has neither label, and the restore must still add INBOX.
    const g = google({
      ...search("m1"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] },
      [`GET ${GM}/messages/m1`]: { id: "m1", threadId: "t1", labelIds: ["SENT"] },
      [`POST ${GM}/threads/t1/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailUntrash("t1", ["m1"])).toMatchObject({ thread_id: "t1", untrashed: true });
    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url.pathname)).toEqual([`${GM}/threads/t1/modify`]);
    expect(writes[0]!.body).toEqual({ removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  });

  it("untrashes when a later batch still holds a message in Trash, though an earlier one is back in the Inbox", async () => {
    // The Inbox in one batch does not prove the whole thread is out of Trash: every batch is read before the write is skipped.
    const ids = Array.from({ length: 11 }, (_, i) => `m${i + 1}`);
    const g = google({ [`GET ${GM}/messages`]: { messages: ids.map((id) => ({ id, threadId: "t1" })) }, [`GET ${GM}/threads/t1`]: { messages: ids.map((id) => ({ id })) }, [`POST ${GM}/threads/t1/modify`]: {} });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith(`${GM}/messages/m`)) {
        g.calls.push({ method: init?.method ?? "GET", url });
        const idx = Number(url.pathname.split("m").at(-1));
        return Response.json({ id: `m${idx}`, threadId: "t1", labelIds: idx === 11 ? ["TRASH"] : ["INBOX"] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    expect(await ws.gmailUntrash("t1", ids)).toMatchObject({ thread_id: "t1", untrashed: true });
    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url.pathname)).toEqual([`${GM}/threads/t1/modify`]);
  });

  it("still writes an untrash when the caller passed only one page and a message outside it is in Trash", async () => {
    // The write removes TRASH from the whole thread, so a page of the caller's ids that is all in the Inbox proves nothing while
    // another message the thread still holds is in Trash: the skip needs the thread's whole live set, not the reviewed page.
    const passed = Array.from({ length: 10 }, (_, i) => `m${i + 1}`);
    const g = google({ [`GET ${GM}/messages`]: { messages: [...passed, "m11"].map((id) => ({ id, threadId: "t1" })) }, [`GET ${GM}/threads/t1`]: { messages: [...passed, { id: "m11" }] }, [`POST ${GM}/threads/t1/modify`]: {} });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith(`${GM}/messages/m`)) {
        g.calls.push({ method: init?.method ?? "GET", url });
        return Response.json({ id: url.pathname.split("/").at(-1), threadId: "t1", labelIds: url.pathname.endsWith("m11") ? ["TRASH"] : ["INBOX"] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    expect(await ws.gmailUntrash("t1", passed)).toMatchObject({ thread_id: "t1", untrashed: true });
    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url.pathname)).toEqual([`${GM}/threads/t1/modify`]);
    expect(writes[0]!.body).toEqual({ removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  });

  it("refuses an untrash when an id the caller read is gone from both id sources", async () => {
    const g = google({
      ...search("m1"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] },
      [`GET ${GM}/messages/m1`]: { id: "m1", threadId: "t1", labelIds: ["TRASH"] },
      [`POST ${GM}/threads/t1/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await expect(ws.gmailUntrash("t1", ["m1", "m2"])).rejects.toThrow(/thread changed since you read it/);
    expect(g.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("marks each reviewed message read or unread, never the live thread, leaving other labels alone", async () => {
    const g = google({
      ...search("m1", "m2"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] },
      [`POST ${GM}/messages/m1/modify`]: {},
      [`POST ${GM}/messages/m2/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailMarkRead("t1", ["m1", "m2"], true)).toMatchObject({ thread_id: "t1", read: true });
    const read = g.calls.filter((c) => c.method === "POST");
    expect(read.map((c) => c.url.pathname)).toEqual([`${GM}/messages/m1/modify`, `${GM}/messages/m2/modify`]);
    expect(read.map((c) => c.body)).toEqual([{ removeLabelIds: ["UNREAD"] }, { removeLabelIds: ["UNREAD"] }]);
    expect(g.calls.some((c) => c.url.pathname === `${GM}/threads/t1/modify`)).toBe(false);

    const before = g.calls.length;
    expect(await ws.gmailMarkRead("t1", ["m2", "m1"], false)).toMatchObject({ thread_id: "t1", read: false });
    const unread = g.calls.slice(before).filter((c) => c.method === "POST");
    expect(unread.map((c) => c.url.pathname)).toEqual([`${GM}/messages/m2/modify`, `${GM}/messages/m1/modify`]);
    expect(unread.map((c) => c.body)).toEqual([{ addLabelIds: ["UNREAD"] }, { addLabelIds: ["UNREAD"] }]);
  });

  it("archives a thread by removing INBOX and trashes it via threads.trash, leaving other labels alone", async () => {
    const g = google({ ...search("m1", "m2"), [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] }, [`POST ${GM}/threads/t1/modify`]: {}, [`POST ${GM}/threads/t1/trash`]: {} });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailArchive("t1", ["m1", "m2"])).toMatchObject({ thread_id: "t1", archived: true });
    expect(g.calls.at(-1)!.url.pathname).toBe(`${GM}/threads/t1/modify`);
    expect(g.calls.at(-1)!.body).toEqual({ removeLabelIds: ["INBOX"] });

    expect(await ws.gmailTrash("t1", ["m2", "m1"], "trash")).toMatchObject({ thread_id: "t1", trashed: true, mode: "trash" });
    expect(g.calls.at(-1)!.url.pathname).toBe(`${GM}/threads/t1/trash`);
    expect(g.calls.at(-1)!.method).toBe("POST");
    expect(g.calls.at(-1)!.body).toBeUndefined();
  });

  it("restores a trashed thread by removing TRASH and adding INBOX in one threads.modify, leaving other labels alone", async () => {
    const g = google({ ...search("m1", "m2"), [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] }, [`POST ${GM}/threads/t1/modify`]: {}, [`POST ${GM}/threads/t1/untrash`]: {} });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailUntrash("t1", ["m2", "m1"])).toMatchObject({ thread_id: "t1", untrashed: true });
    const call = g.calls.at(-1)!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe(`${GM}/threads/t1/modify`);
    expect(call.body).toEqual({ removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
    // Both labels are set in the one reviewed call: Gmail's untrash alone would not restore INBOX.
    expect(g.calls.some((c) => c.url.pathname === `${GM}/threads/t1/untrash`)).toBe(false);
  });

  it("puts an archived thread back in the Inbox with an INBOX-only modify on each reviewed message, and reads the labels back", async () => {
    let modified = false;
    const g = google({ ...search("m1", "m2") });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method, url });
        return Response.json({ id: "t1", messages: [{ id: "m1" }, { id: "m2" }] });
      }
      if (url.pathname === `${GM}/messages/m1/modify` || url.pathname === `${GM}/messages/m2/modify`) {
        g.calls.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}) });
        modified = true;
        return Response.json({});
      }
      // The read-back reads each reviewed message's own labels: only after the modify does one carry INBOX.
      if (url.pathname === `${GM}/messages/m1` || url.pathname === `${GM}/messages/m2`) {
        g.calls.push({ method, url });
        return Response.json({ id: url.pathname.split("/").at(-1), threadId: "t1", labelIds: modified ? ["INBOX", "SENT"] : ["SENT"] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    expect(await ws.gmailRestoreToInbox("t1", ["m2", "m1"])).toMatchObject({ thread_id: "t1", restored: true });

    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url.pathname)).toEqual([`${GM}/messages/m2/modify`, `${GM}/messages/m1/modify`]);
    // Adds INBOX only to each reviewed message: TRASH, UNREAD and every other label stay as they are. No threads.modify, which
    // Gmail accepts on an archived thread without moving it.
    expect(writes.map((c) => c.body)).toEqual([{ addLabelIds: ["INBOX"] }, { addLabelIds: ["INBOX"] }]);
    expect(g.calls.some((c) => c.url.pathname === `${GM}/threads/t1/modify`)).toBe(false);
    const readBack = g.calls.filter((c) => c.method === "GET" && c.url.pathname.startsWith(`${GM}/messages/m`)).map((c) => c.url.pathname);
    expect(readBack).toEqual([`${GM}/messages/m2`, `${GM}/messages/m1`]);
    expect(g.calls.filter((c) => c.method === "GET" && c.url.pathname.startsWith(`${GM}/messages/m`)).every((c) => c.url.searchParams.get("format") === "metadata")).toBe(true);
  });

  it("fails when the read-back shows the modify did not put INBOX back, rather than report a restore", async () => {
    // Gmail answers a modify with 200 while leaving an archived thread archived; the read-back is what decides.
    const g = google({
      ...search("m1", "m2"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] },
      [`POST ${GM}/messages/m1/modify`]: {},
      [`POST ${GM}/messages/m2/modify`]: {},
    });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      // Every reviewed message reads back without INBOX: the thread is still archived.
      if (url.pathname === `${GM}/messages/m1` || url.pathname === `${GM}/messages/m2`) {
        g.calls.push({ method: init?.method ?? "GET", url });
        return Response.json({ id: url.pathname.split("/").at(-1), threadId: "t1", labelIds: ["SENT"] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    await expect(ws.gmailRestoreToInbox("t1", ["m1", "m2"])).rejects.toThrow(/did not put the thread back in the Inbox/);
    expect(g.calls.some((c) => c.method === "POST")).toBe(true);
  });

  it("restores the messages the caller read even when the thread gained a reply since", async () => {
    // The reply cannot lose content to a restore, and only the read ids are written, so it stays as it is.
    const g = google({
      ...search("m1", "m2"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] },
      [`GET ${GM}/messages/m1`]: { id: "m1", threadId: "t1", labelIds: ["INBOX", "SENT"] },
      [`POST ${GM}/messages/m1/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailRestoreToInbox("t1", ["m1"])).toMatchObject({ thread_id: "t1", restored: true });
    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url.pathname)).toEqual([`${GM}/messages/m1/modify`]);
    expect(g.calls.some((c) => c.url.pathname === `${GM}/messages/m2/modify`)).toBe(false);
  });

  it("restores a thread that lost a message since it was read", async () => {
    // A message purged from Trash after the read no longer blocks the restore of the ones the caller read.
    let modified = false;
    const g = google({ ...search("m1", "m2") });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.pathname === `${GM}/threads/t1`) {
        g.calls.push({ method, url });
        return Response.json({ id: "t1", messages: [{ id: "m1" }] });
      }
      if (url.pathname === `${GM}/messages/m1/modify`) {
        g.calls.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}) });
        modified = true;
        return Response.json({});
      }
      if (url.pathname === `${GM}/messages/m1`) {
        g.calls.push({ method, url });
        return Response.json({ id: "m1", threadId: "t1", labelIds: modified ? ["INBOX", "SENT"] : ["SENT"] });
      }
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    expect(await ws.gmailRestoreToInbox("t1", ["m1", "m2"])).toMatchObject({ thread_id: "t1", restored: true });
    // Both read ids are tried; the gone m2 answers 404 and is skipped, and m1's own INBOX read-back is what proves the restore.
    const writes = g.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url.pathname)).toEqual([`${GM}/messages/m1/modify`, `${GM}/messages/m2/modify`]);
    expect(writes.map((c) => c.body)).toEqual([{ addLabelIds: ["INBOX"] }, { addLabelIds: ["INBOX"] }]);
    expect(g.calls.some((c) => c.url.pathname === `${GM}/threads/t1/modify`)).toBe(false);
  });

  it("restores a batch of threads in one call, reporting the one that lost a message and answering the already-restored ones", async () => {
    // Three threads read by the owner: t2 lost the m9 the caller read. Every entry is guarded before the first write, so
    // the stale read refuses the whole batch with nothing written; a repeat with only the intact threads restores both in
    // one batchModify, and is idempotent (the already-restored ones answer success with no second write).
    const live: Record<string, string[]> = { t1: ["m1"], t2: ["m2"], t3: ["m4"] };
    const labels: Record<string, string[]> = { m1: ["TRASH"], m2: ["TRASH"], m4: ["TRASH"] };
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.pathname === `${GM}/messages` && method === "GET") {
        const thread = String(url.searchParams.get("q") ?? "").replace(/^thread:/, "");
        return Response.json({ messages: (live[thread] ?? []).map((id) => ({ id, threadId: thread })) });
      }
      const thread = /^\/gmail\/v1\/users\/me\/threads\/(t\d)$/.exec(url.pathname)?.[1];
      if (thread && method === "GET") return Response.json({ id: thread, messages: (live[thread] ?? []).map((id) => ({ id })) });
      if (url.pathname === `${GM}/messages/batchModify` && method === "POST") {
        for (const id of (JSON.parse(String(init?.body)) as { ids: string[] }).ids) labels[id] = ["INBOX"] as string[];
        return Response.json({});
      }
      const one = /^\/gmail\/v1\/users\/me\/messages\/(m\d)$/.exec(url.pathname)?.[1];
      if (one && method === "GET") return Response.json({ id: one, labelIds: labels[one] ?? [] });
      return new Response("no route", { status: 404 });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    const whole = await ws.gmailUntrashBatch([{ thread_id: "t1", message_ids: ["m1"] }, { thread_id: "t2", message_ids: ["m2", "m9"] }, { thread_id: "t3", message_ids: ["m4"] }]);
    expect(whole).toMatchObject({ untrashed: [] });
    expect(whole.failed.map((f) => f.thread_id).sort()).toEqual(["t1", "t2", "t3"]);
    expect(whole.failed.find((f) => f.thread_id === "t2")?.reason).toMatch(/thread changed since you read it/);
    // Nothing was written: the guard runs before the first write, so a stale thread never half-applies the batch.
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);

    // The intact threads now restore in one batchModify over their ids, never one messages.modify per message.
    expect(await ws.gmailUntrashBatch([{ thread_id: "t1", message_ids: ["m1"] }, { thread_id: "t3", message_ids: ["m4"] }])).toMatchObject({ untrashed: ["t1", "t3"], failed: [] });
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.path)).toEqual([`${GM}/messages/batchModify`]);
    expect(posts[0]!.body).toEqual({ ids: ["m1", "m4"], removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  });

  it("bounds a large batch: one batchModify per chunk of whole threads, never one messages.modify per message", async () => {
    // 60 threads of 20 messages: 1,200 ids, past Gmail's 1,000-id batchModify limit, so the write splits into chunks of
    // whole threads (500 ids each). No thread is split, and no per-message modify is sent.
    const threads = Array.from({ length: 60 }, (_, i) => ({ thread_id: `t${i}`, message_ids: Array.from({ length: 20 }, (_, j) => `m${i}-${j}`) }));
    const live = new Map(threads.map((t) => [t.thread_id, t.message_ids]));
    const labels = new Map<string, string[]>(threads.flatMap((t) => t.message_ids.map((id) => [id, ["TRASH"] as string[]] as const)));
    const posts: { path: string; body: { ids: string[] } }[] = [];
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if (url.pathname === `${GM}/messages` && method === "GET") {
        const thread = String(url.searchParams.get("q") ?? "").replace(/^thread:/, "");
        return Response.json({ messages: (live.get(thread) ?? []).map((id) => ({ id, threadId: thread })) });
      }
      const thread = /^\/gmail\/v1\/users\/me\/threads\/(t\d+)$/.exec(url.pathname)?.[1];
      if (thread && method === "GET") return Response.json({ id: thread, messages: (live.get(thread) ?? []).map((id) => ({ id })) });
      if (url.pathname === `${GM}/messages/batchModify` && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { ids: string[] };
        posts.push({ path: url.pathname, body });
        for (const id of body.ids) labels.set(id, ["INBOX"]);
        return Response.json({});
      }
      const one = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname)?.[1];
      if (one && method === "GET") return Response.json({ id: one, labelIds: labels.get(one) ?? [] });
      return new Response("no route", { status: 404 });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    expect(await ws.gmailUntrashBatch(threads)).toMatchObject({ untrashed: threads.map((t) => t.thread_id), failed: [] });
    // 1,200 ids in 500-id chunks of whole threads: 3 writes, each under Gmail's 1,000-id limit and no thread split.
    expect(posts.length).toBe(3);
    expect(posts.every((p) => p.body.ids.length <= 1000)).toBe(true);
    expect(posts.flatMap((p) => p.body.ids)).toEqual(threads.flatMap((t) => t.message_ids));
    expect(posts.some((p) => p.path !== `${GM}/messages/batchModify`)).toBe(false);
  });

  it("restores a batch of archived threads in one call, with one result", async () => {
    const live: Record<string, string[]> = { t1: ["m1"], t2: ["m2"], t3: ["m4"] };
    const labels: Record<string, string[]> = { m1: ["SENT"], m2: ["SENT"], m4: ["SENT"] };
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if (url.pathname === `${GM}/messages` && method === "GET") {
        const thread = String(url.searchParams.get("q") ?? "").replace(/^thread:/, "");
        return Response.json({ messages: (live[thread] ?? []).map((id) => ({ id, threadId: thread })) });
      }
      const thread = /^\/gmail\/v1\/users\/me\/threads\/(t\d)$/.exec(url.pathname)?.[1];
      if (thread && method === "GET") return Response.json({ id: thread, messages: (live[thread] ?? []).map((id) => ({ id })) });
      if (url.pathname === `${GM}/messages/batchModify` && method === "POST") {
        for (const id of (JSON.parse(String(init?.body)) as { ids: string[] }).ids) labels[id] = ["INBOX"] as string[];
        return Response.json({});
      }
      const one = /^\/gmail\/v1\/users\/me\/messages\/(m\d)$/.exec(url.pathname)?.[1];
      if (one && method === "GET") return Response.json({ id: one, labelIds: labels[one] ?? [] });
      return new Response("no route", { status: 404 });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);

    // t2 lost a message the caller read: the whole batch is refused with nothing written, never half-restored.
    const whole = await ws.gmailRestoreToInboxBatch([{ thread_id: "t1", message_ids: ["m1"] }, { thread_id: "t2", message_ids: ["m2", "m9"] }, { thread_id: "t3", message_ids: ["m4"] }]);
    expect(whole).toMatchObject({ restored: [] });
    expect(whole.failed.map((f) => f.thread_id).sort()).toEqual(["t1", "t2", "t3"]);
    expect(whole.failed.find((f) => f.thread_id === "t2")?.reason).toMatch(/thread changed since you read it/);
  });

  it("refuses a restore when an id the caller read is gone from both id sources", async () => {
    const g = google({
      ...search("m1"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] },
      [`POST ${GM}/messages/m1/modify`]: {},
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await expect(ws.gmailRestoreToInbox("t1", ["m1", "m2"])).rejects.toThrow(/thread changed since you read it/);
    expect(g.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("permanently deletes exactly the reviewed messages, never the thread, and trash stays the default", async () => {
    const routes = {
      ...search("m1", "m2"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] },
      [`POST ${GM}/threads/t1/trash`]: {},
      [`DELETE ${GM}/messages/m1`]: null,
      [`DELETE ${GM}/messages/m2`]: null,
    };
    const g = google(routes);
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.gmailTrash("t1", ["m2", "m1"], "permanent")).toMatchObject({ thread_id: "t1", trashed: true, mode: "permanent", deleted: ["m2", "m1"] });
    const deletes = g.calls.filter((c) => c.method === "DELETE");
    expect(deletes.map((c) => c.url.pathname)).toEqual([`${GM}/messages/m2`, `${GM}/messages/m1`]);
    expect(g.calls.some((c) => c.method === "DELETE" && c.url.pathname === `${GM}/threads/t1`)).toBe(false);
    expect(g.calls.some((c) => c.url.pathname.endsWith("/trash"))).toBe(false);

    expect(await ws.gmailTrash("t1", ["m1", "m2"])).toMatchObject({ thread_id: "t1", mode: "trash" });
    expect(g.calls.at(-1)!.method).toBe("POST");
    expect(g.calls.at(-1)!.url.pathname).toBe(`${GM}/threads/t1/trash`);
    expect(g.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });

  it("counts an already deleted message (404) as deleted, and stops naming what it deleted when a real error hits", async () => {
    // m2 is gone already (no route: the stub answers 404, as Gmail does for a deleted id).
    const gone = google({ ...search("m1", "m2"), [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] }, [`DELETE ${GM}/messages/m1`]: null });
    const wsGone = new MultiWorkspace(creds(), "primary", gone.impl);
    expect(await wsGone.gmailTrash("t1", ["m1", "m2"], "permanent")).toMatchObject({ mode: "permanent", deleted: ["m1", "m2"] });

    // m2 answers 500: the loop stops there and reports m1 as deleted, never claiming the rest went.
    const failing = google({ ...search("m1", "m2", "m3"), [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] }, [`DELETE ${GM}/messages/m1`]: null });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      if (init?.method === "DELETE" && new URL(String(input)).pathname === `${GM}/messages/m2`) return new Response("boom", { status: 500 });
      return failing.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);
    const err = await ws.gmailTrash("t1", ["m1", "m2", "m3"], "permanent").catch((e) => e);
    expect(String(err.message)).toContain("stopped after deleting m1");
    expect(failing.calls.filter((c) => c.method === "DELETE").map((c) => c.url.pathname)).toEqual([`${GM}/messages/m1`]);
  });

  it("keeps a dead sign-in's reconnect answer when it stops a partial permanent delete", async () => {
    const g = google({ ...search("m1", "m2"), [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }, { id: "m2" }] }, [`DELETE ${GM}/messages/m1`]: null });
    const impl = (async (input: string | URL, init?: RequestInit) => {
      if (init?.method === "DELETE" && new URL(String(input)).pathname === `${GM}/messages/m2`) return new Response("unauthorized", { status: 401 });
      return g.impl(input as string, init);
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", impl);
    const err = await ws.gmailTrash("t1", ["m1", "m2"], "permanent").catch((e) => e);
    expect(readNeed(toolFailure(err))).toMatchObject({ cause: "expired" });
    expect(String(err.message)).toContain("stopped after deleting m1");
  });

  it("refuses a permanent delete naming a message outside the thread before deleting anything", async () => {
    const g = google({
      ...search("m1"),
      [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] },
      [`GET ${GM}/messages/m2`]: { id: "m2", threadId: "t2" },
      [`DELETE ${GM}/messages/m1`]: null,
      [`DELETE ${GM}/messages/m2`]: null,
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await expect(ws.gmailTrash("t1", ["m1", "m2"], "permanent")).rejects.toThrow(/message m2 is not in thread t1/);
    expect(g.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("asks for a reconnect instead of a Google 403 when permanent delete runs on an account connected before the full-access scope", async () => {
    const legacy = join(mkdtempSync(join(tmpdir(), "gw-")), "creds.json");
    // gmail.modify alone (an account connected before mail.google.com was asked for): trash works, permanent deletion does not.
    writeFileSync(legacy, JSON.stringify({ client_id: "cid", primary: "me@work.com", accounts: { "me@work.com": { refresh_token: "r1", scopes: SCOPES.filter((s) => s !== "https://mail.google.com/") } } }));
    const g = google({ ...search("m1"), [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] }, [`POST ${GM}/threads/t1/trash`]: {}, [`DELETE ${GM}/messages/m1`]: null });
    const ws = new MultiWorkspace(legacy, "primary", g.impl);

    const err = await ws.gmailTrash("t1", ["m1"], "permanent").catch((e) => e);
    expect(readNeed(toolFailure(err))).toMatchObject({ cause: "scope", scope: "mail.google.com", account: "me@work.com" });
    expect(String(err.message)).toContain("permanent Gmail deletion");
    expect(g.calls.some((c) => c.method === "DELETE")).toBe(false);

    expect(await ws.gmailTrash("t1", ["m1"], "trash")).toMatchObject({ thread_id: "t1", mode: "trash" });
    expect(g.calls.at(-1)!.method).toBe("POST");
    expect(g.calls.at(-1)!.url.pathname).toBe(`${GM}/threads/t1/trash`);
  });

  it("treats full Gmail access as covering the ordinary Gmail writes, so granular consent without gmail.modify still trashes and marks read", async () => {
    const granular = join(mkdtempSync(join(tmpdir(), "gw-")), "creds.json");
    writeFileSync(granular, JSON.stringify({ client_id: "cid", primary: "me@work.com", accounts: { "me@work.com": { refresh_token: "r1", scopes: ["https://mail.google.com/"] } } }));
    const g = google({ ...search("m1"), [`GET ${GM}/threads/t1`]: { messages: [{ id: "m1" }] }, [`POST ${GM}/messages/m1/modify`]: {}, [`POST ${GM}/threads/t1/trash`]: {}, [`DELETE ${GM}/messages/m1`]: null });
    const ws = new MultiWorkspace(granular, "primary", g.impl);

    expect(await ws.gmailMarkRead("t1", ["m1"], true)).toMatchObject({ thread_id: "t1", read: true });
    expect(await ws.gmailTrash("t1", ["m1"], "trash")).toMatchObject({ thread_id: "t1", mode: "trash" });
    expect(await ws.gmailTrash("t1", ["m1"], "permanent")).toMatchObject({ thread_id: "t1", mode: "permanent", deleted: ["m1"] });
    expect(g.calls.at(-1)!.method).toBe("DELETE");
    expect(g.calls.at(-1)!.url.pathname).toBe(`${GM}/messages/m1`);
  });

  it("refuses a mark-read, archive or trash when the thread gained a message after it was read", async () => {
    const grown = { messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] };
    const g = google({ ...search("m1", "m2", "m3"), [`GET ${GM}/threads/t1`]: grown, [`POST ${GM}/threads/t1/modify`]: {}, [`POST ${GM}/threads/t1/trash`]: {}, [`DELETE ${GM}/messages/m1`]: null });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    await expect(ws.gmailMarkRead("t1", ["m1"], true)).rejects.toThrow(/thread changed since you read it/);
    await expect(ws.gmailArchive("t1", ["m1"])).rejects.toThrow(/thread changed since you read it/);
    await expect(ws.gmailTrash("t1", ["m1"], "trash")).rejects.toThrow(/thread changed since you read it/);
    await expect(ws.gmailTrash("t1", ["m1"], "permanent")).rejects.toThrow(/thread gained a message since you read it/);
    expect(g.calls.some((c) => c.method === "POST" || c.method === "DELETE")).toBe(false);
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

    const flat = { indentStart: { unit: "PT" }, indentFirstLine: { unit: "PT" } };
    const style = (startIndex: number, endIndex: number, namedStyleType: string, bullet = false) => ({ updateParagraphStyle: { range: { startIndex, endIndex, tabId: "t.0" }, paragraphStyle: { namedStyleType, ...(bullet ? {} : flat) }, fields: bullet ? "namedStyleType" : "namedStyleType,indentStart,indentFirstLine" } });
    const unbullet = (startIndex: number, endIndex: number) => ({ deleteParagraphBullets: { range: { startIndex, endIndex, tabId: "t.0" } } });
    const withBody = { documentId: "D1", revisionId: "R1", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content: [{ startIndex: 1, paragraph: { elements: [{ textRun: { content: "Top\n" } }] } }, { startIndex: 5, paragraph: { elements: [{ textRun: { content: "Next\n" } }] } }] } } }] };
    const g2 = google({ "GET /v1/documents/D1": withBody, "POST /v1/documents/D1:batchUpdate": { replies: [{}] } });
    const ws2 = new MultiWorkspace(creds(), "primary", g2.impl);
    const out = await ws2.docsWrite({ op: "insert_section", document: "D1", index: 5, revision_id: "R1", blocks: [{ text: "Hi", namedStyle: "HEADING_2" }, { text: "", bullet: true }, { text: "b", bullet: true }, { text: "end" }] });
    expect(out).toMatchObject({ inserted_range: { start_index: 5, end_index: 15 } });
    expect(g2.calls.at(-1)!.body).toEqual({
      requests: [
        { insertText: { location: { index: 5, tabId: "t.0" }, text: "Hi\n\nb\nend\n" } },
        unbullet(5, 8),
        unbullet(11, 15),
        style(5, 8, "HEADING_2"),
        style(8, 9, "NORMAL_TEXT", true),
        style(9, 11, "NORMAL_TEXT", true),
        style(11, 15, "NORMAL_TEXT"),
        { createParagraphBullets: { range: { startIndex: 8, endIndex: 11, tabId: "t.0" }, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } },
      ],
      writeControl: { requiredRevisionId: "R1" },
    });
    // An explicit NORMAL is the same Google enum value as no style.
    await ws2.docsWrite({ op: "insert_section", document: "D1", index: 1, revision_id: "R1", blocks: [{ text: "Plain", namedStyle: "NORMAL" }] });
    expect(g2.calls.at(-1)!.body).toMatchObject({ requests: [{}, {}, { updateParagraphStyle: { paragraphStyle: { namedStyleType: "NORMAL_TEXT" } } }] });
    await expect(ws2.docsWrite({ op: "insert_section", document: "D1", index: 3, revision_id: "R1", blocks: [{ text: "x" }] })).rejects.toThrow(/not the start of a paragraph.*: 1, 5$/);
    await expect(ws2.docsWrite({ op: "insert_section", document: "D1", index: 1, revision_id: "R1", blocks: [{ text: "a\nb" }] })).rejects.toThrow(/one line/);
    // A character Docs strips on insert is refused before any range is computed, not just the ones the earlier check named.
    for (const text of ["a\rb", "a\u0001b", "a\u001fb", "a\uE000b"]) {
      await expect(ws2.docsWrite({ op: "insert_section", document: "D1", index: 1, revision_id: "R1", blocks: [{ text }] })).rejects.toThrow(/control characters/);
    }
    // The offset belongs to the revision it was read from: a document that moved on is refused instead of landing elsewhere.
    const moved = { ...withBody, revisionId: "R2" };
    const g3 = google({ "GET /v1/documents/D1": moved, "POST /v1/documents/D1:batchUpdate": { replies: [{}] } });
    const ws3 = new MultiWorkspace(creds(), "primary", g3.impl);
    await expect(ws3.docsWrite({ op: "insert_section", document: "D1", index: 5, revision_id: "R1", blocks: [{ text: "x" }] })).rejects.toThrow(/changed since revision R1 \(now R2\)/);
    expect(g3.calls.filter((c) => c.method === "POST")).toEqual([]);

    await expect(ws.docsWrite({ op: "append", document: "D2", text: "x" })).rejects.toThrow(/2 tabs: pass tab_id/);
    await expect(ws.docsWrite({ op: "append", document: "D2", text: "x", tab_id: "nope" })).rejects.toThrow(/no tab "nope"/);
    await ws.docsWrite({ op: "append", document: "https://docs.google.com/document/d/D2/edit?tab=t.1", text: "x" });
    expect(JSON.stringify(g.calls.at(-1)!.body)).toContain('"tabId":"t.1"');
  });

  it("docs batch_update: posts Google's requests as they are, with writeControl.writeMode only when given, and answers the suggestion ids", async () => {
    const reply = { replies: [{ insertText: {} }], suggestionResponses: { createdSuggestionIds: { s1: true } }, commentUpdateState: "comment_update_state" };
    const g = google({ "POST /v1/documents/D1:batchUpdate": reply });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const requests = [{ insertText: { text: "x", location: { index: 1 } } }];

    const out = await ws.docsWrite({ op: "batch_update", document: "https://docs.google.com/document/d/D1/edit", requests, write_mode: "SUGGEST" });
    expect(out).toMatchObject({ id: "D1", url: "https://docs.google.com/document/d/D1/edit", replies: reply.replies, suggestion_responses: reply.suggestionResponses, comment_update_state: "comment_update_state" });
    expect(g.calls.at(-1)!.url.pathname).toBe("/v1/documents/D1:batchUpdate");
    expect(g.calls.at(-1)!.body).toEqual({ requests, writeControl: { writeMode: "SUGGEST" } });
    // No tab pre-read: the batch update is the only call.
    expect(g.calls.filter((c) => c.method === "GET")).toEqual([]);

    // Without write_mode the body carries no writeControl: Google edits directly.
    await ws.docsWrite({ op: "batch_update", document: "D1", requests });
    expect(g.calls.at(-1)!.body).toEqual({ requests });

    // A revision from docs_read binds the write to it, alongside the write mode.
    await ws.docsWrite({ op: "batch_update", document: "D1", requests, write_mode: "SUGGEST", revision_id: "R7" });
    expect(g.calls.at(-1)!.body).toEqual({ requests, writeControl: { writeMode: "SUGGEST", requiredRevisionId: "R7" } });
  });

  it("docs batch_update keeps the URL's tab: every request must name it (tabId or tabsCriteria), one that does not is refused", async () => {
    const g = google({ "POST /v1/documents/D2:batchUpdate": { replies: [{}] } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const url = "https://docs.google.com/document/d/D2/edit?tab=t.1";

    await expect(ws.docsWrite({ op: "batch_update", document: url, requests: [{ deleteContentRange: { range: { startIndex: 1, endIndex: 4 } } }] })).rejects.toThrow(/request 1 of 1 does not carry it/);
    expect(g.calls.filter((c) => c.method === "POST")).toEqual([]);

    // One request naming the tab is not enough for the batch: the second would land in the first tab.
    await expect(ws.docsWrite({ op: "batch_update", document: url, requests: [{ insertText: { text: "x", location: { index: 1, tabId: "t.1" } } }, { deleteContentRange: { range: { startIndex: 2, endIndex: 3 } } }] })).rejects.toThrow(/request 2 of 2 does not carry it/);
    expect(g.calls.filter((c) => c.method === "POST")).toEqual([]);

    // replaceAllText targets a tab with tabsCriteria.tabIds; every request naming the tab is sent as given.
    const requests = [{ insertText: { text: "x", location: { index: 1, tabId: "t.1" } } }, { replaceAllText: { replaceText: "y", containsText: { text: "a" }, tabsCriteria: { tabIds: ["t.1"] } } }];
    await ws.docsWrite({ op: "batch_update", document: url, requests });
    expect(g.calls.at(-1)!.body).toEqual({ requests });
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

  it("sheets create with tabs sends every title in one spreadsheets.create, values land in the first, and the titles come back", async () => {
    const g = google({ "POST /v4/spreadsheets": { spreadsheetId: "S2", sheets: [{ properties: { title: "Alpha" } }, { properties: { title: "Beta" } }] }, "PUT /v4/spreadsheets/S2/values/'Alpha'!A1%3AB1": { updatedRange: "Alpha!A1:B1" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const made = await ws.sheetsWrite({ op: "create", title: "Teams", tabs: ["Alpha", "Beta"], values: [["a", "b"]] });

    const posts = g.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url.pathname).toBe("/v4/spreadsheets");
    expect(posts[0]!.body).toEqual({ properties: { title: "Teams" }, sheets: [{ properties: { title: "Alpha" } }, { properties: { title: "Beta" } }] });
    expect(made).toMatchObject({ id: "S2", tabs: ["Alpha", "Beta"], updated_range: "Alpha!A1:B1" });
    const fill = g.calls.filter((c) => c.method === "PUT");
    expect(fill).toHaveLength(1);
    expect(fill[0]!.url.searchParams.get("valueInputOption")).toBe("RAW");

    g.calls.length = 0;
    await ws.sheetsWrite({ op: "create", title: "Empty", tabs: ["One", "Two"] });
    expect(g.calls.map((c) => c.method)).toEqual(["POST"]);
    expect(g.calls[0]!.body).toEqual({ properties: { title: "Empty" }, sheets: [{ properties: { title: "One" } }, { properties: { title: "Two" } }] });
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

  it("sheets_share grants one Drive permission per email, quietly and with shared-drive support, and answers each", async () => {
    const g = google({ "POST /drive/v3/files/S1/permissions": { id: "p1", role: "writer" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    const out = await ws.sheetsShare({ file: "https://docs.google.com/spreadsheets/d/S1/edit", role: "writer", type: "user", emails: ["dana@example.com", "lee@example.com"] });

    expect(out).toMatchObject({ id: "S1", url: "https://drive.google.com/file/d/S1/view", permissions: [{ email: "dana@example.com", role: "writer", permission_id: "p1" }, { email: "lee@example.com", role: "writer", permission_id: "p1" }] });
    expect(g.calls).toHaveLength(2);
    for (const c of g.calls) {
      expect(c.method).toBe("POST");
      expect(c.url.pathname).toBe("/drive/v3/files/S1/permissions");
      expect(c.url.searchParams.get("sendNotificationEmail")).toBe("false");
      expect(c.url.searchParams.get("supportsAllDrives")).toBe("true");
    }
    expect(g.calls[0]!.body).toEqual({ role: "writer", type: "user", emailAddress: "dana@example.com" });
    expect(g.calls[1]!.body).toEqual({ role: "writer", type: "user", emailAddress: "lee@example.com" });

    g.calls.length = 0;
    await ws.sheetsShare({ file: "S1", role: "reader", type: "domain", domain: "example.com" });
    expect(g.calls[0]!.body).toEqual({ role: "reader", type: "domain", domain: "example.com" });
    // Drive refuses sendNotificationEmail on a domain or anyone permission: it is sent for user and group only.
    expect(g.calls[0]!.url.searchParams.get("sendNotificationEmail")).toBeNull();
    expect(g.calls[0]!.url.searchParams.get("supportsAllDrives")).toBe("true");
  });

  it("sheets_share reports a grant that landed before a later one failed, so the caller can undo it", async () => {
    let posts = 0;
    const half = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      posts += 1;
      if (posts === 1) return Response.json({ id: "p1", role: "writer" });
      return Response.json({ error: { message: "Quota exceeded" } }, { status: 429 });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", half);

    const err = await ws.sheetsShare({ file: "S1", role: "writer", type: "user", emails: ["dana@example.com", "lee@example.com"] }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain("Quota exceeded");
    expect(String(err.message)).toContain("dana@example.com");
    expect(String(err.message)).not.toContain("lee@example.com");
    // The answer an agent sees is cut at 300 characters: the grant that landed has to survive that cut, not just the raw message.
    const seen = JSON.parse((toolFailure(err).content[0] as { text: string }).text).detail as string;
    expect(seen.length).toBeLessThanOrEqual(300);
    expect(seen).toContain("dana@example.com");
  });

  it("sheets_share says a grant cut off before Google answered may have landed, never that nothing was shared", async () => {
    const cut = (async (input: string | URL, init?: RequestInit) => {
      if (new URL(String(input)).hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      if ((init?.method ?? "GET") === "POST") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      return Response.json({});
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", cut);
    const err = await ws.sheetsShare({ file: "S1", role: "writer", type: "user", emails: ["dana@example.com"] }).catch((e) => e);
    expect(String(err.message)).toContain("dana@example.com may have landed");
    expect(String(err.message)).not.toContain("Nothing was shared");
  });

  it("sheets_share keeps a refused sign-in's reconnect answer, with whatever landed named in it", async () => {
    let posts = 0;
    const dead = (async (input: string | URL) => {
      if (new URL(String(input)).hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      posts += 1;
      if (posts === 1) return Response.json({ id: "p1", role: "reader" });
      return Response.json({ error: { message: "invalid_grant", status: "UNAUTHENTICATED" } }, { status: 401 });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", dead);

    const err = await ws.sheetsShare({ file: "S1", role: "reader", type: "user", emails: ["dana@example.com", "lee@example.com"] }).catch((e) => e);
    expect(readNeed(toolFailure(err))).toMatchObject({ cause: "expired" });
    expect(String(err.message)).toContain("dana@example.com");
  });

  it("sheets_share on a file the app did not create answers Google's refusal in words, not a crash", async () => {
    const deny = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ error: { message: "The user does not have sufficient permissions for this file." } }, { status: 403 });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds(), "primary", deny);

    const err = await ws.sheetsShare({ file: "S9", role: "reader", type: "user", emails: ["dana@example.com"] }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/drive\.file/);
    expect(String(err.message)).toContain("S9");
    expect(toolFailure(err)).toMatchObject({ isError: true });
    expect(JSON.parse((toolFailure(err).content[0] as { text: string }).text).error).toBe("google_api_error");
  });

  it("sheets_share removes a member's permission by role none (or op remove), listing permissions first", async () => {
    const g = google({
      "GET /drive/v3/files/S1/permissions": { permissions: [{ id: "owner", type: "user", role: "owner", emailAddress: "me@work.com" }, { id: "p1", type: "user", role: "writer", emailAddress: "Dana@Example.com" }, { id: "p2", type: "domain", role: "reader", domain: "example.com" }] },
      "DELETE /drive/v3/files/S1/permissions/p1": null,
      "DELETE /drive/v3/files/S1/permissions/p2": null,
    });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.sheetsShare({ file: "S1", role: "none", type: "user", emails: ["dana@example.com", "gone@example.com"] })).toMatchObject({ removed: [{ email: "Dana@Example.com", role: "writer", permission_id: "p1" }], not_found: ["gone@example.com"] });
    expect(g.calls[0]!.method).toBe("GET");
    expect(g.calls[0]!.url.pathname).toBe("/drive/v3/files/S1/permissions");
    expect(g.calls[0]!.url.searchParams.get("fields")).toBe("nextPageToken,permissions(id,emailAddress,role,type,domain)");
    expect(g.calls.at(-1)).toMatchObject({ method: "DELETE" });
    expect(g.calls.at(-1)!.url.pathname).toBe("/drive/v3/files/S1/permissions/p1");

    g.calls.length = 0;
    expect(await ws.sheetsShare({ file: "S1", op: "remove", type: "domain", domain: "EXAMPLE.com" })).toMatchObject({ removed: [{ domain: "example.com", permission_id: "p2" }] });
    expect(g.calls.at(-1)!.url.pathname).toBe("/drive/v3/files/S1/permissions/p2");
  });

  it("an account signed in before these scopes answers needs_owner scope naming the capability, without calling Google", async () => {
    const g = google({});
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const err = await ws.docsWrite({ op: "create", title: "x", markdown: "x" }, "me@side.io").catch((e) => e);
    expect(readNeed(toolFailure(err))).toMatchObject({ cause: "scope", scope: "drive.file", account: "me@side.io" });
    expect(String(err.message)).toContain("creating and sharing Google files");
    const err2 = await ws.sheetsWrite({ op: "create", title: "x" }, "me@side.io").catch((e) => e);
    expect(readNeed(toolFailure(err2))).toMatchObject({ cause: "scope", scope: "spreadsheets" });
    const err3 = await ws.driveCreateFile({ name: "x", content: "QQ==", mime_type: DOCX }, "me@side.io").catch((e) => e);
    expect(readNeed(toolFailure(err3))).toMatchObject({ cause: "scope", scope: "drive.file", account: "me@side.io" });
    expect(String(err2.message)).toContain("writing Google Sheets");
    expect(g.calls).toEqual([]);
  });

  it("drive_create_file uploads the exact bytes, with no charset on the media part, and returns the Doc link", async () => {
    const g = google({ "POST /upload/drive/v3/files": { id: "N1", name: "Notes", webViewLink: "https://docs.google.com/document/d/N1/edit" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    // A Word document's bytes carry NUL, CR/LF and non-UTF-8 sequences; each has to arrive as sent.
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x0d, 0x0a, 0xff, 0xfe, 0x80, 0x0d, 0x0a, 0x00]);

    const out = await ws.driveCreateFile({ name: "Notes.docx", content: bytes.toString("base64"), mime_type: DOCX });

    expect(out).toMatchObject({ id: "N1", name: "Notes", url: "https://docs.google.com/document/d/N1/edit", account: "me@work.com" });
    const up = g.calls.at(-1)!;
    expect(up.url.pathname).toBe("/upload/drive/v3/files");
    expect(up.url.searchParams.get("uploadType")).toBe("multipart");
    expect(up.url.searchParams.get("fields")).toBe("id,name,webViewLink");
    expect(up.url.searchParams.get("supportsAllDrives")).toBe("true");
    const text = up.bytes!.toString("latin1");
    // The media part is the bytes verbatim, after the media headers' CRLFCRLF and before the closing boundary's CRLF.
    const at = text.indexOf(`Content-Type: ${DOCX}\r\n\r\n`) + `Content-Type: ${DOCX}\r\n\r\n`.length;
    expect(at).toBeGreaterThan(0);
    const media = up.bytes!.subarray(Buffer.byteLength(text.slice(0, at)), Buffer.byteLength(text.slice(0, at)) + bytes.length);
    expect(media.equals(bytes)).toBe(true);
    expect(text).toContain("Content-Type: application/json; charset=UTF-8");
    // No charset on the media part (it would corrupt the non-UTF-8 bytes).
    expect(text).not.toContain(`Content-Type: ${DOCX}; charset`);
    // convert defaults true: metadata asks Google's importer for a native Doc, the media part stays the source type.
    expect(text).toContain('"mimeType":"application/vnd.google-apps.document"');
    expect(text).toContain('"name":"Notes.docx"');
    // One boundary, used at the opening of each part and the exact CRLF that closes the body.
    const boundary = /^--([^\r\n]+)\r\n/.exec(text)?.[1];
    expect(boundary).toBeTruthy();
    expect(up.bytes!.subarray(up.bytes!.length - Buffer.byteLength(`\r\n--${boundary}--`)).toString("latin1")).toBe(`\r\n--${boundary}--`);
    expect(text.split(`--${boundary}`).length).toBe(4);
  });

  it("drive_create_file convert=false keeps the source MIME as metadata and media type, and answers the file's own link", async () => {
    const g = google({ "POST /upload/drive/v3/files": { id: "N2", name: "notes.docx", webViewLink: "https://drive.google.com/file/d/N2/view?usp=drivesdk" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const bytes = Buffer.from("PK\u0003\u0004\u0000\u000d\u000a\u00ff", "latin1");

    const out = await ws.driveCreateFile({ name: "notes.docx", content: bytes.toString("base64"), mime_type: DOCX, convert: false, parent_id: "F1" });

    expect(out).toEqual({ id: "N2", name: "notes.docx", url: "https://drive.google.com/file/d/N2/view?usp=drivesdk", account: "me@work.com" });
    const text = g.calls.at(-1)!.bytes!.toString("latin1");
    expect(text).toContain(`"mimeType":"${DOCX}"`);
    expect(text).toContain('"parents":["F1"]');
    expect(text).toContain(`Content-Type: ${DOCX}\r\n\r\n`);
    expect(text).not.toContain('"mimeType":"application/vnd.google-apps.document"');
  });

  it("drive_create_file answers a Drive file link when Google sends no webViewLink", async () => {
    const g = google({ "POST /upload/drive/v3/files": { id: "N3", name: "notes.docx" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);

    expect(await ws.driveCreateFile({ name: "notes.docx", content: "QQ==", mime_type: DOCX, convert: false })).toEqual({
      id: "N3",
      name: "notes.docx",
      url: "https://drive.google.com/file/d/N3/view",
      account: "me@work.com",
    });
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

describe("sheets_share and tabs over MCP", () => {
  it("the tool list carries sheets_share, and its schema refuses a grant whose type has no matching target", async () => {
    const g = google({ "POST /drive/v3/files/S1/permissions": { id: "p1", role: "reader" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    registerWrites(server, <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: (e as Error).message }) }] };
      }
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("sheets_share");

    const ok = JSON.parse(((await client.callTool({ name: "sheets_share", arguments: { file: "S1", role: "reader", type: "user", emails: ["dana@example.com"] } })).content as { text: string }[])[0]!.text);
    expect(ok).toMatchObject({ id: "S1", permissions: [{ email: "dana@example.com", role: "reader" }] });
    expect(g.calls.at(-1)!.body).toEqual({ role: "reader", type: "user", emailAddress: "dana@example.com" });

    const before = g.calls.length;
    for (const args of [
      { file: "S1", role: "reader", type: "user" },
      { file: "S1", role: "reader", type: "domain", domain: "example.com", emails: ["dana@example.com"] },
      { file: "S1", type: "user", emails: ["dana@example.com"] },
      { file: "S1", role: "reader", type: "anyone", domain: "example.com" },
      { file: "S1", role: "reader" },
    ]) {
      const bad = await client.callTool({ name: "sheets_share", arguments: args });
      expect(bad.isError).toBe(true);
    }
    expect(JSON.stringify((await client.callTool({ name: "sheets_share", arguments: { file: "S1", role: "reader", type: "user" } })).content)).toMatch(/emails/);
    expect(g.calls).toHaveLength(before);

    const sheet = await client.callTool({ name: "sheets_write", arguments: { change: { op: "create", title: "x", tabs: ["a", "A"] } } });
    expect(sheet.isError).toBe(true);
    expect(JSON.stringify(sheet.content)).toMatch(/distinct/);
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
    // A line that is not an RFC 5545 kind is refused at the schema, before Google is called.
    const before = g.calls.length;
    expect((await client.callTool({ name: "calendar_update_event", arguments: { id: "series1", recurrence: ["FREQ=MONTHLY"], send_updates: "all" } })).isError).toBe(true);
    expect(g.calls).toHaveLength(before);
  });

  it("lists gmail_archive and gmail_trash as destructive writes, and the two restores, gmail_label and gmail_mark_read as not", async () => {
    const ws = new MultiWorkspace(creds(), "primary", google({}).impl);
    const server = new McpServer({ name: "t", version: "0" });
    registerWrites(server, <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => ({ content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);

    const tools = (await client.listTools()).tools;
    // A single draft is deleted by its own id, destructive like the rest and reviewed first.
    const del = tools.find((t) => t.name === "gmail_draft_delete")!;
    expect(del).toBeDefined();
    expect(del.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect((del.inputSchema.required as string[])).toEqual(["draft_id"]);
    // gmail_send takes the draft id gmail_draft returned; the schema says it consumes that draft.
    const send = tools.find((t) => t.name === "gmail_send")!;
    expect((send.inputSchema.properties as Record<string, unknown>).draft_id).toMatchObject({ type: "string" });
    expect((send.description ?? "")).toContain("removes the draft");
    for (const name of ["gmail_archive", "gmail_trash"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool).toBeDefined();
      expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      // The ids read bind the call: the write refuses a message that is gone (archive and trash, one that arrived), and the kernel answers an identical call within ten minutes with the record it already ran.
      expect((tool.inputSchema.properties as Record<string, unknown>).message_ids).toBeDefined();
      // A retry after a Gmail failure is a call of its own: the optional discriminator the kernel digest includes.
      expect((tool.inputSchema.properties as Record<string, unknown>).retry_of).toBeDefined();
      expect((tool.inputSchema.required as string[]).sort()).toEqual(["message_ids", "thread_id"]);
    }
    // A restore is reversible in one call, so it is a plain write: no review, no retry_of, the ids still bind it, and one
    // call may take a batch of threads.
    for (const name of ["gmail_restore_to_inbox", "gmail_untrash"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool).toBeDefined();
      expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
      expect(tool.description).toContain("Runs at once, with no review");
      expect(tool.description).not.toContain("Reviewed before it runs");
      const properties = tool.inputSchema.properties as Record<string, unknown>;
      expect(properties.message_ids).toBeDefined();
      expect(properties.threads).toBeDefined();
      expect(properties.retry_of).toBeUndefined();
    }
    expect(tools.find((t) => t.name === "gmail_label")!.annotations).toMatchObject({ destructiveHint: false });

    const mark = tools.find((t) => t.name === "gmail_mark_read")!;
    expect(mark).toBeDefined();
    expect(mark.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect((mark.inputSchema.properties as Record<string, unknown>).read).toBeDefined();
    expect((mark.inputSchema.properties as Record<string, unknown>).message_ids).toBeDefined();
    expect((mark.inputSchema.required as string[]).sort()).toEqual(["message_ids", "read", "thread_id"]);

    const trash = tools.find((t) => t.name === "gmail_trash")!;
    const mode = (trash.inputSchema.properties as Record<string, { default?: unknown; enum?: string[] }>).mode;
    expect(mode?.enum).toEqual(["trash", "permanent"]);
    expect(mode?.default).toBe("trash");
    expect((trash.inputSchema.required as string[]).sort()).toEqual(["message_ids", "thread_id"]);
  });

  it("docs_write accepts batch_update at the tool boundary and reaches documents.batchUpdate with write_mode as writeControl", async () => {
    const g = google({ "POST /v1/documents/D1:batchUpdate": { replies: [{}], suggestionResponses: { createdSuggestionIds: { s1: true } }, commentUpdateState: "x" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    registerWrites(server, <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => ({ content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);

    const requests = [{ insertText: { text: "x", location: { index: 1 } } }];
    const res = JSON.parse(((await client.callTool({ name: "docs_write", arguments: { change: { op: "batch_update", document: "https://docs.google.com/document/d/D1/edit", requests, write_mode: "SUGGEST" } } })).content as { text: string }[])[0]!.text);
    expect(res).toMatchObject({ id: "D1", suggestion_responses: { createdSuggestionIds: { s1: true } }, comment_update_state: "x" });
    expect(g.calls.at(-1)!.body).toEqual({ requests, writeControl: { writeMode: "SUGGEST" } });
  });

  it("drive_create_file is listed as a write, takes base64 bytes, and its description promises no preserved revision marks", async () => {
    const g = google({ "POST /upload/drive/v3/files": { id: "N9", name: "Brief.docx" } });
    const ws = new MultiWorkspace(creds(), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    registerWrites(server, <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => ({ content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);

    const tool = (await client.listTools()).tools.find((t) => t.name === "drive_create_file")!;
    expect(tool).toBeDefined();
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tool.description).toContain("survive only as far as it keeps them");
    expect(tool.description).not.toMatch(/revision marks are (kept|preserved)/i);
    expect(Object.keys(tool.inputSchema.properties as Record<string, unknown>).sort()).toEqual(["account", "content", "convert", "mime_type", "name", "parent_id"]);

    const bytes = Buffer.from([0x00, 0x0d, 0x0a, 0xff]);
    const out = JSON.parse(((await client.callTool({ name: "drive_create_file", arguments: { name: "Brief.docx", content: bytes.toString("base64"), mime_type: DOCX } })).content as { text: string }[])[0]!.text);
    // convert defaults true, so the Doc link is answered even when Google sends no webViewLink.
    expect(out).toMatchObject({ id: "N9", url: "https://docs.google.com/document/d/N9/edit" });
    expect(g.calls.at(-1)!.bytes!.includes(bytes)).toBe(true);

    // Canonical base64 only: the schema refuses an unpadded or foreign-alphabet value before Google is called.
    const before = g.calls.length;
    for (const args of [{ content: "QQ" }, { content: "QQ==".replace("Q", "-") }, { content: "" }, { content: "QQ==", mime_type: "text/plain\r\nX-Evil: 1" }]) {
      const bad = await client.callTool({ name: "drive_create_file", arguments: { name: "x", mime_type: DOCX, ...args } });
      expect(bad.isError).toBe(true);
    }
    expect(g.calls).toHaveLength(before);
  });
});
