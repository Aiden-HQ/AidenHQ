import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Text an agent publishes to the owner (a brief, a chat reply, a notice) is checked against live state for what code can check
// exactly: a task it names (`#12`, `T-12`) that is already closed, said as if it were still open or waiting. The send is refused
// back to the agent with the task's current state, so it corrects the text from what is true now.

const REF = /(?<![\w/&-])(?:T-|#)(\d{1,9})\b/g;
// `#12` after one of these is another system's number (a pull request, an issue), not a task.
const OTHER = /\b(?:prs?|pull requests?|issues?|releases?|versions?|v)\s*$/i;
// A line that says the task is closed states its state truthfully; only a line without such a word is read as "still open".
const CLOSED = /\b(?:done|closed|cancel{1,2}ed|resolved|completed|finished|shipped|merged|fixed|settled|decided|answered|superseded)\b/i;

/** The task numbers `text` names on lines that do not say the task is closed. */
export function namedOpen(text: string): number[] {
  const out = new Set<number>();
  for (const line of text.split("\n")) {
    if (CLOSED.test(line)) continue;
    for (const m of line.matchAll(REF)) if (!OTHER.test(line.slice(Math.max(0, m.index - 24), m.index))) out.add(Number(m[1]));
  }
  return [...out];
}

/** The refusal for text that names a closed task as open, with each task's current state; undefined when the text is current. */
export async function staleTaskRefs(tx: Tx, ws: WorkspaceId, text: string): Promise<string | undefined> {
  const numbers = namedOpen(text);
  if (!numbers.length) return undefined;
  const { rows } = await tx.query("select number, title, status, updated_at from core.tasks where workspace_id = $1 and number = any($2::int[]) and status in ('done', 'cancelled') order by number", [ws, numbers]);
  if (!rows.length) return undefined;
  const lines = rows.map((r) => `- #${String(r.number)} "${String(r.title).slice(0, 80)}" is ${String(r.status)} (closed ${new Date(String(r.updated_at)).toISOString().slice(0, 16)}Z)`);
  return `Nothing was sent: your text names tasks that are already closed, without saying so:\n${lines.join("\n")}\nSay each one as it stands now (or leave it out), then send again.`;
}
