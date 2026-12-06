import { z } from "zod";
import type { AgentId, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Agent memory as rows (ported from kernel/src/memory.ts). The view is what a work item's context shows, fenced as data.
export const MEMORY_MAX = 4096;

const Row = z.object({ fact: z.string(), src: z.string(), day: z.string() });

/** The agent's live facts, newest first, one line each, cut at MEMORY_MAX characters on a whole line. */
export async function view(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<string> {
  const { rows } = await tx.query(
    "select fact, src, to_char(day, 'YYYY-MM-DD') as day from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null order by at desc, id",
    [ws, agent],
  );
  const lines: string[] = [];
  let size = 0;
  for (const r of rows) {
    const m = Row.parse(r);
    const line = `- (${m.day}, src: ${m.src}) ${m.fact}`;
    size += line.length + (lines.length ? 1 : 0);
    if (size > MEMORY_MAX) break;
    lines.push(line);
  }
  return lines.join("\n");
}
