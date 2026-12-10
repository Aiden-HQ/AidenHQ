import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { appSchema, appSources, appTokenSecret, GATE_HEADER, gateSecret } from "../../src/modhost/index.ts";
import { loginPool } from "../../src/store/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { testDecl } from "../sources-fixture.ts";

// Phase 3b Task 9, the apps' security core: declared apps, their caller credential and write path, their own database
// login and its source grants, and required ingest from enabled apps' sources.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

// The vendor side of every write: counts sends, and answers `unknown` while `lose` is set.
function vendor() {
  const v = { sent: 0, lose: false };
  const executor: Executor = {
    execute: async (w) => {
      v.sent++;
      return v.lose ? { outcome: "unknown", why: "the answer was lost" } : { outcome: "delivered", result: { added: w.args } };
    },
    status: async () => "unknown",
  };
  return { v, executor };
}

const noCalls = { scopes: async () => [], start: async () => ({}), fetch: async () => ({}), summonCheck: async () => "ok", webhook: async () => ({}), listen: async () => ({}) };

async function appsWorld(executor?: Executor) {
  const w = await hostWorld({
    http: true,
    livenessMs: 30_000,
    dirs: { local: join(fixtures, "apps") },
    ...(executor ? { executor } : {}),
    sources: { loaded: [{ module: "appkit", connection: "notes", decl: testDecl() }], calls: noCalls, vault: { get: () => undefined, put: () => undefined } },
  });
  const http = w.core.http;
  if (!http) throw new Error("no listener");
  const token = (app: string) => w.vault.vault.get(appTokenSecret(app)) ?? "";
  const call = async (app: string, tool: string, args: Record<string, unknown> = {}, request?: string, as = token(app)) => {
    const res = await fetch(`${http.url}/apps/v1/c/notes/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${as}`, "content-type": "application/json", [GATE_HEADER]: gateSecret(w.vault.vault) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args, ...(request ? { _meta: { idempotency_key: request } } : {}) } }),
    });
    const body: { result?: unknown; error?: { message: string } } = await res.json();
    return { status: res.status, record: res.headers.get("x-aidenhq-record"), ...body };
  };
  const status = async (app: string, record: string) => {
    const res = await fetch(`${http.url}/apps/v1/records/${record}`, { headers: { authorization: `Bearer ${token(app)}`, [GATE_HEADER]: gateSecret(w.vault.vault) } });
    return { status: res.status, body: await res.json() };
  };
  const republish = async (module: string, edit: (apps: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    const m = w.host.registry.modules.get(module);
    if (!m) throw new Error(`${module} did not load`);
    const raw = { ...m.manifest, apps: edit((m.manifest.apps ?? []).map((a) => ({ ...a }))) };
    const parsed = parseManifest(raw, "local");
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    expect(await w.host.publish({ ...m, manifest: parsed.manifest })).toEqual({ ok: true });
  };
  return { ...w, token, call, status, republish };
}

test("two differently owned apps call and read status as their own owners", async () => {
  const { v, executor } = vendor();
  const a = await appsWorld(executor);
  h = a;
  const loaded = await a.q("select name, module, owner, enabled from core.apps where workspace_id = $1 order by name", [a.ws]);
  expect(loaded).toEqual([
    { name: "alpha", module: "apptwo", owner: "keeper", enabled: true },
    { name: "beta", module: "apptwo", owner: "analyst", enabled: true },
  ]);
  expect(a.token("alpha")).toStartWith("ahqa_");
  expect(await a.q("select hash from core.app_tokens where workspace_id = $1 and hash = $2", [a.ws, a.token("alpha")])).toEqual([]);

  // A read runs at once as the owner agent; a write is a module write as the owner, with external authority.
  expect((await a.call("alpha", "notes_list")).result).toEqual(["first note"]);
  const one = await a.call("alpha", "notes_add", { text: "from alpha" }, "r1");
  expect(one.result).toEqual({ added: { text: "from alpha" } });
  const two = await a.call("beta", "notes_add", { text: "from beta" }, "r1");
  expect(two.result).toEqual({ added: { text: "from beta" } });
  expect(v.sent).toBe(2);
  const writes = await a.q("select origin->>'app' as app, origin->>'agent' as agent, origin->>'module' as module, authority from core.writes where workspace_id = $1 order by origin->>'app'", [a.ws]);
  expect(writes).toEqual([
    { app: "alpha", agent: "keeper", module: "appkit", authority: "external" },
    { app: "beta", agent: "analyst", module: "apptwo", authority: "external" },
  ]);

  // Each app reads only its own records.
  expect(await a.status("alpha", one.record ?? "")).toEqual({ status: 200, body: { id: one.record, state: "done", text: JSON.stringify({ added: { text: "from alpha" } }) } });
  expect((await a.status("beta", one.record ?? "")).status).toBe(404);

  // Undeclared and owner-only tools are refused before anything is recorded.
  expect((await a.call("beta", "notes_list")).error?.message).toContain("does not declare notes.notes_list");
  await a.db.owner.pool.query("update core.tools set needs_owner = true where workspace_id = $1 and connection = 'notes' and tool = 'notes_owner_only'", [a.ws]);
  expect((await a.call("alpha", "notes_owner_only", {}, "r2")).error?.message).toContain("needs_owner_authority");
  // A credential that is no app's is no caller.
  expect((await a.call("alpha", "notes_list", {}, undefined, "ahqa_forged")).status).toBe(401);
  expect(v.sent).toBe(2);
}, 60_000);

test("an app action replays to its recorded outcome, and a lost write stays unknown", async () => {
  const { v, executor } = vendor();
  const a = await appsWorld(executor);
  h = a;
  const first = await a.call("alpha", "notes_add", { text: "once" }, "same");
  expect(await a.call("alpha", "notes_add", { text: "once" }, "same")).toEqual(first);
  expect(v.sent).toBe(1);
  // The same request id with other arguments is a conflict, never a second send.
  expect((await a.call("alpha", "notes_add", { text: "other" }, "same")).error?.message).toContain("conflict");
  v.lose = true;
  const lost = await a.call("alpha", "notes_add", { text: "lost" }, "lost-1");
  expect(lost.error?.message).toContain("outcome unknown");
  expect(await a.call("alpha", "notes_add", { text: "lost" }, "lost-1")).toEqual(lost);
  expect(v.sent).toBe(2);
  expect((await a.status("alpha", lost.record ?? "")).body).toMatchObject({ state: "unknown" });
  // A write needs the app's request id.
  expect((await a.call("alpha", "notes_add", { text: "no id" })).error?.message).toContain("idempotency_key");
}, 60_000);

test("a disabled app's credential and a dropped tool are refused at once", async () => {
  const { v, executor } = vendor();
  const a = await appsWorld(executor);
  h = a;
  const alpha = a.token("alpha");
  await a.republish("apptwo", (apps) => apps.map((x) => (x.name === "alpha" ? { ...x, calls: { notes: ["notes_list"] } } : x)));
  expect((await a.call("alpha", "notes_add", { text: "x" }, "d1", alpha)).error?.message).toContain("does not declare notes.notes_add");
  expect((await a.call("alpha", "notes_list", {}, undefined, alpha)).result).toEqual(["first note"]);
  // The owner switching the declaring module off stops its apps' calls at once.
  await a.db.owner.pool.query("update core.modules set enabled = false where workspace_id = $1 and name = 'apptwo'", [a.ws]);
  expect((await a.call("alpha", "notes_list", {}, undefined, alpha)).status).toBe(401);
  await a.db.owner.pool.query("update core.modules set enabled = true where workspace_id = $1 and name = 'apptwo'", [a.ws]);
  // A tool the connection does not open to apps is refused, even when declared and granted.
  const kit = a.host.registry.modules.get("appkit");
  const notes = kit?.manifest.connections?.notes;
  if (!kit || !notes) throw new Error("appkit did not load");
  expect(await a.host.publish({ ...kit, manifest: { ...kit.manifest, connections: { notes: { ...notes, tools: { ...notes.tools, app: ["notes_add"] } } } } })).toEqual({ ok: true });
  expect((await a.call("alpha", "notes_list", {}, undefined, alpha)).error?.message).toContain("does not let apps call notes_list");
  await a.republish("apptwo", (apps) => apps.filter((x) => x.name !== "alpha"));
  expect((await a.call("alpha", "notes_list", {}, undefined, alpha)).status).toBe(401);
  expect(await a.q("select enabled from core.apps where workspace_id = $1 and name = 'alpha'", [a.ws])).toEqual([{ enabled: false }]);
  expect(await a.q("select 1 from core.app_tokens where workspace_id = $1 and app = 'alpha'", [a.ws])).toEqual([]);
  expect(v.sent).toBe(0);
}, 60_000);

test("an app reads only the sources it declares, and only while it declares them", async () => {
  const a = await appsWorld();
  h = a;
  const role = await a.host.apps.login("beta");
  const pool = await loginPool(a.db.url, role, await a.host.apps.password("beta"), 1);
  try {
    expect((await pool.query("select count(*)::int as n from src_test.messages")).rows).toEqual([{ n: 0 }]);
    // The tables behind the views, and its own schema is where it writes.
    await expect(pool.query("select * from src_test.message")).rejects.toThrow(/permission denied/);
    await pool.query(`create table ${appSchema("beta")}.notes (id int)`);
    expect((await pool.query("select current_setting('search_path') as p")).rows[0]?.p).toBe(appSchema("beta"));
    // Every app login runs without JIT and ends a long or idle transaction; a batch app declares its own allowance.
    const settings = async () => (await pool.query("select current_setting('jit') as jit, current_setting('transaction_timeout') as tx, current_setting('idle_in_transaction_session_timeout') as idle")).rows[0];
    expect(await settings()).toEqual({ jit: "off", tx: "15min", idle: "10min" });
    expect(await a.q("select pg_has_role($1, 'agents_open', 'member') as m", [role])).toEqual([{ m: false }]);
    // Required ingest follows enabled apps' sources.
    expect(await a.tx(async (w) => appSources(w.tx, a.ws))).toEqual(["test"]);
    await a.republish("apptwo", (apps) => apps.map((x) => (x.name === "beta" ? { ...x, sources: [] } : x)));
    await expect(pool.query("select count(*) from src_test.messages")).rejects.toThrow(/permission denied/);
    expect(await a.tx(async (w) => appSources(w.tx, a.ws))).toEqual([]);
    // Its module switched off: the reconcile that follows revokes the read; switched on, it comes back.
    await a.republish("apptwo", (apps) => apps.map((x) => (x.name === "beta" ? { ...x, sources: ["test"] } : x)));
    await a.db.owner.pool.query("update core.modules set enabled = false where workspace_id = $1 and name = 'apptwo'", [a.ws]);
    await a.host.apps.reconcile();
    await expect(pool.query("select count(*) from src_test.messages")).rejects.toThrow(/permission denied/);
    await a.db.owner.pool.query("update core.modules set enabled = true where workspace_id = $1 and name = 'apptwo'", [a.ws]);
    await a.db.owner.pool.query("delete from core.app_tokens where workspace_id = $1 and app = 'beta'", [a.ws]);
    const retired = a.token("beta");
    await a.host.apps.reconcile();
    expect((await pool.query("select count(*)::int as n from src_test.messages")).rows).toEqual([{ n: 0 }]);
    // The retired credential stays retired; the app holds a fresh one.
    expect(a.token("beta")).not.toBe(retired);
    expect((await a.call("beta", "notes_add", { t: 1 }, "x", retired)).status).toBe(401);
    // Granted again, then the app drops its database altogether: the login keeps no read.
    await a.republish("apptwo", (apps) => apps.map((x) => (x.name === "beta" ? { ...x, sources: ["test"] } : x)));
    expect((await pool.query("select count(*)::int as n from src_test.messages")).rows).toEqual([{ n: 0 }]);
    await a.republish("apptwo", (apps) => apps.map((x) => (x.name === "beta" ? { name: x.name, description: x.description, owner: x.owner } : x)));
    await expect(pool.query("select count(*) from src_test.messages")).rejects.toThrow(/permission denied/);
  } finally {
    await pool.end();
  }
}, 60_000);

test("a batch app declares its own database timeouts, which reach its next sessions", async () => {
  const a = await appsWorld();
  h = a;
  await a.republish("apptwo", (apps) => apps.map((x) => (x.name === "beta" ? { ...x, database_timeouts: { transaction: "45min", idle_in_transaction: "0" } } : x)));
  const pool = await loginPool(a.db.url, await a.host.apps.login("beta"), await a.host.apps.password("beta"), 1);
  try {
    expect((await pool.query("select current_setting('transaction_timeout') as tx, current_setting('idle_in_transaction_session_timeout') as idle")).rows).toEqual([{ tx: "45min", idle: "0" }]);
  } finally {
    await pool.end();
  }
}, 60_000);

test("an app name belongs to the module that declared it first", async () => {
  const a = await appsWorld();
  h = a;
  const m = a.host.registry.modules.get("appkit");
  if (!m) throw new Error("appkit did not load");
  const raw = { ...m.manifest, apps: [{ name: "beta", description: "a second module claiming beta", owner: "keeper" }] };
  const parsed = parseManifest(raw, "local");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  expect(await a.host.publish({ ...m, manifest: parsed.manifest })).toEqual({ refused: "app beta belongs to module apptwo: give the app another name" });
}, 60_000);

test("the apps schema refuses what a manifest may not declare", () => {
  const base = { protocol: 2, version: "1.0.0", core: "^1.0.0", name: "m", title: "M", description: "A module." };
  const errors = (apps: unknown[], tier: "local" | "third-party" = "local") => {
    const r = parseManifest({ ...base, apps }, tier);
    return r.ok ? [] : r.errors;
  };
  const app = { name: "dash", description: "A dashboard.", owner: "bot" };
  expect(errors([app])).toEqual([]);
  expect(errors([{ ...app, isolation: "trusted", caps: ["NET_ADMIN"] }])).toEqual([]);
  expect(errors([{ ...app, isolation: "trusted" }], "third-party")).toEqual([
    "apps.dash.isolation is not open to third-party modules: their code runs in the sandboxed tier, so remove it",
    "apps.dash.owner: a third-party app's owner is one of its own module's agents, and bot is not: declare it under agents",
  ]);
  expect(errors([{ ...app, sources: ["github"] }])).toEqual(["apps.0.sources: sources are read through the app's own database login: set database: warehouse"]);
  expect(errors([app, app])).toEqual(["apps: apps declares dash twice"]);
  expect(errors([{ ...app, api: { callers: ["bot"], paths: ["/api"] } }])).toEqual(["apps.0.api: api needs health.url: its origin is where agents' calls go"]);
  expect(errors([{ ...app, health: { url: "http://app:8080/h" }, api: { callers: [{ agent: "x", paths: ["GET /api/{id}/../y"] }], paths: ["/api"] } }])[0]).toContain("one exact route");
  expect(errors([{ ...app, name: "dash-pr-3" }])[0]).toContain("previews'");
});
