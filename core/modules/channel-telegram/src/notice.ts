import type { HostApi, PlanResult } from "@aidenhq/core-sdk";

// `send_notice` is the kernel notice queue's transport for the owner's Telegram (the connection's `channel.send`): a plan
// the kernel checks and sends over the Bot API with the bot token in the path.

// Telegram's message limit; a notice's own text is at most 4,000, so only its questions can tip it over.
const TEXT_MAX = 4096;
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fit = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 60)}\n\n… (cut here: the full text is on the Board)` : text);

// The owner's private chat, as the kernel's code pairing recorded it on this connection.
async function ownerChat(ctx: HostApi): Promise<string> {
  const paired = await ctx.host("pairing.owner", { connection: "telegram_bot" });
  const chat = isMap(paired) && typeof paired.identity === "string" ? paired.identity : "";
  if (!chat) throw new Error("pair the bot first: no Telegram chat is paired with it yet");
  return chat;
}

export const UNPAIRED = "This bot is private: it answers only its owner. If it's yours, pair it from the Board (Settings, Connections, Telegram).";
const post = (method: string, body: Record<string, unknown>): PlanResult => ({ requests: [{ method: "POST", path: `/bot<token>/${method}`, headers: { "content-type": "application/json" }, body }] });

// "typing…" in the owner's chat while an answer is being written (Telegram shows it for about 5 seconds).
export const sendTyping = async (_input: unknown, ctx: HostApi): Promise<PlanResult> => post("sendChatAction", { chat_id: await ownerChat(ctx), action: "typing" });

// The one fixed line a private chat that isn't the owner's gets.
export function sendUnpaired(input: unknown): PlanResult {
  const chat = isMap(input) && (typeof input.chat_id === "string" || typeof input.chat_id === "number") ? String(input.chat_id) : "";
  if (!/^-?\d{1,20}$/.test(chat)) throw new Error("chat_id is a Telegram chat id");
  return post("sendMessage", { chat_id: chat, text: UNPAIRED });
}

export async function sendNotice(input: unknown, ctx: HostApi): Promise<PlanResult> {
  if (!isMap(input) || typeof input.text !== "string" || !input.text.trim()) throw new Error("a notice carries its text");
  const chat = await ownerChat(ctx);
  const questions = Array.isArray(input.questions) ? input.questions.filter((q): q is string => typeof q === "string") : [];
  const lines = [input.kind === "alert" ? `🚨 Needs you now\n${input.text}` : input.text, ...questions.map((q, i) => `${i + 1}. ${q}`)];
  return { requests: [{ method: "POST", path: "/bot<token>/sendMessage", headers: { "content-type": "application/json" }, body: { chat_id: chat, text: fit(lines.join("\n")), disable_web_page_preview: true } }] };
}

export const NOTICE = { type: "object", required: ["kind", "text"], properties: { kind: { type: "string" }, text: { type: "string" }, task: { type: "string" }, questions: { type: "array", items: { type: "string" } } } };
export const TYPING = { type: "object", properties: {} };
export const UNPAIRED_INPUT = { type: "object", required: ["chat_id"], properties: { chat_id: { type: "string" } } };
