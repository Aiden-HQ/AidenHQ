import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

const Lists = z.array(z.object({ tools: z.array(z.string()) }));

/**
 * A work item's recipe scope: the intersection of its task's `tools` and its snapshot inputs' non-null `tools`, each a
 * `<connection>.<tool>` (core tools as `core.<tool>`). Null narrows nothing; an empty list offers nothing. The context
 * offers only what it names; phase 3a's grant recheck in `authorize` reads the same scope.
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
