import { afterAll, afterEach, beforeAll } from "bun:test";
import type pg from "pg";
import { until } from "./until.ts";

// The one way a test file shares a world between its tests (a world costs 0.1-1 s to boot and as much to close, and its
// module worker seconds). `const fresh = sharedWorld(make, reset?, { single?, key?, settle? })` at the top level; each test
// starts with `const w = await fresh(...args)`. Tests of a file run one at a time, in file order, and each names its own
// tasks, repos and branches.
//
// A world with no `single` and no `key` boots in `beforeAll` (a test's own timeout is too short for a boot under load); the others
// boot at the first `fresh()` that asks for them. It closes in `afterAll`. Right after boot a snapshot is taken of every table
// of `core`, the engine's `absurd` and each `mod_*` and `src_*` schema (their rows and counters). Before each later `fresh()`:
// the kernel's consumer reads what the last test left unread, the engine's runs are waited out (then `settle`, when given, waits
// out or cancels what that does not cover), every table is put back to the snapshot (row deletes in one transaction, never
// TRUNCATE) and the event log is rewound to its boot position. A guard then counts every table but the engine's against the snapshot; a late write of a module's worker puts the
// restore again (a few times), and if the world still is not exactly its snapshot the next test fails naming the table and rows. `reset(w, ...args)` runs last, before every `fresh()` the first
// included: it puts back what lives in memory (fakes, hooks, a settings view) and seeds what the journey needs.
//
// So a test clears nothing in the database itself; it clears what it holds in memory, and it keeps to its own ids (tasks, repos,
// branches). `single`: the world serves one test and is closed with it. `key`: worlds are grouped by it; asking for another key
// closes the open world before booting the next, so a file lists its tests grouped by key and holds one world's database
// connections at a time (the server has few). `make` and `reset` get `fresh`'s arguments.
type Pool = Pick<pg.Pool, "query" | "connect">;
type World = { close(): Promise<void>; db: { owner: { pool: Pool } }; core?: { pass?(): Promise<void> } };
type Open<W> = { key: string; world: W; restore: () => Promise<void> };

// Kernel tables left as they are: the kernel syncs them from the modules' declarations and reads them through an in-memory view, so a
// restore would leave the memory believing a state the table no longer holds (the tool catalog's schemas decide how a call's
// arguments are refused).
const KEPT = ["tools"];

const bases = new WeakMap<object, number>();
/** The event log's position when `w` booted: events after it are the running test's own. */
export const eventsBase = (w: object): number => bases.get(w) ?? 0;

export function sharedWorld<W extends World, A extends unknown[] = []>(
  make: (...args: NoInfer<A>) => Promise<W>,
  reset: (w: W, ...args: A) => Promise<void> = async () => undefined,
  o: { single?: boolean; key?: (...args: A) => string; settle?: (w: W) => Promise<void> } = {},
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
  if (!o.single && !o.key) beforeAll(async () => void (await (open ??= boot("", make, [] as unknown as A))), 120_000);
  return async (...args: A): Promise<W> => {
    const key = o.key?.(...args) ?? "";
    if (open && (await open).key !== key) await close();
    open ??= boot(key, make, args);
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

async function boot<W extends World, A extends unknown[]>(key: string, make: (...args: A) => Promise<W>, args: A): Promise<Open<W>> {
  const world = await make(...args);
  await quiesce(world);
  const pool = world.db.owner.pool;
  const base = Number((await pool.query("select coalesce(max(position), 0) as p from events.log")).rows[0]?.p);
  bases.set(world, base);
  // Every table of the kernel (`core`, the engine's `absurd`) and of each module and source (`mod_*`, `src_*`), but the event log
  // (rewound to its boot position) and its heads (positions only grow, so no consumer's cursor is ever ahead of a new event).
  // Stored generated columns are computed again on insert, so they are left out.
  const { rows } = await pool.query(`select format('%I.%I', n.nspname, c.relname) as t, string_agg(quote_ident(a.attname), ', ' order by a.attnum) as cols
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
    where c.relkind in ('r', 'p') and not c.relispartition
      and not (n.nspname = 'core' and c.relname = any($1))
      and (n.nspname in ('core', 'absurd') or n.nspname like 'mod\\_%' or n.nspname like 'src\\_%')
    group by n.nspname, c.relname order by 1`, [KEPT]);
  const tables = rows.map((r) => ({ t: String(r.t), cols: String(r.cols) }));
  const schema = `snap_${Math.random().toString(36).slice(2, 10)}`;
  await pool.query(`create schema ${schema}`);
  await pool.query(tables.map((x, i) => `create table ${schema}.t${i} as select ${x.cols} from ${x.t}`).join(";\n"));
  // Each table's row count and a digest of its rows, live or in the snapshot (so the baseline is what the restore puts back).
  const digest = (from: (i: number) => string) => async () => new Map((await pool.query(tables.map((x, i) => `select ${i} as i, count(*)::int as n, md5(coalesce(string_agg(md5(r::text), ',' order by md5(r::text)), '')) as d from (select ${x.cols} from ${from(i)}) r`).join(" union all "))).rows.map((r) => [Number(r.i), `${r.n}:${r.d}`] as const));
  const live = digest((i) => tables[i]?.t ?? "");
  const saved = await digest((i) => `${schema}.t${i}`)();
  // Counters go back too (a truncate would restart them): a journey counts its ids from where a fresh world does.
  const seqs: { name: string; last: string; called: boolean }[] = [];
  for (const q of (await pool.query("select format('%I.%I', schemaname, sequencename) as s from pg_sequences where schemaname in ('core', 'absurd') or schemaname like 'mod\\_%' or schemaname like 'src\\_%'")).rows) {
    const v = (await pool.query(`select last_value, is_called from ${String(q.s)}`)).rows[0];
    seqs.push({ name: String(q.s), last: String(v?.last_value), called: Boolean(v?.is_called) });
  }
  // Rows are replaced with the foreign keys and triggers switched off (a restore is not a write the system would see), by row
  // deletes in one transaction, never truncate: a worker still finishing the last test's write must not deadlock on a table lock.
  const put = async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query(tables.map((x, i) => `delete from ${x.t};\ninsert into ${x.t} (${x.cols}) overriding system value select ${x.cols} from ${schema}.t${i}`).join(";\n"));
      await c.query(seqs.map((q) => `select setval('${q.name}', ${q.last}, ${q.called})`).join(";\n"));
      await c.query("delete from events.log where position > $1", [base]);
      await c.query("commit");
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
    // The guard: every table (but the engine's, whose periodic runs start on their own clock) holds what the snapshot did.
    const now = await live();
    const leaked = tables.flatMap((x, i) => (x.t.startsWith("absurd.") || now.get(i) === saved.get(i) ? [] : [{ x, i }]));
    const extra = Number((await pool.query("select count(*) as n from events.log where position > $1", [base])).rows[0]?.n);
    return { leaked, extra, now };
  };
  // A call of a module's worker that was still answering when the last test ended can write once more after the rows are back; the
  // restore is put again (a few times) until the world is exactly its snapshot, and the test that asked fails naming what is left if not.
  const restore = async () => {
    let r = await put();
    for (let n = 0; n < 4 && (r.leaked.length || r.extra); n++) r = await put();
    if (!r.leaked.length && !r.extra) return;
    const named: string[] = [];
    for (const { x, i } of r.leaked.slice(0, 5)) {
      const rest = (await pool.query(`select to_json(r)::text as j from (select ${x.cols} from ${x.t} except select ${x.cols} from ${schema}.t${i}) r limit 3`)).rows.map((q) => String(q.j).slice(0, 200));
      named.push(`${x.t}: ${r.now.get(i)?.split(":")[0]} rows, the snapshot ${saved.get(i)?.split(":")[0]}${rest.length ? `; e.g. ${rest.join(" | ")}` : ""}`);
    }
    throw new Error(`the shared world was not put back exactly (a write landed after the restore): ${named.join("; ")}${r.extra ? `; events.log: ${r.extra} rows after the boot position` : ""}`);
  };
  return { key, world, restore };
}

// Delivers what is still unread (a delivery in flight is not an engine run, so the runs below do not show it), waits out the
// runs that starts, and once more for what those wrote: afterwards nothing of the world's own is moving.
async function quiesce(w: World) {
  const idle = () => until("the engine's runs have ended", async () => (await w.db.owner.pool.query("select 1 from absurd.t_runs where state in ('pending', 'running') limit 1")).rows.length === 0 || undefined, 30_000);
  await idle();
  await w.core?.pass?.();
  await idle();
  await w.core?.pass?.();
  await idle();
}
