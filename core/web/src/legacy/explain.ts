// Types the web reads from the legacy board server's explain.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export type DeciderKind = "code" | "reviewer" | "owner" | "pending-reviewer" | "pending-owner" | "none";

export interface Explanation {
  id: string;
  sentence: string;
  /** Who decided (or decides), as a kind and in words, with the reviewer models named on its stamp. */
  decider: { kind: DeciderKind; words: string; models: string[] };
  /** The record's path from filing to now, one plain sentence a step. */
  path: string[];
  /** Why it was tiered as it was: the tier, the tier on its merits, the rule's code and words, the requester's reason, the cap. */
  tier: { tier: number; merit: number | null; rule: string | null; ruleWords: string | null; reason: string; cap: string | null };
  /** The AI reviewer's note, its reason code and the code in words. */
  review: { note: string; code: string | null; codeWords: string | null } | null;
  /** The owner's reason for a no, in their words. */
  ownerReason: string | null;
  /** What was asked: the task and a delegating parent's own words, as the reviewer reads them, from the task as it reads now. */
  asked: string | null;
  changes: string;
  details: string;
  outcome: { ok: boolean; text: string } | null;
}
