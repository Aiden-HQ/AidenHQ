import { afterEach, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { dueClock } from "../../src/proc/index.ts";
import { engineUpkeep, handler, isEngineControl, startEngine, waitName, type Handler } from "../../src/engine/index.ts";
import { migrate, openStore, type Store } from "../../src/store/index.ts";
import { emptyDb, migrationsDir, withDb } from "../harness.ts";
import { until } from "../until.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function db() {
  const d = await withDb();
  await d.owner.tx((tx) => tx.query("create table public.marks (name text primary key, n int not null); grant all on public.marks to aidenhq_app"));
  cleanups.push(() => d.drop());
  return d;
}
const mark = (s: Store, name: string) =>
  s.tx((tx) => tx.query("insert into public.marks values ($1, 1) on conflict (name) do update set n = marks.n + 1", [name]));
const marks = async (s: Store, name: string) =>
  (await s.tx((tx) => tx.query("select n from public.marks where name = $1", [name]))).rows[0]?.n ?? 0;
const taskState = async (s: Store, id: string) =>
  (await s.tx((tx) => tx.query("select state from absurd.t_runs where task_id = $1", [id]))).rows[0]?.state;
async function engineOn(s: Store, handlers: Record<string, Handler>, o: { tickMs?: number; leaseSeconds?: number } = {}) {
  const { tickMs, ...rest } = o;
  const e = await startEngine(s, () => handlers, { leaseSeconds: 30, retry: { attempts: 3, baseSeconds: 0 }, ...(tickMs ? { clock: dueClock(s.pool, { tickMs, backstopMs: 3_600_000 }) } : {}), ...rest });
  cleanups.push(() => e.close());
  return e.engine;
}
const spec = (kind: string, key: string, input: unknown = {}) => ({ kind, key, input, contract: 1 });

// In-flight runs wait on these exact bytes across an upgrade; the scheduler's retention matches the `<origin key>:` prefix.
test("wait names keep their stored bytes", () => {
  expect(waitName("attempt:t1", "decision", "d1")).toBe("attempt:t1:decision:d1");
  expect(waitName("attempt:t1", "delivery", "w1:escalated")).toBe("attempt:t1:delivery:w1:escalated");
});

test("migration matches Absurd 0.5.1", async () => {
  const d = await emptyDb();
  cleanups.push(() => d.drop());
  await migrate(d.store, migrationsDir);
  expect((await d.store.pool.query("select absurd.get_schema_version() as v")).rows).toEqual([{ v: "0.5.1" }]);
  const app = openStore(d.url);
  cleanups.push(() => app.close());
  const engine = await engineOn(app, { noop: handler({ contract: 1, input: z.object({}), run: async () => "ok" }) });
  const id = await app.tx((tx) => engine.spawn(tx, spec("noop", "noop:1")));
  await until("noop completes", async () => (await taskState(app, id)) === "completed");
  expect((await migrate(d.store, migrationsDir)).applied).toEqual([]);
});

test("spawn joins the caller's transaction", async () => {
  const d = await db();
  const engine = await engineOn(d.store, { count: handler({ contract: 1, input: z.object({}), run: async () => mark(d.store, "ran") }) });
  await d.store
    .tx(async (tx) => {
      await engine.spawn(tx, spec("count", "c:rolled"));
      throw new Error("rollback");
    })
    .catch(() => undefined);
  await d.store.tx((tx) => engine.spawn(tx, spec("count", "c:1")));
  await until("the committed run", async () => (await marks(d.store, "ran")) === 1);
  await Bun.sleep(200);
  expect(await marks(d.store, "ran")).toBe(1);
  expect((await d.store.tx((tx) => tx.query("select count(*)::int as n from absurd.t_runs"))).rows[0].n).toBe(1);
});

test("signal commits with the decision row, and completed steps return their stored result", async () => {
  const d = await db();
  const engine = await engineOn(d.store, {
    wait: handler({
      contract: 1,
      input: z.object({}),
      async run(_i, ctx) {
        await ctx.step("one", () => mark(d.store, "one"));
        await ctx.step("two", () => mark(d.store, "two"));
        if (ctx.attempt === 1) throw new Error("fail once after step two");
        const got = await ctx.waitFor("d1", { kind: "decision", schema: z.object({ ok: z.boolean() }) });
        await ctx.step("after", () => mark(d.store, got === "expired" ? "expired" : "after"));
      },
    }),
  });
  const id = await d.store.tx((tx) => engine.spawn(tx, { ...spec("wait", "w:1"), origKey: "item-1" }));
  await until("parked on the decision", async () => (await taskState(d.store, id)) === "sleeping");
  await d.store
    .tx(async (tx) => {
      await engine.signal(tx, "item-1:decision:d1", { ok: true });
      throw new Error("rollback");
    })
    .catch(() => undefined);
  await Bun.sleep(300);
  expect(await marks(d.store, "after")).toBe(0);
  await d.store.tx((tx) => engine.signal(tx, "item-1:decision:d1", { ok: true }));
  await until("resumed", async () => (await taskState(d.store, id)) === "completed");
  expect([await marks(d.store, "one"), await marks(d.store, "two"), await marks(d.store, "after")]).toEqual([1, 1, 1]);
});

test("wake survives a lost connection", async () => {
  const d = await db();
  const engine = await engineOn(d.store, { count: handler({ contract: 1, input: z.object({ n: z.string() }), run: async (i) => mark(d.store, i.n) }) }, { tickMs: 3_600_000 });
  await d.owner.tx((tx) => tx.query("select pg_terminate_backend(pid) from pg_stat_activity where query ilike 'listen%' and datname = current_database()"));
  await d.store.tx((tx) => engine.spawn(tx, spec("count", "k:1", { n: "while-down" })));
  await until("rescan after reconnect", async () => (await marks(d.store, "while-down")) === 1, 5_000);
  await Promise.all(["a", "b", "c"].map((n) => d.store.tx((tx) => engine.spawn(tx, spec("count", `k:${n}`, { n })))));
  await until("hints drain every run", async () => (await Promise.all(["a", "b", "c"].map((n) => marks(d.store, n)))).every((n) => n === 1));
});

test("a missed hint still runs on the due check", async () => {
  const d = await db();
  await engineOn(d.store, { count: handler({ contract: 1, input: z.object({}), run: async () => mark(d.store, "polled") }) }, { tickMs: 200 });
  await d.store.tx((tx) =>
    tx.query("select absurd.spawn_task('runs', 'count', $1::jsonb, '{}'::jsonb)", [JSON.stringify(spec("count", "silent"))]),
  );
  await until("the due check's claim", async () => (await marks(d.store, "polled")) === 1, 3_000);
});

test("incompatible contract is resolved, never dropped", async () => {
  const d = await db();
  const moved: [string, string][] = [];
  const engine = await engineOn(d.store, {
    job: {
      contract: 1,
      run: async (_i, ctx) => mark(d.store, `ran:${ctx.origKey}`),
      replaced: async (_tx, old, successor) => moved.push([old, successor]) > 0,
    },
  });
  const old = await d.store.tx((tx) => engine.spawn(tx, { kind: "job", key: "job:1", input: {}, contract: 0 }));
  await until("successor ran", async () => (await marks(d.store, "ran:job:1")) === 1);
  const r = await d.store.tx((tx) => tx.query("select completed_payload from absurd.t_runs where task_id = $1", [old]));
  expect(r.rows[0].completed_payload).toMatchObject({ incompatible: true, from: 0 });
  const succ = await d.store.tx((tx) => tx.query("select task_id from absurd.t_runs where params->>'key' = $1", [`job:1:c1:from:${old}`]));
  expect(moved).toEqual([[old, succ.rows[0].task_id]]);
});

test("a rollback to an earlier contract gets a fresh run, never the completed one", async () => {
  const d = await db();
  const ran: string[] = [];
  const moved: [string, string][] = [];
  // The item moves from contract 1 to 2 (that successor completes), then a contract-3 run meets contract-2 code again.
  const engine = await engineOn(d.store, {
    job: {
      contract: 2,
      run: async (_i, ctx) => void ran.push(ctx.origKey),
      replaced: async (_tx, old, successor) => moved.push([old, successor]) > 0,
    },
  });
  const a = await d.store.tx((tx) => engine.spawn(tx, { kind: "job", key: "job:r", input: {}, contract: 1 }));
  await until("the contract-2 successor ran", async () => ran.length === 1);
  const b = await d.store.tx((tx) => engine.spawn(tx, { kind: "job", key: "job:r:c3", input: {}, contract: 3, origKey: "job:r" }));
  await until("the rollback successor ran", async () => ran.length === 2);
  expect(ran).toEqual(["job:r", "job:r"]);
  expect(moved.map(([old]) => old)).toEqual([a, b]);
  expect(new Set(moved.map(([, s]) => s)).size).toBe(2);
});

test("cleanup removes finished runs past the TTL, in batches sized above what arrives, and logs when it falls hours behind", async () => {
  const d = await db();
  expect((await d.owner.pool.query("select cleanup_limit from absurd.queues where queue_name = 'runs'")).rows).toEqual([{ cleanup_limit: 10000 }]);
  const engine = await engineOn(d.store, { noop: handler({ contract: 1, input: z.object({}), run: async () => "ok" }) });
  const ids = await d.store.tx(async (tx) => [await engine.spawn(tx, spec("noop", "noop:old")), await engine.spawn(tx, spec("noop", "noop:old2")), await engine.spawn(tx, spec("noop", "noop:new"))]);
  await until("all complete", async () => (await Promise.all(ids.map((i) => taskState(d.store, i)))).every((s) => s === "completed"));
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const lagLines = () => errors.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("cleanup is"));
    await engineUpkeep(d.store);
    expect(lagLines()).toEqual([]);
    // Two runs finished 20 days ago against a 14-day TTL: six days overdue. A batch of one leaves one of them behind.
    await d.owner.pool.query("update absurd.r_runs r set completed_at = now() - interval '20 days' from absurd.t_runs t where t.task_id = any($1) and r.run_id = t.last_attempt_run", [[ids[0], ids[1]]]);
    await d.owner.pool.query("update absurd.queues set cleanup_limit = 1 where queue_name = 'runs'");
    await engineUpkeep(d.store);
    expect(lagLines()).toEqual([expect.stringContaining("cleanup is 144 h behind")]);
    expect((await Promise.all(ids.map((i) => taskState(d.store, i)))).filter((s) => s === undefined)).toHaveLength(1);
    await d.owner.pool.query("update absurd.queues set cleanup_limit = 10000 where queue_name = 'runs'");
    errors.mockClear();
    await engineUpkeep(d.store);
    expect(lagLines()).toEqual([]);
    expect(await Promise.all(ids.map((i) => taskState(d.store, i)))).toEqual([undefined, undefined, "completed"]);
  } finally {
    errors.mockRestore();
  }
});

// The SDK arms a process-killing timer at twice the lease and re-arms it on every heartbeat or checkpoint, even one that lands
// after the run completed. Work a handler left behind (a deadline race the handler won) must never reach the run again.
// The watchdog is observed as the timers the SDK arms and clears, so nothing here waits on the clock.
test("work that outlives its handler never re-arms the lease watchdog, and a run that heartbeats ends with none armed", async () => {
  const d = await db();
  const lease = 7;
  const armed = new Set<unknown>();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    const h = realSet(fn, ms, ...args);
    if (ms === lease * 2000) armed.add(h);
    return h;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((h?: Parameters<typeof clearTimeout>[0]) => {
    armed.delete(h);
    realClear(h);
  }) as typeof clearTimeout);
  cleanups.push(async () => {
    for (const h of armed) realClear(h as Parameters<typeof clearTimeout>[0]);
    set.mockRestore();
    clear.mockRestore();
  });
  let orphan: Promise<unknown> | undefined;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const engine = await engineOn(
    d.store,
    {
      orphaned: handler({
        contract: 1,
        input: z.object({}),
        async run(_i, ctx) {
          let started!: () => void;
          const running = new Promise<void>((resolve) => (started = resolve));
          orphan = ctx
            .step("late", async () => {
              started();
              await released;
              return "late";
            })
            .catch((err: unknown) => err);
          await running;
          return "returned first";
        },
      }),
      beating: handler({
        contract: 1,
        input: z.object({}),
        async run(_i, ctx) {
          for (let i = 0; i < 3; i++) {
            await ctx.heartbeat();
            await ctx.step(`page:${i}`, async () => i);
          }
          return "done";
        },
      }),
    },
    { leaseSeconds: lease },
  );
  const a = await d.store.tx((tx) => engine.spawn(tx, spec("orphaned", "o:1")));
  const b = await d.store.tx((tx) => engine.spawn(tx, spec("beating", "b:1")));
  await until("both complete", async () => (await taskState(d.store, a)) === "completed" && (await taskState(d.store, b)) === "completed");
  // The orphan's step finishes only after its run completed, as a pass abandoned at its deadline does.
  release();
  expect(isEngineControl(await orphan)).toBe(true);
  // Each execution clears its watchdog as it returns, just after the database shows the run completed.
  await until("no lease watchdog left armed", async () => armed.size === 0, 2_000);
  const late = await d.store.tx((tx) => tx.query("select 1 from absurd.c_runs where task_id = $1 and checkpoint_name like 'late%'", [a]));
  expect(late.rowCount).toBe(0);
  const attempts = await d.store.tx((tx) => tx.query("select attempts from absurd.t_runs where task_id = $1", [b]));
  expect(attempts.rows[0].attempts).toBe(1);
});
