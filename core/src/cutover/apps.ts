import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseManifest, type Manifest } from "@aidenhq/core-sdk";
import { KIND, listed, upsertMapped } from "./idmap.ts";
import { openSqlite } from "./legacy.ts";
import { instanceDir } from "./settings.ts";
import type { Counts, StepCtx } from "./step.ts";

// The apps' own carry (plan p8, apps scope): each legacy app's shared host and audience, its secrets and its volume, and the
// plan that says per app what carries and what does not. People's roles and defaults are the apps platform's import (its
// `legacy_import`); the front door's settings are `settingsFinal`'s (`frontDoor` here). One pure plan serves the dry run (a
// one-shot on the release's manifests), the tail step (the held kernel's loaded apps) and the updater's volume copy.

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
/** What legacy held of its apps, besides the host's facts. */
type LegacyApps = { names: string[]; shares: Record<string, Share>; panels: string[]; roles: Record<string, number> };

/** One app's plan: what carries, what does not and why, and the volume the cutover verb copies into the app's new one. */
export const AppPlan = z.object({
  app: z.string(),
  module: z.string().nullable(),
  carries: z.array(z.string()),
  not: z.array(z.string()),
  share: Share.nullable(),
  secrets: z.array(z.string()),
  copy: z.object({ name: z.string(), kind: z.enum(["volume", "dir"]) }).nullable(),
});
export type AppPlan = z.infer<typeof AppPlan>;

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
    const plan: AppPlan = { app, module: d?.module ?? null, carries: [], not: [], share: null, secrets: [], copy: null };
    if (!d) {
      const had = [share ? "its shared host" : "", keys.length ? `${keys.length} secret${keys.length === 1 ? "" : "s"}` : "", volumes.length ? "its volume (kept on the host)" : "", legacy.roles[app] ? "its roles" : ""].filter(Boolean);
      plan.not.push(`no enabled module of the new core declares this app, so it does not start${had.length ? `: ${had.join(", ")} not carried` : ""}`);
      return plan;
    }
    if (share?.host !== undefined) {
      if (!HOST.test(share.host)) plan.not.push(`shared host ${share.host}: not an address the gate serves`);
      else {
        const role = share.default_role !== undefined && ROLE.test(share.default_role) && share.default_role !== "admin" ? share.default_role : undefined;
        plan.share = { host: share.host, ...(share.aud ? { aud: share.aud } : {}), ...(role ? { default_role: role } : {}) };
        plan.carries.push(`shared at ${share.host}${share.aud ? " with its audience tag" : ""}${role ? `, default role ${role} unless set on its Access list` : ""}`);
        if (share.default_role !== undefined && !role) plan.not.push(`default role ${share.default_role}: everyone cannot be ${share.default_role}`);
      }
    }
    if (legacy.roles[app]) plan.carries.push(`${legacy.roles[app]} people's roles (the apps platform's import)`);
    if (legacy.panels.includes(app)) plan.not.push("its panel pin: the new Board lists every app on its apps page");
    for (const key of keys) {
      if (key.startsWith("AIDENHQ_")) plan.not.push(`secret ${key}: the platform's own, made again when the app starts`);
      else if (d.database && key.endsWith("DATABASE_URL")) plan.not.push(`secret ${key}: the new core gives the app its own database login`);
      else if (!d.secrets.includes(key)) plan.not.push(`secret ${key}: the app no longer declares it`);
      else plan.secrets.push(key);
    }
    if (plan.secrets.length) plan.carries.push(`secrets ${plan.secrets.join(", ")}`);
    for (const key of d.secrets) if (!keys.includes(key) && !(d.database && key.endsWith("DATABASE_URL"))) plan.not.push(`secret ${key}: legacy kept no value, so set it on the app's page before it deploys`);
    if (volumes.length === 1 && d.stateful) {
      const [v] = volumes;
      if (v) plan.copy = { name: v.name, kind: v.kind };
      plan.carries.push(`its volume ${v?.name}${v?.target ? ` (at ${v.target})` : ""} into the app's /data`);
    } else if (volumes.length) {
      const list = volumes.map((v) => v.name).join(", ");
      plan.not.push(d.stateful ? `volumes ${list}: the app has one /data volume now, so they stay on the host as legacy left them` : `${volumes.length > 1 ? "volumes" : "volume"} ${list}: the app keeps no /data volume now, so ${volumes.length > 1 ? "they stay" : "it stays"} on the host as legacy left ${volumes.length > 1 ? "them" : "it"}`);
    }
    return plan;
  });
}

/** One line per app, for the dry run and the report. */
export const planLine = (p: AppPlan): string =>
  `${p.app}${p.module ? ` (module ${p.module})` : ""}: ${p.carries.length ? `carries ${p.carries.join("; ")}` : "carries nothing of its own"}${p.not.length ? `. Not carried: ${p.not.join("; ")}` : ""}`;

// ---- legacy's side, read from the staged (or mounted) root

const Instance = z.object({ apps: z.record(z.string(), z.object({ share: Share.optional(), panel: z.unknown().optional() }).loose().nullable()).optional() }).loose();
const AppsYaml = z.object({ apps: z.array(z.object({ name: z.string() })).optional() }).loose();
const AUTH_DB = "data/kernel/auth/auth.db";
const APPS_DB = "data/apps-mcp/apps-mcp.sqlite";

export function legacyApps(root: string): LegacyApps {
  const dir = instanceDir(root);
  const yaml = (f: string) => (dir && existsSync(join(dir, f)) ? Bun.YAML.parse(readFileSync(join(dir, f), "utf8")) ?? {} : {});
  const instance = Instance.parse(yaml("instance.yaml"));
  const shares: Record<string, Share> = {};
  const panels: string[] = [];
  for (const [app, s] of Object.entries(instance.apps ?? {})) {
    if (s?.share) shares[app] = s.share;
    if (s?.panel !== undefined && s.panel !== null) panels.push(app);
  }
  const names = new Set([...Object.keys(instance.apps ?? {}), ...(AppsYaml.parse(yaml("apps.yaml")).apps ?? []).map((a) => a.name)]);
  const roles: Record<string, number> = {};
  const auth = openSqlite(root, AUTH_DB);
  try {
    if (auth?.tables().includes("app_roles")) for (const r of auth.rows(z.object({ app: z.string(), n: z.number() }), "select app, count(*) n from app_roles group by app")) (names.add(r.app), (roles[r.app] = r.n));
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
  return { names: [...names].sort(), shares, panels, roles };
}

/** The apps the release's manifests declare (the bundled modules and the instance's own), for the one-shot plan. */
export function manifestApps(manifests: Iterable<Manifest>): Map<string, AppDecl> {
  const out = new Map<string, AppDecl>();
  for (const m of manifests) for (const a of m.apps ?? []) out.set(a.name, { module: m.name, stateful: a.stateful === true, database: a.database !== undefined, secrets: a.secrets ?? [] });
  return out;
}

/** The instance's own (local) modules, ported: `modules/<name>/manifest.yaml` in the instance checkout legacy compiled from. */
export function instanceManifests(root: string): Manifest[] {
  const dir = instanceDir(root);
  const mods = dir ? join(dir, "modules") : undefined;
  if (!mods || !existsSync(mods)) return [];
  const out: Manifest[] = [];
  for (const name of readdirSync(mods).sort()) {
    const file = join(mods, name, "manifest.yaml");
    if (!existsSync(file)) continue;
    const p = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "local");
    if (p.ok) out.push(p.manifest);
  }
  return out;
}

/** Legacy's app secrets by name, from a copy of its vault: `<app>/<KEY>` for each file under `apps/`. */
function vaultAppSecrets(vault: string): string[] {
  const dir = join(vault, "apps");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((a) => statSync(join(dir, a)).isDirectory())
    .flatMap((a) => readdirSync(join(dir, a)).filter((k) => statSync(join(dir, a, k)).isFile()).map((k) => `${a}/${k}`))
    .sort();
}

// ---- the tail step

const Decl = z.object({ stateful: z.boolean().optional(), database: z.string().optional(), secrets: z.array(z.string()).optional() }).loose();
const Row = z.object({ name: z.string(), module: z.string(), decl: z.unknown() });

/**
 * The tail step: each declared app's shared host and audience into the gate's row (an address or tag already set on the new
 * core is kept, and the default people get only on a new row: legacy's own Access-list default, carried by the apps
 * platform's import, wins over the registry's), and its declared secrets from legacy's vault copy. Every app's plan is listed.
 */
export async function importApps(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const host = ctx.appHost ?? { secrets: [], volumes: [] };
  const vaultDir = ctx.legacyVault;
  const declared = new Map<string, AppDecl>();
  const { rows } = await ctx.store.pool.query(
    `select a.name, a.module, a.decl from core.apps a
       join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
     where a.workspace_id = $1 and a.enabled`,
    [ctx.ws],
  );
  for (const r of rows.map((x) => Row.parse(x))) {
    const d = Decl.parse(r.decl ?? {});
    declared.set(r.name, { module: r.module, stateful: d.stateful === true, database: d.database !== undefined, secrets: d.secrets ?? [] });
  }
  // The vault copy the tail holds is the truth for secrets; the host's list stands in only where there is none.
  const facts: AppHost = { volumes: host.volumes, secrets: vaultDir ? vaultAppSecrets(vaultDir) : host.secrets };
  const plans = appsPlan(declared, legacyApps(ctx.src.root), facts);
  const list = (ref: string, why: string) => ctx.owner.tx((tx) => listed(tx, ctx.ws, "tail", { kind: "app", ref, why }));
  for (const p of plans) {
    counts.legacy++;
    if (!p.module) counts.dropped.undeclared = (counts.dropped.undeclared ?? 0) + 1;
    else counts.imported++;
    const notes = [...p.not];
    if (p.share?.host) {
      const s = p.share;
      try {
        const { rows: at } = await ctx.store.pool.query(
          `insert into core.app_access (workspace_id, app, host, aud, default_role) values ($1, $2, $3, $4, coalesce($5, 'blocked'))
           on conflict (workspace_id, app) do update set
             host = coalesce(core.app_access.host, excluded.host),
             aud = case when core.app_access.host is null or core.app_access.host = excluded.host then coalesce(core.app_access.aud, excluded.aud) else core.app_access.aud end
           returning host`,
          [ctx.ws, p.app, s.host, s.aud ?? null, s.default_role ?? null],
        );
        const now = z.string().nullable().parse(at[0]?.host ?? null);
        if (now === s.host) {
          await ctx.owner.tx((tx) => upsertMapped(tx, ctx.ws, KIND.app_share, p.app, async () => now));
        } else notes.push(`shared host ${s.host}: kept, the new core already shares the app at ${now}`);
      } catch (err) {
        if (!(typeof err === "object" && err !== null && "code" in err && err.code === "23505")) throw err;
        notes.push(`shared host ${s.host}: another app of the new core is shared there`);
      }
    }
    const vault = ctx.vault;
    for (const key of p.secrets) {
      if (!vaultDir || !vault) break;
      const name = `apps/${p.app}/${key}`;
      const value = readFileSync(join(vaultDir, name), "utf8");
      const have = vault.get(name);
      if (have === undefined) vault.put(name, value);
      else if (have !== value) {
        notes.push(`secret ${key}: kept, the new vault already holds a different value`);
        continue;
      }
      await ctx.owner.tx((tx) => upsertMapped(tx, ctx.ws, KIND.app_secret, name, async () => name));
    }
    await list(p.app, planLine({ ...p, not: notes }));
  }
  return counts;
}
