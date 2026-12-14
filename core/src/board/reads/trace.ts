import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import { WriteState, type RunTrace } from "../contract.ts";
import { agentRef, identifier, iso, isoOrNull, Num } from "./common.ts";

const Row = z.object({
  id: z.string(),
  state: z.string(),
  why: z.string().nullable(),
  started_at: z.date(),
  ended_at: z.date().nullable(),
  work_item: z.string(),
  task_id: z.string(),
  number: Num,
  title: z.string(),
  key: z.string(),
  name: z.string(),
});

/** One attempt: its row, what the model said at each step, the writes it made and what it cost. */
export async function trace(tx: Tx, ws: WorkspaceId, id: string): Promise<RunTrace | undefined> {
  const { rows } = await tx.query(
    `select a.id, a.state, a.why, a.started_at, a.ended_at, a.work_item, t.id as task_id, t.number, t.title, g.key, g.name
     from core.attempts a join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id
     where a.workspace_id = $1 and a.id = $2`,
    [ws, id],
  );
  if (!rows[0]) return undefined;
  const a = Row.parse(rows[0]);
  // An attempt's own outputs: the steps it paid for, by the generation that answered when the output names one. Another
  // attempt of the same work item (a retry) shows its own.
  const outputs = await tx.query(
    `select m.step, m.at, m.output from core.model_outputs m
     where m.workspace_id = $1 and m.work_item = $2
       and exists (select 1 from core.spend s where s.workspace_id = m.workspace_id and s.attempt_id = $3 and s.step = m.step
                   and (m.generation_id is null or s.generation_id = m.generation_id))
     order by m.at, m.step`,
    [ws, a.work_item, id],
  );
  const writes = await tx.query("select id, connection, tool, state from core.writes where workspace_id = $1 and attempt_id = $2 order by created_at", [ws, id]);
  const spend = await tx.query(
    `select s.at, s.step, s.model, s.status, coalesce((s.tokens->>'input')::numeric, 0) as input, coalesce((s.tokens->>'cached')::numeric, 0) as cached, coalesce((s.tokens->>'output')::numeric, 0) as output,
       case when s.status = 'estimated' then coalesce(s.cost_usd, 0) else l.usd end as usd, l.usd as counted from core.spend s join core.ledger l on l.workspace_id = s.workspace_id and l.id = s.id where s.workspace_id = $1 and s.attempt_id = $2 order by s.at`,
    [ws, id],
  );
  const ledger = spend.rows.map((x) => {
    const r = z.object({ at: z.date(), step: z.string(), model: z.string().nullable(), status: z.string(), input: Num, cached: Num, output: Num, usd: Num.nullable(), counted: Num.nullable() }).parse(x);
    return { at: iso(r.at), step: r.step, model: r.model, input: r.input, cached: r.cached, output: r.output, usd: r.usd ?? 0, counted: r.counted ?? 0, status: r.status };
  });
  return {
    id: a.id,
    agent: agentRef(a),
    task: { id: a.task_id, identifier: identifier(a.number), title: a.title },
    state: a.state,
    why: a.why,
    startedAt: iso(a.started_at),
    endedAt: isoOrNull(a.ended_at),
    durationMs: a.ended_at ? a.ended_at.getTime() - a.started_at.getTime() : null,
    outputs: outputs.rows.map((x) => {
      const o = z.object({ step: z.string(), at: z.date(), output: z.unknown() }).parse(x);
      return { step: o.step, at: iso(o.at), text: (JSON.stringify(o.output, null, 2) ?? "null").slice(0, 4000) };
    }),
    writes: writes.rows.map((x) => z.object({ id: z.string(), connection: z.string(), tool: z.string(), state: WriteState }).parse(x)),
    usd: ledger.reduce((n, r) => n + r.counted, 0),
    ledger: ledger.map(({ counted: _, ...r }) => r),
  };
}
