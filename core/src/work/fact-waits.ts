import { z } from "zod";
import { claimOnce } from "../engine/index.ts";
import { NEVER_RUNS } from "../schedule/index.ts";
import { AgentId, AttemptId, Authority, OPEN_TASK, TaskId, WorkspaceId, WriteId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { scopeOf } from "../policy/index.ts";
import type { TaskWaits } from "../writes/index.ts";
import { requesterOf } from "./requester.ts";
import { tellUnresolved } from "./write-unresolved.ts";
import { applyTask, authorityFor, close, createTask, enqueue, notice, tellRequester, waitOn, WaitOnRow, type W, type WorkDeps } from "./tasks.ts";

// A task waits on a fact its source will report: a module's (a deploy built, a build finished) or the write record's (a write's
// delivery proven). The row names the waiting task, the source, a correlation key and, once ended, the outcome. The source ends it
// with `endFactWaits`; each open row ends once and wakes its task's agent once, in the caller's transaction. A task that closed
// meanwhile just has its row ended; a reassignment moves the wait to the new agent (`handOver`).

/**
 * Arms the wait (again after it ended: a PR reopened, a deploy asked again; or when the task changed hands since it was armed, the new holder's wait replaces the old one); false when this task's current agent already holds it open. The
 * task's assignee and the recipe scope of the arming run (`item`) are kept, so the end wakes the same agent inside the same scope.
 * A Stop of that item detaches the wait (`stop`): its end is then held news, never a run. `authority`: the arming run's own, which
 * the wake then carries (a wait that lets the same work go on); without it the wake is external, as news from outside.
 */
export async function armFactWait(w: W, task: TaskId, o: { source: string; key: string; label: string; item?: string; authority?: Authority }): Promise<boolean> {
  const held = await w.tx.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [w.ws, task]);
  const tools = o.item ? await scopeOf(w.tx, w.ws, o.item) : null;
  const r = await w.tx.query(
    `insert into core.fact_waits (workspace_id, task_id, source, key, label, agent_id, tools, item, authority) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (workspace_id, task_id, source, key) do update set ended_at = null, outcome = null, armed_at = now(), label = excluded.label, agent_id = excluded.agent_id, tools = excluded.tools, item = excluded.item, authority = excluded.authority
       where core.fact_waits.ended_at is not null or core.fact_waits.agent_id is distinct from excluded.agent_id`,
    [w.ws, task, o.source, o.key, o.label.slice(0, 200), held.rows[0]?.assignee_agent_id ?? null, tools, o.item ?? null, o.authority ?? null],
  );
  return (r.rowCount ?? 0) > 0;
}

/** The facts the source reported: ends every open wait on `key`, waking each task's agent once. Answers how many ended. */
export async function endFactWaits(w: W, o: { source: string; key: string; outcome: string }): Promise<number> {
  const open = await w.tx.query("select task_id, armed_at::text as armed from core.fact_waits where workspace_id = $1 and source = $2 and key = $3 and ended_at is null order by task_id", [w.ws, o.source, o.key]);
  const tasks = open.rows.map((r) => TaskId.parse(r.task_id));
  const occurrence = new Map(open.rows.map((r) => [String(r.task_id), r.armed]));
  // Every task lock first, in id order: an enqueue takes the event head, which a close holds while it takes its task's lock.
  const state = new Map<string, { agent: string | null; status: string }>();
  for (const task of tasks) {
    const t = (await w.tx.query("select assignee_agent_id, status from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task])).rows[0];
    state.set(task, { agent: z.string().nullable().parse(t?.assignee_agent_id ?? null), status: z.string().parse(t?.status ?? "cancelled") });
  }
  let ended = 0;
  for (const task of tasks) {
    // Ended under the lock, so a second end finds nothing open; one occurrence, one wake.
    const done = await w.tx.query(
      "update core.fact_waits set ended_at = now(), outcome = $5 where workspace_id = $1 and task_id = $2 and source = $3 and key = $4 and ended_at is null and armed_at::text = $6 returning label, armed_at, agent_id, tools, authority",
      [w.ws, task, o.source, o.key, o.outcome, occurrence.get(task)],
    );
    if (!done.rowCount) continue;
    ended++;
    const t = state.get(task);
    // A closed task has nobody this fact is news to.
    if (!t?.agent || t.status === "done" || t.status === "cancelled") continue;
    // A wait whose run was stopped (or that another agent armed) is news for the next run, never a run of its own: it is held.
    const stopped = t.agent !== done.rows[0]?.agent_id;
    const armed = z.date().parse(done.rows[0]?.armed_at);
    await enqueue(w, {
      agent: AgentId.parse(t.agent),
      task,
      key: `wait:${o.source}:${o.key}:${armed.toISOString()}`,
      ...(stopped ? { due: NEVER_RUNS } : {}),
      ...(done.rows[0]?.tools ? { tools: z.array(z.string()).parse(done.rows[0].tools) } : {}),
      input: { sender: { kind: "system" }, authority: Authority.nullable().parse(done.rows[0]?.authority ?? null) ?? "external", body: { kind: "wait.ended", source: o.source, key: o.key, label: z.string().parse(done.rows[0]?.label), outcome: o.outcome, ...(stopped ? { stopped: true } : {}) } },
    });
  }
  return ended;
}

const Ended = z.object({ decision: z.enum(["approve", "reject", "expired"]).optional() });

/** What the write record calls on the task lifecycle: a decision or delivery wait is A2 on the run and a task wait, its end A3; and the typed fact waits above. */
export function taskWaits(deps: WorkDeps): TaskWaits {
  const at = (tx: Tx, ws: WorkspaceId): W => ({ ...deps, tx, ws });
  return {
    async wait(tx, ws, task, on) {
      await tx.query("update core.attempts set waiting = $3 where workspace_id = $1 and id = $2 and state = 'running'", [ws, on.run, JSON.stringify({ kind: on.kind, name: on.wait })]);
      await waitOn(at(tx, ws), task, on);
    },
    async resumed(tx, ws, task, wait, payload, by) {
      const { rows } = await tx.query("select waiting_on from core.tasks where workspace_id = $1 and id = $2", [ws, task]);
      const on = WaitOnRow.nullable().parse(rows[0]?.waiting_on ?? null);
      if (!on || on.wait !== wait || on.kind === "reply") return;
      const w = at(tx, ws);
      if (on.run !== undefined) await tx.query("update core.attempts set waiting = null where workspace_id = $1 and id = $2 and state = 'running'", [ws, on.run]);
      if (on.kind === "delivery") {
        await applyTask(w, task, { kind: "delivery_resolved", payload }, by);
        return;
      }
      const ended = Ended.parse(payload);
      // A detached wait's end is new input for the self-task's agent: the owner's word on the write it holds.
      const detached = on.run === undefined && by ? { sender: by, authority: await authorityFor(w, by), body: { kind: "decision.made", write: on.write, decision: ended.decision } } : undefined;
      await applyTask(w, task, { kind: "decided", payload, ...(detached ? { detached } : {}) }, by);
    },
    async hold(tx, ws, task, wait) {
      await waitOn(at(tx, ws), task, wait);
    },
    // A self-task under `parent`, already waiting on the owner for a write made elsewhere; once per effect key.
    async detach(tx, ws, o) {
      const id = await createTask(at(tx, ws), { title: o.title, ...(o.body === undefined ? {} : { body: o.body }), assignee: { agent: o.agent }, parent: o.parent, by: o.by, authority: o.authority, effect: { key: o.effectKey, item: o.item }, waiting: o.wait });
      const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ws, id]);
      return { task: id, number: z.coerce.number().parse(rows[0]?.number) };
    },
    async report(tx, ws, task, o) {
      await notice(at(tx, ws), task, { body: o.body, by: o.by, effectKey: o.key, item: o.key });
    },
    async writeFailed(tx, ws, write, o) {
      const w = at(tx, ws);
      const { rows } = await tx.query(
        `select t.id as task, t.number, w.connection, w.tool, w.authority, w.policy_id is not null as bound, g.name as agent, a.work_item, w.attempt_id as attempt, a.id as attempt_row,
           a.state is distinct from 'running' as ended, case when ${OPEN_TASK("t")} then t.assignee_agent_id end as holder
         from core.writes w
         join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
         left join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
         left join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.attempt_id
         where w.workspace_id = $1 and w.id = $2 and w.task_id is not null`,
        [ws, write],
      );
      if (!rows[0]) return;
      const r = z.object({ task: TaskId, number: z.coerce.number(), connection: z.string(), tool: z.string(), authority: Authority, bound: z.boolean(), agent: z.string().nullable(), work_item: z.string().nullable(), attempt: AttemptId.nullable(), attempt_row: AttemptId.nullable(), ended: z.boolean(), holder: AgentId.nullable() }).parse(rows[0]);
      const key = r.attempt ? `write-failed:${r.task}:${r.attempt}` : `write-failed:${write}`;
      // The attempt row outlives unresolved writes, so this route-independent claim survives a late proof and a changed requester.
      const claimed =
        r.attempt_row === null
          ? await claimOnce(w, key, `write:${write}`, "write_failed")
          : ((await tx.query("update core.attempts set write_failure_notified = true where workspace_id = $1 and id = $2 and not write_failure_notified returning id", [ws, r.attempt_row])).rowCount ?? 0) > 0;
      if (!claimed) return;
      const tool = `${r.connection}.${r.tool}`;
      const agent = r.agent ?? "its agent";
      // A request policy withholds a vendor's words from everyone downstream of its run (`releaseResult`).
      const detail = r.bound ? "the call did not complete" : o.error.trim() || "the vendor refused the write";
      const reason = detail.slice(0, 500);
      const why = `${tool} did not happen (nothing was sent) for ${agent.slice(0, 80)}: ${reason}`;
      const text = `Task #${r.number}: ${agent.slice(0, 80)}'s ${tool} did not happen (nothing was sent): ${reason}`;
      const to = await requesterOf(w, r.task, "action");
      // Nobody else hears this one, and the run that wrote it ended before the result came: the task's agent gets it as input.
      if (to.kind === "owner" && !to.notice && r.ended && r.holder) {
        await enqueue(w, { agent: r.holder, task: r.task, key, input: { sender: o.by, authority: r.authority, body: { kind: "write.failed", connection: r.connection, tool: r.tool, why } } });
        return;
      }
      await tellRequester(w, r.task, "action", {
        to,
        key,
        item: r.work_item ?? `write:${write}`,
        title: `A delegated action failed: ${tool}`,
        body: { kind: "child.failed", child: r.task, number: r.number, why },
        notice: { kind: "alert", text },
        by: o.by,
        authority: r.authority,
      });
    },
    arm: (tx, ws, task, o) => armFactWait(at(tx, ws), task, o),
    end: (tx, ws, o) => endFactWaits(at(tx, ws), o),
    retire: (tx, ws, task) => close(at(tx, ws), task, "cancelled", { kind: "system" }),
    unresolved: (tx, ws, id) => tellUnresolved(at(tx, ws), id),
  };
}
