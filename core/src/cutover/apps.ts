import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Manifest } from "@aidenhq/core-sdk";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { KIND, listed, upsertMapped } from "./idmap.ts";
import { openSqlite } from "./legacy.ts";
import type { Counts, StepCtx } from "./step.ts";

// The apps' own carry (plan p8, apps scope): each legacy app's shared host and audience, its secrets and its volume, and the
// plan that says per app what carries and what does not. People's role rows are the apps platform's import (its
// `legacy_import`), set here to what legacy's gate enforced; the front door's settings are `settingsFinal`'s. One pure plan
// serves the dry run (the release's own manifests), the updater's volume copy and the tail step (both the held kernel's apps).

/** What the host tells about legacy's apps, names only: the vault's `apps/<app>/<KEY>` files and the volumes legacy's app containers mount. */
export const AppHost = z.object({
  secrets: z.array(z.string().regex(/^[^/]+\/[^/]+$/)).default([]),
  volumes: z.array(z.object({ app: z.string(), name: z.string(), kind: z.enum(["volume", "dir"]), target: z.string().nullable() })).default([]),
});
export type AppHost = z.infer<typeof AppHost>;
/** The env var the cutover verb hands the host's facts in (names only, never a value). */
export const APP_HOST_ENV = "AIDENHQ_LEGACY_APP_HOST";
export const appHostOf = (env: Record<string, string | undefined>): AppHost => AppHost.parse(env[APP_HOST_ENV] ? JSON.parse(env[APP_HOST_ENV]) : {});

/** What the plan needs of a new app's declaration. */
type AppDecl = { module: string; stateful: boolean; database: boolean; secrets: string[] };
const Share = z.object({ host: z.string().optional(), aud: z.string().optional(), default_role: z.string().optional() });
export type Share = z.infer<typeof Share>;
/** Legacy's gate as it enforced each shared app (data/gate/accounts.json): its default and each person's role, resolved. */
type Effective = { default: string; roles: Record<string, string> };
/** What legacy held of its apps, besides the host's facts. */
type LegacyApps = { names: string[]; shares: Record<string, Share>; panels: string[]; roles: Record<string, number>; gate: Record<string, Effective>; stored?: Record<string, Record<string, string>>; remote?: Record<string, string> };

/** One app's plan: where it is shared, which secrets and which volume carry, and why the rest does not. */
export const AppPlan = z.object({
  app: z.string(),
  module: z.string().nullable(),
  share: Share.nullable(),
  roles: z.number(),
  secrets: z.array(z.string()),
  copy: z.object({ name: z.string(), kind: z.enum(["volume", "dir"]), target: z.string().nullable() }).nullable(),
  // Legacy compose's named volumes (`app-<app>_<key>`): the new core mounts the same volume wherever the app's compose file says.
  kept: z.array(z.string()).default([]),
  not: z.array(z.string()),
});
export type AppPlan = z.infer<typeof AppPlan>;
/** The held kernel's `/apps` answer. */
export const AppsAnswer = z.object({ apps: AppPlan.array() }).loose();

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const ROLE = /^[a-z][a-z0-9-]{1,30}$/;

/** Each app legacy named (and each the new core declares that legacy had state for): what carries into it. */
export function appsPlan(declared: Map<string, AppDecl>, legacy: LegacyApps, host: AppHost): AppPlan[] {
  const secretsOf = new Map<string, string[]>();
  for (const s of host.secrets) {
    const [app = "", key = ""] = s.split("/");
    secretsOf.set(app, [...(secretsOf.get(app) ?? []), key]);
  }
  const volumesOf = new Map<string, AppHost["volumes"]>();
  for (const v of host.volumes) volumesOf.set(v.app, [...(volumesOf.get(v.app) ?? []), v]);
  const names = [...new Set([...legacy.names, ...Object.keys(legacy.shares), ...secretsOf.keys(), ...volumesOf.keys()])].sort();
  return names.map((app) => {
    const d = declared.get(app);
    const share = legacy.shares[app];
    const keys = (secretsOf.get(app) ?? []).sort();
    const volumes = volumesOf.get(app) ?? [];
    const plan: AppPlan = { app, module: d?.module ?? null, share: null, roles: 0, secrets: [], copy: null, kept: [], not: [] };
    if (!d) {
      const had = [share ? "its shared host" : "", keys.length ? `${keys.length} secret${keys.length === 1 ? "" : "s"}` : "", volumes.length ? "its volume (kept on the host)" : "", legacy.roles[app] ? "its roles" : ""].filter(Boolean);
      plan.not.push(`no enabled module of the new core declares this app, so it does not start${had.length ? `: ${had.join(", ")} not carried` : ""}`);
      return plan;
    }
    plan.roles = legacy.roles[app] ?? 0;
    if (share?.host !== undefined) {
      if (!HOST.test(share.host)) plan.not.push(`shared host ${share.host}: not an address the gate serves`);
      else {
        // The default legacy's gate enforced (its Access list's, else the registry's, else the app's own manifest's) wins.
        const want = legacy.gate[app]?.default ?? share.default_role;
        const role = want !== undefined && ROLE.test(want) && want !== "admin" ? want : undefined;
        plan.share = { host: share.host, ...(share.aud ? { aud: share.aud } : {}), ...(role ? { default_role: role } : {}) };
        if (want !== undefined && !role) plan.not.push(`default role ${want}: everyone cannot be ${want}`);
      }
    }
    if (legacy.panels.includes(app)) plan.not.push("its panel pin: the new Board lists every app on its apps page");
    const remote = legacy.remote?.[app];
    if (remote) plan.not.push(`its volumes: legacy ran it on the Docker host ${remote}, which the cutover does not reach, so copy its data into the app's /data by hand`);
    for (const key of keys) {
      if (key.startsWith("AIDENHQ_")) plan.not.push(`secret ${key}: the platform's own, made again when the app starts`);
      else if (d.database && key.endsWith("DATABASE_URL")) plan.not.push(`secret ${key}: the new core gives the app its own database login`);
      else if (!d.secrets.includes(key)) plan.not.push(`secret ${key}: the app no longer declares it`);
      else plan.secrets.push(key);
    }
    for (const key of d.secrets) if (!keys.includes(key) && !(d.database && key.endsWith("DATABASE_URL"))) plan.not.push(`secret ${key}: legacy kept no value, so set it on the app's page before it deploys`);
    const [only] = volumes;
    plan.kept = remote ? [] : volumes.filter((v) => v.kind === "volume" && v.name.startsWith(`app-${app}_`)).map((v) => v.name);
    const rest = volumes.filter((v) => !plan.kept.includes(v.name));
    if (volumes.length === 1 && d.stateful && only) plan.copy = { name: only.name, kind: only.kind, target: only.target };
    else if (rest.length) {
      const list = rest.map((v) => v.name).join(", ");
      const many = rest.length > 1;
      plan.not.push(d.stateful ? `volumes ${list}: the app has one /data volume now, so they stay on the host as legacy left them` : `${many ? "volumes" : "volume"} ${list}: the app keeps no /data volume now, so ${many ? "they stay" : "it stays"} on the host as legacy left ${many ? "them" : "it"}`);
    }
    return plan;
  });
}

/** One line per app, for the dry run and the report: what carries, then what does not and why. */
export function planLine(p: AppPlan): string {
  const carries = [
    p.share?.host ? `shared at ${p.share.host}${p.share.aud ? " with its audience tag" : ""}${p.share.default_role ? `, default role ${p.share.default_role}` : ""}` : "",
    p.roles ? `${p.roles} people's roles` : "",
    p.secrets.length ? `secrets ${p.secrets.join(", ")}` : "",
    p.copy ? `its volume ${p.copy.name}${p.copy.target ? ` (at ${p.copy.target})` : ""} into the app's /data` : "",
    p.kept.length ? `${p.kept.length > 1 ? "its compose volumes" : "its compose volume"} ${p.kept.join(", ")} in place (its compose file mounts ${p.kept.length > 1 ? "them" : "it"} again)` : "",
  ].filter(Boolean);
  return `${p.app}${p.module ? ` (module ${p.module})` : ""}: ${carries.length ? `carries ${carries.join("; ")}` : "carries nothing of its own"}${p.not.length ? `. Not carried: ${p.not.join("; ")}` : ""}`;
}

// ---- legacy's side, read from the staged (or mounted) root

/** The registry legacy's platform served (compile merged the modules' apps with instance.yaml's share and panel). */
export const APPS_REGISTRY = "config/apps.modules.yaml";
/** Legacy's gate's account map: each shared app's default and roles as it enforced them (a retired role resolved to blocked). */
export const GATE_ACCOUNTS = "data/gate/accounts.json";
const Registry = z.object({ apps: z.array(z.object({ name: z.string(), host: z.string().optional(), share: Share.nullable().optional(), panel: z.unknown().optional() }).loose()).nullable().optional() }).loose();
const GateFile = z.object({ apps: z.record(z.string(), z.object({ default: z.string(), roles: z.record(z.string(), z.string()).default({}) })).default({}) }).loose();
const AUTH_DB = "data/kernel/auth/auth.db";
const APPS_DB = "data/apps-mcp/apps-mcp.sqlite";

export function legacyApps(root: string): LegacyApps {
  const file = (rel: string) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : undefined);
  const registry = Registry.parse(Bun.YAML.parse(file(APPS_REGISTRY) ?? "{}") ?? {});
  const shares: Record<string, Share> = {};
  const panels: string[] = [];
  const names = new Set<string>();
  const remote: Record<string, string> = {};
  for (const a of registry.apps ?? []) {
    names.add(a.name);
    if (a.host && a.host !== "local") remote[a.name] = a.host;
    if (a.share) shares[a.name] = a.share;
    if (a.panel !== undefined && a.panel !== null) panels.push(a.name);
  }
  const gateText = file(GATE_ACCOUNTS);
  const gate = GateFile.parse(gateText ? JSON.parse(gateText) : {}).apps;
  const roles: Record<string, number> = {};
  const stored: Record<string, Record<string, string>> = {};
  const auth = openSqlite(root, AUTH_DB);
  try {
    if (auth?.tables().includes("app_roles"))
      for (const r of auth.rows(z.object({ app: z.string(), email: z.string(), role: z.string() }), "select app, email, role from app_roles")) {
        names.add(r.app);
        roles[r.app] = (roles[r.app] ?? 0) + 1;
        (stored[r.app] ??= {})[r.email.trim().toLowerCase()] = r.role;
      }
    if (auth?.tables().includes("app_defaults")) for (const r of auth.rows(z.object({ app: z.string() }), "select app from app_defaults")) names.add(r.app);
  } finally {
    auth?.close();
  }
  const platform = openSqlite(root, APPS_DB);
  try {
    if (platform?.tables().includes("running")) for (const r of platform.rows(z.object({ app: z.string() }), "select app from running")) names.add(r.app);
  } finally {
    platform?.close();
  }
  return { names: [...names].sort(), shares, panels, roles, gate, stored, remote };
}

/** The apps the release's own modules declare: the dry run's view (the held kernel answers from the apps it loaded). */
export function manifestApps(manifests: Iterable<Manifest>): Map<string, AppDecl> {
  const out = new Map<string, AppDecl>();
  for (const m of manifests) for (const a of m.apps ?? []) out.set(a.name, { module: m.name, stateful: a.stateful === true, database: a.database !== undefined, secrets: a.secrets ?? [] });
  return out;
}

const Decl = z.object({ stateful: z.boolean().optional(), database: z.string().optional(), secrets: z.array(z.string()).optional() }).loose();
const Row = z.object({ name: z.string(), module: z.string(), decl: z.unknown() });

/** The apps the held kernel loaded (an enabled app of an enabled, loaded module): what the tail writes to and the volume copy reads. */
export async function loadedApps(store: Store, ws: WorkspaceId): Promise<Map<string, AppDecl>> {
  const { rows } = await store.pool.query(
    `select a.name, a.module, a.decl from core.apps a
       join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
     where a.workspace_id = $1 and a.enabled`,
    [ws],
  );
  const out = new Map<string, AppDecl>();
  for (const r of rows.map((x) => Row.parse(x))) {
    const d = Decl.parse(r.decl ?? {});
    out.set(r.name, { module: r.module, stateful: d.stateful === true, database: d.database !== undefined, secrets: d.secrets ?? [] });
  }
  return out;
}

/** Legacy's app secrets by name, from a copy of its vault: `<app>/<KEY>` for each plain file under `apps/`; a link is never followed. */
function vaultAppSecrets(vault: string): string[] {
  const dir = join(vault, "apps");
  const is = (p: string, kind: "dir" | "file") => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    return kind === "dir" ? st?.isDirectory() === true : st?.isFile() === true;
  };
  if (!is(dir, "dir")) return [];
  return readdirSync(dir)
    .filter((a) => is(join(dir, a), "dir"))
    .flatMap((a) => readdirSync(join(dir, a)).filter((k) => is(join(dir, a, k), "file")).map((k) => `${a}/${k}`))
    .sort();
}

// ---- the tail step

/**
 * The tail step: each declared app's shared host and audience on the gate's row (a host already set on the new core is kept),
 * the default and roles legacy's gate enforced (a role the app had retired stays blocked), and its declared secrets from
 * legacy's vault copy. Every app is listed with what landed.
 */
export async function importApps(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const vaultDir = ctx.legacyVault;
  // The vault copy the tail holds is the truth for secrets; the host's list stands in only where there is none.
  const facts: AppHost = { volumes: ctx.appHost?.volumes ?? [], secrets: vaultDir ? vaultAppSecrets(vaultDir) : (ctx.appHost?.secrets ?? []) };
  const legacy = legacyApps(ctx.src.root);
  const plans = appsPlan(await loadedApps(ctx.store, ctx.ws), legacy, facts);
  const list = (ref: string, why: string) => ctx.owner.tx((tx) => listed(tx, ctx.ws, "tail", { kind: "app", ref, why }));
  for (const p of plans) {
    counts.legacy++;
    if (!p.module) {
      counts.dropped.undeclared = (counts.dropped.undeclared ?? 0) + 1;
      // An app of a local module the cutover left off is listed already, with that module's reason (local-modules.ts).
      const named = await ctx.owner.pool.query("select 1 from cutover.report where workspace_id = $1 and kind = 'app' and ref = $2 and stage = 'final'", [ctx.ws, p.app]);
      if (!named.rowCount) await list(p.app, planLine(p));
      continue;
    }
    counts.imported++;
    const landed: AppPlan = { ...p, not: [...p.not] };
    if (p.share?.host) landed.share = await shareApp(ctx, p.app, p.share, landed.not);
    // A role legacy's gate enforced as blocked (the app had retired it) is blocked here too; only a row still holding the role
    // legacy stored is changed, so nothing set on the new core since is undone, and no role is ever raised.
    for (const [email, role] of Object.entries(legacy.gate[p.app]?.roles ?? {})) {
      const was = legacy.stored?.[p.app]?.[email.trim().toLowerCase()];
      if (role === "blocked" && was && was !== "blocked")
        await ctx.store.pool.query("update core.app_roles set role = 'blocked' where workspace_id = $1 and app = $2 and email = $3 and role = $4", [ctx.ws, p.app, email.trim().toLowerCase(), was]);
    }
    landed.secrets = [];
    for (const key of p.secrets) {
      const r = await carrySecret(ctx, p.app, key).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (r === "carried") landed.secrets.push(key);
      else landed.not.push(`secret ${key}: ${r}`);
    }
    await list(p.app, planLine(landed));
  }
  return counts;
}

/** The app's shared host and audience, and the default legacy enforced, on the gate's row; returns what is there now. */
async function shareApp(ctx: StepCtx, app: string, s: Share, not: string[]): Promise<Share | null> {
  try {
    const { rows } = await ctx.store.pool.query(
      `insert into core.app_access (workspace_id, app, host, aud, default_role) values ($1, $2, $3, $4, coalesce($5, 'blocked'))
       on conflict (workspace_id, app) do update set
         host = coalesce(core.app_access.host, excluded.host),
         aud = case when core.app_access.host is null or core.app_access.host = excluded.host then coalesce(core.app_access.aud, excluded.aud) else core.app_access.aud end,
         default_role = case when core.app_access.host is null then coalesce($5, core.app_access.default_role) else core.app_access.default_role end
       returning host, aud, default_role`,
      [ctx.ws, app, s.host, s.aud ?? null, s.default_role ?? null],
    );
    const now = z.object({ host: z.string().nullable(), aud: z.string().nullable(), default_role: z.string() }).parse(rows[0]);
    if (now.host !== s.host) {
      not.push(`shared host ${s.host}: kept, the new core already shares the app at ${now.host}`);
      return null;
    }
    await ctx.owner.tx((tx) => upsertMapped(tx, ctx.ws, KIND.app_share, app, async () => s.host ?? ""));
    if (s.aud && now.aud !== s.aud) not.push("its audience tag: kept, the new core already holds another for this host");
    return { host: now.host, ...(now.aud ? { aud: now.aud } : {}), default_role: now.default_role };
  } catch (err) {
    if (!(typeof err === "object" && err !== null && "code" in err && err.code === "23505")) throw err;
    not.push(`shared host ${s.host}: another app of the new core is shared there`);
    return null;
  }
}

/** One declared secret from legacy's vault copy into the new vault, as the vault reads it (trimmed; empty is unset). */
async function carrySecret(ctx: StepCtx, app: string, key: string): Promise<"carried" | string> {
  const name = `apps/${app}/${key}`;
  if (!ctx.legacyVault || !ctx.vault) return "the tail holds no copy of legacy's vault";
  const value = readFileSync(join(ctx.legacyVault, name), "utf8").trim();
  if (!value) return "legacy's value is empty, so set it on the app's page before it deploys";
  const have = ctx.vault.get(name);
  if (have === undefined) await ctx.vault.put(name, value);
  else if (have.trim() !== value) return "kept, the new vault already holds a different value";
  await ctx.owner.tx((tx) => upsertMapped(tx, ctx.ws, KIND.app_secret, name, async () => name));
  return "carried";
}
