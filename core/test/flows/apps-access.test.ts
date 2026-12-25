import { afterEach, expect, test } from "bun:test";
import { boardWorld, type BoardWorld } from "../board-world.ts";

// Who may open a shared app: the owner's session writes the rows the gate reads, and each write is held to the gate's own rules
// (roles, hosts, emails). Driven over the Board's HTTP gate as the signed-in owner.

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

async function setup() {
  const x = (w = await boardWorld());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'apps-platform', 'official', 'sha256:test', 'loaded', true)", [x.ws]);
  for (const name of ["alpha", "beta"]) await x.q("insert into core.apps (workspace_id, name, module, owner, decl) values ($1, $2, 'apps-platform', 'app-maintainer', '{}')", [x.ws, name]);
  await x.q("insert into core.apps (workspace_id, name, module, owner, decl, enabled) values ($1, 'gone', 'apps-platform', 'app-maintainer', '{}', false)", [x.ws]);
  const call = (method: "GET" | "POST", path: string, app: string, input: Record<string, unknown> = {}) => x.call(method, path, { input, params: { app } });
  // A route answers 200 with its body, or the refusal's status and `{ code, why }`.
  const ok = async (method: "GET" | "POST", path: string, app: string, input: Record<string, unknown> = {}) => {
    const r = await call(method, path, app, input);
    expect(r.status).toBe(200);
    return r.body;
  };
  return { x, call, ok };
}

const refusedWith = (r: { status: number; body: unknown }, status: number, code: string) => {
  expect(r.status).toBe(status);
  expect(r.body).toMatchObject({ code });
};

test("the owner reads and changes an app's sharing; every write lands in the rows the gate reads", async () => {
  const s = await setup();
  expect(await s.ok("GET", "/api/apps/:app/access", "alpha", {})).toEqual({ app: "alpha", host: null, aud: null, default_role: "blocked", roles: [] });
  await s.ok("POST", "/api/apps/:app/access", "alpha", { host: "alpha.team.example.com", aud: "aud-1", default_role: "viewer" });
  await s.ok("POST", "/api/apps/:app/roles", "alpha", { email: "  Ana@Example.COM ", role: "editor" });
  const shown = await s.ok("POST", "/api/apps/:app/roles", "alpha", { email: "bo@example.com", role: "admin" });
  expect(shown).toEqual({ app: "alpha", host: "alpha.team.example.com", aud: "aud-1", default_role: "viewer", roles: [{ email: "ana@example.com", role: "editor" }, { email: "bo@example.com", role: "admin" }] });
  expect(await s.x.q("select host, aud, default_role from core.app_access where workspace_id = $1 and app = 'alpha'", [s.x.ws])).toEqual([{ host: "alpha.team.example.com", aud: "aud-1", default_role: "viewer" }]);
  // A partial change leaves the rest; a role changes in place and null removes the person.
  await s.ok("POST", "/api/apps/:app/access", "alpha", { default_role: "blocked" });
  await s.ok("POST", "/api/apps/:app/roles", "alpha", { email: "ana@example.com", role: "viewer" });
  const after = await s.ok("POST", "/api/apps/:app/roles", "alpha", { email: "bo@example.com", role: null });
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
  await s.ok("POST", "/api/apps/:app/access", "alpha", { host: "alpha2.team.example.com" });
  expect(await s.ok("GET", "/api/apps/:app/access", "alpha", {})).toMatchObject({ host: "alpha2.team.example.com", aud: null, default_role: "blocked" });
  await s.ok("POST", "/api/apps/:app/access", "alpha", { aud: "aud-2" });
  expect(await s.ok("GET", "/api/apps/:app/access", "alpha", {})).toMatchObject({ host: "alpha2.team.example.com", aud: "aud-2" });
  await s.ok("POST", "/api/apps/:app/access", "alpha", { host: null });
  expect(await s.ok("GET", "/api/apps/:app/access", "alpha", {})).toMatchObject({ host: null, aud: null });
  await s.ok("POST", "/api/apps/:app/access", "alpha", { host: "alpha.team.example.com", aud: "aud-1" });
  // The list holds every enabled app (the launcher's cards), a disabled one left out.
  expect(await s.ok("GET", "/api/app-access", "")).toEqual({ apps: [after, { app: "beta", host: null, aud: null, default_role: "blocked", roles: [] }] });
  // Another app's rows are never touched.
  expect(await s.ok("GET", "/api/apps/:app/access", "beta", {})).toEqual({ app: "beta", host: null, aud: null, default_role: "blocked", roles: [] });
});

test("a disabled owner's session reads and writes nothing", async () => {
  const s = await setup();
  await s.ok("GET", "/api/app-access", "");
  await s.x.q("update core.users set disabled_at = now() where id = $1", [s.x.ownerId]);
  const r = await s.call("POST", "/api/apps/:app/roles", "alpha", { email: "x@example.com", role: "admin" });
  expect(r.status).toBeGreaterThanOrEqual(401);
  expect(r.status).toBeLessThanOrEqual(403);
  expect(await s.x.q("select * from core.app_roles", [])).toEqual([]);
  expect(await s.x.q("select * from core.app_access", [])).toEqual([]);
});

test("the gate's rules hold: default never admin, valid roles and hosts, one host per app, no unknown or disabled app", async () => {
  const s = await setup();
  const bad = async (path: string, input: Record<string, unknown>, app = "alpha") => expect((await s.call("POST", path, app, input)).status).toBe(400);
  await bad("/api/apps/:app/access", { default_role: "admin" });
  await bad("/api/apps/:app/access", { default_role: "Not A Role" });
  await bad("/api/apps/:app/access", { host: "not a host" });
  await bad("/api/apps/:app/access", { host: "localhost" });
  await bad("/api/apps/:app/roles", { email: "nobody", role: "member" });
  await bad("/api/apps/:app/roles", { email: "a@example.com", role: "x" });
  refusedWith(await s.call("POST", "/api/apps/:app/access", "alpha", { host: new URL(s.x.http.url).hostname }), 422, "host_taken");
  // pr-<n>.<host> is a pull request preview's address, never an app's own.
  refusedWith(await s.call("POST", "/api/apps/:app/access", "alpha", { host: "pr-3.shared.example.com" }), 422, "host_taken");
  await s.ok("POST", "/api/apps/:app/access", "alpha", { host: "shared.example.com" });
  refusedWith(await s.call("POST", "/api/apps/:app/access", "beta", { host: "shared.example.com" }), 422, "host_taken");
  refusedWith(await s.call("POST", "/api/apps/:app/access", "nope", { default_role: "member" }), 404, "not_found");
  refusedWith(await s.call("POST", "/api/apps/:app/access", "gone", { default_role: "member" }), 404, "not_found");
  refusedWith(await s.call("GET", "/api/apps/:app/access", "Bad Name"), 404, "not_found");
  expect(await s.x.q("select app, host, default_role from core.app_access order by app", [])).toEqual([{ app: "alpha", host: "shared.example.com", default_role: "blocked" }]);
});

