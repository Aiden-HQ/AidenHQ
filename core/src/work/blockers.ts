import { z } from "zod";
import { TaskId, refuse, type Actor, type Authority, type Refusal } from "../kinds/index.ts";
import { lockHead } from "../events/index.ts";
import { policyOfActor } from "../policy/index.ts";
import { emit, ownerWaitStarts, scopeOfActor, type W } from "./tasks.ts";
import { lockBlockers } from "../store/index.ts";

// First-class blockers: a task waits on other open tasks and resumes by itself once the last of them closes. A row lives
// only while its blocker is open, so "blocked" is simply "has a row".

const MAX_BLOCKERS = 10;

/** Blocks `task` on `blockers` (open tasks, none of them waiting on `task` in turn). Its agent runs again once all close. */
export async function block(w: W, task: TaskId, blockers: TaskId[], by: { actor: Actor; authority: Authority }): Promise<{ ok: true } | Refusal> {
  const want = [...new Set(blockers)];
  if (!want.length || want.length > MAX_BLOCKERS) return refuse("bad_blockers", `block on 1 to ${MAX_BLOCKERS} tasks`);
  if (want.includes(task)) return refuse("self_block", "a task cannot wait on itself");
  // One graph change at a time per workspace: two blocks on disjoint tasks could otherwise each pass the cycle check.
  await lockBlockers(w.tx, w.ws);
  // Each blocker is share-locked so a close waits for this edge (and releases it); one being changed right now is skipped,
  // never waited on, so a block holding the graph lock never waits on a row and two blocks can't deadlock.
  const { rows } = await w.tx.query("select id, number, status from core.tasks where workspace_id = $1 and id = any($2::uuid[]) for share skip locked", [w.ws, [task, ...want]]);
  const found = rows.map((r) => z.object({ id: TaskId, number: z.coerce.number(), status: z.string() }).parse(r));
  const self = found.find((r) => r.id === task);
  if (!self || self.status === "done" || self.status === "cancelled") return refuse("not_open", "only an open task waits on others");
  for (const id of want) {
    const b = found.find((r) => r.id === id);
    if (!b) return refuse("not_found", "no such task, or it is changing right now: try again");
    if (b.status === "done" || b.status === "cancelled") return refuse("closed_blocker", `task #${b.number} is already ${b.status}`);
  }
  // A blocker that already waits on this task, directly or through others, would never close: refused.
  const cycle = await w.tx.query(
    `with recursive up(id) as (select unnest($2::uuid[]) union select b.blocker_id from core.task_blockers b join up on b.workspace_id = $1 and b.task_id = up.id)
     select 1 from up where id = $3 limit 1`,
    [w.ws, want, task],
  );
  if (cycle.rowCount) return refuse("cycle", "one of those tasks already waits on this one");
  // The waiting run's context rides the edge: an unblocked wake continues that run, never the run that closes the blocker.
  const tools = await scopeOfActor(w, by.actor);
  const prov = await policyOfActor(w, by.actor);
  // The event head before any edge, the order a close takes them (its event, then its edges).
  await lockHead(w.tx, w.ws);
  for (const id of want)
    await w.tx.query(
      "insert into core.task_blockers (workspace_id, task_id, blocker_id, authority, tools, policy_id, ask_id) values ($1, $2, $3, $4, $5, $6, $7) on conflict (workspace_id, task_id, blocker_id) do update set authority = case when excluded.authority = 'external' then 'external' else core.task_blockers.authority end",
      [w.ws, task, id, by.authority, tools, prov.policy, prov.ask],
    );
  // The whole wait resumes with the least authority any of its blocks had, whatever order its blockers close in.
  await w.tx.query(
    "update core.task_blockers set authority = 'external' where workspace_id = $1 and task_id = $2 and exists (select 1 from core.task_blockers x where x.workspace_id = $1 and x.task_id = $2 and x.authority = 'external')",
    [w.ws, task],
  );
  // An owner's task that agent work now waits on starts a wait on them: told once.
  for (const id of want) await ownerWaitStarts(w, id);
  await emit(w, "task.blocked", { actor: by.actor, task, body: { blockers: found.filter((r) => r.id !== task).map((r) => r.number) } });
  return { ok: true };
}
