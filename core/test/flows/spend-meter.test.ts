import { expect, test } from "bun:test";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import {
  chargeChild,
  closeEnvelope,
  leaveUnpriced,
  releaseChild,
  reserveEnvelope,
  reserveKeyed,
  settleChild,
  settleKeyed,
  readTotals,
  spendMeter,
  spent,
  type Limits,
  type Totals,
} from "../../src/policy/index.ts";
import { withDb } from "../harness.ts";
import { sharedWorld } from "../shared-world.ts";

// The day and month limits compare against the kernel's running total (`spendMeter`): the database's total as of its last
// reconcile, plus what it admitted since. These flows hold the reconcile's reading to the one every row of core.spend gave,
// and the meter to its window: it refreshes, fails open, counts calls in flight and refuses once over.

// The reading before the bins, kept verbatim as the oracle.
const ORACLE = `select coalesce(sum(s.held) filter (where s.at::date = current_date), 0)::text as day, coalesce(sum(s.held), 0)::text as month
  from (select s.at, case when s.status = 'estimated' then 0
    when s.status <> 'reserved' then s.cost_usd
    when a.state = 'running' or (s.attempt_id is null and s.at >= now() - interval '15 minutes')
      or exists (select 1 from core.sandboxes x where x.workspace_id = s.workspace_id and x.envelope = coalesce(s.parent_id, s.id) and x.state not in ('exited', 'collected')) then
        case when s.status <> 'reserved' then s.cost_usd when s.parent_id is not null then s.reserved_usd
        else greatest(0, s.reserved_usd - coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c where c.workspace_id = s.workspace_id and c.parent_id = s.id), 0)) end
    else 0 end as held from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
    union all select i.day::timestamptz, i.usd from core.spend_imported i where i.task_id is null) s where s.at >= date_trunc('month', now())`;

// The meter's clock starts at the database's real time and moves at most 32 minutes on: a zone whose midnight is hours
// away keeps both on one owner-day.
const sameDayZone = () => {
  const hour = new Date().getUTCHours();
  return hour >= 2 && hour < 21 ? "UTC" : "Asia/Tokyo";
};

async function makeWorld() {
  const db = await withDb();
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const ids = await db.owner.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    const agent = AgentId.parse((await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id);
    const task = TaskId.parse(
      (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{"kind":"system"}', 'owner') returning id`, [ws, agent])).rows[0].id,
    );
    await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w1', $2, $3, 0, 1, 'o')", [ws, agent, task]);
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-1', $2, $3, 's', 'w1', 'owner', 1)", [ws, agent, task]);
    return { agent, task };
  });
  const attempt: AttemptRef = { ws, agent: ids.agent, task: ids.task, attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" };
  const sql = (q: string, p: unknown[] = []) => db.owner.pool.query(q, p);
  // Both readings in one transaction in `zone`, so they see the same rows.
  const both = (l: Limits) =>
    db.store.tx(async (tx) => {
      const now = await spent(tx, ws, l);
      const { rows } = await tx.query(ORACLE);
      return { now: [now.spentDay.toFixed(6), now.spentMonth.toFixed(6)], oracle: [Number(rows[0].day).toFixed(6), Number(rows[0].month).toFixed(6)] };
    });
  const keyed = async (key: string, usd: number, l: Limits) => db.store.tx((tx) => reserveKeyed(tx, ws, { key, component: "search", estimateUsd: usd }, l));
  return { db, close: db.drop, ws, attempt, sql, both, keyed };
}
const setup = sharedWorld(makeWorld);

test("the reconcile reads what every row summed, through each way a row moves", async () => {
  const x = await setup();
  const l: Limits = { dayUsd: 1000, monthUsd: 10000, timezone: "Asia/Kolkata" };
  // Keyed calls: one settled at its receipt, one left reserved, one closed at its estimate.
  for (const k of ["k1", "k2", "k3"]) await x.keyed(k, 0.4, l);
  await x.db.store.tx((tx) => settleKeyed(tx, x.ws, "k1", { model: "m", costUsd: 0.37, tokens: {} }));
  await x.sql("update core.spend set status = 'estimated', cost_usd = reserved_usd where effect_key = 'k3'");
  // A sandbox envelope with a live box: children settled, released, left unpriced and still open.
  const env = await x.db.store.tx((tx) => reserveEnvelope(tx, { workItem: "w1", attempt: x.attempt }, "code:a", 5, l));
  if (!("id" in env)) throw new Error(env.why);
  await x.sql("insert into core.sandboxes (workspace_id, id, kind, work_item, spec, envelope, state) values ($1, 'box-1', 'session', 'w1', '{}', $2, 'running')", [x.ws, env.id]);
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
  expect((await x.both(l)).now).toEqual((await x.both(l)).oracle);
  // A receipt that lands after the estimate settles it at the real cost; the envelope then closes, its open child interrupted.
  await settleChild(x.db.store, kids[2]!, { costUsd: 0.6, tokens: {} });
  await x.sql("update core.sandboxes set state = 'exited' where envelope = $1", [env.id]);
  await x.db.store.tx((tx) => closeEnvelope(tx, ref));
  expect((await x.both(l)).now).toEqual((await x.both(l)).oracle);
  // Spend from yesterday (in the owner's zone) and from last month, then retention removing last month's.
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) values ($1, 'y', 's', 'settled', 2.5, now() - interval '1 day'), ($1, 'm', 's', 'interrupted', 7, date_trunc('month', now()) - interval '1 hour')", [x.ws]);
  const r = await x.both(l);
  expect(r.now).toEqual(r.oracle);
  await x.sql("delete from core.spend where workspace_id = $1 and status <> 'reserved' and at < date_trunc('month', now())", [x.ws]);
  expect((await x.both(l)).now).toEqual((await x.both(l)).oracle);
});

test("a timezone change moves past spend into the owner's new day, as the rows did", async () => {
  const x = await setup();
  // 20:00 UTC yesterday is today in Auckland and yesterday in Los Angeles; a 45-minute zone cuts mid-hour.
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) values ($1, 'a', 's', 'settled', 1.25, date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' - interval '4 hours')", [x.ws]);
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) values ($1, 'b', 's', 'settled', 0.5, now() - interval '20 minutes')", [x.ws]);
  for (const timezone of ["Pacific/Auckland", "America/Los_Angeles", "Asia/Kathmandu", "UTC"]) {
    const r = await x.both({ dayUsd: 100, monthUsd: 1000, timezone });
    expect(r.now).toEqual(r.oracle);
  }
});

test("with no owner timezone the windows are UTC, whatever the session's zone", async () => {
  const x = await setup();
  // One settled dollar an hour for a day and a bit: any two zones 25 hours apart cut a different day out of them.
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) select $1, 'utc-' || h, 's', 'settled', 1, now() - h * interval '1 hour' from generate_series(0, 26) h", [x.ws]);
  const read = (session: string) =>
    x.db.store.tx(async (tx) => {
      await tx.query("select set_config('timezone', $1, true)", [session]);
      return readTotals(tx, { dayUsd: 100, monthUsd: 1000 });
    });
  expect(await read("Pacific/Kiritimati")).toEqual(await read("Pacific/Pago_Pago"));
});

test("a warm meter under budget checks a call without a query", async () => {
  const x = await setup();
  const l: Limits = { dayUsd: 1000, monthUsd: 10000, timezone: "Asia/Kolkata", meter: spendMeter(x.db.store, readTotals) };
  await x.db.store.tx((tx) => spent(tx, x.ws, l));
  const n = await x.db.store.tx(async (tx) => {
    let queries = 0;
    const query = tx.query.bind(tx) as (...a: unknown[]) => unknown;
    const own = tx.query;
    (tx as { query: unknown }).query = (...a: unknown[]) => (queries++, query(...a));
    try {
      await spent(tx, x.ws, l);
    } finally {
      tx.query = own;
    }
    return queries;
  });
  expect(n).toBe(0);
});

test("the meter admits on its running total, counts calls in flight and refuses once over", async () => {
  const x = await setup();
  let clock = Date.now();
  const meter = spendMeter(x.db.store, readTotals, { now: () => clock });
  const l: Limits = { dayUsd: 1, monthUsd: 100, timezone: sameDayZone(), meter };
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 's', 'settled', 0.5)", [x.ws]);
  // A reservation in flight counts at once, with no database read.
  expect(await x.keyed("a", 0.3, l)).toMatchObject({ fresh: true });
  expect((await x.db.store.tx((tx) => meter.totals(tx, l))).day).toBeCloseTo(0.8, 6);
  expect(await x.keyed("b", 0.3, l)).toMatchObject({ code: "spend_limit" });
  expect(await x.keyed("c", 0.2, l)).toMatchObject({ fresh: true });
  // At the limit, a cent more is refused.
  expect(await x.keyed("d", 0.01, l)).toMatchObject({ code: "spend_limit" });
  // Spend the meter has not seen (another kernel's, a settle below the estimate) waits for the next reconcile.
  await x.sql("update core.spend set status = 'settled', cost_usd = 0.05 where workspace_id = $1 and effect_key in ('a', 'c')", [x.ws]);
  clock += 60_000;
  await x.db.store.tx((tx) => meter.totals(tx, l));
  await meter.reconcile(l);
  expect((await x.db.store.tx((tx) => meter.totals(tx, l))).day).toBeCloseTo(0.6, 6);
  expect(await x.keyed("e", 0.3, l)).toMatchObject({ fresh: true });
});

test("the total refreshes within 15 minutes, every minute near a limit", async () => {
  const x = await setup();
  let clock = Date.now();
  let reads = 0;
  const meter = spendMeter(x.db.store, async (tx, lim) => ((reads += 1), readTotals(tx, lim)), { now: () => clock });
  const l: Limits = { dayUsd: 10, monthUsd: 100, timezone: sameDayZone(), meter };
  const day = async () => (await x.db.store.tx((tx) => meter.totals(tx, l))).day;
  expect(await day()).toBe(0);
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'x', 's', 'settled', 2)", [x.ws]);
  clock += 14 * 60_000;
  expect(await day()).toBe(0);
  clock += 60_000;
  await day();
  await meter.reconcile(l);
  expect(await day()).toBe(2);
  // Past 80% of a limit it reads again after a minute.
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'y', 's', 'settled', 6.5)", [x.ws]);
  clock += 15 * 60_000;
  await day();
  await meter.reconcile(l);
  expect(await day()).toBe(8.5);
  const before = reads;
  clock += 61_000;
  await day();
  await meter.reconcile(l);
  expect(reads).toBe(before + 1);
});

test("a failed reconcile keeps admitting on the last total and says so", async () => {
  const x = await setup();
  let clock = Date.now();
  let down = false;
  const logged: string[] = [];
  const meter = spendMeter(
    x.db.store,
    async (tx, lim): Promise<Totals> => {
      if (down) throw new Error("database unreachable");
      return readTotals(tx, lim);
    },
    { now: () => clock, log: (msg) => void logged.push(msg) },
  );
  const l: Limits = { dayUsd: 1, monthUsd: 100, timezone: sameDayZone(), meter };
  expect(await x.keyed("a", 0.4, l)).toMatchObject({ fresh: true });
  down = true;
  clock += 16 * 60_000;
  await x.db.store.tx((tx) => meter.totals(tx, l));
  await meter.reconcile(l);
  expect(logged[0]).toContain("reconciling the spend total failed");
  // The last total and what was admitted since still decide: open below the limit, closed at it (the read a refusal tries
  // first fails too, and says so).
  expect(await x.keyed("b", 0.4, l)).toMatchObject({ fresh: true });
  expect(await x.keyed("c", 0.4, l)).toMatchObject({ code: "spend_limit" });
});
