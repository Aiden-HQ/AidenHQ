import { HOST_TABLES, type Table } from "@aidenhq/core-sdk";
import pg from "pg";
import { z } from "zod";

/** The little of a query runner the source emptiness probe needs (a pool or a transaction). */
export type RowsQuery = { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

const ident = pg.escapeIdentifier;
// The reserved table names: the host's own (`change`) and the legacy writer's per-scope state (`scope`, which an upgraded
// schema may still hold). A source's declaration may not use them, and they say nothing about its data: a feed declares no
// data table at all, and an emptied entity table must still read as empty beside a populated change log.
export const RESERVED_TABLES = new Set<string>([...HOST_TABLES, "scope"]);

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
  const data = tables.map((t) => z.string().parse(t.name)).filter((name) => !RESERVED_TABLES.has(name));
  if (!data.length) return { applied: true, empty: false };
  for (const name of data) {
    const [has] = (await q.query(`select exists (select 1 from ${ident(schema)}.${ident(name)} limit 1) as has`)).rows;
    if (has?.has === true) return { applied: true, empty: false };
  }
  return { applied: true, empty: true };
}

/**
 * Which of the requested scopes have lost their own data rows. A table answers per scope when it declares a text scope column
 * that holds the source's scheduler scopes (Slack's channel ids): a scope with no row in any such table is gone. A table with no
 * scope column (`users`, a change log), or whose scope column holds something else (Jira's integer `board_id`, Linear's team),
 * says nothing about one scope. Rows in a scope column that match no scheduler scope mean the column is not keyed by them: the
 * whole source is asked, as `sourceEmpty` does. Scope tables that hold no row at all are emptied, whatever a shared table holds.
 * Two queries per scoped table, whatever the number of scopes.
 */
export async function scopesEmpty(q: RowsQuery, ws: string, source: string, scopes: readonly string[], tables: readonly Pick<Table, "name" | "scope" | "cols">[]): Promise<{ applied: boolean; empty: Map<string, boolean> }> {
  const whole = async () => {
    const w = await sourceEmpty(q, ws, source);
    return { applied: w.applied, empty: new Map(scopes.map((s) => [s, w.empty])) };
  };
  const scoped = tables.flatMap((t) => (t.scope === undefined || RESERVED_TABLES.has(t.name) || t.cols[t.scope] !== "text" ? [] : [{ name: t.name, scope: t.scope }]));
  if (!scoped.length) return whole();
  const { rows } = await q.query("select schema from core.source_schemas where workspace_id = $1 and source = $2 and applied_at is not null", [ws, source]);
  const schema = rows[0]?.schema;
  if (typeof schema !== "string") return { applied: false, empty: new Map(scopes.map((s) => [s, false])) };
  const known = [...new Set([...scopes, ...(await q.query("select distinct scope from core.source_scopes where workspace_id = $1 and source = $2", [ws, source])).rows.map((r) => z.string().parse(r.scope))])];
  const held = new Set<string>();
  let anyRows = false;
  for (const t of scoped) {
    if ((await q.query(`select exists (select 1 from ${ident(schema)}.${ident(t.name)} where workspace_id = $1) as has`, [ws])).rows[0]?.has === true) anyRows = true;
    const { rows: present } = await q.query(`select distinct ${ident(t.scope)} as scope from ${ident(schema)}.${ident(t.name)} where workspace_id = $1 and ${ident(t.scope)} = any($2::text[])`, [ws, known]);
    for (const r of present) held.add(z.string().parse(r.scope));
  }
  if (!held.size && anyRows) return whole();
  return { applied: true, empty: new Map(scopes.map((s) => [s, !held.has(s)])) };
}
