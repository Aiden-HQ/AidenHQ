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
