import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Text an agent publishes to the owner (a brief, a chat reply, a notice) is checked against live state for what code can check
// exactly: a task it names by number (`#` or `T-` and digits) that is already closed, said as if it were still open or waiting.
// The send is refused back to the agent with the task's state now, so it corrects the text from what is true.

const REF = /(?<![\w/&-])(?:T-|#)(\d{1,9})\b/g;
// A number after one of these is another system's (a pull request, an issue), not a task.
const OTHER = /\b(?:prs?|pull requests?|issues?|releases?|versions?|v)\s*$/i;
// What a reference's own clause says: that the task is still open, or that it is closed. Only an open claim without a closed one is stale.
const OPEN = /\b(?:open|waiting|awaiting|pending|blocked|paused|stays?|still|until|unresolved|unanswered|needs? (?:you|your)|your call|to decide|decide)\b/i;
const CLOSED = /\b(?:done|closed|cancel{1,2}ed|resolved|completed|finished|shipped|merged|fixed|settled|decided|answered|superseded)\b/i;

/** The task numbers `text` names in a clause that says they are open and not that they are closed. A clause runs from the previous reference (or a line or `;` break) to the next. */
export function namedOpen(text: string): number[] {
  const out = new Set<number>();
  for (const line of text.split("\n")) {
    for (const part of line.split(";")) {
      const refs = [...part.matchAll(REF)].filter((m) => !OTHER.test(part.slice(Math.max(0, m.index - 24), m.index)));
      refs.forEach((m, i) => {
        const clause = part.slice(m.index, refs[i + 1]?.index ?? part.length);
        if (OPEN.test(clause) && !CLOSED.test(clause)) out.add(Number(m[1]));
      });
    }
  }
  return [...out];
}

/** The refusal for text that names a closed task as open, with each task's status now; undefined when the text is current. */
export async function staleTaskRefs(tx: Tx, ws: WorkspaceId, text: string): Promise<string | undefined> {
  const numbers = namedOpen(text);
  if (!numbers.length) return undefined;
  const { rows } = await tx.query("select number, status from core.tasks where workspace_id = $1 and number = any($2::int[]) and status in ('done', 'cancelled') order by number", [ws, numbers]);
  if (!rows.length) return undefined;
  const lines = rows.map((r) => `- #${String(r.number)} is ${String(r.status)}`);
  return `Nothing was sent: your text lists tasks as still open that are closed now:\n${lines.join("\n")}\nSay each one as it stands (task_get has the detail), or leave it out, then send again.`;
}
