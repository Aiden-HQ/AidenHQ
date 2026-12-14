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

/** The text formats a signed field is written in: `markdown` (the template as written), `mrkdwn` (Slack: `<url|label>`) and
 *  `plain` (no link markup: `label (url)`). A tool declares its own as `sign_as`; the kernel signs in it, so the footer reads
 *  right in the channel without the module touching the signed text. */
export const SIGN_AS = ["markdown", "mrkdwn", "plain"] as const;
export type SignAs = (typeof SIGN_AS)[number];
const MD_LINK = /\[([^\]\n]*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;
const slackText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A signature (written with markdown links) in `as`'s link syntax. */
export function signatureAs(signature: string, as: SignAs): string {
  if (as === "markdown") return signature;
  return signature.replace(MD_LINK, (_, label: string, url: string) =>
    as === "mrkdwn" ? `<${slackText(url)}|${slackText(label)}>` : label === url || !label ? url : `${label} (${url})`,
  );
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

// A tool's signed fields: `signs` lists one or more paths, comma-separated. A path is a top-level argument or a dotted path
// into one (Confluence's `body.value`); a `[]` after a key means every item of that list (`comments[].body`). The first
// path is the tool's main text (what a plan's `verify.content` names and what a write receipt matches on).
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const holds = (v: unknown, key: string): v is Record<string, unknown> | unknown[] => (Array.isArray(v) ? /^\d+$/.test(key) : isMap(v));

/** The declared paths of a tool's `signs`. */
export const signedPaths = (signs: string): string[] => signs.split(",").map((p) => p.trim()).filter(Boolean);

/** The value at a path, or undefined when the path is not there. A path with `[]` is not one value: expand it first. */
export function fieldAt(args: unknown, field: string): unknown {
  let at: unknown = args;
  for (const key of field.split(".")) at = holds(at, key) ? Object.getOwnPropertyDescriptor(at, key)?.value : undefined;
  return at;
}

/** The concrete paths (`comments.0.body`) a declared path names in `args`: one for a plain path that is there, one per list
 *  item for a `[]` path; none when the path is absent. A signed field's value is whatever is there, so an item without it is
 *  skipped by the caller's own schema, not here. */
export function expandField(args: unknown, field: string): string[] {
  let paths = [""];
  for (const seg of field.split(".")) {
    const next: string[] = [];
    for (const base of paths) {
      const at = base ? fieldAt(args, base) : args;
      if (seg.endsWith("[]")) {
        const key = seg.slice(0, -2);
        const list = holds(at, key) ? Object.getOwnPropertyDescriptor(at, key)?.value : undefined;
        if (Array.isArray(list)) list.forEach((_, i) => next.push(`${base ? `${base}.` : ""}${key}.${i}`));
      } else if (holds(at, seg) && Object.getOwnPropertyDescriptor(at, seg) !== undefined) next.push(`${base ? `${base}.` : ""}${seg}`);
    }
    paths = next;
  }
  return paths;
}

/** Every concrete path a tool's `signs` names in `args`. */
export const signedFieldsIn = (args: unknown, signs: string): string[] => signedPaths(signs).flatMap((p) => expandField(args, p));

// A copy of `node` with the path's last key set to `value`; every object or list on the path is copied, nothing else is.
function setIn(node: unknown, keys: string[], value: string): Record<string, unknown> | unknown[] {
  const [key = "", ...rest] = keys;
  const set = rest.length ? setIn(holds(node, key) ? Object.getOwnPropertyDescriptor(node, key)?.value : undefined, rest, value) : value;
  if (Array.isArray(node)) return node.map((v, i) => (i === Number(key) ? set : v));
  return { ...(isMap(node) ? node : {}), [key]: set };
}

/** A copy of `args` with the concrete path set to `value`; every object or list on the path is copied, nothing else is. */
export function withField(args: Record<string, unknown>, field: string, value: string): Record<string, unknown> {
  const out = setIn(args, field.split("."), value);
  return isMap(out) ? out : args;
}
