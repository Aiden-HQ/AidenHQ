import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { startHttp, type Http } from "../../src/http/index.ts";
import { UserId, WorkspaceId } from "../../src/kinds/index.ts";
import { appPasses, createGate, GATE_HEADER, gateSecret, identityKeys, PASS_DOOR, type GateDeps } from "../../src/modhost/index.ts";
import { serviceName } from "../../src/kinds/index.ts";
import { fixtures, gateRoutes, hostWorld, type HostWorld } from "../modhost-world.ts";

// Phase 3b Task 9, the kernel's half of the apps gate: the route table, who a visitor is and their role, the Board's one-time
// handoff to an app host's own session, app sessions, and the app caller route refused to anything but the gate's app door.

// One world (apps loaded, the gate mounted on its own listener) for the file. Each test starts from the baseline the world
// booted with: `gateWorld` puts back the rows a test changes (apps, their tokens, modules, users) and drops everything the gate
// and the Board's sessions added.
type Booted = Awaited<ReturnType<typeof boot>>;
let booted: Promise<Booted> | undefined;
afterAll(async () => {
  const g = await booted?.catch(() => undefined);
  await g?.extra.stop();
  await g?.w.close();
}, 60_000);

const noCalls = { scopes: async () => [], start: async () => ({}), fetch: async () => ({}), summonCheck: async () => "ok", webhook: async () => ({}), listen: async () => ({}) };

const BASELINE = [
  ["core.apps", ["workspace_id", "name"]],
  ["core.app_tokens", ["workspace_id", "app"]],
  ["core.modules", ["workspace_id", "name"]],
  ["core.users", ["id"]],
] as const;

async function boot() {
  const w = await hostWorld({ http: true, livenessMs: 5_000, dirs: { local: join(fixtures, "apps") }, sources: { loaded: [], calls: noCalls, vault: { get: () => undefined, put: () => undefined } } });
  const settings: Record<string, unknown> = {};
  const who: { signedIn?: "owner" | undefined } = {};
  const deps: GateDeps = {
    store: w.core.store,
    ws: w.ws,
    vault: w.vault.vault,
    passes: appPasses(),
    url: PASS_DOOR,
    signin: () => "https://board.example.com",
    appOrigin: "https://{app}.apps.example.com",
    setting: (k) => settings[k],
    session: async (cookie) => (cookie === "board=ok" && who.signedIn ? { id: await boardSession(w), user: UserId.parse(await ownerId(w)), workspace: WorkspaceId.parse(w.ws), role: who.signedIn } : undefined),
    // A box's session (runtime/app-sessions.ts): one live token, for alpha.
    boxSession: async (token, app) => (token === `ahqb_${"b".repeat(43)}` && app === "alpha" ? { agent: "ui-reviewer", origin: "http://alpha.app-session.localhost:8200", until: 1 } : undefined),
  };
  const gate = createGate(deps);
  const extra = startHttp({ port: 0 });
  gate.mount(extra);
  const baseline = new Map<string, unknown>();
  for (const [table] of BASELINE) baseline.set(table, (await w.q(`select coalesce(jsonb_agg(t), '[]') as rows from ${table} t`))[0]?.rows);
  return { w, deps, gate, extra, settings, who, baseline };
}

async function gateWorld(signedIn?: "owner") {
  booted ??= boot();
  const { w, deps, gate, extra, settings, who, baseline } = await booted;
  who.signedIn = signedIn;
  for (const k of Object.keys(settings)) delete settings[k];
  await w.db.owner.tx(async (tx) => {
    await tx.query("delete from core.app_access_log; delete from core.app_roles; delete from core.app_access; delete from core.gate_handoffs; delete from core.gate_sessions; delete from auth.session");
    for (const [table, pk] of [...BASELINE].reverse()) await tx.query(`delete from ${table} t where not exists (select 1 from jsonb_populate_recordset(null::${table}, $1::jsonb) b where ${pk.map((c) => `b.${c} = t.${c}`).join(" and ")})`, [JSON.stringify(baseline.get(table))]);
    for (const [table, pk] of BASELINE) {
      const cols = (await tx.query("select column_name from information_schema.columns where table_schema || '.' || table_name = $1 and column_name <> all($2) order by ordinal_position", [table, pk])).rows.map((r) => `${r.column_name} = excluded.${r.column_name}`);
      await tx.query(`insert into ${table} select * from jsonb_populate_recordset(null::${table}, $1::jsonb) on conflict (${pk.join(", ")}) do update set ${cols.join(", ")}`, [JSON.stringify(baseline.get(table))]);
    }
  });
  const url = extra.url;
  const secret = gateSecret(w.vault.vault);
  const post = async (path: string, body: unknown, key = secret) => {
    const r = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", [GATE_HEADER]: key }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => undefined) };
  };
  const share = async (app: string, host: string, defaultRole = "blocked") =>
    w.q("insert into core.app_access (workspace_id, app, host, default_role) values ($1, $2, $3, $4)", [w.ws, app, host, defaultRole]);
  return { ...w, deps, gate, extra, url, secret, post, share, settings };
}

// The Board's session row the handoff is bound to: what a sign-out deletes.
const boardSession = async (w: HostWorld) => {
  const [row] = await w.q(`insert into auth.session ("expiresAt", token, "updatedAt", "userId") values (now() + interval '1 day', gen_random_uuid()::text, now(), $1) on conflict (token) do nothing returning id`, [await ownerId(w)]);
  return String(row?.id);
};
const ownerId = async (w: HostWorld) => String((await w.q("select id from core.users where workspace_id = $1 and role = 'owner'", [w.ws]))[0]?.id);

test("the route table is the gate's alone and names shared hosts, doors and every enabled app's address", async () => {
  const g = await gateWorld();
  expect((await fetch(`${g.url}/v1/gate/routes`)).status).toBe(404);
  expect((await fetch(`${g.url}/v1/gate/routes`, { headers: { [GATE_HEADER]: "wrong" } })).status).toBe(404);
  await g.share("alpha", "alpha.team.example.com");
  await g.q("update core.apps set address = '10.232.0.8:8080' where workspace_id = $1 and name = 'alpha'", [g.ws]);
  await g.q(`update core.apps set decl = decl || '{"expose": true}' where workspace_id = $1 and name = 'beta'`, [g.ws]);
  g.settings.app_login = "access";
  g.settings.access_team = "acme.cloudflareaccess.com";
  const r = await fetch(`${g.url}/v1/gate/routes`, { headers: { [GATE_HEADER]: g.secret } });
  expect(await r.json()).toEqual({
    login: "access",
    signin: "https://board.example.com",
    access: { issuer: "https://acme.cloudflareaccess.com", certs_url: "https://acme.cloudflareaccess.com/cdn-cgi/access/certs" },
    hosts: { "alpha.team.example.com": { app: "alpha", origin: "https://alpha.team.example.com" }, "beta.apps.example.com": { app: "beta", origin: "https://beta.apps.example.com", door: true } },
    apps: { alpha: { address: "10.232.0.8:8080" }, beta: { address: null } },
  });
  // A door never takes a host an app is shared at.
  await g.q("delete from core.app_access where workspace_id = $1 and app = 'alpha'", [g.ws]);
  await g.share("beta", "alpha.apps.example.com");
  await g.q(`update core.apps set decl = decl || '{"expose": true}' where workspace_id = $1 and name = 'alpha'`, [g.ws]);
  expect((await gateRoutes(g.deps)).hosts["alpha.apps.example.com"]).toEqual({ app: "beta", origin: "https://alpha.apps.example.com" });
  await g.q("delete from core.app_access where workspace_id = $1 and app = 'beta'", [g.ws]);
  await g.share("alpha", "alpha.team.example.com");
  // A disabled app leaves the table at once.
  await g.q("update core.apps set enabled = false where workspace_id = $1 and name = 'alpha'", [g.ws]);
  expect(Object.keys((await gateRoutes(g.deps)).hosts)).toEqual(["beta.apps.example.com"]);
});

test("a visitor's role: the owner is admin, then the email's role, the app's default, or blocked; a door is the owner's", async () => {
  const g = await gateWorld();
  await g.share("alpha", "alpha.team.example.com");
  await g.q(`update core.apps set decl = decl || '{"expose": true}' where workspace_id = $1 and name = 'beta'`, [g.ws]);
  const who = (host: string, email: string) => g.post("/v1/gate/who", { host, email });
  expect(await who("alpha.team.example.com", "O@X.test")).toEqual({ status: 200, body: { email: "o@x.test", name: "Owner", role: "admin", app: "alpha" } });
  expect((await who("alpha.team.example.com", "stranger@x.test")).status).toBe(403);
  await g.q("insert into core.app_roles (workspace_id, app, email, role) values ($1, 'alpha', 'stranger@x.test', 'member')", [g.ws]);
  expect((await who("alpha.team.example.com", "stranger@x.test")).body).toEqual({ email: "stranger@x.test", name: "", role: "member", app: "alpha" });
  await g.q("update core.app_access set default_role = 'viewer' where workspace_id = $1 and app = 'alpha'", [g.ws]);
  expect((await who("alpha.team.example.com", "anyone@x.test")).body).toEqual({ email: "anyone@x.test", name: "", role: "viewer", app: "alpha" });
  // A disabled account gets nothing, whatever the app's default.
  await g.q("insert into core.users (workspace_id, email, name, role, disabled_at) values ($1, 'gone@x.test', 'Gone', 'member', now())", [g.ws]);
  expect((await who("alpha.team.example.com", "gone@x.test")).status).toBe(403);
  // A door opens for the owner alone, and an unknown host is no app's.
  expect((await who("beta.apps.example.com", "o@x.test")).body).toEqual({ email: "o@x.test", name: "Owner", role: "admin", app: "beta" });
  expect((await who("beta.apps.example.com", "stranger@x.test")).status).toBe(403);
  expect((await who("nobody.example.com", "o@x.test")).status).toBe(403);
  expect((await g.post("/v1/gate/who", { host: "alpha.team.example.com", email: "o@x.test" }, "wrong")).status).toBe(404);
});

test("My apps: the setting names the host; the list is every shared app the visitor isn't blocked from, by name, with their role", async () => {
  const g = await gateWorld("owner");
  await g.share("beta", "beta.team.example.com", "viewer");
  await g.share("alpha", "alpha.team.example.com");
  const mine = (host: string, who: Record<string, string>) => g.post("/v1/gate/mine", { host, ...who });
  // Unset: no host lists apps, and the table names none.
  expect((await mine("apps.team.example.com", { email: "o@x.test" })).status).toBe(403);
  expect((await gateRoutes(g.deps)).my_apps).toBeUndefined();
  g.settings.my_apps = { host: "apps.team.example.com", aud: "aud-apps" };
  expect((await gateRoutes(g.deps)).my_apps).toEqual({ host: "apps.team.example.com", aud: "aud-apps" });
  expect((await mine("beta.team.example.com", { email: "o@x.test" })).status).toBe(403);
  // The owner is admin of every shared app; a door is never listed.
  const owner = await mine("apps.team.example.com", { email: "O@X.test" });
  expect(owner).toEqual({ status: 200, body: { email: "o@x.test", name: "Owner", apps: [{ host: "alpha.team.example.com", app: "alpha", role: "admin" }, { host: "beta.team.example.com", app: "beta", role: "admin" }] } });
  // Anyone else: their assignment, else the app's default, else the app is left off.
  expect((await mine("apps.team.example.com", { email: "ann@x.test" })).body.apps).toEqual([{ host: "beta.team.example.com", app: "beta", role: "viewer" }]);
  await g.q("insert into core.app_roles (workspace_id, app, email, role) values ($1, 'alpha', 'ann@x.test', 'member')", [g.ws]);
  expect((await mine("apps.team.example.com", { email: "ann@x.test" })).body.apps).toEqual([{ host: "alpha.team.example.com", app: "alpha", role: "member" }, { host: "beta.team.example.com", app: "beta", role: "viewer" }]);
  // A disabled account, a bad request and a stranger to the gate get nothing.
  await g.q("insert into core.users (workspace_id, email, name, role, disabled_at) values ($1, 'gone@x.test', 'Gone', 'member', now())", [g.ws]);
  expect((await mine("apps.team.example.com", { email: "gone@x.test" })).status).toBe(403);
  expect((await mine("apps.team.example.com", { email: "not-an-email" })).status).toBe(401);
  expect((await g.post("/v1/gate/mine", { host: "apps.team.example.com" })).status).toBe(400);
  expect((await g.post("/v1/gate/mine", { host: "apps.team.example.com", email: "o@x.test" }, "wrong")).status).toBe(404);
  // An app with only a door (the owner's) is left off the list.
  await g.q("delete from core.app_access where workspace_id = $1 and app = 'beta'", [g.ws]);
  await g.q(`update core.apps set decl = decl || '{"expose": true}' where workspace_id = $1 and name = 'beta'`, [g.ws]);
  expect((await gateRoutes(g.deps)).hosts["beta.apps.example.com"]?.door).toBe(true);
  expect((await mine("apps.team.example.com", { email: "o@x.test" })).body.apps).toEqual([{ host: "alpha.team.example.com", app: "alpha", role: "admin" }]);
  // An app's door never takes the My apps host: it stays the catalogue's.
  g.settings.my_apps = { host: "beta.apps.example.com" };
  const reserved = await gateRoutes(g.deps);
  expect(reserved.hosts["beta.apps.example.com"]).toBeUndefined();
  expect(reserved.my_apps).toEqual({ host: "beta.apps.example.com" });
  g.settings.my_apps = { host: "apps.team.example.com", aud: "aud-apps" };
  // An app shared at the My apps host's name keeps it.
  g.settings.my_apps = { host: "alpha.team.example.com" };
  expect((await gateRoutes(g.deps)).my_apps).toBeUndefined();
  // A setting that isn't { host, aud? } names nothing.
  g.settings.my_apps = { host: "Not A Host" };
  expect((await gateRoutes(g.deps)).my_apps).toBeUndefined();
});

test("My apps: an app's Access page is for its admins, who set roles and the default under legacy's rules, each change logged", async () => {
  const g = await gateWorld();
  await g.share("alpha", "alpha.team.example.com", "viewer");
  await g.share("beta", "beta.team.example.com");
  g.settings.my_apps = { host: "apps.team.example.com" };
  const H = "apps.team.example.com";
  const page = (email: string, app = "alpha", host = H) => g.post("/v1/gate/access/page", { host, email, app });
  const role = (email: string, target: string, r: string | null, app = "alpha") => g.post("/v1/gate/access/role", { host: H, email, app, target, role: r });
  const dflt = (email: string, r: string, app = "alpha") => g.post("/v1/gate/access/default", { host: H, email, app, role: r });
  await g.q("insert into core.app_roles (workspace_id, app, email, role) values ($1, 'alpha', 'ann@x.test', 'admin'), ($1, 'alpha', 'bob@x.test', 'member')", [g.ws]);
  // The owner and the app's own admins; a member, a stranger, another app's admin and a stranger to the gate are refused.
  expect((await page("o@x.test")).status).toBe(200);
  expect((await page("ann@x.test")).status).toBe(200);
  expect((await page("bob@x.test")).status).toBe(403);
  expect((await page("nobody@x.test")).status).toBe(403);
  expect((await page("ann@x.test", "beta")).status).toBe(403);
  expect((await page("o@x.test", "nope")).status).toBe(404);
  expect((await page("o@x.test", "alpha", "alpha.team.example.com")).status).toBe(403);
  expect((await g.post("/v1/gate/access/page", { host: H, email: "o@x.test", app: "alpha" }, "wrong")).status).toBe(404);
  // An admin whose account is disabled is nobody.
  await g.q("insert into core.users (workspace_id, email, name, role, disabled_at) values ($1, 'ann@x.test', 'Ann', 'member', now())", [g.ws]);
  expect((await page("ann@x.test")).status).toBe(403);
  await g.q("delete from core.users where workspace_id = $1 and email = 'ann@x.test'", [g.ws]);
  expect((await role("bob@x.test", "cat@x.test", "member")).status).toBe(403);
  // An app admin sets, changes and removes a role; the page shows the people, the roles in use and who changed what.
  expect((await role("ann@x.test", "Cat@X.test", "member")).body).toEqual({ ok: true });
  expect((await role("ann@x.test", "cat@x.test", "viewer")).status).toBe(200);
  const view = (await page("ann@x.test")).body;
  expect(view.assignments).toEqual([{ email: "ann@x.test", role: "admin", set_by: "" }, { email: "bob@x.test", role: "member", set_by: "" }, { email: "cat@x.test", role: "viewer", set_by: "ann@x.test" }]);
  expect(view.default).toBe("viewer");
  expect(view.host).toBe("alpha.team.example.com");
  expect(view.roles.map((r: { name: string }) => r.name)).toEqual(["blocked", "member", "admin", "viewer"]);
  expect(view.log.map((l: { subject: string; before: string | null; after: string | null; by: string }) => [l.subject, l.before, l.after, l.by])).toEqual([["cat@x.test", "member", "viewer", "ann@x.test"], ["cat@x.test", null, "member", "ann@x.test"]]);
  expect((await role("ann@x.test", "cat@x.test", null)).status).toBe(200);
  expect((await g.q("select role from core.app_roles where app = 'alpha' and email = 'cat@x.test'")).length).toBe(0);
  // The rules: an address, the owner (an admin of every app), a role the app doesn't have, a default of admin.
  expect((await role("ann@x.test", "not-an-email", "member")).status).toBe(400);
  expect((await role("ann@x.test", "o@x.test", "member")).body.why).toContain("AidenHQ admin");
  expect((await role("ann@x.test", "dan@x.test", "boss")).body.why).toContain("no role boss");
  expect((await dflt("ann@x.test", "admin")).status).toBe(400);
  expect((await dflt("ann@x.test", "boss")).status).toBe(400);
  expect((await dflt("ann@x.test", "member")).status).toBe(200);
  expect((await g.q("select default_role from core.app_access where app = 'alpha'"))[0]?.default_role).toBe("member");
  expect((await page("ann@x.test")).body.log[0]).toMatchObject({ subject: "(default)", before: "viewer", after: "member", by: "ann@x.test" });
  // A change on another app by that app's non-admin is refused whole.
  expect((await role("ann@x.test", "dan@x.test", "member", "beta")).status).toBe(403);
  expect((await g.q("select by from core.app_access_log where app = 'alpha' order by id")).map((r) => r.by)).toEqual(["ann@x.test", "ann@x.test", "ann@x.test", "ann@x.test"]);
  // Two admins changing each other at once: each is answered (the second may find it is no longer one), nobody deadlocks.
  await g.q("update core.app_roles set role = 'admin' where app = 'alpha' and email = 'bob@x.test'");
  const both = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? role("bob@x.test", "ann@x.test", "admin") : role("ann@x.test", "bob@x.test", "admin"))));
  expect(both.every((r) => r.status === 200 || r.status === 403)).toBe(true);
  const swap = await Promise.all([role("ann@x.test", "bob@x.test", "member"), role("bob@x.test", "ann@x.test", "member")]);
  expect(swap.map((r) => r.status).sort()).toContain(200);
  expect(swap.every((r) => r.status === 200 || r.status === 403)).toBe(true);
});

test("My apps: the Board hands a signed-in person a code for the My apps host, whose session lists their apps", async () => {
  const g = await gateWorld("owner");
  await g.share("alpha", "alpha.team.example.com");
  g.settings.my_apps = { host: "apps.team.example.com" };
  const state = "0123456789abcdef0123456789abcdef";
  const start = (to: string) => fetch(`${g.url}/auth/app-handoff?${new URLSearchParams({ to, state, next: "/" })}`, { headers: { cookie: "board=ok" }, redirect: "manual" });
  expect((await start("https://apps.team.example.com/x")).status).toBe(400);
  expect((await start("http://apps.team.example.com")).status).toBe(400);
  const ok = await start("https://apps.team.example.com");
  expect(ok.status).toBe(302);
  const code = new URL(ok.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const token = String((await g.post("/v1/gate/handoff", { code, host: "apps.team.example.com", state })).body.token);
  expect((await g.post("/v1/gate/mine", { host: "apps.team.example.com", session: token })).body).toEqual({ email: "o@x.test", name: "Owner", apps: [{ host: "alpha.team.example.com", app: "alpha", role: "admin" }] });
  // A session handed to an app's host lists nothing on this one.
  expect((await g.post("/v1/gate/mine", { host: "apps.team.example.com", session: "x".repeat(43) })).status).toBe(401);
});

test("the Board hands a signed-in person one code for one host and browser, redeemed once for that host's session", async () => {
  const g = await gateWorld("owner");
  await g.share("alpha", "alpha.team.example.com");
  const state = "0123456789abcdef0123456789abcdef";
  const start = (cookie: string, again = false, to = "https://alpha.team.example.com") =>
    fetch(`${g.url}/auth/app-handoff?${new URLSearchParams({ to, state, next: "/x?y=1", ...(again ? { again: "1" } : {}) })}`, { headers: { cookie }, redirect: "manual" });
  // No Board cookie (a SameSite=Strict cookie stays behind on a cross-site redirect): one same-site reload, then sign-in.
  const first = await start("");
  expect(first.status).toBe(200);
  expect(await first.text()).toContain("again=1");
  expect((await start("", true)).headers.get("location")).toStartWith("/#/sign-in?next=%2Fauth%2Fapp-handoff");
  expect((await start("board=ok", false, "https://evil.example.com")).status).toBe(400);
  const ok = await start("board=ok");
  expect(ok.status).toBe(302);
  const back = new URL(ok.headers.get("location") ?? "");
  expect(back.origin + back.pathname).toBe("https://alpha.team.example.com/.auth/handoff");
  expect(back.searchParams.get("next")).toBe("/x?y=1");
  const code = back.searchParams.get("code") ?? "";
  expect((await g.post("/v1/gate/handoff", { code, host: "alpha.team.example.com", state: "f".repeat(32) })).status).toBe(403);
  // A refused redeem spent the code: it is one use, whoever tries.
  const again = new URL((await start("board=ok")).headers.get("location") ?? "").searchParams.get("code") ?? "";
  expect((await g.post("/v1/gate/handoff", { code: again, host: "other.example.com", state })).status).toBe(403);
  const fresh = new URL((await start("board=ok")).headers.get("location") ?? "").searchParams.get("code") ?? "";
  const redeemed = await g.post("/v1/gate/handoff", { code: fresh, host: "alpha.team.example.com", state });
  expect(redeemed.status).toBe(200);
  expect((await g.post("/v1/gate/handoff", { code: fresh, host: "alpha.team.example.com", state })).status).toBe(403);
  const session = String(redeemed.body.token);
  expect(await g.q("select count(*)::int as n from core.gate_sessions where token_hash = $1", [session])).toEqual([{ n: 0 }]);
  expect((await g.post("/v1/gate/who", { host: "alpha.team.example.com", session })).body).toEqual({ email: "o@x.test", name: "Owner", role: "admin", app: "alpha" });
  // Bound to its host: the same token names nobody on another app's host.
  await g.share("beta", "beta.team.example.com", "member");
  expect((await g.post("/v1/gate/who", { host: "beta.team.example.com", session })).status).toBe(401);
  await g.post("/v1/gate/sign-out", { host: "alpha.team.example.com", session });
  expect((await g.post("/v1/gate/who", { host: "alpha.team.example.com", session })).status).toBe(401);
  // The app session lives with the Board session that handed it out: its sign-out ends both.
  const code2 = new URL((await start("board=ok")).headers.get("location") ?? "").searchParams.get("code") ?? "";
  const second = String((await g.post("/v1/gate/handoff", { code: code2, host: "alpha.team.example.com", state })).body.token);
  expect((await g.post("/v1/gate/who", { host: "alpha.team.example.com", session: second })).status).toBe(200);
  await g.q("delete from auth.session");
  expect((await g.post("/v1/gate/who", { host: "alpha.team.example.com", session: second })).status).toBe(401);
});

test("an app session reaches one running app as one role, while its owner stays live", async () => {
  const g = await gateWorld();
  const owner = UserId.parse(await ownerId(g));
  const ws = WorkspaceId.parse(g.ws);
  expect(await g.gate.appSession(ws, owner, "alpha", "member")).toMatchObject({ kind: "refused", code: "not_running" });
  expect(await g.gate.appSession(ws, owner, "nope", "admin")).toMatchObject({ kind: "refused", code: "not_found" });
  await g.q("update core.apps set address = '10.232.0.8:8080' where workspace_id = $1 and name = 'alpha'", [g.ws]);
  const s = await g.gate.appSession(ws, owner, "alpha", "member");
  if ("kind" in s) throw new Error(s.why);
  expect(s.token).toMatch(/^ahqs_[A-Za-z0-9_-]{43}$/);
  expect(s.origin).toBe("https://alpha.app-session.invalid");
  expect(Date.parse(s.expiresAt) - Date.now()).toBeLessThanOrEqual(3_600_000);
  const check = (token: string, app: string) => g.post("/v1/gate/app-session", { token, app });
  expect((await check(s.token, "alpha")).body).toMatchObject({ email: "o@x.test", role: "member", origin: "https://alpha.app-session.invalid" });
  expect((await check(s.token, "beta")).status).toBe(401);
  expect((await check(`ahqs_${"x".repeat(43)}`, "alpha")).status).toBe(401);
  expect((await g.post("/v1/gate/app-session", { token: s.token, app: "alpha" }, "wrong")).status).toBe(404);
  await g.q("update core.users set disabled_at = now() where workspace_id = $1 and role = 'owner'", [g.ws]);
  expect((await check(s.token, "alpha")).status).toBe(401);
  // A box's read-only session is answered by its own checks, never as an owner's.
  expect((await check(`ahqb_${"b".repeat(43)}`, "alpha")).body).toEqual({ app: "alpha", agent: "ui-reviewer", origin: "http://alpha.app-session.localhost:8200", until: 1, read_only: true });
  expect((await check(`ahqb_${"b".repeat(43)}`, "beta")).status).toBe(401);
  expect((await check(`ahqb_${s.token.slice(5)}`, "alpha")).status).toBe(401);
});

test("the app-session relay needs its header, reaches only the gate, and keeps app pages off the Board's origin", async () => {
  const g = await gateWorld();
  const seen: { host: string | null; url: string; session: string | null; auth: string | null }[] = [];
  const fakeGate = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (seen.push({ host: req.headers.get("host"), url: new URL(req.url).pathname + new URL(req.url).search, session: req.headers.get("x-aidenhq-app-session"), auth: req.headers.get("x-aidenhq-gate") }), new Response(Bun.gzipSync("<p>app</p>"), { headers: { "content-type": "text/html", "content-encoding": "gzip" } })) });
  try {
    g.gate.relay(g.extra, `http://127.0.0.1:${fakeGate.port}`);
    const relay = (path: string, headers: Record<string, string> = {}) => fetch(`${g.url}${path}`, { headers });
    expect((await relay("/mcp/apps/alpha/x")).status).toBe(401);
    // A box's session never goes this way: only through the box relay.
    expect((await relay("/mcp/apps/alpha/x", { "x-aidenhq-app-session": `ahqb_${"b".repeat(43)}` })).status).toBe(401);
    const ok = await relay("/mcp/apps/alpha/x/y?z=1", { "x-aidenhq-app-session": "ahqs_t", "x-aidenhq-gate": "forged" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-security-policy")).toBe("sandbox");
    expect(await ok.text()).toBe("<p>app</p>");
    // A path that reads as another authority still goes to the gate, as a path.
    expect((await relay("/mcp/apps/alpha//evil.example.com/z", { "x-aidenhq-app-session": "ahqs_t" })).status).toBe(200);
    expect((await relay("/mcp/apps/alpha", { "x-aidenhq-app-session": "ahqs_t" })).status).toBe(200);
    expect((await fetch(`${g.url}/mcp/apps/alpha/h`, { method: "HEAD", headers: { "x-aidenhq-app-session": "ahqs_t" } })).status).toBe(200);
    seen.pop();
    expect(seen).toEqual([
      { host: "alpha.app-session.internal", url: "/x/y?z=1", session: "ahqs_t", auth: null },
      { host: "alpha.app-session.internal", url: "/evil.example.com/z", session: "ahqs_t", auth: null },
      { host: "alpha.app-session.internal", url: "/", session: "ahqs_t", auth: null },
    ]);
  } finally {
    await fakeGate.stop(true);
  }
});

test("the app caller route answers only the gate's app door, never a public host", async () => {
  const g = await gateWorld();
  const http = g.core.http;
  if (!http) throw new Error("no listener");
  const call = (headers: Record<string, string>) =>
    fetch(`${http.url}/apps/v1/c/notes/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer ahqa_x", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notes_list" } }) });
  expect((await call({})).status).toBe(404);
  expect((await call({ [GATE_HEADER]: "wrong" })).status).toBe(404);
  // Through the gate, the app's own token is what decides (here, no live app's).
  expect((await call({ [GATE_HEADER]: g.secret })).status).toBe(401);
  expect((await fetch(`${http.url}/apps/v1/records/00000000-0000-0000-0000-000000000000`, { headers: { authorization: "Bearer ahqa_x" } })).status).toBe(404);
});

test("every app verifies people and agents with the gate's and the platform's public keys", async () => {
  const g = await gateWorld();
  const keys = JSON.parse(identityKeys(g.vault.vault));
  expect(keys.keys.map((k: { iss: string; kid: string }) => [k.iss, k.kid.length])).toEqual([["aidenhq-gate", 16], ["aidenhq-apps", 16]]);
  // Stable: the same keys on the next read, so a running app's copy stays good.
  expect(identityKeys(g.vault.vault)).toBe(identityKeys(g.vault.vault));
});

test("the module door: an official module's `share` service gets one door host, owner-only, and no agent app takes its name", async () => {
  const g = await gateWorld();
  const mod = (name: string, tier: string, services: unknown) =>
    g.q("insert into core.modules (workspace_id, name, tier, digest, state, why, services, enabled) values ($1, $2, $3, 'd', 'loaded', null, $4, true)", [g.ws, name, tier, JSON.stringify(services)]);
  const svc = (when?: Record<string, string>) => ({ "primer-server": { image: "x@sha256:" + "a".repeat(64), port: 3000, share: true, ...(when ? { when } : {}), limits: { memory: "1g", cpus: 1 } } });
  await mod("primer", "official", svc({ primer_mode: "self-host" }));
  // No door origin (a LAN board, or tailscale before the origin is known): nothing is served.
  expect((await gateRoutes(g.deps)).hosts.localhost).toBeUndefined();
  const deps = { ...g.deps, doorOrigin: "http://localhost:3130" };
  // The service's `when` must hold.
  expect((await gateRoutes(deps)).hosts.localhost).toBeUndefined();
  g.settings.primer_mode = "self-host";
  const t = await gateRoutes(deps);
  // The board is at another host name (board.example.com): nothing frames the door.
  expect(t.hosts.localhost).toEqual({ app: "primer", origin: "http://localhost:3130", door: true, module: true });
  // At the board's own host name (any port) the board frames it: the Studio's Plan pane.
  const same = await gateRoutes({ ...deps, signin: () => "http://localhost:3121" });
  expect(same.hosts.localhost).toEqual({ app: "primer", origin: "http://localhost:3130", door: true, module: true, frame: ["http://localhost:3121"] });
  expect(t.apps.primer?.address).toBe(`${serviceName("primer", "primer-server")}:3000`);
  // No agent app takes the module's name (alpha is renamed to it): the module's door entry is the only one.
  await g.q("delete from core.app_tokens where workspace_id = $1 and app = 'alpha'", [g.ws]);
  await g.q("update core.apps set name = 'primer' where workspace_id = $1 and name = 'alpha'", [g.ws]);
  await g.q(`update core.apps set decl = decl || '{"expose": true}' where workspace_id = $1 and name = 'primer'`, [g.ws]);
  const named = await gateRoutes({ ...deps, appOrigin: "https://{app}.apps.example.com" });
  expect(Object.keys(named.hosts).filter((h) => named.hosts[h]?.app === "primer")).toEqual(["localhost"]);
  // The name stays reserved with no door origin (a LAN board): an agent app of that name is still dropped.
  const none = await gateRoutes({ ...g.deps, appOrigin: "https://{app}.apps.example.com" });
  expect(Object.values(none.hosts).filter((h) => h.app === "primer")).toEqual([]);
  // Another tier's `share` is never a door.
  await g.q("update core.modules set tier = 'local' where workspace_id = $1 and name = 'primer'", [g.ws]);
  expect((await gateRoutes(deps)).hosts.localhost).toBeUndefined();
});

test("on a LAN or tailnet address every exposed app gets its own http host on the apps port, and the Board hands each its own session", async () => {
  const g = await gateWorld("owner");
  const lan = { ...g.deps, appOrigin: "http://{app}.192-168-1-20.sslip.io:3130" };
  for (const app of ["alpha", "beta"]) await g.q(`update core.apps set decl = decl || '{"expose": true}' where workspace_id = $1 and name = $2`, [g.ws, app]);
  // Not shared: each is named by the exposure's own template, a host of its own.
  expect((await gateRoutes(lan)).hosts).toEqual({
    "alpha.192-168-1-20.sslip.io": { app: "alpha", origin: "http://alpha.192-168-1-20.sslip.io:3130", door: true },
    "beta.192-168-1-20.sslip.io": { app: "beta", origin: "http://beta.192-168-1-20.sslip.io:3130", door: true },
  });
  // The Board's handoff takes the plain-http origin back to its own host, and the session it gives names nobody on the other app.
  const http = startHttp({ port: 0 });
  createGate(lan).mount(http);
  try {
    const state = "0123456789abcdef0123456789abcdef";
    const r = await fetch(`${http.url}/auth/app-handoff?${new URLSearchParams({ to: "http://alpha.192-168-1-20.sslip.io:3130", state, next: "/" })}`, { headers: { cookie: "board=ok" }, redirect: "manual" });
    expect(r.status).toBe(302);
    const back = new URL(r.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe("http://alpha.192-168-1-20.sslip.io:3130/.auth/handoff");
    const post = (path: string, body: unknown) => fetch(`${http.url}${path}`, { method: "POST", headers: { "content-type": "application/json", [GATE_HEADER]: g.secret }, body: JSON.stringify(body) }).then(async (x) => ({ status: x.status, body: await x.json().catch(() => undefined) }));
    const redeemed = await post("/v1/gate/handoff", { code: back.searchParams.get("code"), host: "alpha.192-168-1-20.sslip.io", state });
    expect(redeemed.status).toBe(200);
    const session = String(redeemed.body.token);
    expect((await post("/v1/gate/who", { host: "alpha.192-168-1-20.sslip.io", session })).body).toMatchObject({ app: "alpha", role: "admin" });
    expect((await post("/v1/gate/who", { host: "beta.192-168-1-20.sslip.io", session })).status).toBe(401);
  } finally {
    await http.stop();
  }
});
