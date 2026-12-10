import { expect, test } from "bun:test";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import {
  chargeChild,
  closeEnvelope,
  leaveUnpriced,
  recordPlanCost,
  releaseChild,
  reserveEnvelope,
  reserveKeyed,
  settleChild,
  settleKeyed,
  spent,
  type Limits,
} from "../../src/policy/index.ts";
import { withDb } from "../harness.ts";
import { sharedWorld } from "../shared-world.ts";

// The day and month limits read settled spend from `core.spend_bins` and only open reservations row by row. These flows
// hold that reading to the one it replaced: every row of core.spend summed as the limits counted it.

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

test("settled bins and live reservations sum to what every row summed, through each way a row moves", async () => {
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
  // Every bin holds exactly its rows.
  const drift = await x.sql(
    `select count(*)::int as n from (select workspace_id, core.spend_bin(at) as at, sum(cost_usd) as usd from core.spend where status in ('settled', 'interrupted') group by 1, 2) r
     full join core.spend_bins b using (workspace_id, at) where coalesce(r.usd, 0) <> coalesce(b.usd, 0)`,
  );
  expect(drift.rows[0].n).toBe(0);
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

test("a plan cost recorded after the envelope closes never deadlocks a call settling in its bin", async () => {
  const x = await setup();
  const l: Limits = { dayUsd: 1000, monthUsd: 10000, timezone: "UTC" };
  // The exit closes the envelope and then writes the plan cost, while the gateway settles the call that session made: both
  // touch the same bin. The bin must be taken last, after the close has locked the call, or the close waits on the call
  // while holding the bin the settlement waits for.
  await Promise.all(
    Array.from({ length: 8 }, async (_, n) => {
      const env = await x.db.store.tx((tx) => reserveEnvelope(tx, { workItem: "w1", attempt: x.attempt }, `code:${n}`, 1, l));
      if (!("id" in env)) throw new Error(env.why);
      const ref = { ws: x.ws, id: env.id };
      const child = await chargeChild(x.db.store, ref, 0.5, "m", l);
      if (!("id" in child)) throw new Error(child.code);
      await Promise.all([
        settleChild(x.db.store, { ws: x.ws, id: child.id }, { costUsd: 0.4, tokens: {} }),
        x.db.store.tx(async (tx) => {
          await closeEnvelope(tx, ref);
          await recordPlanCost(tx, ref, 0.2, "claude");
        }),
      ]);
    }),
  );
  expect((await x.both(l)).now).toEqual((await x.both(l)).oracle);
});

test("concurrent reservations and settles admit spend exactly up to the limit", async () => {
  const x = await setup();
  // $1.00 a day: four settled cents of history, then 20 racing $0.12 reservations, half settling at once at $0.10. The day is
  // read in a zone whose midnight is hours away, so the race and its checks fall on one budget day.
  const hour = new Date().getUTCHours();
  const l: Limits = { dayUsd: 1, monthUsd: 100, timezone: hour >= 2 && hour < 22 ? "UTC" : "Asia/Tokyo" };
  await x.sql("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 's', 'settled', 0.04)", [x.ws]);
  const out = await Promise.all(
    Array.from({ length: 20 }, async (_, n) => {
      const r = await x.keyed(`race-${n}`, 0.12, l);
      if (!("id" in r)) return r.code;
      if (n % 2 === 0) await x.db.store.tx((tx) => settleKeyed(tx, x.ws, `race-${n}`, { model: "m", costUsd: 0.1, tokens: {} }));
      return "ok";
    }),
  );
  const admitted = out.filter((o) => o === "ok").length;
  expect(out.filter((o) => o !== "ok").every((o) => o === "spend_limit")).toBe(true);
  const r = await x.both(l);
  expect(r.now).toEqual(r.oracle);
  // Whatever order they ran in, the day never passed $1.00, and one more $0.12 would have.
  expect(Number(r.now[0])).toBeLessThanOrEqual(1);
  expect(Number(r.now[0]) + 0.12).toBeGreaterThan(1);
  expect(admitted).toBeGreaterThanOrEqual(8);
  // A reservation for exactly what is left fits; a cent more does not.
  const left = Math.round((1 - Number(r.now[0])) * 100) / 100;
  if (left > 0) {
    expect(await x.keyed("over", left + 0.01, l)).toMatchObject({ code: "spend_limit" });
    expect(await x.keyed("exact", left, l)).toMatchObject({ fresh: true });
  }
});
