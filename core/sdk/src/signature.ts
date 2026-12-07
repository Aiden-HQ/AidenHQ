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

/** `text` cut so that it takes at most `bytes` UTF-8 bytes inside a JSON string (escapes counted), on a character
 *  boundary, ending in an ellipsis when cut: the one clip a module and the kernel's `verify.content.clip` agree on (a
 *  push payload is JSON with a hard size limit). */
export function clipText(text: string, bytes: number): string {
  const enc = new TextEncoder();
  const size = (s: string) => enc.encode(JSON.stringify(s)).length - 2;
  if (size(text) <= bytes) return text;
  let out = "";
  let n = 0;
  for (const ch of text) {
    const b = size(ch);
    if (n + b > bytes - 3) break;
    out += ch;
    n += b;
  }
  return `${out}…`;
}

// A tool's signed field is a top-level argument or a dotted path into one (Confluence's `body.value`).
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The value at the signed field's path, or undefined when the path is not there. */
export function fieldAt(args: unknown, field: string): unknown {
  let at: unknown = args;
  for (const key of field.split(".")) at = isMap(at) ? Object.getOwnPropertyDescriptor(at, key)?.value : undefined;
  return at;
}

/** A copy of `args` with the signed field's path set to `value`; every object on the path is copied, nothing else is. */
export function withField(args: Record<string, unknown>, field: string, value: string): Record<string, unknown> {
  const [key = "", ...rest] = field.split(".");
  if (!rest.length) return { ...args, [key]: value };
  const inner = Object.getOwnPropertyDescriptor(args, key)?.value;
  return { ...args, [key]: withField(isMap(inner) ? inner : {}, rest.join("."), value) };
}
