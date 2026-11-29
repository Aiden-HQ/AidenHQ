// The chat with Aiden: a WhatsApp group named "Aiden" that holds only the owner, as a channel of the owner's router
// (owner-channel). Outbound: POST /transport/send renders one owner message (a routed approval card, a question, plain text)
// into the group, prefixed `Aiden: `; its id is allocated and persisted first, so the echo of it never becomes owner input.
// Inbound: what the owner writes in the group is an owner message at the kernel; a quoted yes/no to a card's message spends that
// card's token; a quoted number answers a question's option. Only the owner's own JID counts (from_me, or their canonical
// JID), and delivery is suspended while anyone else is in the group. Personal WhatsApp has no buttons, hence the replies.
import type { Aliases, Me, Msg } from "./filter.js";
import { memberIds, stripDevice } from "./filter.js";
import { markAgentSend } from "./ingest.js";
import { newId } from "./send.js";
import type { Card, Kernel } from "./kernel.js";
import { renderWhatsapp } from "./format.js";
import type { Store } from "./store.js";
import type { WaClient } from "./wa.js";

/** What owner-channel sends (its Message): the text as the agent wrote it, the chat it belongs to, and a routed card. */
export type Message = {
  kind: string; text: string; head?: { agent: string; task: string; issue: string }; actions?: string[]; asks?: boolean;
  answer?: { options: string[]; since: string }; inert?: string[]; card?: { id: string; identifier: string; sentence: string; url: string };
};

/** What a message we posted means to a quoted reply (the `card_msg` table). */
type Posted =
  | { kind: "card"; card: string; identifier: string; approve: string; reject: string }
  | { kind: "options"; options: string[]; task?: string; since?: string };
/** A queued delivery to the kernel (the outbox's `owner` target). `key`: the owner's WhatsApp message id, so a redelivered row posts once (a decision is keyed by its token). */
export type OwnerPayload =
  | { t: "message"; text: string; task?: string; forward?: { from: string; date: string }; key?: string }
  | { t: "decide"; token: string; identifier: string }
  | { t: "answer"; task: string; since: string; text: string; key?: string };

const PREFIX = "Aiden: ";
const YES = /^\s*(yes|y|approve|approved|ok|okay|👍)\s*[.!]?\s*$/i;
const NO = /^\s*(no|n|reject|rejected|👎)\s*[.!]?\s*$/i;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** Agent- or model-written text on a card: one line, links and WhatsApp markup removed. */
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

export const decidedText = (r: { ok: boolean; reason?: string; state?: string; sentence?: string }, identifier: string): string =>
  !r.ok ? `Not decided (${identifier}): ${r.reason}.` : r.state === "rejected" ? `Rejected: ${r.sentence} Nothing will run.` : `Approved: ${r.sentence} It runs now; the result shows on the board.`;

export function createChannel(o: { store: Store; kernel: Kernel; wa: () => WaClient | undefined; aliases: Aliases; me: () => Me | undefined; log: { warn: (f: object, m: string) => void } }) {
  const { store, kernel, aliases } = o;
  const { canon } = aliases;
  const db = store.db;
  const posted = db.prepare(`SELECT body FROM card_msg WHERE id = ?`);
  const setPosted = db.prepare(`INSERT OR REPLACE INTO card_msg (id, body) VALUES (?, ?)`);
  const threadOf = db.prepare(`SELECT issue_id FROM msg_thread WHERE id = ?`);
  const setThread = db.prepare(`INSERT OR REPLACE INTO msg_thread (id, issue_id) VALUES (?, ?)`);
  const agentSent = db.prepare(`SELECT 1 FROM agent_sent WHERE chat = ? AND id = ?`);
  const queue = db.prepare(`INSERT INTO outbox (target, payload, created_at) VALUES ('owner', ?, ?)`);
  const owner = (): Set<string> => {
    const me = o.me();
    return new Set([me?.jid, me?.lid].filter((j): j is string => !!j).flatMap((j) => [canon(j), stripDevice(j)]));
  };
  const enqueue = (p: OwnerPayload) => void queue.run(JSON.stringify(p), Date.now());

  /** Posts one message into the Aiden chat; `meta` is what a quoted reply to it means. Returns false when it isn't deliverable. */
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
    /** POST /transport/send: one owner message into the Aiden chat. `off` when there is no deliverable chat (owner-channel tries its next). */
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
      const send = (p: OwnerPayload) => enqueue(p.t === "decide" ? p : { ...p, key: m.id });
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

    /** The owner drain's delivery of one queued payload; throws when the kernel can't be reached (it stays queued). */
    async deliver(p: OwnerPayload): Promise<void> {
      if (p.t === "message") return kernel.ownerMessage({ sender: "owner", text: p.text, ...(p.task ? { task: p.task } : {}), ...(p.forward ? { forward: p.forward } : {}), ...(p.key ? { key: p.key } : {}) });
      if (p.t === "decide") {
        const r = await kernel.decide(p.token);
        await post(decidedText(r, p.identifier));
        return;
      }
      // The payload's key is its delivery: a retry of this very row resumes its claim, rather than being told `taken` and dropped.
      const claimed = await kernel.claimAnswer(p.task, p.since, p.key);
      if (claimed === "ok") {
        try {
          await kernel.ownerMessage({ sender: "owner", text: p.text, task: p.task, ...(p.key ? { key: p.key } : {}) });
        } catch (err) {
          await kernel.releaseAnswer(p.task, p.since, p.key);
          throw err;
        }
        return;
      }
      await post(claimed === "stale" ? "That question was already answered, or it changed." : "Another answer is being sent; try again in a moment.");
    },

    /** On pairing: the "Aiden" group, created once (never again, even if the owner deletes it), and a welcome. */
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
