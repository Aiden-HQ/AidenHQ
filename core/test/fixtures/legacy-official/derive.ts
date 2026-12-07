import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DYNAMIC_OK, EXTRA_JSON, EXTRA_STORES, GONE } from "./overrides.ts";

// The SQLite stores, tables and JSON state files every official legacy module (and the legacy kernel, board and apps platform) can create on any
// install, scanned from the legacy source by regex plus `overrides.ts` (what a regex cannot see). Test-time only: it never runs in the product.

export type Official = { stores: Record<string, string[]>; json: string[] };

const REPO = join(import.meta.dirname, "../../../..");
const SKIP_DIR = /^(node_modules|test|tests|fixtures|dist|\.git|starter|eval|scripts|recipe)$/;
const SOURCE = /\.(ts|mjs|js)$/;
const NOT_SOURCE = /\.(test|spec)\.|\.d\.ts$/;

/** The files of a source folder (or the one file), without tests, fixtures and build output. */
function sources(path: string): string[] {
  const abs = join(REPO, path);
  if (!existsSync(abs)) throw new Error(`legacy-official: ${path} does not exist (a moved source needs its overrides updated)`);
  if (statSync(abs).isFile()) return [path];
  return readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const p = join(path, e.name);
    if (e.isDirectory()) return SKIP_DIR.test(e.name) ? [] : sources(p);
    return SOURCE.test(e.name) && !NOT_SOURCE.test(e.name) ? [p] : [];
  });
}

/** Tables a source set creates (and the SDK makes on first use). A table a migration drops again is named in overrides `GONE`, not parsed. */
function tablesOf(files: string[]): string[] {
  const live = new Set<string>();
  for (const file of files) {
    const text = readFileSync(join(REPO, file), "utf8");
    for (const m of text.matchAll(/create\s+(?:virtual\s+)?table\s+(?:if\s+not\s+exists\s+)?([^\s(]+)/gi)) {
      const name = m[1]!.replace(/["`[\]]/g, "");
      // Postgres DDL names its schema (`src_x.table`); a name built at run time must be listed in overrides.
      if (name.includes(".")) continue;
      if (!/^\w+$/.test(name)) {
        if (DYNAMIC_OK.some((f) => file.endsWith(f))) continue;
        throw new Error(`legacy-official: ${file} creates a table named \`${name}\`, which is not a literal: list its tables in overrides.ts`);
      }
      live.add(name);
    }
    for (const m of text.matchAll(/alter\s+table\s+\w+\s+rename\s+to\s+(\w+)/gi)) live.add(m[1]!);
    // `kv(db, table = "kv")` and `outbox(db, target)` create their table on first use.
    for (const m of text.matchAll(/(?<![.\w])kv\(\s*[^,)]+(?:,\s*"(\w+)")?\)/g)) live.add(m[1] ?? "kv");
    if (/(?<![.\w])outbox\(/.test(text)) live.add("outbox");
  }
  return [...live].sort();
}

type Svc = { build?: string; data?: string[]; env?: Record<string, unknown> };
type Mount = { folder: string; cpath: string };

/** `<folder>:<container path>[:ro]` mounts of a service; their host side is `data/modules/<module>/<folder>` (scripts/compiler/services.ts). */
const mountsOf = (svc: Svc): Mount[] =>
  (svc.data ?? []).flatMap((d) => {
    const m = /^([a-z0-9][a-z0-9_-]*):(\/[^:]+?)(?::ro)?$/.exec(d);
    return m ? [{ folder: m[1]!, cpath: m[2]! }] : [];
  });

/** The host path of a container path under one of the mounts (the longest wins), by path under the legacy root. */
function hostPath(module: string, mounts: Mount[], cpath: string): string | undefined {
  const m = mounts.filter((x) => cpath === x.cpath || cpath.startsWith(`${x.cpath}/`)).sort((a, b) => b.cpath.length - a.cpath.length)[0];
  return m && `data/modules/${module}/${m.folder}${cpath.slice(m.cpath.length)}`;
}

/** Every official module's services that keep data, with what each one's source and environment name under its mounts. */
function moduleStores(): { stores: Map<string, string[]>; json: Set<string> } {
  const stores = new Map<string, string[]>();
  const json = new Set<string>();
  const modules = join(REPO, "modules");
  for (const module of readdirSync(modules)) {
    const file = join(modules, module, "module.yaml");
    if (!existsSync(file)) continue;
    const doc = Bun.YAML.parse(readFileSync(file, "utf8")) as { services?: { run?: Record<string, Svc> } } | null;
    for (const svc of Object.values(doc?.services?.run ?? {})) {
      const mounts = mountsOf(svc);
      if (!mounts.length) continue;
      const dir = join("modules", module, svc.build ?? ".");
      const files = sources(dir);
      const paths = new Set<string>();
      // A path in the environment, or an absolute default in the source (`?? "/data/x.sqlite"`).
      for (const v of Object.values(svc.env ?? {})) if (typeof v === "string") paths.add(v);
      const text = files.map((f) => readFileSync(join(REPO, f), "utf8"));
      for (const t of text) for (const m of t.matchAll(/["'`](\/[\w./-]+\.(?:sqlite|db|json))["'`]/g)) paths.add(m[1]!);
      const hosts = [...paths].flatMap((p) => (/\.(sqlite|db|json)$/.test(p) ? [hostPath(module, mounts, p)] : [])).filter((p): p is string => p !== undefined);
      // A name beside the data folder (`${dataDir}/x.sqlite`, `join(dir, "x.sqlite")`) belongs to the service's one mount.
      if (mounts.length === 1)
        for (const t of text)
          for (const m of t.matchAll(/(?:\}\/|join\([^,)]+,\s*")([\w-]+\.(?:sqlite|db|json))["'`)]/g)) hosts.push(`data/modules/${module}/${mounts[0]!.folder}/${m[1]!}`);
      const dbs = [...new Set(hosts.filter((h) => /\.(sqlite|db)$/.test(h)))];
      for (const h of hosts) if (h.endsWith(".json")) json.add(h);
      if (!dbs.length) continue;
      const tables = tablesOf(files);
      for (const db of dbs) stores.set(db, [...new Set([...(stores.get(db) ?? []), ...tables])].sort());
    }
  }
  return { stores, json };
}

/** The kernel's, board's and apps platform's stores: no `services.run` names them, so each lists the source that creates its tables. */
const HAND_STORES: { path: string; files: string[] }[] = [
  { path: "data/kernel/kernel.db", files: sources("kernel/src").filter((f) => !/\/(accounts|auth-rules|test-session|events-store)\.ts$/.test(f)) },
  { path: "data/kernel/events.db", files: ["kernel/src/events-store.ts"] },
  { path: "data/kernel/auth/auth.db", files: ["kernel/src/accounts.ts", "kernel/src/auth-rules.ts", "kernel/src/test-session.ts", "modules/apps-platform/src/app-access.ts"] },
  { path: "data/board/board.sqlite", files: sources("services/board/src") },
  { path: "data/apps-mcp/apps-mcp.sqlite", files: sources("modules/apps-platform/apps-mcp/src") },
];

/** What the scan alone finds, less the tables a migration drops again (`GONE`): our host's list is compared with this to find the scan's blind spots. */
export function scanned(): Official {
  const { stores, json } = moduleStores();
  const out: Record<string, string[]> = Object.fromEntries(stores);
  for (const s of HAND_STORES) out[s.path] = tablesOf(s.files);
  for (const [path, gone] of Object.entries(GONE)) {
    const tables = out[path];
    for (const t of Object.keys(gone)) if (!tables?.includes(t)) throw new Error(`legacy-official: GONE names ${path} ${t}, which the scan no longer finds: remove it`);
    if (tables) out[path] = tables.filter((t) => !(t in gone));
  }
  return { stores: out, json: [...json].sort() };
}

export function deriveOfficial(): Official {
  const { stores, json } = scanned();
  const out: Record<string, string[]> = { ...stores };
  for (const [path, e] of Object.entries(EXTRA_STORES)) out[path] = [...new Set([...(out[path] ?? []), ...e.tables])].sort();
  return { stores: out, json: [...new Set([...json, ...Object.keys(EXTRA_JSON)])].sort() };
}
