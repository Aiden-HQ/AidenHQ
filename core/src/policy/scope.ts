import { z } from "zod";
import { isBound, type RequestPolicy, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { allowedCapabilities, audienceFacts } from "./audience.ts";

const Lists = z.array(z.object({ tools: z.array(z.string()) }));
const Gap = z.object({ connection: z.string(), tool: z.string(), drift: z.string() });

/**
 * A work item's recipe scope: the intersection of its task's `tools` and its snapshot inputs' non-null `tools`, each a
 * `<connection>.<tool>` (core tools as `core.<tool>`). Null narrows nothing; an empty list offers nothing. The context
 * offers only what it names, and `authorize` refuses a tool outside it as ungranted.
 */
export async function scopeOf(tx: Tx, ws: WorkspaceId, workItem: string): Promise<string[] | null> {
  const { rows } = await tx.query(
    `select t.tools from core.work_items wi join core.tasks t on t.workspace_id = wi.workspace_id and t.id = wi.task_id
     where wi.workspace_id = $1 and wi.id = $2 and t.tools is not null
     union all
     select n.tools from core.work_items wi join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id
     where wi.workspace_id = $1 and wi.id = $2 and n.revision > wi.from_rev and n.revision <= wi.to_rev and n.tools is not null`,
    [ws, workItem],
  );
  const lists = Lists.parse(rows);
  if (!lists.length) return null;
  return lists.map((l) => l.tools).reduce((a, b) => a.filter((t) => b.includes(t)));
}

/** Whether an agent's grant of a tool counts: a `read_only` agent's only for a declared read, and AidenHQ's own `core` tools. */
export const grantCounts = (readOnly: boolean, connection: string, access: string | undefined): boolean => !readOnly || connection === "core" || access === "read";

/** Why a task that can only read (`core.tasks.read_only`) may not make a call, as the tool's row stands now; undefined when it may. */
export const readOnlyWhy = (scope: string[] | null, call: { connection: string; tool: string }, tool: { access: string; egress: boolean } | undefined): string | undefined =>
  tool?.access === "read" && !tool.egress && scope?.includes(`${call.connection}.${call.tool}`) ? undefined : `this task can only read, with the tools it names: ${call.connection}.${call.tool} is not one of them`;

/** A scoped work item's missing granted tools, with the drift reasons that removed them from its catalog. */
export async function requiredToolGaps(
  tx: Tx,
  ws: WorkspaceId,
  agent: string,
  workItem: string,
  policy: RequestPolicy | null = null,
  now = new Date(),
): Promise<{ scope: string[] | null; missing: { name: string; why: string }[] }> {
  const scope = await scopeOf(tx, ws, workItem);
  if (!scope?.length) return { scope, missing: [] };
  const { rows } = await tx.query(
    `select t.connection, t.tool, t.drift from core.grants g
     join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
     where g.workspace_id = $1 and g.agent_id = $2 and t.drift is not null
       and (t.connection || '.' || t.tool) = any($3::text[])
     order by t.connection, t.tool`,
    [ws, agent, scope],
  );
  let allowed: Set<string> | undefined;
  if (isBound(policy)) {
    const audience = await audienceFacts(tx, ws, policy, now);
    allowed = new Set(allowedCapabilities(policy, audience));
  }
  return {
    scope,
    missing: z.array(Gap).parse(rows).map((r) => ({ name: `${r.connection}.${r.tool}`, why: r.drift })).filter((r) => allowed === undefined || allowed.has(r.name)),
  };
}
