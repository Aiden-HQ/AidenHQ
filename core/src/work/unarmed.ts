import { z } from "zod";
import { AgentId, Authority, TaskId, WorkspaceId, type Actor } from "../kinds/index.ts";
import { lowest } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { episodeKey, unarmedSql } from "./unarmed-sql.ts";
import { tellFiler, UNARMED_EVENT, unarmedFiler, type UnarmedWhy } from "./unarmed-event.ts";
import { lockNumbering, saidOn, tellRequester, type W, type WorkDeps } from "./tasks.ts";
import { claimOnce, recordEffect } from "../engine/index.ts";

export { UNARMED_EVENT };

// Work that stays open with nothing armed to move it is a dead end. One predicate (`UNARMED`) decides, whoever asks: the run end and
// a dependency's close (each requests a check in its own transaction; `drain` runs it right after commit) and the hourly safety net
// (every task the predicate finds with no report). One report per episode, under the key a parked failure already uses (`episodeKey`
// of the task's newest work item), so whichever observer comes first reports and the rest find the claim. A filing module's claim is
// released when a new execution of the item starts, so a retried execution that ends unarmed is reported again.

const UNARMED = unarmedSql("$1", "$2", false);

const Candidate = z.object({ task: TaskId, number: z.coerce.number(), agent: AgentId, item: z.string(), gen: z.coerce.number(), parked: z.boolean() });
type Candidate = z.infer<typeof Candidate>;

// Finished-and-idle items, and parked ones (a failure or refusal its run left owed): a parked item is told only to a filing module that
// reads `task.unarmed` (any other route told it when it parked), so both pass the same module-wait check below.
const candidates = async (tx: Pick<Tx, "query">, ws: WorkspaceId, task: TaskId | null): Promise<Candidate[]> => {
  const args = task === null ? [ws] : [ws, task];
  const sql = (parked: boolean) => `select u.*, ${parked} as parked from (${unarmedSql("$1", task === null ? null : "$2", false, parked)}) u`;
  return (await tx.query(`${sql(false)} union all ${sql(true)}`, args)).rows.map((r) => Candidate.parse(r));
};

/** How a parked item ended: the newest attempt on it (`refused` with its code, or `parked` with the failure). */
const parkedWhy = async (w: W, c: Candidate): Promise<{ why: UnarmedWhy; reason?: string }> => {
  const { rows } = await w.tx.query("select state, why from core.attempts where workspace_id = $1 and task_id = $2 and work_item = $3 order by started_at desc limit 1", [w.ws, c.task, c.item]);
  return { why: rows[0]?.state === "refused" ? "refused" : "parked", ...(typeof rows[0]?.why === "string" ? { reason: rows[0].why } : {}) };
};

/**
 * The one report of an unarmed episode, under the item's episode key: the filing module as a `task.unarmed` event (when it reads
 * that event), else whoever asked: the asking agent's input, the settler's task, or, for the owner's own task, nothing pushed (the
 * claim's `owner` result is the "Needs you" line).
 */
async function report(w: W, c: Candidate): Promise<void> {
  const fact = { task: c.task, agent: c.agent, number: c.number, item: c.item, gen: c.gen, ...(c.parked ? await parkedWhy(w, c) : { why: "idle" as const }) };
  const module = await unarmedFiler(w, fact);
  if (c.parked && !module) return;
  if (!(await claimOnce(w, episodeKey(c.item), c.item, "episode"))) return;
  const actor: Actor = { kind: "system" };
  if (module) return tellFiler(w, module, fact);
  // The settler's task is filed here, so the numbering lock comes before the event head (createTask's order).
  await lockNumbering(w.tx, w.ws);
  const earlier = await saidOn(w, c.task);
  const created = z.object({ created_authority: Authority }).parse((await w.tx.query("select created_authority from core.tasks where workspace_id = $1 and id = $2", [w.ws, c.task])).rows[0]);
  // No more than the run that just finished held, whatever the filing and earlier words carried.
  const ran = (await w.tx.query("select authority from core.attempts where workspace_id = $1 and task_id = $2 and agent_id = $3 order by started_at desc limit 1", [w.ws, c.task, c.agent])).rows[0];
  const authority = lowest([created.created_authority, ...earlier.map((e) => e.authority), ...(ran ? [Authority.parse(ran.authority)] : [])]);
  const why = "its run ended with nothing left to carry it on: no reminder, no task or event it waits on, nothing owed";
  const text = `Task #${c.number} stopped moving: ${why}.`;
  const told = await tellRequester(w, c.task, {
    key: episodeKey(c.item),
    item: c.item,
    title: "A delegated task has nothing to move it",
    body: { kind: "child.unarmed", child: c.task, number: c.number, why, ...(earlier.length ? { earlier: earlier.map((e) => e.body) } : {}) },
    notice: { kind: "decision", text },
    by: actor,
    authority,
    noticeDirectOwner: false,
    ownerNever: true,
    answer: true,
  });
  await recordEffect(w, episodeKey(c.item), c.task, { to: told.kind });
}

/**
 * Checks one task (or, with `null`, every task the predicate finds with no report) and reports the unarmed ones, once each. The
 * module-wait question runs between two transactions, never inside one; the second re-reads under the task lock, so a task that
 * got work, a wait or a close in between is left alone. Answers how many were reported.
 */
export async function checkUnarmed(store: Pick<Store, "tx">, deps: WorkDeps, ws: WorkspaceId, task: TaskId | null): Promise<number> {
  const found = await store.tx((tx) => candidates(tx, ws, task));
  let reported = 0;
  for (const c of found) {
    if (deps.waits && (await deps.waits(c.task).catch(() => true))) continue;
    await store.tx(async (tx) => {
      const w: W = { ...deps, tx, ws };
      // The task's lock, then the numbering lock (a child's filing holds it until it commits): the last read sees what is committed.
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ws, c.task]);
      await lockNumbering(tx, ws);
      const again = (await candidates(tx, ws, c.task)).find((x) => x.item === c.item);
      if (!again) return;
      await report(w, again);
      reported++;
    });
  }
  return reported;
}

/** Runs every requested check (right after the transaction that asked), and deletes each request. */
export async function drainUnarmed(store: Store, deps: WorkDeps): Promise<void> {
  // Taken before it is run, so a request made while a check runs stays for the next pass; a check that fails puts its request back and the rest of the batch goes on.
  const rows = await store.pool.query("delete from core.unarmed_checks where (workspace_id, task_id) in (select workspace_id, task_id from core.unarmed_checks limit 200) returning workspace_id, task_id");
  for (const r of rows.rows.map((x) => z.object({ workspace_id: WorkspaceId, task_id: TaskId }).parse(x))) {
    try {
      await checkUnarmed(store, deps, r.workspace_id, r.task_id);
    } catch (err) {
      // Put back for the next pass; the rest of the batch still runs.
      console.error(`unarmed: the check of task ${r.task_id} failed, it runs again`, err);
      await store.pool.query("insert into core.unarmed_checks (workspace_id, task_id) values ($1, $2) on conflict do nothing", [r.workspace_id, r.task_id]);
    }
  }
}

/** The safety net: the tasks the predicate finds with no report, whatever the request path missed (normally none: it reports nothing). */
export async function sweepUnarmed(store: Store, deps: WorkDeps): Promise<number> {
  let n = 0;
  for (const r of (await store.pool.query("select id from core.workspaces")).rows) n += await checkUnarmed(store, deps, WorkspaceId.parse(r.id), null);
  return n;
}
