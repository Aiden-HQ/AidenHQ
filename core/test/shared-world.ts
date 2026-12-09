import { afterAll, afterEach, beforeAll } from "bun:test";
import type pg from "pg";
import { until } from "./until.ts";

// The one way a test file shares a world between its tests (a world costs 0.1-1 s to boot and as much to close, and its
// module worker seconds). `const fresh = sharedWorld(make, reset?, { single?, key?, tables? })` at the top level; each test
// starts with `const w = await fresh(...args)`. Tests of a file run one at a time, in file order, and each names its own
// tasks, repos and branches.
//
// A world with no `single` and no `key` boots in `beforeAll` (a test's own timeout is too short for a boot under load); the others
// boot at the first `fresh()` that asks for them. It closes in `afterAll`. Before each later `fresh()` it goes back to how it booted:
// every row of the `mod_*` and `src_*` schemas, `core.settings` and `core.subject_revs`, plus the tables `tables` names (core
// tables nothing in memory mirrors), and the event log is rewound to its boot position (so a later test's events carry the
// idempotent keys it would have had in a fresh world). Then `reset(w, ...args)` puts back what lives in memory (fakes, hooks)
// or must be seeded again; it runs before every `fresh()`, the first included. Before the restore the world waits until the engine has no run pending or running (an event the last test
// raised is delivered to its module, and its answer written, before the tables go back), then `settle`, when given, waits
// out or cancels what that does not cover.
//
// A test must clear itself what the restore leaves: keyed state outside the event log's reach, core.spend and core.sandboxes
// (`resetChecks` forgets a journey's checks and their cost: the day limit sums core.spend), and anything in memory.
// `single`: the world serves one test and is closed with it (a different configuration, or one a test leaves unfit to reuse).
// `key`: worlds are grouped by it; asking for another key closes the open world before booting the next, so a file lists its
// tests grouped by key and holds one world's database connections at a time (the server has few). `make` and `reset` get
// `fresh`'s arguments.
type Pool = Pick<pg.Pool, "query" | "connect">;
type World = { close(): Promise<void>; db: { owner: { pool: Pool } } };
type Open<W> = { key: string; world: W; restore: () => Promise<void> };

const bases = new WeakMap<object, number>();
/** The event log's position when `w` booted: events after it are the running test's own. */
export const eventsBase = (w: object): number => bases.get(w) ?? 0;

export function sharedWorld<W extends World, A extends unknown[] = []>(
  make: (...args: NoInfer<A>) => Promise<W>,
  reset: (w: W, ...args: A) => Promise<void> = async () => undefined,
  o: { single?: boolean; key?: (...args: A) => string; tables?: (w: W) => string[]; settle?: (w: W) => Promise<void> } = {},
) {
  let open: Promise<Open<W>> | undefined;
  let used = false;
  const close = async () => {
    const w = open;
    open = undefined;
    used = false;
    await (await w)?.world.close();
  };
  afterAll(close, 60_000);
  // A world one test uses is closed with it: every open world holds database connections, and the server's are few.
  if (o.single) afterEach(close, 60_000);
  if (!o.single && !o.key) beforeAll(async () => void (await (open ??= boot("", make, o, [] as unknown as A))), 120_000);
  return async (...args: A): Promise<W> => {
    const key = o.key?.(...args) ?? "";
    if (open && (await open).key !== key) await close();
    open ??= boot(key, make, o, args);
    const w = await open;
    if (used) {
      await until("the engine's runs the last test started have ended", async () => (await w.world.db.owner.pool.query("select 1 from absurd.t_runs where state in ('pending', 'running') limit 1")).rows.length === 0 || undefined, 30_000);
      await o.settle?.(w.world);
      await w.restore();
    }
    used = true;
    await reset(w.world, ...args);
    return w.world;
  };
}

async function boot<W extends World, A extends unknown[]>(key: string, make: (...args: A) => Promise<W>, o: { tables?: (w: W) => string[] }, args: A): Promise<Open<W>> {
  const world = await make(...args);
  const pool = world.db.owner.pool;
  const base = Number((await pool.query("select coalesce(max(position), 0) as p from events.log")).rows[0]?.p);
  bases.set(world, base);
  const { rows } = await pool.query("select quote_ident(schemaname) || '.' || quote_ident(tablename) as t from pg_tables where schemaname like 'mod\\_%' or schemaname like 'src\\_%' order by 1");
  const tables = [...rows.map((r) => String(r.t)), "core.settings", "core.subject_revs", ...(o.tables?.(world) ?? [])];
  // A copy of the tables' rows now. Stored generated columns are computed again on insert, so they are left out.
  const schema = `snap_${Math.random().toString(36).slice(2, 10)}`;
  await pool.query(`create schema ${schema}`);
  const columns: string[] = [];
  for (const [i, t] of tables.entries()) {
    const c = await pool.query("select string_agg(quote_ident(attname), ', ' order by attnum) as cols from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped and attgenerated = ''", [t]);
    columns.push(String(c.rows[0]?.cols));
    await pool.query(`create table ${schema}.t${i} as select ${columns[i]} from ${t}`);
  }
  // Identity and serial counters of these tables go back too (a truncate would restart them): a journey counts its ids from where a
  // fresh world does. A module schema's standalone counters too; those of tables not restored (a journal) stay where they are.
  const names = new Set((await pool.query("select format('%I.%I', schemaname, sequencename) as s from pg_sequences where schemaname like 'mod\\_%' or schemaname like 'src\\_%'")).rows.map((r) => String(r.s)));
  for (const t of tables) {
    const own = await pool.query("select distinct pg_get_serial_sequence($1, attname) as s from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped", [t]);
    for (const r of own.rows) {
      if (r.s) names.add(String(r.s));
    }
  }
  const seqs: { name: string; last: string; called: boolean }[] = [];
  for (const name of names) {
    const v = (await pool.query(`select last_value, is_called from ${name}`)).rows[0];
    seqs.push({ name, last: String(v?.last_value), called: Boolean(v?.is_called) });
  }
  // Rows are replaced with the foreign keys and triggers switched off (a restore is not a write the system would see), by
  // row deletes, not truncate: a worker still finishing the last test's write must not deadlock on a table lock.
  const restore = async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      for (const [i, t] of tables.entries()) {
        await c.query(`delete from ${t}`);
        await c.query(`insert into ${t} (${columns[i]}) overriding system value select ${columns[i]} from ${schema}.t${i}`);
      }
      for (const q of seqs) await c.query("select setval($1, $2, $3)", [q.name, q.last, q.called]);
      await c.query("delete from events.log where position > $1", [base]);
      await c.query("commit");
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };
  return { key, world, restore };
}

/** Forgets the checks a journey started and what they cost: the install's day limit sums core.spend, and a shared world would reach it. */
export async function resetChecks(h: { core: { store: { pool: { query(sql: string, p?: unknown[]): Promise<unknown> } } } }) {
  await h.core.store.pool.query("delete from core.sandboxes where kind = 'check'");
  await h.core.store.pool.query("delete from core.spend");
}
