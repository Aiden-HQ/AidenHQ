// Apps read the warehouse sources they declare: each app's (and preview's) own login joins the read role <schema>_read of every
// source in its registry `sources:`, which holds USAGE on the schema and SELECT on the views agents read (sql/app-sources.sql).
// One step of every loop tick, not only on deploy: a source added or dropped, a recreated view or a removed app takes effect
// within a tick. Which sources exist and are readable comes from the compiled warehouse.sources list, as in warehouse-sources.ts.
import { existsSync, readFileSync } from "node:fs";
import { dbName } from "./database.js";
import { previewName } from "./previews.js";
import type { App } from "./registry.js";

/** In the image (Dockerfile: /app/sql), beside the code that runs it. */
export const APP_SOURCES_SQL = "/app/sql/app-sources.sql";
const SCHEMA = /^src_(?!meta$)[a-z][a-z0-9_]{0,30}$/;

type Login = { role: string; sources: string[] };

/** The logins that should read sources: each app that declares some, and each of its previews (`previews`: pr numbers). */
export function appLogins(apps: App[], previews: { app: string; pr: number }[]): Login[] {
  const out: Login[] = [];
  for (const a of apps) {
    if (!a.database || !a.sources.length) continue;
    const sources = a.sources.map((s) => `src_${s}`);
    out.push({ role: dbName(a.name), sources });
    for (const p of previews) if (p.app === a.name) out.push({ role: dbName(previewName(a.name, p.pr)), sources });
  }
  return out;
}

/**
 * The script the superuser runs: a preamble setting `aidenhq.app_sources`, then sql/app-sources.sql. A declared source that isn't
 * readable (compile refuses it, so this is a registry edited around it) is left out and reported, never granted. Every value is
 * checked to a closed alphabet, so the JSON literal holds no quote.
 */
function appSourcesScript(points: string, sql: string, logins: Login[]): { script: string; unknown: { role: string; source: string }[] } {
  const list = (JSON.parse(points) as { sources?: { schema: string; views?: { name: string }[] }[] }).sources ?? [];
  const schemas = new Set(list.map((s) => s.schema));
  const readable = new Map<string, string[]>(); // schema -> its catalogued view names
  for (const s of list) {
    if (!SCHEMA.test(s.schema)) throw new Error(`warehouse.sources: ${String(s.schema)} is not a source schema`);
    // <schema>_read must not be another source's writer login (a source named src_x_read beside src_x).
    if (s.views?.length && !schemas.has(`${s.schema}_read`)) readable.set(s.schema, s.views.map((v) => v.name));
  }
  const unknown: { role: string; source: string }[] = [];
  const apps = logins.map((l) => ({
    role: l.role,
    sources: l.sources.filter((s) => (readable.has(s) ? true : (unknown.push({ role: l.role, source: s }), false))),
  }));
  return { script: `SELECT set_config('aidenhq.app_sources', '${JSON.stringify({ sources: [...readable].map(([schema, views]) => ({ schema, views })), apps })}', false);\n${sql}`, unknown };
}

interface AppSourcesDeps {
  points: string; // config/points/warehouse.json
  sql: string; // sql/app-sources.sql
  logins: () => Login[];
  container: () => Promise<string | undefined>; // the warehouse container's id once it takes connections, else undefined
  run: (script: string) => Promise<void>; // psql as the warehouse superuser, the script on stdin
  log: { warn: (o: object, m: string) => void };
}

/** One step per loop tick (and after a login is provisioned): makes the grants exactly what the registry declares. */
export function appSourcesProvisioner(d: AppSourcesDeps): () => Promise<void> {
  const told = new Set<string>();
  return async () => {
    if (!(await d.container()) || !existsSync(d.points)) return; // the warehouse isn't running: its first start brings us back
    const { script, unknown } = appSourcesScript(readFileSync(d.points, "utf8"), readFileSync(d.sql, "utf8"), d.logins());
    for (const u of unknown) if (!told.has(`${u.role}:${u.source}`)) {
      told.add(`${u.role}:${u.source}`);
      d.log.warn(u, "an app declares a source that is not a readable warehouse source: no grant");
    }
    await d.run(script);
  };
}
