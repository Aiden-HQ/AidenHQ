// The summon contract (summon-agents spec, "The source contract"): the kernel calls context / reply / react here, with the
// service key, for a conversation the owner summoned an agent in. A WhatsApp chat is one conversation (events carry no `thread`).
// Message ids on this contract are the event ids `<chat jid>:<message id>`; a bare message id is read as in the call's chat.
// reply goes through send.ts' run (the writes table's idempotency, the per-chat gap, the hourly cap, an allocated id, so ingest
// drops the echo as agent-sent) and refuses a chat in whatsapp_exclude_chats; react is a plain reaction (no send cap: it is the 3 s ack).
import { createHash } from "node:crypto";
import type { Aliases } from "./filter.js";
import type { Settings } from "./ingest.js";
import { newId, type Run } from "./send.js";
import type { Store } from "./store.js";
import { WaError, type WaClient } from "./wa.js";

/** How long a chat stays forwarded while muted after the kernel last touched it (the connector never learns a task closed). */
export const WATCH_MS = 48 * 3_600_000;
export const EMOJI: Record<string, string> = { eyes: "👀" };
export type Reply = { status: number; body: unknown };
const reply = (status: number, body: unknown): Reply => ({ status, body });

const str = (v: unknown, max = 20_000) => (typeof v === "string" && v !== "" && v.length <= max ? v : undefined);
const JID = /^[0-9A-Za-z._-]{1,64}@(s\.whatsapp\.net|lid|g\.us)$/;
/** `<chat>:<message>` or a bare message id, in `chat`: the message id. */
function messageId(v: unknown, chat: string, canon: (j: string) => string): string | undefined {
  const s = str(v, 200);
  if (!s) return undefined;
  const i = s.lastIndexOf(":");
  if (i < 0) return /^[0-9A-Za-z]{1,64}$/.test(s) ? s : undefined;
  const id = s.slice(i + 1);
  return JID.test(s.slice(0, i)) && canon(s.slice(0, i)) === chat && /^[0-9A-Za-z]{1,64}$/.test(id) ? id : undefined;
}

export function createSummon(d: { wa: () => WaClient | undefined; store: Store; aliases: Aliases; settings: Pick<Settings, "exclude">; run: Run; now?: () => number }) {
  const now = d.now ?? Date.now;
  const db = d.store.db;
  const { canon } = d.aliases;
  const watch = db.prepare(`INSERT OR REPLACE INTO summoned_chats (chat, until) VALUES (?, ?)`);
  const written = db.prepare(`SELECT state, message_id FROM writes WHERE id = ?`);
  const agentSent = db.prepare(`SELECT 1 FROM agent_sent WHERE chat = ? AND id = ?`);
  const msgTs = db.prepare(`SELECT ts FROM message WHERE chat = ? AND id = ?`);
  const page = db.prepare(`SELECT id, sender, from_me, ts, text, media_kind FROM message WHERE chat = ? AND (ts < ? OR (ts = ? AND id < ?)) AND deleted = 0 ORDER BY ts DESC, id DESC LIMIT ?`);
  const contact = db.prepare(`SELECT name, push_name FROM contact WHERE jid = ?`);

  /** The chat of a call, or the refusal: bad id 400, an excluded chat 403, WhatsApp not connected 503. */
  function chatOf(b: any): { chat: string; wa: WaClient } | Reply {
    const r = str(b?.resource, 200);
    if (!r || !JID.test(r)) return reply(400, { error: "resource must be a chat JID" });
    const chat = canon(r);
    if (d.settings.exclude.has(chat)) return reply(403, { error: "this chat is excluded" });
    const wa = d.wa();
    if (!wa) return reply(503, { error: "WhatsApp isn't connected" });
    watch.run(chat, now() + WATCH_MS);
    return { chat, wa };
  }

  function context(b: any): Reply {
    const c = chatOf(b);
    if ("status" in c) return c;
    const n = Number.isInteger(b?.n) && b.n > 0 ? Math.min(b.n, 100) : 20;
    let before = Number.MAX_SAFE_INTEGER;
    let beforeId = "";
    if (b?.before !== undefined) {
      const id = messageId(b.before, c.chat, canon);
      const ts = id ? (msgTs.get(c.chat, id) as { ts: number } | undefined)?.ts : undefined;
      if (ts === undefined) return reply(400, { error: "before must be a message id this chat holds" });
      before = ts;
      beforeId = id!;
    }
    const rows = page.all(c.chat, before, before, beforeId, n) as { id: string; sender: string | null; from_me: number; ts: number; text: string | null; media_kind: string | null }[];
    const name = (j: string | null) => {
      const k = j ? (contact.get(j) as { name?: string; push_name?: string } | undefined) : undefined;
      return k?.name ?? k?.push_name ?? j ?? "";
    };
    return reply(200, {
      messages: rows.reverse().map((m) => ({
        id: `${c.chat}:${m.id}`, author: name(m.sender), is_owner: m.from_me === 1 && !agentSent.get(c.chat, m.id),
        text: m.text ?? `[${m.media_kind ?? "message"}]`, ts: new Date(m.ts * 1000).toISOString(),
      })),
    });
  }

  async function post(b: any): Promise<Reply> {
    const c = chatOf(b);
    if ("status" in c) return c;
    const key = str(b?.key, 200);
    const text = str(b?.text, 4096);
    const to = messageId(b?.in_reply_to, c.chat, canon);
    if (!key || !text || to === undefined) return reply(400, { error: "send { resource, in_reply_to, text, key }" });
    // The writes row's id is the idempotency key's hash: the same key reaches the same row, which sends at most once.
    const id = `summon-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
    const settled = () => {
      const w = written.get(id) as { state: string; message_id: string | null } | undefined;
      return w?.state === "done" && w.message_id ? w.message_id : undefined;
    };
    const done = settled();
    if (done) return reply(200, { id: `${c.chat}:${done}` });
    const r = await d.run({ id, kind: "whatsapp.reply", digest: "", idempotency_key: key, args: { action: "reply", chat_id: c.chat, reply_to_message_id: to, text, agent: "summon" } });
    const sent = settled();
    if (sent) return reply(200, { id: `${c.chat}:${sent}` });
    return reply(r.text.startsWith("Send cap") ? 429 : 502, { error: r.text });
  }

  async function react(b: any): Promise<Reply> {
    const c = chatOf(b);
    if ("status" in c) return c;
    const emoji = EMOJI[String(b?.emoji)];
    const mid = messageId(b?.message, c.chat, canon);
    if (!emoji || mid === undefined) return reply(400, { error: 'send { resource, message, emoji: "eyes" }' });
    const id = newId();
    db.prepare(`INSERT OR IGNORE INTO agent_sent (chat, id) VALUES (?, ?)`).run(c.chat, id);
    const t = db.prepare(`SELECT sender, from_me FROM message WHERE chat = ? AND id = ?`).get(c.chat, mid) as { sender?: string; from_me?: number } | undefined;
    await c.wa.call("react", { chat: c.chat, id, target: mid, emoji, ...(t?.sender ? { target_sender: t.sender } : {}), target_from_me: t?.from_me === 1 });
    return reply(200, {});
  }

  return {
    /** `context`, `reply` or `react` (the path after /summon/): a refusal or failure is a status the kernel reads. */
    async handle(op: string, body: unknown): Promise<Reply> {
      try {
        if (op === "context") return context(body);
        if (op === "reply") return await post(body);
        if (op === "react") return await react(body);
        return reply(404, { error: "not found" });
      } catch (e) {
        return reply(e instanceof WaError ? 502 : 500, { error: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    },
  };
}
