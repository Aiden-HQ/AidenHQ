// Several Slack workspaces end to end: an upgraded single sign-in folded in, a second workspace added beside the bot's, and a
// search across both where one fails, followed by a read in the workspace the results named. Slack's Web API and its MCP
// server are fakes keyed by the token, as the real ones are.
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { staticAuth } from "@aidenhq/sdk/vendor/oauth";
import { createVendorProxy } from "@aidenhq/sdk/vendor/proxy";
import pino from "pino";
import { afterAll, beforeAll, expect, it } from "bun:test";
import { slackAnswer } from "../src/slack.js";
import { SIGNED_IN } from "@aidenhq/sdk/vendor/needs";
import { adoptTokenFile, workspaces, workspacesFile } from "../src/workspaces.js";

const TEAMS: Record<string, { team_id: string; user_id: string; team: string; url: string }> = {
  "xoxp-acme": { team_id: "TACME", user_id: "UA", team: "Acme", url: "https://acme.slack.com/" },
  "xoxp-example": { team_id: "TEXAMPLE", user_id: "UE", team: "Example", url: "https://example.slack.com/" },
};
const bearer = (h: unknown) => String((h as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
// What the fake MCP server was asked to call, in order: a refused call must never appear here.
const vendorCalls: { token: string; name: string }[] = [];
// The token a code exchange answers: the next sign-in lands in this workspace.
let nextToken = "xoxp-example";
const slackWeb = (async (url: string | URL, init?: RequestInit) => {
  const path = new URL(String(url)).pathname;
  if (path.endsWith("/auth.test")) {
    const who = TEAMS[bearer(init?.headers)];
    return Response.json(who ? { ok: true, ...who } : { ok: false, error: "invalid_auth" });
  }
  if (path.endsWith("/oauth.v2.user.access")) {
    const who = TEAMS[nextToken]!;
    return Response.json({ ok: true, authed_user: { id: who.user_id, access_token: nextToken, scope: "search:read.public,channels:history" }, team: { id: who.team_id } });
  }
  return Response.json({ ok: true });
}) as unknown as typeof fetch;

let vendor: HttpServer;
let mcpUrl = "";
beforeAll(async () => {
  // Slack's MCP server: a search answers for the token's workspace (Example's search is down); a read names whose token read it.
  vendor = createServer(async (req, res) => {
    const token = bearer(req.headers);
    const server = new Server({ name: "vendor", version: "1" }, { capabilities: { tools: {} } });
    const schema = { type: "object" as const, properties: { query: { type: "string" }, channel_id: { type: "string" }, cursor: { type: "string" } } };
    // The draft tool is served only to a token carrying chat:write (Example's here), as Slack lists it only for that scope.
    const names = ["slack_search_public", "slack_read_channel", ...(token === "xoxp-example" ? ["slack_send_message_draft"] : [])];
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: names.map((name) => ({ name, inputSchema: schema, annotations: { readOnlyHint: true } })) }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      vendorCalls.push({ token, name: r.params.name });
      if (r.params.name === "slack_send_message_draft") return { content: [{ type: "text", text: JSON.stringify({ draft_by: TEAMS[token]?.team_id, args: r.params.arguments }) }] };
      if (r.params.name === "slack_read_channel") return { content: [{ type: "text", text: JSON.stringify({ read_by: TEAMS[token]?.team_id, args: r.params.arguments }) }] };
      if (token === "xoxp-example") return { isError: true, content: [{ type: "text", text: "search is unavailable" }] };
      return { content: [{ type: "text", text: JSON.stringify({ results: "1. #general: hello", pagination_info: "For the next page of results use cursor `PAGE2`\n" }) }] };
    });
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void t.close());
    await server.connect(t);
    await t.handleRequest(req, res);
  });
  await new Promise<void>((r) => vendor.listen(0, "127.0.0.1", r));
  mcpUrl = `http://127.0.0.1:${(vendor.address() as AddressInfo).port}/mcp`;
});
afterAll(() => vendor.close());

const options = (stateDir: string): Parameters<typeof workspaces>[0] => ({
  stateDir,
  mcpUrl,
  log: pino({ level: "silent" }),
  clientId: () => "111.111",
  oauth: { endpoints: { authorize: "https://slack.com/oauth/v2_user/authorize", token: "https://slack.com/api/oauth.v2.user.access" }, scopes: { supported: ["search:read.public", "channels:history"], separator: "," }, resource: false, tokenAnswer: slackAnswer },
  readScopes: ["search:read.public"],
  reads: ["slack_search_public", "slack_read_channel"],
  hooks: () => ({}),
  fetchImpl: slackWeb,
});
const make = (stateDir: string) => workspaces(options(stateDir));
const REDIRECT = "http://localhost:3121/slack/callback";
const stateOf = (url: string) => new URL(url).searchParams.get("state")!;

it("folds an upgraded sign-in in, adds a workspace beside the bot's, and never lets a sign-in replace another workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "xoxp-acme", scope: "search:read.public", user_id: "UA", team_id: "TACME" }));
  writeFileSync(join(dir, "posted.json"), "{}");
  const w = make(dir);
  expect(await adoptTokenFile(dir, w.file, "111.111", slackWeb)).toBe("TACME");
  expect(existsSync(join(dir, "token.json"))).toBe(false);
  expect(existsSync(join(dir, "posted-TACME.json"))).toBe(true);
  expect(w.file.get("TACME")).toMatchObject({ name: "Acme", domain: "acme", client_id: "111.111", user_id: "UA" });
  await w.file.bind("TACME"); // slack-live's verified bot workspace

  // Add a workspace with the app made there: its client goes with the sign-in, and is kept until the sign-in lands.
  const add = await w.auth.signIn!.start(REDIRECT, undefined, { client_id: "222.222" });
  expect(new URL(add.url).searchParams.get("client_id")).toBe("222.222");
  expect(w.status().staged).toEqual({ client_id: "222.222" });
  nextToken = "xoxp-example";
  await w.auth.signIn!.finish(stateOf(add.url), "code");
  expect(w.file.get("TEXAMPLE")).toMatchObject({ client_id: "222.222", name: "Example", domain: "example", access_token: "xoxp-example" });
  // The bot's workspace stays the primary, and can't be disconnected; the new one can.
  const s = w.status();
  expect(s.staged).toBeUndefined();
  // The app an untargeted Connect signs in with (the configured one) is reported, so the board keys that Connect on it.
  expect(s.client_id).toBe("111.111");
  expect(s.accounts).toEqual([
    { id: "TACME", label: "Acme", detail: "acme.slack.com", state: "ok", primary: true, scope: "search:read.public", client_id: "111.111", note: "Aiden's bot lives here", disconnect: false },
    { id: "TEXAMPLE", label: "Example", detail: "example.slack.com", state: "ok", primary: false, scope: "search:read.public,channels:history", client_id: "222.222", disconnect: true },
  ]);
  // Another workspace's app is the basic one: only the reads are pre-selected for it; the bot's keeps the full offer.
  expect((await w.auth.signIn!.scopes({ account: "TEXAMPLE" })).recommended).toEqual(["search:read.public"]);
  expect((await w.auth.signIn!.scopes({ account: "TACME" })).recommended).toEqual(["search:read.public", "channels:history"]);
  expect(s.blocked).toContain("share the channels you need into Acme with Slack Connect");

  // A reconnect of Acme that signs in to Example instead changes nothing.
  const again = await w.auth.signIn!.start(REDIRECT, undefined, { account: "TACME" });
  expect(new URL(again.url).searchParams.get("client_id")).toBe("111.111");
  await expect(w.auth.signIn!.finish(stateOf(again.url), "code")).rejects.toThrow("another Slack workspace than Acme");
  expect(w.file.get("TACME")!.access_token).toBe("xoxp-acme");

  await expect(w.auth.disconnect!("TACME")).rejects.toThrow("Aiden's bot lives");
  await w.auth.disconnect!("TEXAMPLE");
  expect(w.file.teams()).toEqual(["TACME"]);
  expect(w.file.data().removed).toEqual(["TEXAMPLE"]);
});

it("disconnects every workspace and the saved bot token when no account is named (revoke-all)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme" });
  await w.file.put("TEXAMPLE", { team_id: "TEXAMPLE", client_id: "222.222", access_token: "xoxp-example", name: "Example" });
  await w.file.bind("TACME");
  const saved: string[] = [];
  const revoked: string[] = [];
  const seen: string[] = [];
  const withHosted = workspaces({
    ...options(dir),
    hosted: { clientSecret: () => "", authorize: (u) => u, saveBot: async (t) => void saved.push(t) },
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      if (new URL(String(url)).pathname.endsWith("/auth.revoke")) { revoked.push(bearer(init?.headers)); return Response.json({ ok: true, revoked: true }); }
      seen.push(String(url));
      return slackWeb(url, init);
    }) as unknown as typeof fetch,
  });
  await withHosted.auth.disconnect!(undefined);
  // Every workspace's token is revoked, the saved bot token is cleared, and nothing of the owner's sign-in stays.
  expect(revoked.sort()).toEqual(["xoxp-acme", "xoxp-example"]);
  expect(saved).toEqual([""]);
  expect(withHosted.file.teams()).toEqual([]);
  expect(withHosted.file.primary()).toBeUndefined();
  expect(withHosted.auth.signedIn()).toBe(false);
  expect(seen.filter((u) => u.endsWith("/auth.disconnect"))).toEqual([]);
});

it("searches every workspace, keeps the one that failed in the answer, and reads in the workspace a result names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme" });
  await w.file.put("TEXAMPLE", { team_id: "TEXAMPLE", client_id: "222.222", access_token: "xoxp-example", name: "Example" });

  const found = await w.call("slack_search_public", { query: "hello" }, false);
  expect(found.isError).toBeUndefined();
  const body = JSON.parse((found.content[0] as { text: string }).text);
  expect(body.workspaces).toEqual([
    { workspace: { team_id: "TACME", name: "Acme" }, results: "1. #general: hello" },
    { workspace: { team_id: "TEXAMPLE", name: "Example" }, error: expect.stringContaining("search is unavailable") },
  ]);
  // Only Acme answered: the answer proves Acme's sign-in, not Example's.
  expect(found._meta?.[SIGNED_IN]).toBe("TACME");
  // The merged cursor continues the workspace that had more, and keeps the one that errored where it was ("" is its first page,
  // so it is asked from the start again): a failing workspace is never dropped from the search.
  const more = JSON.parse(Buffer.from(body.next_cursor.slice(4), "base64url").toString());
  expect(more).toEqual({ TACME: "PAGE2", TEXAMPLE: "" });

  const read = await w.call("slack_read_channel", { channel_id: "C1", workspace: "TEXAMPLE" }, false);
  expect(JSON.parse((read.content[0] as { text: string }).text)).toEqual({ read_by: "TEXAMPLE", args: { channel_id: "C1" } });
  expect(read._meta?.[SIGNED_IN]).toBe("TEXAMPLE");
  // No workspace: the primary.
  const own = await w.call("slack_read_channel", { channel_id: "C1" }, false);
  expect(JSON.parse((own.content[0] as { text: string }).text).read_by).toBe("TACME");
  expect((await w.call("slack_read_channel", { channel_id: "C1", workspace: "TNOPE" }, false)).isError).toBe(true);
});

it("clears the bot flag when the bot is removed, and stops pinning the workspace it lived in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme" });
  expect(await w.bindPrimary("TACME")).toBe(true);
  expect(w.status().accounts[0]).toMatchObject({ primary: true, disconnect: false, note: "Aiden's bot lives here" });
  // The bot is removed: its flag is cleared, the primary stays (so it can be disconnected with nothing else holding it).
  expect(await w.bindPrimary("")).toBe(true);
  expect(w.file.data().bot).toBeUndefined();
  expect(w.status().accounts[0]).toMatchObject({ primary: true, disconnect: true });
  expect(w.status().accounts[0]!.note).toBeUndefined();
  // A bind to another workspace moves the primary: the public proxy's own session is retired with it (the next check opens the
  // new one's), and an unchanged bind retires nothing.
  let changes = 0;
  const withHook = workspaces({ ...options(dir), sessionChanged: () => void changes++ });
  await withHook.file.put("TEXAMPLE", { team_id: "TEXAMPLE", client_id: "222.222", access_token: "xoxp-example", name: "Example" });
  expect(await withHook.bindPrimary("TEXAMPLE")).toBe(true);
  expect(withHook.file.data().primary).toBe("TEXAMPLE");
  expect(withHook.file.data().bot).toBe("TEXAMPLE");
  expect(changes).toBe(1);
  expect(await withHook.bindPrimary("TEXAMPLE")).toBe(true);
  expect(changes).toBe(1);
});

it("keeps a filed write's workspace fixed, resumes a cut page with the workspace's own cursor, and reads an older thread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme" });
  await w.file.put("TEXAMPLE", { team_id: "TEXAMPLE", client_id: "222.222", access_token: "xoxp-example", name: "Example" });
  // A write filed for review is replayed with the arguments it was filed with: it names its workspace, so a later primary never moves it.
  const unnamed = await w.call("slack_send_message", { channel_id: "C1", text: "hi" }, false);
  expect(unnamed.isError).toBe(true);
  expect((unnamed.content[0] as { text: string }).text).toContain("A Slack write names the workspace it is for");
  // A merged search's cursor continued with `workspace` is that workspace's cursor, not a proxy one.
  const merged = `ws1:${Buffer.from(JSON.stringify({ TACME: "PAGE2" })).toString("base64url")}`;
  const page = await w.call("slack_search_public", { query: "hello", workspace: "TACME", cursor: merged }, false);
  expect(page.isError).toBeUndefined();
  expect(JSON.parse((page.content[0] as { text: string }).text).results).toBe("1. #general: hello");
  // A workspace with no next page in that cursor says so, rather than sending a proxy cursor to Slack.
  const none = await w.call("slack_search_public", { query: "hello", workspace: "TEXAMPLE", cursor: merged }, false);
  expect(none.isError).toBe(true);
});

it("answers a write the sign-in's scopes don't serve with the scope to add, and never asks the vendor for it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme", scope: "search:read.public" });
  const before = vendorCalls.length;
  const draft = await w.call("slack_send_message_draft", { channel_id: "C1", message: "hi", workspace: "TACME" }, false);
  expect(draft.isError).toBe(true);
  expect(draft.structuredContent).toMatchObject({ error: "needs_owner", need: { cause: "scope", scope: "chat:write", account: "TACME" } });
  const detail = (draft.structuredContent as { need: { detail: string } }).need.detail;
  expect(detail).toContain("chat:write");
  expect(detail).toContain("User Token Scopes");
  expect(detail).not.toContain("doesn't offer");
  // The tool is absent from the session's tools/list, so the vendor's tools/call is never reached.
  expect(vendorCalls.slice(before)).toEqual([]);
});

it("lists a declared write the workspace's session doesn't advertise, with its pinned schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme", scope: "search:read.public" });
  const proxy = createVendorProxy({
    name: "Slack",
    upstream: new URL(mcpUrl),
    auth: staticAuth({ authorization: "Bearer xoxp-acme" }),
    log: pino({ level: "silent" }),
    serviceKey: "svc",
    readKey: "rd",
    reads: ["slack_search_public", "slack_read_channel"],
    caller: async () => ({}),
    instructions: "",
    hooks: { connected: w.connected, call: w.call, tools: w.tools },
  });
  const base = await new Promise<string>((r) => proxy.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`)));
  const list = async (path: string, key: string) => ((await (await fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).json()) as { result: { tools: { name: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }[] } }).result.tools;
  const call = async () => (await (await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer svc", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slack_send_message_draft", arguments: { channel_id: "C1", message: "hi", workspace: "TACME" } } }),
  })).json()) as { result: { isError?: boolean; structuredContent?: { error?: string; need?: Record<string, unknown> } } };
  try {
    const tools = await list("/mcp", "svc");
    const draft = tools.find((t) => t.name === "slack_send_message_draft");
    expect(draft?.inputSchema).toMatchObject({ type: "object", required: ["channel_id", "message", "workspace"], properties: { channel_id: { type: "string" }, message: { type: "string" }, thread_ts: { type: "string" }, workspace: { type: "string" } } });
    expect(draft?.annotations).toMatchObject({ readOnlyHint: false });
    // The session's own tools stay as they are; only the declared write is added.
    expect(tools.map((t) => t.name)).toEqual(["slack_search_public", "slack_read_channel", "slack_send_message_draft"]);
    // Reads aren't faked: the read endpoint still serves only the workspace's own reads.
    expect((await list("/mcp/read", "rd")).map((t) => t.name)).toEqual(["slack_search_public", "slack_read_channel"]);
    // The listed stand-in answers the scope need, and the vendor's tools/call is never reached.
    const before = vendorCalls.length;
    expect((await call()).result).toMatchObject({ isError: true, structuredContent: { error: "needs_owner", need: { cause: "scope", scope: "chat:write", account: "TACME" } } });
    expect(vendorCalls.slice(before)).toEqual([]);
  } finally {
    proxy.close();
  }
});

it("forwards a write the session advertises, even though the same name is missing elsewhere", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TEXAMPLE", { team_id: "TEXAMPLE", client_id: "222.222", access_token: "xoxp-example", name: "Example", scope: "search:read.public,chat:write" });
  const before = vendorCalls.length;
  const draft = await w.call("slack_send_message_draft", { channel_id: "C1", message: "hi", workspace: "TEXAMPLE" }, false);
  expect(draft.isError).toBeUndefined();
  expect(JSON.parse((draft.content[0] as { text: string }).text).draft_by).toBe("TEXAMPLE");
  expect(vendorCalls.slice(before)).toEqual([{ token: "xoxp-example", name: "slack_send_message_draft" }]);
});

it("refuses a write with no mapped scope by naming the missing capability, not the vendor's 'doesn't offer'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  await w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme", scope: "search:read.public,chat:write" });
  const before = vendorCalls.length;
  const refused = await w.call("slack_make_breakfast", { workspace: "TACME" }, false);
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent).toBeUndefined();
  const text = (refused.content[0] as { text: string }).text;
  expect(text).not.toContain("doesn't offer");
  expect(text).toContain("slack_make_breakfast");
  expect(vendorCalls.slice(before)).toEqual([]);
});

it("saves a refreshed token through the kernel's state route, and a restart reads it back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-state-"));
  const path = join(dir, "workspaces.json");
  const posts: { url: string; auth: string; body: string }[] = [];
  // The kernel's route: the write lands in the module's own vault dir before it answers.
  const kernel = (async (url: string | URL, init?: RequestInit) => {
    posts.push({ url: String(url), auth: String((init?.headers as Record<string, string>).authorization), body: String(init?.body) });
    writeFileSync(join(dir, String(url).split("/").pop()!), String(init?.body));
    return Response.json({ version: "1" });
  }) as unknown as typeof fetch;
  const state = { key: "module-key", url: "http://kernel", fetchImpl: kernel };
  const first = workspacesFile(path, state);
  await first.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "old", refresh_token: "r1", name: "Acme" });
  await first.store("TACME").write({ access_token: "fresh", refresh_token: "r2" });
  expect(posts.map((p) => p.url)).toEqual(["http://kernel/v1/state/workspaces.json", "http://kernel/v1/state/workspaces.json"]);
  expect(posts.at(-1)!.auth).toBe("Bearer module-key");
  expect(JSON.parse(posts.at(-1)!.body).workspaces.TACME).toMatchObject({ access_token: "fresh", refresh_token: "r2", name: "Acme" });
  const restarted = workspacesFile(path, state);
  expect(restarted.get("TACME")).toMatchObject({ access_token: "fresh", refresh_token: "r2" });
  // A refused write is not kept: the old token stays what is read.
  const refusing = workspacesFile(path, { ...state, fetchImpl: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch });
  await expect(refusing.store("TACME").write({ access_token: "lost", refresh_token: "r3" })).rejects.toThrow(/did not save/);
  expect(refusing.get("TACME")!.access_token).toBe("fresh");
});

it("a refresh of a grant a reconnect replaced while it waited is refused, never applied over the new one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-stale-"));
  const slow = (async () => (await new Promise((r) => setTimeout(r, 20)), Response.json({ version: "1" }))) as unknown as typeof fetch;
  const f = workspacesFile(join(dir, "workspaces.json"), { key: "k", url: "http://kernel", fetchImpl: slow });
  await f.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "old", refresh_token: "r1", name: "Acme" });
  const reconnect = f.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "new", refresh_token: "n1", name: "Acme" });
  // The refresh was built on the old grant, which is still what is read while the reconnect is being saved.
  const refresh = f.store("TACME").write({ access_token: "refreshed-old", refresh_token: "r2" });
  await reconnect;
  await expect(refresh).rejects.toThrow(/signed in again/);
  expect(f.get("TACME")).toMatchObject({ access_token: "new", refresh_token: "n1" });
});
