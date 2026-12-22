// What read aloud says of a reply: its words, with no markdown, code blocks, tables or addresses.
import { marked, type Token } from "marked";

const address = /\b(?:https?:\/\/|www\.)\S+/g;

function words(tokens: Token[] | undefined): string {
  return (tokens ?? []).map(said).join("");
}

// Left out whole.
const SILENT = new Set(["code", "table", "image", "html", "hr", "def"]);
// End a line, so the voice pauses.
const BLOCKS = new Set(["heading", "paragraph", "blockquote"]);

function said(t: Token): string {
  if (SILENT.has(t.type)) return "";
  if (t.type === "space" || t.type === "br") return "\n";
  // A link reads as its label; one whose label is the address itself is left out.
  if (t.type === "link" && t.text === t.href) return "";
  if (t.type === "list" && "items" in t && Array.isArray(t.items)) return t.items.map((item: Token) => `${said(item).trim()}\n`).join("");
  if ("tokens" in t && t.tokens) return BLOCKS.has(t.type) ? `${words(t.tokens)}\n` : words(t.tokens);
  return "text" in t ? String(t.text) : "";
}

export function speakable(markdown: string): string {
  return words(marked.lexer(markdown))
    .replace(address, "")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n\s*/g, "\n")
    .trim();
}

/** The text in pieces of at most `max` characters, cut after a sentence or a line where one fits. */
export function pieces(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const sentence = Math.max(...[". ", "? ", "! ", "\n"].map((end) => head.lastIndexOf(end)));
    const at = sentence > max / 4 ? sentence + 1 : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}
