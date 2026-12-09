import { afterEach, expect, test } from "bun:test";
import { AgentId, AttemptId, TaskId, WorkspaceId } from "../../src/kinds/index.ts";
import { cappedTasks, openTaskSpend, reserveEnvelope, settleEstimates, spent, type GenerationLookup, type Limits } from "../../src/policy/index.ts";
import { resumeCapped } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { withDb } from "../harness.ts";

type Db = Awaited<ReturnType<typeof withDb>>;
const dbs: Db[] = [];
let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const d of dbs.splice(0)) await d.drop();
});

async function setup() {
  const db = await withDb();
  dbs.push(db);
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const ids = await db.owner.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    const agent = AgentId.parse((await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id);
    const task = TaskId.parse((await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{"kind":"system"}', 'owner') returning id`, [ws, agent])).rows[0].id);
    await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w1', $2, $3, 0, 1, 'o')", [ws, agent, task]);
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-1', $2, $3, 's', 'w1', 'owner', 1)", [ws, agent, task]);
    return { agent, task };
  });
  const q = async (sql: string, params: unknown[] = []) => (await db.store.pool.query(sql, params)).rows;
  const row = (key: string, status: string, o: { cost?: number; reserved?: number; gen?: string; age?: string; attempt?: boolean; tokens?: object } = {}) =>
    db.owner.tx((tx) =>
      tx.query(
        `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, generation_id, tokens, at)
         values ($1, $2, $3, $3, 1, $4, $5, $6, $7, $8, now() - $9::interval)`,
        [ws, o.attempt === false ? null : "run-1", key, status, o.reserved ?? o.cost ?? 0, o.cost ?? null, o.gen ?? null, o.tokens ? JSON.stringify(o.tokens) : null, o.age ?? "0 seconds"],
      ),
    );
  const spent = async (limit = 5) => Number((await db.store.tx((tx) => openTaskSpend(tx, ws, { now: new Date(), timezone: "UTC", limit })))[0]?.spent ?? 0);
  return { db, ws, q, row, spent, ...ids };
}

const found = (costs: Record<string, number | "absent">): GenerationLookup => async (g) => {
  const c = costs[g];
  return c === undefined ? undefined : c === "absent" ? "absent" : { cost: c };
};

test("an estimate the provider can price settles at its cost, one it never billed at nothing; nothing is invented", async () => {
  const x = await setup();
  await x.row("priced", "estimated", { cost: 1.92, gen: "gen-priced", age: "3 hours" });
  await x.row("never-billed", "estimated", { cost: 2.2, gen: "gen-404", age: "3 hours" });
  await x.row("unnamed-old", "estimated", { cost: 0.4, age: "2 days" });
  await x.row("unnamed-recent", "estimated", { cost: 0.4, age: "2 hours" });
  await x.row("lookup-down-recent", "estimated", { cost: 2.2, gen: "gen-down", age: "2 days" });
  await x.row("lookup-down-old", "estimated", { cost: 2.2, gen: "gen-down2", age: "8 days" });
  await x.row("fresh", "estimated", { cost: 2.2, gen: "gen-fresh-404", age: "5 minutes" });
  await x.row("has-usage", "estimated", { cost: 2.2, gen: "gen-404-2", age: "3 hours", tokens: { input: 10, cached: 0, output: 5 } });
  const lookup = found({ "gen-priced": 0.0057, "gen-404": "absent", "gen-fresh-404": "absent", "gen-404-2": "absent" });
  expect(await settleEstimates(x.db.store, lookup)).toBe(4);
  const by = async () => Object.fromEntries((await x.q("select effect_key, status, cost_usd::float8 as cost, tokens from core.spend order by effect_key")).map((r) => [r.effect_key, r]));
  const rows = await by();
  expect(rows["priced"]).toMatchObject({ status: "interrupted", cost: 0.0057 });
  expect(rows["never-billed"]).toMatchObject({ status: "settled", cost: 0, tokens: { reconciled: expect.stringContaining("no record") } });
  expect(rows["unnamed-old"]).toMatchObject({ status: "settled", cost: 0, tokens: { reconciled: expect.stringContaining("no usage") } });
  expect(rows["lookup-down-old"]).toMatchObject({ status: "settled", cost: 0, tokens: { reconciled: expect.stringContaining("7 days") } });
  // Too young to judge, still unpriceable, or carrying usage: left as they are.
  for (const k of ["unnamed-recent", "lookup-down-recent", "fresh", "has-usage"]) expect(rows[k]).toMatchObject({ status: "estimated" });
  // A second sweep changes nothing.
  expect(await settleEstimates(x.db.store, lookup)).toBe(0);
});

test("a task's cap counts settled spend and running calls, never a stale reservation or an unpriced estimate", async () => {
  const x = await setup();
  const limits: Limits = { dayUsd: 1000, monthUsd: 10000, taskUsd: 20 };
  await x.row("real", "settled", { cost: 3 });
  await x.row("trued-up", "interrupted", { cost: 1 });
  await x.row("unpriced", "estimated", { cost: 19 });
  await x.row("running", "reserved", { reserved: 2 });
  expect(await x.spent()).toBe(6);
  // The attempt ended: its open reservation holds nothing for the task.
  await x.db.owner.tx((tx) => tx.query("update core.attempts set state = 'failed'"));
  expect(await x.spent()).toBe(4);
  // So a later run on the task is not held at its cap by a dead run's reservations, however large.
  await x.row("stale", "reserved", { reserved: 30 });
  await x.db.owner.tx((tx) => tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-2', $2, $3, 's2', 'w1', 'owner', 1)", [x.ws, x.agent, x.task]));
  const attempt = { ws: x.ws, agent: x.agent, task: x.task, attempt: AttemptId.parse("run-2"), fence: 1, authority: "owner" as const };
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, { workItem: "w1", attempt }, "code:a", 5, limits))).toHaveProperty("id");
});

test("the install's day and the board's spend count what a task's cap counts: settled spend and running calls, no stale reservation or unpriced estimate", async () => {
  const x = await setup();
  const limits: Limits = { dayUsd: 50, monthUsd: 500 };
  const day = async () => (await x.db.store.tx((tx) => spent(tx, x.ws, limits))).spentDay;
  await x.row("real", "settled", { cost: 0.06 });
  await x.row("unpriced", "estimated", { cost: 5 });
  await x.row("keyed-running", "reserved", { reserved: 1, attempt: false });
  await x.row("keyed-abandoned", "reserved", { reserved: 4, attempt: false, age: "1 hour" });
  await x.row("running", "reserved", { reserved: 5 });
  expect(await day()).toBeCloseTo(6.06, 5);
  // The attempt ended: its open reservation holds nothing, in the day as in the task.
  await x.db.owner.tx((tx) => tx.query("update core.attempts set state = 'failed'"));
  expect(await day()).toBeCloseTo(1.06, 5);
});

test("a task refused at its cap runs again by itself once what the cap counts falls back under it", async () => {
  const limits: Limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 10 };
  w = await world({ limits });
  const a = await w.agent("a");
  const task = await w.task(a);
  // The task has spent $8 of its $10 and the attempt it asks for needs more than is left.
  w.bodies.set(a, async () => {
    throw new Error("boom");
  });
  await w.settled(task);
  const [run] = await w.attempts(task);
  await w.q("update core.attempts set why = 'Task spend cap reached: test', outcome = '{\"kind\":\"failed\",\"why\":\"Task spend cap reached: test\"}'::jsonb where id = $1", [run?.id]);
  await w.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd) values ($1, $2, 'earlier', 'earlier', 1, 'settled', 8, 8)", [w.ws, run?.id]);
  const deps = { engine: w.core.engine, now: () => new Date(), attests: () => false };
  const l = async () => limits;
  // Counted $8 of $10: not enough room for another step, so it stays.
  expect(await resumeCapped(w.core.store, deps, l)).toBe(0);
  expect((await w.pending(a, task)).failed_rev).not.toBeNull();
  // The refused call said what it needed: $1 spent leaves $9, which a $9.50 call still cannot use.
  await w.q("update core.spend set cost_usd = 1 where effect_key = 'earlier'");
  await w.q("update core.attempts set why = 'Task spend cap reached: test and its next call needs $9.50, so'");
  expect(await resumeCapped(w.core.store, deps, l)).toBe(0);
  await w.q("update core.attempts set why = 'Task spend cap reached: test and its next call needs $2.50, so'");
  expect(await w.core.store.tx((tx) => cappedTasks(tx, w!.ws, { now: new Date(), timezone: "UTC", cap: 10 }))).toEqual([{ agent: a, task }]);
  expect(await resumeCapped(w.core.store, deps, l)).toBe(1);
  expect((await w.pending(a, task)).failed_rev).toBeNull();
  // Once retried it is no longer waiting, so a second pass does nothing.
  expect(await resumeCapped(w.core.store, deps, l)).toBe(0);
});
