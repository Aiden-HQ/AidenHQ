// A stopped run in plain words with the one action that fixes it. Code picks both from what the kernel recorded (the run's
// end code, its last model call, the connections its failed calls used); the raw reason stays behind "Technical details".
import { z } from "zod";
import { runCause, type WorkspaceId } from "../../kinds/index.ts";
import type { RunCause } from "../../kinds/telemetry.ts";
import type { Tx } from "../../store/index.ts";
import type { RunFailure } from "../contract.ts";

const SAYS: Record<RunCause, { says: string; fix: RunFailure["fix"] }> = {
  model_auth: { says: "the AI model refused your sign-in or key", fix: "signin" },
  model_credit: { says: "your AI model account is out of credit", fix: "credit" },
  model_rate: { says: "the AI model service is at its limit right now", fix: "retry" },
  model_error: { says: "the AI model service had a problem", fix: "retry" },
  spend_limit: { says: "your spend limit was reached", fix: "limit" },
  box_start: { says: "its workspace did not start", fix: "retry" },
  tools_unreachable: { says: "its tools did not answer", fix: "retry" },
  stalled: { says: "it stopped making progress", fix: "retry" },
  timeout: { says: "it ran out of time", fix: "retry" },
  harness_exit: { says: "the program running it stopped", fix: "retry" },
  other: { says: "something went wrong", fix: "retry" },
};

const Fact = z.object({
  state: z.string(),
  code: z.string().nullable(),
  call: z.object({ outcome: z.string().nullable(), status: z.number().nullable(), provider: z.string().nullable() }).nullable(),
  connection: z.string().nullable(),
  /** Failed runs since the last one that finished. */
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
  'times', (select count(*) from core.attempts f where f.workspace_id = ${a}.workspace_id and f.task_id = ${a}.task_id and f.state = 'failed'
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
  return { ...SAYS[cause], connection: null, times: f.times };
}

export async function lastFailure(tx: Tx, ws: WorkspaceId, task: string): Promise<RunFailure | null> {
  const { rows } = await tx.query(`select ${failureFacts("a")} as fact from core.attempts a where a.workspace_id = $1 and a.task_id = $2 order by a.started_at desc limit 1`, [ws, task]);
  const f = failureOf(rows[0]?.fact);
  return f ? { says: f.says, fix: f.fix, connection: f.connection } : null;
}
