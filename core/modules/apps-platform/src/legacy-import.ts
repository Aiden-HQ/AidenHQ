// The apps platform's cutover import (phase 8 Task 7). Three legacy stores are staged for it: the accounts database's four
// `app_*` tables (people's roles per app, each app's default role, the in-app requests and the role change log), the
// platform's own `apps-mcp.sqlite` (deploys, running commits, incidents, builds, previews, ...) and any SQLite file in an
// app's volume under `data/apps/`.
//
// What lands where:
//   - roles, defaults and the app task go to the gate's and the app's rows in core (`apps.legacy_gate`, a host function that
//     answers only this op: the module's own database cannot reach them). A count is a row live there, never a row seen.
//   - what the new core cannot restore (a compose-era image, a running container, a preview) is owed instead: `deploy:<app>` for
//     each app that was running, `token:<app>` for each of those that calls connections (the new core mints a fresh `ahqa_`
//     token when the app starts; legacy tokens are never copied), `build:`, `incident:` and `request:` for open work.
//   - every other table is dropped, with its reason.
// A legacy app the new modules no longer declare gets nothing written and nothing owed: its rows are reported as dropped.
import { legacyImport, z, type HostApi, type LegacyResult } from "@aidenhq/core-sdk";

export const ACCOUNTS_DB = "data/kernel/auth/auth.db";
export const APPS_DB = "data/apps-mcp/apps-mcp.sqlite";
/** An app's volume: a directory entry, because the files in it belong to the apps, not to this module. */
export const APPS_DIR = "data/apps/";

const Gate = z.record(z.string(), z.object({ declared: z.boolean(), calls: z.boolean(), roles: z.number(), refused_roles: z.number(), default: z.number(), task: z.number() }));
type GateRow = z.infer<typeof Gate>[string];
const str = (v: unknown) => String(v ?? "");

type Role = { email: string; role: string };
// This op cannot read the app's manifest, so a custom role cannot be checked: a person holding one is imported as `blocked`
// (legacy denied a role the app no longer declares, and a dropped row would fall back to the app's more open default) and a
// custom default is not carried (the gate's default is then blocked). Each one is owed, to be set again on the Access page.
const CORE = new Set(["blocked", "member", "admin"]);

async function run(r: Parameters<Parameters<typeof legacyImport>[1]>[0], host: HostApi["host"]): Promise<LegacyResult> {
  const counts: Record<string, number> = {};
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  const dropped: NonNullable<LegacyResult["dropped"]> = [];
  const accounts = r.store(ACCOUNTS_DB);
  const platform = r.store(APPS_DB);
  const rows = (s: typeof accounts, table: string, sql: string) => (s?.has(table) ? s.rows(sql) : []);

  const roles = new Map<string, Role[]>();
  for (const x of rows(accounts, "app_roles", "select app, email, role from app_roles order by app, email")) roles.set(str(x.app), [...(roles.get(str(x.app)) ?? []), { email: str(x.email), role: str(x.role) }]);
  const defaultRows = rows(accounts, "app_defaults", "select app, role from app_defaults");
  const defaults = new Map(defaultRows.filter((x) => CORE.has(str(x.role))).map((x) => [str(x.app), str(x.role)]));
  const customRoles = [...roles].flatMap(([app, list]) => list.filter((x) => !CORE.has(x.role)).map((x) => ({ app, ...x })));
  const customDefaults = defaultRows.filter((x) => !CORE.has(str(x.role)));
  for (const [app, list] of roles) roles.set(app, list.map((x) => (CORE.has(x.role) ? x : { ...x, role: "blocked" })));
  const requests = rows(accounts, "app_requests", "select id, app, kind, status from app_requests order by at, id");
  const running = rows(platform, "running", "select app, sha from running order by app");
  const builds = rows(platform, "builds", "select name, stage from builds order by name");
  const incidents = rows(platform, "incidents", "select id, app, kind from incidents where closed_at is null order by id");

  // Every app the legacy state names, and each one's task: the imported task carrying its `app-task:<name>` marker.
  const names = new Set([...roles.keys(), ...defaults.keys(), ...customRoles.map((x) => x.app), ...customDefaults.map((x) => str(x.app)), ...running.map((x) => str(x.app)), ...requests.map((x) => str(x.app)), ...incidents.map((x) => str(x.app))]);
  const gate = names.size
    ? Gate.parse(
        await host("apps.legacy_gate", {
          apps: [...names].sort().map((name) => {
            const task = r.idmap.markers[`app-task:${name}`];
            return { name, ...(defaults.has(name) ? { default_role: defaults.get(name) } : {}), roles: roles.get(name) ?? [], ...(task ? { task } : {}) };
          }),
        }),
      )
    : {};
  const declared = (app: string) => gate[app]?.declared === true;
  const gone = new Set<string>();
  const owe = (legacyRef: string, key: string, state: string, file: string) => obligations.push({ legacyRef, key, state, file });
  const total = (pick: (g: GateRow) => number) => Object.values(gate).reduce((n, g) => n + pick(g), 0);

  counts.app_roles = total((g) => g.roles);
  counts.app_defaults = total((g) => g.default);
  counts.app_tasks = total((g) => g.task);
  const refused = total((g) => g.refused_roles);
  for (const app of names) if (!declared(app)) gone.add(app);

  for (const x of customRoles) if (declared(x.app)) owe(`${x.app}:${x.email}`, `role:${x.app}:${x.email.toLowerCase()}`, `app.role.${x.role}`, ACCOUNTS_DB);
  for (const x of customDefaults) if (declared(str(x.app))) owe(str(x.app), `default:${str(x.app)}`, `app.default.${str(x.role)}`, ACCOUNTS_DB);
  for (const x of running) {
    const app = str(x.app);
    if (!declared(app)) continue;
    owe(app, `deploy:${app}`, `app.running@${str(x.sha)}`, APPS_DB);
    if (gate[app]?.calls) owe(app, `token:${app}`, "app.token", APPS_DB);
  }
  // A build still in flight (any stage before live) is the owner's work; a live one is only the Studio's seven-day record.
  const liveBuilds = builds.filter((b) => str(b.stage) === "live").length;
  for (const b of builds) if (str(b.stage) !== "live") owe(str(b.name), `build:${str(b.name)}`, `app.build.${str(b.stage)}`, APPS_DB);
  for (const i of incidents) if (declared(str(i.app))) owe(`${str(i.app)}#${str(i.id)}`, `incident:${str(i.id)}`, `app.incident.${str(i.kind)}`, APPS_DB);
  let settled = 0;
  for (const q of requests) {
    if (str(q.status) === "open" && declared(str(q.app))) owe(str(q.id), `request:${str(q.id)}`, `app.request.${str(q.kind)}`, ACCOUNTS_DB);
    else settled++;
  }

  if (gone.size) dropped.push({ table: "apps", why: `${[...gone].sort().join(", ")}: no enabled app of a loaded module has this name now, so its roles, default, requests, incidents and running record are not carried` });
  if (refused) dropped.push({ table: "app_roles", why: `${refused} roles name an address or a role the gate does not accept` });
  if (customRoles.length || customDefaults.length) dropped.push({ table: "app_roles (custom)", why: `${customRoles.length} roles and ${customDefaults.length} defaults name a role beyond blocked, member and admin; this op cannot check one against the app's manifest, and the gate treats a retired role as blocked, so each person is imported as blocked and each default is not carried: each is owed to be set again on the app's Access page` });
  if (accounts?.has("app_roles")) dropped.push({ table: "app_roles (set_by, at)", why: "the gate keeps who gets which role, not who set it or when" });
  if (accounts?.has("app_access_log")) dropped.push({ table: "app_access_log", why: "the change log of role assignments: the new Access page keeps its own log from the cutover on" });
  if (settled) dropped.push({ table: "app_requests", why: `${settled} requests are answered, closed, or belong to an app no longer declared: only the open ones are owed` });
  if (platform?.has("deploys")) dropped.push({ table: "deploys", why: "each deploy is a compose-era image on the old host: the new launcher builds an app from its repository, so none would restart or roll back; the first deploy after the cutover starts the new history" });
  if (platform?.has("running")) dropped.push({ table: "running", why: "the commit each app served is owed as `deploy:<app>` for the apps still declared; the container itself is not carried" });
  if (liveBuilds) dropped.push({ table: "builds", why: `${liveBuilds} live builds are the Studio's seven-day record of finished builds; only builds still in flight are owed` });
  if (platform?.has("incidents")) dropped.push({ table: "incidents", why: "closed incidents are history; the open ones are owed" });
  if (platform?.has("previews")) dropped.push({ table: "previews", why: "a preview is a running container of a pull request, rebuilt when the PR next changes" });
  if (platform?.has("ports")) dropped.push({ table: "ports", why: "host ports of the compose projects: the new launcher assigns addresses" });
  if (platform?.has("shots")) dropped.push({ table: "shots", why: "the newest app_view screenshot of each app, taken again by the next view" });
  if (platform?.has("withheld")) dropped.push({ table: "withheld", why: "routes held after a failed teardown; the new gate routes only a generation that proved healthy" });
  // The volumes are files the old host kept; a worker reads staged SQLite stores and writes only its own schema.
  dropped.push({ table: APPS_DIR, why: "an app's volume is files: a worker reads staged SQLite stores and writes only its own schema, so this op carries no volume (its files are not imported as rows)" });
  return { counts, obligations, dropped };
}

/** The `ops.legacy_import` handler of the apps platform: `run` with the module's own host functions. */
export default (rest: string, input: unknown, ctx: HostApi) => {
  // A SQLite file in an app's volume was staged for this op, which cannot write the app's new volume: carrying on would start
  // the app on an empty one, so the cutover stops until a carrier for volumes exists.
  const volumes = z.object({ files: z.array(z.object({ rel: z.string() })) }).parse(input).files.filter((f) => f.rel.startsWith(APPS_DIR));
  if (volumes.length) throw new Error(`app volume data cannot be carried by the apps platform's import (${volumes.map((f) => f.rel).join(", ")}): copy it into the app's new volume, or remove it from the legacy root, then run the cutover again`);
  return legacyImport("apps-platform", (r) => run(r, ctx.host))(rest, input, ctx);
};
