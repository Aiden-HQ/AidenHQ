/** The database seam the vector extension upgrade reads and writes, narrowed so its decision is testable without a server. */
export type VectorRow = { installed?: string; available?: string; path?: string | null };
export type VectorDb = { query(text: string, values?: unknown[]): Promise<{ rows: VectorRow[]; rowCount: number | null }> };

/**
 * Update pgvector after the updater has replaced the Postgres container. A migration runs against the old server, where the
 * extension's new script is absent; every later kernel start checks the server it actually reached. A server that still runs
 * 0.8.7, or one rolled back after the upgrade, has no forward path and is left alone.
 */
export async function upgradeVector(db: VectorDb): Promise<string | undefined> {
  const present = await db.query(
    `select e.extversion as installed, a.default_version as available
       from pg_extension e
       join pg_available_extensions a on a.name = e.extname
      where e.extname = 'vector'`,
  );
  const v = present.rows[0];
  if (!v?.installed || !v.available || v.installed === v.available) return undefined;
  const path = await db.query("select path from pg_extension_update_paths('vector') where source = $1 and target = $2", [v.installed, v.available]);
  if (!path.rows[0]?.path) return undefined;
  await db.query("alter extension vector update");
  return v.available;
}
