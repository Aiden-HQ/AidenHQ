import type { AgentId, TaskId, WorkspaceId } from "../kinds/index.ts";
import { lockNotifyBrake, type Tx } from "../store/index.ts";
import { startOfDay } from "../schedule/index.ts";

// The per-task brake on what an agent tells the owner: an agent may send at most NOTIFY_LIMIT notices about one task since the
// owner last wrote there themselves (or since the owner's midnight; their operator's posts do not count), so a looping agent cannot flood the owner.
// One unanswered question may wait on a task at a time: while a question or decision awaits the owner's answer, any later notice
// that asks something there is refused, from any agent. Checked in the same transaction that records the notice, under a per-task lock.

export const NOTIFY_LIMIT = 5;

/** Whether one unanswered question or decision is waiting on the owner: an open owner reply wait, or a notice that asks with
 *  no owner comment since it (in commit order; never reset at midnight). Kernel write-approval cards are not questions. */
async function awaitingOwner(tx: Tx, ws: WorkspaceId, task: TaskId): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select 1 where exists (
       select 1 from core.tasks t
        where t.workspace_id = $1 and t.id = $2 and t.status = 'waiting_owner'
          and t.waiting_on->>'kind' = 'reply' and t.waiting_on->'requester'->>'kind' = 'owner'
          and not exists (select 1 from core.wait_results r
            where r.workspace_id = $1 and r.wait = t.waiting_on->>'wait' and r.payload->>'expired' = 'true')
     ) or exists (
       select 1 from events.log l
        where l.workspace_id = $1 and l.kind = 'notice.owner' and l.task_id = $2
          and (l.body->>'kind' = 'decision' or l.body ? 'questions')
          -- Kernel write-approval cards carry body.decision and end on the write decision, never on an owner comment.
          and not (l.body ? 'decision')
          -- An ask's own notice follows the task's wait (checked above); without an open wait it no longer holds the brake.
          and not (l.source = 'core' and l.source_id like 'requester:%')
          and not exists (
            select 1 from core.comments c
            left join events.log e on e.workspace_id = c.workspace_id and e.source = 'core' and e.source_id = 'comment:' || c.id::text
            where c.workspace_id = $1 and c.task_id = $2 and c.authority = 'owner'
              and c.author->>'kind' in ('user', 'connector') and not c.operator
              and ((e.position is not null and e.position > l.position) or (e.position is null and c.at >= l.at))
          )
     )`,
    [ws, task],
  );
  return (rowCount ?? 0) > 0;
}

/** The refusal that tells the agent what to do instead, or undefined when the notice may go. */
export async function notifyBrake(tx: Tx, ws: WorkspaceId, o: { agent: AgentId; task: TaskId; kind: string; /** Whether the notice carries one-tap answer options: it asks the owner something whatever its kind. */ hasQuestions?: boolean; now: Date; /** The owner's timezone (the saved setting, UTC until one is saved). */ timezone: string; /** The notice's own event key: a retry of one already recorded is not counted against itself. */ key: { source: string; id: string } }): Promise<string | undefined> {
  // One writer per task at a time: the pending-question check spans agents, and the count is the count at the moment this notice is recorded.
  await lockNotifyBrake(tx, ws, o.task);
  if ((await tx.query("select 1 from events.log where workspace_id = $1 and source = $2 and source_id = $3", [ws, o.key.source, o.key.id])).rowCount) return undefined;
  // Any message with questions asks the owner something, whatever its kind.
  if (o.kind === "decision" || o.hasQuestions === true) {
    if (await awaitingOwner(tx, ws, o.task)) return "A question is already waiting for the owner's answer on this task. Nothing was sent; wait for their reply before asking again, and combine all open questions in one `ask` when you do.";
    // Asking notices are exempt from the 5-notice count (they still count); the pending-question check above is their brake.
    return undefined;
  }
  const { rows } = await tx.query(
    `select count(*)::int as n from events.log l
      where l.workspace_id = $1 and l.kind = 'notice.owner' and l.task_id = $2 and l.actor->>'agent' = $3::text
        and l.at >= greatest($4::timestamptz, coalesce((select max(c.at) from core.comments c where c.workspace_id = $1 and c.task_id = $2 and c.authority = 'owner' and c.author->>'kind' in ('user', 'connector') and not c.operator), $4::timestamptz))`,
    [ws, o.task, o.agent, startOfDay(o.now, o.timezone)],
  );
  if (Number(rows[0]?.n) < NOTIFY_LIMIT) return undefined;
  return `Limit reached: ${NOTIFY_LIMIT} messages about this task since the owner last wrote there (or since midnight in their timezone). Nothing was sent; batch it into your next update, after they reply or tomorrow.`;
}
