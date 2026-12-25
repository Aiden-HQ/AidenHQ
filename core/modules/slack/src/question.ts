// A module's question (`owner.question`) as a Slack message: drawn here, and read back from a press on it. Its words and the
// quote are `rich_text`, which Slack shows literally: nothing in them forms a mention, a page or formatting, and only the
// links put here are links. The kernel takes a tap only with the words it sat under, so the two directions must agree.
import { isMap } from "@aidenhq/core-sdk";

/** A button's action id is this and the option's place; its value names the question. */
export const QUESTION_TAP = "owner_question:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// What the owner sees must be what is sent: printable ASCII, at most Slack's button length.
const LABEL = /^[\x20-\x7E]{1,75}$/;
// A web address in the module's words or the kernel's (a local install's Board is http).
const LINK = /(https?:\/\/[^\s<>"|]+)/;

type Block = Record<string, unknown>;
const literal = (text: string): Block => ({ type: "text", text });
const count = (s: string, c: string) => s.split(c).length - 1;
// Without the punctuation, and the brackets nothing opens, that only end its sentence.
function address(found: string): string {
  let url = found;
  while (/[.,;:!?'\]}]$/.test(url) || (url.endsWith(")") && count(url, ")") > count(url, "("))) url = url.slice(0, -1);
  return url;
}
// Split on the captured address, so every other part is one.
const linked = (text: string): Block[] =>
  text.split(LINK).flatMap((part, i) => {
    if (!part) return [];
    if (!(i % 2)) return [literal(part)];
    const url = address(part);
    return [{ type: "link", url }, ...(url === part ? [] : [literal(part.slice(url.length))])];
  });
const unmarked = (quote: string) => quote.split("\n").map((l) => l.replace(/^> /, "")).join("\n");
const marked = (quote: string) => quote.split("\n").map((l) => `> ${l}`).join("\n");

const quoteAt = (question: Block): number | undefined => (isMap(question.quote) && typeof question.quote.offset === "number" ? question.quote.offset : undefined);

// The words before the quote, and the kernel's after it (where to answer, when there are no buttons).
function parts(text: string, question: Block): { words: string; quoted?: string; after: string } {
  const q = isMap(question.quote) ? question.quote : undefined;
  if (typeof q?.offset !== "number" || typeof q.length !== "number") return { words: text, after: "" };
  return { words: text.slice(0, q.offset - 2), quoted: text.slice(q.offset, q.offset + q.length), after: text.slice(q.offset + q.length).trim() };
}

/** The message without what it quotes: Slack links any address in a message's fallback words, so they are never anyone else's. */
export function questionWords(text: string, question: Block): string {
  const { words, after } = parts(text, question);
  return after ? `${words}\n\n${after}` : words;
}

/** `text` is the whole message and `quote` where the quoted words are in it, each line marked. */
export function questionBlocks(text: string, question: Block): Block[] {
  const { words, quoted, after } = parts(text, question);
  const section = (t: string) => ({ type: "rich_text_section", elements: linked(t) });
  const quote = quoted === undefined ? [] : [{ type: "rich_text_quote", elements: [literal(unmarked(quoted))] }];
  return [{ type: "rich_text", elements: [section(words), ...quote] }, ...(after ? [{ type: "rich_text", elements: [section(after)] }] : [])];
}

/** The options as buttons; none when the owner's Phone approvals keep answers on the Board. */
export function questionButtons(question: Block): Block[] {
  const { id } = question;
  const options = Array.isArray(question.options) ? question.options.filter((o): o is string => typeof o === "string") : [];
  if (typeof id !== "string" || !UUID.test(id) || options.length > 5 || options.some((o) => !LABEL.test(o))) throw new Error("a question names its id and buttons");
  return options.length
    ? [{ type: "actions", elements: options.map((o, i) => ({ type: "button", action_id: `${QUESTION_TAP}${i}`, text: { type: "plain_text", text: o, emoji: false }, value: id })) }]
    : [];
}

const maps = (v: unknown): Block[] => (Array.isArray(v) ? v.filter(isMap) : []);
// Slack may hand an emoji back as its own element, naming its code points.
const shownAs = (e: Block): string =>
  typeof e.text === "string" ? e.text : typeof e.url === "string" ? e.url : typeof e.unicode === "string" ? String.fromCodePoint(...e.unicode.split("-").map((c) => parseInt(c, 16))) : "";

/** What a press names: the question, the option's place, the button's own words and the words it sat under. */
export function questionPress(action: string, value: string, message: unknown): { question: string; option: number; label: string; shown: string } | undefined {
  const option = Number(action.slice(QUESTION_TAP.length));
  if (!UUID.test(value) || !Number.isInteger(option) || option < 0 || option > 2) return undefined;
  const blocks = maps(isMap(message) ? message.blocks : undefined);
  const button = blocks.flatMap((b) => (b.type === "actions" ? maps(b.elements) : [])).find((e) => e.action_id === action && e.value === value);
  const label = isMap(button?.text) && typeof button.text.text === "string" ? button.text.text : "";
  const [words, quote] = maps(blocks.find((b) => b.type === "rich_text")?.elements).map((part) => maps(part.elements).map(shownAs).join(""));
  const shown = quote === undefined ? (words ?? "") : `${words}\n\n${marked(quote)}`;
  return { question: value, option, label: label.slice(0, 100), shown: shown.slice(0, 8_000) };
}
