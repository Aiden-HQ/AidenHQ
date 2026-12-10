import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:net";
import { serviceName } from "../../src/kinds/index.ts";
import { createMcp, netPolicy, ownServiceUrl } from "../../src/modhost/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";

// The kernel's MCP client at its seam: what a caller learns of each request, above all whether a write left.
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
afterEach(async () => {
  await vendor?.close();
  vendor = undefined;
});

const TOOLS = [{ name: "search", inputSchema: { type: "object" } }, { name: "send", inputSchema: { type: "object" } }];
const call = (name: string, args: unknown = {}) => ({ name, arguments: args });

async function world(o: { sse?: boolean; url?: string; port?: number; headers?: () => Promise<Record<string, string> | undefined> } = {}) {
  if (!o.url) vendor = await fakeMcp({ tools: TOOLS, ...(o.sse ? { sse: true } : {}) });
  const url = o.url ?? vendor?.url ?? "";
  const port = o.port ?? vendor?.port ?? 0;
  const mcp = createMcp({
    net: netPolicy({ allow: [`127.0.0.1:${port}`], allowHttp: true }),
    credentials: { headers: o.headers ?? (async () => ({ authorization: "Bearer test-key-not-real" })) },
    target: () => ({ url, headers: {}, credential: true, timeoutMs: 5_000 }),
  });
  return { mcp, v: vendor };
}

for (const sse of [false, true]) {
  test(`concurrent calls on one session each get their own answer (${sse ? "sse" : "json"})`, async () => {
    const { mcp, v } = await world({ sse });
    if (!v) throw new Error("no vendor");
    v.state.answer = (c) => ({ result: v.text(`answer ${JSON.stringify(c.arguments)}`) });
    const rs = await Promise.all([1, 2, 3, 4].map((n) => mcp.request("c", "default", "tools/call", call("search", { n }), { write: false })));
    expect(rs).toEqual([1, 2, 3, 4].map((n) => ({ kind: "ok", result: v.text(`answer {"n":${n}}`) })));
    expect(new Set(v.calls.map((c) => c.session)).size).toBe(1);
    expect(v.calls[0]?.authorization).toBe("Bearer test-key-not-real");
    mcp.reset();
  }, 20_000);
}

test("a 200 that ends without the reply: a read asks again on a new session, a write is lost and never resent", async () => {
  const { mcp, v } = await world({ sse: true });
  if (!v) throw new Error("no vendor");
  let first = true;
  v.state.answer = () => (first ? ((first = false), { unanswered: true }) : { result: v.text("found") });
  const t0 = Date.now();
  expect(await mcp.request("c", "default", "tools/call", call("search"), { write: false })).toEqual({ kind: "ok", result: v.text("found") });
  expect(Date.now() - t0).toBeLessThan(2_000);
  expect(v.calls).toHaveLength(2);
  expect(v.calls[1]?.session).not.toBe(v.calls[0]?.session);
  v.state.answer = () => ({ unanswered: true });
  expect(await mcp.request("c", "default", "tools/call", call("send"), { write: true })).toMatchObject({ kind: "lost" });
  expect(v.calls).toHaveLength(3);
  mcp.reset();
}, 20_000);

test("a dropped connection is lost; JSON-RPC and HTTP refusals carry their codes; a vendor-ended session is session_ended for a write", async () => {
  const { mcp, v } = await world();
  if (!v) throw new Error("no vendor");
  v.state.answer = () => ({ drop: true });
  expect(await mcp.request("c", "default", "tools/call", call("send"), { write: true })).toMatchObject({ kind: "lost" });
  v.state.answer = () => ({ rpcError: { code: -32602, message: "bad args" } });
  expect(await mcp.request("c", "default", "tools/call", call("send"), { write: true })).toMatchObject({ kind: "rpc_error", code: -32602, message: expect.stringContaining("bad args") });
  v.state.answer = () => ({ status: 403, body: "no" });
  expect(await mcp.request("c", "default", "tools/call", call("send"), { write: true })).toEqual({ kind: "http", status: 403, body: "no" });
  v.forget();
  v.state.answer = () => ({ result: v.text("ok") });
  const before = v.calls.length;
  expect(await mcp.request("c", "default", "tools/call", call("send"), { write: true })).toEqual({ kind: "session_ended" });
  expect(v.calls).toHaveLength(before);
  expect(await mcp.request("c", "default", "tools/call", call("send"), { write: true })).toEqual({ kind: "ok", result: v.text("ok") });
  mcp.reset();
}, 20_000);

test("an oversized reply is too_big", async () => {
  const { mcp, v } = await world({ sse: true });
  if (!v) throw new Error("no vendor");
  v.state.answer = () => ({ result: v.text("x".repeat(9 * 1024 * 1024)) });
  expect(await mcp.request("c", "default", "tools/call", call("search"), { write: true })).toMatchObject({ kind: "too_big" });
  mcp.reset();
}, 20_000);

test("nothing listening is not_sent; a slow credential is held to the call's deadline", async () => {
  const port = await new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => r(typeof a === "object" && a ? a.port : 0));
    });
  });
  const closed = await world({ url: `http://127.0.0.1:${port}/mcp`, port });
  expect(await closed.mcp.request("c", "default", "tools/call", call("send"), { write: true })).toMatchObject({ kind: "not_sent" });
  // A connection with no credential for the account sends nothing and says so as an authorization need.
  const signedOut = await world({ headers: async () => undefined });
  expect(await signedOut.mcp.request("c", "default", "tools/call", call("search"), { write: false })).toMatchObject({ kind: "not_sent", unauthorized: true });
  expect(signedOut.v?.calls).toEqual([]);
  const slow = await world({ headers: () => new Promise(() => undefined) });
  const t0 = Date.now();
  expect(await slow.mcp.request("c", "default", "tools/call", call("send"), { write: true, timeoutMs: 300 })).toMatchObject({ kind: "not_sent" });
  expect(Date.now() - t0).toBeLessThan(2_000);
  expect(slow.v?.calls).toEqual([]);
}, 20_000);

test("every vendor answer is redacted of the credential this call sent, the shortest one included, though it rotates meanwhile", async () => {
  // The first call's credential is the shortest key held; every later lookup gets a rotated one.
  let lookups = 0;
  const { mcp, v } = await world({ headers: async () => (lookups++ === 0 ? { authorization: "Bearer k-8abcde" } : { authorization: "Bearer rotated-key-0123456789" }) });
  if (!v) throw new Error("no vendor");
  const vendorState = v.state;
  let seen = "";
  const echo = (f: (key: string) => ReturnType<typeof vendorState.answer>) => (vendorState.answer = (c) => f((seen = String(c.authorization))));
  echo((key) => ({ rpcError: { code: -32000, message: `bad key ${key.split(" ").at(-1) ?? ""}` } }));
  const r = await mcp.request("c", "default", "tools/call", call("search"), { write: false });
  expect(seen).toBe("Bearer k-8abcde");
  expect(r).toEqual({ kind: "rpc_error", code: -32000, message: expect.stringMatching(/bad key <redacted>$/) });
  echo((key) => ({ status: 401, body: `${"x".repeat(1990)}${encodeURIComponent(key)}` }));
  expect(await mcp.request("c", "default", "tools/call", call("search"), { write: true })).toEqual({ kind: "http", status: 401, body: `${"x".repeat(1990)}<redacted>` });
  echo((key) => ({ result: { content: [{ type: "text", text: `hello ${key}` }], structuredContent: { [key]: key } } }));
  expect(await mcp.request("c", "default", "tools/call", call("search"), { write: false })).toEqual({ kind: "ok", result: { content: [{ type: "text", text: "hello <redacted>" }], structuredContent: { "<redacted>": "<redacted>" } } });
  mcp.reset();
}, 20_000);

test("a module's own service is the one plain-http, private address a connection reaches, and only by the kernel's own derivation", async () => {
  vendor = await fakeMcp({ tools: TOOLS });
  const v = vendor;
  v.state.answer = () => ({ result: v.text("found") });
  // A service name on the module's network: `localhost` stands in for the container name Docker's DNS answers.
  const url = `http://localhost:${v.port}/mcp`;
  // `localhost` stands in for the container name; its loopback answers are the test allow-list's, as a test vendor's always are.
  const net = () => netPolicy({ allow: [`127.0.0.1:${v.port}`, `::1:${v.port}`] });
  const make = (own: boolean, at = url) =>
    createMcp({ net: net(), credentials: { headers: async () => ({ authorization: "Bearer primer_pat_test-not-real" }) }, target: () => ({ url: at, headers: {}, credential: true, timeoutMs: 5_000, ...(own ? { own: true } : {}) }) });
  // Anything else: no credential over plain http, and no private address.
  expect(await make(false).request("c", "default", "tools/call", call("search"), { write: false })).toMatchObject({ kind: "not_sent" });
  const ownMcp = make(true);
  expect(await ownMcp.request("c", "default", "tools/call", call("search"), { write: false })).toEqual({ kind: "ok", result: v.text("found") });
  expect(v.calls.at(-1)?.authorization).toBe("Bearer primer_pat_test-not-real");
  ownMcp.reset();
  // An address literal is never a service name, so it stays refused even so.
  const literal = make(true, `http://127.0.0.1:${v.port}/mcp`);
  expect(await literal.request("c", "default", "tools/call", call("search"), { write: false })).not.toMatchObject({ kind: "ok" });
  literal.reset();
}, 20_000);

test("only the connection's own module's declared service, at its port, over http, is its own service", () => {
  const services = { "primer-server": { port: 3000 } };
  const at = (host: string, scheme = "http") => `${scheme}://${host}/mcp`;
  expect(ownServiceUrl("primer", services, at(`${serviceName("primer", "primer-server")}:3000`))).toBe(true);
  expect(ownServiceUrl("primer", services, at(`${serviceName("primer", "primer-server")}:3001`))).toBe(false);
  expect(ownServiceUrl("primer", services, at(`${serviceName("primer", "primer-server")}:3000`, "https"))).toBe(false);
  expect(ownServiceUrl("primer", services, at(`u:p@${serviceName("primer", "primer-server")}:3000`))).toBe(false);
  // Another module's service, or the same name under another module, is not this one's.
  expect(ownServiceUrl("evil", services, at(`${serviceName("primer", "primer-server")}:3000`))).toBe(false);
  expect(ownServiceUrl("primer", services, at(`${serviceName("monitoring", "grafana")}:3000`))).toBe(false);
  expect(ownServiceUrl("primer", undefined, at(`${serviceName("primer", "primer-server")}:3000`))).toBe(false);
});

test("an own-service name resolves only to a private address: metadata, link-local and host ranges are refused before the credential is sent", async () => {
  for (const address of ["169.254.169.254", "0.0.0.0", "127.0.0.1", "fe80::1"]) {
    const net = netPolicy({ lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }] });
    const mcp = createMcp({ net, credentials: { headers: async () => ({ authorization: "Bearer primer_pat_test-not-real" }) }, target: () => ({ url: "http://primer-primer-server:3000/mcp", headers: {}, credential: true, timeoutMs: 2_000, own: true }) });
    expect(await mcp.request("c", "default", "tools/call", call("search"), { write: false })).toMatchObject({ kind: "not_sent", why: expect.stringContaining("refused") });
    mcp.reset();
  }
  // A private address on the module network is not refused for where it is (it is only unreachable here).
  const net = netPolicy({ lookup: async () => [{ address: "10.5.0.7", family: 4 }, { address: "fd00::7", family: 6 }] });
  const mcp = createMcp({ net, credentials: { headers: async () => ({ authorization: "Bearer primer_pat_test-not-real" }) }, target: () => ({ url: "http://primer-primer-server:3000/mcp", headers: {}, credential: true, timeoutMs: 2_000, own: true }) });
  const r = await mcp.request("c", "default", "tools/call", call("search"), { write: false });
  expect(r.kind === "not_sent" ? r.why : "").not.toContain("resolves elsewhere");
  mcp.reset();
}, 20_000);
