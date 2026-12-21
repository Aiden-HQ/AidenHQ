import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Consumer-declared feed demand (a manifest's `feeds`): which `<connection>.<stream>` entries count right now.

/** A loaded, enabled module's declaration: its `feeds`, and the connections its `subscribes` names (`*` for all). */
export type FeedDemand = { module: string; feeds: readonly string[]; subscribes: readonly string[] };

/**
 * The entries that count: a module's entry stands only where it could read that connection anyway (a subscription on it, or an enabled
 * agent of its own holding a read tool on it), so declaring a feed never turns on storage of data the module could not see. A stream
 * that readers may select as an open table (`isOpen`: a people table) is no more private for being stored, so it needs no grant.
 */
export async function fedEntries(tx: Tx, ws: WorkspaceId, demands: readonly FeedDemand[], isOpen: (connection: string, stream: string) => boolean): Promise<string[]> {
  const out = new Set<string>();
  const reads = new Map<string, boolean>();
  const agentReads = async (module: string, connection: string): Promise<boolean> => {
    const key = `${module}/${connection}`;
    const known = reads.get(key);
    if (known !== undefined) return known;
    const { rowCount } = await tx.query(
      `select 1 from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
         join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
       where g.workspace_id = $1 and a.module = $2 and a.enabled and g.connection = $3 and t.access = 'read' limit 1`,
      [ws, module, connection],
    );
    reads.set(key, rowCount === 1);
    return rowCount === 1;
  };
  for (const d of demands) {
    for (const entry of d.feeds) {
      const [connection = "", stream = ""] = entry.split(".");
      if (isOpen(connection, stream) || d.subscribes.includes("*") || d.subscribes.includes(connection) || (await agentReads(d.module, connection))) out.add(entry);
    }
  }
  return [...out].sort();
}
