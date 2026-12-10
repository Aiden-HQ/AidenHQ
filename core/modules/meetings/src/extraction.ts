// Copied from modules/meetings/connections/ops-mcp/src/render/extraction.ts (both copies take any fix until phase 9). The
// Zod schema became the `meeting_publish` input schema in worker.ts, which the kernel checks before the worker runs.
import { createHash } from "node:crypto";

export type Action = { owner: string | null; action: string; key?: string; deadline: string | null; source_quote?: string };
export type Extraction = {
  summary: string;
  decisions: { text: string; kind: "explicit" | "probable" }[];
  actions: Action[];
  keep_as_prose?: string[];
  open_questions: string[];
  context: string[];
  people: string[];
  topics: string[];
};

/** An action's dedup key: its owner and wording, normalised. Persisted at first publish so a re-extraction keeps it. */
export const actionKey = (owner: string | null | undefined, action: string): string =>
  createHash("sha256").update(`${(owner ?? "").toLowerCase()}|${action.toLowerCase().replace(/\s+/g, " ").trim()}`).digest("hex").slice(0, 12);

/** Neutralizes model-supplied text before it enters markdown: HTML comments are removed (so markers can't be forged), newlines flattened (no injected headings or frontmatter), leading heading/quote/list syntax escaped. */
export function inline(text: string): string {
  return text
    .replace(/<!--|-->/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^([#>]|-{3,}|\*{3,})/, "\\$1");
}

export function paragraph(text: string): string {
  return text
    .replace(/<!--|-->/g, "")
    .split(/\n{2,}/)
    .map((p) => inline(p))
    .filter(Boolean)
    .join("\n\n");
}

export const NO_CONTENT_SUMMARY = "No content captured in this recording; the source document was empty or contained no usable transcript.";

/** The stub published when a matched source's document has no usable text, so the meeting stays in `src_meetings`. Never produced from source text. */
export function stubExtraction(summary = NO_CONTENT_SUMMARY): Extraction {
  return { summary: summary || NO_CONTENT_SUMMARY, decisions: [], actions: [], open_questions: [], context: [], people: [], topics: [] };
}

export function hasUsableText(text: string | undefined): boolean {
  return (text ?? "").trim().length > 0;
}

const owner = (a: Action): string => (a.owner ?? "").trim().toLowerCase();
const normalized = (a: Action): string => `${owner(a)}|${a.action.toLowerCase().replace(/\s+/g, " ").trim()}`;

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "out", "onto", "over", "about", "a", "an", "of", "to", "in", "on", "by", "at", "as", "be", "is"]);
const NEGATION = /\b(not|never|no|without|cancel|instead|stop|avoid)\b|n't\b/i;
/** Opposing verbs: the same context with one of these swapped asks for the opposite outcome. */
const OPPOSITE = [
  ["approve", "reject"], ["approve", "deny"], ["accept", "refuse"], ["accept", "reject"],
  ["send", "hold"], ["publish", "withdraw"], ["start", "halt"], ["continue", "discontinue"],
  ["confirm", "revoke"], ["renew", "terminate"], ["include", "exclude"], ["raise", "lower"],
  ["increase", "decrease"], ["keep", "remove"], ["allow", "forbid"],
] as const;
const tokens = (text: string): string[] => text.toLowerCase().replace(/'/g, "").split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w));

/** A reworded action is the same one only when its owner is unchanged, no number or negation moved, and most of its wording survives. */
function reworded(a: Action, s: Action): boolean {
  if (owner(a) !== owner(s)) return false;
  if (NEGATION.test(a.action) !== NEGATION.test(s.action)) return false;
  const [x, y] = [new Set(tokens(a.action)), new Set(tokens(s.action))];
  if (!x.size || !y.size) return false;
  // A numbered identifier (quarter, version, count, "Q1" vs "Q2") is a distinct ask: all of one side's must be in the other.
  if ([...x].some((t) => /\d/.test(t) && !y.has(t)) || [...y].some((t) => /\d/.test(t) && !x.has(t))) return false;
  // Opposite verbs share their context, so similarity alone would merge them.
  if (OPPOSITE.some(([p, q]) => (x.has(p) && y.has(q)) || (x.has(q) && y.has(p)))) return false;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared) >= 0.6;
}

/** The extraction as the extractor wrote it: keys are ours and never part of its content or hash. */
export const withoutKeys = (x: Extraction): Extraction => ({ ...x, actions: x.actions.map(({ key: _drop, ...a }) => a) });

/**
 * Each action keeps one key for the life of the meeting. A stored action's wording that survived a
 * re-extraction keeps its key wherever it moved, and a reworded one keeps it when its owner and most
 * of its wording are unchanged. Only an action with no such stored predecessor is new and gets
 * `actionKey(owner, action)`, so a completed action is never re-filed under a new marker. Only
 * stored keys are honoured: an extractor's own text never supplies one.
 */
export function keyedActions(actions: Action[], stored: Action[]): Action[] {
  const claimed = new Set<number>();
  const keys: (string | undefined)[] = actions.map(() => undefined);
  const claim = (i: number, match: (s: Action, j: number) => boolean): void => {
    if (keys[i] !== undefined) return;
    const at = stored.findIndex((s, j) => !claimed.has(j) && match(s, j));
    if (at < 0) return;
    claimed.add(at);
    keys[i] = stored[at]!.key ?? actionKey(stored[at]!.owner, stored[at]!.action);
  };
  actions.forEach((a, i) => claim(i, (s) => normalized(s) === normalized(a)));
  actions.forEach((a, i) => claim(i, (s) => reworded(a, s)));
  return actions.map((a, i) => ({ ...a, key: keys[i] ?? actionKey(a.owner, a.action) }));
}
