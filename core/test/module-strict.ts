// A module's own database for a test that calls its subscriber directly, and a HostApi that refuses every host call: an event
// handler that reaches outside its own schema fails the test where it made the call.
import type pg from "pg";
import type { HostApi } from "../sdk/src/module.ts";

type TestWorld = { db: { owner: { pool: pg.Pool } } };

/** The module's schema (`mod_<name>`) as `ctx.db`: each query runs with `search_path` set there. */
export function moduleDb(h: TestWorld, module: string): HostApi["db"] {
  const schema = `mod_${module.replaceAll("-", "_")}`;
  const run = (c: pg.PoolClient) => async (sql: string, params: unknown[] = []) => {
    const r = await c.query(sql, params);
    return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount ?? r.rows.length };
  };
  const query: HostApi["db"]["query"] = async (sql, params = []) => {
    const c = await h.db.owner.pool.connect();
    try {
      await c.query("begin");
      await c.query(`set local search_path = ${schema}`);
      const out = await run(c)(sql, params);
      await c.query("commit");
      return out;
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };
  const tx: HostApi["db"]["tx"] = async (fn) => {
    const c = await h.db.owner.pool.connect();
    try {
      await c.query("begin");
      await c.query(`set local search_path = ${schema}`);
      const out = await fn({ query: run(c) });
      await c.query("commit");
      return out;
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };
  return { query, tx };
}

/** A HostApi backed by the module's own schema whose every host call throws and is recorded. */
export function strictModuleApi(h: TestWorld, module: string, deadlineMs = 30_000, o: { ref?: unknown } = {}): { ctx: HostApi; hostCalls: string[] } {
  const hostCalls: string[] = [];
  const refuse = (fn: string) => {
    hostCalls.push(fn);
    return Promise.reject(new Error(`event handler made a host call: ${fn}`));
  };
  const host = ((fn: string) => refuse(fn)) as HostApi["host"];
  const ctx = {
    call: { id: "strict", ...(o.ref === undefined ? {} : { ref: o.ref }), signal: new AbortController().signal, deadline: () => Date.now() + deadlineMs },
    db: moduleDb(h, module),
    events: { append: () => refuse("events.append") },
    http: { fetch: () => refuse("http.fetch") },
    stream: { open: () => refuse("stream.open"), send: () => refuse("stream.send"), close: () => refuse("stream.close") },
    secret: { header: () => refuse("secret.header"), sign: () => refuse("secret.sign") },
    notify: () => refuse("notify"),
    tools: { call: () => refuse("tools.call") },
    services: { call: () => refuse("services.call") },
    host,
  } as unknown as HostApi;
  return { ctx, hostCalls };
}
