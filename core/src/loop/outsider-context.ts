import type { RequestPolicy, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

/** A bound run's whole context: its offer's brief, the time, the tool views it may call and the conversation lines it was admitted. */
export type OutsiderContext = { brief: string; now: string; tools: string[]; lines: { id: string; text: string; at: string }[] };

/**
 * The clean start of a bound run: nothing of the owner's (no handbook, memory, decisions, profile, task body or parent), only
 * what its offer allows (`context: conversation`: the claim's admitted lines; `asker`: the principal's own). Lane 0 stub: empty.
 */
export async function loadOutsiderContext(_tx: Tx, _ws: WorkspaceId, _policy: RequestPolicy, o: { now: Date }): Promise<OutsiderContext> {
  return { brief: "", now: o.now.toISOString(), tools: [], lines: [] };
}
