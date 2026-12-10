import { afterAll, afterEach, beforeAll } from "bun:test";
import type pg from "pg";
import { until } from "./until.ts";

// The one way a test file shares a world between its tests (a world costs 0.1-1 s to boot and as much to close, and its
// module worker seconds). `const fresh = sharedWorld(make, reset?, { single?, key?, settle?, keep? })` at the top level; each test
// starts with `const w = await fresh(...args)`. Tests of a file run one at a time, in file order, and each names its own
// tasks, repos and branches.
//
// A world with no `single` and no `key` boots in `beforeAll` (a test's own timeout is too short for a boot under load); the others
// boot at the first `fresh()` that asks for them. It closes in `afterAll`. Right after boot a snapshot is taken of every table
// of every schema but the event log's (`core`, `auth`, the engine's `absurd`, each `mod_*` and `src_*`, a test's own) with the counters. Before each later `fresh()`:
// the kernel's consumer reads what the last test left unread, the engine's runs are waited out (then `settle`, when given, waits
// out or cancels what that does not cover), every table is put back to the snapshot (row deletes in one transaction, never
// TRUNCATE) and the event log is rewound to its boot position. `reset(w, ...args)` runs last, before every `fresh()` the first
// included: it puts back what lives in memory (fakes, hooks, a settings view) and seeds what the journey needs.
//
// `keep` names tables ("core.tools") a file's world leaves as they are, for a kernel table the world reads through an in-memory view
// that a restore would leave believing a state the table no longer holds (apps-data: the tool catalog's schemas decide how a call's
// arguments are refused).
//
// So a test clears nothing in the database itself; it clears what it holds in memory, and it keeps to its own ids (tasks, repos,
// branches). `single`: the world serves one test and is closed with it. `key`: worlds are grouped by it; asking for another key
// closes the open world before booting the next, so a file lists its tests grouped by key and holds one world's database
// connections at a time (the server has few). `make` and `reset` get `fresh`'s arguments.
type Pool = Pick<pg.Pool, "query" | "connect">;
type World = { close(): Promise<void>; db: { owner: { pool: Pool } }; core?: { pass?(): Promise<void> } };
type Open<W> = { key: string; world: W; restore: () => Promise<void> };

const bases = new WeakMap<object, number>();
/** The event log's position when `w` booted: events after it are the running test's own. */
export const eventsBase = (w: object): number => bases.get(w) ?? 0;

export function sharedWorld<W extends World, A extends unknown[] = []>(
  make: (...args: NoInfer<A>) => Promise<W>,
  reset: (w: W, ...args: A) => Promise<void> = async () => undefined,
  o: { single?: boolean; key?: (...args: A) => string; settle?: (w: W) => Promise<void>; keep?: string[] } = {},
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
      await quiesce(w.world);
      await o.settle?.(w.world);
      await w.restore();
    }
    used = true;
    await reset(w.world, ...args);
    return w.world;
  };
}

async function boot<W extends World, A extends unknown[]>(key: string, make: (...args: A) => Promise<W>, o: { keep?: string[] }, args: A): Promise<Open<W>> {
  const world = await make(...args);
  await quiesce(world);
  const pool = world.db.owner.pool;
  const base = Number((await pool.query("select coalesce(max(position), 0) as p from events.log")).rows[0]?.p);
  bases.set(world, base);
  // Every table of the kernel (`core`, the engine's `absurd`) and of each module and source (`mod_*`, `src_*`), but the event log
  // (rewound to its boot position, with its receipts) and its heads (positions only grow, so no consumer's cursor is ever ahead of a new event).
  // Stored generated columns are computed again on insert, so they are left out.
  const { rows } = await pool.query(`select format('%I.%I', n.nspname, c.relname) as t, string_agg(quote_ident(a.attname), ', ' order by a.attnum) as cols
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
    where c.relkind in ('r', 'p') and not c.relispartition
      and not (format('%I.%I', n.nspname, c.relname) = any($1))
      and n.nspname not in ('information_schema', 'events') and n.nspname not like 'pg\\_%' and n.nspname not like 'snap\\_%'
    group by n.nspname, c.relname order by 1`, [o.keep ?? []]);
  const tables = rows.map((r) => ({ t: String(r.t), cols: String(r.cols) }));
  const schema = `snap_${Math.random().toString(36).slice(2, 10)}`;
  await pool.query(`create schema ${schema}`);
  await pool.query(tables.map((x, i) => `create table ${schema}.t${i} as select ${x.cols} from ${x.t}`).join(";\n"));
  // Counters go back too (a truncate would restart them): a journey counts its ids from where a fresh world does.
  const seqs: { name: string; last: string; called: boolean }[] = [];
  for (const q of (await pool.query("select format('%I.%I', schemaname, sequencename) as s from pg_sequences where schemaname not in ('information_schema', 'events') and schemaname not like 'pg\\_%' and schemaname not like 'snap\\_%'")).rows) {
    const v = (await pool.query(`select last_value, is_called from ${String(q.s)}`)).rows[0];
    seqs.push({ name: String(q.s), last: String(v?.last_value), called: Boolean(v?.is_called) });
  }
  // Rows are replaced with the foreign keys and triggers switched off (a restore is not a write the system would see), by row
  // deletes in one transaction, never truncate. A kernel loop can still be writing as the restore starts (an attempt locks its
  // task, then updates its attempt row: the opposite order to the restore's), so the restore first takes every table it
  // writes at once, NOWAIT: it never waits while holding a lock, so it can never be half of a deadlock. A writer in
  // flight makes the lock fail; the restore lets go, and tries again once it has finished.
  const locked = `lock table ${[...tables.map((x) => x.t), "events.log", "events.keys"].join(", ")} in exclusive mode nowait`;
  const put = async (): Promise<boolean> => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query(locked);
      await c.query("set local session_replication_role = replica");
      await c.query(tables.map((x, i) => `delete from ${x.t};\ninsert into ${x.t} (${x.cols}) overriding system value select ${x.cols} from ${schema}.t${i}`).join(";\n"));
      await c.query(seqs.map((q) => `select setval('${q.name}', ${q.last}, ${q.called})`).join(";\n"));
      // The receipts of the rewound events go with them, so the next test may announce the same items again.
      await c.query(
        `with gone as (delete from events.log where position > $1 returning workspace_id, source, source_id)
         delete from events.keys k using gone g where k.workspace_id = g.workspace_id and k.source = g.source and k.source_id = g.source_id`,
        [base],
      );
      await c.query("commit");
      return true;
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      if (err instanceof Error && "code" in err && err.code === "55P03") return false;
      throw err;
    } finally {
      c.release();
    }
  };
  const restore = async () => void (await until("the restore's table locks", async () => (await put()) || undefined, 30_000));
  return { key, world, restore };
}

// Delivers what is still unread (a delivery in flight is not an engine run, so the runs below do not show it), waits out the
// runs that starts, and once more for what those wrote: afterwards nothing of the world's own is moving.
async function quiesce(w: World) {
  const pool = w.db.owner.pool;
  const idle = () => until("the engine's runs have ended", async () => (await pool.query("select 1 from absurd.t_runs where state in ('pending', 'running') limit 1")).rows.length === 0 || undefined, 30_000);
  // No other session of the world's database is in a statement or a transaction (a module worker's call, a kernel loop's pass),
  // twice running: whatever the last test started has finished writing.
  const still = async () => (await pool.query("select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and (state = 'active' or state like 'idle in transaction%') limit 1")).rows.length === 0;
  const calm = () => until("the database has no statement or transaction in flight", async () => ((await still()) && (await Bun.sleep(15), await still())) || undefined, 30_000);
  await idle();
  await w.core?.pass?.();
  await idle();
  await w.core?.pass?.();
  await idle();
  await calm();
}
