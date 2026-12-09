import { afterAll, afterEach, beforeEach } from "bun:test";
import type pg from "pg";

// One world for a test file, booted by the first test that asks for it and put back to a known state before each later test.
// A world's module worker takes seconds to start, so a file of N tests pays for it once instead of N times. Call it at the top
// level of the test file; `get()` is the world, `reset` brings it back to what the first test saw.
export function sharedWorld<W extends { close(): Promise<void> }>(make: () => Promise<W>, reset: (w: W) => Promise<void> = async () => undefined, o: { single?: boolean } = {}) {
  let world: Promise<W> | undefined;
  let used = false;
  afterAll(async () => {
    await (await world)?.close();
  }, 60_000);
  // A world one test uses is closed with it: every open world holds database connections, and the server's are few.
  afterEach(async () => {
    if (!o.single || !world) return;
    const w = world;
    world = undefined;
    await (await w).close();
  }, 60_000);
  beforeEach(async () => {
    if (!world || !used) return;
    used = false;
    await reset(await world);
  }, 60_000);
  return async (): Promise<W> => {
    world ??= make();
    const w = await world;
    used = true;
    return w;
  };
}

type Pool = Pick<pg.Pool, "query" | "connect">;

// A copy of some tables' rows now, put back later. Rows are replaced with the foreign keys and triggers switched off (a
// restore is not a write the system would see), so only list tables nothing in memory mirrors.
export async function snapshotTables(pool: Pool, tables: string[]) {
  const schema = `snap_${Math.random().toString(36).slice(2, 10)}`;
  await pool.query(`create schema ${schema}`);
  // Stored generated columns are computed again on insert, so they are left out.
  const columns: string[] = [];
  for (const [i, t] of tables.entries()) {
    const { rows } = await pool.query("select string_agg(quote_ident(attname), ', ' order by attnum) as cols from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped and attgenerated = ''", [t]);
    columns.push(String(rows[0]?.cols));
    await pool.query(`create table ${schema}.t${i} as select ${columns[i]} from ${t}`);
  }
  return async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      for (const [i, t] of tables.entries()) {
        await c.query(`delete from ${t}`);
        await c.query(`insert into ${t} (${columns[i]}) overriding system value select ${columns[i]} from ${schema}.t${i}`);
      }
      await c.query("commit");
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };
}

// Every table of a module's database schema, as `snapshotTables` wants them.
export async function moduleTables(pool: Pool, module: string): Promise<string[]> {
  const { rows } = await pool.query("select quote_ident(schemaname) || '.' || quote_ident(tablename) as t from pg_tables where schemaname = $1 order by 1", [`mod_${module}`]);
  return rows.map((r) => String(r.t));
}

// The event log as it stands now, and a way back to it: events a test appended are forgotten, so a later test's events carry
// the idempotent keys it would have had in a fresh world. Consumers have already read what they will read.
export async function eventsMark(pool: Pool) {
  const base = Number((await pool.query("select coalesce(max(position), 0) as p from events.log")).rows[0]?.p);
  return {
    base,
    async rewind() {
      const c = await pool.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await c.query("delete from events.log where position > $1", [base]);
        await c.query("commit");
      } catch (err) {
        await c.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },
  };
}
