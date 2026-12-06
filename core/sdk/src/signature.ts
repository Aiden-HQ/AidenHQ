// Whether a message ends with an agent's signature as its own closing paragraph, unquoted. The kernel signs with it and
// checks it again before sending; a credential-holding adapter checks it on every send it accepts.

const lastLine = (t: string) => t.slice(t.lastIndexOf("\n") + 1);
// Words after an unclosed `<blockquote>` are a quotation, so a signature there is not the text's own.
const openQuote = (text: string) => (text.match(/<blockquote\b/gi)?.length ?? 0) > (text.match(/<\/blockquote>/gi)?.length ?? 0);

/** `text` ends with `signature` on its own paragraph, outside any quote. */
export function endsSigned(signature: string, text: string): boolean {
  const t = text.trimEnd();
  if (!signature || !t.endsWith(signature)) return false;
  const before = t.slice(0, t.length - signature.length);
  return (!before || before.endsWith("\n\n")) && !/^\s*>/.test(lastLine(t)) && !openQuote(before);
}
