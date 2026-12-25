import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../../src/modhost/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import { fakeMcp } from "../../../test/fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";

// An agent's filters-only `hasmy::pushpin:` search through the kernel into the real Slack module: the module answers it from
// each workspace's `reactions.list` (its `tools.answer`), so Slack's MCP search, which answers it with an empty page, is never
// asked; a search with terms still goes to Slack.

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
}, 30_000);

// Slack's own search schema (its hosted MCP's tools/list), as far as these calls use it.
const SEARCH_SCHEMA = {
  type: "object",
  required: [],
  properties: {
    keywords: { type: "array", items: { type: "string" } },
    filters: { type: "string" },
    natural_language_query: { type: "string" },
    cursor: { type: "string" },
    limit: { type: "integer" },
    after: { type: "string" },
    before: { type: "string" },
    content_types: { type: "string" },
    include_context: { type: "boolean" },
    sort: { type: "string", enum: ["score", "timestamp"] },
  },
};

// Each workspace's sign-in: its owner's user id and the messages they pinned.
const WORKSPACES: Record<string, { user: string; pins: string[] }> = {
  "Bearer xoxp-one": { user: "U1", pins: ["C1:1.1", "C1:1.2", "C1:1.3"] },
  "Bearer xoxp-two": { user: "U2", pins: ["C2:2.1"] },
};
const SCOPES = "search:read.public,search:read.private,search:read.im,search:read.mpim,reactions:read,channels:read";
const reply = (v: unknown, headers: Record<string, string> = {}) => ({ status: 200, headers, body: Buffer.from(JSON.stringify(v)) });

async function setup() {
  vendor = await fakeMcp({ tools: [{ name: "slack_search_public", inputSchema: SEARCH_SCHEMA, annotations: { readOnlyHint: true } }] });
  const v = vendor;
  v.state.answer = () => ({ result: { content: [{ type: "text", text: JSON.stringify({ messages: [{ channel: "C9", ts: "9.9", text: "deploy" }] }) }] } });
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-hasmy-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  const manifest = join(official, "slack", "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("url: https://mcp.slack.com/mcp", `url: ${v.url}`));
  const base = netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true });
  const slackCalls: string[] = [];
  const net = {
    ...base,
    request: async (url: URL, o: Parameters<typeof base.request>[1]) => {
      if (url.hostname !== "slack.com") return base.request(url, o);
      const auth = o.headers["authorization"] ?? "";
      const ws = WORKSPACES[auth];
      slackCalls.push(`${auth} ${url.pathname}`);
      if (!ws) return reply({ ok: false, error: "invalid_auth" });
      if (url.pathname === "/api/auth.test") return reply({ ok: true, user_id: ws.user, team_id: `T-${ws.user}`, url: "https://acme.slack.com/" }, { "x-oauth-scopes": SCOPES });
      if (url.pathname === "/api/conversations.info") return reply({ ok: true, channel: { id: url.searchParams.get("channel"), is_channel: true } });
      if (url.pathname === "/api/reactions.list") {
        // One page of `limit` at a time, resumed by the cursor (an offset).
        const from = Number(url.searchParams.get("cursor") ?? 0);
        const size = Number(url.searchParams.get("limit") ?? 100);
        const items = ws.pins.slice(from, from + size).map((p) => {
          const [channel, ts] = p.split(":");
          return { type: "message", channel, message: { ts, text: `pinned ${ts}`, reactions: [{ name: "pushpin", users: [ws.user] }] } };
        });
        return reply({ ok: true, items, response_metadata: { next_cursor: from + size < ws.pins.length ? String(from + size) : "" } });
      }
      return reply({ ok: true, channels: [], members: [], response_metadata: { next_cursor: "" } });
    },
  };
  h = await hostWorld({ dirs: { official }, livenessMs: 10_000, net, credentials: { "slack/default": { authorization: "Bearer xoxp-one" }, "slack/one": { authorization: "Bearer xoxp-one" }, "slack/two": { authorization: "Bearer xoxp-two" } } });
  const w = h;
  expect((await w.q("select state, why from core.modules where name = 'slack'"))[0]).toMatchObject({ state: "loaded" });
  await w.host.credentials.put("slack", "one", { access_token: "xoxp-one" });
  await w.host.credentials.put("slack", "two", { access_token: "xoxp-two" });
  await w.host.refresh();
  const agent = await w.agent("reader");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack', 'slack_search_public')", [w.ws, agent]);
  const call = async (args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    w.bodies.set(agent, async (a) => ((result = await a.tool("slack_search_public", { connection: "slack", tool: "slack_search_public", args })), {}));
    await w.task(agent);
    return until("slack_search_public to answer", async () => result, 20_000);
  };
  return { v, call, slackCalls };
}

test("a filters-only hasmy:: search is answered from each workspace's reactions.list, never by Slack's search", async () => {
  const { v, call, slackCalls } = await setup();
  const r = await call({ keywords: [], natural_language_query: "", filters: "hasmy::pushpin:" });
  if (r.kind !== "ok") throw new Error(JSON.stringify(r));
  const rows = (r.result as { accounts: { account: string; result?: { messages: { channel: string; ts: string; text?: string }[]; next_cursor: string | null } }[] }).accounts;
  expect(rows.map((x) => x.account).sort()).toEqual(["one", "two"]);
  expect(rows.find((x) => x.account === "one")?.result).toEqual({ messages: [1, 2, 3].map((n) => ({ channel: "C1", ts: `1.${n}`, text: `pinned 1.${n}` })), next_cursor: null });
  expect(rows.find((x) => x.account === "two")?.result).toEqual({ messages: [{ channel: "C2", ts: "2.1", text: "pinned 2.1" }], next_cursor: null });
  // Each workspace was read with its own sign-in, and Slack's MCP search was never called.
  expect(slackCalls.filter((c) => c.endsWith("/api/reactions.list")).sort()).toEqual(["Bearer xoxp-one /api/reactions.list", "Bearer xoxp-two /api/reactions.list"]);
  expect(v.calls.filter((c) => c.name === "slack_search_public")).toHaveLength(0);

  // One workspace, a page at a time: the continuation goes back with that workspace's `account`.
  const first = await call({ filters: "hasmy::pushpin:", limit: 2, account: "one" });
  if (first.kind !== "ok") throw new Error(JSON.stringify(first));
  const page1 = first.result as { messages: { ts: string }[]; next_cursor: string | null };
  expect(page1.messages.map((m) => m.ts)).toEqual(["1.1", "1.2"]);
  expect(typeof page1.next_cursor).toBe("string");
  const second = await call({ filters: "hasmy::pushpin:", limit: 2, account: "one", cursor: page1.next_cursor });
  if (second.kind !== "ok") throw new Error(JSON.stringify(second));
  expect(second.result).toEqual({ messages: [{ channel: "C1", ts: "1.3", text: "pinned 1.3" }], next_cursor: null });

  // A reaction search this path can't compute is a refusal that says so, never an empty page.
  const scoped = await call({ filters: "hasmy::pushpin: in:<#C1>", account: "one" });
  expect(scoped).toMatchObject({ kind: "refused", why: expect.stringContaining("The reaction set is unknown") });
  expect(v.calls.filter((c) => c.name === "slack_search_public")).toHaveLength(0);

  // A search with terms is Slack's.
  const terms = await call({ keywords: ["deploy"], account: "two" });
  expect(terms.kind).toBe("ok");
  expect(v.calls.filter((c) => c.name === "slack_search_public").map((c) => [c.authorization, c.arguments])).toEqual([["Bearer xoxp-two", { keywords: ["deploy"] }]]);
}, 60_000);
