// The telegram.<action> write kinds (module.yaml writes), executor side: an agent's telegram_* send/reply/react/forward/edit_own/delete_own/delete_incoming/block_user call is a kernel record; plan resolves the chat and checks ownership, the AI reviewer reads every call first (floor 1).
// execute runs it as the owner's account with a persisted idempotency guard (writes table, keyed by record id) and a persisted rate cap (send_log). An ambiguous outcome (restart mid-send, no TDLib answer in 60 s) is never retried blind: "outcome unknown".
import type { ExecuteRequest, Executor } from "@aidenhq/sdk/executor";
import { fence } from "@aidenhq/sdk/fence";
import { renderTelegram } from "./format.js";
import type { Store } from "./store.js";
import { TdError, type TdClient } from "./td.js";

export const SEND_CAP_PER_HOUR = 30;
export const CHAT_GAP_MS = 10_000;
const HOUR_MS = 3_600_000;
const POLL_MS = 100;
const POLL_TIMEOUT_MS = 60_000;

export type SendArgs = {
  action: "send" | "reply" | "react" | "forward" | "edit" | "delete" | "delete_incoming" | "block";
  chat_id: string;
  agent: string;
  text?: string;
  reply_to_message_id?: string;
  message_id?: string;
  from_chat_id?: string;
  emoji?: string;
  chat_title?: string;
};

const ID = /^-?[0-9]{1,20}$/;
const UNKNOWN = "Outcome unknown: AidenHQ restarted while sending. Check the chat in Telegram before asking again.";
const UNKNOWN_TIMEOUT = "Outcome unknown: Telegram didn't confirm the message in time. Check the chat in Telegram before asking again.";

// Saved Messages reports the owner's own messages as incoming; the sender id names them. Unlike filter.ts's ownerAuthored, a
// forwarded copy keeps forward_info but is still the owner's message, so the ownership check here never looks at that flag.
const fromOwner = (m: any, me: { user_id: number } | undefined): boolean =>
  !!me && (m.is_outgoing === true || (m.sender_id?._ === "messageSenderUser" && m.sender_id.user_id === me.user_id));
const bodyOf = (m: any): string => m?.content?.text?.text || m?.content?.caption?.text || `[${String(m?.content?._ ?? "message").replace(/^message/, "").toLowerCase()}]`;

export const KIND_ACTION: Record<string, SendArgs["action"]> = { "telegram.send": "send", "telegram.reply": "reply", "telegram.react": "react", "telegram.forward": "forward", "telegram.edit": "edit", "telegram.delete": "delete", "telegram.delete_incoming": "delete_incoming", "telegram.block": "block" };
/** An agent's forward is refused: Telegram's native forward carries the source's message, with no room for a signature. */
export const FORWARD_UNSIGNED = "An agent can't forward on Telegram: a native forward carries the source's message, not the agent's signature, and an agent's send from your account must be signed. Send it as a new message with a note instead.";

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

export function normalise(a: any, agent: string, kind: string): SendArgs {
  const want = KIND_ACTION[kind];
  if (!want) throw new Error(`${kind} is not a telegram write kind`);
  const got = infer(a, agent, want);
  if (got.action !== want) throw new Error(`a ${kind} record can only ${want}; these args ${got.action}`);
  return got;
}

function infer(a: any, agent: string, want: SendArgs["action"]): SendArgs {
  if (!agent) throw new Error("telegram sends need a known agent (its run key) to sign the card");
  const chat_id = str(a?.chat_id);
  if (!chat_id || !ID.test(chat_id)) throw new Error("chat_id must be a chat id, e.g. -1001234567890");
  const text = str(a?.text)?.slice(0, 4096);
  const message_id = str(a?.message_id);
  const reply = str(a?.reply_to_message_id);
  const from = str(a?.from_chat_id);
  const emoji = str(a?.emoji);
  for (const [k, v] of [["message_id", message_id], ["reply_to_message_id", reply], ["from_chat_id", from]] as const) {
    if (v && !(k === "from_chat_id" ? ID : /^[0-9]{1,20}$/).test(v)) throw new Error(`${k} is not a valid id`);
  }
  const base = { chat_id, agent };
  if (from) {
    if (!message_id) throw new Error("forward needs message_id");
    return { ...base, action: "forward", from_chat_id: from, message_id };
  }
  if (emoji) {
    if (!message_id) throw new Error("react needs message_id");
    return { ...base, action: "react", message_id, emoji: emoji.slice(0, 16) };
  }
  if (reply && text) return { ...base, action: "reply", reply_to_message_id: reply, text };
  if (message_id && text) return { ...base, action: "edit", message_id, text };
  // Own and incoming deletes carry the same args: the record's kind picks which one, and normalise rejects a mismatch.
  if (message_id) return { ...base, action: want === "delete_incoming" ? "delete_incoming" : "delete", message_id };
  if (text) return { ...base, action: "send", text };
  if (want === "block") return { ...base, action: "block" };
  if (want === "delete_incoming") throw new Error("delete_incoming needs message_id");
  throw new Error("not a telegram send: expected text, a reply, a reaction, a forward, an edit, a delete, an incoming delete or a block");
}

/** Runs a write record's execute; `o` is the summon path's own (the forum topic of the replied-to message), never part of a record's args. */
export type Run = (rec: ExecuteRequest, o?: { topic?: unknown }) => Promise<{ ok: boolean; text: string }>;
const fmt = (t: number) => new Date(t).toISOString();
const content = (rendered: ReturnType<typeof renderTelegram>) => ({ _: "inputMessageText", text: { _: "formattedText", ...rendered } });

export function sender(d: {
  td: () => TdClient | undefined;
  store: Store;
  me?: () => { user_id: number; usernames: string[]; name: string } | undefined;
  onAgentSend: (chatId: number, tempId: number, writeId: string) => void;
  excluded?: { has(chatId: number): boolean };
  now?: () => number;
}): Executor & { run: Run } {
  const now = d.now ?? Date.now;
  const db = d.store.db;
  const getWrite = db.prepare(`SELECT state, text, message_id FROM writes WHERE id = ?`);
  const setWrite = db.prepare(`UPDATE writes SET state = ?, text = ?, message_id = ? WHERE id = ?`);
  const pending = db.prepare(`SELECT final_message_id, error FROM agent_pending WHERE chat_id = ? AND temp_message_id = ?`);

  // Writes this process is sending right now: a 'sending' row not in here was cut off by a restart.
  const inflight = new Set<string>();
  const finish = (id: string, state: "done" | "failed" | "unknown", text: string, messageId?: number) => {
    inflight.delete(id);
    setWrite.run(state, text, messageId ?? null, id);
    return { ok: state === "done", text };
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  return {
    run: (rec, o) => execute(rec, o),
    async plan(req) {
      const td = d.td();
      if (!td) throw new Error("Telegram isn't connected: set it up on the board (#/setup/telegram)");
      const a = normalise(req.args, String(req.requester?.name ?? ""), req.kind);
      // An agent's forward can't carry its signature (a native forward sends the source's message): refused here, before a card,
      // so the agent learns why. Approval re-plans the record, so a forward queued before this rule never runs either. A module
      // filing for itself is no agent and keeps its forward.
      if (req.requester?.kind === "run" && a.action === "forward") throw new Error(FORWARD_UNSIGNED);
      const chat = await td.invoke<any>({ _: "getChat", chat_id: Number(a.chat_id) });
      if (chat.type?._ === "chatTypeSecret") throw new Error("secret chats aren't supported");
      if (d.excluded?.has(Number(a.chat_id)) || (a.action === "forward" && d.excluded?.has(Number(a.from_chat_id)))) throw new Error("this chat is excluded (telegram_exclude_chats)");
      // The card's details: Telegram's words (a forwarded, edited or deleted message, a chat title) are fenced as data; the agent's own new text is not. The words the reviewer and the owner judge. A forward, an edit and a delete read the message they act on.
      let details = a.text ?? "";
      if (a.action === "edit" || a.action === "delete") {
        const m = await td.invoke<any>({ _: "getMessage", chat_id: Number(a.chat_id), message_id: Number(a.message_id) });
        if (!m.is_outgoing) throw new Error("only your own messages can be edited or deleted");
        const was = fence(bodyOf(m), `telegram:${a.chat_id}`);
        details = a.action === "edit" ? `Was: ${was}\nNow: ${a.text}` : `Deletes for everyone: ${was}`;
      } else if (a.action === "forward") {
        const m = await td.invoke<any>({ _: "getMessage", chat_id: Number(a.from_chat_id), message_id: Number(a.message_id) });
        const from = await td.invoke<any>({ _: "getChat", chat_id: Number(a.from_chat_id) });
        details = `Forwards from ${fence(String(from.title ?? a.from_chat_id).slice(0, 200), `telegram:${a.from_chat_id}`)}: ${fence(bodyOf(m), `telegram:${a.from_chat_id}`)}`;
      } else if (a.action === "delete_incoming") {
        const m = await td.invoke<any>({ _: "getMessage", chat_id: Number(a.chat_id), message_id: Number(a.message_id) });
        // `is_outgoing` alone misses Saved Messages, whose own messages TDLib reports as incoming: the sender id names the owner.
        if (m.is_outgoing || fromOwner(m, d.me?.())) throw new Error("that is your own message: use telegram_delete_own");
        details = `Deletes for everyone: ${fence(bodyOf(m), `telegram:${a.chat_id}`)}`;
      } else if (a.action === "block") {
        // Blocking is per user, so only a private chat names one.
        if (chat.type?._ !== "chatTypePrivate") throw new Error("only a private chat can be blocked here: blocking is per person, not per group or channel");
        const u = await td.invoke<any>({ _: "getUser", user_id: chat.type.user_id });
        details = `Blocks ${fence(`${u.first_name ?? ""} ${u.last_name ?? ""}`.trim() || String(u.id), `telegram:${a.chat_id}`)}.`;
      } else if (a.action === "react") details = a.emoji ?? "";
      const title = String(chat.title ?? a.chat_id).slice(0, 200);
      const what = { send: "send a message", reply: "reply to a message", react: `react ${a.emoji ?? ""} to a message`, forward: "forward a message", edit: "edit your message", delete: "delete your message", delete_incoming: "delete someone's message", block: "block a sender" }[a.action];
      const who =
        a.action === "block"
          ? "From your own Telegram account. They can no longer message you or see your status."
          : `${a.action === "delete_incoming" || chat.type?._ !== "chatTypePrivate" ? `Everyone in ${title} sees it` : `${title} sees it`}, from your own Telegram account.`;
      return {
        args: { ...a, chat_title: title },
        targets: { chat_id: a.chat_id },
        card: { what, chat: fence(title, `telegram:${a.chat_id}`), changes: who, details },
      };
    },

    execute: (rec) => execute(rec),
  };

  async function execute(rec: ExecuteRequest, o?: { topic?: unknown }): Promise<{ ok: boolean; text: string }> {
      // Everything up to the TDLib call is synchronous: no other execute can interleave with the guard, the cap and the row.
      const prev = getWrite.get(rec.id) as { state: string; text: string | null } | undefined;
      if (prev) {
        if (prev.state === "sending" && inflight.has(rec.id)) return { ok: false, text: "Still sending: this request is in flight. Ask again in a moment for its outcome." }; // a concurrent duplicate changes nothing
        if (prev.state === "sending" || prev.state === "unknown") {
          if (prev.state === "sending") setWrite.run("unknown", UNKNOWN, null, rec.id);
          return { ok: false, text: prev.state === "unknown" && prev.text ? prev.text : UNKNOWN };
        }
        return { ok: prev.state === "done", text: prev.text ?? "" };
      }
      const td = d.td();
      if (!td) return { ok: false, text: "Telegram isn't connected: set it up on the board (#/setup/telegram)" };
      const a = normalise(rec.args, String(rec.args?.agent ?? ""), rec.kind);
      const chatId = Number(a.chat_id);
      if (d.excluded?.has(chatId) || (a.action === "forward" && d.excluded?.has(Number(a.from_chat_id)))) return { ok: false, text: "This chat is excluded (telegram_exclude_chats)." };
      const t = now();

      const recent = db.prepare(`SELECT at FROM send_log WHERE at > ? ORDER BY at`).all(t - HOUR_MS) as { at: number }[];
      if (recent.length >= SEND_CAP_PER_HOUR) return { ok: false, text: `Send cap reached (${SEND_CAP_PER_HOUR} an hour): try again after ${fmt(recent[0]!.at + HOUR_MS)}.` };
      const last = db.prepare(`SELECT MAX(at) AS at FROM send_log WHERE chat_id = ?`).get(chatId) as { at: number | null };
      if (last.at !== null && t - last.at < CHAT_GAP_MS) return { ok: false, text: `Send cap reached (one action per chat every ${CHAT_GAP_MS / 1000} s): try again after ${fmt(last.at + CHAT_GAP_MS)}.` };

      // Rendered once: the row keeps the words as Telegram will show them (what the echo of this send is matched against).
      const rendered = a.text !== undefined ? renderTelegram(a.text) : undefined;
      d.store.tx(() => {
        db.prepare(`INSERT INTO writes (id, state, chat_id, at, body) VALUES (?, 'sending', ?, ?, ?)`).run(rec.id, chatId, t, rendered?.text ?? null);
        db.prepare(`INSERT INTO send_log (at, chat_id) VALUES (?, ?)`).run(t, chatId);
      });
      inflight.add(rec.id);

      const title = a.chat_title ?? a.chat_id;
      try {
        if (a.action === "react") {
          await td.invoke({ _: "addMessageReaction", chat_id: chatId, message_id: Number(a.message_id), reaction_type: { _: "reactionTypeEmoji", emoji: a.emoji }, is_big: false, update_recent_reactions: true });
          return finish(rec.id, "done", `Reacted ${a.emoji} in ${title}.`, Number(a.message_id));
        }
        if (a.action === "edit") {
          await td.invoke({ _: "editMessageText", chat_id: chatId, message_id: Number(a.message_id), input_message_content: content(rendered!) });
          return finish(rec.id, "done", `Edited message ${a.message_id} in ${title}.`, Number(a.message_id));
        }
        if (a.action === "delete") {
          await td.invoke({ _: "deleteMessages", chat_id: chatId, message_ids: [Number(a.message_id)], revoke: true });
          return finish(rec.id, "done", `Deleted message ${a.message_id} in ${title}.`, Number(a.message_id));
        }
        if (a.action === "delete_incoming") {
          await td.invoke({ _: "deleteMessages", chat_id: chatId, message_ids: [Number(a.message_id)], revoke: true });
          return finish(rec.id, "done", `Deleted someone's message ${a.message_id} in ${title}.`, Number(a.message_id));
        }
        if (a.action === "block") {
          // The pinned TDLib (0.1008070.0) has no blockUser: its method is setMessageSenderBlockList, the main block list.
          const c = await td.invoke<any>({ _: "getChat", chat_id: chatId });
          const userId = c.type?.user_id;
          if (c.type?._ !== "chatTypePrivate" || typeof userId !== "number") return finish(rec.id, "failed", "Blocking needs a private chat with a user.");
          await td.invoke({ _: "setMessageSenderBlockList", sender_id: { _: "messageSenderUser", user_id: userId }, block_list: { _: "blockListMain" } });
          return finish(rec.id, "done", `Blocked a sender in ${title}.`);
        }
        let temp: any;
        if (a.action === "forward") {
          const r = await td.invoke<{ messages?: (any | null)[] }>({ _: "forwardMessages", chat_id: chatId, from_chat_id: Number(a.from_chat_id), message_ids: [Number(a.message_id)] });
          temp = r.messages?.[0];
        } else {
          temp = await td.invoke<any>({
            _: "sendMessage",
            chat_id: chatId,
            ...(o?.topic ? { topic_id: o.topic } : {}),
            ...(a.action === "reply" ? { reply_to: { _: "inputMessageReplyToMessage", message_id: Number(a.reply_to_message_id) } } : {}),
            input_message_content: content(rendered!),
          });
        }
        if (typeof temp?.id !== "number") throw new TdError(500, "Telegram returned no message for the send");
        d.onAgentSend(chatId, temp.id, rec.id);
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        for (;;) {
          const p = pending.get(chatId, temp.id) as { final_message_id: number | null; error: string | null } | undefined;
          if (p?.final_message_id) return finish(rec.id, "done", `Sent to ${title} (message ${p.final_message_id}).`, p.final_message_id);
          if (p?.error) return finish(rec.id, "failed", `Telegram refused the message: ${p.error}`);
          if (Date.now() >= deadline) return finish(rec.id, "unknown", UNKNOWN_TIMEOUT);
          await sleep(POLL_MS);
        }
      } catch (e) {
        // A TDLib error is Telegram's definite answer; anything else (a dropped client) leaves the outcome open.
        if (e instanceof TdError) return finish(rec.id, "failed", `Telegram refused: ${e.message}`);
        return finish(rec.id, "unknown", UNKNOWN);
      }
  }
}
