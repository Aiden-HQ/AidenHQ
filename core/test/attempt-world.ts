import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../src/kinds/index.ts";
import { chargeChild, reserveEnvelope, type Limits, type ModelAttempt, type SpendRef } from "../src/policy/index.ts";
import type { Store, Tx } from "../src/store/index.ts";
import { withDb } from "./harness.ts";

/** Agent `a`'s task 1 on its work item `w1`, with the live attempt `run` (`run-1`) (fence 1, the owner's authority): the rows spend hangs on. */
export async function seedAttempt(tx: Tx, ws: WorkspaceId, run = "run-1") {
  const agent = AgentId.parse((await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id);
  const task = TaskId.parse(
    (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{"kind":"system"}', 'owner') returning id`, [ws, agent])).rows[0].id,
  );
  await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w1', $2, $3, 0, 1, 'o')", [ws, agent, task]);
  await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $4, $2, $3, 's', 'w1', 'owner', 1)", [ws, agent, task, run]);
  const ref: AttemptRef = { ws, agent, task, attempt: AttemptId.parse(run), fence: 1, authority: "owner" };
  return { agent, task, ref };
}

/** A migrated database with one workspace and `seedAttempt`'s rows, and the spend calls on them: an envelope for `run-1`'s step and a child of one. */
export async function attemptDb() {
  const db = await withDb();
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const { agent, task, ref } = await db.owner
    .tx(async (tx) => {
      await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
      return seedAttempt(tx, ws);
    })
    .catch(async (err: unknown) => {
      await db.drop();
      throw err;
    });
  const owner: Parameters<typeof reserveEnvelope>[1] = { workItem: "w1", attempt: ref };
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
  return { db, ws, q, held, owner, envelope, child, agent, task };
}

/** `seedAttempt`'s rows in a fresh workspace of `store`, as a model step's attempt. No journal: each call runs its step again, as the engine's retry of an unfinished step does. */
export async function modelAttempt(store: Store): Promise<ModelAttempt> {
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const { ref } = await store.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    return seedAttempt(tx, ws, `run-${crypto.randomUUID()}`);
  });
  return { ref, item: "w1", step: (_name, fn) => fn(), effectKey: (name) => `w1:${name}` };
}
