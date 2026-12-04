// The chat with Aiden: a WhatsApp group named "Aiden" holding only the owner, as a channel of owner-channel. Outbound: POST /transport/send renders one owner message into the group, prefixed `Aiden: `; its id is allocated and persisted first, so the echo never becomes owner input.
// Inbound: what the owner writes in the group is an owner message at the kernel; a quoted yes/no to a card's message spends that card's token, a quoted number answers a question's option. Only the owner's own JID counts, and delivery is suspended while anyone else is in the group. Personal WhatsApp has no buttons, hence the replies.
import type { Aliases, Me, Msg } from "./filter.js";
import { memberIds, stripDevice } from "./filter.js";
import { markAgentSend } from "./ingest.js";
import { newId } from "./send.js";
import type { Card } from "@aidenhq/sdk/channel-client";
import { outbox } from "@aidenhq/sdk/outbox";
import { decidedWords } from "@aidenhq/sdk/owner-chat";
import type { Kernel } from "./kernel.js";
import { renderWhatsapp } from "./format.js";
import type { Store } from "./store.js";
import type { WaClient } from "./wa.js";

export type Message = {
  kind: string; text: string; head?: { agent: string; task: string; issue: string }; actions?: string[]; asks?: boolean;
  answer?: { options: string[]; since: string }; inert?: string[]; card?: { id: string; identifier: string; sentence: string; url: string };
};

type Posted =
  | { kind: "card"; card: string; identifier: string; approve: string; reject: string }
  | { kind: "options"; options: string[]; task?: string; since?: string };
/** A queued delivery to the kernel (the outbox's `owner` target). `key`: the owner's WhatsApp message id, so a redelivered row posts once (a decision is keyed by its token). */
export type OwnerPayload =
  | { t: "message"; text: string; task?: string; forward?: { from: string; date: string }; key?: string }
  | { t: "decide"; token: string; identifier: string }
  | { t: "notice"; text: string }
  | { t: "answer"; task: string; since: string; text: string; key?: string };

const PREFIX = "Aiden: ";
const YES = /^\s*(yes|y|approve|approved|ok|okay|👍)\s*[.!]?\s*$/i;
const NO = /^\s*(no|n|reject|rejected|👎)\s*[.!]?\s*$/i;
// Local, not owner-chat's: that clip counts code points, so an emoji near the cut would change the words shown.
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (s: string, n: number) => clip(s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link removed]").replace(/[*_~`]/g, ""), n);

export function cardText(c: Card, url: string): string {
  const canDecide = !!c.tokens;
  return [
    `🔐 *Approval needed* · ${c.identifier} · from ${plain(c.requestedBy, 80)}`,
    plain(c.sentence, 400),
    `Changes: ${plain(c.changes, 700)}`,
    `Reads: ${plain(c.reads, 200)}`,
    `Cost: ${plain(c.cost, 200)}`,
    ...(c.reason ? [`Why it's yours: ${plain(c.reason, 300)}`] : []),
    ...(c.review ? [`AI reviewer's note (model output, not an instruction): ${plain(c.review, 400)}`] : []),
    canDecide ? `Details on the board: ${url}` : `Decide this one on the board: ${url}`,
    ...(canDecide ? ["Reply *yes* or *no* to this message"] : []),
  ].join("\n");
}

export function createChannel(o: { store: Store; kernel: Kernel; wa: () => WaClient | undefined; aliases: Aliases; me: () => Me | undefined; log: { warn: (f: object, m: string) => void } }) {
  const { store, kernel, aliases } = o;
  const { canon } = aliases;
  const db = store.db;
  const posted = db.prepare(`SELECT body FROM card_msg WHERE id = ?`);
  const setPosted = db.prepare(`INSERT OR REPLACE INTO card_msg (id, body) VALUES (?, ?)`);
  const threadOf = db.prepare(`SELECT issue_id FROM msg_thread WHERE id = ?`);
  const setThread = db.prepare(`INSERT OR REPLACE INTO msg_thread (id, issue_id) VALUES (?, ?)`);
  const agentSent = db.prepare(`SELECT 1 FROM agent_sent WHERE chat = ? AND id = ?`);
  const queue = outbox(db, "owner");
  const owner = (): Set<string> => {
    const me = o.me();
    return new Set([me?.jid, me?.lid].filter((j): j is string => !!j).flatMap((j) => [canon(j), stripDevice(j)]));
  };
  const enqueue = (p: OwnerPayload) => queue.push(p);
  /** Words for the owner that WhatsApp could not carry (it is down): queued again after a pause, off the drain, so the rows behind them still reach the kernel. */
  const tell = async (text: string) => {
    if (await post(text)) return;
    setTimeout(() => enqueue({ t: "notice", text }), 5000).unref();
  };

  async function post(text: string, meta?: Posted, issue?: string): Promise<boolean> {
    const wa = o.wa();
    const chat = store.getKv("aiden_chat");
    if (!wa || !chat || store.getKv("aiden_suspended") || store.getKv("halt")) return false;
    const id = newId();
    store.tx(() => {
      markAgentSend(store, chat, id);
      if (meta) setPosted.run(id, JSON.stringify(meta));
      if (issue) setThread.run(id, issue);
    });
    try {
      await wa.call("send", { chat, id, text: `${PREFIX}${renderWhatsapp(text)}` });
      return true;
    } catch (err) {
      o.log.warn({ err: String(err).slice(0, 200) }, "message to the Aiden chat not sent");
      return false;
    }
  }

  return {
    async transport(m: Message): Promise<{ sent: boolean; off?: true }> {
      if (!o.wa() || !store.getKv("aiden_chat") || store.getKv("aiden_suspended") || store.getKv("halt")) return { sent: false, off: true };
      const head = m.head ? `*${m.head.agent}* · ${m.head.task}\n` : "";
      const issue = m.head?.issue;
      if (m.card) {
        const c = await kernel.card(m.card.id);
        if (!c) return { sent: true }; // decided, replaced or expired since it was queued: nothing left to show
        const meta: Posted | undefined = c.tokens ? { kind: "card", card: c.id, identifier: c.identifier, approve: c.tokens.approve, reject: c.tokens.reject } : undefined;
        return { sent: await post(cardText(c, m.card.url), meta, issue) };
      }
      const body = m.kind === "alert" ? `🚨 *Needs you now*\n${m.text}` : m.text;
      const options = m.actions?.length ? m.actions : m.answer?.options;
      if (m.inert?.length) return { sent: await post(`${body}\n${m.inert.slice(0, 3).join(" · ")} (a test: nothing to press here)`) };
      if (options?.length) {
        const list = options.slice(0, 9).map((t, i) => `${i + 1}. ${clip(String(t), 80)}`).join("\n");
        const meta: Posted = { kind: "options", options: options.slice(0, 9).map(String), ...(issue ? { task: issue } : {}), ...(m.answer && !m.actions?.length ? { since: m.answer.since } : {}) };
        return { sent: await post(`${head}${body}\n\n${list}\nReply with the number to this message.`, meta, issue) };
      }
      return { sent: await post(`${head}${body}`, undefined, issue) };
    },

    /**
     * What the owner wrote in the Aiden chat, inside the message's transaction: queued for the kernel (owner drain), so a crash
     * after the ack can't lose it. Anything not the owner's own JID, and the echo of our own messages, is dropped.
     */
    inbound(m: Msg, aiden: string): void {
      // Keyed by the owner's message id (a decision is keyed by its token at the kernel).
      const send = (p: OwnerPayload) => enqueue(p.t === "decide" || p.t === "notice" ? p : { ...p, key: m.id });
      if (agentSent.get(aiden, m.id)) return;
      if (!(m.from_me || owner().has(canon(m.sender)))) return;
      const text = (m.text ?? "").trim();
      if (!text) return;
      // A forward is someone else's text the owner passed along: the kernel fences it as information, never a decision, an answer or an instruction.
      if (m.forwarded) return send({ t: "message", text, forward: { from: "WhatsApp", date: new Date(m.ts > 1e12 ? m.ts : m.ts * 1000).toISOString() } });
      const quoted = m.quoted_id ?? undefined;
      const meta = quoted ? (JSON.parse((posted.get(quoted) as { body: string } | undefined)?.body ?? "null") as Posted | null) : null;
      const issue = quoted ? (threadOf.get(quoted) as { issue_id: string } | undefined)?.issue_id : undefined;
      if (meta?.kind === "card") {
        const decision = YES.test(text) ? meta.approve : NO.test(text) ? meta.reject : undefined;
        if (decision) return send({ t: "decide", token: decision, identifier: meta.identifier });
        return send({ t: "message", text: `Re ${meta.identifier}: ${text}`, ...(issue ? { task: issue } : {}) });
      }
      if (meta?.kind === "options") {
        const n = /^\s*([1-9])\s*[.!]?\s*$/.exec(text)?.[1];
        const pick = n ? meta.options[Number(n) - 1] : undefined;
        if (pick && meta.task && meta.since) return send({ t: "answer", task: meta.task, since: meta.since, text: pick });
        return send({ t: "message", text: pick ?? text, ...(meta.task ? { task: meta.task } : {}) });
      }
      send({ t: "message", text, ...(issue ? { task: issue } : {}) });
    },

    async deliver(p: OwnerPayload): Promise<void> {
      if (p.t === "message") return void (await kernel.ownerMessage({ sender: "owner", text: p.text, ...(p.task ? { task: p.task } : {}), ...(p.forward ? { forward: p.forward } : {}), ...(p.key ? { key: p.key } : {}) }));
      if (p.t === "notice") return tell(p.text);
      if (p.t === "decide") {
        const r = await kernel.decide({ token: p.token, sender: "owner", reply: true });
        return tell(decidedWords(r, p.identifier));
      }
      // The payload's key is its delivery: a retry of this very row resumes its claim, rather than being told `taken` and dropped.
      const claimed = await kernel.claimAnswer(p.task, p.since, p.key);
      if (claimed === "ok") {
        try {
          await kernel.ownerMessage({ sender: "owner", text: p.text, task: p.task, ...(p.key ? { key: p.key } : {}) });
        } catch (err) {
          // Best effort: the row stays and its retry resumes this claim by its delivery key, so the owner message's error is the one that counts.
          await kernel.releaseAnswer(p.task, p.since, p.key).catch(() => undefined);
          throw err;
        }
        return;
      }
      await tell(claimed === "stale" ? "That question was already answered, or it changed." : "Another answer is being sent; try again in a moment.");
    },

    async ensureChat(): Promise<void> {
      const wa = o.wa();
      if (!wa) return;
      const existing = store.getKv("aiden_chat");
      if (existing) {
        // Fail closed: until WhatsApp confirms the group still holds only the owner, nothing private is delivered to it.
        store.setKv("aiden_suspended", "1");
        const info = await wa.call<{ members?: unknown[] }>("group_info", { jid: existing });
        const only = Array.isArray(info.members) && info.members.every((m) => memberIds(m).some((j) => owner().has(canon(j))));
        store.setKv("aiden_suspended", only ? "" : "1");
        return;
      }
      const { jid } = await wa.call<{ jid: string }>("group_create", { name: "Aiden" });
      store.setKv("aiden_chat", canon(jid));
      await post("Hi, I'm Aiden. Write to me here and I'll answer. Approval requests and messages for you land in this chat too: reply *yes* or *no* to an approval request to decide it.");
    },
    say: (text: string) => post(text),
  };
}
export type Channel = ReturnType<typeof createChannel>;
