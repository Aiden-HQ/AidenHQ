// The WhatsApp writes, adapter side: `dispatch` runs one kernel-authorized call as the owner's linked device. It is the `dispatch` of
// `adapterGuard.send` (@aidenhq/core-sdk/adapter), so it only ever runs after the kernel's signature, the ledger's claim and the agent
// signature check. It answers `failed` only when WhatsApp provably did nothing (wa's own refusal, or a check here before the call) and
// `unknown` when the outcome is open (no answer from wa in time, a dropped child): never retried blind.
import { randomBytes } from "node:crypto";
import type { Outcome } from "@aidenhq/core-sdk/adapter";
import type { Aliases, Excluded, Me } from "./filter.js";
import { kindOf, memberIds, stripDevice } from "./filter.js";
import { renderWhatsapp } from "./format.js";
import type { Store } from "./store.js";
import { WaError, type WaClient } from "./wa.js";

/** Each write tool's action. `whatsapp_forward` has none: an agent's forward is refused before dispatch (the manifest declares `refuse`). */
export const ACTIONS = { whatsapp_send: "send", whatsapp_reply: "reply", whatsapp_summon_reply: "summon_reply", whatsapp_summon_react: "ack", whatsapp_react: "react", whatsapp_edit_own: "edit", whatsapp_delete_own: "delete", send_notice: "notice" } as const;
export type Action = (typeof ACTIONS)[keyof typeof ACTIONS];
export type WriteArgs = { chat_id?: string; text?: string; questions?: string[]; decision?: unknown; reply_to_message_id?: string; message_id?: string; emoji?: string };

const NOT_CONNECTED = "WhatsApp isn't connected: pair it from its setup page";
const PREFIX = "Aiden: ";
// A notice's words and its options as a numbered list. An approval's request is shown exactly as it is (markdown in a value stays literal),
// because quoting it decides that request.
const notice = (a: { text?: string; questions?: string[]; decision?: unknown }) => {
  const words = [a.text ?? "", ...(a.questions ?? []).map((q, i) => `${i + 1}. ${q}`)].join("\n");
  return a.decision === undefined ? renderWhatsapp(words) : words;
};
/** whatsmeow takes a caller-supplied message id: allocated here, before wa is called. */
export const newId = () => `3EB0${randomBytes(10).toString("hex").toUpperCase()}`;

const failed = (error: string): Outcome => ({ outcome: "failed", error });
// wa's typed refusals (wa/proto.go `codedErr`): it rejected the request before anything went to WhatsApp. Any other error, a timeout or a
// dropped child may come after the message was transmitted (a connection that dropped before the ack), so the outcome stays open.
const NO_EFFECT = new Set(["bad_args", "bad_jid", "bad_request", "content_required", "not_paired", "sender_required", "unknown_call"]);
const outcomeOf = (e: unknown, what: string): Outcome =>
  e instanceof WaError && NO_EFFECT.has(e.code)
    ? failed(`WhatsApp refused: ${e.message}`)
    : { outcome: "unknown", why: `${what}: ${e instanceof WaError && e.code === "timeout" ? "WhatsApp didn't confirm in time" : "the outcome is not known"}. Check the chat in WhatsApp before asking again.` };

type Stored = { sender: string | null; from_me: number; deleted: number };

const now = () => Math.floor(Date.now() / 1000);

export function sender(d: { wa: () => WaClient | undefined; store: Store; aliases: Aliases; excluded: Excluded; me: () => Me | undefined; /** Paces the account's actions (`sendPacer`): the 30 an hour and one per chat per 10 s a limited account needs. */ pacer?: { take(chat: string, account?: string): string | undefined }; /** Told of each send just stored, so the source's feed has it too. */ onSent?: (chat: string, m: { id: string; sender: string | null; ts: number; text: string | null; quoted: string | null }) => void; /** The adapter's own edit and revoke handling, so the feed and the retained history change as they do for the same change made on the phone. */ onEdited?: (chat: string, id: string, text: string | null, ts: number) => void; onRevoked?: (chat: string, id: string, ts: number) => void; id?: () => string }) {
  const { canon } = d.aliases;
  const id = d.id ?? newId;
  const msg = d.store.db.prepare(`SELECT sender, from_me, deleted FROM message WHERE chat = ? AND id = ?`);
  const q = {
    own: d.store.db.prepare(`INSERT OR IGNORE INTO message (chat, id, sender, from_me, ts, text, quoted_id) VALUES (?, ?, ?, 1, ?, ?, ?)`),
    chat: d.store.db.prepare(`INSERT OR IGNORE INTO chat (jid, kind) VALUES (?, ?)`),
  };
  const stored = (chat: string, mid: string) => msg.get(chat, mid) as Stored | undefined; // as: the columns selected
  let lock: Promise<unknown> = Promise.resolve();
  const exclusive = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn);
    lock = run.catch(() => undefined);
    return run;
  };

  /** The Aiden chat: a group holding only the owner, created once. Fails closed: nothing is sent while anyone else is in it. */
  async function aidenChat(wa: WaClient): Promise<{ chat: string } | Outcome> {
    const me = d.me();
    const owner = new Set([me?.jid, me?.lid].filter((j): j is string => !!j).flatMap((j) => [canon(j), stripDevice(j)]));
    // Creation is serialized: two first notices never both create a group. A group, once made, is persisted and reused, so a later failure here never makes a second.
    let chat: string;
    try {
      chat = await exclusive(async () => {
        const known = d.store.getKv("aiden_chat");
        if (known) return known;
        const made = canon((await wa.call<{ jid: string }>("group_create", { name: "Aiden" })).jid);
        d.store.setKv("aiden_chat", made);
        return made;
      });
    } catch (e) {
      return outcomeOf(e, "the Aiden chat could not be created");
    }
    try {
      const info = await wa.call<{ members?: unknown[] }>("group_info", { jid: chat });
      // Non-empty and only the owner: an empty list proves nothing. (A member added between this check and the send is not seen: whatsmeow builds the recipients itself.)
      const only = Array.isArray(info.members) && info.members.length > 0 && info.members.every((m) => memberIds(m).some((j) => owner.has(canon(j))));
      return only ? { chat } : failed("the Aiden chat has someone besides you in it, so nothing is sent there");
    } catch (e) {
      return failed(`the Aiden chat could not be checked: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return {
    /** A definite refusal never throws; anything unexpected escapes to the guard, which records `unknown`. */
    async dispatch(action: Action, a: WriteArgs): Promise<Outcome> {
      const wa = d.wa();
      if (!wa) return failed(NOT_CONNECTED);
      const mid = id();
      if (action === "notice") {
        // The notice is an action on the account like any other, paced by the destination's own chat id (the one an ordinary send to that
        // group uses). Creating the group is the action before it exists (counted before anything is created); once it exists the notice is
        // counted after its membership check, so a refused notice takes no place.
        const account = d.me() ? `whatsapp:${stripDevice(d.me()!.jid)}` : "";
        const existing = d.store.getKv("aiden_chat");
        if (!existing) {
          const slowCreate = d.pacer?.take("aiden-chat", account);
          if (slowCreate) return failed(slowCreate);
        }
        const target = await aidenChat(wa);
        if ("outcome" in target) return target;
        if (existing) {
          const slowNotice = d.pacer?.take(target.chat, account);
          if (slowNotice) return failed(slowNotice);
        }
        try {
          // Its echo comes back as a message the owner's account wrote: recorded so the feed never takes it for the owner's own words.
          d.store.setKv(`notice:${mid}`, "1");
          await wa.call("send", { chat: target.chat, id: mid, text: `${PREFIX}${notice(a)}` });
          return { outcome: "delivered", result: { message_id: mid } };
        } catch (e) {
          return outcomeOf(e, "the notice");
        }
      }
      const chat = canon(a.chat_id ?? "");
      if (d.excluded.has(chat)) return failed("this chat is excluded (whatsapp_exclude_chats)");
      const rendered = a.text !== undefined ? renderWhatsapp(a.text) : undefined;
      // The checks only read the store: nothing was sent if they refuse.
      const target = a.message_id ? stored(chat, a.message_id) : action === "summon_reply" && a.reply_to_message_id ? stored(chat, a.reply_to_message_id) : undefined;
      if ((action === "edit" || action === "delete") && (target?.from_me !== 1 || target.deleted === 1)) return failed("only your own messages can be edited or deleted");
      // The one place an action is counted against the account's pace: after every check, right before WhatsApp is called. The kernel's
      // 👀 is not counted: it must land within a second, and the summoned answer that follows must not wait on it.
      const slow = action === "ack" ? undefined : d.pacer?.take(chat, d.me() ? `whatsapp:${stripDevice(d.me()!.jid)}` : "");
      if (slow) return failed(slow);
      try {
        switch (action) {
          case "react":
          case "ack":
            // A group reaction needs the target's author (wa fails sender_required without it).
            await wa.call("react", { chat, id: mid, target: a.message_id, emoji: a.emoji, ...(target?.sender ? { target_sender: target.sender } : {}), target_from_me: target?.from_me === 1 });
            return { outcome: "delivered", result: { message_id: a.message_id } };
          case "edit":
            await wa.call("edit", { chat, target: a.message_id, text: rendered });
            d.onEdited?.(chat, a.message_id ?? "", rendered ?? null, now());
            return { outcome: "delivered", result: { message_id: a.message_id } };
          case "delete":
            await wa.call("revoke", { chat, target: a.message_id }); // our own message: wa's default sender
            d.onRevoked?.(chat, a.message_id ?? "", now());
            return { outcome: "delivered", result: { message_id: a.message_id } };
          case "send":
          case "reply":
          case "summon_reply": {
            // A summoned answer whose summoning message was revoked goes to the chat without quoting it.
            const quoted = action === "reply" || (action === "summon_reply" && target?.deleted !== 1) ? a.reply_to_message_id : undefined;
            const quotedSender = quoted ? stored(chat, quoted)?.sender : undefined;
            // Durable before wa is called: an echo that comes after a crash, or beats the stored copy, is still the agent's.
            d.store.sends.begin(chat, mid);
            // A send into the Aiden group is the adapter's own text: its echo is never the owner's message to Aiden.
            if (chat === d.store.getKv("aiden_chat")) d.store.setKv(`notice:${mid}`, "1");
            try {
              await wa.call("send", { chat, id: mid, text: rendered, ...(quoted ? { quoted, ...(quotedSender ? { quoted_sender: quotedSender } : {}) } : {}) });
              // Kept now, so the message can be read, edited or deleted at once, and queued for the source in the same transaction (a crash between
              // would leave a stored message the feed never had, which its echo cannot repair); wa's own echo of it changes nothing (insert or ignore).
              const sender = d.me()?.jid ? canon(d.me()!.jid) : null;
              d.store.tx(() => {
                q.chat.run(chat, kindOf(chat));
                // An echo that came first stored it already: the feed has it then.
                if (q.own.run(chat, mid, sender, now(), rendered ?? null, quoted ?? null).changes) d.onSent?.(chat, { id: mid, sender, ts: now(), text: rendered ?? null, quoted: quoted ?? null });
                d.store.sends.drop(chat, mid);
              });
            } catch (e) {
              // Only a send wa provably refused leaves nothing to attribute: an uncertain one keeps its row for the echo.
              if (outcomeOf(e, "the send").outcome === "failed") d.store.sends.drop(chat, mid);
              throw e;
            }
            return { outcome: "delivered", result: { message_id: mid } };
          }
        }
      } catch (e) {
        return outcomeOf(e, "the send");
      }
    },
  };
}
