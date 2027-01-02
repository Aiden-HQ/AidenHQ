// A stopped run in plain words with the one action that fixes it. Code picks both from what the kernel recorded (the run's
// end code, its last model call, the connections its failed calls used); the raw reason stays behind "Technical details".
import { z } from "zod";
import { RETRIED, RUN_CAUSE_SAYS, runCause, type WorkspaceId } from "../../kinds/index.ts";
import type { RunCause } from "../../kinds/telemetry.ts";
import type { Tx } from "../../store/index.ts";
import type { RunFailure } from "../contract.ts";

const FIX: Record<RunCause, RunFailure["fix"]> = {
  model_auth: "signin",
  model_credit: "credit",
  model_rate: "retry",
  model_error: "retry",
  model_output: "retry",
  spend_limit: "limit",
  box_start: "retry",
  tools_unreachable: "retry",
  stalled: "retry",
  timeout: "retry",
  harness_exit: "retry",
  other: "retry",
};

const Fact = z.object({
  state: z.string(),
  code: z.string().nullable(),
  call: z.object({ outcome: z.string().nullable(), status: z.number().nullable(), provider: z.string().nullable() }).nullable(),
  connection: z.string().nullable(),
  /** Failed runs since the last one that finished, without those that were retried by themselves. */
  times: z.number(),
});

/**
 * The facts of one run as SQL over `attempts` aliased `a`. `connection` names a connection one of its failed calls used that
 * is not connected now: the likeliest thing the owner can fix.
 */
export const failureFacts = (a: string) => `jsonb_build_object(
  'state', ${a}.state, 'code', ${a}.outcome->>'code',
  'call', (select jsonb_build_object('outcome', s.outcome, 'status', s.http_status, 'provider', s.provider) from core.spend s
             where s.workspace_id = ${a}.workspace_id and s.attempt_id = ${a}.id and s.outcome is not null order by s.at desc limit 1),
  'connection', (select c.name from core.sandboxes x
             join core.tool_calls k on k.workspace_id = x.workspace_id and k.sandbox = x.id and k.is_error
             join core.connections c on c.workspace_id = k.workspace_id and c.name = k.connection and c.status <> 'connected'
             where x.workspace_id = ${a}.workspace_id and x.launched_by = ${a}.id order by k.at desc limit 1),
  'times', (select count(*) from core.attempts f where f.workspace_id = ${a}.workspace_id and f.task_id = ${a}.task_id and f.state = 'failed' and not ${RETRIED("f")}
             and f.started_at > coalesce((select max(o.started_at) from core.attempts o where o.workspace_id = f.workspace_id and o.task_id = f.task_id and o.state = 'done'), '-infinity')))`;

// The same words the board uses for a connection's name.
const titled = (name: string) => name.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/** A failed run in plain words. */
export function failureOf(fact: unknown): (RunFailure & { times: number }) | null {
  const f = Fact.safeParse(fact).data;
  if (!f) return null;
  const cause = runCause(f.code, f.state, f.call);
  if (!cause) return null;
  if (f.connection && !cause.startsWith("model_") && cause !== "spend_limit") return { says: `${titled(f.connection)} needs reconnecting`, fix: "connection", connection: f.connection, times: f.times };
  return { says: RUN_CAUSE_SAYS[cause], fix: FIX[cause], connection: null, times: f.times };
}

export async function lastFailure(tx: Tx, ws: WorkspaceId, task: string): Promise<RunFailure | null> {
  const { rows } = await tx.query(`select ${failureFacts("a")} as fact from core.attempts a where a.workspace_id = $1 and a.task_id = $2 order by a.started_at desc limit 1`, [ws, task]);
  const f = failureOf(rows[0]?.fact);
  return f ? { says: f.says, fix: f.fix, connection: f.connection } : null;
}
