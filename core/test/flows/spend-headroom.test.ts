import { afterEach, expect, test } from "bun:test";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import {
  chargeChild,
  reserveEnvelope,
  type EnvelopeOwner,
  type Limits,
  type SpendRef,
} from "../../src/policy/index.ts";
import { withDb } from "../harness.ts";

type Db = Awaited<ReturnType<typeof withDb>>;
const dbs: Db[] = [];
afterEach(async () => {
  for (const d of dbs.splice(0)) await d.drop();
});

async function setup() {
  const db = await withDb();
  dbs.push(db);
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
  const owner: EnvelopeOwner = { workItem: "w1", attempt };
  const q = async (sql: string, params: unknown[] = []) => (await db.store.pool.query(sql, params)).rows;
  const held = async () => Number((await q("select coalesce(sum(usd), 0)::float8 as usd from core.ledger"))[0].usd);
  const envelope = async (usd: number, limits: Limits) => {
    const r = await db.store.tx((tx) => reserveEnvelope(tx, owner, "code:a", usd, limits));
    if (!("id" in r)) throw new Error(r.why);
    return { ws, id: r.id };
  };
  const child = async (env: SpendRef, usd: number, limits: Limits) => {
    const r = await chargeChild(db.store, env, usd, "m", limits);
    if (!("id" in r)) throw new Error(r.code);
    return { ws, id: r.id };
  };
  return { db, ws, q, held, owner, envelope, child, ...ids };
}

test("a task cap under the envelope's size still starts the run, its envelope sized to the cap", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 2 };
  const env = await x.envelope(5, limits);
  expect(Number((await x.q("select reserved_usd from core.spend where id = $1", [env.id]))[0].reserved_usd)).toBe(2);
  await x.child(env, 1.5, limits);
  // Each call is still held to the cap as it is charged.
  expect(await chargeChild(x.db.store, env, 1, "m", limits)).toMatchObject({ kind: "refused", code: "task_limit" });
});

test("a task near its cap starts a run with what is left; one with nothing left is refused", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 20 };
  const spend = (usd: number, key: string) =>
    x.db.owner.tx((tx) => tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd) values ($1, 'run-1', $2, $2, 1, 'settled', $3, $3)", [x.ws, key, usd]));
  await spend(16, "earlier");
  const env = await x.envelope(5, limits);
  expect(Number((await x.q("select reserved_usd from core.spend where id = $1", [env.id]))[0].reserved_usd)).toBe(4);
  await spend(4, "more");
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "code:b", 5, limits))).toMatchObject({ kind: "refused", code: "task_limit" });
});

test("a standing run started on an earlier day counts only today's spend toward its cap", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 10, timezone: "UTC" };
  // The run's window began two days ago; $10 was spent yesterday, inside that window but before today.
  await x.db.owner.tx((tx) =>
    tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, at) values ($1, 'run-1', 'yesterday', 'yesterday', 1, 'settled', 10, 10, date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' - interval '1 hour')", [x.ws]),
  );
  const since = new Date(Date.now() - 2 * 86_400_000);
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, { ...x.owner, since }, "standing", 5, limits))).toMatchObject({ id: expect.any(String) });
});
