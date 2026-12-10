import type pg from "pg";

// Holds a process inside a step at a named seam: the marker says it got there, the advisory lock (held by the test) keeps it there.
export async function inStep(pool: pg.Pool, name: string): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("insert into public.test_markers (name) values ($1)", [`in:${name}`]);
    await c.query("select pg_advisory_lock(hashtext($1))", [`latch:${name}`]);
    await c.query("select pg_advisory_unlock(hashtext($1))", [`latch:${name}`]);
  } finally {
    c.release();
  }
}

// The test's side: hold a latch on its own session until released.
export async function hold(c: pg.Client, name: string): Promise<() => Promise<void>> {
  await c.query("select pg_advisory_lock(hashtext($1))", [`latch:${name}`]);
  return async () => void (await c.query("select pg_advisory_unlock(hashtext($1))", [`latch:${name}`]));
}
// probe: does core-restart pass on main alone
