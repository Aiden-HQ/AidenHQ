// The apps platform's cutover import (phase 8 Task 7). Two legacy stores are staged for it: the accounts database's four
// `app_*` tables (people's roles per app, each app's default role, the in-app requests and the role change log) and the
// platform's own `apps-mcp.sqlite` (deploys, running commits, incidents, builds, previews, ...). An app's volume, its shared
// host and its secrets are the cutover verb's (core/src/cutover/apps.ts).
//
// What lands where:
//   - roles, defaults and the app task go to the gate's and the app's rows in core (`apps.legacy_gate`, a host function that
//     answers only this op: the module's own database cannot reach them). A count is a row live there, never a row seen.
//   - each preview's PR note (`previews`, src/previews.ts): the comment legacy posted and the head it was for, so the next pass
//     rewrites that comment (its address, or `removed` once the PR closed) instead of posting a second; the container itself is
//     built again by the new kernel at the PR's head.
//   - each open access request and unread feedback item (`requests`), under its legacy id, so its visitor still reads it and the
//     app's maintainer lists it.
//   - what the new core cannot restore (a compose-era image, a running container) is owed instead: `deploy:<app>` for
//     each app that was running, `token:<app>` for each of those that calls connections (the new core mints a fresh `ahqa_`
//     token when the app starts; legacy tokens are never copied), `build:`, `incident:` and `request:` for open work. Each
//     running stateful app is also asked to deploy again at the commit it ran (`pending_deploys`, handed to the kernel by the
//     minute tick): it gets no first deploy of its own, as a stateless one does.
//   - the warehouse's people and identity links (`src_meta.person`, `src_meta.person_identity`) go to the module's own `person` and
//     `person_identity` as legacy holds them, ids, statuses and decisions included, so the librarian settles the same proposals.
//   - every other table is dropped, with its reason.
// A legacy app the new modules no longer declare gets nothing written and nothing owed: its rows are reported as dropped.
import { legacyImport, tally, z, type HostApi, type LegacyCount, type LegacyResult } from "@aidenhq/core-sdk";

export const ACCOUNTS_DB = "data/kernel/auth/auth.db";
export const APPS_DB = "data/apps-mcp/apps-mcp.sqlite";

const Gate = z.record(z.string(), z.object({ declared: z.boolean(), calls: z.boolean(), stateful: z.boolean(), roles: z.number(), refused_roles: z.number(), default: z.number(), refused_default: z.number(), task: z.number() }));
type GateRow = z.infer<typeof Gate>[string];
const str = (v: unknown) => String(v ?? "");

type Role = { email: string; role: string };

// A legacy preview's name, as legacy made it: `<app>-pr-<n>`.
const PREVIEW = /^([a-z][a-z0-9-]*)-pr-([1-9][0-9]*)$/;

async function run(r: Parameters<Parameters<typeof legacyImport>[1]>[0], host: HostApi["host"]): Promise<LegacyResult> {
  const t = tally();
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  const dropped: NonNullable<LegacyResult["dropped"]> = [];
  const accounts = r.store(ACCOUNTS_DB);
  const platform = r.store(APPS_DB);
  const rows = (s: typeof accounts, table: string, sql: string) => (s?.has(table) ? s.rows(sql) : []);

  const roles = new Map<string, Role[]>();
  for (const x of rows(accounts, "app_roles", "select app, email, role from app_roles order by app, email")) roles.set(str(x.app), [...(roles.get(str(x.app)) ?? []), { email: str(x.email), role: str(x.role) }]);
  // A custom role carries as it is: the new gate admits any role but blocked and hands it to the app, which decides what it may do.
  const defaults = new Map(rows(accounts, "app_defaults", "select app, role from app_defaults").map((x) => [str(x.app), str(x.role)]));
  const requests = rows(accounts, "app_requests", "select id, app, kind, status, email, role, text, context, at from app_requests order by at, id");
  const running = rows(platform, "running", "select app, sha from running order by app");
  const builds = rows(platform, "builds", "select name, stage from builds order by name");
  const incidents = rows(platform, "incidents", "select id, app, kind from incidents where closed_at is null order by id");

  // Every app the legacy state names, and each one's task: the imported task carrying its `app-task:<name>` marker.
  const names = new Set([...roles.keys(), ...defaults.keys(), ...running.map((x) => str(x.app)), ...requests.map((x) => str(x.app)), ...incidents.map((x) => str(x.app))]);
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

  const refused = total((g) => g.refused_roles);
  for (const app of names) if (!declared(app)) gone.add(app);
  // A count is a row live in the gate: the roles and defaults it holds, those it refused, and those of an app no longer declared.
  t.read("app_roles", [...roles.values()].reduce((n, l) => n + l.length, 0));
  t.carried("app_roles", total((g) => g.roles));
  t.skipped("app_roles", "an address or a role the gate does not accept", refused);
  t.skipped("app_roles", "an app no longer declared", [...gone].reduce((n, a) => n + (roles.get(a)?.length ?? 0), 0));
  t.read("app_defaults", defaults.size);
  t.carried("app_defaults", total((g) => g.default));
  t.skipped("app_defaults", "a role the gate does not take as a default", total((g) => g.refused_default));
  t.skipped("app_defaults", "an app no longer declared", [...gone].filter((a) => defaults.has(a)).length);

  // A running app's container is not carried: a declared one is owed its deploy (a stateful one asked again at its commit).
  t.read("running", running.length);
  for (const x of running) {
    const app = str(x.app);
    if (!declared(app)) {
      t.skipped("running", "an app no longer declared");
      continue;
    }
    t.skipped("running", "its container is not carried: owed as a deploy");
    owe(app, `deploy:${app}`, `app.running@${str(x.sha)}`, APPS_DB);
    // A stateful app gets no first deploy of its own: it is asked to deploy again at the commit it ran.
    if (gate[app]?.stateful && /^[0-9a-f]{40}$/.test(str(x.sha))) await r.db.query("insert into pending_deploys (app, req, sha) values ($1, $2, $3) on conflict (app) do nothing", [app, crypto.randomUUID(), str(x.sha)]);
    if (gate[app]?.calls) owe(app, `token:${app}`, "app.token", APPS_DB);
  }
  // A build still in flight (any stage before live) is the owner's work; a live one is only the Studio's seven-day record.
  const liveBuilds = builds.filter((b) => str(b.stage) === "live").length;
  for (const b of builds) if (str(b.stage) !== "live") owe(str(b.name), `build:${str(b.name)}`, `app.build.${str(b.stage)}`, APPS_DB);
  for (const i of incidents) if (declared(str(i.app))) owe(`${str(i.app)}#${str(i.id)}`, `incident:${str(i.id)}`, `app.incident.${str(i.kind)}`, APPS_DB);
  // Each preview of an app still declared: its note carries (once; a re-run changes nothing the module already holds).
  const previews = rows(platform, "previews", "select name, app, pr, sha, comment_id from previews order by name");
  t.read("previews", previews.length);
  for (const p of previews) {
    const m = PREVIEW.exec(str(p.name));
    if (!declared(str(p.app))) {
      t.skipped("previews", "an app no longer declared");
      continue;
    }
    if (!m || m[1] !== str(p.app) || Number(m[2]) !== Number(p.pr) || !/^[0-9a-f]{40}$/.test(str(p.sha))) {
      t.skipped("previews", "not a preview of a pull request at a commit");
      continue;
    }
    const said = `${str(p.sha)}:carried`;
    const comment = typeof p.comment_id === "number" && p.comment_id > 0 ? p.comment_id : null;
    await r.db.query("insert into previews (name, app, pr, said, comment) values ($1, $2, $3, $4, $5) on conflict (name) do nothing", [str(p.name), str(p.app), Number(p.pr), said, comment]);
    t.carried("previews");
  }
  let settled = 0;
  t.read("app_requests", requests.length);
  for (const q of requests) {
    if (str(q.status) !== "open" || !declared(str(q.app))) {
      settled++;
      t.skipped("app_requests", str(q.status) !== "open" ? "answered or closed" : "an app no longer declared");
      continue;
    }
    owe(str(q.id), `request:${str(q.id)}`, `app.request.${str(q.kind)}`, ACCOUNTS_DB);
    // An access request or feedback item is answered from the app's request list. An ask or action was a line in legacy's chat
    // lane, closed unanswered after a day: it stays owed only.
    if ((q.kind === "access" || q.kind === "feedback") && /^req_[0-9a-f]{12}$/.test(str(q.id))) {
      await r.db.query(
        "insert into requests (id, app, kind, email, role, text, context, at) values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz) on conflict (id) do nothing",
        [str(q.id), str(q.app), str(q.kind), str(q.email).trim().toLowerCase(), str(q.role), str(q.text), q.context === null || q.context === undefined ? null : str(q.context), str(q.at)],
      );
      t.carried("app_requests");
    } else t.skipped("app_requests", "an ask or action of legacy's chat lane: reported as owed");
  }

  const counts = { ...t.counts, ...(await people(r)) };

  if (gone.size) dropped.push({ table: "apps", why: `${[...gone].sort().join(", ")}: no enabled app of a loaded module has this name now, so its roles, default, requests, incidents and running record are not carried` });
  if (refused) dropped.push({ table: "app_roles", why: `${refused} roles name an address or a role the gate does not accept` });
  if (accounts?.has("app_roles")) dropped.push({ table: "app_roles (set_by, at)", why: "the gate keeps who gets which role, not who set it or when" });
  if (accounts?.has("app_access_log")) dropped.push({ table: "app_access_log", why: "the change log of role assignments: the new Access page keeps its own log from the cutover on" });
  if (settled) dropped.push({ table: "app_requests", why: `${settled} requests are answered, closed, or belong to an app no longer declared: only the open ones are owed` });
  if (platform?.has("deploys")) dropped.push({ table: "deploys", why: "each deploy is a compose-era image on the old host: the new launcher builds an app from its repository, so none would restart or roll back; the first deploy after the cutover starts the new history" });
  if (platform?.has("running")) dropped.push({ table: "running", why: "the commit each app served is owed as `deploy:<app>` for the apps still declared; the container itself is not carried" });
  if (liveBuilds) dropped.push({ table: "builds", why: `${liveBuilds} live builds are the Studio's seven-day record of finished builds; only builds still in flight are owed` });
  if (platform?.has("incidents")) dropped.push({ table: "incidents", why: "closed incidents are history; the open ones are owed" });
  if (platform?.has("previews")) dropped.push({ table: "previews (port, status, reason)", why: "a preview's container and host port: the new kernel builds each open PR's preview again at its head and routes it through the gate" });
  if (platform?.has("ports")) dropped.push({ table: "ports", why: "host ports of the compose projects: the new launcher assigns addresses" });
  if (platform?.has("shots")) dropped.push({ table: "shots", why: "the newest app_view screenshot of each app, taken again by the next view" });
  if (platform?.has("withheld")) dropped.push({ table: "withheld", why: "routes held after a failed teardown; the new gate routes only a generation that proved healthy" });
  return { counts, obligations, dropped };
}

const CHUNK = 1000;
/**
 * The warehouse's people and their identity links, made equal to legacy's (a re-run replaces what an earlier one wrote): each
 * person keeps its id, and the id sequence moves past them so the next proposal pass makes new people after them.
 */
async function people(r: Parameters<Parameters<typeof legacyImport>[1]>[0]): Promise<Record<string, LegacyCount>> {
  const persons = r.warehouse("src_meta.person");
  const links = r.warehouse("src_meta.person_identity") ?? [];
  if (!persons) return {};
  return r.db.tx(async ({ query }) => {
    await query("delete from person");
    let people = 0;
    let identities = 0;
    for (let i = 0; i < persons.length; i += CHUNK)
      people += (await query(
        `insert into person (person_id, display_name, email, created_at, updated_at) overriding system value
         select person_id, display_name, email, created_at, updated_at from jsonb_to_recordset($1::jsonb) as x(person_id bigint, display_name text, email text, created_at timestamptz, updated_at timestamptz)`,
        [JSON.stringify(persons.slice(i, i + CHUNK))],
      )).rowCount;
    for (let i = 0; i < links.length; i += CHUNK)
      identities += (await query(
        `insert into person_identity (source, source_user_id, person_id, confidence, status, evidence, display_name, email, proposed_at, decided_at, decided_by, decision_reason)
         select source, source_user_id, person_id, confidence, status, evidence, display_name, email, proposed_at, decided_at, decided_by, decision_reason
         from jsonb_to_recordset($1::jsonb) as x(source text, source_user_id text, person_id bigint, confidence real, status text, evidence text, display_name text, email text,
           proposed_at timestamptz, decided_at timestamptz, decided_by text, decision_reason text)`,
        [JSON.stringify(links.slice(i, i + CHUNK))],
      )).rowCount;
    await query("select setval(pg_get_serial_sequence('person', 'person_id'), coalesce((select max(person_id) from person), 0) + 1, false)");
    // Each row is written or the import fails: a count short of legacy's stops the cutover by name.
    if (people !== persons.length || identities !== links.length) throw new Error(`people: wrote ${people} of ${persons.length} people and ${identities} of ${links.length} identity links`);
    return { person: { read: persons.length, carried: people }, person_identity: { read: links.length, carried: identities } };
  });
}

/** The `ops.legacy_import` handler of the apps platform: `run` with the module's own host functions. */
export default (rest: string, input: unknown, ctx: HostApi) => legacyImport("apps-platform", (r) => run(r, ctx.host))(rest, input, ctx);
