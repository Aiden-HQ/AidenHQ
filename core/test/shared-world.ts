import { afterAll, beforeAll } from "bun:test";

// One world for a whole test file: booted once in `beforeAll`, closed in `afterAll`, and put back to its starting state by
// `reset` before each test that asks for it (`fresh()`). A world costs 0.4-1 s to boot and as much to close; a file of many
// journeys that each used its own paid that many times over.
export function sharedWorld<W extends { close(): Promise<void> }, A extends unknown[] = []>(make: () => Promise<W>, reset: (w: W, ...args: A) => Promise<void>) {
  let w: W | undefined;
  beforeAll(async () => {
    w = await make();
  });
  afterAll(async () => {
    await w?.close();
    w = undefined;
  });
  return async (...args: A): Promise<W> => {
    if (!w) throw new Error("the shared world is not booted");
    await reset(w, ...args);
    return w;
  };
}

/** Puts every setting in the workspace back to its declared default (a saved row and its revision counter are what a save writes). */
export async function resetSettings(h: { db: { owner: { pool: { query(sql: string, p?: unknown[]): Promise<unknown> } } }; ws: string }) {
  await h.db.owner.pool.query("delete from core.settings where workspace_id = $1", [h.ws]);
  await h.db.owner.pool.query("delete from core.subject_revs where workspace_id = $1 and subject_key like 'setting:%'", [h.ws]);
}

/**
 * Empties every table of the named modules' schemas (`mod_<name>`; a name that starts `src_` is a source's own schema): a module
 * keeps its state only there, and none of its migrations seed rows. Row deletes, not truncate: a truncate takes an access
 * exclusive lock, and a worker still finishing the last journey's query held a share lock on another of the tables, each waiting
 * on the other (deadlock detected). Counters go back to their start, as `restart identity` did.
 */
export async function truncateModules(h: { db: { owner: { pool: { query(sql: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; connect(): Promise<{ query(sql: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; release(): void }> } } } }, ...names: string[]) {
  const schemas = names.map((n) => (n.startsWith("src_") ? n : `mod_${n}`));
  const pool = h.db.owner.pool;
  const { rows } = await pool.query("select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname = any($1)", [schemas]);
  const seqs = (await pool.query("select format('%I.%I', schemaname, sequencename) as s, start_value from pg_sequences where schemaname = any($1)", [schemas])).rows;
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local session_replication_role = replica");
    for (const r of rows) await c.query(`delete from ${String(r.t)}`);
    for (const q of seqs) await c.query("select setval($1, $2, false)", [q.s, q.start_value]);
    await c.query("commit");
  } catch (err) {
    await c.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

/** Forgets the checks a journey started and what they cost: the install's day limit sums core.spend, and a shared world would reach it. */
export async function resetChecks(h: { core: { store: { pool: { query(sql: string, p?: unknown[]): Promise<unknown> } } } }) {
  await h.core.store.pool.query("delete from core.sandboxes where kind = 'check'");
  await h.core.store.pool.query("delete from core.spend");
}
