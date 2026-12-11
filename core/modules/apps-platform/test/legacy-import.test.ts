import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort } from "../../../launcher/protocol.ts";
import { legacyGate } from "../../../src/apps/apps-legacy.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { ACCOUNTS_DB, APPS_DB } from "../src/legacy-import.ts";
import { appsPart } from "../../../src/apps/index.ts";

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
  const port: AppPort = { start: async () => Promise.reject(new Error("no start")), stop: async () => undefined, status: async () => null, pull: async (ref) => ref, logs: async () => "", restore: async () => Promise.reject(new Error("nothing kept")), release: async () => undefined, request: async () => ({ status: 401, headers: {}, body: "" }) };
  const w = await hostWorld({ livenessMs: 5_000, dirs: { official, local: join(fixtures, "apps-run", "local") }, parts: { apps: appsPart }, apps: { port, images: { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40), image: async () => Promise.reject(new Error("no build")) } } });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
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
  p("previews", { name: "dash-pr-3", app: "dash", pr: 3, port: 39101, sha: "d".repeat(40), status: "up", at: ms, comment_id: 4242 });
  p("previews", { name: "gone-pr-1", app: "gone", pr: 1, port: 39102, sha: "e".repeat(40), status: "up", at: ms });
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
  // Every legacy row is carried or skipped with why: two refused roles and the removed app's role, default and preview.
  expect(first).toMatchObject({ ok: true, value: { counts: {
    app_roles: { read: 6, carried: 3, skipped: { "an address or a role the gate does not accept": 2, "an app no longer declared": 1 } },
    app_defaults: { read: 3, carried: 2, skipped: { "an app no longer declared": 1 } },
    previews: { carried: 1 },
  } } });
  // A preview's PR note carries (its comment and head), so the next pass rewrites legacy's comment; the removed app's does not.
  expect((await h.db.owner.pool.query('select name, app, pr, repo, said, comment from "mod_apps_platform".previews order by name')).rows).toEqual([{ name: "dash-pr-3", app: "dash", pr: 3, repo: null, said: `${"d".repeat(40)}:carried`, comment: "4242" }]);
  const value = (first as { value: { obligations: { key: string; state: string; file: string }[]; dropped: { table: string; why: string }[] } }).value;
  // Roles are live where the gate reads them: addresses lowercased, a bad address or role name refused, a custom role and default
  // carried as they are (the gate admits any role but blocked and the app decides), the removed app's rows not written.
  expect(await live(h)).toEqual({
    roles: ["dash ann@example.test member", "dash bob@example.test admin", "pad cy@example.test reviewer"],
    access: [
      { app: "dash", host: null, aud: null, default_role: "member" },
      { app: "pad", host: null, aud: null, default_role: "reviewer" },
    ],
    tasks: [{ name: "dash", task_id: task }],
  });
  // What the new core cannot restore is owed: a deploy for each running declared app, a token where it calls connections,
  // the build in flight, the open incident and the open requests; nothing for the removed app or what was settled.
  expect(value.obligations.map((o) => `${o.key} ${o.state}`).sort()).toEqual([
    "build:pad app.build.build",
    `deploy:dash app.running@${"a".repeat(40)}`,
    `deploy:pad app.running@${"b".repeat(40)}`,
    "incident:1 app.incident.unhealthy",
    "request:req_000000000001 app.request.access",
    "request:req_000000000002 app.request.feedback",
    "token:dash app.token",
  ]);
  expect(value.obligations.find((o) => o.key === "token:dash")?.file).toBe(APPS_DB);
  expect(value.obligations.find((o) => o.key === "request:req_000000000001")?.file).toBe(ACCOUNTS_DB);
  // Every owned table is carried, owed or dropped with its reason.
  const dropped = Object.fromEntries(value.dropped.map((d) => [d.table, d.why]));
  for (const t of ["apps", "app_roles", "app_roles (set_by, at)", "app_access_log", "app_requests", "deploys", "running", "builds", "incidents", "previews (port, status, reason)", "ports", "shots", "withheld"]) expect(dropped[t]).toBeString();
  expect(dropped.apps).toContain("gone");
  expect(dropped.app_roles).toStartWith("2 roles");
  // Legacy tokens are never copied, and the import mints none: the new core mints a fresh one when the app starts.
  expect(await tokens()).toEqual(before);
  const again = await run(h, mini.root, { "app-task:dash": number });
  // A re-run finds every row already there: the same rows carried.
  expect(again).toMatchObject({ ok: true, value: { counts: { app_roles: { carried: 3 }, app_defaults: { carried: 2 }, previews: { carried: 1 } } } });
  expect((again as { value: { obligations: unknown[] } }).value.obligations).toHaveLength(7);
  expect((await live(h)).roles).toHaveLength(3);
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

test("an install without the stores imports nothing", async () => {
  h = await world();
  const mini = buildLegacyMini({ stores: [ACCOUNTS_DB, APPS_DB] });
  close = () => mini.close();
  const r = await run(h, mini.root);
  expect(r).toMatchObject({ ok: true, value: { counts: { app_roles: { read: 0, carried: 0 }, app_defaults: { read: 0, carried: 0 } }, obligations: [] } });
}, 60_000);

test("the gate host function answers only the apps platform's legacy import", async () => {
  h = await world();
  const d = { ws: h.ws, store: h.core.store };
  const args = { apps: [{ name: "dash", roles: [{ email: "x@example.test", role: "admin" }] }] };
  for (const call of [{ op: "tool:apps.app_deploy", module: { name: "apps-platform" } }, { op: "legacy_import:apps-platform", module: { name: "dash" } }, { op: "legacy_import:dash", module: { name: "apps-platform" } }])
    await expect(legacyGate(d, call, args)).rejects.toThrow("answers only the apps platform's own legacy import");
  expect(await h.q("select count(*)::int as n from core.app_roles where workspace_id = $1", [h.ws])).toEqual([{ n: 0 }]);
  await expect(legacyGate(d, { op: "legacy_import:apps-platform", module: { name: "apps-platform" } }, { apps: [{ name: "dash", roles: [], extra: 1 }] })).rejects.toThrow();
  expect(await legacyGate(d, { op: "legacy_import:apps-platform", module: { name: "apps-platform" } }, args)).toEqual({ dash: { declared: true, calls: true, stateful: true, roles: 1, refused_roles: 0, default: 0, refused_default: 0, task: 0 } });
}, 60_000);

test("the warehouse's people and identity links carry as legacy holds them, and re-import to the same", async () => {
  h = await world();
  const mini = buildLegacyMini({ stores: [ACCOUNTS_DB, APPS_DB] });
  close = () => mini.close();
  const t = "2026-12-01T10:00:00+00:00";
  const link = (source: string, id: string, person: number, status: string, decided: { by: string; reason: string } | null) => ({
    source, source_user_id: id, person_id: person, confidence: 1, status, evidence: "exact email match: ada@example.test", display_name: id, email: person === 7 ? "ada@example.test" : "bob@example.test",
    proposed_at: t, decided_at: decided ? t : null, decided_by: decided?.by ?? null, decision_reason: decided?.reason ?? null,
  });
  const warehouse = {
    "src_meta.person": [
      { person_id: 7, display_name: "Ada", email: "ada@example.test", created_at: t, updated_at: t },
      { person_id: 40, display_name: "Bob", email: "bob@example.test", created_at: t, updated_at: t },
    ],
    "src_meta.person_identity": [
      link("slack", "U1", 7, "approved", { by: "fleet-steward", reason: "same email on Slack and Jira" }),
      link("jira", "J1", 7, "approved", { by: "fleet-steward", reason: "same email on Slack and Jira" }),
      link("slack", "U2", 40, "rejected", { by: "fleet-steward", reason: "a shared mailbox" }),
      link("github", "g2", 40, "proposed", null),
    ],
  };
  const mod = (sql: string) => h!.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps_platform"')).then((r) => r.rows);
  const rows = () => mod("select i.source, i.source_user_id, i.person_id::int, i.status, i.decided_by, i.decision_reason, i.decided_at is not null as decided, p.email from <m>.person_identity i join <m>.person p using (person_id) order by i.source, i.source_user_id");
  const want = [
    { source: "github", source_user_id: "g2", person_id: 40, status: "proposed", decided_by: null, decision_reason: null, decided: false, email: "bob@example.test" },
    { source: "jira", source_user_id: "J1", person_id: 7, status: "approved", decided_by: "fleet-steward", decision_reason: "same email on Slack and Jira", decided: true, email: "ada@example.test" },
    { source: "slack", source_user_id: "U1", person_id: 7, status: "approved", decided_by: "fleet-steward", decision_reason: "same email on Slack and Jira", decided: true, email: "ada@example.test" },
    { source: "slack", source_user_id: "U2", person_id: 40, status: "rejected", decided_by: "fleet-steward", decision_reason: "a shared mailbox", decided: true, email: "bob@example.test" },
  ];
  expect(await legacyInvoke(h, "apps-platform", mini.root, [ACCOUNTS_DB, APPS_DB], {}, warehouse)).toMatchObject({ ok: true, value: { counts: { person: { read: 2, carried: 2 }, person_identity: { read: 4, carried: 4 } } } });
  expect(await rows()).toEqual(want);
  // A re-run makes the same rows again, whatever was written meanwhile.
  await mod("update <m>.person_identity set status = 'approved' where source_user_id = 'g2'");
  await legacyInvoke(h, "apps-platform", mini.root, [ACCOUNTS_DB, APPS_DB], {}, warehouse);
  expect(await rows()).toEqual(want);
  // The next person the proposal pass makes gets an id after legacy's.
  expect(await mod("insert into <m>.person (email) values ('new@example.test') returning person_id::int")).toEqual([{ person_id: 41 }]);
  // An install whose warehouse had no people tables leaves them alone.
  expect(await legacyInvoke(h, "apps-platform", mini.root, [ACCOUNTS_DB, APPS_DB])).toMatchObject({ ok: true });
  expect(await rows()).toEqual(want);
}, 60_000);
