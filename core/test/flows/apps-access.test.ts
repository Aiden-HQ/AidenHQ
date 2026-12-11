import { afterEach, expect, test } from "bun:test";
import { appAccessRoutes, InputError, isRefusal } from "../../src/board/index.ts";
import { UserId } from "../../src/kinds/index.ts";
import { settingsWorld } from "../settings-fixture.ts";

// Who may open a shared app: the owner's session writes the rows the gate reads, nobody else does, and each write is
// held to the gate's own rules (roles, hosts, emails).

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup() {
  const x = await settingsWorld();
  cleanups.push(() => x.close());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'apps-platform', 'official', 'sha256:test', 'loaded', true)", [x.ws]);
  for (const name of ["alpha", "beta"]) await x.q("insert into core.apps (workspace_id, name, module, owner, decl) values ($1, $2, 'apps-platform', 'app-maintainer', '{}')", [x.ws, name]);
  await x.q("insert into core.apps (workspace_id, name, module, owner, decl, enabled) values ($1, 'gone', 'apps-platform', 'app-maintainer', '{}', false)", [x.ws]);
  const [row] = await x.q("insert into core.users (workspace_id, email, name, role) values ($1, 'member@example.com', 'Member', 'member') returning id", [x.ws]);
  const member = UserId.parse(row?.id);
  const routes = appAccessRoutes({ store: x.core.store, origin: () => "https://board.example.com" });
  const find = (method: string, path: string) => {
    const r = routes.find((y) => y.method === method && y.path === path);
    if (!r || !("handle" in r)) throw new Error(`no route ${method} ${path}`);
    return r;
  };
  const call = (method: "GET" | "POST", path: string, app: string, input: unknown, user: UserId | "nobody" = UserId.parse(x.ownerId)) =>
    find(method, path).handle({ ws: x.ws, ...(user !== "nobody" ? { user } : {}), via: "board", input, params: { app }, req: new Request("http://x") });
  return { x, member, call };
}

const refusedWith = (r: unknown, code: string) => expect(isRefusal(r) ? r.code : r).toBe(code);

test("the owner reads and changes an app's sharing; every write lands in the rows the gate reads", async () => {
  const s = await setup();
  expect(await s.call("GET", "/api/apps/:app/access", "alpha", {})).toEqual({ app: "alpha", host: null, aud: null, default_role: "blocked", roles: [] });
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "alpha.team.example.com", aud: "aud-1", default_role: "viewer" });
  await s.call("POST", "/api/apps/:app/roles", "alpha", { email: "  Ana@Example.COM ", role: "editor" });
  const shown = await s.call("POST", "/api/apps/:app/roles", "alpha", { email: "bo@example.com", role: "admin" });
  expect(shown).toEqual({ app: "alpha", host: "alpha.team.example.com", aud: "aud-1", default_role: "viewer", roles: [{ email: "ana@example.com", role: "editor" }, { email: "bo@example.com", role: "admin" }] });
  expect(await s.x.q("select host, aud, default_role from core.app_access where workspace_id = $1 and app = 'alpha'", [s.x.ws])).toEqual([{ host: "alpha.team.example.com", aud: "aud-1", default_role: "viewer" }]);
  // A partial change leaves the rest; a role changes in place and null removes the person.
  await s.call("POST", "/api/apps/:app/access", "alpha", { default_role: "blocked" });
  await s.call("POST", "/api/apps/:app/roles", "alpha", { email: "ana@example.com", role: "viewer" });
  const after = await s.call("POST", "/api/apps/:app/roles", "alpha", { email: "bo@example.com", role: null });
  expect(after).toEqual({ app: "alpha", host: "alpha.team.example.com", aud: "aud-1", default_role: "blocked", roles: [{ email: "ana@example.com", role: "viewer" }] });
  // The owner's changes on the Board stay in the Access page's history, and each also writes one audit event.
  expect((await s.x.q("select subject, before, after, by from core.app_access_log where app = 'alpha' order by id")).map((r) => [r.subject, r.before, r.after])).toEqual([
    ["(default)", "blocked", "viewer"], ["ana@example.com", null, "editor"], ["bo@example.com", null, "admin"], ["(default)", "viewer", "blocked"], ["ana@example.com", "editor", "viewer"], ["bo@example.com", "admin", null],
  ]);
  expect((await s.x.q("select kind, actor, body from events.log where kind in ('app.access', 'app.role') order by position")).map((r) => [r.kind, r.actor.kind, r.body.target, r.body.detail])).toEqual([
    ["app.access", "user", "alpha", "host alpha.team.example.com · audience aud-1 · default role viewer"],
    ["app.role", "user", "alpha", "ana@example.com → editor"],
    ["app.role", "user", "alpha", "bo@example.com → admin"],
    ["app.access", "user", "alpha", "default role blocked"],
    ["app.role", "user", "alpha", "ana@example.com → viewer"],
    ["app.role", "user", "alpha", "bo@example.com → removed"],
  ]);
  // An audience belongs to its host: a new host with none named drops the old one's; an audience alone keeps the host; null clears.
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "alpha2.team.example.com" });
  expect(await s.call("GET", "/api/apps/:app/access", "alpha", {})).toMatchObject({ host: "alpha2.team.example.com", aud: null, default_role: "blocked" });
  await s.call("POST", "/api/apps/:app/access", "alpha", { aud: "aud-2" });
  expect(await s.call("GET", "/api/apps/:app/access", "alpha", {})).toMatchObject({ host: "alpha2.team.example.com", aud: "aud-2" });
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: null });
  expect(await s.call("GET", "/api/apps/:app/access", "alpha", {})).toMatchObject({ host: null, aud: null });
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "alpha.team.example.com", aud: "aud-1" });
  // The list holds every enabled app (the launcher's cards), a disabled one left out.
  expect(await s.call("GET", "/api/app-access", "", {})).toEqual({ apps: [after, { app: "beta", host: null, aud: null, default_role: "blocked", roles: [] }] });
  // Another app's rows are never touched.
  expect(await s.call("GET", "/api/apps/:app/access", "beta", {})).toEqual({ app: "beta", host: null, aud: null, default_role: "blocked", roles: [] });
});

test("only the owner's own session reads or writes; a member, a disabled owner and no session are refused", async () => {
  const s = await setup();
  for (const user of [s.member, "nobody" as const]) {
    refusedWith(await s.call("GET", "/api/apps/:app/access", "alpha", {}, user), "not_owner");
    refusedWith(await s.call("GET", "/api/app-access", "", {}, user), "not_owner");
    refusedWith(await s.call("POST", "/api/apps/:app/access", "alpha", { default_role: "member" }, user), "not_owner");
    refusedWith(await s.call("POST", "/api/apps/:app/roles", "alpha", { email: "x@example.com", role: "admin" }, user), "not_owner");
  }
  await s.x.q("update core.users set disabled_at = now() where id = $1", [s.x.ownerId]);
  refusedWith(await s.call("POST", "/api/apps/:app/roles", "alpha", { email: "x@example.com", role: "admin" }), "not_owner");
  expect(await s.x.q("select * from core.app_roles", [])).toEqual([]);
  expect(await s.x.q("select * from core.app_access", [])).toEqual([]);
});

test("the gate's rules hold: default never admin, valid roles and hosts, one host per app, no unknown or disabled app", async () => {
  const s = await setup();
  const bad = async (path: string, input: unknown, app = "alpha") => {
    expect(() => s.call("POST", path, app, input)).toThrow(InputError);
  };
  await bad("/api/apps/:app/access", { default_role: "admin" });
  await bad("/api/apps/:app/access", { default_role: "Not A Role" });
  await bad("/api/apps/:app/access", { host: "not a host" });
  await bad("/api/apps/:app/access", { host: "localhost" });
  await bad("/api/apps/:app/roles", { email: "nobody", role: "member" });
  await bad("/api/apps/:app/roles", { email: "a@example.com", role: "x" });
  refusedWith(await s.call("POST", "/api/apps/:app/access", "alpha", { host: "board.example.com" }), "host_taken");
  // pr-<n>.<host> is a pull request preview's address, never an app's own.
  refusedWith(await s.call("POST", "/api/apps/:app/access", "alpha", { host: "pr-3.shared.example.com" }), "host_taken");
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "shared.example.com" });
  refusedWith(await s.call("POST", "/api/apps/:app/access", "beta", { host: "shared.example.com" }), "host_taken");
  refusedWith(await s.call("POST", "/api/apps/:app/access", "nope", { default_role: "member" }), "not_found");
  refusedWith(await s.call("POST", "/api/apps/:app/access", "gone", { default_role: "member" }), "not_found");
  refusedWith(await s.call("GET", "/api/apps/:app/access", "Bad Name", {}), "not_found");
  expect(await s.x.q("select app, host, default_role from core.app_access order by app", [])).toEqual([{ app: "alpha", host: "shared.example.com", default_role: "blocked" }]);
});

test("a module's own web name is reserved while the module is on, and stays the app's when one is already there", async () => {
  const s = await setup();
  await s.x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'monitoring', 'official', 'sha256:test', 'loaded', true)", [s.x.ws]);
  refusedWith(await s.call("POST", "/api/apps/:app/access", "alpha", { host: "grafana.example.com" }), "host_taken");
  // Only that name under the Board's own domain: another zone, another label and an app's own name are fine.
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "grafana.team.example.net" });
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "grafana2.example.com" });
  // With monitoring off the name is any app's again; the updater leaves an app already there alone if it comes back on.
  await s.x.q("update core.modules set enabled = false where workspace_id = $1 and name = 'monitoring'", [s.x.ws]);
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "grafana.example.com" });
  expect(await s.call("GET", "/api/apps/:app/access", "alpha", {})).toMatchObject({ host: "grafana.example.com" });
  // Back on, the app that holds the name keeps it (the Sharing form re-sends it), and no other app can take it.
  await s.x.q("update core.modules set enabled = true where workspace_id = $1 and name = 'monitoring'", [s.x.ws]);
  expect(await s.call("POST", "/api/apps/:app/access", "alpha", { host: "grafana.example.com", aud: "aud-1" })).toMatchObject({ host: "grafana.example.com", aud: "aud-1" });
  refusedWith(await s.call("POST", "/api/apps/:app/access", "beta", { host: "grafana.example.com" }), "host_taken");
  // Once the app moves off, the name is the module's again.
  await s.call("POST", "/api/apps/:app/access", "alpha", { host: "team.example.org" });
  refusedWith(await s.call("POST", "/api/apps/:app/access", "alpha", { host: "grafana.example.com" }), "host_taken");
});
