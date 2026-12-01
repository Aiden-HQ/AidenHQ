// The whatsapp.<action> write kinds (module.yaml writes), executor side: an agent's whatsapp_* send/reply/react/forward/edit_own/delete_own call is a kernel record; plan resolves the chat and checks ownership, the AI reviewer reads every call first (floor 1).
// execute runs it as the owner's account with a persisted idempotency guard (writes table, keyed by record id) and a persisted rate cap (send_log: 30 an hour, a gap per chat). The message id is allocated and persisted BEFORE wa is called (whatsmeow takes a caller-supplied id) so an early echo is recognised as agent-sent. An ambiguous outcome (restart mid-send, no answer from wa) is never retried blind: "outcome unknown".
import { randomBytes } from "node:crypto";
import type { ExecuteRequest, Executor } from "@aidenhq/sdk/executor";
import { fence } from "@aidenhq/sdk/fence";
import type { Aliases, Excluded } from "./filter.js";
import { renderWhatsapp } from "./format.js";
import type { Store } from "./store.js";
import { WaError, type WaClient } from "./wa.js";

export const SEND_CAP_PER_HOUR = 30;
export const CHAT_GAP_MS = 10_000;
const HOUR_MS = 3_600_000;

export type SendArgs = {
  action: "send" | "reply" | "react" | "forward" | "edit" | "delete";
  chat_id: string;
  agent: string;
  text?: string;
  reply_to_message_id?: string;
  message_id?: string;
  from_chat_id?: string;
  emoji?: string;
  chat_title?: string;
  source_text?: string;
};

export const SOURCE_TEXT_MAX = 65_536;
const JID = /^[0-9A-Za-z._-]{1,64}@(s\.whatsapp\.net|lid|g\.us)$/;
const MID = /^[0-9A-Za-z]{1,64}$/;
const UNKNOWN = "Outcome unknown: AidenHQ restarted while sending. Check the chat in WhatsApp before asking again.";
const UNKNOWN_TIMEOUT = "Outcome unknown: WhatsApp didn't confirm in time. Check the chat in WhatsApp before asking again.";

export const KIND_ACTION: Record<string, SendArgs["action"]> = { "whatsapp.send": "send", "whatsapp.reply": "reply", "whatsapp.react": "react", "whatsapp.forward": "forward", "whatsapp.edit": "edit", "whatsapp.delete": "delete" };
/** An agent's forward is refused: it resends the source's words under the Forwarded flag, with no room for the agent's signature. */
export const FORWARD_UNSIGNED = "An agent can't forward on WhatsApp: a forward carries the source's words, not the agent's signature, and an agent's send from your account must be signed. Send it as a new message with a note instead.";

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
export const newId = () => `3EB0${randomBytes(10).toString("hex").toUpperCase()}`;

export function normalise(a: any, agent: string, kind: string): SendArgs {
  const want = KIND_ACTION[kind];
  if (!want) throw new Error(`${kind} is not a whatsapp write kind`);
  const got = infer(a, agent);
  if (got.action !== want) throw new Error(`a ${kind} record can only ${want}; these args ${got.action}`);
  return got;
}

function infer(a: any, agent: string): SendArgs {
  if (!agent) throw new Error("whatsapp sends need a known agent (its run key) to sign the card");
  const chat_id = str(a?.chat_id);
  if (!chat_id || !JID.test(chat_id)) throw new Error("chat_id must be a chat JID, e.g. 1234567890@s.whatsapp.net or 1203630-123@g.us");
  const text = str(a?.text)?.slice(0, 4096);
  const message_id = str(a?.message_id);
  const reply = str(a?.reply_to_message_id);
  const from = str(a?.from_chat_id);
  const emoji = str(a?.emoji);
  if (from && !JID.test(from)) throw new Error("from_chat_id is not a valid JID");
  for (const [k, v] of [["message_id", message_id], ["reply_to_message_id", reply]] as const) if (v && !MID.test(v)) throw new Error(`${k} is not a valid id`);
  const base = { chat_id, agent };
  if (from) {
    if (!message_id) throw new Error("forward needs message_id");
    const source = str(a?.source_text);
    if (source && source.length > SOURCE_TEXT_MAX) throw new Error(`source_text is over ${SOURCE_TEXT_MAX} characters`);
    return { ...base, action: "forward", from_chat_id: from, message_id, ...(source ? { source_text: source } : {}) };
  }
  if (emoji) {
    if (!message_id) throw new Error("react needs message_id");
    return { ...base, action: "react", message_id, emoji: emoji.slice(0, 16) };
  }
  if (reply && text) return { ...base, action: "reply", reply_to_message_id: reply, text };
  if (message_id && text) return { ...base, action: "edit", message_id, text };
  if (message_id) return { ...base, action: "delete", message_id };
  if (text) return { ...base, action: "send", text };
  throw new Error("not a whatsapp send: expected text, a reply, a reaction, a forward, an edit or a delete");
}

export type Run = (rec: ExecuteRequest) => Promise<{ ok: boolean; text: string }>;
const fmt = (t: number) => new Date(t).toISOString();

export function sender(d: {
  wa: () => WaClient | undefined;
  store: Store;
  aliases: Aliases;
  excluded: Excluded;
  now?: () => number;
}): Executor & { run: Run } {
  const now = d.now ?? Date.now;
  const db = d.store.db;
  const { canon } = d.aliases;
  const getWrite = db.prepare(`SELECT state, text, message_id FROM writes WHERE id = ?`);
  const setWrite = db.prepare(`UPDATE writes SET state = ?, text = ?, message_id = ? WHERE id = ?`);
  const msg = db.prepare(`SELECT text, from_me, sender, media_kind FROM message WHERE chat = ? AND id = ?`);
  const chatName = db.prepare(`SELECT name FROM chat WHERE jid = ?`);
  const finish = (id: string, state: "done" | "failed" | "unknown", text: string, messageId?: string) => {
    setWrite.run(state, text, messageId ?? null, id);
    return { ok: state === "done", text };
  };
  const titleOf = (jid: string) => String((chatName.get(jid) as { name?: string } | undefined)?.name ?? jid).slice(0, 200);
  const bodyOf = (chat: string, id: string): { text: string; from_me: boolean; empty: boolean } | undefined => {
    const m = msg.get(chat, id) as { text: string | null; from_me: number; media_kind: string | null } | undefined;
    return m ? { text: m.text ?? `[${m.media_kind ?? "message"}]`, from_me: m.from_me === 1, empty: !m.text } : undefined;
  };
  const refuseExcluded = (jid: string) => {
    if (d.excluded.has(canon(jid))) throw new Error("this chat is excluded (whatsapp_exclude_chats)");
  };

  return {
    run: (rec) => execute(rec),
    async plan(req) {
      if (!d.wa()) throw new Error("WhatsApp isn't connected: set it up on the board (#/setup/whatsapp)");
      const a = normalise(req.args, String(req.requester?.name ?? ""), req.kind);
      // An agent's forward can't carry its signature (WhatsApp sends the source's words with the Forwarded flag, so there is no
      // text to sign), and an agent must never send from the owner's account without one: refused here, before a card, so the
      // agent learns why. Approval re-plans the record, so a forward queued before this rule never runs either. A module filing
      // for itself is no agent and keeps its forward.
      if (req.requester?.kind === "run" && a.action === "forward") throw new Error(FORWARD_UNSIGNED);
      const chat = canon(a.chat_id);
      refuseExcluded(chat);
      // The forward's source is a chat the owner may not read: its stored words can't be shown in a card or forwarded.
      if (a.action === "forward") refuseExcluded(canon(a.from_chat_id!));
      // The card's details: WhatsApp's words (a forwarded, edited or deleted message, a chat name) are fenced as data; the agent's own new text is not.
      let details = a.text ?? "";
      if (a.action === "edit" || a.action === "delete") {
        const m = bodyOf(chat, a.message_id!);
        if (!m?.from_me) throw new Error("only your own messages can be edited or deleted");
        const was = fence(m.text, `whatsapp:${chat}`);
        details = a.action === "edit" ? `Was: ${was}\nNow: ${a.text}` : `Deletes for everyone: ${was}`;
      } else if (a.action === "forward") {
        const from = canon(a.from_chat_id!);
        refuseExcluded(from);
        const m = bodyOf(from, a.message_id!);
        if (!m) throw new Error("that message isn't in the store (it is older than 30 days, or its chat is excluded)");
        // Media and revoked messages have no stored words: the placeholder is not what the owner said, so it is never sent as theirs.
        if (m.empty) throw new Error("that message has no text in the store (media or deleted): only a text message can be forwarded");
        if (m.text.length > SOURCE_TEXT_MAX) throw new Error(`that message is over ${SOURCE_TEXT_MAX} characters and can't be forwarded`);
        details = `Forwards from ${fence(titleOf(from), `whatsapp:${from}`)}: ${fence(m.text, `whatsapp:${from}`)}`;
      } else if (a.action === "react") details = a.emoji ?? "";
      const title = titleOf(chat);
      const what = { send: "send a message", reply: "reply to a message", react: `react ${a.emoji ?? ""} to a message`, forward: "forward a message", edit: "edit your message", delete: "delete your message" }[a.action];
      const who = chat.endsWith("@g.us") ? `Everyone in ${title} sees it` : `${title} sees it`;
      return {
        args: { ...a, chat_title: title, ...(a.action === "forward" ? { source_text: bodyOf(canon(a.from_chat_id!), a.message_id!)?.text ?? "" } : {}) },
        targets: { chat_id: chat },
        card: { what, chat: fence(title, `whatsapp:${chat}`), changes: `${who}, from your own WhatsApp account.`, details },
      };
    },
    execute: (rec) => execute(rec),
  };

  async function execute(rec: ExecuteRequest): Promise<{ ok: boolean; text: string }> {
    // Everything up to the wa call is synchronous: no other execute can interleave with the guard, the cap and the row.
    const prev = getWrite.get(rec.id) as { state: string; text: string | null } | undefined;
    if (prev) {
      if (prev.state === "sending" || prev.state === "unknown") {
        if (prev.state === "sending") setWrite.run("unknown", UNKNOWN, null, rec.id);
        return { ok: false, text: prev.state === "unknown" && prev.text ? prev.text : UNKNOWN };
      }
      return { ok: prev.state === "done", text: prev.text ?? "" };
    }
    const wa = d.wa();
    if (!wa) return { ok: false, text: "WhatsApp isn't connected: set it up on the board (#/setup/whatsapp)" };
    const a = normalise(rec.args, String(rec.args?.agent ?? ""), rec.kind);
    const chat = canon(a.chat_id);
    if (d.excluded.has(chat)) return { ok: false, text: "This chat is excluded (whatsapp_exclude_chats)." };
    // A forward is rechecked against the source now, not as it was when planned: a message the sender deleted for everyone while
    // the card was pending has been scrubbed (empty), and forwarding the copy saved at planning would send words that are gone.
    let forwardText = a.source_text ?? "";
    if (a.action === "forward") {
      const from = canon(a.from_chat_id!);
      if (d.excluded.has(from)) return { ok: false, text: "The message's chat is excluded (whatsapp_exclude_chats)." };
      const src = bodyOf(from, a.message_id!);
      if (!src || src.empty) return { ok: false, text: "That message is gone (deleted for everyone, or media): it can't be forwarded." };
      forwardText = src.text;
    }
    const t = now();
    const recent = db.prepare(`SELECT at FROM send_log WHERE at > ? ORDER BY at`).all(t - HOUR_MS) as { at: number }[];
    if (recent.length >= SEND_CAP_PER_HOUR) return { ok: false, text: `Send cap reached (${SEND_CAP_PER_HOUR} an hour): try again after ${fmt(recent[0]!.at + HOUR_MS)}.` };
    const last = db.prepare(`SELECT MAX(at) AS at FROM send_log WHERE chat = ?`).get(chat) as { at: number | null };
    if (last.at !== null && t - last.at < CHAT_GAP_MS) return { ok: false, text: `Send cap reached (one action per chat every ${CHAT_GAP_MS / 1000} s): try again after ${fmt(last.at + CHAT_GAP_MS)}.` };

    // Rendered once: the row keeps the words as WhatsApp will show them (what the echo of this send is matched against).
    const rendered = a.text !== undefined ? renderWhatsapp(a.text) : undefined;
    const id = newId();
    d.store.tx(() => {
      db.prepare(`INSERT INTO writes (id, state, chat, at, body) VALUES (?, 'sending', ?, ?, ?)`).run(rec.id, chat, t, rendered ?? null);
      db.prepare(`INSERT INTO send_log (at, chat) VALUES (?, ?)`).run(t, chat);
      db.prepare(`INSERT OR IGNORE INTO agent_sent (chat, id) VALUES (?, ?)`).run(chat, id);
    });
    const title = a.chat_title ?? titleOf(chat);
    try {
      if (a.action === "react") {
        // A group reaction needs the target's author (wa fails sender_required without it).
        const target = msg.get(chat, a.message_id!) as { sender?: string; from_me?: number } | undefined;
        await wa.call("react", { chat, id, target: a.message_id, emoji: a.emoji, ...(target?.sender ? { target_sender: target.sender } : {}), target_from_me: target?.from_me === 1 });
        return finish(rec.id, "done", `Reacted ${a.emoji} in ${title}.`, a.message_id);
      }
      if (a.action === "edit") {
        await wa.call("edit", { chat, target: a.message_id, text: rendered });
        return finish(rec.id, "done", `Edited message ${a.message_id} in ${title}.`, a.message_id);
      }
      if (a.action === "delete") {
        await wa.call("revoke", { chat, target: a.message_id }); // our own message: wa's default sender
        return finish(rec.id, "done", `Deleted message ${a.message_id} in ${title}.`, a.message_id);
      }
      if (a.action === "forward") await wa.call("forward", { chat, id, from_chat: canon(a.from_chat_id!), target: a.message_id, text: forwardText }); // wa keeps no store: the text goes with it
      else {
        const quoted = a.action === "reply" ? a.reply_to_message_id : undefined;
        const quotedSender = quoted ? (msg.get(chat, quoted) as { sender?: string } | undefined)?.sender : undefined;
        await wa.call("send", { chat, id, text: rendered, ...(quoted ? { quoted, ...(quotedSender ? { quoted_sender: quotedSender } : {}) } : {}) });
      }
      return finish(rec.id, "done", `Sent to ${title} (message ${id}).`, id);
    } catch (e) {
      // wa's own refusal is WhatsApp's definite answer; a timeout or a dropped child leaves the outcome open.
      if (e instanceof WaError && e.code !== "timeout" && e.code !== "closed") return finish(rec.id, "failed", `WhatsApp refused: ${e.message}`);
      return finish(rec.id, "unknown", e instanceof WaError && e.code === "timeout" ? UNKNOWN_TIMEOUT : UNKNOWN);
    }
  }
}
