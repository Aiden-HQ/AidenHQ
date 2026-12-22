import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { CLOSED_TASK, taskIdentifier } from "../kinds/index.ts";
import { outsideCode } from "../text/index.ts";

// Text an agent publishes to the owner (a brief, a chat reply, a notice) names tasks by number (`#` or `T-` and digits). Code
// resolves each to its live status, and one that is closed gets its status appended, so the owner reads what is true now
// whatever the agent last read. Open tasks stay as written; nothing is refused or dropped.

const REF = /(?<![\w/&-])(?:T-|#)(\d{1,9})\b( \((?:done|cancelled)\))?/g;
// A number after one of these is another system's (a pull request, an issue), not a task.
const OTHER = /\b(?:prs?|pull requests?|issues?|releases?|versions?|v)\s*$/i;

// A link to another system's page: the number in its label is that page's.
const ELSEWHERE = /\[[^\]\n]*\]\((?!#\/)(?:[^\s()]|\([^\s()]*\))*\)/g;
// A task's route, alone or on the product's own domain, where no Board lives: an agent that guesses the Board's address guesses
// one there. Any other host is another system, whose task may have the same number.
const TASK_LINK = /\]\((?:https?:\/\/(?:[\w-]+\.)*aidenhq\.(?:ai|com)\/(?:#\/)?|#\/)(?:t|tasks)\/(?:T-)?(\d{1,9})\)/g;

/** `text` with every link to one of the workspace's tasks written as the Board's own route, `[label](#/t/T-12)`. */
export async function linkTasks(tx: Tx, ws: WorkspaceId, text: string): Promise<string> {
  const numbers = [...new Set([...text.matchAll(TASK_LINK)].map((m) => Number(m[1])))];
  if (!numbers.length) return text;
  const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and number = any($2::int[])", [ws, numbers]);
  const known = new Set(rows.map((r) => Number(r.number)));
  return outsideCode(text, (prose) => prose.replace(TASK_LINK, (all, n: string) => (known.has(Number(n)) ? `](#/t/${taskIdentifier(Number(n))})` : all)));
}

/** The references to tasks in `text`, by where each starts. */
function refsIn(text: string): Map<number, number> {
  const elsewhere = [...text.matchAll(ELSEWHERE)].map((m) => [m.index, m.index + m[0].length] as const);
  const out = new Map<number, number>();
  for (const m of text.matchAll(REF)) {
    if (OTHER.test(text.slice(Math.max(0, m.index - 24), m.index)) || elsewhere.some(([from, to]) => m.index > from && m.index < to)) continue;
    out.set(m.index, Number(m[1]));
  }
  return out;
}

/** `said` with its task links on the Board and a status suffix, such as `(done)`, after every reference to a closed task. */
export async function annotateClosedTasks(tx: Tx, ws: WorkspaceId, said: string): Promise<string> {
  const text = await linkTasks(tx, ws, said);
  const refs = refsIn(text);
  if (!refs.size) return text;
  const { rows } = await tx.query(`select number, status from core.tasks where workspace_id = $1 and number = any($2::int[]) and ${CLOSED_TASK()}`, [ws, [...new Set(refs.values())]]);
  const closed = new Map(rows.map((r) => [Number(r.number), String(r.status)]));
  // A status the agent already wrote is replaced by the live one (a reopened task loses it).
  return text.replace(REF, (all, n: string, old: string | undefined, at: number) => {
    if (!refs.has(at)) return all;
    const status = closed.get(Number(n));
    const ref = old ? all.slice(0, -old.length) : all;
    return status ? `${ref} (${status})` : ref;
  });
}
