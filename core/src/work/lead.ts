import { AgentId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

/** The team's sole lead: an enabled, non-internal agent that reports to no one. */
export async function leadAgent(tx: Tx, ws: WorkspaceId): Promise<AgentId | undefined> {
  const { rows } = await tx.query(
    "select id from core.agents where workspace_id = $1 and reports_to is null and enabled and not internal limit 2",
    [ws],
  );
  return rows.length === 1 ? AgentId.parse(rows[0].id) : undefined;
}
