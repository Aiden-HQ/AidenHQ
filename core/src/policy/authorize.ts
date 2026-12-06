import { z } from "zod";
import { AgentId, Authority, type AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { check, lowest, type Access, type Verdict } from "./decide.ts";
import { spent, type Limits } from "./spend.ts";

type Refused = Extract<Verdict, { kind: "refused" }>;
export type Authorized = Exclude<Verdict, { kind: "refused" }> & { access: Access; signs: string | null; authority: Authority };

const Row = z.object({
  agent_id: AgentId,
  task_id: z.string(),
  state: z.string(),
  fence: z.number(),
  authority: Authority,
  status: z.string(),
  assignee_agent_id: AgentId.nullable(),
  enabled: z.boolean(),
  granted: z.boolean(),
  access: z.enum(["read", "write", "destructive"]).nullable(),
  signs: z.string().nullable(),
  needs_owner: z.boolean().nullable(),
});

const stale: Refused = { kind: "refused", code: "stale_authority", why: "this attempt no longer holds the task" };

// The only caller of `check`: everything it decides on is read fresh in the caller's transaction, never taken from the attempt's memory.
export async function authorize(tx: Tx, ref: AttemptRef, call: { connection: string; tool: string }, limits: Limits): Promise<Authorized | Refused> {
  const { rows } = await tx.query(
    `select a.agent_id, a.task_id, a.state, a.fence, a.authority, t.status, t.assignee_agent_id, ag.enabled,
            exists (select 1 from core.grants g where g.workspace_id = a.workspace_id and g.agent_id = a.agent_id
                    and g.connection = $3 and g.tool = $4) as granted,
            tl.access, tl.signs, tl.needs_owner
     from core.attempts a
     join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
     join core.agents ag on ag.workspace_id = a.workspace_id and ag.id = a.agent_id
     left join core.tools tl on tl.workspace_id = a.workspace_id and tl.connection = $3 and tl.tool = $4
     where a.workspace_id = $1 and a.id = $2
     for share of a, t`,
    [ref.ws, ref.attempt, call.connection, call.tool],
  );
  if (!rows[0]) return stale;
  const r = Row.parse(rows[0]);
  if (r.agent_id !== ref.agent || r.task_id !== ref.task) return stale;
  // A reply can only lower an attempt's authority, so the lower of the stored and the carried value is the one that holds.
  const authority = lowest([ref.authority, r.authority]);
  const v = check({
    attempt: { state: r.state, fence: ref.fence, storedFence: r.fence },
    task: { status: r.status, assignee: r.assignee_agent_id },
    agent: r.agent_id,
    enabled: r.enabled,
    // A tool with no row is unknown to the install, so nobody holds a grant for it.
    granted: r.granted && r.access !== null,
    tool: { access: r.access ?? "destructive", needsOwner: r.needs_owner ?? true },
    authority,
    spend: await spent(tx, ref.ws, limits),
  });
  if (v.kind === "refused") return v;
  return { ...v, access: r.access ?? "destructive", signs: r.signs, authority };
}
