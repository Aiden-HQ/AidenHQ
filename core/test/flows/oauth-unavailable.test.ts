import { afterEach, expect, test } from "bun:test";
import { canonicalJson, writeDigest } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { canRefresh, createExecutor, createMcp, credentialStore, netPolicy, refresh, resolveConnections, signins, SignInError, SignInUnavailable, type NetPolicy, type StoredToken } from "../../src/modhost/index.ts";
import type { Registry } from "../../src/modhost/index.ts";
import { oauthServer } from "../fakes/oauth-server.ts";
import { fileVault } from "../file-vault.ts";

// A vendor's token endpoint during an outage: 502, 503, 504 or no answer is retried a few times and then reads
// "<vendor> is unavailable"; a 429 and a 4xx refusal are one attempt and unchanged, and the sign-in never lapses.

let vendor: ReturnType<typeof oauthServer> | undefined;
afterEach(() => vendor?.stop());

const waits: number[] = [];
const noWait = async (ms: number) => void waits.push(ms);

function setup(o: Parameters<typeof oauthServer>[0] = {}) {
  waits.length = 0;
  vendor = oauthServer(o);
  const v = vendor;
  const net = netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
  const issued = v.seed();
  const token: StoredToken = { access_token: issued.access_token, refresh_token: issued.refresh_token, client_id: "client-test", token_endpoint: `${v.base}/token` };
  const d = { net, vendor: "Example", wait: noWait };
  // Never a throw: the answer (a pair, `refused`, or the error class) is what a test inspects.
  const attempt = (t: StoredToken = token) => refresh(d, t).catch((err: unknown) => err);
  return { v, net, token, attempt };
}

// The token endpoint's replies to a refresh, each as one row: the answer, how many tries it took, and the waits between them.
const replies: { reply: string; cfg: Partial<ReturnType<typeof oauthServer>["cfg"]>; vendor?: Parameters<typeof oauthServer>[0]; out: unknown; tries: number; waits?: number[] }[] = [
  { reply: "a 502 twice and then a 200 returns a token after two waits", cfg: { failRefresh: 2 }, out: { token: "at-2", refresh: expect.stringMatching(/^rt-2-/) }, tries: 3, waits: [300, 900] },
  { reply: "a persistent 502 names the vendor after three tries", cfg: { failRefresh: 99 }, out: { unavailable: "Example is unavailable: its token endpoint answered 502 after 3 tries" }, tries: 3 },
  { reply: "a 429 is one attempt, the current SignInError", cfg: { rateLimit: true }, out: { error: "the token endpoint answered 429" }, tries: 1 },
  { reply: "a 400 invalid_grant is { refused } unchanged, after one attempt", cfg: { revoked: true }, out: { refused: "invalid_grant: Token has been expired or revoked" }, tries: 1 },
  // A single-use refresh token may have rotated on the attempt that 502'd, so the refusal after it is not proof of a dead grant.
  { reply: "a refusal after an ambiguous 502 reads as unavailable, never refused", cfg: { failThenRefuse: true, revoked: true }, out: { unavailable: "Example is unavailable: its token endpoint refused after a retry (invalid_grant: Token has been expired or revoked)" }, tries: 2 },
  { reply: "the same with the refusal answered as HTTP 200 and an error", cfg: { failThenRefuse: true, revoked: true }, vendor: { revoked200: true }, out: { unavailable: "Example is unavailable: its token endpoint refused after a retry (invalid_grant: Token has been expired or revoked)" }, tries: 2 },
];

test.each(replies)("$reply", async ({ cfg, vendor: opts, out, tries, waits: want }) => {
  const { v, token, attempt } = setup(opts);
  Object.assign(v.cfg, cfg);
  const got = await attempt();
  const seen = got instanceof SignInUnavailable ? { unavailable: got.message } : got instanceof SignInError ? { error: got.message } : "refused" in (got as object) ? got : { token: (got as StoredToken).access_token, refresh: (got as StoredToken).refresh_token };
  expect(seen).toEqual(out);
  expect(v.stats.refresh).toBe(tries);
  if (want) expect(waits).toEqual(want);
  // No reply above is proof the grant is dead except a plain refusal; the sign-in stays refreshable either way.
  expect(canRefresh(token)).toBe(true);
});

test("a token endpoint that never answers reads did not answer", async () => {
  const { v, token, attempt } = setup();
  const down: NetPolicy = { ...netOf(v), request: () => Promise.reject(new Error("the request ran past the call's deadline")) };
  const got = await refresh({ net: down, vendor: "Example", wait: noWait }, token).catch((err: unknown) => err);
  expect((got as Error).message).toBe("Example is unavailable: its token endpoint did not answer after 3 tries");
});

// A first attempt that uses its whole timeout must leave the next attempt a usable one: the budget keeps a floor for
// every try after the current one, so a hanging endpoint still gets retried inside the ~18 s sequence. A fake clock keeps
// this fast (no real waits).
test("a first attempt that times out leaves the next attempt a usable timeout", async () => {
  const { v, token } = setup();
  const upstream = netOf(v);
  let now = 1_000_000;
  const realNow = Date.now;
  const timeouts: number[] = [];
  let calls = 0;
  const hanging: NetPolicy = {
    ...upstream,
    request: (url, o) => {
      calls += 1;
      timeouts.push(o.timeoutMs);
      if (calls === 1) {
        now += o.timeoutMs;
        return Promise.reject(new Error("the request ran past the call's deadline"));
      }
      return upstream.request(url, o);
    },
  };
  Date.now = () => now;
  try {
    const got = await refresh({ net: hanging, vendor: "Example", wait: noWait }, token).catch((err: unknown) => err);
    expect(got).not.toBeInstanceOf(Error);
    expect(got).toMatchObject({ access_token: expect.stringContaining("at-") });
    expect(calls).toBe(2);
    // The second try kept the floor, so its own timeout is a real chance to answer rather than the leftover milliseconds.
    expect(timeouts[1]).toBeGreaterThanOrEqual(1_500);
  } finally {
    Date.now = realNow;
  }
});

// A connection's title names the vendor; a refresh's outage reaches the caller instead of reading as a missing sign-in.
test("the credential store names the connection's vendor and surfaces the outage, never lapsed", async () => {
  const { v, net, token } = setup();
  v.cfg.failRefresh = 99;
  const ws = WorkspaceId.parse(randomUUID());
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-oauth-vault-")));
  vault.put(
    `connections/${ws}/lightdash/default.json`,
    JSON.stringify({ ...token, expires_at: Date.now() - 1, endpoint: `${v.base}/mcp`, resource: `${v.base}/mcp`, auth: "oauth" }),
  );
  const ownerOf = () => ({ name: "lightdash", manifest: { title: "Lightdash", connections: { lightdash: { title: "Lightdash Cloud", transport: { kind: "mcp", url: `${v.base}/mcp`, auth: { kind: "oauth" } } } } } });
  const connection = (n: string) => resolveConnections([{ ...ownerOf(), tier: "official" } as never], () => undefined).get(n);
  const query = async () => ({ rows: [{ account: "default", is_default: true }] });
  const store = { query, tx: async (fn: (tx: unknown) => Promise<unknown>) => fn({ query }), pool: { query } };
  const creds = credentialStore({ store: store as never, ws, vault, registry: { connection, modules: new Map() } as unknown as Registry, net, wait: noWait });
  const got = await creds.get("lightdash").catch((err: unknown) => err);
  expect((got as Error).message).toBe("Lightdash Cloud is unavailable: its token endpoint answered 502 after 3 tries");
  expect(v.stats.refresh).toBe(3);
});

// A token still inside the 60 s refresh-ahead window but not yet run out keeps serving through an outage: one attempt,
// then the stored token, so a caller's deadline is not spent on retries the token does not need.
test("a proactive refresh of an unexpired token makes one attempt, then keeps serving it", async () => {
  const { v, net } = setup();
  v.cfg.failRefresh = 99;
  const ws = WorkspaceId.parse(randomUUID());
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-oauth-vault-")));
  const issued = v.seed();
  const decl = { title: "Lightdash Cloud", transport: { kind: "mcp", url: `${v.base}/mcp`, auth: { kind: "oauth" } } };
  const ownerOf = () => ({ name: "lightdash", manifest: { title: "Lightdash", connections: { lightdash: decl } } });
  const connection = (n: string) => resolveConnections([{ ...ownerOf(), tier: "official" } as never], () => undefined).get(n);
  // 30 s left: inside the refresh-ahead window, not yet run out.
  vault.put(`connections/${ws}/lightdash/default.json`, JSON.stringify({ access_token: issued.access_token, refresh_token: issued.refresh_token, client_id: "client-test", token_endpoint: `${v.base}/token`, expires_at: Date.now() + 30_000, endpoint: decl.transport.url, resource: decl.transport.url, auth: "oauth" }));
  const query = async () => ({ rows: [{ account: "default", is_default: true }] }) as never;
  const store = { query, tx: async (fn: (tx: unknown) => Promise<unknown>) => fn({ query }), pool: { query } };
  const creds = credentialStore({ store: store as never, ws, vault, registry: { connection, modules: new Map() } as unknown as Registry, net, wait: noWait });
  expect(await creds.get("lightdash")).toMatchObject({ value: issued.access_token });
  // One attempt, not three: the token did not need the retry sequence.
  expect(v.stats.refresh).toBe(1);
});

function netOf(v: ReturnType<typeof oauthServer>): NetPolicy {
  return netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
}

// The token file a refresh stores: the pair and its binding, no `expires_in` (the SDK's stored shape keeps `expires_at`).
function stored(v: ReturnType<typeof oauthServer>, endpoint: string) {
  const { access_token, refresh_token } = v.seed();
  return { access_token, refresh_token, expires_at: Date.now() - 1, endpoint, resource: endpoint, auth: "oauth", scope: "read", client_id: "client-test", token_endpoint: `${v.base}/token` };
}

// A lightdash-like MCP connection over the fake vendor, with a token due for a refresh the vendor can't answer.
function outageWorld(v: ReturnType<typeof oauthServer>, net: NetPolicy) {
  const ws = WorkspaceId.parse(randomUUID());
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-oauth-vault-")));
  const decl = { title: "Lightdash Cloud", transport: { kind: "mcp", url: `${v.base}/mcp`, auth: { kind: "oauth" } }, tools: { read: ["list_projects"], write: [] } };
  const ownerOf = () => ({ name: "lightdash", manifest: { title: "Lightdash", connections: { lightdash: decl } } });
  vault.put(
    `connections/${ws}/lightdash/default.json`,
    JSON.stringify(stored(v, decl.transport.url)),
  );
  const query = async () => ({ rows: [{ account: "default", is_default: true }] }) as never;
  const store = { query, tx: async (fn: (tx: unknown) => Promise<unknown>) => fn({ query }), pool: { query } };
  const registry = { connection: (n: string) => resolveConnections([{ ...ownerOf(), tier: "official" } as never], () => undefined).get(n), modules: new Map([["lightdash", { name: "lightdash", manifest: ownerOf().manifest }]]) } as unknown as Registry;
  const creds = credentialStore({ store: store as never, ws, vault, registry, net, wait: noWait });
  return { ws, vault, decl, ownerOf, registry, creds, store };
}

test("a read carries the outage sentence, not the connect hint", async () => {
  const { v, net } = setup();
  v.cfg.failRefresh = 99;
  const { ws, decl, creds } = outageWorld(v, net);
  const mcp = createMcp({ target: () => ({ url: decl.transport.url, headers: {}, credential: true, timeoutMs: 15_000 }), credentials: creds, net });
  const r = await mcp.request("lightdash", "default", "tools/call", { name: "list_projects", arguments: {} }, { write: false, timeoutMs: 15_000 });
  expect(r).toEqual({ kind: "not_sent", why: "Lightdash Cloud is unavailable: its token endpoint answered 502 after 3 tries" });
});

test("a write fails with the outage sentence, not the connect hint", async () => {
  const { v, net } = setup();
  v.cfg.failRefresh = 99;
  const { ws, decl, ownerOf, registry, creds } = outageWorld(v, net);
  const args = { limit: 5 };
  const rendered = { requests: [{ method: "POST", path: "/mcp", body: args }] };
  const row = {
    id: "w1", task_id: null, origin: { kind: "owner" }, claimant: null, connection: "lightdash", tool: "list_projects", account: null, args, rendered, digest: "", effect_key: "e1", authority: "owner", signed: null,
    offered: true, drift: null, signs: null,
  };
  row.digest = writeDigest(row);
  const query = async (sql: string) => (sql.includes("from core.writes") ? { rows: [row] } : { rows: [] });
  const store = { pool: { query }, tx: async (fn: (tx: unknown) => Promise<unknown>) => fn({ query }) };
  const mcp = createMcp({ target: () => ({ url: decl.transport.url, headers: {}, credential: true, timeoutMs: 15_000 }), credentials: creds, net });
  const executor = createExecutor({
    store: store as never, ws, registry, workers: {} as never, mcp, net,
    credentials: { headers: async (c) => creds.headers(c) }, creds, vault: {} as never,
  });
  const out = await executor.execute({ ws, writeId: "w1" as never, connection: "lightdash", tool: "list_projects", args, rendered, effectKey: "e1" });
  expect(out).toEqual({ outcome: "failed", error: "Lightdash Cloud is unavailable: its token endpoint answered 502 after 3 tries" });
});

// The live check (the owner's Test) reads the outage, never marks the sign-in expired, and names no reconnect.
test("a connection check shows the outage and never marks the sign-in needs_connect", async () => {
  const decl = { title: "Lightdash Cloud", transport: { kind: "mcp", url: "https://lightdash.example/mcp", auth: { kind: "oauth" } } };
  const ownerOf = () => ({ name: "lightdash", manifest: { title: "Lightdash", signins: [{ id: "lightdash", connection: "lightdash" }], connections: { lightdash: decl } } });
  const marked: string[] = [];
  const creds = { get: async () => { throw new SignInUnavailable("Lightdash Cloud is unavailable: its token endpoint answered 503 after 3 tries"); }, setStatus: async (c: string) => void marked.push(c) };
  const signin = signins({
    store: {} as never, ws: WorkspaceId.parse(randomUUID()), vault: {} as never,
    registry: { connection: (n: string) => resolveConnections([{ ...ownerOf(), tier: "official" } as never], () => undefined).get(n), modules: new Map([["lightdash", { name: "lightdash", manifest: ownerOf().manifest }]]) } as unknown as Registry,
    net: netPolicy({ allow: [], allowHttp: true }), creds: creds as never, probe: async () => ({ kind: "ok", result: {} }),
  });
  expect(await signin.check("lightdash")).toEqual({ ok: false, problem: "Lightdash Cloud is unavailable: its token endpoint answered 503 after 3 tries", fix: "try again when the vendor is back; no need to reconnect", outage: true });
  expect(marked).toEqual([]);
});

// A lookup that outlives the call is the vendor being slow, not a missing sign-in: never the connect hint.
test("an MCP credential lookup that runs past the call says the vendor may be down, not connect it", async () => {
  const mcp = createMcp({
    target: () => ({ url: "https://lightdash.example/mcp", headers: {}, credential: true, timeoutMs: 20 }),
    credentials: { headers: () => new Promise<Record<string, string> | undefined>(() => undefined) },
    net: netPolicy({ allow: [], allowHttp: true }),
  });
  const r = await mcp.request("lightdash", "default", "tools/call", { name: "list_projects", arguments: {} }, { write: false, timeoutMs: 20 });
  expect(r.kind).toBe("not_sent");
  if (r.kind !== "not_sent") throw r;
  expect(r.why).toContain("may be down");
  expect(r.why).not.toContain("connect it in Settings");
});
