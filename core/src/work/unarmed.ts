import { z } from "zod";
import { AgentId, Authority, TaskId, WorkspaceId, type Actor } from "../kinds/index.ts";
import { lowest } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Logged } from "../events/index.ts";
import { episodeKey } from "./attempt.ts";
import { Selector } from "./selector.ts";
import { moduleSelects } from "./subscribe.ts";
import { claimOnce, emit, filerModule, lockNumbering, recordEffect, saidOn, tellRequester, type W, type WorkDeps } from "./tasks.ts";

// Work that stays open with nothing armed to move it is a dead end. One predicate (`UNARMED`) decides, whoever asks: the run end and
// a dependency's close (each requests a check in its own transaction; `drain` runs it right after commit) and the hourly safety net
// (every task the predicate finds with no report). One report per episode, under the key a parked failure already uses (`episodeKey`
// of the task's newest work item), so whichever observer comes first reports and the rest find the claim.

/** The event a module filing the task is told through (core/src/work/subscribe.ts delivers it only to that module). */
export const UNARMED_EVENT = "task.unarmed";

const OPEN = "('open', 'waiting_owner')";
// A dependency (blocker or child) is a reachable exit while it is open, is not itself waiting on this task, and is not held by a disabled agent.
const reachable = (via: string, dep: string) => `${via}.status in ${OPEN} and (${via}.assignee_agent_id is null or ${dep}.enabled)
  and not exists (select 1 from core.task_blockers back where back.workspace_id = t.workspace_id and back.task_id = ${via}.id and back.blocker_id = t.id)`;

/**
 * Open tasks an enabled agent holds whose newest work item finished and that have nothing armed in the core's own rows: no run or owed
 * input, no timed wake, no open fact wait, no reachable blocker or child. Exempt as intentional idle: chats, standing tasks (a
 * subscription's), a task whose newest item was stopped or reassigned (`abandoned`), one that never ran (an empty request), and
 * one waiting on a reply, decision or delivery (`waiting_owner`). `claimed`: those whose episode already has its report, or those that do not.
 * Selects the task, its number, its agent and the newest item (the episode).
 */
export const unarmedSql = (ws: string, task: string | null, claimed: boolean): string => `select t.id as task, t.number, t.assignee_agent_id as agent, li.id as item
  from core.tasks t
  join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id and a.enabled
  join lateral (select i.id, i.state from core.work_items i where i.workspace_id = t.workspace_id and i.agent_id = t.assignee_agent_id and i.task_id = t.id
                order by i.ended_at desc nulls first, i.id desc limit 1) li on li.state = 'done'
  where t.workspace_id = ${ws} and ${task === null ? "true" : `t.id = ${task}`} and t.status = 'open' and t.chat_agent is null and t.merged_into is null
    and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)
    and not exists (select 1 from core.attempts x where x.workspace_id = t.workspace_id and x.task_id = t.id and x.state = 'running')
    and not exists (select 1 from core.pending p where p.workspace_id = t.workspace_id and p.task_id = t.id and p.agent_id = t.assignee_agent_id
                    and (p.live_run is not null or (p.revision > p.acked and (p.failed_rev is null or p.revision > p.failed_rev))))
    and not exists (select 1 from core.wakes k where k.workspace_id = t.workspace_id and k.task_id = t.id)
    and not exists (select 1 from core.fact_waits f where f.workspace_id = t.workspace_id and f.task_id = t.id and f.ended_at is null and f.agent_id = t.assignee_agent_id)
    and not exists (select 1 from core.task_blockers b join core.tasks bt on bt.workspace_id = b.workspace_id and bt.id = b.blocker_id
                    left join core.agents ba on ba.workspace_id = bt.workspace_id and ba.id = bt.assignee_agent_id
                    where b.workspace_id = t.workspace_id and b.task_id = t.id and ${reachable("bt", "ba")})
    and not exists (select 1 from core.tasks c left join core.agents ca on ca.workspace_id = c.workspace_id and ca.id = c.assignee_agent_id
                    where c.workspace_id = t.workspace_id and c.parent_id = t.id and ${reachable("c", "ca")})
    and ${claimed ? "" : "not "}exists (select 1 from core.effects e where e.workspace_id = t.workspace_id and e.effect_key = 'failed:' || li.id)`;
const UNARMED = unarmedSql("$1", "$2", false);

const Candidate = z.object({ task: TaskId, number: z.coerce.number(), agent: AgentId, item: z.string() });
type Candidate = z.infer<typeof Candidate>;

const candidates = async (tx: Pick<Tx, "query">, ws: WorkspaceId, task: TaskId | null): Promise<Candidate[]> =>
  (await tx.query(task === null ? unarmedSql("$1", null, false) : UNARMED, task === null ? [ws] : [ws, task])).rows.map((r) => Candidate.parse(r));

/** Whether an active subscription of `module` selects this event, by the very function delivery uses (an unsubscribed module is no recipient). */
const reads = async (w: W, module: string, event: Logged): Promise<boolean> => {
  const { rows } = await w.tx.query("select filter from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2 and state = 'active'", [w.ws, module]);
  return rows.some((r) => {
    const filter = Selector.safeParse(r.filter);
    return filter.success && moduleSelects(event, filter.data, module) !== undefined;
  });
};

/**
 * The one report of an unarmed episode, under the item's episode key: the filing module as a `task.unarmed` event (when it reads
 * that event), else whoever asked: the asking agent's input, the settler's task, or, for the owner's own task, nothing pushed (the
 * claim's `owner` result is the "Needs you" line).
 */
async function report(w: W, c: Candidate): Promise<void> {
  if (!(await claimOnce(w, episodeKey(c.item), c.item, "episode"))) return;
  const actor: Actor = { kind: "system" };
  const module = await filerModule(w, c.task);
  const body = { module, agent: c.agent, number: c.number, item: c.item };
  if (module && (await reads(w, module, { position: 0n, source: "core", sourceId: `${UNARMED_EVENT}:${c.item}`, kind: UNARMED_EVENT, actor, taskId: c.task, body, at: w.now() }))) {
    await emit(w, UNARMED_EVENT, { task: c.task, actor, body, sourceId: `${UNARMED_EVENT}:${c.item}` });
    await recordEffect(w, episodeKey(c.item), c.task, { to: "module", module });
    return;
  }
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
