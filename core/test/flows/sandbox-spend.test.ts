import { afterEach, expect, test } from "bun:test";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import {
  chargeChild,
  closeEnvelope,
  reconcileSpend,
  releaseChild,
  reserveEnvelope,
  settleChild,
  stampChild,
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

test("envelope children never double-count", async () => {
  const x = await setup();
  const limits = { dayUsd: 10, monthUsd: 1000, taskUsd: 100 };
  const env = await x.envelope(5, limits);
  await settleChild(x.db.store, await x.child(env, 3, limits), { costUsd: 3, tokens: {} });
  await x.child(env, 1, limits);
  // $3 settled, $1 reserved child, $1 of the envelope unused.
  expect(await x.held()).toBe(5);
  const other = (check: string, usd: number) => x.db.store.tx((tx) => reserveEnvelope(tx, { ws: x.ws, check }, "check", usd, limits));
  // An envelope larger than what is left holds what is left: the day's $5.
  expect(await other("chk-1", 5.01)).toMatchObject({ id: expect.any(String) });
  expect(await x.held()).toBe(10);
  // Only $3 of the day is spent: what holds the rest is open reservations, which free as they settle (worth trying again).
  expect(await other("chk-2", 1)).toMatchObject({ kind: "refused", code: "spend_held" });
  // Spend that happened is the limit itself.
  await x.db.owner.pool.query("update core.spend set status = 'settled', cost_usd = reserved_usd where workspace_id = $1 and status = 'reserved' and parent_id is null", [x.ws]);
  expect(await other("chk-3", 1)).toMatchObject({ kind: "refused", code: "spend_limit" });
  // Idempotent per owner and step: a retry of the same item finds the same envelope.
  expect(await x.envelope(5, limits)).toEqual(env);
});

test("a refused launch holds nothing", async () => {
  const x = await setup();
  const limits = { dayUsd: 10, monthUsd: 1000 };
  await expect(
    x.db.store.tx(async (tx) => {
      const r = await reserveEnvelope(tx, x.owner, "code:a", 5, limits);
      expect(r).toMatchObject({ id: expect.any(String) });
      throw new Error("a later check in the launch transaction refused");
    }),
  ).rejects.toThrow("refused");
  expect(await x.q("select * from core.spend")).toEqual([]);
  expect(await x.held()).toBe(0);
});

test("envelope extends until a limit refuses", async () => {
  const x = await setup();
  const task = { dayUsd: 100, monthUsd: 1000, taskUsd: 12 };
  const env = await x.envelope(5, task);
  await settleChild(x.db.store, await x.child(env, 4, task), { costUsd: 4, tokens: {} });
  // Past the envelope: raised by a step, still inside the task's $12.
  await x.child(env, 3, task);
  expect(Number((await x.q("select reserved_usd from core.spend where id = $1", [env.id]))[0].reserved_usd)).toBe(10);
  // A full step would pass the cap, but the call itself fits: only the shortfall is reserved.
  expect(await chargeChild(x.db.store, env, 4, "m", task)).toMatchObject({ id: expect.any(String) });
  expect(Number((await x.q("select reserved_usd from core.spend where id = $1", [env.id]))[0].reserved_usd)).toBe(11);
  expect(await chargeChild(x.db.store, env, 2, "m", task)).toMatchObject({ kind: "refused", code: "task_limit" });

  const y = await setup();
  const day = { dayUsd: 12, monthUsd: 1000, taskUsd: 100 };
  const env2 = await y.envelope(5, day);
  await settleChild(y.db.store, await y.child(env2, 4, day), { costUsd: 4, tokens: {} });
  await y.child(env2, 3, day);
  expect(await chargeChild(y.db.store, env2, 4, "m", day)).toMatchObject({ id: expect.any(String) });
  expect(await chargeChild(y.db.store, env2, 2, "m", day)).toMatchObject({ kind: "refused", code: "spend_limit" });
});

test("closing an envelope settles open children", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000 };
  const env = await x.envelope(5, limits);
  const stamped = await x.child(env, 1, limits);
  await stampChild(x.db.store, stamped, "gen-fake-1");
  const unstamped = await x.child(env, 1, limits);
  const released = await x.child(env, 1, limits);
  await releaseChild(x.db.store, released);
  await x.db.store.tx((tx) => closeEnvelope(tx, env, { trueUp: async (g) => (g === "gen-fake-1" ? 0.7 : undefined) }));
  const rows = new Map((await x.q("select id::text, status, cost_usd::float8 as cost from core.spend")).map((r) => [r.id, r]));
  expect(rows.get(stamped.id)).toMatchObject({ status: "interrupted", cost: 0.7 });
  expect(rows.get(unstamped.id)).toMatchObject({ status: "estimated", cost: 1 });
  expect(rows.get(released.id)).toMatchObject({ status: "settled", cost: 0 });
  expect(rows.get(env.id)).toMatchObject({ status: "settled", cost: 0 });
  expect([...rows.values()].some((r) => r.status === "reserved")).toBe(false);

  // A cost lookup that fails settles at the estimate and never blocks the close.
  const y = await setup();
  const env2 = await y.envelope(5, limits);
  const failing = await y.child(env2, 1, limits);
  await stampChild(y.db.store, failing, "gen-fake-2");
  await y.db.store.tx((tx) => closeEnvelope(tx, env2, { trueUp: async () => Promise.reject(new Error("timeout")) }));
  expect((await y.q("select status, cost_usd::float8 as cost from core.spend where id = $1", [failing.id]))[0]).toMatchObject({ status: "estimated", cost: 1 });
});

test("only the sandbox reconciler settles a live box's spend", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000 };
  const env = await x.envelope(5, limits);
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

test("a stale caller reserves nothing", async () => {
  const x = await setup();
  await x.db.owner.tx((tx) => tx.query("update core.attempts set fence = 2"));
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "code:a", 5, { dayUsd: 10, monthUsd: 100 }))).toMatchObject({ code: "stale_authority" });
  expect(await x.q("select * from core.spend")).toEqual([]);
});

test("a call is checked against today's ledger, wherever its envelope was reserved", async () => {
  const x = await setup();
  const limits = { dayUsd: 10, monthUsd: 1000, taskUsd: 100 };
  const env = await x.envelope(5, limits);
  // The envelope was reserved yesterday; today's budget is already spent elsewhere.
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.spend set day = current_date - 1 where id = $1", [env.id]);
    await tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'other', 'other', 'settled', 10)", [x.ws]);
  });
  expect(await chargeChild(x.db.store, env, 1, "m", limits)).toMatchObject({ code: "spend_limit" });
  expect((await x.q("select 1 from core.spend where parent_id is not null")).length).toBe(0);
});

test("a shortfall is reserved exactly to the cent", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 5.2 };
  const env = await x.envelope(5, limits);
  await settleChild(x.db.store, await x.child(env, 4.9, limits), { costUsd: 4.9, tokens: {} });
  expect(await chargeChild(x.db.store, env, 0.3, "m", limits)).toMatchObject({ id: expect.any(String) });
  expect(Number((await x.q("select reserved_usd from core.spend where id = $1", [env.id]))[0].reserved_usd)).toBe(5.2);
});

test("a standing run's envelope and calls count from its window, not the task's whole life", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 10 };
  // A long-lived chat: its whole $10 cap was spent on earlier days.
  await x.db.owner.tx((tx) =>
    tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, at) values ($1, 'run-1', 'earlier', 'earlier', 1, 'settled', 10, 10, now() - interval '2 days')", [x.ws]),
  );
  const since = new Date(Date.now() - 3600_000);
  // The task's whole-life cap refuses a run with no window; the owner-day window admits it.
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "whole-life", 5, limits))).toMatchObject({ kind: "refused", code: "task_limit" });
  const env = await x.db.store.tx((tx) => reserveEnvelope(tx, { ...x.owner, since }, "standing", 5, limits));
  if (!("id" in env)) throw new Error(env.why);
  const ref = { ws: x.ws, id: env.id };
  // Its calls are checked on the same window, and the day's own spend still caps it.
  await x.child(ref, 4, limits);
  await x.child(ref, 4, limits);
  expect(await chargeChild(x.db.store, ref, 4, "m", limits)).toMatchObject({ kind: "refused", code: "task_limit" });
});

test("a standing run that runs past midnight is charged against the new day's spend", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 10, timezone: "UTC" };
  const env = await x.db.store.tx((tx) => reserveEnvelope(tx, { ...x.owner, since: new Date(Date.now() - 3600_000) }, "standing", 5, limits));
  if (!("id" in env)) throw new Error(env.why);
  const ref = { ws: x.ws, id: env.id };
  // It was reserved on an earlier day, which spent $9.50 of the $10 cap; the day it is charged on has spent none.
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.spend set since = now() - interval '3 days', at = now() - interval '3 days' where id = $1", [env.id]);
    await tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, at) values ($1, 'run-1', 'earlier', 'earlier', 1, 'settled', 9.5, 9.5, now() - interval '2 days')", [x.ws]);
  });
  await x.child(ref, 4, limits);
  await x.child(ref, 4, limits);
  expect(await chargeChild(x.db.store, ref, 4, "m", limits)).toMatchObject({ kind: "refused", code: "task_limit" });
});
