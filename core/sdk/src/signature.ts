// The agent-signature rule, shared by the kernel (which signs and checks every send) and adapters (which refuse a send
// that does not end with the signature the kernel authorized).

const lastLine = (t: string) => t.slice(t.lastIndexOf("\n") + 1);
// Code shows a tag literally, so a `<blockquote>` inside a fenced block (fences on their own lines) or a single-backtick
// span opens no quotation. Anything else stays prose, so an unusual delimiter can only make a footer read as quoted.
const prose = (text: string) => text.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, "").replace(/(?<!`)`(?!`)[^`\n]*(?<!`)`(?!`)/g, "");
// Words after an unclosed `<blockquote>` are a quotation, so a signature there is not the text's own.
const openQuote = (text: string) => {
  const t = prose(text);
  return (t.match(/<blockquote\b/gi)?.length ?? 0) > (t.match(/<\/blockquote>/gi)?.length ?? 0);
};

/** Whether `text` ends with `signature` as its own closing paragraph, unquoted. An empty signature never matches. */
export function endsSigned(signature: string, text: string): boolean {
  const t = text.trimEnd();
  if (!signature || !t.endsWith(signature)) return false;
  const before = t.slice(0, t.length - signature.length);
  return (!before || before.endsWith("\n\n")) && !/^\s*>/.test(lastLine(t)) && !openQuote(before);
}
