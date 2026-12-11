import { z } from "zod";
import type { Store } from "../store/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";

// What an operator may see of an agent: enumerated and numeric only. No name, title, task or error text ever reaches the operator API
// or the metrics, so a closed vocabulary is the whole contract.
export const STATES = ["disabled", "running", "idle"] as const;
/** The run end codes the core itself writes; any other reason (free text from a failure) reads as the state it ended in. */
const ERROR_CODES = ["none", "failed", "refused", "spend_limit", "agent_off", "stale_authority"] as const;
export type AgentState = (typeof STATES)[number];
export type ErrorCode = (typeof ERROR_CODES)[number];
export type AgentRow = { key: string; owner: string; state: AgentState; spend_usd: number; error_code: ErrorCode; error_count: number; runs: number };

const SAFE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const Row = z.object({
  id: z.string(),
  key: z.string(),
  module: z.string().nullable(),
  enabled: z.boolean(),
  running: z.number(),
  runs: z.number(),
  errors: z.number(),
  last_error: z.string().nullable(),
  spend: z.coerce.number(),
});
const CODES: readonly string[] = ERROR_CODES.filter((c) => c !== "none" && c !== "failed" && c !== "refused");

/** Every agent with its state, today's spend and the last day's runs and failures. A key that is not a plain identifier reads as the agent's id. */
export async function readAgents(store: Store, ws: WorkspaceId): Promise<AgentRow[]> {
  const { rows } = await store.pool.query(
    `with spend as (
        select t.agent_id, sum(l.usd) as usd from core.ledger l join core.attempts t on t.workspace_id = l.workspace_id and t.id = l.attempt_id
         where l.workspace_id = $1 and l.day = current_date group by t.agent_id)
     select a.id::text as id, a.key, a.module, a.enabled,
            count(t.id) filter (where t.state = 'running' and t.waiting is null)::int as running,
            count(t.id) filter (where t.started_at > now() - interval '24 hours')::int as runs,
            count(t.id) filter (where t.state in ('failed', 'refused') and t.started_at > now() - interval '24 hours')::int as errors,
            (array_agg(case when t.why = any($2) then t.why else t.state end order by t.started_at desc)
              filter (where t.state in ('failed', 'refused') and t.started_at > now() - interval '24 hours'))[1] as last_error,
            coalesce(max(spend.usd), 0) as spend
       from core.agents a
       left join core.attempts t on t.workspace_id = a.workspace_id and t.agent_id = a.id
              and (t.started_at > now() - interval '24 hours' or (t.state = 'running' and t.waiting is null))
       left join spend on spend.agent_id = a.id
      where a.workspace_id = $1 group by a.id, a.key, a.module, a.enabled order by a.key`,
    [ws, CODES],
  );
  return rows.map((r) => {
    const x = Row.parse(r);
    const code = ERROR_CODES.find((c) => c === x.last_error) ?? "none";
    return {
      key: SAFE.test(x.key) ? x.key : x.id,
      owner: x.module !== null && SAFE.test(x.module) ? x.module : "local",
      state: !x.enabled ? "disabled" : x.running > 0 ? "running" : "idle",
      spend_usd: Math.round(x.spend * 1e4) / 1e4,
      error_code: code,
      error_count: x.errors,
      runs: x.runs,
    };
  });
}
