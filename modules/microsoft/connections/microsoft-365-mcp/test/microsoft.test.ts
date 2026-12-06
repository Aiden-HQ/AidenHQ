import { expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Feeds, type FeedEvent } from "../src/feed.js";
import { graph, microsoftAuth, signInStatus } from "../src/graph.js";
import { State } from "../src/state.js";
import { tools } from "../src/tools.js";

const CLIENT = "11111111-2222-3333-4444-555555555555";
const OWNER = "owner@example.com";
type Route = (url: URL, init: RequestInit) => unknown;

/** Entra's token endpoint and Graph, faked: `graphRoutes` answers by method and path, a thrown {status} answers that status. */
function fake(graphRoutes: Record<string, Route>) {
  const calls: { method: string; url: URL; auth?: string; body?: any }[] = [];
  const tokens: URLSearchParams[] = [];
  let issued = 0;
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host === "login.microsoftonline.com") {
      const form = new URLSearchParams(String(init.body));
      tokens.push(form);
      issued += 1;
      return new Response(JSON.stringify({ access_token: `a${issued}`, refresh_token: `r${issued}`, expires_in: issued === 1 ? 1 : 3600, scope: "User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite Files.Read" }));
    }
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method, url, auth: headers.authorization, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${url.pathname.replace(/^\/v1\.0/, "")}`;
    const route = graphRoutes[key];
    if (!route) return new Response(JSON.stringify({ error: { message: `no route ${key}` } }), { status: 404 });
    try {
      const body = route(url, init);
      return body === undefined ? new Response(null, { status: 202 }) : new Response(JSON.stringify(body));
    } catch (e: any) {
      return new Response(JSON.stringify({ error: { code: e.code, message: "refused" } }), { status: e.status ?? 500 });
    }
  }) as typeof fetch;
  return { fetchImpl, calls, tokens };
}

async function signedIn(routes: Record<string, Route>) {
  const f = fake(routes);
  const dir = mkdtempSync(join(tmpdir(), "m365-"));
  const auth = microsoftAuth({ stateDir: dir, clientId: () => CLIENT, fetchImpl: f.fetchImpl });
  const { url } = await auth.signIn!.start("http://localhost:3121/microsoft/callback", undefined);
  const u = new URL(url);
  await auth.signIn!.finish(u.searchParams.get("state")!, "the-code");
  return { ...f, auth, dir, authorize: u, call: graph(auth, f.fetchImpl), state: new State(dir) };
}

it("signs in as a public client with offline_access, refreshes the first token, and reads Graph with the new one", async () => {
  const s = await signedIn({ "GET /me": () => ({ mail: "Owner@Example.com" }) });
  expect(s.authorize.origin + s.authorize.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  expect(s.authorize.searchParams.get("client_id")).toBe(CLIENT);
  expect(s.authorize.searchParams.get("scope")!.split(" ")).toEqual(["Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite", "Files.Read", "User.Read", "offline_access"]);
  expect(s.tokens[0]!.get("client_secret")).toBeNull();
  // The first token expires within the refresh margin: the call refreshes it first.
  await s.call("/me");
  expect(s.tokens[1]!.get("grant_type")).toBe("refresh_token");
  expect(s.calls.at(-1)!.auth).toBe("Bearer a2");
});

it("mail feed: mail from before the first connect is never posted; new mail becomes message events, an agent's own send never does; a lost delta link re-reads unseen mail and records a gap", async () => {
  let round = 0;
  const NOW = Date.parse("2026-12-06T10:00:00Z"), later = "2026-12-06T10:05:00Z";
  const delta = (folder: string) => (url: URL) => {
    if (url.searchParams.get("$deltatoken") === "gone") throw { status: 410, code: "syncStateNotFound" };
    const ids: Record<string, string[][]> = { inbox: [["old"], ["m1"], ["m1", "m2"]], sentitems: [[], ["s1", "s2"], []] };
    return { value: (ids[folder]![round] ?? []).map((id) => ({ id })), "@odata.deltaLink": `https://graph.microsoft.com/v1.0/me/mailFolders/${folder}/messages/delta?$deltatoken=${folder}${round}` };
  };
  const msg = (id: string, extra: Record<string, unknown> = {}) => ({
    id, conversationId: `conv-${id}`, subject: `Subject ${id}`, from: { emailAddress: { address: "Dana@Acme.com", name: "Dana" } }, toRecipients: [{ emailAddress: { address: "lee@acme.com" } }],
    ccRecipients: [{ emailAddress: { address: OWNER } }], uniqueBody: { content: `Words of ${id}` }, webLink: `https://outlook.office.com/${id}`, internetMessageHeaders: [],
    receivedDateTime: later, sentDateTime: later, ...extra,
  });
  const s = await signedIn({
    "GET /me": () => ({ mail: OWNER }),
    "GET /me/mailFolders/inbox/messages/delta": delta("inbox"),
    "GET /me/mailFolders/sentitems/messages/delta": delta("sentitems"),
    // Received before the first connect, listed again by Graph (a read-state change): history, never posted.
    "GET /me/messages/old": () => msg("old", { receivedDateTime: "2026-11-01T00:00:00Z" }),
    "GET /me/messages/m1": () => msg("m1"),
    "GET /me/messages/m2": () => msg("m2", { internetMessageHeaders: [{ name: "List-Unsubscribe", value: "<mailto:x@acme.com>" }] }),
    "GET /me/messages/s1": () => msg("s1", { internetMessageHeaders: [{ name: "X-AidenHQ-Token", value: "agent-token" }] }),
    "GET /me/messages/s2": () => msg("s2", { from: { emailAddress: { address: OWNER } } }),
  });
  const posted: FeedEvent[] = [], gaps: string[] = [];
  s.state.addToken("agent-token");
  s.state.data.account = "someone.else@example.com"; // a restart after a different mailbox was connected: re-checked against /me
  const feeds = new Feeds({ now: () => NOW, call: s.call, auth: s.auth, state: s.state, post: async (e) => void posted.push(...e), scope: async (r) => (expect(r).toEqual([OWNER]), true), gap: async (scope) => void gaps.push(scope), log: { info: () => {}, warn: () => {} } });

  await feeds.pollMail();
  expect(posted).toEqual([]);
  expect(s.state.data.account).toBe(OWNER);
  expect(s.calls.find((c) => c.url.pathname.endsWith("/inbox/messages/delta"))!.url.searchParams.get("$filter")).toMatch(/^receivedDateTime ge \d{4}-/);

  round = 1;
  await feeds.pollMail();
  expect(posted.map((e) => [e.author, e.thread, e.text, e.data.from_owner, e.data.cc_only ?? false, e.data.sent_at])).toEqual([
    ["dana@acme.com", "conv-m1", "Words of m1", false, true, later],
    [OWNER, "conv-s2", "Words of s2", true, false, later],
  ]);
  expect(posted[0]).toMatchObject({ connection: "microsoft_365", resource: OWNER, kind: "message", author_name: "Dana", data: { message_id: "m1", subject: "Subject m1" } });

  // Graph drops the inbox's delta link: re-read from before the last poll, post only what wasn't posted (m2, a list mail), record the gap.
  s.state.data.delta.inbox = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=gone";
  round = 2;
  posted.length = 0;
  await feeds.pollMail();
  expect(gaps).toEqual(["mail:inbox"]);
  expect(posted.map((e) => [e.data.message_id, e.data.automated])).toEqual([["m2", "list"]]);
});

it("drive feed: starts at the latest token, then a changed file is a drive_file event; a lost delta link re-lists the drive for recent changes", async () => {
  let latest = true;
  const s = await signedIn({
    "GET /me": () => ({ mail: OWNER }),
    "GET /me/drive/root/delta": (url) => url.searchParams.get("token") === "gone" ? (() => { throw { status: 410, code: "resyncRequired" }; })() : !url.searchParams.get("token") ? { value: [
      { id: "f2", name: "Old.txt", eTag: "o", file: {}, lastModifiedDateTime: "2026-01-01T00:00:00Z" },
      { id: "f3", name: "New.txt", eTag: "n", file: {}, lastModifiedDateTime: new Date().toISOString() },
    ], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=t3" } : (latest
      ? { value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=t1" }
      : { value: [{ id: "f1", name: "Plan.docx", eTag: "e0" }, { id: "f1", name: "Plan.docx", eTag: "e1", webUrl: "https://onedrive.example/f1", file: { mimeType: "application/msword" }, lastModifiedDateTime: "2026-12-06T10:00:00Z" }, { id: "d1", name: "Docs", folder: {} }], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=t2" }),
  });
  const posted: FeedEvent[] = [];
  const feeds = new Feeds({ call: s.call, auth: s.auth, state: s.state, post: async (e) => void posted.push(...e), scope: async () => true, gap: async () => {}, log: { info: () => {}, warn: () => {} } });
  await feeds.pollDrive();
  expect(s.calls.at(-1)!.url.searchParams.get("token")).toBe("latest");
  latest = false;
  await feeds.pollDrive();
  expect(posted).toMatchObject([{ kind: "drive_file", resource: OWNER, text: "Plan.docx", data: { file_id: "f1", mime_type: "application/msword" } }]);
  s.state.data.delta.drive = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=gone";
  posted.length = 0;
  await feeds.pollDrive();
  expect(posted.map((e) => e.text)).toEqual(["New.txt"]);
  expect(s.state.data.delta.drive).toContain("token=t3");
});

it("outlook_send stamps a recorded token on the message and sends it; a reply goes through a reply draft to the given recipients", async () => {
  const s = await signedIn({
    "GET /me": () => ({ mail: OWNER }),
    "GET /me/calendarView": () => ({ value: [{ id: "e1", subject: "Standup", attendees: [{ type: "required", emailAddress: { address: "A@acme.com" } }, { type: "optional", emailAddress: { address: "b@acme.com" } }] }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=x" }),
    "POST /me/messages": () => ({ id: "d1" }),
    "POST /me/messages/m9/createReplyAll": () => ({ id: "d2" }),
    "POST /me/messages/d1/send": () => undefined,
    "POST /me/messages/d2/send": () => undefined,
  });
  const all = tools({ call: s.call, auth: s.auth, state: s.state });
  const send = all.find((t) => t.name === "outlook_send")!;
  const caller = { agent: "a", roles: [] };
  // A write approved for another mailbox never runs on the connected one.
  await expect(send.run({ account: "work@example.com", to: ["dana@acme.com"], body: "Hi" }, caller)).rejects.toThrow(/now connected as owner@example.com/);
  expect(await send.run({ account: OWNER, to: ["dana@acme.com"], subject: "Hi", body: "Hello\n\n— Aria, AidenHQ" }, caller)).toEqual({ sent: true });
  const created = s.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/me/messages"))!.body;
  expect(created).toMatchObject({ subject: "Hi", body: { contentType: "Text", content: "Hello\n\n— Aria, AidenHQ" }, toRecipients: [{ emailAddress: { address: "dana@acme.com" } }] });
  expect(s.state.data.tokens).toContain(created.internetMessageHeaders[0].value);
  await send.run({ account: OWNER, reply_to: "m9", to: ["dana@acme.com"], body: "Done." }, caller);
  // A reply goes to exactly the reviewed recipients, never Outlook's own reply-all list.
  expect(s.calls.find((c) => c.url.pathname.endsWith("/createReplyAll"))!.body).toMatchObject({ comment: "Done.", message: { toRecipients: [{ emailAddress: { address: "dana@acme.com" } }], ccRecipients: [], internetMessageHeaders: [{ name: "X-AidenHQ-Token" }] } });
  expect(s.calls.filter((c) => c.url.pathname.endsWith("/send")).length).toBe(2);
  // A one-sided invitee change would drop the other list: refused before any call.
  await expect(all.find((t) => t.name === "calendar_update_event")!.run({ account: OWNER, id: "e1", optional_attendees: ["c@acme.com"] }, caller)).rejects.toThrow(/pass both/);
  // A list's cursor is followed only by the tool that issued it.
  const page = (await all.find((t) => t.name === "calendar_list_events")!.run({ start: "2026-12-07T00:00:00Z", end: "2026-12-08T00:00:00Z" }, caller)) as { account: string; next_cursor: string; items: { attendees: string[]; optional_attendees: string[] }[] };
  expect(page.account).toBe(OWNER);
  // Invitees come back as the two lists calendar_update_event takes.
  expect(page.items[0]).toMatchObject({ attendees: ["a@acme.com"], optional_attendees: ["b@acme.com"] });
  await expect(all.find((t) => t.name === "outlook_search")!.run({ cursor: page.next_cursor }, caller)).rejects.toThrow(/cursor/);
});

it("names the client its grant was made with, and says Connect when the owner replaced the app", async () => {
  const s = await signedIn({ "GET /me": () => ({ mail: "Owner@Example.com" }) });
  expect(signInStatus(s.auth, CLIENT, s.dir)).toMatchObject({ state: "ok", client_id: CLIENT });
  expect(signInStatus(s.auth, "99999999-2222-3333-4444-555555555555", s.dir)).toMatchObject({ state: "missing", client_id: "99999999-2222-3333-4444-555555555555" });
});
