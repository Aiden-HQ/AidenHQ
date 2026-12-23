import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { AttemptId, TaskId, type WorkspaceId } from "../../src/kinds/index.ts";
import {
  PolicyRefused,
  authorize,
  chargeChild,
  cappedTasks,
  closeEnvelope,
  leaveUnpriced,
  modelStep,
  openTaskSpend,
  readTotals,
  reconcileSpend,
  reserveEnvelope,
  releaseUnstarted,
  recordPolicy,
  OUTSIDE_ROUTE,
  reserveKeyed,
  settle,
  settleEstimates,
  spendMeter,
  stampGeneration,
  type GenerationLookup,
  type Limits,
  type ModelAttempt,
  type SpendRef,
} from "../../src/policy/index.ts";
import { lockSpendPage, openStore, type Store } from "../../src/store/index.ts";
import { fleetCosts, pageSpendLimit, resumeCapped, resumeInstallLimit, retry, spendPageKey, startScheduler } from "../../src/work/index.ts";
import { attemptDb, modelAttempt } from "../attempt-world.ts";
import { boardWorld } from "../board-world.ts";
import { world, type World } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";

// The day and month totals as a limit check reads them: the meter's when the limits carry one.
const spent = async (tx: Parameters<typeof readTotals>[0], l: Limits) => {
  const t = await (l.meter ? l.meter.totals(tx, l) : readTotals(tx, l));
  return { spentDay: t.day, spentMonth: t.month };
};
// A sandbox harness call's row, written as the gateway writes it.
const settleChild = (store: Store, c: SpendRef, r: { costUsd?: number; tokens: object }) => store.tx((tx) => settle(tx, { ...c, child: true }, r));
const releaseChild = (store: Store, c: SpendRef) => store.tx((tx) => releaseUnstarted(tx, { ...c, child: true }));
const stampChild = (store: Store, c: SpendRef, gen: string) => store.tx((tx) => stampGeneration(tx, { ...c, child: true }, gen));

// What counts as spend and what refuses a call: envelopes and their children, the cap windows, the running meter, the
// sweeps that close open rows, and the model step's ledger. One world with agent `a`'s task 1 and its live attempt `run-1`.
const fresh = sharedWorld(async () => {
  const x = await attemptDb();
  return { ...x, close: x.db.drop };
});
type X = Awaited<ReturnType<typeof fresh>>;

const reserved = async (x: X, id: string) => Number((await x.q("select reserved_usd from core.spend where id = $1", [id]))[0].reserved_usd);
const settledRow = (x: X, key: string, usd: number, o: { at?: string; attempt?: string | null; tokens?: object } = {}) =>
  x.db.owner.pool.query(
    "insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, at) values ($1, $2, $3, $3, 1, 'settled', $4, $4, $5::timestamptz)",
    [x.ws, o.attempt === undefined ? "run-1" : o.attempt, key, usd, o.at ?? new Date().toISOString()],
  );
// A row of any status, `age` before now; `attempt: false` is a keyed call with no attempt.
const row = (x: X, key: string, status: string, o: { cost?: number; reserved?: number; gen?: string; age?: string; attempt?: boolean; tokens?: object } = {}) =>
  x.db.owner.pool.query(
    `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, generation_id, tokens, at)
     values ($1, $2, $3, $3, 1, $4, $5, $6, $7, $8, now() - $9::interval)`,
    [x.ws, o.attempt === false ? null : "run-1", key, status, o.reserved ?? o.cost ?? 0, o.cost ?? null, o.gen ?? null, o.tokens ? JSON.stringify(o.tokens) : null, o.age ?? "0 seconds"],
  );

// ---- envelopes and their children

const day = async (x: X, l: Limits) => (await x.db.store.tx((tx) => spent(tx, l))).spentDay;
const check = (x: X, id: string, l: Limits) => x.db.store.tx((tx) => reserveEnvelope(tx, { ws: x.ws, check: id }, "check", l));

test("open runs and calls hold nothing: many at once with little spent are never refused", async () => {
  const x = await fresh();
  const limits = { dayUsd: 10, monthUsd: 1000, taskUsd: 10 };
  const env = await x.envelope(limits);
  for (let i = 0; i < 30; i++) {
    expect(await check(x, `chk-${i}`, limits)).toMatchObject({ id: expect.any(String) });
    await x.child(env, 5, limits);
  }
  expect(await x.held()).toBe(0);
  expect(await day(x, limits)).toBe(0);
  // Idempotent per owner and step: a retry of the same item finds the same envelope.
  expect(await x.envelope(limits)).toEqual(env);
});

// A limit refuses once what is spent has reached it: the calls already in flight settle past it, and nothing new starts.
for (const [name, limits, code] of [
  ["the task's cap", { dayUsd: 100, monthUsd: 1000, taskUsd: 12 }, "task_limit"],
  ["the day's limit", { dayUsd: 12, monthUsd: 1000, taskUsd: 100 }, "spend_limit"],
  ["the month's limit", { dayUsd: 100, monthUsd: 12, taskUsd: 100 }, "spend_limit"],
] as const) {
  test(`spend that reaches ${name} refuses the next call and run`, async () => {
    const x = await fresh();
    const env = await x.envelope(limits);
    const [a, b] = [await x.child(env, 1, limits), await x.child(env, 1, limits)];
    await settleChild(x.db.store, a, { costUsd: 11.99, tokens: {} });
    // A cent left: any call starts, whatever its estimate.
    const c = await x.child(env, 50, limits);
    await settleChild(x.db.store, b, { costUsd: 4, tokens: {} });
    expect(await chargeChild(x.db.store, env, 0.01, "m", limits)).toMatchObject({ kind: "refused", code });
    expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "code:b", limits))).toMatchObject({ kind: "refused", code });
    await settleChild(x.db.store, c, { costUsd: 1, tokens: {} });
    expect(await x.held()).toBeCloseTo(16.99, 9);
  });
}

test("a refused launch leaves no row, and a stale caller opens nothing", async () => {
  const x = await fresh();
  const limits = { dayUsd: 10, monthUsd: 1000 };
  await expect(
    x.db.store.tx(async (tx) => {
      expect(await reserveEnvelope(tx, x.owner, "code:a", limits)).toMatchObject({ id: expect.any(String) });
      throw new Error("a later check in the launch transaction refused");
    }),
  ).rejects.toThrow("refused");
  expect(await x.q("select * from core.spend")).toEqual([]);
  await x.db.owner.pool.query("update core.attempts set fence = 2");
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "code:a", limits))).toMatchObject({ code: "stale_authority" });
  expect(await x.q("select * from core.spend")).toEqual([]);
});

// The settle, release and stamp bodies are shared by every row kind: a write names its row's kind, and the kind decides
// which rows it may touch. Neither kind ever closes an envelope, and a child's write never lands on a call's own row.
test("a by-id spend write never closes an envelope or a row of the other kind", async () => {
  const x = await fresh();
  const limits = { dayUsd: 100, monthUsd: 1000 };
  const env = await x.envelope(limits);
  const check = await x.db.store.tx((tx) => reserveEnvelope(tx, { ws: x.ws, check: "chk-1" }, "check", limits));
  if (!("id" in check)) throw new Error(check.why);
  const kid = await x.child(env, 1, limits);
  await row(x, "call#1", "reserved", { reserved: 1 });
  const call = z.string().parse((await x.q("select id::text as id from core.spend where effect_key = 'call#1'"))[0]?.id);
  const r = { costUsd: 0.5, generationId: "gen-1", tokens: {} };
  for (const id of [env.id, check.id]) {
    for (const child of [true, false]) {
      const target = child ? { ws: x.ws, id, child: true as const } : { ws: x.ws, id };
      await x.db.store.tx(async (tx) => {
        await stampGeneration(tx, target, "gen-1");
        await settle(tx, target, r);
        await releaseUnstarted(tx, target);
      });
    }
  }
  // A child's write on a call's own row, and a call's write on a child, change nothing.
  await settleChild(x.db.store, { ws: x.ws, id: call }, r);
  await x.db.store.tx((tx) => settle(tx, kid, r));
  const rows = new Map((await x.q("select id::text, status, generation_id from core.spend")).map((q) => [q.id, q]));
  for (const id of [env.id, check.id, call, kid.id]) expect(rows.get(id)).toMatchObject({ status: "reserved", generation_id: null });
  // Each kind still settles its own row.
  await settleChild(x.db.store, kid, r);
  await x.db.store.tx((tx) => settle(tx, { ws: x.ws, id: call }, r));
  const after = new Map((await x.q("select id::text, status, cost_usd::float8 as cost from core.spend")).map((q) => [q.id, q]));
  expect(after.get(kid.id)).toMatchObject({ status: "settled", cost: 0.5 });
  expect(after.get(call)).toMatchObject({ status: "settled", cost: 0.5 });
  expect(after.get(env.id)).toMatchObject({ status: "reserved" });
});

test("closing an envelope settles open children; a cost lookup that fails settles at the estimate and never blocks the close", async () => {
  const x = await fresh();
  const limits = { dayUsd: 100, monthUsd: 1000 };
  const env = await x.envelope(limits);
  const stamped = await x.child(env, 1, limits);
  await stampChild(x.db.store, stamped, "gen-fake-1");
  const unstamped = await x.child(env, 1, limits);
  const released = await x.child(env, 1, limits);
  await releaseChild(x.db.store, released);
  const failing = await x.child(env, 1, limits);
  await stampChild(x.db.store, failing, "gen-fake-2");
  await x.db.store.tx((tx) =>
    closeEnvelope(tx, env, { trueUp: async (g) => (g === "gen-fake-1" ? 0.7 : g === "gen-fake-2" ? Promise.reject(new Error("timeout")) : undefined) }),
  );
  const rows = new Map((await x.q("select id::text, status, cost_usd::float8 as cost from core.spend")).map((r) => [r.id, r]));
  expect(rows.get(stamped.id)).toMatchObject({ status: "interrupted", cost: 0.7 });
  expect(rows.get(unstamped.id)).toMatchObject({ status: "estimated", cost: 1 });
  expect(rows.get(released.id)).toMatchObject({ status: "settled", cost: 0 });
  expect(rows.get(failing.id)).toMatchObject({ status: "estimated", cost: 1 });
  expect(rows.get(env.id)).toMatchObject({ status: "settled", cost: 0 });
  expect([...rows.values()].some((r) => r.status === "reserved")).toBe(false);
});

test("only the sandbox reconciler settles a live box's spend", async () => {
  const x = await fresh();
  const limits = { dayUsd: 100, monthUsd: 1000 };
  const env = await x.envelope(limits);
  const call = await x.child(env, 1, limits);
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.attempts set state = 'superseded'");
    await tx.query(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, envelope) values ($1, 'sbx_a', 'session', 'w1', $2, $3, 'running', '{}', $4)",
      [x.ws, x.agent, x.task, env.id],
    );
  });
  // The launching attempt is retired, but the box still bills: the sweep leaves its envelope and calls alone.
  await reconcileSpend(x.db.store);
  expect((await x.q("select status from core.spend where id in ($1, $2)", [env.id, call.id])).map((r) => r.status)).toEqual(["reserved", "reserved"]);
  await x.db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'exited'"));
  await reconcileSpend(x.db.store);
  expect((await x.q("select status from core.spend where status = 'reserved'")).length).toBe(0);
  // The envelope settles at nothing and its call closes at its estimate, which was never priced: neither counts.
  expect(await x.held()).toBe(0);
});

// ---- a standing run's window

test("a standing run's envelope and calls count from its window, not the task's whole life", async () => {
  const x = await fresh();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 10 };
  // A long-lived chat: its whole $10 cap was spent on earlier days.
  await settledRow(x, "earlier", 10, { at: new Date(Date.now() - 2 * 86_400_000).toISOString() });
  const since = new Date(Date.now() - 3600_000);
  // The task's whole-life cap refuses a run with no window; the owner-day window admits it.
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "whole-life", limits))).toMatchObject({ kind: "refused", code: "task_limit" });
  const env = await x.db.store.tx((tx) => reserveEnvelope(tx, { ...x.owner, since }, "standing", limits));
  if (!("id" in env)) throw new Error(env.why);
  const ref = { ws: x.ws, id: env.id };
  // Its calls are checked on the same window.
  await settleChild(x.db.store, await x.child(ref, 4, limits), { costUsd: 10, tokens: {} });
  expect(await chargeChild(x.db.store, ref, 4, "m", limits)).toMatchObject({ kind: "refused", code: "task_limit" });
});

test("a standing run that runs past midnight is charged against the new day's spend", async () => {
  const x = await fresh();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 10, timezone: "UTC" };
  const env = await x.db.store.tx((tx) => reserveEnvelope(tx, { ...x.owner, since: new Date(Date.now() - 3600_000) }, "standing", limits));
  if (!("id" in env)) throw new Error(env.why);
  const ref = { ws: x.ws, id: env.id };
  // It was opened on an earlier day, which spent the whole cap; the day it is charged on has spent none.
  await x.db.owner.pool.query("update core.spend set since = now() - interval '3 days', at = now() - interval '3 days' where id = $1", [env.id]);
  await settledRow(x, "earlier", 10, { at: new Date(Date.now() - 2 * 86_400_000).toISOString() });
  await settleChild(x.db.store, await x.child(ref, 4, limits), { costUsd: 10, tokens: {} });
  expect(await chargeChild(x.db.store, ref, 4, "m", limits)).toMatchObject({ kind: "refused", code: "task_limit" });
});

// ---- what counts as spend

test("the ledger, the limits and a task's cap count money spent only: never an open call or an unpriced estimate", async () => {
  const x = await fresh();
  const limits: Limits = { dayUsd: 50, monthUsd: 500, taskUsd: 20 };
  const task = async () => Number((await x.db.store.tx((tx) => openTaskSpend(tx, x.ws, { now: new Date(), timezone: "UTC", limit: 5 })))[0]?.spent ?? 0);
  await row(x, "real", "settled", { cost: 3 });
  await row(x, "trued-up", "interrupted", { cost: 1 });
  await row(x, "unpriced", "estimated", { cost: 19 });
  await row(x, "running", "reserved", { reserved: 30 });
  await row(x, "keyed-running", "reserved", { reserved: 100, attempt: false });
  expect([await x.held(), await day(x, limits), await task()]).toEqual([4, 4, 4]);
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "code:a", limits))).toHaveProperty("id");
});

test("the Spend page and the costs tool show the same money, with runs open and calls in flight", async () => {
  const b = await boardWorld();
  try {
    const sql = (q: string) => b.db.owner.pool.query(q, [b.ws]);
    await sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'done', 'done', 'settled', 2.7)");
    await sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'cut', 'cut', 'interrupted', 0.3), ($1, 'unpriced', 'unpriced', 'estimated', 7)");
    await sql("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, component) select $1, 'envelope:w' || n, 'code', 1, 'reserved', 5, 'sandbox' from generate_series(1, 9) n");
    await sql("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd) values ($1, 'flying', 'flying', 1, 'reserved', 3)");
    const res = await b.call("GET", "/api/costs", { input: { days: "7" } });
    const shown = z.object({ overview: z.object({ today: z.object({ usd: z.number() }), limits: z.object({ day: z.object({ spent: z.number() }), month: z.object({ spent: z.number() }) }) }) }).parse(res.body).overview;
    const tool = (await b.db.store.tx((tx) => fleetCosts(tx, b.ws, new Date(), 7))).reduce((n, c) => n + c.usd, 0);
    expect([shown.today.usd, shown.limits.day.spent, shown.limits.month.spent, tool]).toEqual([3, 3, 3, 3]);
  } finally {
    await b.close();
  }
});

// The open tasks' ranking cuts a standing task's window at the owner's local midnight, hand-written for days whose
// midnight is skipped (Santiago, 2026-09-06: 24:00 became 01:00) or repeated (Azores, 2026-10-25: 00:00-00:59 twice).
// A row's cost is its own power of two cents, so the sum names which rows counted.
const Ledger = z.object({ series: z.array(z.object({ t: z.string(), usd: z.number() })), overview: z.object({ today: z.object({ usd: z.number() }) }) });
const ZONES: { zone: string; now: string; rows: [string, number][]; today: number; days: Record<string, number>; task?: number }[] = [
  {
    zone: "America/Santiago",
    now: "2026-09-06T12:00:00Z",
    // Local: Sep 4 23:30, Sep 5 00:30, Sep 5 23:30 (the last instant before the jump), Sep 6 01:30, Sep 6 07:00.
    rows: [["2026-09-05T03:30:00Z", 0.01], ["2026-09-05T04:30:00Z", 0.02], ["2026-09-06T03:30:00Z", 0.04], ["2026-09-06T04:30:00Z", 0.08], ["2026-09-06T10:00:00Z", 0.16]],
    today: 0.24,
    days: { "2026-09-04": 0.01, "2026-09-05": 0.06, "2026-09-06": 0.24 },
  },
  {
    zone: "Atlantic/Azores",
    now: "2026-10-25T12:00:00Z",
    // Local: Oct 24 23:30, Oct 25 00:30 (summer time), Oct 25 00:30 again (winter time), Oct 25 09:00.
    rows: [["2026-10-24T23:30:00Z", 0.01], ["2026-10-25T00:30:00Z", 0.02], ["2026-10-25T01:30:00Z", 0.04], ["2026-10-25T10:00:00Z", 0.08]],
    today: 0.14,
    days: { "2026-10-24": 0.01, "2026-10-25": 0.14 },
    // The standing window opens at the later midnight (01:00Z), so the hour before it is left out: pinned as found, not the calendar day's 0.14.
    task: 0.12,
  },
  {
    zone: "Asia/Dubai",
    now: "2026-12-10T12:00:00Z",
    rows: [["2026-12-09T19:30:00Z", 0.01], ["2026-12-09T20:30:00Z", 0.02], ["2026-12-10T10:00:00Z", 0.04]],
    today: 0.06,
    days: { "2026-12-09": 0.01, "2026-12-10": 0.06 },
  },
  {
    zone: "America/New_York",
    now: "2026-12-10T12:00:00Z",
    rows: [["2026-12-10T04:30:00Z", 0.01], ["2026-12-10T05:30:00Z", 0.02], ["2026-12-10T11:00:00Z", 0.04]],
    today: 0.06,
    days: { "2026-12-09": 0.01, "2026-12-10": 0.06 },
  },
];
for (const z of ZONES) {
  test(`a standing task's spend and the costs ledger cut the day at ${z.zone}'s own midnight`, async () => {
    const x = await fresh();
    const now = new Date(z.now);
    await x.db.owner.pool.query("update core.tasks set chat_agent = assignee_agent_id");
    for (const [i, [at, usd]] of z.rows.entries()) await settledRow(x, `edge-${i}`, usd, { at });
    expect(await x.db.store.tx((tx) => openTaskSpend(tx, x.ws, { now, timezone: z.zone, limit: 10 }))).toEqual([{ task: x.task, spent: expect.closeTo(z.task ?? z.today, 9) }]);
    // The Costs page reads the same rows through the Board, cutting its days at the owner's timezone.
    const b = await boardWorld();
    try {
      b.clock.frozenAt = now.getTime();
      expect((await b.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "timezone" }, value: z.zone, base: 0 }] } })).status).toBe(200);
      for (const [i, [at, usd]] of z.rows.entries())
        await b.db.owner.pool.query("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, at) values ($1, $2, $2, 1, 'settled', $3, $3, $4::timestamptz)", [b.ws, `edge-${i}`, usd, at]);
      const res = await b.call("GET", "/api/costs", { input: { from: new Date(now.getTime() - 5 * 86_400_000).toISOString(), to: now.toISOString(), bucket: "day" } });
      expect(res.status).toBe(200);
      const ledger = Ledger.parse(res.body);
      expect(Object.fromEntries(ledger.series.map((s) => [s.t, s.usd]))).toEqual(Object.fromEntries(Object.entries(z.days).map(([d, usd]) => [d, expect.closeTo(usd, 9)])));
      expect(ledger.overview.today.usd).toBeCloseTo(z.today, 9);
    } finally {
      await b.close();
    }
  });
}

test("a plain task's spend adds what was pruned, a standing task's counts only today's, and a done task is not ranked", async () => {
  const x = await fresh();
  const now = new Date("2026-12-10T12:00:00Z");
  const rank = () => x.db.store.tx((tx) => openTaskSpend(tx, x.ws, { now, timezone: "UTC", limit: 10 }));
  await settledRow(x, "live", 0.25, { at: "2026-12-10T08:00:00Z" });
  // Pruned spend is one total per task, and a task with no attempt can hold only that; the install's day totals are no task's.
  await x.db.owner.tx(async (tx) => {
    await tx.query("insert into core.task_spend_pruned (workspace_id, task_id, usd) values ($1, $2, 4.75)", [x.ws, x.task]);
    const t2 = (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 2, 't2', $2, '{"kind":"system"}', 'owner') returning id`, [x.ws, x.agent])).rows[0].id;
    await tx.query("insert into core.task_spend_pruned (workspace_id, task_id, usd) values ($1, $2, 3)", [x.ws, t2]);
    await tx.query("insert into core.spend_days (workspace_id, day, agent_id, usd) values ($1, '2026-12-04', $2, 7)", [x.ws, x.agent]);
  });
  const t2 = (await x.q("select id from core.tasks where number = 2"))[0].id;
  // 0.25 live + 4.75 pruned, ahead of the other task's 3 pruned.
  expect(await rank()).toEqual([{ task: x.task, spent: 5 }, { task: t2, spent: 3 }]);
  // A standing task is read from its own day: the pruned total is from before it.
  await x.db.owner.pool.query("update core.tasks set chat_agent = assignee_agent_id where id = $1", [x.task]);
  expect(await rank()).toEqual([{ task: t2, spent: 3 }, { task: x.task, spent: 0.25 }]);
  await x.db.owner.pool.query("update core.tasks set status = 'done' where id = $1", [x.task]);
  expect(await rank()).toEqual([{ task: t2, spent: 3 }]);
});

test("an attempt's trace shows only the model output it paid for: a retry's output is the retry's", async () => {
  const b = await boardWorld({ attempts: 1 });
  try {
    const agent = await b.agent("a");
    let runs = 0;
    b.bodies.set(agent, async (a) => {
      // The first execution pays for an answer that is no answer (it fails its schema) and fails; the retry's is stored.
      const first = runs++ === 0;
      const value = first ? {} : { text: "retried" };
      await a.model("say", { schema: z.object({ text: z.string().optional() }).refine((v) => v.text !== undefined), estimateUsd: 0.01, call: async () => ({ value, receipt: { model: "m", tokens: { input: 1, output: 1 }, costUsd: 0.01 } }) });
      return {};
    });
    const task = await b.task(agent);
    await b.settled(task);
    await b.tx((x) => retry(x, agent, task, b.owner));
    await b.settled(task, 2);
    const [failed, retried] = (await b.attempts(task)).map((r) => String(r.id));
    const outputs = async (id: string | undefined) => z.object({ outputs: z.array(z.object({ step: z.string() })) }).parse((await b.call("GET", "/api/attempts/:id", { params: { id: id ?? "" } })).body).outputs;
    expect(await outputs(failed)).toEqual([]);
    expect((await outputs(retried)).map((o) => o.step)).toEqual(["say"]);
  } finally {
    await b.close();
  }
});

// ---- the sweeps

const found = (costs: Record<string, number | "absent">): GenerationLookup => async (g) => {
  const c = costs[g];
  return c === undefined ? undefined : c === "absent" ? "absent" : { cost: c };
};

test("an estimate the provider can price settles at its cost, one it never billed at nothing; nothing is invented", async () => {
  const x = await fresh();
  await row(x, "priced", "estimated", { cost: 1.92, gen: "gen-priced", age: "3 hours" });
  await row(x, "never-billed", "estimated", { cost: 2.2, gen: "gen-404", age: "3 hours" });
  await row(x, "unnamed-old", "estimated", { cost: 0.4, age: "2 days" });
  await row(x, "unnamed-recent", "estimated", { cost: 0.4, age: "2 hours" });
  await row(x, "lookup-down-recent", "estimated", { cost: 2.2, gen: "gen-down", age: "2 days" });
  await row(x, "lookup-down-old", "estimated", { cost: 2.2, gen: "gen-down2", age: "8 days" });
  await row(x, "fresh", "estimated", { cost: 2.2, gen: "gen-fresh-404", age: "5 minutes" });
  await row(x, "has-usage", "estimated", { cost: 2.2, gen: "gen-404-2", age: "3 hours", tokens: { input: 10, cached: 0, output: 5 } });
  const lookup = found({ "gen-priced": 0.0057, "gen-404": "absent", "gen-fresh-404": "absent", "gen-404-2": "absent" });
  expect(await settleEstimates(x.db.store, lookup)).toBe(4);
  const rows = Object.fromEntries((await x.q("select effect_key, status, cost_usd::float8 as cost, tokens from core.spend order by effect_key")).map((r) => [r.effect_key, r]));
  expect(rows["priced"]).toMatchObject({ status: "interrupted", cost: 0.0057 });
  expect(rows["never-billed"]).toMatchObject({ status: "settled", cost: 0, tokens: { reconciled: expect.stringContaining("no record"), reconciled_at: expect.any(String) } });
  expect(rows["unnamed-old"]).toMatchObject({ status: "settled", cost: 0, tokens: { reconciled: expect.stringContaining("no usage") } });
  expect(rows["lookup-down-old"]).toMatchObject({ status: "settled", cost: 0, tokens: { reconciled: expect.stringContaining("7 days") } });
  // Too young to judge, still unpriceable, or carrying usage: left as they are.
  for (const k of ["unnamed-recent", "lookup-down-recent", "fresh", "has-usage"]) expect(rows[k]).toMatchObject({ status: "estimated" });
  // A second sweep changes nothing.
  expect(await settleEstimates(x.db.store, lookup)).toBe(0);
});

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

test("a task refused at its cap runs again by itself once what the cap counts falls back under it", async () => {
  const limits: Limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 10 };
  w = await world({ limits });
  const a = await w.agent("a");
  const task = await w.task(a);
  w.bodies.set(a, async () => {
    throw new Error("boom");
  });
  await w.settled(task);
  const [run] = await w.attempts(task);
  await w.q("update core.attempts set why = 'Task spend cap reached: test', outcome = '{\"kind\":\"failed\",\"why\":\"Task spend cap reached: test\"}'::jsonb where id = $1", [run?.id]);
  await w.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd) values ($1, $2, 'earlier', 'earlier', 1, 'settled', 8, 8)", [w.ws, run?.id]);
  const deps = { engine: w.core.engine, now: () => new Date(), attests: () => false };
  const l = async () => limits;
  // At its cap it stays.
  await w.q("update core.spend set cost_usd = 10 where effect_key = 'earlier'");
  expect(await resumeCapped(w.core.store, deps, l)).toBe(0);
  expect((await w.pending(a, task)).failed_rev).not.toBeNull();
  await w.q("update core.spend set cost_usd = 9.99 where effect_key = 'earlier'");
  expect(await w.core.store.tx((tx) => cappedTasks(tx, w!.ws, { now: new Date(), timezone: "UTC", cap: 10 }))).toEqual([{ agent: a, task }]);
  expect(await resumeCapped(w.core.store, deps, l)).toBe(1);
  expect((await w.pending(a, task)).failed_rev).toBeNull();
  // Once retried it is no longer waiting, so a second pass does nothing.
  expect(await resumeCapped(w.core.store, deps, l)).toBe(0);
});

test("tasks refused at the install's spend limit run the same item again once there is room", async () => {
  const limits: Limits = { dayUsd: 0, monthUsd: 1000, taskUsd: 100 };
  const x = await world({ limits });
  w = x;
  const a = await x.agent("a");
  // Hold a retried execution until the sweep has spawned it and the world's limit is raised: the world's limit stays at
  // zero while the sweep runs, so its own background reconcile never sees room to retry ahead of the sweep this test calls.
  const release = Promise.withResolvers<void>();
  x.bodies.set(a, async (ctx) => {
    if (ctx.gen > 0) await release.promise;
    await ctx.model("call", { schema: z.object({}), estimateUsd: 0.01, call: async () => ({ value: {}, receipt: { model: "m", tokens: {}, costUsd: 0.01, call: { outcome: "ok" } } }) });
    return {};
  });
  try {
    const open = await x.task(a, { title: "Open" });
    await x.settled(open);
    // A future slot keeps the world's own real-clock scheduler away.
    const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 3_600_000);
    const sched = z.object({ id: z.string() }).parse((await x.q(
      "insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, $3, '* * * * *', 'UTC', $4) returning id",
      [x.ws, a, JSON.stringify({ title: "Routine" }), at],
    ))[0]);
    const s = startScheduler(x.core.store, { engine: x.core.engine, now: () => at, attests: () => false }, { ticks: false });
    try {
      await until("the scheduled fire is refused", async () => {
        await s.pass();
        const [r] = await x.q(
          `select t.id from core.tasks t join core.attempts x on x.task_id = t.id
           where t.title = 'Routine' and x.state = 'refused' and x.why = 'spend_limit'`,
        );
        return r ? String(r.id) : undefined;
      });
    } finally {
      await s.close();
    }
    const routine = TaskId.parse(z.object({ id: z.string() }).parse((await x.q("select id from core.tasks where title = 'Routine'"))[0]).id);
    await x.settled(routine);
    const snapshot = () => x.q(
      `select t.id as task, (select id from core.work_items wi where wi.task_id = t.id order by wi.id limit 1) as item,
              (select array_agg(a.state order by a.started_at) from core.attempts a where a.task_id = t.id) as states,
              (select count(*)::int from core.attempts a where a.task_id = t.id) as n
       from core.tasks t where t.id = any($1::uuid[]) order by t.id`,
      [[open, routine]],
    );
    const first = await snapshot();
    expect(first.map((r) => r.n)).toEqual([1, 1]);
    const deps = { engine: x.core.engine, now: () => new Date(), attests: () => false };
    // The sweep reads its own limits: the world's limit stays at zero until the retry has been spawned, so the world's
    // background reconcile can never retry ahead of the sweep this test calls.
    const sweep: Limits = { ...limits };
    const l = async () => sweep;
    // While the cap holds, the sweep leaves both parked.
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(0);
    expect((await x.pending(a, open)).failed_rev).not.toBeNull();
    expect((await x.pending(a, routine)).failed_rev).not.toBeNull();
    // With headroom, both are retried on the same task and work item once.
    sweep.dayUsd = 100;
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(2);
    limits.dayUsd = 100;
    release.resolve();
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(0);
    await x.settled(open, 2);
    await x.settled(routine, 2);
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(0);
    const after = await snapshot();
    expect(after.map((r) => r.item)).toEqual(first.map((r) => r.item));
    expect(after.map((r) => r.states)).toEqual([["refused", "done"], ["refused", "done"]]);
    expect(after.map((r) => r.n)).toEqual([2, 2]);
    // The slot was filed once, and neither retry made another task or input.
    expect(await x.q("select count(*)::int as n from core.inputs where key like $1", [`schedule:${sched.id}:%`])).toEqual([{ n: 1 }]);
    expect(await x.q("select count(*)::int as n from core.tasks where title = 'Routine'")).toEqual([{ n: 1 }]);
  } finally {
    release.resolve();
  }
});

test("a retried task refused again at the install limit backs off instead of spinning", async () => {
  const limits: Limits = { dayUsd: 0, monthUsd: 1000, taskUsd: 100 };
  const x = await world({ limits });
  w = x;
  const a = await x.agent("a");
  // Hold a retried execution until the sweep has spawned it and the world's limit is raised: the world's limit stays at
  // zero while the sweep runs, so its own background reconcile never sees room to retry ahead of the sweep this test calls.
  const release = Promise.withResolvers<void>();
  x.bodies.set(a, async (ctx) => {
    if (ctx.gen > 0) await release.promise;
    await ctx.model("call", { schema: z.object({}), estimateUsd: 0.02, call: async () => ({ value: {}, receipt: { model: "m", tokens: {}, costUsd: 0.02, call: { outcome: "ok" } } }) });
    return {};
  });
  try {
    const task = await x.task(a, { title: "Small room" });
    await x.settled(task);
    let now = new Date();
    const deps = { engine: x.core.engine, now: () => now, attests: () => false };
    // The sweep reads its own limits: the world's limit stays at zero until the retry has been spawned, so the world's
    // background reconcile can never retry ahead of the sweep this test calls.
    const sweep: Limits = { ...limits };
    const l = async () => sweep;
    // The sweep finds room, but the run's own limit still refuses the call.
    sweep.dayUsd = 100;
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(1);
    release.resolve();
    await x.settled(task, 2);
    expect((await x.pending(a, task)).failed_rev).not.toBeNull();
    // It waits out a backoff instead of retrying every pass, even with room.
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(0);
    limits.dayUsd = 100;
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(0);
    const ended = new Date(String((await x.q("select ended_at from core.attempts where task_id = $1 order by started_at desc limit 1", [task]))[0]?.ended_at));
    now = new Date(ended.getTime() + 61_000);
    expect(await resumeInstallLimit(x.core.store, deps, l)).toBe(1);
    await x.settled(task, 3);
  } finally {
    release.resolve();
  }
});

test("install spend-limit refusals page once per episode, and again after the cooldown or a limit change", async () => {
  const limits: Limits = { dayUsd: 0, monthUsd: 1000, taskUsd: 100 };
  const x = await world({ limits });
  w = x;
  const a = await x.agent("a");
  x.bodies.set(a, async (ctx) => {
    await ctx.model("call", { schema: z.object({}), estimateUsd: 0.01, call: async () => ({ value: {}, receipt: { model: "m", tokens: {}, costUsd: 0.01, call: { outcome: "ok" } } }) });
    return {};
  });
  const notices = async () => (await x.events("notice.owner")).map((e) => z.object({ subject: z.string().optional(), text: z.string() }).parse(e.body));
  // A burst of refusals in one episode is one owner alert.
  for (let i = 0; i < 3; i++) {
    const task = await x.task(a, { title: `Refused ${i}` });
    await x.settled(task);
  }
  let told = await notices();
  expect(told).toHaveLength(1);
  expect(told[0]?.subject).toMatch(/^spend-limit:/);
  const subject = z.string().parse(told[0]?.subject);
  // A delivery whose outcome is unknown is not a page: the next refusal records a fresh page.
  const first = z.object({ source_id: z.string(), body: z.object({ subject: z.string(), text: z.string() }) }).parse((await x.events("notice.owner"))[0]);
  await x.q("insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject) values ($1, $2, 'alert', $3, $4, 'unknown', $5)", [x.ws, `core:${first.source_id}`, first.body.text, `unknown-${first.source_id}`, first.body.subject]);
  const resent = await x.task(a, { title: "Refused after unknown delivery" });
  await x.settled(resent);
  told = await notices();
  expect(told).toHaveLength(2);
  // Mark the second page delivered so the next check runs against a page in the notice ledger.
  const second = z.object({ source_id: z.string(), body: z.object({ subject: z.string(), text: z.string() }) }).parse((await x.events("notice.owner"))[1]);
  await x.q("insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject) values ($1, $2, 'alert', $3, $4, 'delivered', $5)", [x.ws, `core:${second.source_id}`, second.body.text, `delivered-${second.source_id}`, subject]);
  // A successful model call does not re-arm the alert inside the cooldown.
  limits.dayUsd = 100;
  const ok = await x.task(a, { title: "Success" });
  await x.settled(ok);
  limits.dayUsd = 0;
  const afterSuccess = await x.task(a, { title: "Refused after success" });
  await x.settled(afterSuccess);
  expect(await notices()).toHaveLength(2);
  // After the cooldown, a refusal pages again.
  await x.q("update core.notices set created_at = now() - interval '16 minutes' where workspace_id = $1 and source = $2", [x.ws, `core:${second.source_id}`]);
  await x.q("update events.log set at = now() - interval '16 minutes' where kind = 'notice.owner' and body->>'subject' = $1", [subject]);
  const afterCooldown = await x.task(a, { title: "Refused after cooldown" });
  await x.settled(afterCooldown);
  told = await notices();
  expect(told).toHaveLength(3);
  // A limit change re-arms it immediately, even inside the cooldown.
  await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "spend_day_usd" }, value: 150, base: 0 }], "board");
  const changed = await x.task(a, { title: "Refused after limit change" });
  await x.settled(changed);
  told = await notices();
  expect(told).toHaveLength(4);
  // Further refusals in the now-current episode add nothing.
  const another = await x.task(a, { title: "Another refusal" });
  await x.settled(another);
  expect(await notices()).toHaveLength(4);
});

test("an undelivered spend-limit page does not age out of the cooldown", async () => {
  const limits: Limits = { dayUsd: 0, monthUsd: 1000, taskUsd: 100 };
  const x = await world({ limits });
  w = x;
  const a = await x.agent("a");
  x.bodies.set(a, async (ctx) => {
    await ctx.model("call", { schema: z.object({}), estimateUsd: 0.01, call: async () => ({ value: {}, receipt: { model: "m", tokens: {}, costUsd: 0.01, call: { outcome: "ok" } } }) });
    return {};
  });
  const notices = async () => (await x.events("notice.owner")).map((e) => z.object({ subject: z.string().optional(), text: z.string() }).parse(e.body));
  const first = await x.task(a, { title: "Refused" });
  await x.settled(first);
  const told = await notices();
  expect(told).toHaveLength(1);
  const subject = z.string().parse(told[0]?.subject);
  const event = z.object({ source_id: z.string(), body: z.object({ subject: z.string(), text: z.string() }) }).parse((await x.events("notice.owner"))[0]);
  // The page is queued but undelivered, and more than the cooldown has passed.
  await x.q("insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject, created_at) values ($1, $2, 'alert', $3, $4, 'queued', $5, now() - interval '16 minutes')", [x.ws, `core:${event.source_id}`, event.body.text, `queued-${event.source_id}`, subject]);
  await x.q("update events.log set at = now() - interval '16 minutes' where kind = 'notice.owner' and body->>'subject' = $1", [subject]);
  // While it is still queued, another refusal does not queue a second page.
  const again = await x.task(a, { title: "Refused while the page is queued" });
  await x.settled(again);
  expect(await notices()).toHaveLength(1);
  // Once it is past notify's stale-backlog window, a refusal may queue a fresh page.
  await x.q("update core.notices set created_at = now() - interval '2 hours 1 minute' where workspace_id = $1 and source = $2", [x.ws, `core:${event.source_id}`]);
  const stale = await x.task(a, { title: "Refused after the stale-backlog window" });
  await x.settled(stale);
  expect(await notices()).toHaveLength(2);
});

test("a spend-limit page waiting for notice intake does not age out of the cooldown", async () => {
  const limits: Limits = { dayUsd: 0, monthUsd: 1000, taskUsd: 100 };
  const x = await world({ limits });
  w = x;
  const a = await x.agent("a");
  x.bodies.set(a, async (ctx) => {
    await ctx.model("call", { schema: z.object({}), estimateUsd: 0.01, call: async () => ({ value: {}, receipt: { model: "m", tokens: {}, costUsd: 0.01, call: { outcome: "ok" } } }) });
    return {};
  });
  const notices = async () => (await x.events("notice.owner")).map((e) => z.object({ subject: z.string().optional(), text: z.string() }).parse(e.body));
  const first = await x.task(a, { title: "Refused" });
  await x.settled(first);
  const told = await notices();
  expect(told).toHaveLength(1);
  const subject = z.string().parse(told[0]?.subject);
  // The page event is not yet in the notice ledger, and more than the cooldown has passed.
  await x.q("update events.log set at = now() - interval '16 minutes' where kind = 'notice.owner' and body->>'subject' = $1", [subject]);
  // While intake has not queued it, another refusal does not record a second page.
  const again = await x.task(a, { title: "Refused before notice intake" });
  await x.settled(again);
  expect(await notices()).toHaveLength(1);
});

test("an install spend-limit page serialises on its episode lock", async () => {
  const limits: Limits = { dayUsd: 0, monthUsd: 1000, taskUsd: 100 };
  const x = await world({ limits });
  w = x;
  const a = await x.agent("a");
  x.bodies.set(a, async (ctx) => {
    await ctx.model("call", { schema: z.object({}), estimateUsd: 0.01, call: async () => ({ value: {}, receipt: { model: "m", tokens: {}, costUsd: 0.01, call: { outcome: "ok" } } }) });
    return {};
  });
  const task = await x.task(a, { title: "Refused" });
  await x.settled(task);
  const first = z.object({ source_id: z.string(), body: z.object({ subject: z.string() }) }).parse((await x.events("notice.owner"))[0]);
  // An unknown delivery is not a page: the episode is due one under the next key.
  await x.q("insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject) values ($1, $2, 'alert', 'unknown', $3, 'unknown', $4)", [x.ws, `core:${first.source_id}`, `unknown-${first.source_id}`, first.body.subject]);
  const attempt = AttemptId.parse(z.string().parse((await x.attempts(task))[0]?.id));
  const holder = await x.db.owner.pool.connect();
  try {
    await holder.query("begin");
    await lockSpendPage(holder, spendPageKey(x.ws, first.body.subject));
    const page = x.db.store.tx((tx) => pageSpendLimit(tx, x.ws, { task, agent: a, attempt }));
    await until("the page waits on the episode lock", async () => ((await holder.query("select 1 from pg_locks where not granted and locktype = 'advisory'")).rowCount ?? 0) > 0);
    expect(await x.events("notice.owner")).toHaveLength(1);
    await holder.query("rollback");
    await page;
    expect(await x.events("notice.owner")).toHaveLength(2);
  } finally {
    holder.release();
  }
});

// ---- the meter

// The day and month limits compare against the kernel's total (`spendMeter`): the money spent as of its last read. These
// hold that read to what every row of core.spend settled at, and the meter to its window: it refreshes and fails open.

// The money every row settled at, summed plainly.
const ORACLE = `select coalesce(sum(s.usd) filter (where s.at::date = current_date), 0)::text as day, coalesce(sum(s.usd), 0)::text as month
  from (select at, case when status in ('settled', 'interrupted') then cost_usd else 0 end as usd from core.spend
    union all select day::timestamptz, usd from core.spend_days) s where s.at >= date_trunc('month', now())`;

// The meter's clock starts at the database's real time and moves at most 32 minutes on: a zone whose midnight is hours
// away keeps both on one owner-day.
const sameDayZone = () => {
  const hour = new Date().getUTCHours();
  return hour >= 2 && hour < 21 ? "UTC" : "Asia/Tokyo";
};
const sql = (x: X, q: string, p: unknown[] = []) => x.db.owner.pool.query(q, p);
const keyed = (x: X, key: string, usd: number, l: Limits) => x.db.store.tx((tx) => reserveKeyed(tx, x.ws, { key, component: "search", estimateUsd: usd }, l));
// Both readings in one transaction, so they see the same rows.
const both = (x: X, l: Limits) =>
  x.db.store.tx(async (tx) => {
    const now = await spent(tx, l);
    const { rows } = await tx.query(ORACLE);
    return { now: [now.spentDay.toFixed(6), now.spentMonth.toFixed(6)], oracle: [Number(rows[0].day).toFixed(6), Number(rows[0].month).toFixed(6)] };
  });

test("the reconcile reads what every row summed, through each way a row moves", async () => {
  const x = await fresh();
  const l: Limits = { dayUsd: 1000, monthUsd: 10000, timezone: "Asia/Kolkata" };
  // Keyed calls: one settled at its receipt, one left reserved, one closed at its estimate.
  const k1 = await keyed(x, "k1", 0.4, l);
  for (const k of ["k2", "k3"]) await keyed(x, k, 0.4, l);
  if (!("id" in k1)) throw new Error(k1.why);
  await x.db.store.tx((tx) => settle(tx, { ws: x.ws, id: k1.id }, { model: "m", costUsd: 0.37, tokens: {} }));
  await sql(x, "update core.spend set status = 'estimated', cost_usd = reserved_usd where effect_key = 'k3'");
  // A sandbox envelope with a live box: children settled, released, left unpriced and still open.
  const env = await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "code:a", l));
  if (!("id" in env)) throw new Error(env.why);
  await sql(x, "insert into core.sandboxes (workspace_id, id, kind, work_item, spec, envelope, state) values ($1, 'box-1', 'session', 'w1', '{}', $2, 'running')", [x.ws, env.id]);
  const ref = { ws: x.ws, id: env.id };
  const kids = [];
  for (const usd of [0.5, 0.25, 0.75, 1.1]) {
    const c = await chargeChild(x.db.store, ref, usd, "m", l);
    if (!("id" in c)) throw new Error(c.code);
    kids.push({ ws: x.ws, id: c.id });
  }
  await settleChild(x.db.store, kids[0]!, { costUsd: 0.41, tokens: {} });
  await releaseChild(x.db.store, kids[1]!);
  await leaveUnpriced(x.db.store, kids[2]!);
  expect((await both(x, l)).now).toEqual((await both(x, l)).oracle);
  // A receipt that lands after the estimate settles it at the real cost; the envelope then closes, its open child interrupted.
  await settleChild(x.db.store, kids[2]!, { costUsd: 0.6, tokens: {} });
  await sql(x, "update core.sandboxes set state = 'exited' where envelope = $1", [env.id]);
  await x.db.store.tx((tx) => closeEnvelope(tx, ref));
  expect((await both(x, l)).now).toEqual((await both(x, l)).oracle);
  // Spend from yesterday (in the owner's zone) and from last month, then retention removing last month's.
  await sql(x, "insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) values ($1, 'y', 's', 'settled', 2.5, now() - interval '1 day'), ($1, 'm', 's', 'interrupted', 7, date_trunc('month', now()) - interval '1 hour')", [x.ws]);
  const r = await both(x, l);
  expect(r.now).toEqual(r.oracle);
  await sql(x, "delete from core.spend where workspace_id = $1 and status <> 'reserved' and at < date_trunc('month', now())", [x.ws]);
  expect((await both(x, l)).now).toEqual((await both(x, l)).oracle);
});

test("a timezone change moves past spend into the owner's new day, as the rows did", async () => {
  const x = await fresh();
  // 20:00 UTC yesterday is today in Auckland and yesterday in Los Angeles; a 45-minute zone cuts mid-hour.
  await sql(x, "insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) values ($1, 'a', 's', 'settled', 1.25, date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' - interval '4 hours')", [x.ws]);
  await sql(x, "insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) values ($1, 'b', 's', 'settled', 0.5, now() - interval '20 minutes')", [x.ws]);
  for (const timezone of ["Pacific/Auckland", "America/Los_Angeles", "Asia/Kathmandu", "UTC"]) {
    const r = await both(x, { dayUsd: 100, monthUsd: 1000, timezone });
    expect(r.now).toEqual(r.oracle);
  }
});

test("with no owner timezone the windows are UTC, whatever the session's zone", async () => {
  const x = await fresh();
  // One settled dollar an hour for a day and a bit: any two zones 25 hours apart cut a different day out of them.
  await sql(x, "insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) select $1, 'utc-' || h, 's', 'settled', 1, now() - h * interval '1 hour' from generate_series(0, 26) h", [x.ws]);
  const read = (session: string) =>
    x.db.store.tx(async (tx) => {
      await tx.query("select set_config('timezone', $1, true)", [session]);
      return readTotals(tx, { dayUsd: 100, monthUsd: 1000 });
    });
  expect(await read("Pacific/Kiritimati")).toEqual(await read("Pacific/Pago_Pago"));
});

test("a warm meter under budget checks a call without a query", async () => {
  const x = await fresh();
  const l: Limits = { dayUsd: 1000, monthUsd: 10000, timezone: "Asia/Kolkata", meter: spendMeter(x.db.store, readTotals) };
  await x.db.store.tx((tx) => spent(tx, l));
  const n = await x.db.store.tx(async (tx) => {
    let queries = 0;
    const query = tx.query.bind(tx) as (...a: unknown[]) => unknown;
    const own = tx.query;
    (tx as { query: unknown }).query = (...a: unknown[]) => (queries++, query(...a));
    try {
      await spent(tx, l);
    } finally {
      tx.query = own;
    }
    return queries;
  });
  expect(n).toBe(0);
});

test("the meter reads the money spent again after a minute; a call in flight never counts", async () => {
  const x = await fresh();
  let clock = Date.now();
  let reads = 0;
  const meter = spendMeter(x.db.store, async (tx, lim) => ((reads += 1), readTotals(tx, lim)), { now: () => clock });
  const l: Limits = { dayUsd: 1, monthUsd: 100, timezone: sameDayZone(), meter };
  const total = async () => (await x.db.store.tx((tx) => meter.totals(tx, l))).day;
  expect(await keyed(x, "a", 5, l)).toMatchObject({ fresh: true });
  expect(await keyed(x, "b", 5, l)).toMatchObject({ fresh: true });
  expect(await total()).toBe(0);
  await sql(x, "update core.spend set status = 'settled', cost_usd = 0.6 where workspace_id = $1 and effect_key in ('a', 'b')", [x.ws]);
  clock += 59_000;
  expect(await total()).toBe(0);
  clock += 1_000;
  await total();
  await meter.reconcile(l);
  expect(await total()).toBeCloseTo(1.2, 6);
  expect(await keyed(x, "c", 0.01, l)).toMatchObject({ code: "spend_limit" });
  expect(reads).toBe(2);
});

test("a failed reconcile keeps admitting on the last total and says so", async () => {
  const x = await fresh();
  let clock = Date.now();
  let down = false;
  const logged: string[] = [];
  const meter = spendMeter(
    x.db.store,
    async (tx, lim): ReturnType<typeof readTotals> => {
      if (down) throw new Error("database unreachable");
      return readTotals(tx, lim);
    },
    { now: () => clock, log: (msg) => void logged.push(msg) },
  );
  const l: Limits = { dayUsd: 1, monthUsd: 100, timezone: sameDayZone(), meter };
  expect(await keyed(x, "a", 0.4, l)).toMatchObject({ fresh: true });
  down = true;
  clock += 60_000;
  await x.db.store.tx((tx) => meter.totals(tx, l));
  await meter.reconcile(l);
  expect(logged[0]).toContain("reconciling the spend total failed");
  expect(await keyed(x, "b", 0.4, l)).toMatchObject({ fresh: true });
});

// ---- the model step's ledger

const limits = { dayUsd: 1, monthUsd: 100 };
const Out = z.object({ say: z.string() });
// A journal like the engine's: a completed step returns its stored result, a thrown one is retried.
function journaled(a: ModelAttempt): ModelAttempt {
  const done = new Map<string, unknown>();
  return {
    ...a,
    step: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      if (done.has(name)) return z.custom<T>().parse(done.get(name));
      const v = await fn();
      done.set(name, v);
      return v;
    },
  };
}
const ledger = async (store: Store, ws: WorkspaceId) => (await store.tx((tx) => tx.query("select status, usd::float8 as usd from core.ledger where workspace_id = $1 order by try", [ws]))).rows;
const said = (say: string, costUsd?: number) => async () => ({ value: { say }, receipt: { model: "m", ...(costUsd === undefined ? {} : { costUsd }), tokens: {} } });

test("interrupted model call never leaves phantom spend", async () => {
  const x = await fresh();
  const a = journaled(await modelAttempt(x.db.store));
  let calls = 0;
  const model = modelStep(x.db.store, a, { limits: () => limits });
  const call = async () => {
    calls += 1;
    if (calls === 1) throw new Error("connection reset");
    return said("hi", 0.05)();
  };
  await expect(model("model#1", { schema: Out, estimateUsd: 0.1, call })).rejects.toThrow("connection reset");
  expect(await model("model#1", { schema: Out, estimateUsd: 0.1, call })).toEqual({ say: "hi" });
  expect(await ledger(x.db.store, a.ref.ws)).toEqual([{ status: "estimated", usd: 0 }, { status: "settled", usd: 0.05 }]);
  expect(await model("model#1", { schema: Out, estimateUsd: 0.1, call })).toEqual({ say: "hi" });
  // A fresh journal (a retry of the same work item) replays the stored output: no call, no reservation.
  expect(await modelStep(x.db.store, { ...a, step: journaled(a).step }, { limits: () => limits })("model#1", { schema: Out, estimateUsd: 0.1, call })).toEqual({ say: "hi" });
  expect(calls).toBe(2);
  expect(await ledger(x.db.store, a.ref.ws)).toHaveLength(2);
});

test("only an attempt that holds its task may spend", async () => {
  const x = await fresh();
  const a = await modelAttempt(x.db.store);
  let calls = 0;
  const call = async () => (calls++, said("hi")());
  const stale = modelStep(x.db.store, journaled({ ...a, ref: { ...a.ref, fence: 0 } }), { limits: () => limits });
  await expect(stale("model#1", { schema: Out, estimateUsd: 0.1, call })).rejects.toMatchObject({ code: "stale_authority" });
  await expect(modelStep(x.db.store, journaled(a), { limits: () => limits })("model#1", { schema: Out, estimateUsd: -5, call })).rejects.toThrow("estimate");
  expect(calls).toBe(0);
});

test("the limit is exact to the cent, and an invalid output still pays", async () => {
  const x = await fresh();
  const a = journaled(await modelAttempt(x.db.store));
  await x.db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 0.1)", [a.ref.ws]));
  const model = modelStep(x.db.store, a, { limits: () => ({ dayUsd: 0.3, monthUsd: 100 }) });
  await expect(model("model#1", { schema: z.object({ say: z.string().min(1) }), estimateUsd: 0.2, call: said("", 0.2) })).rejects.toThrow();
  expect((await ledger(x.db.store, a.ref.ws)).filter((r) => r.status === "settled").map((r) => r.usd)).toEqual([0.1, 0.2]);
  await expect(model("model#2", { schema: Out, estimateUsd: 0.01, call: said("hi") })).rejects.toMatchObject({ code: "spend_limit" });
});

test("a spend limit refuses before the call", async () => {
  const x = await fresh();
  const a = journaled(await modelAttempt(x.db.store));
  await x.db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 1)", [a.ref.ws]));
  let calls = 0;
  const call = async () => (calls++, said("hi")());
  await expect(modelStep(x.db.store, a, { limits: () => limits })("model#1", { schema: Out, estimateUsd: 0.1, call })).rejects.toBeInstanceOf(PolicyRefused);
  expect(calls).toBe(0);
  // The same limit refuses a tool call.
  await x.db.store.tx((tx) => tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [a.ref.ws]));
  await x.db.store.tx((tx) => tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [a.ref.ws, a.ref.agent]));
  expect(await x.db.store.tx((tx) => authorize(tx, a.ref, { connection: "chat", tool: "send" }, { dayUsd: 1, monthUsd: 100 }))).toMatchObject({ code: "spend_limit" });
});

test("calls in flight when the limit is reached settle past it, and the next is refused (ADR 0032)", async () => {
  const x = await fresh();
  const a = openStore(x.db.url);
  const b = openStore(x.db.url);
  try {
    const attempt = await modelAttempt(x.db.store);
    await x.db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 0.7)", [attempt.ref.ws]));
    let calls = 0;
    let open = () => {};
    const barrier = new Promise<void>((r) => (open = r));
    const race = (store: Store, name: string) =>
      barrier.then(() =>
        modelStep(store, journaled(attempt), { limits: () => limits })(name, {
          schema: Out,
          estimateUsd: 0.2,
          call: async () => (calls++, said(name, 0.2)()),
        }),
      );
    const both = Promise.allSettled([race(a, "model#a"), race(b, "model#b")]);
    open();
    const out = await both;
    expect([calls, out.map((o) => o.status)]).toEqual([2, ["fulfilled", "fulfilled"]]);
    const total = (await ledger(x.db.store, attempt.ref.ws)).reduce((s, r) => s + z.number().parse(r.usd), 0);
    expect(total).toBeCloseTo(1.1, 9);
    await expect(race(a, "model#c")).rejects.toBeInstanceOf(PolicyRefused);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test("an outsider's calls are refused once their share is spent", async () => {
  const x = await fresh();
  const limits: Limits = { dayUsd: 100, monthUsd: 1000 };
  const principal = { subject: { issuer: "slack:T1", id: "U1" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null };
  const p = await x.db.store.tx((tx) =>
    recordPolicy(tx, x.ws, { kind: "background", provenance: "filing", principal, agent: x.agent, offer: null, uses: [], gate: "none", context: "conversation", conversation: null, budget: { sender: "slack:T1:U1", conversation: null } }),
  );
  await x.q("update core.attempts set policy_id = $2 where workspace_id = $1", [x.ws, p.id]);
  // The share is 20% of the default $50 day: $10, of which $8.90 is spent.
  await x.q("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, policy_id) values ($1, 'o', 'o', 1, 'settled', 8.9, 8.9, $2)", [x.ws, p.id]);
  const env = await x.envelope(limits);
  await settleChild(x.db.store, await x.child(env, 5, limits), { costUsd: 1.1, tokens: {} });
  expect(await chargeChild(x.db.store, env, 0.1, "m", limits)).toMatchObject({ kind: "refused", code: "request_limit" });
});

test("a call for someone else before their policy exists (admission's routing step) is refused once the outsider share is used", async () => {
  const x = await fresh();
  const limits: Limits = { dayUsd: 100, monthUsd: 1000 };
  const principal = { subject: { issuer: "slack:T1", id: "U1" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null };
  const p = await x.db.store.tx((tx) =>
    recordPolicy(tx, x.ws, { kind: "background", provenance: "filing", principal, agent: x.agent, offer: null, uses: [], gate: "none", context: "conversation", conversation: null, budget: { sender: "slack:T1:U1", conversation: null } }),
  );
  // The share is 20% of the default $50 day: $10, of which $9.95 is spent.
  await x.q("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, policy_id) values ($1, 'o', 'o', 1, 'settled', 9.95, 9.95, $2)", [x.ws, p.id]);
  const route = (key: string, usd: number) => x.db.store.tx((tx) => reserveKeyed(tx, x.ws, { key, component: OUTSIDE_ROUTE, estimateUsd: usd, outside: true }, limits));
  const first = await route("route:a", 0.1);
  if (!("id" in first)) throw new Error(first.why);
  // Spent with no policy, it still counts toward the share: the next one is refused.
  await x.db.store.tx((tx) => settle(tx, { ws: x.ws, id: first.id }, { model: "m", costUsd: 0.1, tokens: {} }));
  expect(await route("route:b", 0.04)).toMatchObject({ kind: "refused", code: "request_limit" });
  // The owner's own keyed calls are not held to the share.
  expect("id" in (await keyed(x, "search:a", 0.1, limits))).toBe(true);
});
