// Copied from modules/meetings/connections/ops-mcp/src/render/extraction.ts (both copies take any fix until phase 9). The
// Zod schema became the `meeting_publish` input schema in worker.ts, which the kernel checks before the worker runs.
import { createHash } from "node:crypto";

// `mine`: the extractor's judgment that the owner is this action's owner; `due`: the deadline as an ISO date resolved against the
// meeting's date; `asked_by_owner`: the owner is the one who gave the instruction; `owed_to_owner`: the extractor's judgment that the owner is due the deliverable, or asked for it or agreed to track it; `same_as`: the key of a stored action this one restates (a late companion document). `key` is ours.
export type Action = { owner: string | null; action: string; key?: string; deadline: string | null; source_quote?: string; mine?: boolean; owed_to_owner?: boolean; asked_by_owner?: boolean; due?: string | null; same_as?: string };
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

const normalized = (a: Action): string => `${(a.owner ?? "").trim().toLowerCase()}|${a.action.toLowerCase().replace(/\s+/g, " ").trim()}`;

/** The extraction as the extractor wrote it: keys are ours and never part of its content or hash. */
export const withoutKeys = (x: Extraction): Extraction => ({ ...x, actions: x.actions.map(({ key: _drop, ...a }) => a) });

/**
 * Each action keeps one key for the life of the meeting, so a filed action is never filed again. An action the extractor names
 * as restating a stored one (`same_as`, a key code checks is stored and unclaimed) takes that key, as does one whose owner and
 * wording match a stored action exactly once normalised; anything else is new and gets `actionKey(owner, action)`. Only stored
 * keys are honoured: an extractor's own text never supplies one. `stored` is every action the meeting ever published.
 */
export function keyedActions(actions: Action[], stored: Action[]): Action[] {
  const byKey = new Map(stored.map((s) => [s.key ?? actionKey(s.owner, s.action), s]));
  const claimed = new Set<string>();
  const keys: (string | undefined)[] = actions.map(() => undefined);
  const claim = (i: number, key: string): void => {
    if (keys[i] !== undefined || claimed.has(key) || !byKey.has(key)) return;
    claimed.add(key);
    keys[i] = key;
  };
  actions.forEach((a, i) => a.same_as !== undefined && claim(i, a.same_as));
  actions.forEach((a, i) => {
    for (const [key, s] of byKey) if (keys[i] === undefined && normalized(s) === normalized(a)) claim(i, key);
  });
  return actions.map(({ same_as: _drop, ...a }, i) => ({ ...a, key: keys[i] ?? actionKey(a.owner, a.action) }));
}
