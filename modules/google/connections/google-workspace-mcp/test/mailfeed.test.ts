import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { gmailLink, MultiWorkspace } from "../src/accounts.js";
import { SCOPES } from "../src/google.js";
import { parseItip } from "../src/itip.js";
import { type FeedEvent, MailFeed } from "../src/mailfeed.js";
import { Identities, ReachState } from "../src/reach.js";

const ME = "me@example.com", NOW = 1_800_000_000_000;
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/** A COUNTER invitation reply as Gmail attaches it: Alex proposes 15:00 to 16:00 Dubai time for the 10:00 occurrence on 7 December. */
const COUNTER = [
  "BEGIN:VCALENDAR", "METHOD:COUNTER", "BEGIN:VTIMEZONE", "TZID:Asia/Dubai", "BEGIN:STANDARD", "DTSTART:19700101T000000", "END:STANDARD", "END:VTIMEZONE",
  "BEGIN:VEVENT", "UID:evt-123@example.com", "RECURRENCE-ID;TZID=Asia/Dubai:20261207T100000", "DTSTART;TZID=Asia/Dubai:20261207T150000", "DTEND;TZID=Asia/Dubai:20261207T160000",
  'ORGANIZER;CN="Doe, Jane":mailto:me@example.com', "ATTENDEE;CN=Alex;PARTSTAT=TENTATIVE:mailto:", " alex@example.com", "SUMMARY:Weekly sync", "END:VEVENT", "END:VCALENDAR",
].join("\r\n");

type Wire = { id: string; threadId: string; at: number; labels?: string[]; headers?: Record<string, string>; snippet?: string; payload?: unknown };
const wire = (m: Wire) => ({ id: m.id, threadId: m.threadId, internalDate: String(m.at), labelIds: m.labels ?? ["INBOX"], snippet: m.snippet ?? "hello", payload: m.payload ?? { mimeType: "text/plain", headers: Object.entries({ From: "Dana <dana@example.com>", To: ME, Subject: "Hi", ...m.headers }).map(([name, value]) => ({ name, value })), body: { data: b64("hello") } } });

type Record_ = { id: string; added?: string[]; labels?: { id: string; add?: string[]; remove?: string[] }[] };
/** One mailbox's Gmail: History (paged by `pageSize`, 404 once `expired`), profile, labels, listings, messages and attachments; `calls` is the order of what was asked. */
function mailbox(o: { messages?: Wire[]; history?: Record_[]; profile?: string; pageSize?: number; threads?: string[]; listing?: string[]; attachments?: Record<string, string> } = {}) {
  const box = { messages: new Map((o.messages ?? []).map((m) => [m.id, m])), history: o.history ?? [], profile: o.profile ?? "100", pageSize: o.pageSize ?? 2, expired: false, failPage: undefined as number | undefined, calls: [] as string[], listing: o.listing ?? [] };
  const impl = (async (input: string | URL) => {
    const url = new URL(String(input)), path = url.pathname.replace("/gmail/v1/users/me", "");
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
    if (path === "/profile") { box.calls.push("profile"); return Response.json({ emailAddress: ME, historyId: box.profile }); }
    if (path === "/labels") return Response.json({ labels: [{ id: "Label_1", name: "Aiden", type: "user" }, { id: "INBOX", name: "INBOX", type: "system" }] });
    if (path === "/threads" && url.searchParams.get("labelIds") === "Label_1") return Response.json({ threads: (o.threads ?? []).map((id) => ({ id })) });
    if (path === "/history") {
      const from = Number(url.searchParams.get("startHistoryId")), at = Number(url.searchParams.get("pageToken") ?? 0);
      box.calls.push(`history:${at}`);
      if (box.expired) return new Response("gone", { status: 404 });
      if (box.failPage === at) return new Response("boom", { status: 500 });
      const todo = box.history.filter((r) => Number(r.id) > from), page = todo.slice(at, at + box.pageSize);
      return Response.json({ history: page.map((r) => ({ id: r.id, messagesAdded: (r.added ?? []).map((id) => ({ message: { id, threadId: box.messages.get(id)!.threadId } })), labelsAdded: (r.labels ?? []).filter((l) => l.add).map((l) => ({ message: { id: l.id, threadId: "t-" + l.id, labelIds: ["Label_1"] }, labelIds: l.add })), labelsRemoved: (r.labels ?? []).filter((l) => l.remove).map((l) => ({ message: { id: l.id, threadId: "t-" + l.id, labelIds: [] }, labelIds: l.remove })) })), historyId: box.profile, ...(at + box.pageSize < todo.length ? { nextPageToken: String(at + box.pageSize) } : {}) });
    }
    if (path === "/messages") { box.calls.push("list"); return Response.json({ messages: box.listing.map((id) => ({ id })) }); }
    const att = /^\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
    if (att) return Response.json({ data: b64(o.attachments?.[att[2]!] ?? "") });
    const one = /^\/messages\/([^/]+)$/.exec(path);
    if (one) { const m = box.messages.get(one[1]!); return m ? Response.json(wire(m)) : new Response("nf", { status: 404 }); }
    return new Response(`no route ${path}`, { status: 404 });
  }) as typeof fetch;
  return { box, impl };
}

function feedOf(g: ReturnType<typeof mailbox>, legacyInbox?: (account: string) => number | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "mailfeed-")), creds = join(dir, "creds.json");
  writeFileSync(creds, JSON.stringify({ client_id: "cid", primary: ME, accounts: { [ME]: { refresh_token: "r1", scopes: SCOPES } } }));
  const ws = new MultiWorkspace(creds, "primary", g.impl), state = new ReachState(join(dir, "state.json"));
  const events: FeedEvent[] = [], gaps: { source: string; account: string; why: string; checkpoint?: string }[] = [], passes: { source: string; account: string; history?: string }[] = [], order: string[] = [], scopes: string[][] = [];
  const feed = new MailFeed({
    mail: () => ws, addresses: [], state, identities: new Identities((a) => ws.workspace(a)), post: async (e) => void (order.push("post"), events.push(...e)), scope: async (r) => (scopes.push(r), true), ...(legacyInbox ? { legacyInbox } : {}),
    gap: async (source, account, why) => void (order.push(`gap:${source}`), gaps.push({ source, account, why, checkpoint: state.history(account)?.id })), pass: async (source, account) => void (order.push(`pass:${source}`), passes.push({ source, account, history: state.history(account)?.id })),
    link: gmailLink, log: { warn: () => {}, info: () => {} }, now: () => NOW,
  });
  return { ws, state, events, gaps, passes, order, scopes, feed };
}

describe("the Gmail feed", () => {
  it("a COUNTER invite.ics attachment becomes calendar_reply with the proposed UTC times", async () => {
    expect(parseItip(COUNTER)).toEqual({ method: "COUNTER", uid: "evt-123@example.com", recurrence_id: "2026-12-07T06:00:00Z", attendee: "alex@example.com", response: "tentative", start: "2026-12-07T11:00:00Z", end: "2026-12-07T12:00:00Z" });
    // A zone Intl does not know (Outlook's Windows names) gives no time, and a REQUEST is not a reply.
    expect(parseItip(COUNTER.replaceAll("Asia/Dubai", "Arabian Standard Time"))).toEqual({ method: "COUNTER", uid: "evt-123@example.com", attendee: "alex@example.com", response: "tentative" });
    expect(parseItip(COUNTER.replace("METHOD:COUNTER", "METHOD:REQUEST"))).toBeUndefined();

    const attachment = { mimeType: "multipart/mixed", headers: [{ name: "From", value: "Alex <alex@example.com>" }, { name: "To", value: ME }, { name: "Subject", value: "Counter: Weekly sync" }], parts: [{ mimeType: "text/plain", body: { data: b64("I propose another time") } }, { mimeType: "application/ics", filename: "invite.ics", body: { attachmentId: "att1", size: COUNTER.length } }] };
    const g = mailbox({ messages: [{ id: "m1", threadId: "t1", at: NOW + 1000, payload: attachment }], history: [{ id: "101", added: ["m1"] }], profile: "101", attachments: { att1: COUNTER } });
    const t = feedOf(g);
    t.state.setHistory(ME, "100", NOW);
    await t.feed.poll();
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject({
      id: `${ME}:m1`, resource: ME, kind: "calendar_reply", author: "alex@example.com", thread: "t1",
      data: { method: "COUNTER", uid: "evt-123@example.com", recurrence_id: "2026-12-07T06:00:00Z", attendee: "alex@example.com", response: "tentative", proposed_start: "2026-12-07T11:00:00Z", proposed_end: "2026-12-07T12:00:00Z", sender_is_attendee: true },
    });
  });

  it("a multi-page history saves its checkpoint after the last page", async () => {
    const msgs = ["a", "b", "c", "d"].map((id, i) => ({ id, threadId: `t${id}`, at: NOW + i + 1 }));
    const g = mailbox({ messages: msgs, history: msgs.map((m, i) => ({ id: String(101 + i), added: [m.id] })), profile: "104" });
    const t = feedOf(g);
    t.state.setHistory(ME, "100", NOW);
    g.box.failPage = 2; // the second page fails: nothing is posted, nothing is saved
    await t.feed.poll();
    expect(t.events).toHaveLength(0);
    expect(t.state.history(ME)?.id).toBe("100");
    g.box.failPage = undefined;
    await t.feed.poll();
    expect(t.events.map((e) => e.id)).toEqual(["a", "b", "c", "d"].map((x) => `${ME}:${x}`)); // every page, in order, once
    expect(t.state.history(ME)?.id).toBe("104");
    await t.feed.poll();
    expect(t.events).toHaveLength(4);
  });

  it("expired history reconciles before adopting the new checkpoint and reports a gap", async () => {
    const old = { id: "old", threadId: "to", at: NOW - 30_000 }, fresh = { id: "new", threadId: "tn", at: NOW - 10_000 };
    const g = mailbox({ messages: [old, fresh], profile: "900", listing: ["new", "old"] });
    const t = feedOf(g);
    t.state.setHistory(ME, "100", NOW - 60_000);
    t.state.markSeen(`${ME}:old`, NOW - 40_000); // already posted before the outage
    g.box.expired = true;
    await t.feed.poll();
    expect(g.box.calls.filter((c) => c === "profile" || c === "list")).toEqual(["profile", "list"]); // the current id first, then the listing
    expect(t.events.map((e) => e.id)).toEqual([`${ME}:new`]); // no id twice
    expect(t.gaps).toHaveLength(1);
    expect(t.gaps[0]).toMatchObject({ source: "gmail_feed", account: ME, checkpoint: "100" }); // the gap is recorded before the new id is adopted
    expect(t.state.history(ME)?.id).toBe("900");
    g.box.expired = false;
    await t.feed.poll();
    expect(t.events).toHaveLength(1);
  });

  it("a gapped pass records gmail_feed and the next clean pass writes its clearing row, after the post and the saved id", async () => {
    const old = { id: "old", threadId: "to", at: NOW - 30_000 }, fresh = { id: "new", threadId: "tn", at: NOW - 10_000 };
    const g = mailbox({ messages: [old, fresh], profile: "900", listing: ["new", "old"] });
    const t = feedOf(g);
    t.state.setHistory(ME, "100", NOW - 60_000);
    g.box.expired = true;
    await t.feed.poll(); // expired History: a gmail_feed gap, no pass row
    expect(t.gaps.map((x) => x.source)).toEqual(["gmail_feed"]);
    expect(t.passes).toEqual([]);
    g.box.expired = false;
    await t.feed.poll(); // a clean pass: the clearing row, after the post and the new id
    expect(t.passes).toEqual([{ source: "gmail_feed", account: ME, history: "900" }]);
    expect(t.order.slice(-2)).toEqual(["post", "pass:gmail_feed"]); // the clean poll posted, saved the id, then wrote its clearing row
  });

  it("a gap followed by another gapped pass writes no clearing row", async () => {
    const old = { id: "old", threadId: "to", at: NOW - 30_000 };
    const g = mailbox({ messages: [old], profile: "900", listing: ["old"] });
    const t = feedOf(g);
    t.state.setHistory(ME, "100", NOW - 60_000);
    g.box.expired = true;
    await t.feed.poll();
    await t.feed.poll(); // still expired: a second gap
    expect(t.gaps.map((x) => x.source)).toEqual(["gmail_feed", "gmail_feed"]);
    expect(t.passes).toEqual([]);
  });

  it("the first poll posts the retired inbox's backlog as a replay (never live: no summons, no routine), and only later mail live", async () => {
    const mail = { id: "m1", threadId: "t1", at: NOW - 3600_000, payload: { mimeType: "text/plain", headers: [{ name: "From", value: "Dana <dana@example.com>" }, { name: "To", value: ME }, { name: "Subject", value: "Deck?" }], body: { data: b64("Can you send the deck?") } } };
    const g = mailbox({ messages: [mail], profile: "60", listing: ["m1"] });
    const t = feedOf(g, () => NOW - 2 * 3600_000);
    await t.feed.poll();
    expect(t.events.filter((e) => e.kind === "message").map((e) => [e.id, e.replay])).toEqual([[`${ME}:m1`, "first-poll"]]);
  });

  it("existing Aiden labels are seeded once", async () => {
    const g = mailbox({ threads: ["t1", "t2"], profile: "50" });
    const t = feedOf(g);
    await t.feed.poll();
    expect(t.events.map((e) => [e.id, e.kind, e.labels, e.thread])).toEqual([[`${ME}:t1:label:seed`, "label_change", ["Aiden"], "t1"], [`${ME}:t2:label:seed`, "label_change", ["Aiden"], "t2"]]);
    expect(t.state.history(ME)?.id).toBe("50");
    await t.feed.poll();
    expect(t.events).toHaveLength(2);
    // A later change to the label is one event, however many of its parts one record carries.
    g.box.history.push({ id: "51", labels: [{ id: "m9", add: ["Label_1", "INBOX"], remove: ["Label_1"] }, { id: "m8", add: ["Label_1"] }] });
    g.box.profile = "51";
    await t.feed.poll();
    expect(t.events.slice(2).map((e) => [e.id, e.data])).toEqual([[`${ME}:m8:label:51`, { added: ["Aiden"], removed: [] }]]);
  });

  it("reconcile replays the mail since a time as one run, once per message, and says when the listing was cut", async () => {
    const m = { id: "r1", threadId: "tr", at: NOW - 5_000 };
    const g = mailbox({ messages: [m], listing: ["r1"] });
    const t = feedOf(g);
    t.state.setHistory(ME, "100", NOW);
    expect(await t.feed.reconcile(new Date(NOW - 86_400_000).toISOString(), "run-1")).toEqual({ posted: 1, complete: true });
    expect(t.events).toMatchObject([{ id: `${ME}:r1`, kind: "message", replay: "run-1" }]);
    expect(t.state.history(ME)?.id).toBe("100"); // a replay moves nothing
  });
});

describe("calendar_find_occurrence", () => {
  it("calendar_find_occurrence finds one occurrence of a series by iCalUID and original start", async () => {
    const seen: string[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      seen.push(`${url.pathname}?${url.searchParams.get("iCalUID") ?? ""}${url.searchParams.get("originalStart") ?? ""}`);
      if (url.pathname.endsWith("/events") && url.searchParams.get("iCalUID") === "evt-123@example.com") return Response.json({ items: [{ id: "series1", recurrence: ["RRULE:FREQ=WEEKLY"], etag: "m" }, { id: "series1_20261214T060000Z", recurringEventId: "series1", etag: "x" }] });
      if (url.pathname.endsWith("/events")) return Response.json({ items: [] });
      if (url.pathname.endsWith("/events/series1/instances")) {
        expect(url.searchParams.get("originalStart")).toBe("2026-12-07T06:00:00.000Z");
        return Response.json({ items: [{ id: "series1_20261207T060000Z", etag: '"e1"', status: "confirmed", organizer: { self: true }, start: { dateTime: "2026-12-07T10:00:00+04:00" }, end: { dateTime: "2026-12-07T11:00:00+04:00" }, attendees: [{ email: ME, self: true, responseStatus: "accepted" }, { email: "alex@example.com", responseStatus: "needsAction" }, { email: "room@example.com", resource: true }] }] });
      }
      return new Response("nf", { status: 404 });
    }) as typeof fetch;
    const dir = mkdtempSync(join(tmpdir(), "occ-")), creds = join(dir, "creds.json");
    writeFileSync(creds, JSON.stringify({ client_id: "cid", primary: ME, accounts: { [ME]: { refresh_token: "r1", scopes: SCOPES } } }));
    const ws = new MultiWorkspace(creds, "primary", impl);
    expect(await ws.findOccurrence("evt-123@example.com", "2026-12-07T06:00:00Z")).toEqual({
      id: "series1_20261207T060000Z", etag: '"e1"', organizer_self: true, status: "confirmed", start: "2026-12-07T06:00:00Z", end: "2026-12-07T07:00:00Z", account: ME,
      attendees: [{ email: ME, response_status: "accepted", self: true }, { email: "alex@example.com", response_status: "needsAction" }],
    });
    expect(await ws.findOccurrence("nobody@example.com", "2026-12-07T06:00:00Z")).toEqual({ none: true });
  });
});
