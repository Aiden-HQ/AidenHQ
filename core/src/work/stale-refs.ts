import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { CLOSED_TASK } from "../kinds/index.ts";

// Text an agent publishes to the owner (a brief, a chat reply, a notice) names tasks by number (`#` or `T-` and digits). Code
// resolves each to its live status, and one that is closed gets its status appended, so the owner reads what is true now
// whatever the agent last read. Open tasks stay as written; nothing is refused or dropped.

const REF = /(?<![\w/&-])(?:T-|#)(\d{1,9})\b( \((?:done|cancelled)\))?/g;
// A number after one of these is another system's (a pull request, an issue), not a task.
const OTHER = /\b(?:prs?|pull requests?|issues?|releases?|versions?|v)\s*$/i;

/** The task numbers `text` names (a status the text already gives one is not part of the reference). */
export function namedTasks(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(REF)) if (!OTHER.test(text.slice(Math.max(0, m.index - 24), m.index))) out.add(Number(m[1]));
  return [...out];
}

/** `text` with a status suffix, such as `(done)`, after every reference to a closed task. */
export async function annotateClosedTasks(tx: Tx, ws: WorkspaceId, text: string): Promise<string> {
  const numbers = namedTasks(text);
  if (!numbers.length) return text;
  const { rows } = await tx.query(`select number, status from core.tasks where workspace_id = $1 and number = any($2::int[]) and ${CLOSED_TASK()}`, [ws, numbers]);
  const closed = new Map(rows.map((r) => [Number(r.number), String(r.status)]));
  // A status the agent already wrote is replaced by the live one (a reopened task loses it).
  return text.replace(REF, (all, n: string, old: string | undefined, at: number) => {
    if (OTHER.test(text.slice(Math.max(0, at - 24), at))) return all;
    const status = closed.get(Number(n));
    const ref = old ? all.slice(0, -old.length) : all;
    return status ? `${ref} (${status})` : ref;
  });
}
