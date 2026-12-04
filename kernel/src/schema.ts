import type { DatabaseSync } from "node:sqlite";

/**
 * Adds each missing column, in the order given (SQLite has no ADD COLUMN IF NOT EXISTS), inside the caller's transaction if it
 * holds one; returns the columns it added.
 */
export function ensureColumns(db: DatabaseSync, table: string, cols: Record<string, string>): string[] {
  const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  const added = Object.keys(cols).filter((c) => !have.has(c));
  for (const c of added) db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${cols[c]}`);
  return added;
}
