import { createHash, generateKeyPairSync, randomBytes, timingSafeEqual, createPrivateKey, createPublicKey } from "node:crypto";
import { Service } from "@aidenhq/core-sdk";
import { z } from "zod";
import { readJson, type Http } from "../http/index.ts";
import type { Session } from "../identity/index.ts";
import { errText, type Refusal, refuse, serviceName, type WorkspaceId } from "../kinds/index.ts";
import { lockAppRole, type Store } from "../store/index.ts";
import { accessView, knownRoles, setDefault, setRole, type AccessView } from "./app-roles.ts";
import type { Vault } from "./moddb.ts";
import { mountTestSessions, testUserOf } from "./test-sessions.ts";
import { isOwner } from "../identity/index.ts";

// The kernel's half of the apps gate (phase 3b Task 9; the gate itself is core/modules/apps-platform/gate). The gate holds no
// state of its own: it reads the route table here, asks here who a visitor is and their role on an app, redeems the Board's
// one-time handoff codes here, and checks app sessions here. Every gate route needs the gate secret (vault `gate/secret`, the
// file the gate mounts); without it a route answers 404, so a public host learns nothing.

export const GATE_HEADER = "x-aidenhq-gate";
/** The gate's pass door on the install's network: every non-browser caller of an app comes in there. */
export const PASS_DOOR = "http://gate:3132";
/** The vault file the gate mounts: the secret that proves a call is the gate's. */
const GATE_SECRET = "gate/secret";
/** The gate's Ed25519 signing key (PKCS#8 PEM), mounted into the gate; its public half is in every app's keys. */
const GATE_KEY = "identity/gate.pem";
/** The apps platform's own key, for agent identity tokens (iss aidenhq-apps); mounted into the gate, its only signer. */
const APPS_KEY = "identity/apps.pem";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const HANDOFF_MS = 2 * 60_000;
const SESSION_MS = 7 * 86_400_000;
const APP_SESSION_MS = 3_600_000;
const ROLE = /^[a-z][a-z0-9-]{1,30}$/;
const STATE = /^[0-9a-f]{32}$/;

/** The vault as the identity keys use it. */
type KeyVault = { get(name: string): string | undefined; put(name: string, value: string): unknown };
const ensureKey = (vault: KeyVault, name: string) => {
  if (!vault.get(name)) void vault.put(name, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
};
/** The gate secret, created on first use; never rewritten, because the gate bind-mounts the file. */
export function gateSecret(vault: Vault): string {
  let s = vault.get(GATE_SECRET);
  if (!s) void vault.put(GATE_SECRET, (s = randomBytes(32).toString("base64url")));
  return s;
}

/**
 * The public keys every app verifies X-AidenHQ-Identity with (`AIDENHQ_IDENTITY_KEYS`, the legacy keys.json): the gate's
 * (iss aidenhq-gate, people) and the apps platform's (iss aidenhq-apps, agents), each with the kid both signers compute:
 * the first 16 characters of base64url(sha256(raw public key)). Missing keys are created.
 */
export function identityKeys(vault: KeyVault): string {
  const keys = [
    { file: GATE_KEY, iss: "aidenhq-gate" },
    { file: APPS_KEY, iss: "aidenhq-apps" },
  ].map(({ file, iss }) => {
    ensureKey(vault, file);
    const jwk = z.object({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() }).parse(createPublicKey(createPrivateKey(vault.get(file) ?? "")).export({ format: "jwk" }));
    return { ...jwk, kid: createHash("sha256").update(Buffer.from(jwk.x, "base64url")).digest("base64url").slice(0, 16), iss, use: "sig", alg: "EdDSA" };
  });
  return JSON.stringify({ keys });
}

/** The apps platform key's id (the kid on every agent token): what a forged token names, so only its signature tells it apart. */
export function appsKeyId(vault: KeyVault): string {
  const kid = z.object({ keys: z.array(z.object({ iss: z.string(), kid: z.string() })) }).parse(JSON.parse(identityKeys(vault))).keys.find((k) => k.iss === "aidenhq-apps")?.kid;
  if (!kid) throw new Error("the identity keys name no apps platform key");
  return kid;
}

// ---- The route table ----

// https only, as legacy: a front door's keys and issuer over plain http could be swapped on the way. The setting is checked
// against it when saved (settings/kinds.ts), so a value here that doesn't parse is never the owner's.
export const AppIdentity = z.object({ header: z.string().regex(/^[a-z0-9-]+$/), issuer: z.url({ protocol: /^https$/ }), jwks_url: z.url({ protocol: /^https$/ }), auth_method: z.string().min(1).optional() });
/** The My apps host (setting my_apps): a lowercase DNS name as legacy's compile checked, and its audience under Access or the front door. */
export const MyApps = z.object({ host: z.string().regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/), aud: z.string().min(1).optional() }).strict();
// `parent`: a pull request preview's host (pr-<n>.<the parent's host>), opened with the parent's access (apps/app-previews.ts).
type Host = { app: string; origin: string; aud?: string; door?: true; module?: true; frame?: string[]; parent?: string };
type GateTable = {
  login: "password" | "access" | "header-jwt";
  signin: string;
  access?: { issuer: string; certs_url: string };
  identity?: z.infer<typeof AppIdentity>;
  my_apps?: z.infer<typeof MyApps>;
  hosts: Record<string, Host>;
  apps: Record<string, { address: string | null }>;
};

export type GateDeps = {
  store: Store;
  ws: WorkspaceId;
  vault: Vault;
  // The Board's origin, where visitors sign in and handoffs start.
  signin(): string;
  // AIDENHQ_APP_ORIGIN: every exposed app's door, as an origin with `{app}` (https://{app}.example.com); absent, no doors.
  appOrigin?: string;
  // AIDENHQ_DOOR_ORIGIN: the module door, the one origin an official module's own web app (a service that declares `share`) opens at for the owner; absent, none.
  doorOrigin?: string;
  setting(key: string): unknown;
  // The Board's session from its cookie (owner or member).
  session(cookie: string): Promise<(Session & { id: string }) | undefined>;
  // A box's read-only session at an app (`ahqb_…`, code/app-sessions.ts): the agent it reads as, while every check holds.
  boxSession?(token: string, app: string): Promise<{ agent: string; origin: string; until: number } | undefined>;
  // The passes the gate redeems at its pass door (`url`): app sessions of the owner's own Claude, and page renders.
  passes: AppPasses;
  url: string;
  now?(): number;
};

/** The table the gate serves from: hosts (shared hosts first, then each exposed app's door) and every enabled app's address. */
export async function gateTable(d: GateDeps): Promise<GateTable> {
  const login = z.enum(["password", "access", "header-jwt"]).catch("password").parse(d.setting("app_login"));
  const team = z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/).optional().catch(undefined).parse(d.setting("access_team"));
  const identity = AppIdentity.optional().catch(undefined).parse(d.setting("app_identity"));
  // A host the setting names is My apps' only while no app is shared at it (the same host never means two things).
  const mine = MyApps.optional().catch(undefined).parse(d.setting("my_apps"));
  const { rows } = await d.store.pool.query(
    `select a.name, a.decl->>'expose' = 'true' as expose, a.address, x.host, x.aud
       from core.apps a
       join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       left join core.app_access x on x.workspace_id = a.workspace_id and x.app = a.name
     where a.workspace_id = $1 and a.enabled order by a.name`,
    [d.ws],
  );
  const hosts: Record<string, Host> = {};
  const apps: GateTable["apps"] = {};
  // The module door: an official module's service that declares `share` (Primer's server) while its `when` holds. It is first-party only
  // (no agent app, no other tier), and one per install: the first by module name takes it. Its name is reserved while it runs, whether or not a door origin exists.
  const door = await moduleDoor(d);
  const list = z.array(z.object({ name: z.string(), expose: z.boolean().nullable(), address: z.string().nullable(), host: z.string().nullable(), aud: z.string().nullable() })).parse(rows);
  for (const r of list) {
    // An agent app never takes the module door's name: a token for it would be audience-valid at the module's service.
    if (door && r.name === door.app) continue;
    apps[r.name] = { address: r.address };
    if (r.host) hosts[r.host] = { app: r.name, origin: `https://${r.host}`, ...(r.aud ? { aud: r.aud } : {}) };
  }
  // A shared app's previews, while previews are on: under its host, with its audience; an exact shared host wins.
  if (d.setting("app_previews") === true) {
    const previews = await d.store.pool.query(
      `select p.name, p.app, p.pr, p.address from core.app_previews p join core.apps a on a.workspace_id = p.workspace_id and a.name = p.app and a.enabled
         join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where p.workspace_id = $1 and p.state <> 'removing' order by p.name`,
      [d.ws],
    );
    const parents = new Map(list.flatMap((r) => (r.host ? [[r.name, r]] : [])));
    for (const p of z.array(z.object({ name: z.string(), app: z.string(), pr: z.number(), address: z.string().nullable() })).parse(previews.rows)) {
      const parent = parents.get(p.app);
      const host = parent?.host ? `pr-${p.pr}.${parent.host}` : undefined;
      if (!parent || !host || Object.hasOwn(hosts, host) || host === mine?.host) continue;
      apps[p.name] = { address: p.address };
      hosts[host] = { app: p.name, origin: `https://${host}`, parent: p.app, ...(parent.aud ? { aud: parent.aud } : {}) };
    }
  }
  // The module door takes its host before any app door can (an app named `door` under a Cloudflare domain); an app shared at it wins.
  if (door?.origin && door.host && !Object.hasOwn(hosts, door.host) && door.host !== mine?.host) {
    apps[door.app] = { address: door.address };
    // At the board's own host name (any port) the board may frame it: the Studio's Plan pane shows the plan's Primer document.
    const board = (() => {
      try {
        return new URL(d.signin());
      } catch {
        return undefined;
      }
    })();
    hosts[door.host] = { app: door.app, origin: door.origin, door: true, module: true, ...(board && board.hostname === door.host ? { frame: [board.origin] } : {}) };
  }
  // A door never takes a host an app is shared at.
  for (const r of list) {
    if (r.host || !r.expose || !d.appOrigin || (door && r.name === door.app)) continue;
    const origin = d.appOrigin.replace("{app}", r.name);
    const host = new URL(origin).hostname;
    // Nor the My apps host: an app's own page must never run on the origin that lists every app and role.
    if (!Object.hasOwn(hosts, host) && host !== mine?.host) hosts[host] = { app: r.name, origin, door: true };
  }
  return {
    login,
    signin: d.signin(),
    ...(team ? { access: { issuer: `https://${team}`, certs_url: `https://${team}/cdn-cgi/access/certs` } } : {}),
    ...(identity ? { identity } : {}),
    ...(mine && !Object.hasOwn(hosts, mine.host) ? { my_apps: mine } : {}),
    hosts,
    apps,
  };
}

/** The module door's host, origin and the service's address on the gate's side (its derived name on the module's network), or none. */
async function moduleDoor(d: GateDeps): Promise<{ app: string; host?: string; origin?: string; address: string } | undefined> {
  const found = await doorService(d.store.pool, d.ws, (k) => String(d.setting(k) ?? ""));
  if (!found) return undefined;
  // The name is reserved while the service runs, door origin or not (a LAN board has none): no agent app gets a token for it.
  const origin = d.doorOrigin ? new URL(d.doorOrigin) : undefined;
  return { app: found.module, ...(origin ? { host: origin.hostname, origin: origin.origin } : {}), address: `${serviceName(found.module, found.service)}:${found.port}` };
}

/**
 * The module door's service: the first official module (by name) whose enabled, loaded row declares a `share` service whose `when`
 * holds for the settings `get` reads. One predicate for the gate's table and for the host's 8447 (the updater's `module_door`).
 */
export async function doorService(db: { query(sql: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }, ws: WorkspaceId, get: (key: string) => string, only?: string[]): Promise<{ module: string; service: string; port: number } | undefined> {
  const { rows } = await db.query("select name, services from core.modules where workspace_id = $1 and tier = 'official' and enabled and state = 'loaded' order by name", [ws]);
  for (const r of rows) {
    if (only && !only.includes(String(r.name))) continue;
    const services = z.record(z.string(), Service).catch({}).parse(r.services);
    for (const [service, s] of Object.entries(services).sort(([a], [b]) => a.localeCompare(b))) {
      // `when` is the module's own settings, as the host runs the service by them.
      if (!s.share || !Object.entries(s.when ?? {}).every(([k, v]) => get(k) === v)) continue;
      return { module: String(r.name), service, port: s.port };
    }
  }
  return undefined;
}

/** Where people open an app (AIDENHQ_APP_URL): its shared host, else its door; undefined when it has neither. */
export async function appUrl(d: GateDeps, app: string): Promise<string | undefined> {
  return (await appUrls(d)).get(app);
}

/** Every app's address from one route table, for a list. */
export async function appUrls(d: GateDeps): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  // Never the module door's: its service is no agent app, whatever an app of its name is called.
  for (const h of Object.values((await gateTable(d)).hosts)) if (h.module !== true && !urls.has(h.app)) urls.set(h.app, h.origin);
  return urls;
}

// ---- Who a visitor is ----

type Who = { email: string; name: string; role: string; app: string } | { status: 401 | 403; why: string };
const UserRow = z.object({ id: z.uuid(), email: z.string(), name: z.string(), role: z.enum(["owner", "member"]), live: z.boolean() });
const userQuery = `select id, email, name, role, (disabled_at is null) as live from core.users where workspace_id = $1`;

/**
 * The visitor on `host` and their role on its app. A session (the gate's cookie, bound to this host) or an email the gate
 * verified (Access, a front door's JWT) names them. The owner is admin of every app; a disabled account gets nothing; with
 * sessions only an account gets in; else the app's role for the email, its default, or blocked. A door is the owner's alone.
 */
export async function whoIs(d: GateDeps, q: { host: string; email?: string; session?: string }): Promise<Who> {
  const t = await gateTable(d);
  const site = Object.hasOwn(t.hosts, q.host) ? t.hosts[q.host] : undefined;
  if (!site) return { status: 403, why: "forbidden: no app is shared at this host" };
  const v = await visitorOf(d, q, site.door === true);
  if ("status" in v) return v;
  const { user, email, name } = v;
  if (user?.role === "owner") return { email, name, role: "admin", app: site.app };
  // A preview opens with its parent's role: the answer still names the preview, so its token is for the preview alone.
  const of = site.parent ?? site.app;
  const role = (await rolesOf(d, email, [of])).get(of) ?? "blocked";
  if (role === "blocked") return { status: 403, why: "forbidden: this app isn't shared with you" };
  return { email, name, role, app: site.app };
}

type Exec = { query: Store["pool"]["query"] };
type Visitor = { user: z.infer<typeof UserRow> | undefined; email: string; name: string };
/** Who a session (bound to its host) or a verified email names; a disabled account and, at a door, anyone but the owner, is refused. */
async function visitorOf(d: GateDeps, q: { host: string; email?: string; session?: string }, door: boolean, x: Exec = d.store.pool): Promise<Visitor | { status: 401 | 403; why: string }> {
  let user: z.infer<typeof UserRow> | undefined;
  let email: string;
  if (q.session !== undefined) {
    const { rows } = await x.query(
      `${userQuery} and id = (select user_id from core.gate_sessions where token_hash = $2 and host = $3 and workspace_id = $1 and expires_at > now())`,
      [d.ws, sha256(q.session), q.host],
    );
    user = rows[0] ? UserRow.parse(rows[0]) : undefined;
    if (!user) return { status: 401, why: "sign in again" };
    email = user.email.toLowerCase();
  } else {
    email = (q.email ?? "").trim().toLowerCase();
    if (!email.includes("@")) return { status: 401, why: "unauthorized" };
    const { rows } = await x.query(`${userQuery} and lower(email) = $2`, [d.ws, email]);
    user = rows[0] ? UserRow.parse(rows[0]) : undefined;
  }
  if (user && !user.live) return { status: 403, why: "forbidden: this account is disabled" };
  // The test user (setting test_user) is no visitor here: it signs in only at the canary's pass door.
  if (email === testUserOf(d)?.email) return { status: 403, why: "forbidden: the test user opens apps only through app_page_canary" };
  if (door && user?.role !== "owner") return { status: 403, why: "forbidden: this app opens only for its owner until it is shared" };
  return { user, email, name: user?.name ?? "" };
}

/** `email`'s role on each of `apps`: its assignment, the app's default, else blocked (a role that isn't a role name is blocked too). */
async function rolesOf(d: GateDeps, email: string, apps: string[], x: Exec = d.store.pool): Promise<Map<string, string>> {
  const { rows } = await x.query(
    `select a.app, coalesce(r.role, a.default_role, 'blocked') as role
       from core.app_access a left join core.app_roles r on r.workspace_id = a.workspace_id and r.app = a.app and r.email = $3
      where a.workspace_id = $1 and a.app = any($2::text[])`,
    [d.ws, apps, email],
  );
  const roles = new Map<string, string>();
  for (const r of z.array(z.object({ app: z.string(), role: z.string() })).parse(rows)) roles.set(r.app, ROLE.test(r.role) ? r.role : "blocked");
  return roles;
}

/**
 * The My apps page's list for a visitor on the My apps host (setting my_apps), named as `whoIs` names one on an app's host: a
 * session bound to this host, or an email the front door verified. Every app shared at a host of its own that the visitor isn't
 * blocked from, with their role (the owner is admin of all), by app name. Doors are the owner's own and never listed.
 */
export async function myAppsFor(d: GateDeps, q: { host: string; email?: string; session?: string }): Promise<{ email: string; name: string; apps: { host: string; app: string; role: string }[] } | { status: 401 | 403; why: string }> {
  const t = await gateTable(d);
  if (!t.my_apps || t.my_apps.host !== q.host) return { status: 403, why: "forbidden: this host lists no apps" };
  const v = await visitorOf(d, q, false);
  if ("status" in v) return v;
  const shared = Object.entries(t.hosts).filter(([, h]) => !h.door && !h.parent).map(([host, h]) => ({ host, app: h.app }));
  const roles = v.user?.role === "owner" ? undefined : await rolesOf(d, v.email, shared.map((a) => a.app));
  const apps = shared
    .map((a) => ({ ...a, role: roles ? (roles.get(a.app) ?? "blocked") : "admin" }))
    .filter((a) => a.role !== "blocked")
    .sort((x, y) => x.app.localeCompare(y.app));
  return { email: v.email, name: v.name, apps };
}

type AccessWho = { host: string; email?: string; session?: string };
type Failure = { status: 400 | 401 | 403 | 404; why: string };

/**
 * The Access page's gate on the My apps host (legacy's /access): the visitor is named as on My apps, and must be an admin of this
 * app now (the owner is one of every app; anyone else by their own `admin` role; a disabled account is nobody). The app must be
 * shared at a host of its own.
 */
async function adminOf(d: GateDeps, q: AccessWho, app: string, t: GateTable, tx?: Exec): Promise<{ email: string; host: string } | Failure> {
  if (!t.my_apps || t.my_apps.host !== q.host) return { status: 403, why: "forbidden: this host lists no apps" };
  const x = tx ?? d.store.pool;
  const v = await visitorOf(d, q, false, x);
  if ("status" in v) return v;
  const shared = Object.entries(t.hosts).find(([, h]) => h.app === app && !h.door && !h.parent);
  if (!shared) return { status: 404, why: "no such app" };
  // In a transaction (a change), the caller's account and role rows are held until it ends: a revocation either lands before this
  // check or waits for the change, never in between.
  if (tx) {
    await tx.query("select 1 from core.users where workspace_id = $1 and lower(email) = $2 for share", [d.ws, v.email]);
    await tx.query("select 1 from core.app_roles where workspace_id = $1 and app = $2 and email = $3 for share", [d.ws, app, v.email]);
    const again = await visitorOf(d, q, false, tx);
    if ("status" in again) return again;
    if (again.user?.role !== "owner" && (await rolesOf(d, again.email, [app], tx)).get(app) !== "admin") return { status: 403, why: "only this app's admins manage its access" };
    return { email: again.email, host: shared[0] };
  }
  if (v.user?.role !== "owner" && (await rolesOf(d, v.email, [app], x)).get(app) !== "admin") return { status: 403, why: "only this app's admins manage its access" };
  return { email: v.email, host: shared[0] };
}

/** The Access page's data for `app`, or why not. */
async function accessPageFor(d: GateDeps, q: AccessWho, app: string): Promise<AccessView | Failure> {
  const a = await adminOf(d, q, app, await gateTable(d));
  return "status" in a ? a : accessView(d.store.pool, d.ws, app, a.host);
}

const EMAIL = /^[^@\s]+@[^@\s]+$/;
/**
 * An app admin's change on the Access page: a person's role (or removal: `role: null`) or the app's default. Refused (400): an
 * address that isn't one, the owner (an admin of every app, whatever a row says), a role this app doesn't have, and a default of
 * admin. Logged with the admin's email.
 */
async function accessChangeFor(d: GateDeps, q: AccessWho, app: string, c: { email: string; role: string | null } | { default: string }): Promise<{ ok: true } | Failure> {
  // The caller first, from the pool: the transaction then takes the caller's and the target's locks in one fixed order (two admins
  // changing each other, or the Board changing either, never wait on each other in a circle), and decides again under them.
  const t = await gateTable(d);
  const pre = await adminOf(d, q, app, t);
  if ("status" in pre) return pre;
  const subject = "default" in c ? "(default)" : c.email.trim().toLowerCase();
  return d.store.tx(async (tx) => {
    for (const s of [...new Set([pre.email, subject])].sort()) await lockAppRole(tx, d.ws, app, s);
    const a = await adminOf(d, q, app, t, tx);
    if ("status" in a) return a;
    const known = await knownRoles(tx, d.ws, app);
    if ("default" in c) {
      if (c.default === "admin") return { status: 400 as const, why: "the default can't be admin" };
      if (!known.includes(c.default)) return { status: 400 as const, why: `${app} has no role ${c.default}` };
      await setDefault(tx, d.ws, app, c.default, a.email);
      return { ok: true as const };
    }
    const email = c.email.trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 200) return { status: 400 as const, why: "not an email address" };
    if ((await tx.query("select 1 from core.users where workspace_id = $1 and lower(email) = $2 and role = 'owner'", [d.ws, email])).rowCount) return { status: 400 as const, why: "that's an AidenHQ admin: they're an admin of every app" };
    if (c.role !== null && !known.includes(c.role)) return { status: 400 as const, why: `${app} has no role ${c.role}` };
    await setRole(tx, d.ws, app, email, c.role, a.email);
    return { ok: true as const };
  });
}

// ---- Passes (the gate's pass door) ----

/**
 * What a pass lets its holder be at one app until `until`: the owner (the owner's own Claude, `ahqs_`, as one role, good only while
 * their account is an owner's) or an agent that may only read (a page render, `ahqr_`, at one generation's `address`). The
 * gate signs the identity; the kernel never does. Kept in memory: a restart ends every one.
 */
type Pass = { app: string; origin: string; until: number; address?: string } & ({ user: string; email: string; name: string; role: string } | { agent: string });
export type AppPasses = ReturnType<typeof appPasses>;
export function appPasses(now: () => number = Date.now) {
  const live = new Map<string, Pass>();
  return {
    mint(kind: "ahqs" | "ahqr", p: Pass): string {
      for (const [k, x] of live) if (x.until <= now()) live.delete(k);
      const token = `${kind}_${randomBytes(32).toString("base64url")}`;
      live.set(sha256(token), p);
      return token;
    },
    get(token: string): Pass | undefined {
      const p = live.get(sha256(token));
      return p && p.until > now() ? p : undefined;
    },
    end(token: string): void {
      live.delete(sha256(token));
    },
  };
}

/** The made-up origin an app session's browser names the app by (the kernel relays it; it never resolves). */
const appSessionOrigin = (app: string) => `https://${app}.app-session.invalid`;

export type Gate = ReturnType<typeof createGate>;

/** The gate's routes on the kernel listener, the Board's handoff start, and app sessions. */
export function createGate(d: GateDeps) {
  const now = d.now ?? Date.now;
  const secret = gateSecret(d.vault);
  identityKeys(d.vault); // the gate mounts its key file: it exists before the gate starts
  const isGate = (req: Request) => {
    const got = Buffer.from(req.headers.get(GATE_HEADER) ?? "");
    const want = Buffer.from(secret);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const hidden = () => new Response("not found", { status: 404 });

  return {
    isGate,
    /**
     * A session for the owner's own Claude (the owner MCP's `app_session`) on one running app, as one role: an hour at most (the
     * MCP's own access token lives an hour), and only while the owner's account stays live. Kept in memory: a restart ends it.
     */
    async appSession(ws: WorkspaceId, user: string, app: string, role: string): Promise<{ token: string; origin: string; expiresAt: string } | Refusal> {
      const { rows } = await d.store.pool.query(
        `select u.email, u.name, a.address is not null as running from core.users u
           join core.apps a on a.workspace_id = u.workspace_id and a.name = $3 and a.enabled
         where u.workspace_id = $1 and u.id = $2 and u.role = 'owner' and u.disabled_at is null`,
        [ws, user, app],
      );
      const r = z.object({ email: z.string(), name: z.string(), running: z.boolean() }).optional().parse(rows[0]);
      if (!r) return refuse("not_found", `no app ${app}: list the apps for their names`);
      if (!r.running) return refuse("not_running", `${app} isn't running: deploy or restart it first`);
      const until = now() + APP_SESSION_MS;
      const token = d.passes.mint("ahqs", { user, email: r.email, name: r.name, app, role, origin: appSessionOrigin(app), until });
      return { token, origin: appSessionOrigin(app), expiresAt: new Date(until).toISOString() };
    },
    /**
     * The relay of the owner's own Claude (/mcp/apps/<app>/…) to the gate's pass door as <app>.app-session.internal: the request
     * as it came, minus the Board's credentials and anything AidenHQ-named but the session's token. The gate decides.
     */
    relay(http: Http, gateUrl: string) {
      const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "authorization", "content-length"]);
      const gate = new URL(gateUrl).origin;
      const go = async (req: Request, params: Record<string, string>) => {
        const app = params.app ?? "";
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(app)) return hidden();
        // The header is the credential: without it nothing is relayed (a browser can't add it cross-origin without a preflight).
        // The owner's own sessions only: a box's (`ahqb_`) reaches the gate through the box relay alone.
        if (!req.headers.get("x-aidenhq-app-session")?.startsWith("ahqs_")) return new Response("unauthorized: no app session\n", { status: 401 });
        const u = new URL(req.url);
        const to = new URL(`${gate}/${(params["*"] ?? "").replace(/^\/+/, "")}${u.search}`);
        if (to.origin !== gate) return hidden();
        const headers = new Headers();
        for (const [k, v] of req.headers) if (!HOP.has(k) && (!k.startsWith("x-aidenhq-") || k === "x-aidenhq-app-session")) headers.set(k, v);
        headers.set("host", `${app}.app-session.internal`);
        try {
          const r = await fetch(to, { method: req.method, headers, redirect: "manual", ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: req.body, duplex: "half" }) });
          const out = new Headers(r.headers);
          // Opened at the Board's own address, an app's page runs with an opaque origin: never the Board's authority.
          out.append("content-security-policy", "sandbox");
          out.delete("clear-site-data");
          // fetch hands back the decoded body: its encoding and length no longer describe what is sent.
          out.delete("content-encoding");
          out.delete("content-length");
          return new Response(r.body, { status: r.status, headers: out });
        } catch (e) {
          return new Response(`the gate isn't reachable (${errText(e)})\n`, { status: 502 });
        }
      };
      for (const m of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const) {
        http.route(m, "/mcp/apps/:app", go, { maxBody: 32 * 1024 * 1024, stream: true });
        http.route(m, "/mcp/apps/:app/*", go, { maxBody: 32 * 1024 * 1024, stream: true });
      }
    },
    mount(http: Http) {
      mountTestSessions(http, d, isGate);
      http.route("GET", "/v1/gate/routes", async (req) => (isGate(req) ? json(200, await gateTable(d)) : hidden()));
      http.route("POST", "/v1/gate/who", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, z.object({ host: z.string(), email: z.string().optional(), session: z.string().optional() }));
        if (!q || (q.email === undefined) === (q.session === undefined)) return json(400, { why: "send host and one of email or session" });
        const w = await whoIs(d, { host: q.host, ...(q.email !== undefined ? { email: q.email } : {}), ...(q.session !== undefined ? { session: q.session } : {}) });
        return "status" in w ? json(w.status, { why: w.why }) : json(200, w);
      });
      http.route("POST", "/v1/gate/mine", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, z.object({ host: z.string(), email: z.string().optional(), session: z.string().optional() }));
        if (!q || (q.email === undefined) === (q.session === undefined)) return json(400, { why: "send host and one of email or session" });
        const w = await myAppsFor(d, { host: q.host, ...(q.email !== undefined ? { email: q.email } : {}), ...(q.session !== undefined ? { session: q.session } : {}) });
        return "status" in w ? json(w.status, { why: w.why }) : json(200, w);
      });
      const AccessQ = z.object({ host: z.string(), email: z.string().optional(), session: z.string().optional(), app: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/) });
      const who = (q: z.infer<typeof AccessQ>): AccessWho => ({ host: q.host, ...(q.email !== undefined ? { email: q.email } : {}), ...(q.session !== undefined ? { session: q.session } : {}) });
      const named = (q: { email?: string | undefined; session?: string | undefined }) => (q.email === undefined) !== (q.session === undefined);
      http.route("POST", "/v1/gate/access/page", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, AccessQ);
        if (!q || !named(q)) return json(400, { why: "send host, app and one of email or session" });
        const r = await accessPageFor(d, who(q), q.app);
        return "status" in r ? json(r.status, { why: r.why }) : json(200, r);
      });
      http.route("POST", "/v1/gate/access/role", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, AccessQ.extend({ target: z.string().max(400), role: z.string().regex(ROLE).nullable() }));
        if (!q || !named(q)) return json(400, { why: "send host, app, target, role and one of email or session" });
        const r = await accessChangeFor(d, who(q), q.app, { email: q.target, role: q.role });
        return "status" in r ? json(r.status, { why: r.why }) : json(200, r);
      });
      http.route("POST", "/v1/gate/access/default", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, AccessQ.extend({ role: z.string().regex(ROLE) }));
        if (!q || !named(q)) return json(400, { why: "send host, app, role and one of email or session" });
        const r = await accessChangeFor(d, who(q), q.app, { default: q.role });
        return "status" in r ? json(r.status, { why: r.why }) : json(200, r);
      });
      http.route("POST", "/v1/gate/handoff", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, z.object({ code: z.string().max(512), host: z.string(), state: z.string().regex(STATE) }));
        if (!q) return json(400, { why: "send code, host and state" });
        // One use, and a session only when the code was good: both in one transaction, so a failed insert spends nothing.
        const token = randomBytes(32).toString("base64url");
        const ok = await d.store.tx(async (tx) => {
          const { rows } = await tx.query("delete from core.gate_handoffs where code_hash = $1 and workspace_id = $2 returning user_id, board_session, host, state, expires_at > now() as live", [sha256(q.code), d.ws]);
          const h = rows[0];
          if (!h || !h.live || h.host !== q.host || h.state !== q.state) return false;
          await tx.query("delete from core.gate_sessions where expires_at < now()");
          await tx.query("insert into core.gate_sessions (token_hash, workspace_id, user_id, board_session, host, expires_at) values ($1, $2, $3, $4, $5, $6)", [sha256(token), d.ws, h.user_id, h.board_session, q.host, new Date(now() + SESSION_MS)]);
          return true;
        });
        if (!ok) return json(403, { why: "this sign-in link is used, expired or for another host" });
        return json(200, { token });
      });
      http.route("POST", "/v1/gate/sign-out", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, z.object({ host: z.string(), session: z.string() }));
        if (!q) return json(400, { why: "send host and session" });
        await d.store.pool.query("delete from core.gate_sessions where token_hash = $1 and host = $2 and workspace_id = $3", [sha256(q.session), q.host, d.ws]);
        return json(200, { ok: true });
      });
      // A pass the pass door was handed: who it is for, at which app (the one its host names, if it names one), and until when.
      http.route("POST", "/v1/gate/app-session", async (req) => {
        if (!isGate(req)) return hidden();
        const q = await readJson(req, z.object({ token: z.string(), app: z.string().optional() }));
        const ended = () => json(401, { why: "this app session has ended" });
        if (!q) return ended();
        if (q.token.startsWith("ahqb_")) {
          const b = q.app === undefined ? undefined : await d.boxSession?.(q.token, q.app);
          return b ? json(200, { app: q.app, ...b, read_only: true }) : ended();
        }
        const p = d.passes.get(q.token);
        if (!p || (q.app !== undefined && p.app !== q.app)) return ended();
        if ("agent" in p) return json(200, { app: p.app, agent: p.agent, origin: p.origin, until: p.until, read_only: true, ...(p.address ? { address: p.address } : {}) });
        // Good only while its owner is: a disabled or demoted account ends every app session it holds.
        if (!(await isOwner(d.store.pool, d.ws, p.user))) {
          d.passes.end(q.token);
          return ended();
        }
        return json(200, { app: p.app, email: p.email, name: p.name, role: p.role, origin: p.origin, until: p.until });
      });
      // The Board's side of a handoff: the signed-in owner or member gets a one-time code for one app host and browser.
      http.route("GET", "/auth/app-handoff", async (req) => {
        const u = new URL(req.url);
        const to = u.searchParams.get("to") ?? "";
        const state = u.searchParams.get("state") ?? "";
        const next = u.searchParams.get("next") ?? "/";
        let target: URL | undefined;
        try {
          target = new URL(to);
        } catch {
          target = undefined;
        }
        const t = await gateTable(d);
        // An app's host, or the My apps host: a sign-in there is handed over the same way.
        const site = target && Object.hasOwn(t.hosts, target.hostname) ? t.hosts[target.hostname] : target && t.my_apps?.host === target.hostname ? { origin: `https://${t.my_apps.host}` } : undefined;
        if (!target || !site || site.origin !== target.origin || target.pathname !== "/" || !STATE.test(state)) return new Response("bad request\n", { status: 400 });
        const s = await d.session(req.headers.get("cookie") ?? "");
        if (!s || s.workspace !== d.ws) {
          // The Board's cookie is SameSite=Strict, so a redirect from an app host arrives without it: one same-site reload first.
          if (u.searchParams.get("again") !== "1") {
            u.searchParams.set("again", "1");
            const here = `${u.pathname}${u.search}`;
            return new Response(`<!doctype html><meta http-equiv="refresh" content="0;url=${here.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">\n`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
          }
          u.searchParams.delete("again");
          return new Response(null, { status: 302, headers: { location: `/#/sign-in?next=${encodeURIComponent(`${u.pathname}${u.search}`)}`, "cache-control": "no-store" } });
        }
        const code = randomBytes(32).toString("base64url");
        await d.store.pool.query("delete from core.gate_handoffs where expires_at < now()");
        await d.store.pool.query("insert into core.gate_handoffs (code_hash, workspace_id, user_id, board_session, host, state, expires_at) values ($1, $2, $3, $4, $5, $6, $7)", [sha256(code), d.ws, s.user, s.id, target.hostname, state, new Date(now() + HANDOFF_MS)]);
        const back = `${site.origin}/.auth/handoff?${new URLSearchParams({ code, state, next })}`;
        return new Response(null, { status: 302, headers: { location: back, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      });
    },
  };
}
