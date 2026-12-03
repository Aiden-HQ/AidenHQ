// The shared connector end to end: two MCP connections and an HTTP one from one process, config from a fake kernel,
// the revision binding, and the HTTP destination policy.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import pino from "pino";
import { afterAll, describe, expect, it } from "bun:test";
import { createStore, type Served } from "../src/config.js";
import { createPolicy, target } from "../src/policy.js";
import { createConnector } from "../src/server.js";

const dir = mkdtempSync(join(tmpdir(), "connector-"));
const file = (name: string, value: string) => (writeFileSync(join(dir, name), value), join(dir, name));
const addr = (s: HttpServer) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
const listen = (s: HttpServer) => new Promise<string>((r) => (s.listening ? r(addr(s)) : s.listen(0, "127.0.0.1", () => r(addr(s)))));
const log = pino({ level: "silent" });
const servers: HttpServer[] = [];
afterAll(() => servers.forEach((s) => s.close()));

let upstreamCalls = 0;
const obj = { type: "object" as const, properties: {} };
const vendor = (tools: string[]) =>
  createServer(async (req, res) => {
    if (req.headers["x-api-key"] !== "k") return void res.writeHead(401).end();
    const server = new Server({ name: "v", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map((name) => ({ name, description: "Does it.", inputSchema: obj })) }));
    server.setRequestHandler(CallToolRequestSchema, async () => (upstreamCalls++, { content: [{ type: "text" as const, text: "done" }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });

let api = { hits: [] as string[] };
const fakeApi = createServer((req, res) => {
  api.hits.push(`${req.method} ${req.url}`);
  if (req.url?.startsWith("/v1/moved")) return void res.writeHead(302, { location: "/v1/elsewhere" }).end();
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ auth: req.headers["x-token"], url: req.url }));
});

let list: Served[] = [];
let stateDir = "";
const kernel = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ connections: list })));
servers.push(vendor([]), fakeApi, kernel);

const rpc = async (base: string, path: string, method: string, params: unknown = {}, headers: Record<string, string> = {}) => {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer svc", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: r.status, body: r.status === 200 ? await r.json() : undefined };
};
const names = (r: { body: { result: { tools: { name: string }[] } } }) => r.body.result.tools.map((t) => t.name);

async function start() {
  const kernelUrl = await listen(kernel);
  const connector = createConnector({
    store: createStore({ kernelUrl, tokenFile: file("tok", "t"), log, ttlMs: 60_000 }),
    policy: createPolicy({ kernelUrl, allow: ["127.0.0.1"] }),
    log,
    stateDir: (stateDir = mkdtempSync(join(tmpdir(), "connector-state-"))),
    serviceKey: "svc",
    authKey: "auth",
    caller: async () => ({}),
  });
  servers.push(connector);
  return listen(connector);
}
const base = { module: "m", revision: 1, instructions: "Untrusted." };

describe("connector", () => {
  it("serves two MCP connections and an HTTP one, with lead lines and `deny`", async () => {
    const a = vendor(["search", "drop_all"]);
    const b = vendor(["lookup"]);
    servers.push(a, b);
    const [ua, ub, ux] = [await listen(a), await listen(b), await listen(fakeApi)];
    const key = { mode: "header" as const, header: "x-api-key", secret_file: file("k", "k") };
    list = [
      { ...base, name: "acme", kind: "mcp", url: ua, auth: key, lead: { search: "Start here." }, deny: ["drop_all"] },
      { ...base, name: "beta", kind: "mcp", url: ub, auth: key },
      { ...base, name: "api", kind: "http", url: `${ux}/v1`, auth: { mode: "header", header: "x-token", secret_file: file("t2", "s3cret") } },
    ];
    const at = await start();
    const acme = await rpc(at, "/c/acme/mcp", "tools/list");
    expect(names(acme as never)).toEqual(["search"]);
    expect(acme.body.result.tools[0].description).toBe("Start here. Does it.");
    expect(names((await rpc(at, "/c/beta/mcp", "tools/list")) as never)).toEqual(["lookup"]);
    const before = upstreamCalls;
    expect((await rpc(at, "/c/acme/mcp", "tools/call", { name: "drop_all", arguments: {} })).body.result.isError).toBe(true);
    expect(upstreamCalls).toBe(before);
    expect((await rpc(at, "/c/acme/mcp", "tools/call", { name: "search", arguments: {} })).body.result.content[0].text).toBe("done");
    expect((await rpc(at, "/c/acme/mcp", "tools/list", {}, { authorization: "Bearer nope" })).status).toBe(401);
    const tools = await (await fetch(`${at}/c/acme/tools`, { method: "POST", headers: { authorization: "Bearer svc" } })).json();
    expect(tools.live).toBe(true);

    expect(names((await rpc(at, "/c/api/mcp", "tools/list")) as never)).toEqual(["get", "request"]);
    api = { hits: [] };
    const got = await rpc(at, "/c/api/mcp", "tools/call", { name: "get", arguments: { path: "/items", query: { q: "x" } } });
    expect(got.body.result.content[0].text).toContain(`"auth":"s3cret","url":"/v1/items?q=x"`);
    const put = await rpc(at, "/c/api/mcp", "tools/call", { name: "request", arguments: { method: "post", path: "/items", body: { a: 1 } } });
    expect(put.body.result.content[0].text).toContain("HTTP 200");
    expect(api.hits).toEqual(["GET /v1/items?q=x", "POST /v1/items"]);
    const readViaRequest = await rpc(at, "/c/api/mcp", "tools/call", { name: "request", arguments: { method: "GET", path: "/items" } });
    expect(readViaRequest.body.result.isError).toBe(true);
    // A redirect is returned, never followed.
    api = { hits: [] };
    const moved = await rpc(at, "/c/api/mcp", "tools/call", { name: "get", arguments: { path: "/moved" } });
    expect(moved.body.result.content[0].text).toContain("HTTP 302");
    expect(api.hits).toEqual(["GET /v1/moved"]);
  });

  it("refuses a call whose revision isn't current, without forwarding", async () => {
    const v = vendor(["search"]);
    servers.push(v);
    list = [{ ...base, name: "acme", kind: "mcp", url: await listen(v), auth: { mode: "header", header: "x-api-key", secret_file: file("k", "k") } }];
    const at = await start();
    const before = upstreamCalls;
    const stale = await rpc(at, "/c/acme/mcp", "tools/call", { name: "search", arguments: {} }, { "x-aidenhq-revision": "99" });
    expect(stale.body.result.isError).toBe(true);
    expect(stale.body.result.content[0].text).toContain("changed");
    expect(upstreamCalls).toBe(before);
    expect((await rpc(at, "/c/acme/mcp", "tools/call", { name: "search", arguments: {} }, { "x-aidenhq-revision": "1" })).body.result.content[0].text).toBe("done");
  });

  it("a header Test uses the draft file the kernel names for it (two tests of one name never share a key), and a header Test with no draft is refused", async () => {
    const v = vendor(["search"]);
    servers.push(v);
    const u = await listen(v);
    const at = await start();
    // The kernel stages `acme.draft-<hex>.secret` beside a live connection's key and names it; the vendor only accepts `k`.
    writeFileSync(join(stateDir, "acme.draft-0123456789abcdef01234567.secret"), "k");
    const ok = await fetch(`${at}/discover`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify({ name: "acme", kind: "mcp", url: u, auth: { mode: "header", header: "x-api-key" }, draft: "acme.draft-0123456789abcdef01234567" }) });
    expect((await ok.json() as { ok: boolean }).ok).toBe(true);
    const missing = await fetch(`${at}/discover`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify({ name: "acme", kind: "mcp", url: u, auth: { mode: "header", header: "x-api-key" } }) });
    expect(missing.status).toBe(400);
  });

  it("its /auth/status reports the address its session is for, so a saved address is in use once it differs from before the save", async () => {
    const v = vendor(["search"]);
    servers.push(v);
    const u = await listen(v);
    list = [{ ...base, name: "acme", kind: "mcp", url: u, auth: { mode: "none" } }];
    const at = await start();
    // Its own address, exactly as saved: the board waits for this one after a save, not only on a moved `since`.
    expect((await (await fetch(`${at}/c/acme/auth/status`, { headers: { authorization: "Bearer auth" } })).json() as { address?: string }).address).toBe(u);
  });

  it("its /auth/status reports an address only for a literal URL or a secret declared setup.address, never a credential-bearing file", async () => {
    const bare = file("addr", "https://acme.example.com/mcp");
    const cred = file("cred", "https://user:pw@acme.example.com/mcp?token=x");
    list = [
      { ...base, name: "literal", kind: "mcp", url: "https://acme.example.com/mcp", auth: { mode: "none" } },
      { ...base, name: "declared", kind: "mcp", url_file: bare, address: true, auth: { mode: "none" } },
      { ...base, name: "plain", kind: "mcp", url_file: bare, auth: { mode: "none" } },
      { ...base, name: "creds", kind: "mcp", url_file: cred, address: true, auth: { mode: "none" } },
    ];
    const at = await start();
    const status = async (name: string) => (await (await fetch(`${at}/c/${name}/auth/status`, { headers: { authorization: "Bearer auth" } })).json()) as { address?: string };
    expect((await status("literal")).address).toBe("https://acme.example.com/mcp");
    // A secret the module declares `setup.address: true` is the owner's address; one it didn't may carry a credential in its path.
    expect((await status("declared")).address).toBe("https://acme.example.com/mcp");
    expect((await status("plain")).address).toBeUndefined();
    // Even a declared address is withheld when it carries a user, a query or a fragment.
    expect((await status("creds")).address).toBeUndefined();
  });

  it("checks an MCP server's address as the HTTP API's: a platform address is refused before a connect or a call", async () => {
    const at = await start();
    // Discover: refused before the owner's key is sent anywhere.
    const bad = await fetch(`${at}/discover`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify({ name: "acme", kind: "mcp", url: "http://169.254.169.254/mcp", auth: { mode: "none" } }) });
    const out = await bad.json() as { ok: boolean; error?: string };
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/refused the address/);
    // A saved connection whose address resolves there: its call is refused, and nothing reaches it.
    list = [{ ...base, name: "meta", kind: "mcp", url: "http://169.254.169.254/mcp", auth: { mode: "none" } }];
    const before = upstreamCalls;
    const call = await rpc(at, "/c/meta/mcp", "tools/call", { name: "search", arguments: {} });
    expect(call.body.result.isError).toBe(true);
    expect(call.body.result.content[0].text).toMatch(/refused the address/);
    expect(upstreamCalls).toBe(before);
  });

  it("holds the HTTP destination policy", async () => {
    const policy = createPolicy({ kernelUrl: "http://10.231.0.1:3130" });
    await expect(policy.resolve("169.254.169.254")).rejects.toThrow(/refused/);
    await expect(policy.resolve("127.0.0.1")).rejects.toThrow(/refused/);
    await expect(policy.resolve("10.231.0.1")).rejects.toThrow(/refused/);
    const root = new URL("https://api.example.com/v1");
    expect(() => target(root, "/v1", "/a/../../admin")).toThrow(/segments/);
    expect(() => target(root, "/v1", "/%2e%2e/admin")).toThrow(/segments/);
    expect(() => target(root, "/v1", "//evil.com/x")).toThrow();
    expect(() => target(root, "/v1", "https://evil.com/x")).toThrow();
    expect(target(root, "/v1", "items", { a: 1 }).href).toBe("https://api.example.com/v1/items?a=1");
  });
});
