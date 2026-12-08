// Untrusted text as data: the fence itself lives in the SDK (adapters use it too); the rest is the loop's.
export { FENCE_CLOSE, FENCE_OPEN, fence } from "@aidenhq/core-sdk/fence";

// HTML comments are invisible on the Board, so text hidden in them never reaches the model as if a person had shown it.
export const stripHidden = (text: string) => text.replace(/<!--[\s\S]*?-->/g, "");

/** The first `max` UTF-16 units at most, never splitting a surrogate pair (Postgres refuses a lone one in jsonb). */
export const head = (text: string, max: number) => text.slice(0, text.length > max && /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max);

/** At most `max` UTF-16 units, saying how many code cut. */
export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = head(text, max);
  return `${kept}…(cut ${text.length - kept.length} chars)`;
}

// How much of a task's conversation a run reads, in both runtimes (legacy dispatch's `threadSection`): each comment cut to
// THREAD_EACH characters, the newest kept until THREAD_BUDGET, the older ones left out and counted.

export const THREAD_EACH = 6000;
export const THREAD_BUDGET = 40_000;

/** One comment as a run reads it: cut at THREAD_EACH characters, saying so. */
export const cutComment = (s: string) => (s.length > THREAD_EACH ? `${head(s, THREAD_EACH)}\n… (cut)` : s);

/** The note a run reads where older comments were left out for length; "" when none were. */
export const leftOut = (n: number) => (n ? `(${n} older comment${n === 1 ? "" : "s"} left out for length.)` : "");
