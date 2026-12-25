import { afterEach, expect, test } from "bun:test";
import { boardPart } from "../../src/board/index.ts";
import { boardCaller } from "../board-world.ts";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, TaskId } from "../../src/kinds/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
import { until } from "../until.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// Connections the owner adds from the Board: served as one kernel-owned module, so their tools, grants, status and
// sign-in are the ordinary ones, and an HTTP API gets the kernel's own `get` and reviewed `request`.

let h: HostWorld | undefined;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await h?.close();
  h = undefined;
  for (const c of closers.splice(0)) await c();
}, 30_000);

const KEY = "sk-added-NEVER-RETURNED";

const reviewed: string[] = [];
const review: ReviewHook = async (r) => (reviewed.push(`${r.write.connection}.${r.write.tool}`), { decision: "approve", reason: "fine" });

async function setup(allow: string[], credentials: Record<string, Record<string, string>> = {}, o: { kernelCredentials?: boolean } = {}) {
  reviewed.length = 0;
  h = await hostWorld({ parts: { board: boardPart }, withBoard: { listen: { port: 0, hostname: "127.0.0.1" } }, dirs: { official: "/nonexistent" }, net: netPolicy({ allow, allowHttp: true }), credentials, review, ...(o.kernelCredentials ? { kernelCredentials: true } : {}) });
  const w = h;
  const owner = boardCaller(w);
  const call = async (method: "GET" | "POST", path: string, c: { input?: Record<string, unknown>; params?: Record<string, string> } = {}) => {
    const r = await owner.call(method, path, { input: c.input ?? {}, params: c.params ?? {} });
    return { status: r.status, body: r.body as Record<string, any> };
  };
  const ref = { ws: w.ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
  const render = (c: { connection: string; tool: string; args: unknown }) => {
    const r = w.host.tools.render;
    if (!r) throw new Error("the tool host renders no http writes");
    return r(ref, c);
  };
  // An agent's tool call, run inside an attempt the way the loop runs one, after granting it the tool.
  const agentCall = async (c: { connection: string; tool: string; args: unknown }): Promise<ToolResult> => {
    const agent = await w.agent(`a${randomUUID().slice(0, 8)}`);
    await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4)", [w.ws, agent, c.connection, c.tool]);
    let result: ToolResult | undefined;
    w.bodies.set(agent, async (a) => ((result = await a.tool(c.tool, c)), {}));
    await w.task(agent);
    return until(`${c.connection}.${c.tool} to answer`, async () => result, 20_000);
  };
  return { w, call, ref, render, agentCall };
}

test("an owner-added MCP server: try, save its tools, serve them, refresh, and remove it with everything it held", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "create_note", inputSchema: { type: "object" } }, { name: "delete_note", inputSchema: { type: "object" } }] });
  closers.push(() => vendor.close());
  const { w, call, ref, agentCall } = await setup([`127.0.0.1:${vendor.port}`]);

  const tried = (await call("POST", "/api/connections/added/try", { input: { kind: "mcp", url: vendor.url, auth: { mode: "none" } } })).body;
  expect(tried).toEqual({ ok: true, tools: [{ name: "search", description: "", proposed: "read" }, { name: "create_note", description: "", proposed: "write" }, { name: "delete_note", description: "", proposed: "destructive" }] });
  expect((await call("POST", "/api/connections/added/try", { input: { kind: "mcp", url: "ftp://x.test", auth: { mode: "none" } } })).body).toMatchObject({ ok: false });

  const tools = [{ name: "search", class: "read", on: true }, { name: "create_note", class: "write", on: true }, { name: "delete_note", class: "destructive", on: false }];
  const saved = await call("POST", "/api/connections/added", { input: { name: "notes", label: "Notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools, guide: "Search first." } });
  expect(saved).toEqual({ status: 200, body: { revision: 1 } });
  // Only the tools it offers are rows, classed as the owner said; a write declares it carries no signature.
  expect(await w.q("select tool, access, sends from core.tools where connection = 'notes' order by tool")).toEqual([
    { tool: "create_note", access: "write", sends: { none: "a tool the owner added: no field is known to carry a signature" } },
    { tool: "search", access: "read", sends: null },
  ]);
  const list = (await call("GET", "/api/connections")).body as { added: Record<string, unknown>[]; tiles: { name: string }[] };
  expect(list.added).toHaveLength(1);
  expect(list.added[0]).toMatchObject({ name: "notes", module: "connections", title: "Notes", def: { label: "Notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools, guide: "Search first.", reviewAll: false, revision: 1 } });
  expect(list.tiles.find((t) => t.name === "notes")).toBeUndefined();

  // Served like any connection, its schemas read at save: an agent's read reaches the vendor.
  await until("its tool list to be read", async () => (await w.q("select 1 from core.connections where name = 'notes' and checked_at is not null"))[0]);
  expect(await w.host.tools.read(ref, { connection: "notes", tool: "search", args: { q: "x" } })).toMatchObject({ kind: "ok" });
  expect(vendor.calls.map((c) => c.name)).toEqual(["search"]);
  const refreshed = await call("POST", "/api/connections/added/:name/refresh", { params: { name: "notes" } });
  expect(refreshed.body).toMatchObject({ revision: 1, tools: [{ name: "search", known: true }, { name: "create_note", known: true }, { name: "delete_note", known: false, proposed: "destructive" }] });

  // An agent's write reaches the vendor exactly once.
  expect(await agentCall({ connection: "notes", tool: "create_note", args: { title: "x" } })).toMatchObject({ kind: "ok" });
  expect(vendor.calls.map((c) => c.name)).toEqual(["search", "create_note"]);

  // A save names the revision it read; a stale one changes nothing.
  expect((await call("POST", "/api/connections/added", { input: { name: "notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools } })).body).toMatchObject({ code: "changed_since" });
  const on = tools.map((t) => ({ ...t, on: true }));
  expect((await call("POST", "/api/connections/added", { input: { name: "notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: on, revision: 1 } })).body).toEqual({ revision: 2 });
  expect((await w.q("select tool, review from core.tools where connection = 'notes' and tool = 'delete_note'"))[0]).toEqual({ tool: "delete_note", review: "ai" });

  // Removal takes its tools, grants and row with it.
  const agent = (await w.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'helper', 'Helper', 'm') returning id", [w.ws]))[0]?.id;
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'notes', 'search')", [w.ws, agent]);
  expect((await call("POST", "/api/connections/added/:name/remove", { params: { name: "notes" }, input: { revision: 1 } })).body).toMatchObject({ code: "changed_since" });
  expect((await call("POST", "/api/connections/added/:name/remove", { params: { name: "notes" }, input: { revision: 2 } })).body).toEqual({ ok: true });
  expect(await w.q("select 1 from core.connections where name = 'notes'")).toEqual([]);
  expect(await w.q("select 1 from core.tools where connection = 'notes'")).toEqual([]);
  expect(await w.q("select 1 from core.grants where connection = 'notes'")).toEqual([]);
  expect(await w.host.tools.read(ref, { connection: "notes", tool: "search", args: {} })).toMatchObject({ kind: "refused" });
}, 60_000);

test("saved with no tool on, as the Board's first step saves it: nothing is served, and Refresh right away lists what the server offers", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
  closers.push(() => vendor.close());
  const { w, call } = await setup([`127.0.0.1:${vendor.port}`], {}, { kernelCredentials: true });
  for (const [name, auth, value] of [["open_notes", { mode: "none" }, undefined], ["key_notes", { mode: "header", header: "Authorization" }, KEY]] as const) {
    expect((await call("POST", "/api/connections/added", { input: { name, kind: "mcp", url: vendor.url, auth, tools: [], ...(value ? { value } : {}) } })).status).toBe(200);
    const refreshed = await call("POST", "/api/connections/added/:name/refresh", { params: { name } });
    expect(refreshed.body).toMatchObject({ tools: [{ name: "search", proposed: "read", known: false }] });
  }
  expect(await w.q("select tool from core.tools where connection in ('open_notes', 'key_notes')")).toEqual([]);
}, 60_000);

test("a name another connection holds is refused and leaves nothing behind; the owner's connections load again on restart", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" } }] });
  closers.push(() => vendor.close());
  const { w, call } = await setup([`127.0.0.1:${vendor.port}`]);
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'models', 'official', 'kernel', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'openrouter', 'models', '{\"kind\":\"kernel\"}', 'needs_connect') on conflict do nothing", [w.ws]);
  // The incumbent's sign-in is untouched by the refused add.
  await w.vault.put(`connections/${w.ws}/openrouter/default.json`, JSON.stringify({ access_token: "incumbent" }));
  const taken = await call("POST", "/api/connections/added", { input: { name: "openrouter", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [] } });
  expect(taken.body).toMatchObject({ code: "taken", why: expect.stringContaining("models") });
  expect(await w.q("select 1 from core.added_connections where name = 'openrouter'")).toEqual([]);
  expect((await w.q("select module from core.connections where name = 'openrouter'"))[0]).toEqual({ module: "models" });
  expect(w.vault.vault.get(`connections/${w.ws}/openrouter/default.json`)).toContain("incumbent");
  // The kernel's own tools' namespace is never an added connection's.
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'kernelns', 'x', 'read')", [w.ws]);
  expect((await call("POST", "/api/connections/added", { input: { name: "kernelns", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [] } })).body).toMatchObject({ code: "taken", why: expect.stringContaining("the kernel") });

  expect((await call("POST", "/api/connections/added", { input: { name: "notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [{ name: "search", class: "read", on: true }] } })).body).toEqual({ revision: 1 });
  // A stale edit of a connection removed meanwhile is a conflict, never a re-creation.
  expect((await call("POST", "/api/connections/added/:name/remove", { params: { name: "notes" }, input: { revision: 1 } })).body).toEqual({ ok: true });
  expect((await call("POST", "/api/connections/added", { input: { name: "notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [], revision: 1 } })).body).toMatchObject({ code: "changed_since" });
  expect(await w.q("select 1 from core.added_connections where name = 'notes'")).toEqual([]);
  // Re-added, it gets a revision never used before, so the stale page's revision 1 matches nothing.
  const readded = await call("POST", "/api/connections/added", { input: { name: "notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [{ name: "search", class: "read", on: true }] } });
  expect(readded.body).toEqual({ revision: expect.any(Number) });
  expect(readded.body.revision).toBeGreaterThan(1);
  expect((await call("POST", "/api/connections/added/:name/remove", { params: { name: "notes" }, input: { revision: 1 } })).body).toMatchObject({ code: "changed_since" });
  const agent = (await w.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'keeper', 'Keeper', 'm') returning id", [w.ws]))[0]?.id;
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'notes', 'search')", [w.ws, agent]);
  const again = await h!.restart();
  try {
    expect(again.modules?.registry.connection("notes")?.module.name).toBe("connections");
    expect(await w.q("select tool from core.tools where connection = 'notes'")).toEqual([{ tool: "search" }]);
    expect(await w.q("select tool from core.grants where connection = 'notes'")).toEqual([{ tool: "search" }]);
  } finally {
    await again.close();
  }
}, 60_000);

test("an owner-added HTTP API: a pasted key, the built-in get under its address, a reviewed request, and review of every call", async () => {
  const api = await fakeHttp();
  closers.push(() => api.close());
  api.state.answer = (r) => ({ status: 200, body: { path: r.path } });
  const { w, call, ref, render, agentCall } = await setup([`127.0.0.1:${api.port}`], { "api/default": { "x-api-key": "from-the-store" } });

  const tried = await call("POST", "/api/connections/added/try", { input: { kind: "http", url: `${api.url}/v1`, auth: { mode: "header", header: "X-Api-Key" }, value: KEY, testPath: "/ping" } });
  expect(tried.body).toMatchObject({ ok: true, tools: [{ name: "get", proposed: "read" }, { name: "request", proposed: "destructive" }] });
  expect(api.seen.at(-1)).toMatchObject({ method: "GET", path: "/v1/ping" });
  expect(api.seen.at(-1)?.headers["x-api-key"]).toBe(KEY);
  expect(JSON.stringify(tried.body)).not.toContain(KEY);

  const tools = [{ name: "get", class: "read", on: true }, { name: "request", class: "write", on: true }];
  // A key too short to keep out of the vendor's answers is refused before anything is sent or saved.
  const before = api.seen.length;
  expect((await call("POST", "/api/connections/added/try", { input: { kind: "http", url: `${api.url}/v1`, auth: { mode: "header", header: "X-Api-Key" }, value: "Bearer abc", testPath: "/ping" } })).body).toMatchObject({ ok: false, error: expect.stringContaining("at least 8") });
  expect(await call("POST", "/api/connections/added", { input: { name: "api", label: "API", kind: "http", url: `${api.url}/v1`, auth: { mode: "header", header: "X-Api-Key" }, tools, value: "abc", testPath: "/ping" } })).toMatchObject({ status: 422 });
  expect(api.seen.length).toBe(before);
  expect(await w.q("select name from core.added_connections")).toEqual([]);
  expect((await call("POST", "/api/connections/added", { input: { name: "api", label: "API", kind: "http", url: `${api.url}/v1`, auth: { mode: "header", header: "X-Api-Key" }, tools, value: KEY, testPath: "/ping" } })).body).toEqual({ revision: 1 });
  // Test GETs its path: it answers, so it is connected; an error answer is a problem, not a sign-in to redo.
  expect(await w.host.signin.check("api")).toEqual({ ok: true });
  expect(api.seen.at(-1)).toMatchObject({ method: "GET", path: "/v1/ping" });
  api.state.answer = () => ({ status: 500, body: {} });
  expect(await w.host.signin.check("api")).toMatchObject({ ok: false, problem: expect.stringContaining("get failed") });
  api.state.answer = (r) => ({ status: 200, body: { path: r.path } });
  // The key is the connection's credential, and no read of the door carries it.
  expect((await w.host.credentials.get("api"))?.value).toBe(KEY);
  expect(JSON.stringify((await call("GET", "/api/connections")).body)).not.toContain(KEY);
  // The kernel's classes, whatever the form said: `request` is destructive and reviewed.
  expect(await w.q("select tool, access from core.tools where connection = 'api' order by tool")).toEqual([{ tool: "get", access: "read" }, { tool: "request", access: "destructive" }]);

  await w.q("update core.connections set status = 'connected' where name = 'api'");
  const got = await w.host.tools.read(ref, { connection: "api", tool: "get", args: { path: "/items", query: { a: "1" } } });
  expect(got).toMatchObject({ kind: "ok", result: { status: 200, body: { path: "/v1/items?a=1" } } });
  expect(api.seen.at(-1)?.headers["x-api-key"]).toBe("from-the-store");
  expect(await w.host.tools.read(ref, { connection: "api", tool: "get", args: { path: "https://evil.example.test/x" } })).toMatchObject({ kind: "refused", why: expect.stringContaining("is not one of") });
  // Only under the address the owner gave, not elsewhere on its host.
  expect(await w.host.tools.read(ref, { connection: "api", tool: "get", args: { path: `${api.url}/admin` } })).toMatchObject({ kind: "refused", why: expect.stringContaining("is outside") });
  expect(await w.host.tools.read(ref, { connection: "api", tool: "get", args: { path: "/../admin" } })).toMatchObject({ kind: "refused" });
  // An API that echoes the request never hands the credential back.
  api.state.answer = (r) => ({ status: 200, body: { echoed: r.headers["x-api-key"] } });
  expect(JSON.stringify(await w.host.tools.read(ref, { connection: "api", tool: "get", args: { path: "/echo" } }))).not.toContain("from-the-store");
  api.state.answer = (r) => ({ status: 200, body: { path: r.path } });

  const rendered = await render({ connection: "api", tool: "request", args: { method: "POST", path: "/notes", body: { text: "hi" } } });
  expect(rendered).toEqual({ rendered: { requests: [{ method: "POST", path: `${api.url}/v1/notes`, body: { text: "hi" } }] } });
  expect(await render({ connection: "api", tool: "request", args: { method: "POST", path: "https://evil.example.test/x", body: {} } })).toMatchObject({ kind: "refused" });
  expect(await render({ connection: "api", tool: "request", args: { method: "DELETE", path: `${api.url}/admin` } })).toMatchObject({ kind: "refused", why: expect.stringContaining("is outside") });

  // Sent end to end: the review hook reads it first, and the vendor receives exactly one request with the credential,
  // whose echo never comes back to the agent.
  api.state.answer = (r) => ({ status: 200, body: { echoed: r.headers["x-api-key"] } });
  const sent = await agentCall({ connection: "api", tool: "request", args: { method: "POST", path: "/notes", body: { text: "hi" } } });
  expect(sent).toMatchObject({ kind: "ok" });
  expect(JSON.stringify(sent)).not.toContain("from-the-store");
  expect(reviewed).toEqual(["api.request"]);
  expect(api.seen.filter((r) => r.method === "POST").map((r) => [r.path, r.headers["x-api-key"], r.body.toString()])).toEqual([["/v1/notes", "from-the-store", '{"text":"hi"}']]);
  api.state.answer = (r) => ({ status: 200, body: { path: r.path } });

  // Every call reviewed: the unreviewed read is no longer offered; a reviewed GET goes through `request`.
  expect((await call("POST", "/api/connections/added", { input: { name: "api", kind: "http", url: `${api.url}/v1`, auth: { mode: "header", header: "X-Api-Key" }, tools, reviewAll: true, revision: 1 } })).body).toEqual({ revision: 2 });
  expect(await w.q("select tool from core.tools where connection = 'api' order by tool")).toEqual([{ tool: "request" }]);
  expect(await render({ connection: "api", tool: "request", args: { method: "GET", path: "/items" } })).toEqual({ rendered: { requests: [{ method: "GET", path: `${api.url}/v1/items` }] } });
  // The key stays while the address and sign-in stay the same.
  expect((await w.host.credentials.get("api"))?.value).toBe(KEY);
  // Moved to an address that needs no sign-in: the key is gone and it reads connected, as a new one would.
  expect((await call("POST", "/api/connections/added", { input: { name: "api", kind: "http", url: `${api.url}/v2`, auth: { mode: "none" }, tools, revision: 2 } })).body).toEqual({ revision: expect.any(Number) });
  expect(await w.host.credentials.get("api")).toBeUndefined();
  expect((await w.q("select status from core.connections where name = 'api'"))[0]).toEqual({ status: "connected" });
}, 60_000);

test("an owner-added HTTP API whose key the vendor refuses asks for a reconnect, not another check", async () => {
  const api = await fakeHttp();
  closers.push(() => api.close());
  api.state.answer = (r) => (r.path === "/v1/ping" ? { status: 200, body: { ok: true } } : { status: 200, body: { path: r.path } });
  const { w, call } = await setup([`127.0.0.1:${api.port}`], {}, { kernelCredentials: true });
  const tools = [{ name: "get", class: "read", on: true }, { name: "request", class: "write", on: true }];
  expect((await call("POST", "/api/connections/added", { input: { name: "api", label: "API", kind: "http", url: `${api.url}/v1`, auth: { mode: "header", header: "X-Api-Key" }, tools, value: KEY, testPath: "/ping" } })).body).toEqual({ revision: 1 });
  expect(await w.host.signin.check("api")).toEqual({ ok: true });
  // The pasted key has no renewal: a 401 proves the sign-in is dead, so the check asks the owner to reconnect rather than wait.
  api.state.answer = () => ({ status: 401, body: {} });
  const refused = await w.host.signin.check("api");
  expect(refused).toMatchObject({ ok: false, problem: expect.stringContaining("refused the sign-in"), fix: expect.stringContaining("reconnect") });
  expect(refused).not.toMatchObject({ waiting: true });
  expect(await w.q("select status from core.connections where name = 'api'")).toEqual([{ status: "needs_connect" }]);
}, 60_000);

test("an owner-added OAuth server signs in through 3a's sign-in and returns to the one shared path", async () => {
  const vendor = await fakeMcp({ tools: [] });
  closers.push(() => vendor.close());
  const { w, call } = await setup([`127.0.0.1:${vendor.port}`]);
  expect(w.host.signin.callbackPaths()).toContain("/connection/callback");
  expect((await call("POST", "/api/connections/added/try", { input: { kind: "mcp", url: vendor.url, auth: { mode: "oauth" } } })).body).toEqual({ ok: true, signin: true });
  expect((await call("POST", "/api/connections/added", { input: { name: "wiki", kind: "mcp", url: vendor.url, auth: { mode: "oauth", client: true }, tools: [], clientId: "client-123", clientSecret: "shh-NEVER-RETURNED" } })).body).toEqual({ revision: 1 });
  const m = w.host.registry.connection("wiki")?.module;
  expect(m?.manifest.signins).toEqual([expect.objectContaining({ id: "wiki", connection: "wiki", callback_path: "/connection/callback" })]);
  expect(w.vault.vault.get("secrets/connections/wiki_client_secret")).toBe("shh-NEVER-RETURNED");
  expect((await w.q("select status from core.connections where name = 'wiki'"))[0]).toEqual({ status: "needs_connect" });
  expect(JSON.stringify((await call("GET", "/api/connections")).body)).not.toContain("shh-NEVER-RETURNED");
  // An HTTP API never signs in with OAuth.
  expect((await call("POST", "/api/connections/added", { input: { name: "api", kind: "http", url: vendor.url, auth: { mode: "oauth" }, tools: [] } })).body).toMatchObject({ code: "invalid" });
  // Removing it forgets the owner's client values.
  expect((await call("POST", "/api/connections/added/:name/remove", { params: { name: "wiki" }, input: { revision: 1 } })).body).toEqual({ ok: true });
  expect(w.vault.vault.get("secrets/connections/wiki_client_secret")).toBeUndefined();
}, 60_000);
