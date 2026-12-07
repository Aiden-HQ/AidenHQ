// The bot's updates as a pushed source. `listen` long-polls getUpdates (the kernel fills the bot token into the path) and
// pushes each update with its account; `webhook` maps one: `/start <code>` in a private chat redeems a pairing code, and
// a message in the owner's paired private chat becomes a `message` event from the owner. Nothing else is kept.
import type { HostApi, Item, SourceDecl } from "@aidenhq/core-sdk";
import { mediaOf, type Media } from "./media.ts";

const CONNECTION = "telegram_bot";
const POLL_S = 25;

export const DECL: SourceDecl = { name: CONNECTION, tables: [], cursor: "token", historyDays: 0, everyMs: 0 };

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

// What listen reaches of the host: its call's signal, the kernel's fetch and `sources.push`.
export type ListenHost = Pick<HostApi, "http" | "host"> & { call: Pick<HostApi["call"], "signal"> };

export async function listen(input: unknown, ctx: ListenHost): Promise<void> {
  const account = isMap(input) ? str(input.account) : "";
  // Telegram confirms every update below the offset a poll sends, and after a quiet week numbers the next one at
  // random: a held offset could confirm, unseen, an update numbered below it. So the offset goes out only on the poll
  // right after a committed batch (confirming exactly it), and every other poll sends none. A redelivered update after
  // a restart is the same event id, which the log keeps once.
  let confirm: string | undefined;
  while (!ctx.call.signal.aborted) {
    const url = `https://api.telegram.org/bot<token>/getUpdates?timeout=${POLL_S}${confirm ? `&offset=${confirm}` : ""}&allowed_updates=${encodeURIComponent('["message"]')}`;
    const res = await ctx.http.fetch({ url, credential: true });
    const body: unknown = JSON.parse(res.body);
    if (!isMap(body) || body.ok !== true || !Array.isArray(body.result)) throw new Error(`getUpdates answered ${res.status}: ${res.body.slice(0, 200)}`);
    confirm = undefined;
    for (const update of body.result) {
      if (!isMap(update) || typeof update.update_id !== "number") continue;
      // A file or voice note in the owner's chat is fetched here, before the update is pushed: the mapping only names it.
      const media = await ownerMedia(ctx, update);
      // A refused push ends the lease before anything past it is confirmed.
      const r = await ctx.host("sources.push", { type: "update", payload: { account, update, ...(media ? { media } : {}) } });
      if (!isMap(r) || r.committed !== true) throw new Error(`update ${update.update_id} did not commit: ${JSON.stringify(r).slice(0, 200)}`);
      confirm = String(update.update_id + 1);
    }
  }
}

// A message's file or voice note, only from the owner's paired private chat (a stranger's never fetches anything).
async function ownerMedia(ctx: ListenHost, update: Record<string, unknown>): Promise<Media | undefined> {
  const msg = isMap(update.message) ? update.message : {};
  const chat = isMap(msg.chat) ? msg.chat : {};
  if (chat.type !== "private" || !(isMap(msg.voice) || isMap(msg.document) || Array.isArray(msg.photo))) return undefined;
  const owner = await ctx.host("pairing.owner", { connection: CONNECTION });
  if (!isMap(owner) || owner.identity !== str(chat.id)) return undefined;
  return mediaOf(ctx, msg, str(update.update_id), isMap(msg.forward_origin) || isMap(msg.via_bot));
}

// What `listen` fetched for an update, as the mapping reads it back.
function mediaIn(v: unknown): Media {
  if (!isMap(v)) return {};
  const files = Array.isArray(v.files) ? v.files.filter(isMap).map((f) => ({ key: str(f.key), name: str(f.name) })).filter((f) => f.key && f.name) : [];
  return { ...(files.length ? { files } : {}), ...(str(v.heard) ? { heard: str(v.heard) } : {}), ...(str(v.say) ? { say: str(v.say) } : {}) };
}

// A forward's origin as one line: who sent it first, and when.
function origin(f: Record<string, unknown>): string {
  const u = isMap(f.sender_user) ? f.sender_user : {};
  const full = [str(u.first_name), str(u.last_name)].filter(Boolean).join(" ");
  const handle = u.username ? `@${str(u.username)}` : "";
  const name = full && handle ? `${full} (${handle})` : full || handle;
  const chat = isMap(f.chat) ? str(f.chat.title) : isMap(f.sender_chat) ? str(f.sender_chat.title) : "";
  const who = name || str(f.sender_user_name) || chat || "someone";
  return typeof f.date === "number" ? `${who}, ${new Date(f.date * 1000).toISOString()}` : who;
}

export async function webhook(input: unknown, ctx: HostApi): Promise<{ account: string; scope: string; items: Item[]; position: string }> {
  const env = isMap(input) && isMap(input.envelope) ? input.envelope : {};
  const p = isMap(env.payload) ? env.payload : {};
  const u = isMap(p.update) ? p.update : {};
  const account = str(p.account);
  const position = String(Number(u.update_id) + 1);
  const msg = isMap(u.message) ? u.message : {};
  const chat = isMap(msg.chat) ? msg.chat : {};
  const chatId = str(chat.id);
  const none = { account, scope: chatId || "bot", items: [], position };
  // Only a private chat pairs or speaks as the owner: in a group, the chat would let every member in.
  if (chat.type !== "private" || !chatId) return none;
  const text = str(msg.text) || str(msg.caption);
  const start = /^\/start\s+(\S{1,100})\s*$/.exec(text);
  if (start?.[1]) {
    await ctx.host("pairing.redeem", { connection: CONNECTION, code: start[1], identity: chatId });
    return none;
  }
  const owner = await ctx.host("pairing.owner", { connection: CONNECTION });
  // Anyone else's private chat (or the owner's before pairing) is told the bot is private; the kernel limits how often,
  // from the events it keeps (history from before a reconnect never counts).
  const sent = typeof msg.date === "number" ? new Date(msg.date * 1000).toISOString() : new Date().toISOString();
  if (!isMap(owner) || owner.identity !== chatId) return { ...none, items: [{ at: sent, events: [{ id: `unpaired:${str(u.update_id)}`, kind: "unpaired", resource: chatId, author: chatId, text: "(an unpaired chat)" }] }] };
  const media = mediaIn(p.media);
  if (!text && !media.files && !media.heard && !media.say) return none;
  // A forward, or an inline bot's result sent from the owner's chat, is someone else's text.
  const f = isMap(msg.forward_origin) ? msg.forward_origin : isMap(msg.via_bot) ? { sender_user: msg.via_bot } : undefined;
  const at = sent;
  // A reply to one of the bot's own messages answers the notice that message was: the kernel says which task, from the
  // send it recorded (never from the message's own words).
  const to = isMap(msg.reply_to_message) ? msg.reply_to_message : undefined;
  const answered = to && isMap(to.from) && to.from.is_bot === true && !f ? await ctx.host("notices.answered", { connection: CONNECTION, match: { "/result/message_id": str(to.message_id), "/result/chat/id": chatId } }) : undefined;
  const thread = isMap(answered) && typeof answered.task === "string" ? { task: answered.task, ...(typeof answered.wait === "string" ? { wait: answered.wait } : {}) } : undefined;
  const from = isMap(msg.from) ? str(msg.from.id) : chatId;
  return {
    account,
    scope: chatId,
    position,
    items: [{ at, events: [{ id: `message:${str(u.update_id)}`, kind: "message", resource: chatId, author: from, text, from_owner: true, data: { ...(f ? { forwarded_from: origin(f) } : thread ? { reply_to: thread } : {}), ...media } }] }],
  };
}
