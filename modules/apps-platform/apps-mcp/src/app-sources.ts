// Apps read the warehouse sources they declare: each app's (and preview's) own login joins the read role read_<schema> of every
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
function appSourcesScript(points: string, sql: string, logins: Login[], strict?: string): { script: string; unknown: { role: string; source: string }[] } {
  const list = (JSON.parse(points) as { sources?: { schema: string; views?: { name: string }[] }[] }).sources ?? [];
  const readable = new Map<string, string[]>(); // schema -> its catalogued view names
  for (const s of list) {
    if (!SCHEMA.test(s.schema)) throw new Error(`warehouse.sources: ${String(s.schema)} is not a source schema`);
    if (s.views?.length) readable.set(s.schema, s.views.map((v) => v.name));
  }
  const unknown: { role: string; source: string }[] = [];
  const apps = logins.map((l) => ({
    role: l.role,
    sources: l.sources.filter((s) => (readable.has(s) ? true : (unknown.push({ role: l.role, source: s }), false))),
  }));
  return { script: `SELECT set_config('aidenhq.app_sources', '${JSON.stringify({ sources: [...readable].map(([schema, views]) => ({ schema, views })), apps, ...(strict ? { strict } : {}) })}', false);\n${sql}`, unknown };
}

/**
 * A deploy's readiness check, run on its own after the reconcile has committed: a failure here must never roll back the shared
 * pass's revocations (one run is one transaction per statement). Fails while a source the login declares has nothing to read.
 */
const READY_SQL = `DO $$
DECLARE a jsonb; s text;
BEGIN
  FOR a IN SELECT jsonb_array_elements(current_setting('aidenhq.app_sources')::jsonb->'apps') LOOP
    CONTINUE WHEN a->>'role' IS DISTINCT FROM current_setting('aidenhq.app_sources')::jsonb->>'strict';
    FOR s IN SELECT jsonb_array_elements_text(a->'sources') LOOP
      IF NOT EXISTS (SELECT FROM pg_roles r, pg_class c WHERE r.rolname = 'read_' || s AND c.relnamespace = to_regnamespace(s) AND has_table_privilege('read_' || s, c.oid, 'SELECT')) THEN
        RAISE EXCEPTION 'source % has no views to read yet: its writer has not started (the deploy is retried)', s;
      END IF;
    END LOOP;
  END LOOP;
END $$;
SELECT set_config('aidenhq.app_sources', '', false);
`;

interface AppSourcesDeps {
  points: string; // config/points/warehouse.json
  sql: string; // sql/app-sources.sql
  logins: () => Login[];
  container: () => Promise<string | undefined>; // the warehouse container's id once it takes connections, else undefined
  run: (script: string) => Promise<void>; // psql as the warehouse superuser, the script on stdin
  log: { warn: (o: object, m: string) => void };
}

/**
 * One step per loop tick, and before a deploy: makes the grants exactly what the registry declares. With `strict` (the login about to
 * deploy) it fails until each source that login declares has views to read, so the deploy is refused and retried by the reconcile
 * loop instead of starting an app whose startup needs them.
 */
export function appSourcesProvisioner(d: AppSourcesDeps): (strict?: string) => Promise<void> {
  const told = new Set<string>();
  return async (strict) => {
    if (!(await d.container()) || !existsSync(d.points)) {
      if (strict) throw new Error("the warehouse isn't running yet: the deploy is retried");
      return; // the warehouse isn't running: its first start brings us back
    }
    const { script, unknown } = appSourcesScript(readFileSync(d.points, "utf8"), readFileSync(d.sql, "utf8"), d.logins(), strict);
    for (const u of unknown) if (!told.has(`${u.role}:${u.source}`)) {
      told.add(`${u.role}:${u.source}`);
      d.log.warn(u, "an app declares a source that is not a readable warehouse source: no grant");
    }
    await d.run(script);
    if (strict) await d.run(`${script.slice(0, script.indexOf("\n"))}\n${READY_SQL}`); // the preamble line again, then the check
  };
}
