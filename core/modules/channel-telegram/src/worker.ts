import { defineModule, type HostApi, type PlanResult } from "@aidenhq/core-sdk";

// channel-telegram on the new core: `send_notice` is the kernel notice queue's transport for the owner's Telegram (the
// connection's `channel.send`), a plan the kernel checks and sends over the Bot API with the bot token in the path.
// Inbound chat, one-tap buttons and voice are phase 4's and 5's.

const TEXT_MAX = 3500;
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fit = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 100)}\n\n… (cut here: the full text is on the board)` : text);

async function sendNotice(input: unknown, ctx: HostApi): Promise<PlanResult> {
  if (!isMap(input) || typeof input.text !== "string" || !input.text.trim()) throw new Error("a notice carries its text");
  // The owner's private chat, as the kernel's code pairing recorded it on this connection.
  const paired = await ctx.host("pairing.owner", { connection: "telegram_bot" });
  const chat = isMap(paired) && typeof paired.identity === "string" ? paired.identity : "";
  if (!chat) throw new Error("pair the bot first: no Telegram chat is paired with it yet");
  const questions = Array.isArray(input.questions) ? input.questions.filter((q): q is string => typeof q === "string") : [];
  const lines = [input.kind === "alert" ? `🚨 Needs you now\n${input.text}` : input.text, ...questions.map((q, i) => `${i + 1}. ${q}`)];
  return { requests: [{ method: "POST", path: "/bot<token>/sendMessage", headers: { "content-type": "application/json" }, body: { chat_id: chat, text: fit(lines.join("\n")), disable_web_page_preview: true } }] };
}

const NOTICE = { type: "object", required: ["kind", "text"], properties: { kind: { type: "string" }, text: { type: "string" }, task: { type: "string" }, questions: { type: "array", items: { type: "string" } } } };

export default defineModule({
  hooks: { tools: () => ({ telegram_bot: { send_notice: { description: "A notice to the owner's own paired Telegram chat (the kernel's notice queue sends these).", input_schema: NOTICE } } }) },
  plans: { telegram_bot: { send_notice: sendNotice } },
});
