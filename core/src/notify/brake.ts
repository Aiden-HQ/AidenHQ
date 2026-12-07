import type { AgentId, TaskId, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { startOfDay } from "./day.ts";

// The per-task brake on what an agent tells the owner: an agent may send at most NOTIFY_LIMIT notices about one task since the
// owner last wrote there (or since the owner's midnight), so a looping agent cannot flood the owner. A decision always
// passes, and still counts. Checked in the same transaction that records the notice, so two notices cannot both take the last place.

export const NOTIFY_LIMIT = 5;
/** Operator messages (an operator's session posting with the owner's key) carry this marker: they are not the owner's own words, so they never reopen the brake. */
export const OPERATOR_MARK = "<!-- aidenhq-from:operator -->";

const validZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** The refusal that tells the agent what to do instead, or undefined when the notice may go. */
export async function notifyBrake(tx: Tx, ws: WorkspaceId, o: { agent: AgentId; task: TaskId; kind: string; now: Date; /** Used only when the owner has saved no valid timezone. */ timezone: string; /** The notice's own event key: a retry of one already recorded is not counted against itself. */ key: { source: string; id: string } }): Promise<string | undefined> {
  if (o.kind === "decision") return undefined;
  // One writer per agent and task at a time, so the count below is the count at the moment this notice is recorded.
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`core.notify_brake:${ws}:${o.agent}:${o.task}`]);
  if ((await tx.query("select 1 from events.log where workspace_id = $1 and source = $2 and source_id = $3", [ws, o.key.source, o.key.id])).rowCount) return undefined;
  // The owner's midnight, in the saved timezone setting (the same for every path that tells the owner).
  const saved = (await tx.query("select value #>> '{}' as tz from core.settings where workspace_id = $1 and key = 'timezone'", [ws])).rows[0]?.tz;
  const zone = typeof saved === "string" && validZone(saved) ? saved : o.timezone;
  const { rows } = await tx.query(
    `select count(*)::int as n from events.log l
      where l.workspace_id = $1 and l.kind = 'notice.owner' and l.task_id = $2 and l.actor->>'agent' = $3::text
        and l.at >= greatest($4::timestamptz, coalesce((select max(c.at) from core.comments c where c.workspace_id = $1 and c.task_id = $2 and c.authority = 'owner' and c.author->>'kind' in ('user', 'connector') and c.body not like '%' || $5 || '%'), $4::timestamptz))`,
    [ws, o.task, o.agent, startOfDay(o.now, zone), OPERATOR_MARK],
  );
  if (Number(rows[0]?.n) < NOTIFY_LIMIT) return undefined;
  return `Limit reached: ${NOTIFY_LIMIT} messages about this task since the owner last wrote there (or since midnight in their timezone). Nothing was sent; batch it into your next update, after they reply or tomorrow.`;
}
