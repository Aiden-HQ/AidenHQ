// The warehouse's sources (docs/design/sources.md): each writer's role and schema, their grants and src_meta, from the compiled
// warehouse.sources list (config/points/warehouse.json, scripts/compiler/warehouse.ts) and sql/sources.sql. apps-mcp deploys the
// warehouse and is its superuser, so it sets them up: on the warehouse's first start (once the final server takes TCP, after
// the image's init scripts), after a recreate (a new container id) and whenever the list changes, checked on every loop tick.
// The SQL ships in this image, so a candidate product checked out for an apply never runs before its switch. A writer's login
// arrives as the SCRAM verifier compile derived from its secret: apps-mcp never holds a writer's password.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

/** In the image (Dockerfile: /app/sql), beside the code that runs it. */
export const SOURCES_SQL = "/app/sql/sources.sql";
const SCHEMA = /^src_(?!meta$)[a-z][a-z0-9_]{0,30}$/;
const VERIFIER = /^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

type Entry = { schema: string; login?: string; views?: unknown[]; extensions?: boolean };

/**
 * The script the superuser runs: a preamble setting `aidenhq.sources` (each source's schema, login, whether agents read it
 * and whether it uses the extensions), then sql/sources.sql. Every value is checked to a closed alphabet, so the JSON literal
 * holds no quote.
 */
export function sourcesScript(points: string, sql: string): { script: string; count: number } {
  const list = ((JSON.parse(points) as { sources?: Entry[] }).sources ?? []).map((s) => {
    if (!SCHEMA.test(s.schema)) throw new Error(`warehouse.sources: ${String(s.schema)} is not a source schema`);
    if (s.login !== undefined && !VERIFIER.test(s.login)) throw new Error(`warehouse.sources: ${s.schema}'s login is not a SCRAM verifier`);
    return { schema: s.schema, ...(s.login ? { login: s.login } : {}), readable: !!s.views?.length, extensions: s.extensions === true };
  });
  return { script: `SELECT set_config('aidenhq.sources', '${JSON.stringify(list)}', false);\n${sql}`, count: list.length };
}

export interface SourcesDeps {
  points: string; // config/points/warehouse.json
  sql: string; // sql/sources.sql
  container: () => Promise<string | undefined>; // the warehouse container's id once its final server takes connections, else undefined
  run: (script: string) => Promise<void>; // psql as the warehouse superuser, the script on stdin
  log: { info: (o: object, m: string) => void };
}

/** One step per loop tick: sets the sources up when the warehouse runs and something changed since its last success. */
export function sourcesProvisioner(d: SourcesDeps): () => Promise<void> {
  let done = "";
  return async () => {
    const id = await d.container();
    if (!id || !existsSync(d.points)) return; // the warehouse isn't running (or its module is off): its first start brings us back
    const { script, count } = sourcesScript(readFileSync(d.points, "utf8"), readFileSync(d.sql, "utf8"));
    const key = createHash("sha256").update(id).update("\0").update(script).digest("hex");
    if (key === done) return;
    await d.run(script);
    done = key;
    d.log.info({ sources: count }, "warehouse sources set up: writer roles, schemas and src_meta");
  };
}
