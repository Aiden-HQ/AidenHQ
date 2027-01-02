// Pure: what a run's final words say. A final that leaks tool-call markup is named, never repaired: it goes back up to twice.
// [R:core.strict-output]

export const NO_REPLY = "NO_REPLY";
// A final that wrote a tool call as text goes back on the same thread; its markup is never posted.
export const MARKUP_CONTINUE = "Your last answer held tool-call markup as text, so that call was not run. Make the call through your tools now, then answer in plain words.";
/** A turn that ended on its reasoning alone, after any calls it made. A chat's person is owed words; a task may end silent. */
export const emptyContinue = (chat: boolean) => `Your last turn ended with no final message. The calls it made stand, so don't repeat them: make the next call you meant to make, or give your answer.${chat ? "" : ` If there is nothing left to say, end with exactly ${NO_REPLY}.`}`;

// The element names a model writes as a tool call when it leaks call markup into its text, the DSML spelling included.
// The DSML prefix may carry spaces (`<｜DSML｜ invoke`), and its own wrapper is `calls`.
const CALL_MARKUP = /<\/?\s*(?:[｜|]*\s*DSML\s*[｜|]*\s*(?:calls|tool_call|tool_calls|function_calls|invoke)|(?:tool_call|tool_calls|function_calls|invoke))\b[^<>]*>/i;

/** Spans of fenced code (``` or ~~~): a fenced example is the reply's own words about a call. */
function fenceSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  let open: { at: number; mark: string; len: number } | undefined;
  for (const m of text.matchAll(/^[ \t]*(`{3,}|~{3,})[^\n]*$/gm)) {
    const run = m[1] ?? "";
    const at = m.index ?? 0;
    if (!open) {
      open = { at, mark: run.charAt(0), len: run.length };
      continue;
    }
    if (run.charAt(0) === open.mark && run.length >= open.len && m[0].trim() === run) {
      spans.push([open.at, at + m[0].length]);
      open = undefined;
    }
  }
  if (open) spans.push([open.at, text.length]);
  return spans;
}

// A code span, closed on its own line by a run of as many backticks as opened it.
const INLINE_CODE = /(?<![`\\])(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;

/** Whether the text carries tool-call markup outside its code, fenced or inline. */
export function leaksMarkup(text: string): boolean {
  let outside = text;
  for (const [a, b] of fenceSpans(text).reverse()) outside = outside.slice(0, a) + outside.slice(b);
  return CALL_MARKUP.test(outside.replace(INLINE_CODE, ""));
}
