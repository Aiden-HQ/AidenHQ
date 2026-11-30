import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { servedTool } from "../src/admission.js";
import { interceptReactionSearch, planReactionSearch, scanMyReactions, userIdOf } from "../src/reactions.js";
import { upstreamArgs } from "../src/slack.js";
import { servedSignedIn } from "@aidenhq/sdk/vendor/needs";
import { createVendorProxy, type VendorProxy } from "@aidenhq/sdk/vendor/proxy";

const ME = "U0OWNER01";
const stateDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-reactions-"));
  writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "xoxp-user", user_id: ME, team_id: "T1", scope: "search:read.public,search:read.private,search:read.im,search:read.mpim,reactions:read" }));
  return dir;
};

/** A reactions.list answer body. */
const page = (items: unknown[], next?: string) => ({ ok: true, items, ...(next ? { response_metadata: { next_cursor: next } } : { response_metadata: { next_cursor: "" } }) });

/** One `reactions.list` item: a message carrying `emoji`, reacted to by `users`. */
const item = (channel: string, ts: string, emoji = "pushpin", users = [ME], extra: Record<string, unknown> = {}) => ({
  type: "message",
  channel,
  message: { ts, text: `text ${ts}`, user: "U0OTHER1", reactions: [{ name: emoji, count: users.length, users }], ...extra },
});

/** A fake Slack: each call answers the next page, and records what was asked. */
function fakeSlack(pages: unknown[]) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    const u = String(url);
    calls.push(u);
    const index = calls.length - 1;
    const body = pages[index];
    if (body === undefined) return Response.json({ ok: false, error: "unexpected_page" }, { status: 200 });
    return Response.json(body);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** A fake Slack keyed by the cursor it was asked for ("start" for none): what a real resumable feed does. */
function fakeSlackByCursor(pages: Record<string, unknown>) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    const u = new URL(String(url));
    calls.push(String(url));
    const page = u.searchParams.get("page");
    const key = u.searchParams.get("cursor") ?? (page === "1" || page === null ? "start" : `page:${page}`);
    const body = pages[key];
    return Response.json(body ?? { ok: false, error: `unexpected_page_${key}` });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("planReactionSearch", () => {
  it("answers a filters-only hasmy:: search from reactions.list, with the caller's limit", () => {
    expect(planReactionSearch("slack_search_public_and_private", { filters: "hasmy::pushpin:", limit: 40 })).toEqual({ kind: "mine", emoji: "pushpin", filter: "hasmy::pushpin:", publicOnly: false, limit: 40 });
    expect(planReactionSearch("slack_search_public", { filters: "  hasmy::eyes:  " })).toEqual({ kind: "mine", emoji: "eyes", filter: "hasmy::eyes:", publicOnly: true });
  });

  it("passes every call that carries a term clause, or no reaction filter, straight through", () => {
    for (const [name, args] of [
      ["slack_search_public", { query: "deploy rollback" }],
      ["slack_search_public", { keywords: ["<@U1>"], filters: "hasmy::pushpin:" }],
      ["slack_search_public", { filters: "hasmy::pushpin:", natural_language_query: "things I said" }],
      ["slack_search_public", { filters: "in:<#C1> after:2026-11-08" }],
      ["slack_read_thread", { channel_id: "C1", ts: "1.2", filters: "hasmy::pushpin:" }],
    ] as const) {
      expect(planReactionSearch(name, args as Record<string, unknown>)).toEqual({ kind: "pass" });
    }
  });

  it("recognizes the same search when the caller puts the modifier in query, as the intake scan has", () => {
    expect(planReactionSearch("slack_search_public_and_private", { query: "hasmy::pushpin:" })).toMatchObject({ kind: "mine", emoji: "pushpin" });
    // A query with any real term in it is the search tool's, not this path's.
    expect(planReactionSearch("slack_search_public", { query: "deploy hasmy::pushpin:" })).toEqual({ kind: "pass" });
    expect(planReactionSearch("slack_search_public", { query: "in:<#C1> hasmy::pushpin:" })).toMatchObject({ kind: "unsupported" });
  });

  it("names the unsupported filter for has::, an extra modifier, or more than one reaction filter", () => {
    expect(planReactionSearch("slack_search_public", { filters: "has::pushpin:" })).toMatchObject({ kind: "unsupported", filter: "has::pushpin:" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin: in:<#C1>" })).toMatchObject({ kind: "unsupported", filter: "hasmy::pushpin: in:<#C1>" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin: hasmy::eyes:" })).toMatchObject({ kind: "unsupported", filter: "hasmy::pushpin: hasmy::eyes:" });
  });

  it("never answers a reaction-shaped filter it can't compute: an odd emoji name, an array filter, or a top-level date bound", () => {
    // `+1` is a real emoji name: only a token that isn't the documented shape is refused.
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::+1:" })).toMatchObject({ kind: "mine", emoji: "+1" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::push pin:" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin" })).toMatchObject({ kind: "unsupported", filter: "hasmy::pushpin" });
    expect(planReactionSearch("slack_search_public", { filters: ["hasmy::pushpin:"] })).toMatchObject({ kind: "mine", emoji: "pushpin" });
    expect(planReactionSearch("slack_search_public", { filters: ["hasmy::pushpin:", "in:<#C1>"] })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", after: "2026-11-01" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", before: "2026-11-01" })).toMatchObject({ kind: "unsupported" });
    // A Unix timestamp sent as a number is a bound too; it must not be dropped and answered as the whole set.
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", after: 1761955200 })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", before: 1761955200 })).toMatchObject({ kind: "unsupported" });
    // A negated modifier in a modifier-only query has no term clause either, and an excluded reaction isn't computable.
    expect(planReactionSearch("slack_search_public", { query: "hasmy::pushpin: -in:<#C1>" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin: -hasmy::eyes:" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { query: "in:<#C1>", filters: "-hasmy::eyes:" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", content_types: "files" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public_and_private", { filters: "hasmy::pushpin:", channel_types: "im,mpim" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", content_types: "messages" })).toMatchObject({ kind: "mine" });
  });
});

describe("scanMyReactions", () => {
  const plan = { emoji: "pushpin" };

  it("follows next_cursor to the last page and reports the set complete", async () => {
    const { fetchImpl, calls } = fakeSlack([
      page([item("C1", "1.1"), item("C2", "2.2")], "cursor-2"),
      page([item("C3", "3.3")], "cursor-3"),
      page([item("C4", "4.4")]),
    ]);
    const scan = await scanMyReactions(plan, { authorization: "Bearer xoxp-user", userId: ME }, { fetchImpl });
    expect(scan).toEqual({
      ok: true,
      messages: [
        { channel: "C1", ts: "1.1", text: "text 1.1", user: "U0OTHER1" },
        { channel: "C2", ts: "2.2", text: "text 2.2", user: "U0OTHER1" },
        { channel: "C3", ts: "3.3", text: "text 3.3", user: "U0OTHER1" },
        { channel: "C4", ts: "4.4", text: "text 4.4", user: "U0OTHER1" },
      ],
      nextCursor: null,
    });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("full=true");
    expect(calls[0]).not.toContain("cursor=");
    expect(calls[1]).toContain("cursor=cursor-2");
    expect(calls[2]).toContain("cursor=cursor-3");
  });

  it("keeps only the signed-in user's own reactions, dropping other emoji, other users and duplicates", async () => {
    const { fetchImpl, calls } = fakeSlack([
      page(
        [
          item("C1", "1.1"),
          item("C1", "1.1"), // the same message again, one item per reaction
          item("C1", "1.1", "eyes"), // another emoji
          item("C2", "2.2", "pushpin", ["U0SOMEONE"]), // someone else's reaction
          item("C2", "2.2", "pushpin", ["U0SOMEONE", ME]), // this user is among them: kept
          { type: "file", file: { id: "F1" } }, // not a message
          { type: "message", channel: "C3", message: { ts: "3.3", reactions: [{ name: "pushpin", users: ["U0SOMEONE"] }] } },
        ],
        "next-1",
      ),
      page([item("C1", "1.1"), item("C4", "4.4")]),
    ]);
    const scan = await scanMyReactions({ emoji: "pushpin", limit: 25 }, { authorization: "Bearer xoxp-user", userId: ME }, { fetchImpl });
    expect(scan).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C1", ts: "1.1" }), expect.objectContaining({ channel: "C2", ts: "2.2" }), expect.objectContaining({ channel: "C4", ts: "4.4" })], nextCursor: null });
    // A small result limit never shrinks the upstream page: the fetch size stays at the default floor.
    expect(calls[0]).toContain("limit=200");
  });

  it("a public-only scan drops private channels and DMs; the all-channels one drops kinds the sign-in has no search scope for", async () => {
    const fetchImpl = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/conversations.info")) {
        const channel = u.searchParams.get("channel");
        if (channel === "C1") return Response.json({ ok: true, channel: { id: "C1", is_channel: true } });
        if (channel === "D1") return Response.json({ ok: true, channel: { id: "D1", is_im: true } });
        if (channel === "G1") return Response.json({ ok: true, channel: { id: "G1", is_private: true } });
        return Response.json({ ok: false, error: "channel_not_found" });
      }
      return Response.json(page([item("C1", "1.1"), item("D1", "2.2"), item("G1", "3.3")]));
    }) as unknown as typeof fetch;
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    // The public-only tool shows only public channels even when private scopes are granted too.
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public", "search:read.private", "search:read.im", "search:read.mpim"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    // No im/mpim search scope granted: the all-channels scan drops the DM and the private channel too.
    expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public", "search:read.private", "search:read.im"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }, { channel: "D1", ts: "2.2" }, { channel: "G1", ts: "3.3" }] });
    const unclassified = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/conversations.info")) return Response.json({ ok: false, error: "channel_not_found" });
      return Response.json(page([item("C9", "9.9")]));
    }) as unknown as typeof fetch;
    // A channel Slack won't describe is simply not shown, never a failed public search.
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl: unclassified })).toMatchObject({ ok: true, messages: [] });
    // A missing metadata scope means we can't tell what the channel is: the set is unknown, not silently short.
    const noScope = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/conversations.info")) return Response.json({ ok: false, error: "missing_scope" });
      return Response.json(page([item("C1", "1.1")]));
    }) as unknown as typeof fetch;
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl: noScope })).toMatchObject({ ok: false });
    // A missing_scope answer that names the kind (`needed`) still scopes the conversation: a public-only search drops
    // the DM it couldn't describe, and keeps the public channel, instead of failing the whole set.
    const noImScope = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/conversations.info")) {
        if (u.searchParams.get("channel") === "D1") return Response.json({ ok: false, error: "missing_scope", needed: "im:read" });
        return Response.json({ ok: true, channel: { id: u.searchParams.get("channel"), is_channel: true } });
      }
      return Response.json(page([item("C1", "1.1"), item("D1", "2.2")]));
    }) as unknown as typeof fetch;
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl: noImScope })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    // The same answer in an all-channels scan: the DM is a kind the sign-in has no search scope for, so it is dropped.
    expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl: noImScope })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    // With the im scope granted it could be shown, but Slack never said what it is. A missing permission can't be fixed
    // by a cursor, so the scan reports it (with the verified C1 riding along) instead of a successful page: the DM is
    // never guessed in, and the owner learns to reconnect.
    const unresolved = await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public", "search:read.im"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl: noImScope });
    expect(unresolved).toMatchObject({ ok: false, error: "missing_scope", needed: "im:read", messages: [{ channel: "C1", ts: "1.1" }] });
    // A transient failure (not a scope answer) leaves the set unknown instead of silently short.
    const flaky = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/conversations.info")) return new Response("down", { status: 503 });
      return Response.json(page([item("C1", "1.1")]));
    }) as unknown as typeof fetch;
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { authorization: "Bearer x", userId: ME }, { fetchImpl: flaky })).toMatchObject({ ok: false });
  });

  it("stops at the caller's limit and hands back the cursor for the next unread page, so nothing is skipped", async () => {
    const { fetchImpl, calls } = fakeSlackByCursor({
      start: page([item("C1", "1.1"), item("C2", "2.2")], "after-two"),
      "after-two": page([item("C3", "3.3"), item("C4", "4.4")], "after-four"),
      "after-four": page([item("C5", "5.5")]),
    });
    const first = await scanMyReactions({ emoji: "pushpin", limit: 2 }, { authorization: "Bearer x", userId: ME }, { fetchImpl });
    expect(first).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C1" }), expect.objectContaining({ channel: "C2" })], nextCursor: expect.any(String) });
    const second = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: (first as { nextCursor: string }).nextCursor }, { authorization: "Bearer x", userId: ME }, { fetchImpl });
    expect(second).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C3" }), expect.objectContaining({ channel: "C4" })], nextCursor: expect.any(String) });
    // The last page is reached and the set is exhausted: only then is the cursor null.
    const third = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: (second as { nextCursor: string }).nextCursor }, { authorization: "Bearer x", userId: ME }, { fetchImpl });
    expect(third).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C5" })], nextCursor: null });
    // A continuation re-walks from the start and skips by identity, so the feed is read more than once by design.
    expect(calls.filter((c) => c.includes("reactions.list")).length).toBeGreaterThan(3);
  });

  it("carries Slack's needed scope on a missing_scope failure, so it is a permission, not an outage", async () => {
    const refused = (async () => Response.json({ ok: false, error: "missing_scope", needed: "reactions:read" })) as unknown as typeof fetch;
    expect(await scanMyReactions(plan, { authorization: "Bearer x", userId: ME }, { fetchImpl: refused })).toMatchObject({ ok: false, error: "missing_scope", needed: "reactions:read" });
  });

});

describe("servedTool", () => {
  const live = (names: string[]) => ({ result: { tools: names.map((name) => ({ name, annotations: { readOnlyHint: true } })) } });
  const ask = (answers: Record<string, unknown>) => async (path: string) => answers[path] as Record<string, any> | undefined;

  it("refuses when the live full catalog shows the read endpoint excluded every tool", async () => {
    // Slack is reachable (the full catalog is live) and /mcp/read answers an empty list twice: the proxy's read rule
    // genuinely excluded everything, so this is a confirmed refusal, not an outage to retry.
    const probe = ask({ "/mcp/read": live([]), "/mcp": live(["slack_search_public"]) });
    expect(await servedTool(true, "slack_search_public", probe, () => "k")).toEqual({ served: false, confirmed: true });
  });

  it("serves a read that both the live catalog and the read rule admit", async () => {
    const probe = ask({ "/mcp/read": live(["slack_search_public"]), "/mcp": live(["slack_search_public"]) });
    expect(await servedTool(true, "slack_search_public", probe, () => "k")).toEqual({ served: true, confirmed: true });
  });
});

/** A stored sign-in as the workspaces file holds it, from a test's token.json. */
const stored = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);

describe("userIdOf", () => {
  it("reads the user id, and is undefined when it is missing", () => {
    expect(userIdOf(stored(join(stateDir(), "token.json")))).toBe(ME);
    expect(userIdOf({ access_token: "xoxp-user" } as never)).toBeUndefined();
    expect(userIdOf(undefined)).toBeUndefined();
  });
});

// The interception end to end: a fake upstream MCP, a real proxy, and a call that must never reach the vendor.
describe("interception through the proxy", () => {
  const log = pino({ level: "silent" });
  const seen: string[] = [];
  let vendor: HttpServer;
  let proxy: VendorProxy;
  let base = "";
  let dir = "";
  let upstream = "";
  let slackCalls = 0;
  // Two pages of reactions: C1 on "more", then C2, then the end of the set. Every channel here is public.
  const slack = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/conversations.info")) return Response.json({ ok: true, channel: { id: u.searchParams.get("channel"), is_channel: true } });
    slackCalls++;
    // Keyed by the cursor, like a real feed: page one (no cursor) then the page "more" names.
    return Response.json(u.searchParams.get("cursor") === "more" ? page([item("C2", "2.2")]) : page([item("C1", "1.1")], "more"));
  }) as unknown as typeof fetch;
  const listen = (s: HttpServer) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

  beforeAll(async () => {
    vendor = createServer(async (req, res) => {
      const server = new Server({ name: "vendor", version: "1" }, { capabilities: { tools: {} } });
      const schema = { type: "object" as const, properties: { query: { type: "string" }, filters: { type: "string" }, keywords: { type: "array" } } };
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          { name: "slack_search_public", inputSchema: schema, annotations: { readOnlyHint: true } },
          { name: "slack_search_public_and_private", inputSchema: schema, annotations: { readOnlyHint: true } },
        ],
      }));
      server.setRequestHandler(CallToolRequestSchema, async (r) => {
        seen.push(r.params.name);
        return { content: [{ type: "text", text: JSON.stringify({ upstream: true, arguments: r.params.arguments }) }] };
      });
      const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => void t.close());
      await server.connect(t);
      await t.handleRequest(req, res);
    });
    dir = stateDir();
    upstream = await listen(vendor);
    proxy = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({ authorization: "Bearer x" }), refresh: async () => {}, status: () => ({ state: "ok", since: "" }), mark: () => {}, signedIn: () => true },
      log,
      serviceKey: "svc",
      readKey: "rd",
      reads: ["slack_search_public", "slack_search_public_and_private"],
      caller: async (req) => { if (req.headers["x-aidenhq-caller"] !== "ok") throw new Error("no caller assertion"); },
      instructions: "test",
      stateDir: dir,
      hooks: { args: (name, args) => upstreamArgs(name, args) },
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "token.json")), headers: async () => ({ authorization: "Bearer xoxp-user" }), state: "ok" }), served: async (_r, n) => ({ served: n.startsWith("slack_search_public"), confirmed: true }), serviceKey: "svc", readKey: "rd", caller: async (r) => { if (r.headers["x-aidenhq-caller"] !== "ok") throw new Error("no caller assertion"); }, fetchImpl: slack }),
    });
    base = await listen(proxy);
  });
  afterAll(() => { proxy.close(); vendor.close(); });

  async function rpc(path: string, key: string, name: string, args: Record<string, unknown>, caller?: string) {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(caller ? { "x-aidenhq-caller": caller } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }
  const payload = (body: any) => JSON.parse(body.result.content[0].text);
  beforeEach(() => { slackCalls = 0; });

  it("answers a filters-only hasmy:: call from reactions.list and never calls the upstream search tool", async () => {
    seen.length = 0;
    const r = await rpc("/mcp", "svc", "slack_search_public_and_private", { filters: "hasmy::pushpin:" }, "ok");
    expect(r.body.id).toBe(7);
    expect(servedSignedIn(r.body.result)).toBe(true);
    expect(payload(r.body)).toEqual({ messages: [{ channel: "C1", ts: "1.1", text: "text 1.1", user: "U0OTHER1" }, { channel: "C2", ts: "2.2", text: "text 2.2", user: "U0OTHER1" }], next_cursor: null });
    expect(seen).toEqual([]);
  });

  it("honours the caller's limit through the proxy and hands back a cursor that continues the set", async () => {
    seen.length = 0;
    // The fake Slack has two pages (C1 then C2). A limit of 1 returns C1 with a continuation, not the whole set.
    const first = await rpc("/mcp", "svc", "slack_search_public_and_private", { filters: "hasmy::pushpin:", limit: 1 }, "ok");
    const firstPayload = payload(first.body);
    expect(firstPayload.messages).toEqual([expect.objectContaining({ channel: "C1", ts: "1.1" })]);
    expect(firstPayload.next_cursor).toEqual(expect.any(String));
    const second = await rpc("/mcp", "svc", "slack_search_public_and_private", { filters: "hasmy::pushpin:", limit: 1, cursor: firstPayload.next_cursor }, "ok");
    expect(payload(second.body)).toEqual({ messages: [expect.objectContaining({ channel: "C2", ts: "2.2" })], next_cursor: null });
    expect(seen).toEqual([]);
  });

  it("serves the read endpoint for the read key, and refuses a call without the kernel's caller assertion", async () => {
    seen.length = 0;
    const read = await rpc("/mcp/read", "rd", "slack_search_public", { filters: "hasmy::pushpin:" });
    expect(payload(read.body).messages).toHaveLength(2);
    const refused = await rpc("/mcp", "svc", "slack_search_public", { filters: "hasmy::pushpin:" });
    expect(refused.body.result).toMatchObject({ isError: true });
    expect(payload(refused.body)).toMatchObject({ error: "refused", set: "unknown" });
    expect(seen).toEqual([]);
  });

  it("refuses on /mcp/read where the proxy would not serve the tool", async () => {
    const strict = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({ authorization: "Bearer x" }), refresh: async () => {}, status: () => ({ state: "ok", since: "" }), mark: () => {}, signedIn: () => true },
      log,
      readKey: "rd",
      reads: ["slack_search_public", "slack_search_public_and_private"],
      caller: async () => ({}),
      instructions: "test",
      stateDir: dir,
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "token.json")), headers: async () => ({ authorization: "Bearer xoxp-user" }), state: "ok" }), served: async () => ({ served: false, confirmed: true }), readKey: "rd", caller: async () => ({}) }),
    });
    const strictBase = await listen(strict);
    const res = await fetch(`${strictBase}/mcp/read`, { method: "POST", headers: { authorization: "Bearer rd", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slack_search_public", arguments: { filters: "hasmy::pushpin:" } } }) });
    const body = (await res.json()) as any;
    expect(body.result).toMatchObject({ isError: true });
    expect(payload(body)).toMatchObject({ error: "refused" });
    // A tools/list on the read endpoint is not a tool call: it reaches the proxy and lists the reads it serves.
    const list = await fetch(`${strictBase}/mcp/read`, { method: "POST", headers: { authorization: "Bearer rd", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
    expect(((await list.json()) as any).result.tools.map((t: any) => t.name)).toEqual(["slack_search_public", "slack_search_public_and_private"]);
    strict.close();
  });

  it("refuses on /mcp where the proxy would not serve the tool, never answering from the Web API alone", async () => {
    const unlisted = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({ authorization: "Bearer x" }), refresh: async () => {}, status: () => ({ state: "ok", since: "" }), mark: () => {}, signedIn: () => true },
      log,
      serviceKey: "svc",
      caller: async () => ({}),
      instructions: "test",
      stateDir: dir,
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "token.json")), headers: async () => ({ authorization: "Bearer xoxp-user" }), state: "ok" }), served: async () => ({ served: false, confirmed: true }), serviceKey: "svc", caller: async () => ({}) }),
    });
    const unlistedBase = await listen(unlisted);
    const res = await fetch(`${unlistedBase}/mcp`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slack_search_public", arguments: { filters: "hasmy::pushpin:" } } }) });
    const body = (await res.json()) as any;
    expect(body.result).toMatchObject({ isError: true });
    expect(payload(body)).toMatchObject({ error: "refused", set: "unknown" });
    unlisted.close();
  });

  it("reports a missing reactions:read permission as a scope need, not as Slack being disconnected", async () => {
    const noReactions = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({ authorization: "Bearer x" }), refresh: async () => {}, status: () => ({ state: "ok", since: "" }), mark: () => {}, signedIn: () => true },
      log,
      serviceKey: "svc",
      caller: async () => ({}),
      instructions: "test",
      stateDir: dir,
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "token.json")), headers: async () => ({ authorization: "Bearer xoxp-user" }), state: "ok" }), serviceKey: "svc", caller: async () => ({}), fetchImpl: (async () => Response.json({ ok: false, error: "missing_scope", needed: "reactions:read" })) as unknown as typeof fetch }),
    });
    const base = await listen(noReactions);
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slack_search_public", arguments: { filters: "hasmy::pushpin:" } } }) });
    const body = (await res.json()) as any;
    expect(body.result.structuredContent).toMatchObject({ error: "needs_owner", need: { cause: "scope", scope: "reactions:read" } });
    noReactions.close();
  });

  it("returns an error result, not an empty page, when reactions.list fails", async () => {
    const broken = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({ authorization: "Bearer x" }), refresh: async () => {}, status: () => ({ state: "ok", since: "" }), mark: () => {}, signedIn: () => true },
      log,
      serviceKey: "svc",
      caller: async () => ({}),
      instructions: "test",
      stateDir: dir,
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "token.json")), headers: async () => ({ authorization: "Bearer xoxp-user" }), state: "ok" }), serviceKey: "svc", caller: async () => ({}), fetchImpl: (async () => Response.json({ ok: false, error: "ratelimited" })) as unknown as typeof fetch }),
    });
    const brokenBase = await listen(broken);
    const res = await fetch(`${brokenBase}/mcp`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slack_search_public", arguments: { filters: "hasmy::pushpin:" } } }) });
    const body = (await res.json()) as any;
    expect(body.result.isError).toBe(true);
    expect(payload(body)).toMatchObject({ error: "reactions_list_failed", set: "unknown" });
    broken.close();
  });

  it("answers needs_owner, not a plain error, when Slack refuses the sign-in or it is missing", async () => {
    const refused = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({ authorization: "Bearer x" }), refresh: async () => {}, status: () => ({ state: "ok", since: "" }), mark: () => {}, signedIn: () => true },
      log,
      serviceKey: "svc",
      caller: async () => ({}),
      instructions: "test",
      stateDir: dir,
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "token.json")), headers: async () => ({ authorization: "Bearer x" }), state: "ok" }), serviceKey: "svc", caller: async () => ({}), fetchImpl: (async () => Response.json({ ok: false, error: "token_revoked" })) as unknown as typeof fetch }),
    });
    const refusedBase = await listen(refused);
    const call = (base: string) => fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slack_search_public", arguments: { filters: "hasmy::pushpin:" } } }) }).then((r) => r.json() as any);
    expect((await call(refusedBase)).result.structuredContent).toMatchObject({ error: "needs_owner", need: { cause: "not_connected" } });
    refused.close();
    // No sign-in at all: the same needs_owner, and the set is never reported as empty.
    const none = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({}), refresh: async () => {}, status: () => ({ state: "missing", since: "" }), mark: () => {}, signedIn: () => true },
      log,
      serviceKey: "svc",
      caller: async () => ({}),
      instructions: "test",
      stateDir: dir,
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "absent.json")), headers: async () => ({}), state: "missing" }), serviceKey: "svc", caller: async () => ({}) }),
    });
    const noneBase = await listen(none);
    const body = await call(noneBase);
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ error: "needs_owner" });
    none.close();
    // Signed out on /mcp/read the proxy lists no reads: the refusal must still be the sign-in to fix, not "not a read".
    const signedOut = createVendorProxy({
      name: "Slack",
      upstream: new URL(`${upstream}/mcp`),
      auth: { headers: async () => ({}), refresh: async () => {}, status: () => ({ state: "expired", since: "" }), mark: () => {}, signedIn: () => false },
      log,
      readKey: "rd",
      reads: ["slack_search_public"],
      caller: async () => ({}),
      instructions: "test",
      stateDir: dir,
      routes: (req, res) => interceptReactionSearch(req, res, { signIn: () => ({ token: stored(join(dir, "token.json")), headers: async () => ({}), state: "expired" }), served: async () => ({ served: false, confirmed: true }), readKey: "rd", caller: async () => ({}) }),
    });
    const signedOutBase = await listen(signedOut);
    const readRes = await fetch(`${signedOutBase}/mcp/read`, { method: "POST", headers: { authorization: "Bearer rd", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slack_search_public", arguments: { filters: "hasmy::pushpin:" } } }) });
    const readBody = (await readRes.json()) as any;
    expect(readBody.result.structuredContent).toMatchObject({ error: "needs_owner", need: { cause: "not_connected" } });
    signedOut.close();
  });

});
