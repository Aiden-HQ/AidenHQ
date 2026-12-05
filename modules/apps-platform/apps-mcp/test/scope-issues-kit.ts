import { PGlite } from "@electric-sql/pglite";
import type { WarehouseDeps } from "../src/sources.js";

// /internal/sources' two scope lists (sources.ts scopeIssues) and its per-source health (sourceHealth) against real Postgres SQL
// (PGlite): a scope whose newest pass is `status = 'retired'`, `status = 'gap'` or a running start row is in neither list, and a
// re-added scope whose newest pass is a normal failure returns to both.
export const H = 3_600_000;

export async function setup() {
  const pg = new PGlite();
  await pg.exec(`CREATE SCHEMA src_meta;
    CREATE TABLE src_meta.ingest_run (
      id bigserial PRIMARY KEY, source text NOT NULL, scope text NOT NULL, started_at timestamptz NOT NULL,
      finished_at timestamptz NOT NULL DEFAULT now(), rows integer NOT NULL DEFAULT 0, error text, commit text, status text,
      total integer, fetched integer, finished boolean, detail text);`);
  const t = Date.now();
  // One pass: `ago` hours before now. `error` null is a good pass; `retired` and `gap` write non-error markers (`detail` is a
  // gap's text), and `running` is the start row a pass writes before it runs. `finished` defaults to true: an old-style completed
  // row. Pass null to write a row from before the column existed.
  const run = async (scope: string, ago: number, o: { error?: string; status?: string; total?: number; fetched?: number; finished?: boolean | null; source?: string; detail?: string } = {}) =>
    pg.query(
      `INSERT INTO src_meta.ingest_run (source, scope, started_at, finished_at, rows, error, status, total, fetched, finished, detail) VALUES ($7, $1, $2, $2, 0, $3, $4, $5, $6, $8, $9)`,
      [scope, new Date(t - ago * H), o.error ?? null, o.status ?? null, o.total ?? null, o.fetched ?? null, o.source ?? "github", o.finished === undefined ? true : o.finished, o.detail ?? null],
    );
  const deps = { pool: { query: (text: string, values?: unknown[]) => pg.query(text, values as never[]) as never } } as unknown as Pick<WarehouseDeps, "pool">;
  return { pg, run, deps };
}
