import pg from "pg";
import { z } from "zod";

/** The little of a query runner the source emptiness probe needs (a pool or a transaction). */
export type RowsQuery = { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

const ident = pg.escapeIdentifier;

/**
 * Whether a source's own tables hold a row, and whether this workspace has applied its schema at all. The probe reads the
 * tables the source owns (the kernel's writer is granted those), not its views (granted only to readers): every curated view
 * selects from them, so a source with no row in any table serves empty views. Used where the kernel must tell a cut-over
 * source that never got its rows (and a scope whose re-baseline would start from a false "caught up") from one that did.
 */
export async function sourceEmpty(q: RowsQuery, ws: string, source: string): Promise<{ applied: boolean; empty: boolean }> {
  const { rows } = await q.query("select schema from core.source_schemas where workspace_id = $1 and source = $2 and applied_at is not null", [ws, source]);
  const schema = rows[0]?.schema;
  if (typeof schema !== "string") return { applied: false, empty: false };
  const { rows: tables } = await q.query(
    "select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r', 'p')",
    [schema],
  );
  for (const t of tables) {
    const name = z.string().parse(t.name);
    const [has] = (await q.query(`select exists (select 1 from ${ident(schema)}.${ident(name)} limit 1) as has`)).rows;
    if (has?.has === true) return { applied: true, empty: false };
  }
  return { applied: true, empty: true };
}
