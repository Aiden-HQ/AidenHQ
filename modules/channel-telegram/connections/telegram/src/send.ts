// channel-telegram as a transport of the owner's router (owner-channel): POST /transport/send is one message to the owner's
// Telegram, rendered here (escaped HTML with a small formatting subset, telegram.ts) with its one-tap buttons; a message about
// a chat is headed with its agent and remembered, so the owner's Telegram reply continues that chat.
import type { Store } from "./store.js";
import { answerMarkup, buttonsMarkup, escape, toTelegramHtml } from "./telegram.js";

export interface TgConfig {
  telegramToken?: string;
  telegramChatId?: string;
  taskUrl?: string;
  boardUrl?: string; // the board's https address (BOARD_LAN_URL): in-app `#/route` links resolve against it
}
export type Message = { kind: string; text: string; head?: { agent: string; task: string; issue: string }; actions?: string[]; asks?: boolean; answer?: { options: string[]; since: string };
  inert?: string[];
  card?: { id: string; identifier: string; sentence: string; url: string } };

// A reply sent soon after another, with no new message from the owner in between (two wakes answering the same question,
// "working on it" then "done"), replaces the earlier Telegram message instead of stacking a second one. It goes as a
// new message (an edit wouldn't notify them) and the earlier one is deleted.
const EDIT_WINDOW_MS = 2 * 60_000;
export function markOwnerMessage(store: Store, now = Date.now()): void {
  store.setKv("owner:last_in", String(now));
}

const fit = (text: string) => (text.length > 3500 ? `${text.slice(0, 3400)}\n\n… (cut here: the full text is on the board)` : text);

export async function postTelegram(cfg: TgConfig, text: string, markup?: unknown, store?: Store, now = Date.now(), chat?: { identifier: string; issueId: string; agentName: string }, out?: { id?: number }, asks = false): Promise<boolean> {
  if (!cfg.telegramToken || !cfg.telegramChatId) return false;
  const prev = store ? (JSON.parse(store.getKv("tg:last_out") || "null") as { at: number; id: number; buttons?: boolean; task?: string } | null) : null;
  // A message with buttons or questions is an open choice: never deleted. Only a reply in the same chat replaces one (two
  // notices or alerts never do).
  const replace = chat && prev && !prev.buttons && prev.task === chat.identifier && now - prev.at < EDIT_WINDOW_MS && prev.at > Number(store!.getKv("owner:last_in") ?? 0);
  const head = chat ? { html: `<b>${escape(chat.agentName)}</b> · ${escape(chat.identifier)}\n`, plain: `${chat.agentName} · ${chat.identifier}\n` } : { html: "", plain: "" };
  const call = (method: string, body: Record<string, unknown>) =>
    fetch(`https://api.telegram.org/bot${cfg.telegramToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: cfg.telegramChatId, ...body }),
    // ignore: a failed Telegram call reads as no answer; the caller sees the missing reply
    }).catch(() => null);
  const send = (body: Record<string, unknown>) => call("sendMessage", { disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}), ...body });
  let res = await send({ text: head.html + toTelegramHtml(fit(text), cfg.taskUrl, cfg.boardUrl), parse_mode: "HTML" });
  if (!res?.ok) res = await send({ text: head.plain + fit(text) });
  if (!res?.ok) return false;
  if (replace) await call("deleteMessage", { message_id: prev!.id });
  const id = Number(((await res.json().catch(() => ({}))) as any)?.result?.message_id);
  // The window runs from the first message of a burst, so a steady stream still lands as separate messages.
  if (out && Number.isFinite(id)) out.id = id;
  if (store && Number.isFinite(id)) {
    store.setKv("tg:last_out", JSON.stringify({ at: replace ? prev!.at : now, id, buttons: Boolean(markup) || asks, ...(chat ? { task: chat.identifier } : {}) }));
    if (chat) store.setThread("telegram", cfg.telegramChatId, String(id), chat.issueId);
  }
  return true;
}

/** Replaces a sent message's text and drops its buttons. False for a failure worth retrying; true also when Telegram says the edit can never apply (message gone, unchanged, too old). */
export async function editTelegram(cfg: TgConfig, messageId: number, text: string): Promise<boolean> {
  const res = await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/editMessageText`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: cfg.telegramChatId, message_id: messageId, text: toTelegramHtml(fit(text), cfg.taskUrl, cfg.boardUrl), parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }),
  // ignore: a failed Telegram call reads as no answer; the caller sees the missing reply
  }).catch(() => null);
  if (res?.ok) return true;
  // ignore: a failed Telegram call reads as no answer
  const why = String(((await res?.json().catch(() => null)) as { description?: string } | null)?.description ?? "");
  return /message to edit not found|message is not modified|message can't be edited/i.test(why);
}

export async function transportSend(cfg: TgConfig, store: Store, m: Message, now = Date.now()): Promise<{ sent: boolean; off?: true }> {
  if (!cfg.telegramToken || !cfg.telegramChatId) return { sent: false, off: true };
  const text = m.kind === "alert" ? `🚨 Needs you now\n${m.text}` : m.text;
  const chat = m.head ? { identifier: m.head.task, issueId: m.head.issue, agentName: m.head.agent } : undefined;
  let markup: unknown;
  if (m.inert?.length) markup = { inline_keyboard: [m.inert.slice(0, 3).map((t) => ({ text: String(t).slice(0, 40), callback_data: "test" }))] };
  else try {
    // A one-tap answer is bound to its task's wait; actions win. A label Telegram can't show safely: the text still goes, without buttons.
    markup = m.actions?.length || !m.answer || !m.head ? buttonsMarkup(store, m.actions ?? []) : answerMarkup(store, m.head.issue, m.answer.since, m.answer.options);
  } catch {
    markup = undefined;
  }
  return { sent: await postTelegram(cfg, text, markup, store, now, chat, undefined, Boolean(m.asks)) };
}
