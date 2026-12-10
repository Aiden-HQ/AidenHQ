import { HOST_TABLES, type Table } from "@aidenhq/core-sdk";
import pg from "pg";
import { z } from "zod";

/** The little of a query runner the source emptiness probe needs (a pool or a transaction). */
export type RowsQuery = { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

const ident = pg.escapeIdentifier;
// The host's own tables (`change`) and the legacy writer's per-scope state (`scope`) say nothing about the source's data:
// a feed declares no data table at all, and an emptied entity table must still read as empty beside a populated change log.
const HOST = new Set<string>([...HOST_TABLES, "scope"]);

/**
 * Whether a source's own data tables hold a row, and whether this workspace has applied its schema at all. The probe reads the
 * tables the source owns (the kernel's writer is granted those), not its views (granted only to readers): every curated view
 * selects from them, so a source with no row in any data table serves empty views. A source that declares no data table (a
 * feed such as Gmail) is not empty: it has nothing to serve. Used where the kernel must tell a cut-over source that never got
 * its rows (and a scope whose re-baseline would start from a false "caught up") from one that did.
 */
export async function sourceEmpty(q: RowsQuery, ws: string, source: string): Promise<{ applied: boolean; empty: boolean }> {
  const { rows } = await q.query("select schema from core.source_schemas where workspace_id = $1 and source = $2 and applied_at is not null", [ws, source]);
  const schema = rows[0]?.schema;
  if (typeof schema !== "string") return { applied: false, empty: false };
  const { rows: tables } = await q.query(
    "select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r', 'p')",
    [schema],
  );
  const data = tables.map((t) => z.string().parse(t.name)).filter((name) => !HOST.has(name));
  if (!data.length) return { applied: true, empty: false };
  for (const name of data) {
    const [has] = (await q.query(`select exists (select 1 from ${ident(schema)}.${ident(name)} limit 1) as has`)).rows;
    if (has?.has === true) return { applied: true, empty: false };
  }
  return { applied: true, empty: true };
}

/**
 * Whether the requested scope's own data rows are gone. A table that declares the column its rows are scoped by (`Table.scope`,
 * the same one a purge keys on) answers for one scope; a table that declares none (`users`, a change log) is shared by every
 * scope and cannot say one is gone. A source with no scoped data table (a feed, or one whose tables are all shared) answers
 * for the whole source, as `sourceEmpty` does.
 */
export async function scopeEmpty(q: RowsQuery, ws: string, source: string, scope: string, tables: readonly Pick<Table, "name" | "scope">[]): Promise<{ applied: boolean; empty: boolean }> {
  const scoped = tables.flatMap((t) => (t.scope === undefined || HOST.has(t.name) ? [] : [{ name: t.name, scope: t.scope }]));
  if (!scoped.length) return sourceEmpty(q, ws, source);
  const { rows } = await q.query("select schema from core.source_schemas where workspace_id = $1 and source = $2 and applied_at is not null", [ws, source]);
  const schema = rows[0]?.schema;
  if (typeof schema !== "string") return { applied: false, empty: false };
  for (const t of scoped) {
    const [has] = (await q.query(`select exists (select 1 from ${ident(schema)}.${ident(t.name)} where workspace_id = $1 and ${ident(t.scope)} = $2 limit 1) as has`, [ws, scope])).rows;
    if (has?.has === true) return { applied: true, empty: false };
  }
  return { applied: true, empty: true };
}
