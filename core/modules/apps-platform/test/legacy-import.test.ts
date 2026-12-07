import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort } from "../../../launcher/protocol.ts";
import { legacyGate } from "../../../src/runtime/apps-legacy.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { ACCOUNTS_DB, APPS_DB } from "../src/legacy-import.ts";

// A local module declaring apps `dash` (calls connections, owned by dash-bot) and `pad` (no calls), beside the real apps platform.
let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  close = undefined;
  await h?.close();
  h = undefined;
}, 30_000);

const at = "2026-12-01T10:00:00.000Z";
const ms = Date.parse(at);

async function world() {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-import-"));
  cpSync(join(fixtures, "apps-run", "official"), official, { recursive: true });
  cpSync(join(import.meta.dir, ".."), join(official, "apps-platform"), { recursive: true });
  const port: AppPort = { start: async () => Promise.reject(new Error("no start")), stop: async () => undefined, status: async () => null, logs: async () => "" };
  const w = await hostWorld({ livenessMs: 5_000, dirs: { official, local: join(fixtures, "apps-run", "local") }, apps: { port, images: { image: async () => Promise.reject(new Error("no build")) } } });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  // The gate's tables come from the gate's migration (0078); a branch without it stands them in so the import can be proved.
  await w.db.owner.pool.query(`
    create table if not exists core.app_access (workspace_id uuid not null, app text not null, host text unique, aud text, default_role text not null default 'blocked', primary key (workspace_id, app), foreign key (workspace_id, app) references core.apps (workspace_id, name) on delete cascade);
    create table if not exists core.app_roles (workspace_id uuid not null, app text not null, email text not null, role text not null, primary key (workspace_id, app, email), foreign key (workspace_id, app) references core.apps (workspace_id, name) on delete cascade)`);
  return w;
}

// A synthetic accounts database and platform store: roles and defaults of two live apps and a removed one, requests of each
// state, the role log, and every table of apps-mcp.sqlite.
function legacy() {
  const mini = buildLegacyMini({ stores: [ACCOUNTS_DB, APPS_DB] });
  close = () => mini.close();
  const a = (table: string, row: Record<string, string | number | null>) => mini.insert(ACCOUNTS_DB, table, row);
  const p = (table: string, row: Record<string, string | number | null>) => mini.insert(APPS_DB, table, row);
  for (const [app, email, role] of [["dash", "ann@example.test", "member"], ["dash", "Bob@Example.TEST", "admin"], ["dash", "not-an-address", "member"], ["dash", "eve@example.test", "Bad Role"], ["pad", "cy@example.test", "reviewer"], ["gone", "dee@example.test", "member"]] as const)
    a("app_roles", { app, email, role, set_by: "owner@example.test", at });
  a("app_defaults", { app: "dash", role: "member", set_by: "owner@example.test", at });
  a("app_defaults", { app: "pad", role: "reviewer", set_by: "owner@example.test", at });
  a("app_defaults", { app: "gone", role: "blocked", set_by: "owner@example.test", at });
  for (const [id, app, kind, status] of [["req_000000000001", "dash", "access", "open"], ["req_000000000002", "dash", "feedback", "open"], ["req_000000000003", "dash", "access", "done"], ["req_000000000004", "gone", "access", "open"]] as const)
    a("app_requests", { id, app, email: "ann@example.test", role: "member", text: "please", at, status, kind });
  a("app_access_log", { at, app: "dash", subject: "ann@example.test", before: null, after: "member", by: "owner@example.test" });
  p("running", { app: "dash", sha: "a".repeat(40), at: ms });
  p("running", { app: "pad", sha: "b".repeat(40), at: ms });
  p("running", { app: "gone", sha: "c".repeat(40), at: ms });
  p("deploys", { app: "dash", sha: "a".repeat(40), images_json: "{}", by: "iris", at: ms, status: "healthy", detail: "" });
  p("builds", { name: "pad", body: JSON.stringify({ kind: "app", name: "pad", stage: "build" }), stage: "build", updated_at: ms });
  p("builds", { name: "dash", body: JSON.stringify({ kind: "app", name: "dash", stage: "live" }), stage: "live", updated_at: ms });
  p("incidents", { app: "dash", opened_at: ms, closed_at: null, kind: "unhealthy", detail: "down" });
  p("incidents", { app: "dash", opened_at: ms, closed_at: ms, kind: "unhealthy", detail: "old" });
  p("previews", { name: "dash-pr-3", app: "dash", pr: 3, port: 39101, sha: "d".repeat(40), status: "up", at: ms });
  p("ports", { app: "dash", port: 8081 });
  p("shots", { app: "dash", png: "png", at: ms });
  p("withheld", { app: "pad", why: "teardown failed", at: ms });
  return mini;
}

const run = (x: HostWorld, root: string, markers: Record<string, string> = {}) => legacyInvoke(x, "apps-platform", root, [ACCOUNTS_DB, APPS_DB], { markers });
const live = async (x: HostWorld) => ({
  roles: (await x.q("select app, email, role from core.app_roles where workspace_id = $1 order by app, email", [x.ws])).map((r) => `${String(r.app)} ${String(r.email)} ${String(r.role)}`),
  access: (await x.q("select app, host, aud, default_role from core.app_access where workspace_id = $1 order by app", [x.ws])),
  tasks: (await x.q("select name, task_id from core.apps where workspace_id = $1 and task_id is not null order by name", [x.ws])),
});

test("legacy state imports and re-imports idempotently", async () => {
  h = await world();
  const agent = await h.agent("ada");
  const task = await h.task(agent);
  const number = String((await h.q("select number from core.tasks where id = $1", [task]))[0]?.number);
  const mini = legacy();
  const tokens = () => h!.q("select app, hash, next from core.app_tokens where workspace_id = $1 order by app", [h!.ws]);
  const before = await tokens();
  const first = await run(h, mini.root, { "app-task:dash": number });
  expect(first).toMatchObject({ ok: true, value: { counts: { app_roles: 2, app_defaults: 1, app_tasks: 1 } } });
  const value = (first as { value: { obligations: { key: string; state: string; file: string }[]; dropped: { table: string; why: string }[] } }).value;
  // Roles are live where the gate reads them: addresses lowercased, the bad address refused, custom roles left owed (the gate
  // treats a role an app no longer declares as blocked, so none may arrive more open), the removed app's rows not written.
  expect(await live(h)).toEqual({
    roles: ["dash ann@example.test member", "dash bob@example.test admin"],
    access: [{ app: "dash", host: null, aud: null, default_role: "member" }],
    tasks: [{ name: "dash", task_id: task }],
  });
  // What the new core cannot restore is owed: a deploy for each running declared app, a token where it calls connections,
  // the build in flight, the open incident and the open requests; nothing for the removed app or what was settled.
  expect(value.obligations.map((o) => `${o.key} ${o.state}`).sort()).toEqual([
    "build:pad app.build.build",
    `default:pad app.default.reviewer`,
    `deploy:dash app.running@${"a".repeat(40)}`,
    `deploy:pad app.running@${"b".repeat(40)}`,
    "incident:1 app.incident.unhealthy",
    "request:req_000000000001 app.request.access",
    "request:req_000000000002 app.request.feedback",
    "role:dash:eve@example.test app.role.Bad Role",
    "role:pad:cy@example.test app.role.reviewer",
    "token:dash app.token",
  ]);
  expect(value.obligations.find((o) => o.key === "token:dash")?.file).toBe(APPS_DB);
  expect(value.obligations.find((o) => o.key === "request:req_000000000001")?.file).toBe(ACCOUNTS_DB);
  // Every owned table is carried, owed or dropped with its reason.
  const dropped = Object.fromEntries(value.dropped.map((d) => [d.table, d.why]));
  for (const t of ["apps", "app_roles", "app_roles (custom)", "app_roles (set_by, at)", "app_access_log", "app_requests", "deploys", "running", "builds", "incidents", "previews", "ports", "shots", "withheld", "data/apps/"]) expect(dropped[t]).toBeString();
  expect(dropped.apps).toContain("gone");
  expect(dropped.app_roles).toStartWith("1 roles");
  expect(dropped["app_roles (custom)"]).toStartWith("2 roles and 1 defaults");
  // Legacy tokens are never copied, and the import mints none: the new core mints a fresh one when the app starts.
  expect(await tokens()).toEqual(before);
  const again = await run(h, mini.root, { "app-task:dash": number });
  expect(again).toMatchObject({ ok: true, value: { counts: { app_roles: 0, app_defaults: 0, app_tasks: 0 } } });
  expect((again as { value: { obligations: unknown[] } }).value.obligations).toHaveLength(10);
  expect((await live(h)).roles).toHaveLength(2);
}, 60_000);

test("a role the owner changed since a first import is never overwritten, and an unknown app task is left unlinked", async () => {
  h = await world();
  const mini = legacy();
  await run(h, mini.root);
  await h.q("update core.app_roles set role = 'blocked' where workspace_id = $1 and app = 'dash' and email = 'ann@example.test'", [h.ws]);
  await run(h, mini.root);
  expect((await live(h)).roles).toContain("dash ann@example.test blocked");
  // No task link for an app whose task was not imported (the marker is absent).
  expect((await live(h)).tasks).toEqual([]);
}, 60_000);

test("an install without the stores imports nothing and still drops the volume entry", async () => {
  h = await world();
  const mini = buildLegacyMini({ stores: [ACCOUNTS_DB, APPS_DB] });
  close = () => mini.close();
  const r = await run(h, mini.root);
  expect(r).toMatchObject({ ok: true, value: { counts: { app_roles: 0, app_defaults: 0, app_tasks: 0 }, obligations: [] } });
  expect((r as { value: { dropped: { table: string }[] } }).value.dropped.map((d) => d.table)).toContain("data/apps/");
}, 60_000);

test("the gate host function answers only the apps platform's legacy import", async () => {
  h = await world();
  const d = { ws: h.ws, store: h.core.store };
  const args = { apps: [{ name: "dash", roles: [{ email: "x@example.test", role: "admin" }] }] };
  for (const call of [{ op: "tool:apps.app_deploy", module: { name: "apps-platform" } }, { op: "legacy_import:apps-platform", module: { name: "dash" } }, { op: "legacy_import:dash", module: { name: "apps-platform" } }])
    await expect(legacyGate(d, call, args)).rejects.toThrow("answers only the apps platform's own legacy import");
  expect(await h.q("select count(*)::int as n from core.app_roles where workspace_id = $1", [h.ws])).toEqual([{ n: 0 }]);
  await expect(legacyGate(d, { op: "legacy_import:apps-platform", module: { name: "apps-platform" } }, { apps: [{ name: "dash", roles: [], extra: 1 }] })).rejects.toThrow();
  expect(await legacyGate(d, { op: "legacy_import:apps-platform", module: { name: "apps-platform" } }, args)).toEqual({ dash: { declared: true, calls: true, roles: 1, refused_roles: 0, default: 0, task: 0 } });
}, 60_000);

test("an app volume staged for the import stops the cutover rather than start the app on an empty one", async () => {
  h = await world();
  const mini = legacy();
  const rel = "data/apps/dash/dash.db";
  const vol = join(mini.root, rel);
  mkdirSync(join(mini.root, "data/apps/dash"), { recursive: true });
  const db = new DatabaseSync(vol);
  db.exec("create table notes (id integer primary key)");
  db.close();
  const r = await legacyInvoke(h, "apps-platform", mini.root, [ACCOUNTS_DB, APPS_DB, rel]);
  expect(r).toMatchObject({ error: expect.any(String), why: expect.stringContaining(rel) });
  expect(await live(h)).toEqual({ roles: [], access: [], tasks: [] });
}, 60_000);
