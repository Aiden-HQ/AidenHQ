import { z } from "zod";
import { AgentId, Authority, type AttemptRef, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

const Held = z.object({ agent_id: AgentId, task_id: z.string(), work_item: z.string(), state: z.string(), fence: z.number(), authority: Authority, status: z.string(), assignee_agent_id: AgentId.nullable(), enabled: z.boolean(), module: z.string().nullable() });

// An agent runs while it is enabled and its module (if any) is switched on; the module's switch never rewrites `enabled`.
export const agentOn = (g: string) =>
  `(${g}.enabled and not exists (select 1 from core.modules m where m.workspace_id = ${g}.workspace_id and m.name = ${g}.module and not m.enabled))`;

// Whether each module (null: the core's own) is switched on, share-locking the rows in name order so a switch waits for
// the caller to commit. Module rows are locked before any connection or agent row: the order a module publish writes them.
export async function modulesOn(tx: Tx, ws: WorkspaceId, modules: (string | null)[]): Promise<Map<string, boolean>> {
  const names = [...new Set(modules.filter((m): m is string => m !== null))].sort();
  const on = new Map<string, boolean>();
  for (const name of names) {
    const { rows } = await tx.query("select enabled from core.modules where workspace_id = $1 and name = $2 for share", [ws, name]);
    on.set(name, rows[0]?.enabled !== false);
  }
  return on;
}
export const moduleOn = async (tx: Tx, ws: WorkspaceId, module: string | null) => module === null || (await modulesOn(tx, ws, [module])).get(module) !== false;

// The attempt, its task, its agent and the agent's module, share-locked so a reassignment, close, disable or module
// switch waits for the caller to commit.
export async function held(tx: Tx, ref: AttemptRef) {
  const mod = await tx.query("select g.module from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where a.workspace_id = $1 and a.id = $2", [ref.ws, ref.attempt]);
  const on = await moduleOn(tx, ref.ws, mod.rows[0] ? z.string().nullable().parse(mod.rows[0].module) : null);
  const { rows } = await tx.query(
    `select a.agent_id, a.task_id, a.work_item, a.state, a.fence, a.authority, t.status, t.assignee_agent_id, ag.enabled, ag.module
     from core.attempts a
     join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
     join core.agents ag on ag.workspace_id = a.workspace_id and ag.id = a.agent_id
     where a.workspace_id = $1 and a.id = $2
     for share of a, t, ag`,
    [ref.ws, ref.attempt],
  );
  const r = rows[0] ? Held.parse(rows[0]) : undefined;
  if (!r || r.agent_id !== ref.agent || r.task_id !== ref.task) return undefined;
  return { ...r, enabled: r.enabled && on && r.module === (mod.rows[0]?.module ?? null) };
}

// AUTH(run) for work that is not a tool call (a model call, a wait): the attempt still runs at this fence and its agent
// is still the enabled assignee of an open task.
export async function holds(tx: Tx, ref: AttemptRef): Promise<boolean> {
  const r = await held(tx, ref);
  return Boolean(r && r.state === "running" && r.fence === ref.fence && r.assignee_agent_id === r.agent_id && r.enabled && r.status !== "done" && r.status !== "cancelled");
}

