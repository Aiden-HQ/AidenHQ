import type { HostApi, PlanResult } from "@aidenhq/core-sdk";
import { isMap } from "@aidenhq/core-sdk";
import { renderTelegram } from "@aidenhq/core-sdk/official";

// `send_notice` is the kernel notice queue's transport for the owner's Telegram (the connection's `channel.send`): a plan
// the kernel checks and sends over the Bot API with the bot token in the path.

// Telegram's message limit; a notice's own text is at most 4,000, so only its questions can tip it over.
const TEXT_MAX = 4096;
const fit = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 60)}\n\n… (cut here: the full text is on the Board)` : text);

// The owner's private chat, as the kernel's code pairing recorded it on this connection.
async function ownerChat(ctx: HostApi): Promise<string> {
  const paired = await ctx.host("pairing.owner", { connection: "telegram_bot" });
  const chat = isMap(paired) && typeof paired.identity === "string" ? paired.identity : "";
  if (!chat) throw new Error("pair the bot first: no Telegram chat is paired with it yet");
  return chat;
}

export const UNPAIRED = "This bot is private: it answers only its owner. If it's yours, pair it from the Board (Connections, Telegram).";
const post = (method: string, body: Record<string, unknown>): PlanResult => ({ requests: [{ method: "POST", path: `/bot<token>/${method}`, headers: { "content-type": "application/json" }, body }] });

// "typing…" in the owner's chat while an answer is being written (Telegram shows it for about 5 seconds).
export const sendTyping = async (_input: unknown, ctx: HostApi): Promise<PlanResult> => post("sendChatAction", { chat_id: await ownerChat(ctx), action: "typing" });

// The one fixed line a private chat that isn't the owner's gets.
export function sendUnpaired(input: unknown): PlanResult {
  const chat = isMap(input) && (typeof input.chat_id === "string" || typeof input.chat_id === "number") ? String(input.chat_id) : "";
  if (!/^-?\d{1,20}$/.test(chat)) throw new Error("chat_id is a Telegram chat id");
  return post("sendMessage", { chat_id: chat, text: UNPAIRED });
}

// A button's words are what the owner sees and what is sent as their answer: printable ASCII only, so the visible label can't
// differ from the raw one. A longer or odder option simply gets no button (the numbered list still carries it).
const LABEL = /^[\x20-\x7E]{1,64}$/;
const MAX_OPTIONS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Button = { text: string; callback_data: string };

// The decision's own buttons, bound to its id and the first 16 characters of its digest (Telegram's data limit is 64 bytes);
// with others waiting here too, one more row decides them all.
function decisionButtons(d: Record<string, unknown>): Button[][] | undefined {
  if (typeof d.id !== "string" || !UUID.test(d.id) || typeof d.digest !== "string" || !/^[0-9a-f]{16,64}$/.test(d.digest)) return undefined;
  const bound = `${d.id}:${d.digest.slice(0, 16)}`;
  const rows: Button[][] = [[{ text: "Approve", callback_data: `d:a:${bound}` }, { text: "Reject", callback_data: `d:r:${bound}` }]];
  if (typeof d.pending === "number" && d.pending > 1 && d.pending <= 50 && typeof d.before === "number" && Number.isSafeInteger(d.before)) rows.push([{ text: `Approve all ${d.pending}`, callback_data: `D:a:${d.before}:${d.id}` }, { text: `Reject all ${d.pending}`, callback_data: `D:r:${d.before}:${d.id}` }]);
  return rows;
}

// A question's options as one-tap answers on the task the notice is about.
function optionButtons(questions: string[]): Button[][] | undefined {
  if (!questions.length || questions.length > MAX_OPTIONS || questions.some((q) => !LABEL.test(q.trim()))) return undefined;
  return questions.map((q, i) => [{ text: q.trim(), callback_data: `o:${i}` }]);
}

// A module's question (`owner.question`): its buttons, if it has any here, name the question and the option's place, and what it quotes is shown as
// fixed-width text, where Telegram makes no link of an address in it.
function questionBody(q: Record<string, unknown>, text: string): Record<string, unknown> {
  return { text, ...(isMap(q.quote) ? { entities: [{ type: "pre", offset: q.quote.offset, length: q.quote.length }] } : {}) };
}
function questionButtons(q: Record<string, unknown>): { reply_markup?: { inline_keyboard: Button[][] } } {
  const options = Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === "string") : [];
  if (typeof q.id !== "string" || !UUID.test(q.id) || options.length > MAX_OPTIONS || options.some((o) => !LABEL.test(o))) throw new Error("a question names its id and buttons");
  return options.length ? { reply_markup: { inline_keyboard: options.map((o, i) => [{ text: o, callback_data: `q:${String(q.id)}:${i}` }]) } } : {};
}
// How a question ended, on the message that asked it: the buttons go with the edit.
export async function settleQuestion(input: unknown, ctx: HostApi): Promise<PlanResult> {
  const a = isMap(input) ? input : {};
  const sent = isMap(a.sent) && isMap(a.sent.result) ? a.sent.result : {};
  if (typeof a.text !== "string" || typeof a.ended !== "string" || !isMap(a.question) || typeof sent.message_id !== "number") throw new Error("a question's end names the message that asked it");
  const asked = questionBody(a.question, a.text);
  const chat = await ownerChat(ctx);
  // Paired anew since: a message id means another message in another chat.
  if (!isMap(sent.chat) || String(sent.chat.id) !== chat) throw new Error("the question was asked in a chat that is no longer the owner's");
  return post("editMessageText", { chat_id: chat, message_id: sent.message_id, ...asked, text: `${a.text}\n\n${a.ended}`, disable_web_page_preview: true });
}

const ENTITY: Record<string, string> = { textEntityTypeBold: "bold", textEntityTypeItalic: "italic", textEntityTypeCode: "code", textEntityTypePre: "pre", textEntityTypeBlockQuote: "blockquote", textEntityTypeTextUrl: "text_link" };

// The agent's Markdown as text and the Bot API's own formatting ranges, never a parse mode: text an agent passes on can't form markup
// of its own (a button, a mention, an image Telegram would fetch).
function formatted(markdown: string): { text: string; entities?: Record<string, unknown>[] } {
  const r = renderTelegram(markdown);
  // Telegram refuses an empty message (only markup, as an empty code block) and one past its limit (a table's empty cells grow).
  if (!r.text.trim() || r.text.length > TEXT_MAX) return { text: markdown };
  const entities = r.entities.map(({ offset, length, type }) => ({ type: ENTITY[String(type._)], offset, length, ...(type.url === undefined ? {} : { url: type.url }) }));
  return { text: r.text, ...(entities.length ? { entities } : {}) };
}

export async function sendNotice(input: unknown, ctx: HostApi): Promise<PlanResult> {
  if (!isMap(input) || typeof input.text !== "string" || !input.text.trim()) throw new Error("a notice carries its text");
  const chat = await ownerChat(ctx);
  if (isMap(input.question)) return post("sendMessage", { chat_id: chat, ...questionBody(input.question, input.text), disable_web_page_preview: true, ...questionButtons(input.question) });
  const questions = Array.isArray(input.questions) ? input.questions.filter((q): q is string => typeof q === "string") : [];
  const lines = [input.kind === "alert" ? `\u{1F6A8} Needs you now\n${input.text}` : input.text, ...questions.map((q, i) => `${i + 1}. ${q}`)];
  const text = fit(lines.join("\n"));
  const rows = isMap(input.decision) ? decisionButtons(input.decision) : typeof input.task === "string" ? optionButtons(questions) : undefined;
  // Buttons only beside the whole text: a cut notice (the Board holds the rest) carries none.
  const markup = rows && text === lines.join("\n") ? { reply_markup: { inline_keyboard: rows } } : {};
  // A decision's words go as composed: a tap is checked against them.
  const body = isMap(input.decision) ? { text } : formatted(text);
  return { requests: [{ method: "POST", path: "/bot<token>/sendMessage", headers: { "content-type": "application/json" }, body: { chat_id: chat, ...body, disable_web_page_preview: true, ...markup } }] };
}

export const NOTICE = { type: "object", required: ["kind", "text"], properties: { kind: { type: "string" }, text: { type: "string" }, task: { type: "string" }, questions: { type: "array", items: { type: "string" } }, decision: { type: "object" }, page: { type: "string" }, question: { type: "object" } } };
export const SETTLE = { type: "object", required: ["text", "ended", "sent", "question"], properties: { text: { type: "string" }, ended: { type: "string" }, page: { type: "string" }, sent: { type: "object" }, question: { type: "object" } } };
export const TYPING = { type: "object", properties: {} };
export const UNPAIRED_INPUT = { type: "object", required: ["chat_id"], properties: { chat_id: { type: "string" } } };
