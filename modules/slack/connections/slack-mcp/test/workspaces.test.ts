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
import pino from "pino";
import { afterAll, beforeAll, expect, it } from "bun:test";
import { slackAnswer } from "../src/slack.js";
import { SIGNED_IN } from "../src/vendor/needs.js";
import { adoptTokenFile, workspaces } from "../src/workspaces.js";

const TEAMS: Record<string, { team_id: string; user_id: string; team: string; url: string }> = {
  "xoxp-acme": { team_id: "TACME", user_id: "UA", team: "Acme", url: "https://acme.slack.com/" },
  "xoxp-example": { team_id: "TEXAMPLE", user_id: "UE", team: "Example", url: "https://example.slack.com/" },
};
const bearer = (h: unknown) => String((h as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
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
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ["slack_search_public", "slack_read_channel"].map((name) => ({ name, inputSchema: schema, annotations: { readOnlyHint: true } })) }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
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

const make = (stateDir: string) =>
  workspaces({
    stateDir,
    mcpUrl,
    log: pino({ level: "silent" }),
    clientId: () => "111.111",
    oauth: { endpoints: { authorize: "https://slack.com/oauth/v2_user/authorize", token: "https://slack.com/api/oauth.v2.user.access" }, scopes: { supported: ["search:read.public", "channels:history"], separator: "," }, resource: false, tokenAnswer: slackAnswer },
    readScopes: ["search:read.public"],
    reads: [],
    hooks: () => ({}),
    fetchImpl: slackWeb,
  });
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
  w.file.bind("TACME"); // slack-live's verified bot workspace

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
  expect(s.accounts).toEqual([
    { id: "TACME", label: "Acme", detail: "acme.slack.com", state: "ok", primary: true, scope: "search:read.public", note: "Aiden's bot lives here", disconnect: false },
    { id: "TEXAMPLE", label: "Example", detail: "example.slack.com", state: "ok", primary: false, scope: "search:read.public,channels:history", disconnect: true },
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

it("searches every workspace, keeps the one that failed in the answer, and reads in the workspace a result names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ws-"));
  const w = make(dir);
  w.file.put("TACME", { team_id: "TACME", client_id: "111.111", access_token: "xoxp-acme", name: "Acme" });
  w.file.put("TEXAMPLE", { team_id: "TEXAMPLE", client_id: "222.222", access_token: "xoxp-example", name: "Example" });

  const found = await w.call("slack_search_public", { query: "hello" }, false);
  expect(found.isError).toBeUndefined();
  const body = JSON.parse((found.content[0] as { text: string }).text);
  expect(body.workspaces).toEqual([
    { workspace: { team_id: "TACME", name: "Acme" }, results: "1. #general: hello" },
    { workspace: { team_id: "TEXAMPLE", name: "Example" }, error: expect.stringContaining("search is unavailable") },
  ]);
  // Only Acme answered: the answer proves Acme's sign-in, not Example's.
  expect(found._meta?.[SIGNED_IN]).toBe("TACME");
  // The merged cursor continues only the workspace that had more.
  const more = JSON.parse(Buffer.from(body.next_cursor.slice(4), "base64url").toString());
  expect(more).toEqual({ TACME: "PAGE2" });

  const read = await w.call("slack_read_channel", { channel_id: "C1", workspace: "TEXAMPLE" }, false);
  expect(JSON.parse((read.content[0] as { text: string }).text)).toEqual({ read_by: "TEXAMPLE", args: { channel_id: "C1" } });
  expect(read._meta?.[SIGNED_IN]).toBe("TEXAMPLE");
  // No workspace: the primary.
  const own = await w.call("slack_read_channel", { channel_id: "C1" }, false);
  expect(JSON.parse((own.content[0] as { text: string }).text).read_by).toBe("TACME");
  expect((await w.call("slack_read_channel", { channel_id: "C1", workspace: "TNOPE" }, false)).isError).toBe(true);
});
