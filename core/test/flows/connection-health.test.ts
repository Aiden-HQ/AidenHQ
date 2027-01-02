import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, TaskId, type WorkspaceId } from "../../src/kinds/index.ts";
import { createMcp, netPolicy, reportNeed, reportStatus } from "../../src/modhost/index.ts";
import { until } from "../until.ts";
import { closeSignin, setup } from "../signin-world.ts";

// A connection's health comes from real use: every vendor exchange says whether the vendor answered. Not answering opens an
// outage (`problem` with when it began) once two exchanges in a row found no answer, and the next answer clears it (and the
// count); a single failed call among answered ones is a blip and changes nothing; only a refused sign-in asks for a reconnect; a 401
// renews the exact credential sent once (one that can't be renewed is asked about once more), and a write is never sent twice.

afterEach(closeSignin);

const ref = (ws: WorkspaceId) => ({ ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const });

type Credentials = Parameters<typeof createMcp>[0]["credentials"];

// A connected sign-in to the fake vendor, its token good for an hour; `read` is an agent's read of its `ping`.
async function connected(name = "sgn-dyn") {
  const s = await setup({ kernelCredentials: true });
  const ws = s.w.ws;
  const put = async (c: string, renewable = true) => {
    const t = s.v.seed();
    await s.w.host.credentials.put(c, "default", { access_token: t.access_token, ...(renewable ? { refresh_token: t.refresh_token } : {}), client_id: "client-test", token_endpoint: `${s.v.base}/token`, expires_at: Date.now() + 3_600_000 });
    return t.access_token;
  };
  const token = await put(name);
  const read = (c = name) => s.w.host.tools.read(ref(ws), { connection: c, tool: "ping", args: {} });
  const row = async (c = name) => (await s.w.q("select status, problem, outage_since, app_refused from core.connections where workspace_id = $1 and name = $2", [ws, c]))[0];
  const calls = (method: string, tok?: string) => s.v.stats.mcp.filter((m) => m.method === method && (tok === undefined || m.token === tok)).length;
  // The kernel's own MCP client on this vendor, for what an agent's read can't drive: a write, a deadline, a caller's end.
  const client = (timeoutMs = 300_000, credentials: Partial<Credentials> = {}) =>
    createMcp({
      net: netPolicy({ allow: [`127.0.0.1:${s.v.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] }),
      credentials: { ...s.w.host.credentials, ...credentials },
      target: () => ({ url: `${s.v.base}/mcp`, headers: {}, credential: true, timeoutMs }),
    });
  return { s, token, put, read, row, calls, client };
}

test("a vendor that answers 502 reads Not answering, retrying, and its next answer clears it", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { status: 502 } : undefined);
  expect(await c.read()).toMatchObject({ kind: "failed" });
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
  await c.read();
  expect(await c.row()).toMatchObject({ status: "problem", outage_since: expect.any(Date) });
  // Still failing keeps when it began.
  const since = (await c.row())?.outage_since;
  await c.read();
  expect((await c.row())?.outage_since).toEqual(since);
  delete c.s.v.cfg.mcp;
  expect(await c.read()).toMatchObject({ kind: "ok" });
  expect(await c.row()).toMatchObject({ status: "connected", problem: null, outage_since: null });
});

test("a rate limit is the vendor answering: it opens no outage and clears one", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { status: 429 } : undefined);
  await c.read();
  expect(await c.row()).toMatchObject({ status: "connected", problem: null, outage_since: null });
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { status: 502 } : undefined);
  await c.read();
  await c.read();
  expect(await c.row()).toMatchObject({ status: "problem" });
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { status: 429 } : undefined);
  await c.read();
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
});

test("a tool-level error is the vendor answering, and clears an outage", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { status: 503 } : undefined);
  await c.read();
  await c.read();
  expect(await c.row()).toMatchObject({ status: "problem" });
  delete c.s.v.cfg.mcp;
  c.s.v.cfg.toolResult = { isError: true, content: [{ type: "text", text: "no such channel" }] };
  expect(await c.read()).toMatchObject({ kind: "failed", answered: true });
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
});

test("an answer leaves a problem the module raised alone", async () => {
  const c = await connected();
  await c.s.w.q("update core.connections set status = 'problem', problem = 'keeps hanging' where workspace_id = $1 and name = 'sgn-dyn'", [c.s.w.ws]);
  expect(await c.read()).toMatchObject({ kind: "ok" });
  expect(await c.row()).toMatchObject({ status: "problem", problem: "keeps hanging", outage_since: null });
});

test("no answer within the connection's own time is unavailable; a caller's end or its short remainder is not", async () => {
  const c = await connected();
  let release!: () => void;
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { hold: new Promise<void>((resolve) => (release = resolve)) } : undefined);
  const call = (o: { timeoutMs?: number; signal?: AbortSignal }, own?: number) => c.client(own).request("sgn-dyn", "default", "tools/call", { name: "ping", arguments: {} }, { write: false, ...o });
  // The caller ended the call: nothing is said of the vendor.
  const ended = new AbortController();
  const cut = call({ signal: ended.signal });
  await until("the call reached the vendor", async () => c.calls("tools/call") >= 1);
  ended.abort();
  expect((await cut).kind).not.toBe("ok");
  // A caller's own deadline, shorter than the connection's time: nothing either.
  expect((await call({ timeoutMs: 50 })).kind).not.toBe("ok");
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
  // The connection's whole time ran out: the vendor is not answering.
  expect((await call({}, 200)).kind).not.toBe("ok");
  expect((await call({}, 200)).kind).not.toBe("ok");
  expect(await c.row()).toMatchObject({ status: "problem", outage_since: expect.any(Date) });
  release();
});

test("a read answered 401 renews its own sign-in once and is answered", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" && r.token === c.token ? { status: 401 } : undefined);
  expect(await c.read()).toMatchObject({ kind: "ok" });
  expect(c.s.v.stats.refresh).toBe(1);
  expect(c.calls("tools/call", c.token)).toBe(1);
  expect(c.calls("tools/call")).toBe(2);
  expect(await c.row()).toMatchObject({ status: "connected" });
});

test("a session opening answered 401 renews too, and a write whose session never opened is then sent once", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.token === c.token ? { status: 401 } : undefined);
  const r = await c.client().request("sgn-dyn", "default", "tools/call", { name: "ping", arguments: {} }, { write: true });
  expect(r.kind).toBe("ok");
  expect(c.s.v.stats.refresh).toBe(1);
  expect(c.calls("tools/call")).toBe(1);
});

test("a write answered 401 is never sent again; the renewed sign-in serves the next call", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" && r.token === c.token ? { status: 401 } : undefined);
  const mcp = c.client();
  const r = await mcp.request("sgn-dyn", "default", "tools/call", { name: "ping", arguments: {} }, { write: true });
  expect(r).toMatchObject({ kind: "http", status: 401 });
  expect(c.calls("tools/call")).toBe(1);
  expect(c.s.v.stats.refresh).toBe(1);
  expect((await mcp.request("sgn-dyn", "default", "tools/call", { name: "ping", arguments: {} }, { write: false })).kind).toBe("ok");
  expect(c.calls("tools/call", c.token)).toBe(1);
  expect(await c.row()).toMatchObject({ status: "connected" });
});

test("concurrent 401s on one account make one refresh", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" && r.token === c.token ? { status: 401 } : undefined);
  let release!: () => void;
  c.s.v.cfg.hold = new Promise<void>((resolve) => (release = resolve));
  const reads = [c.read(), c.read(), c.read()];
  // Every read was refused before the one refresh is answered.
  await until("three refusals and a refresh", async () => c.calls("tools/call", c.token) === 3 && c.s.v.stats.refresh === 1);
  release();
  for (const r of await Promise.all(reads)) expect(r).toMatchObject({ kind: "ok" });
  expect(c.s.v.stats.refresh).toBe(1);
});

test("a 401 whose refresh is refused asks for a reconnect", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.token === c.token ? { status: 401 } : undefined);
  c.s.v.cfg.revoked = true;
  expect(await c.read()).toMatchObject({ kind: "failed", unauthorized: true });
  expect(await c.row()).toMatchObject({ status: "needs_connect", outage_since: null });
});

test("a token that can't be renewed asks for a reconnect only when the vendor refuses it twice", async () => {
  const c = await connected();
  const token = await c.put("sgn-dyn", false);
  let refusals = 1;
  c.s.v.cfg.mcp = (r) => (r.token === token && r.method === "tools/call" && refusals-- > 0 ? { status: 401 } : undefined);
  expect(await c.read()).toMatchObject({ kind: "ok" });
  expect(await c.row()).toMatchObject({ status: "connected" });
  refusals = Infinity;
  expect(await c.read()).toMatchObject({ kind: "failed", unauthorized: true });
  expect(await c.row()).toMatchObject({ status: "needs_connect" });
});

test("a refusal older than a newer answer signs nothing out, and recording one never holds a call that has ended", async () => {
  const c = await connected();
  await c.put("sgn-dyn", false);
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { status: 401 } : undefined);
  const creds = c.s.w.host.credentials;
  const call = (renew: NonNullable<Credentials["renew"]>, signal?: AbortSignal) =>
    c.client(300_000, { renew }).request("sgn-dyn", "default", "tools/call", { name: "ping", arguments: {} }, { write: false, ...(signal ? { signal } : {}) });
  // Another call that began later is answered while this one's second refusal is on its way.
  await call(async (b) => {
    if (b.confirmed) await creds.observe("sgn-dyn", "ok", Date.now() + 1, "it answered");
    return creds.renew(b);
  });
  expect(await c.row()).toMatchObject({ status: "connected" });
  const ended = new AbortController();
  expect(await call((b) => (b.confirmed ? (ended.abort(), new Promise(() => undefined)) : creds.renew(b)), ended.signal)).toMatchObject({ kind: "http", status: 401 });
  expect(ended.signal.aborted).toBe(true);
});

test("a sign-in the vendor takes again comes back by itself, with the connections that borrow it", async () => {
  const c = await connected("sgn-lend");
  c.s.v.cfg.mcp = () => ({ status: 401 });
  c.s.v.cfg.revoked = true;
  await c.read("sgn-lend");
  expect([await c.row("sgn-lend"), await c.row("sgn-use")]).toMatchObject([{ status: "needs_connect" }, { status: "needs_connect" }]);
  const now = Date.now();
  // Only the one that holds the sign-in is asked about; never one that was never signed in to.
  expect(await c.s.w.host.signin.recheckProblems({ now })).toEqual(["sgn-lend"]);
  expect(await c.row("sgn-lend")).toMatchObject({ status: "needs_connect" });
  delete c.s.v.cfg.mcp;
  c.s.v.cfg.revoked = false;
  await c.s.w.host.signin.recheckProblems({ now: now + 61_000 });
  expect([await c.row("sgn-lend"), await c.row("sgn-use")]).toMatchObject([{ status: "connected", problem: null }, { status: "connected", problem: null }]);
});

test("a 401 whose refresh is not answered, or a renewed sign-in refused again, is the vendor failing", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" ? { status: 401 } : undefined);
  c.s.v.cfg.failRefresh = 99;
  await c.read();
  await c.read();
  expect(await c.row()).toMatchObject({ status: "problem", outage_since: expect.any(Date) });
  // The vendor is back but refuses every token: one refresh, then not a reconnect.
  await c.s.w.q("update core.connections set status = 'connected', problem = null, outage_since = null where workspace_id = $1 and name = 'sgn-dyn'", [c.s.w.ws]);
  c.s.v.cfg.failRefresh = 0;
  const before = c.s.v.stats.refresh;
  await c.read();
  await c.read();
  expect(c.s.v.stats.refresh).toBe(before + 2);
  expect(await c.row()).toMatchObject({ status: "problem", outage_since: expect.any(Date) });
});

test("an older failure that lands after a newer answer changes nothing, and a lines-only write keeps the outage clock", async () => {
  const c = await connected();
  const ws = c.s.w.ws;
  const t0 = Date.now();
  const observe = c.s.w.host.credentials.observe;
  await observe("sgn-dyn", "ok", t0 + 10, "it answered");
  await observe("sgn-dyn", "unavailable", t0, "late");
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
  await observe("sgn-dyn", "unavailable", t0 + 20, "down");
  await observe("sgn-dyn", "unavailable", t0 + 30, "down");
  const since = (await c.row())?.outage_since;
  expect(since).toEqual(new Date(t0 + 30));
  await c.s.w.core.store.tx((tx) => reportNeed(tx, ws, "sgn-dyn", "sso", { label: "SSO", value: "authorize it" }));
  expect(await c.row()).toMatchObject({ status: "problem", outage_since: since });
});

test("a check never offers a reconnect for an outage, and a saved token is no proof it ended", async () => {
  const c = await connected();
  await c.put("sgn-lend");
  await c.s.w.q("update core.connections set status = 'problem', problem = 'not answering', outage_since = now(), last_ok_at = now() where workspace_id = $1 and name = 'sgn-use'", [c.s.w.ws]);
  // An HTTP route with no probe of its own: its address answering, whatever it says, is what shows it is back.
  c.s.v.cfg.apiStatus = 503;
  const now = Date.now();
  expect(await c.s.w.host.signin.check("sgn-use")).toMatchObject({ ok: false, outage: true, fix: "it is retried by itself; no need to reconnect" });
  expect(await c.s.w.host.signin.recheckProblems({ now })).toEqual(["sgn-use"]);
  expect(await c.row("sgn-use")).toMatchObject({ status: "problem", outage_since: expect.any(Date) });
  c.s.v.cfg.apiStatus = 404;
  await c.s.w.host.signin.recheckProblems({ now: now + 61_000 });
  expect(await c.row("sgn-use")).toMatchObject({ status: "connected", outage_since: null });
});

test("a hung vendor never holds up another's recovery", async () => {
  const c = await connected("sgn-dyn");
  const other = await c.put("sgn-loop");
  await c.s.w.q("update core.connections set status = 'problem', problem = 'not answering', outage_since = now(), last_ok_at = now() where workspace_id = $1 and name = any($2)", [c.s.w.ws, ["sgn-dyn", "sgn-loop"]]);
  let release!: () => void;
  const hung = new Promise<void>((resolve) => (release = resolve));
  c.s.v.cfg.mcp = (r) => (r.token === c.token ? { hold: hung } : undefined);
  const pass = c.s.w.host.signin.recheckProblems();
  await until("the other vendor's recovery", async () => (await c.row("sgn-loop"))?.status === "connected");
  expect(c.calls("tools/list", other)).toBeGreaterThan(0);
  release();
  expect((await pass).sort()).toEqual(["sgn-dyn", "sgn-loop"]);
});

test("the outage notice comes once per outage after 24 h, and an answer resets the clock", async () => {
  const c = await connected();
  const ws = c.s.w.ws;
  const hour = 3_600_000;
  const t0 = Date.UTC(2026, 0, 10, 1);
  await c.s.w.q("update core.connections set status = 'problem', problem = 'not answering', outage_since = $2 where workspace_id = $1 and name = 'sgn-dyn'", [ws, new Date(t0)]);
  const notices = async () => Number((await c.s.w.q("select count(*)::int as n from events.log where source = 'connections' and source_id like 'outage:sgn-dyn:%'"))[0]?.n);
  const report = (now: number) => c.s.w.host.signin.reportOutages({ now });
  expect(await report(t0 + 23 * hour)).toEqual([]);
  expect(await report(t0 + 24 * hour)).toEqual(["sgn-dyn"]);
  expect(await report(t0 + 25 * hour)).toEqual([]);
  await report(t0 + 48 * hour);
  expect(await notices()).toBe(1);
  // An answer ends the outage; a new one starts its own day and is told again.
  expect(await c.read()).toMatchObject({ kind: "ok" });
  await c.s.w.q("update core.connections set status = 'problem', problem = 'not answering', outage_since = $2 where workspace_id = $1 and name = 'sgn-dyn'", [ws, new Date(t0 + 49 * hour)]);
  expect(await report(t0 + 50 * hour)).toEqual([]);
  expect(await report(t0 + 73 * hour)).toEqual(["sgn-dyn"]);
  expect(await notices()).toBe(2);
});

test("a second account's trouble leaves the connection's health to its default account", async () => {
  const c = await connected();
  const t = c.s.v.seed();
  await c.s.w.host.credentials.put("sgn-dyn", "work", { access_token: t.access_token, refresh_token: t.refresh_token, client_id: "client-test", token_endpoint: `${c.s.v.base}/token`, expires_at: Date.now() + 3_600_000 });
  c.s.v.cfg.mcp = (r) => (r.method === "tools/call" && r.token === t.access_token ? { status: 503 } : undefined);
  expect((await c.client().request("sgn-dyn", "work", "tools/call", { name: "ping", arguments: {} }, { write: false })).kind).toBe("http");
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
});

test("a rate-limited MCP opening leaves the connection's health alone", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = () => ({ status: 429 });
  expect(await c.read()).toMatchObject({ kind: "failed" });
  expect(await c.row()).toMatchObject({ status: "connected", problem: null, outage_since: null });
});

test("one failed call among answered ones is a blip: no outage, and an answer between resets the count", async () => {
  const c = await connected();
  const t0 = Date.now();
  const observe = c.s.w.host.credentials.observe;
  await observe("sgn-dyn", "unavailable", t0, "blip");
  expect(await c.row()).toMatchObject({ status: "connected", problem: null, outage_since: null });
  await observe("sgn-dyn", "ok", t0 + 10, "it answered");
  await observe("sgn-dyn", "unavailable", t0 + 20, "blip");
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
  await observe("sgn-dyn", "ok", t0 + 30, "it answered");
  await observe("sgn-dyn", "unavailable", t0 + 40, "blip");
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
});

test("two no-answer failures in a row open the outage", async () => {
  const c = await connected();
  const t0 = Date.now();
  const observe = c.s.w.host.credentials.observe;
  await observe("sgn-dyn", "unavailable", t0, "down");
  await observe("sgn-dyn", "unavailable", t0 + 10, "down");
  expect(await c.row()).toMatchObject({ status: "problem", outage_since: expect.any(Date) });
});

test("a refused sign-in asks for a reconnect at once, not after a second failure", async () => {
  const c = await connected();
  c.s.v.cfg.mcp = (r) => (r.token === c.token ? { status: 401 } : undefined);
  c.s.v.cfg.revoked = true;
  expect(await c.read()).toMatchObject({ kind: "failed", unauthorized: true });
  expect(await c.row()).toMatchObject({ status: "needs_connect" });
});

test("two reports of one exchange count once, and a sign-in report starts the count over", async () => {
  const c = await connected();
  const t0 = Date.now();
  const observe = c.s.w.host.credentials.observe;
  await observe("sgn-dyn", "unavailable", t0, "down");
  await observe("sgn-dyn", "unavailable", t0, "down");
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
  await c.s.w.core.store.tx((tx) => reportStatus(tx, c.s.w.ws, "sgn-dyn", { status: "needs_connect", observedAt: t0 + 5 }));
  await c.s.w.core.store.tx((tx) => reportStatus(tx, c.s.w.ws, "sgn-dyn", { status: "connected", observedAt: t0 + 6 }));
  await observe("sgn-dyn", "unavailable", t0 + 10, "down");
  expect(await c.row()).toMatchObject({ status: "connected", outage_since: null });
});
