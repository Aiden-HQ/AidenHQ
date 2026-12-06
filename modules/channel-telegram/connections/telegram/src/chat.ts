// Inbound chat bridge: owner messages (Telegram getUpdates, Slack self-DM) become comments on one rolling per-day "Chat with <owner>" issue assigned to the Chief of Staff, authored as the owner via the board key; forwarded text is fenced as data.
export const OWNER = {
  name: process.env.OWNER_NAME || "the owner",
  timezone: process.env.OWNER_TIMEZONE || "UTC",
  company: process.env.OWNER_COMPANY || "work",
};
import type { Logger } from "pino";
import type { Store } from "./store.js";
import { COMMANDS, type QuickReply } from "./commands.js";
import { approvalPress, decideByReply, decideCard, decideList, decidedText, parseReply } from "./approvals.js";
import type { Kernel } from "./kernel.js";
import { KernelError } from "@aidenhq/sdk/kernel-client";
import { fromAnswerCallback, fromTelegramCallback, type AnswerPress } from "./telegram.js";
import { chatAgentOf, routeOwnerMessage, type AgentLite } from "./threads.js";
import { markOwnerMessage } from "./send.js";
import { makeTyping } from "./typing.js";

interface ChatConfig {
  telegramToken: string;
  telegramChatId: string;
}
export interface ChatMessage {
  source: "telegram" | "slack";
  text: string;
  forward?: { from: string; date: string };
  /** A photo or document in the message: what to fetch from Telegram (the poll loop downloads it), then the bytes the kernel attaches. */
  attach?: { fileId: string; name: string; type: string; size?: number };
  file?: { name: string; type: string; data: string };
  voice?: boolean; // transcribed from a voice note: words may be misheard
  replyTo?: string;
  task?: string; // delivered to exactly this task (an answer bound to its wait), whatever replyTo maps to
  key?: string; // Telegram: this delivery's id (bot, update), so the kernel posts a retried one once
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const rec = (v: unknown): Record<string, any> => (v && typeof v === "object" ? (v as Record<string, any>) : {});

/** A file name as one plain line: no control characters, quotes, backticks or path marks (it is shown in the owner's message and stored as the file's name). */
const plainName = (n: string) => n.replace(/[\u0000-\u001f\u007f<>"`|*?:\\/]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);

/** The photo (its largest size) or document the owner sent; null for anything else. */
function attachmentOf(update: unknown): ChatMessage["attach"] | null {
  const msg = rec(rec(update).message);
  const sizes = Array.isArray(msg.photo) ? (msg.photo as Record<string, any>[]) : [];
  const photo = sizes.reduce<Record<string, any> | undefined>((big, p) => (!big || (Number(p.file_size) || 0) >= (Number(big.file_size) || 0) ? p : big), undefined);
  if (photo && str(photo.file_id)) return { fileId: str(photo.file_id), name: `photo-${rec(update).update_id}.jpg`, type: "image/jpeg", ...(photo.file_size ? { size: Number(photo.file_size) } : {}) };
  const doc = rec(msg.document);
  if (!str(doc.file_id)) return null;
  return { fileId: str(doc.file_id), name: plainName(str(doc.file_name)) || `document-${rec(update).update_id}`, type: str(doc.mime_type) || "application/octet-stream", ...(doc.file_size ? { size: Number(doc.file_size) } : {}) };
}

function fromTelegram(update: unknown, ownerChatId: string): ChatMessage | null {
  const msg = rec(rec(update).message);
  const text = str(msg.text) || str(msg.caption);
  const attach = attachmentOf(update);
  if (!ownerChatId || String(rec(msg.chat).id) !== ownerChatId || (!text && !attach)) return null;
  const f = rec(msg.forward_origin);
  const replyTo = rec(msg.reply_to_message).message_id;
  const more = attach ? { attach } : {};
  if (!f.type) return { source: "telegram", text, ...more, ...(replyTo ? { replyTo: String(replyTo) } : {}) };
  const u = rec(f.sender_user);
  const from =
    [u.first_name, u.last_name].filter(Boolean).join(" ") + (u.username ? ` (@${u.username})` : "") ||
    str(f.sender_user_name) || str(rec(f.chat).title) || str(rec(f.sender_chat).title) || "unknown";
  return { source: "telegram", text, ...more, forward: { from, date: f.date ? new Date(f.date * 1000).toISOString() : "unknown" } };
}

export const UNPAIRED_NOTICE_MS = 10 * 60_000;
export const UNPAIRED_NOTICE_MAX_INFLIGHT = 4;
export const UNPAIRED_NOTICE_MAX_PER_MINUTE = 6;
export const UNPAIRED_NOTICE_WINDOW_MS = 60_000;
export const UNPAIRED_NOTICE = "This bot isn't paired with AidenHQ yet. Open the board, then Settings, then the Telegram setup step, and tap its pairing link.";

export interface UnpairedLimiter {
  sent: Map<string, number>;
  inflight: number;
  recent: number[];
}

/** An unpaired bot answers a private text message once with how to pair (logged; nothing reaches the kernel): one notice per chat per UNPAIRED_NOTICE_MS, within the in-flight and per-minute caps, so strangers can't use up Telegram's bot-wide send quota just as the owner pairs. `limiter` lives for the whole poll: a fresh one per update would let every update through. Returns whether the update was such a message. */
export async function answerUnpaired(
  update: unknown,
  send: (chatId: string, text: string) => Promise<unknown>,
  log: { info: (fields: { chatId: string }, message: string) => void },
  limiter: UnpairedLimiter = { sent: new Map<string, number>(), inflight: 0, recent: [] },
  now = Date.now(),
): Promise<boolean> {
  const msg = rec(rec(update).message);
  const chat = rec(msg.chat);
  const text = str(msg.text) || str(msg.caption);
  if (!text || chat.type !== "private" || (typeof chat.id !== "number" && typeof chat.id !== "string")) return false;
  const chatId = String(chat.id);
  const { sent } = limiter;
  const last = sent.get(chatId);
  if (last !== undefined && now - last < UNPAIRED_NOTICE_MS) return false;
  if (limiter.inflight >= UNPAIRED_NOTICE_MAX_INFLIGHT) return false;
  // The aggregate budget: slots turning over fast still can't exceed a fixed rate for the whole bot.
  limiter.recent = limiter.recent.filter((at) => now - at < UNPAIRED_NOTICE_WINDOW_MS);
  if (limiter.recent.length >= UNPAIRED_NOTICE_MAX_PER_MINUTE) return false;
  // Forget chats whose window has passed, so a stranger writing once from many chats can't grow the map forever.
  for (const [id, at] of sent) if (now - at >= UNPAIRED_NOTICE_MS) sent.delete(id);
  sent.set(chatId, now);
  limiter.recent.push(now);
  limiter.inflight++;
  log.info({ chatId }, "unpaired chat messaged the bot; told how to pair");
  // Released however the send ends, or a failed one would hold a slot for good.
  try {
    // ignore: the notice is best effort
    await send(chatId, UNPAIRED_NOTICE).catch(() => undefined);
  } finally {
    limiter.inflight--;
  }
  return true;
}

function voiceReplyTo(update: unknown): string | undefined {
  const id = rec(rec(rec(update).message).reply_to_message).message_id;
  return id ? String(id) : undefined;
}

/** The file id of a voice note recorded in the owner chat; null for anything else (an attached audio file may be someone else's voice). */
function voiceFileId(update: unknown, ownerChatId: string): string | null {
  const msg = rec(rec(update).message);
  if (!ownerChatId || String(rec(msg.chat).id) !== ownerChatId || msg.forward_origin) return null;
  return str(rec(msg.voice).file_id) || null;
}

/** Delivers the owner's messages via POST /v1/channel/owner-message (stamped as this channel's): a reply continues that agent's chat, @name starts a new chat with that agent, anything else goes to Aiden's daily chat. Throws on failure so the caller can retry. */
export function makeChat(cfg: ChatConfig, store: Store, kernel: Pick<Kernel, "ownerMessage" | "read" | "stop"> & Partial<Pick<Kernel, "taskState">>, log: Logger) {
  const typing = kernel.taskState ? makeTyping({ token: cfg.telegramToken, chatId: () => cfg.telegramChatId, kernel: { taskState: kernel.taskState } }) : undefined;
  let company: string | undefined;
  const companyId = async (): Promise<string> => {
    if (company) return company;
    const c = ((await kernel.read("/api/companies")) as any[]).find((x) => x.status !== "archived" && x.name === OWNER.company)?.id;
    if (!c) throw new Error(`company ${OWNER.company} not found`);
    return (company = String(c));
  };
  let agentCache: { at: number; list: AgentLite[] } | undefined;
  const agents = async (): Promise<AgentLite[]> => {
    if (agentCache && Date.now() - agentCache.at < 300_000) return agentCache.list;
    return (agentCache = { at: Date.now(), list: await kernel.read(`/api/companies/${await companyId()}/agents`) }).list;
  };
  const deliver = async (m: ChatMessage): Promise<void> => {
    const route = m.task ? ({ kind: "reply", issueId: m.task } as const) : m.source === "telegram" && !m.forward ? routeOwnerMessage(m.text, m.replyTo ? { chatId: cfg.telegramChatId, messageId: m.replyTo } : undefined, store, await agents()) : ({ kind: "aiden" } as const);
    let task: string | undefined;
    // As the board's chat does: the words, then the files named, and the file itself attached to the task.
    const text = m.file ? `${m.text ? `${m.text}\n\n` : ""}Attached: \`${m.file.name}\`` : m.text;
    const body = { sender: "owner", text, ...(m.file ? { file: m.file } : {}), ...(m.voice ? { voice: true as const } : {}), ...(m.forward ? { forward: m.forward } : {}), ...(m.key ? { key: m.key } : {}) };
    if (route.kind === "reply") {
      // The chat's recorded agent takes it back if nobody holds it now (the kernel reassigns only an unassigned chat).
      // ignore: a failed read reads as none
      const issue = await kernel.read(`/api/issues/${encodeURIComponent(route.issueId)}`).catch(() => null);
      const agent = issue && !issue.assigneeAgentId ? chatAgentOf(issue.description) : undefined;
      task = (await kernel.ownerMessage({ ...body, task: route.issueId, ...(agent ? { agent } : {}) })).task?.id ?? route.issueId;
    } else if (route.kind === "new") {
      const r = await kernel.ownerMessage({ ...body, agent: route.agentId, ...(route.note ? { note: route.note } : {}) });
      log.info({ issue: r.task?.identifier }, "new chat from the owner");
      task = r.task?.id;
    } else task = (await kernel.ownerMessage(body)).task?.id;
    markOwnerMessage(store);
    typing?.start(task);
  };
  const stop = async (replyTo: string | undefined): Promise<string> => {
    const issueId = replyTo ? store.threadOf("telegram", cfg.telegramChatId, replyTo) : undefined;
    if (!issueId) return "Reply /stop to the message of the chat you want to stop.";
    typing?.stop(issueId);
    const r = await kernel.stop(issueId);
    return r.stopped ? "Stopped." : "Nothing was running in that chat.";
  };
  return Object.assign(deliver, { stop, company: companyId });
}

const VOICE_OFF = "Voice notes are off. To turn them on, install Voice notes from the board's Modules page (or ask Aiden). Until then, please type it.";

interface TelegramExtras {
  command: (text: string) => Promise<QuickReply | null>;
  transcribe?: (fileId: string) => Promise<string | null>;
  reply: (r: QuickReply) => Promise<unknown>;
  stop?: (replyTo: string | undefined) => Promise<string>;
  approvals?: { kernel: Pick<Kernel, "decide" | "cards" | "card" | "claimAnswer" | "releaseAnswer">};
  start?: (update: unknown) => Promise<boolean>;
  /** The cutover's ingress tap (ingress-capture.ts): each update once its offset is stored, never a pairing `/start`. Never awaited. */
  capture?: (update: unknown) => void;
}

/** A press on an answer button, claimed at the kernel first: "sent" and "stale" use the button up, "taken" (another answer holds the claim) leaves it. A failed claim or delivery gives the claim back and rethrows, so the update's retry resumes. */
export async function pressAnswer(a: AnswerPress, kernel: Pick<Kernel, "claimAnswer" | "releaseAnswer">, store: Store, deliver: (m: ChatMessage) => Promise<void>, delivery?: string): Promise<"sent" | "stale" | "taken"> {
  // The delivery key goes with the claim so a retry of this very update (a restart after the claim, before the post) resumes it instead
  // of being told `taken` and acknowledged without ever answering.
  const claimed = await kernel.claimAnswer(a.task, a.since, delivery);
  // ignore: the release is best effort; the delivery error is rethrown
  if (claimed === "ok") await deliver({ ...a.message, task: a.task }).catch(async (err) => { await kernel.releaseAnswer(a.task, a.since, delivery).catch(() => {}); throw err; });
  if (claimed !== "taken") store.setKv(`ans:${a.data}`, "");
  return claimed === "ok" ? "sent" : claimed;
}

const FILE_MAX = 10 * 1024 * 1024; // what a task can hold (the kernel and the board refuse more); the Bot API itself stops at 20 MB
/** What the agent can view of an image: tasks-mcp's task_file_read refuses a bigger one, and the model API caps an image near here. */
const IMAGE_MAX = 5 * 1024 * 1024;
const FILE_TOO_BIG = "That file is over 10 MB, the most a task can hold, so it didn't reach Aiden. Send a smaller one.";
const IMAGE_TOO_BIG = "That image is over 5 MB, the most Aiden can view, so it didn't reach Aiden. Send a smaller one.";
const IMAGE_FORMAT = "I can't view that image format (Aiden reads JPEG, PNG, GIF and WebP). Send it as a JPEG or PNG.";
const FILE_FAILED = "I couldn't download that file from Telegram, so it didn't reach Aiden. Please send it again.";
const isImage = (type: string) => type.startsWith("image/");
/** The image types the agent can view (tasks-mcp's task_file_read): anything else is refused rather than delivered unreadable. */
const VIEWABLE_IMAGE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const viewable = (type: string) => !isImage(type) || VIEWABLE_IMAGE.has(type.toLowerCase());
/** The size past which this file is refused, with the notice for the owner: an image has the reader's smaller limit. */
const tooBig = (type: string, size: number) => (isImage(type) && size > IMAGE_MAX ? IMAGE_TOO_BIG : size > FILE_MAX ? FILE_TOO_BIG : null);

/** A photo or document from the owner's chat: its bytes (base64) for the kernel to attach, or the notice to give the owner when it can't be had. */
export async function downloadFile(token: string, a: NonNullable<ChatMessage["attach"]>): Promise<{ name: string; type: string; data: string } | { notice: string }> {
  if (!viewable(a.type)) return { notice: IMAGE_FORMAT };
  const known = tooBig(a.type, a.size ?? 0);
  if (known) return { notice: known };
  try {
    const got = (await (await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(a.fileId)}`, { signal: AbortSignal.timeout(15_000) })).json()) as { ok?: boolean; description?: string; result?: { file_path?: string; file_size?: number } };
    if (!got.ok || !got.result?.file_path) return { notice: /too big/i.test(got.description ?? "") ? FILE_TOO_BIG : FILE_FAILED };
    const listed = tooBig(a.type, got.result.file_size ?? 0);
    if (listed) return { notice: listed };
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${got.result.file_path}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return { notice: FILE_FAILED };
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length && !tooBig(a.type, bytes.length) ? { name: a.name, type: a.type, data: bytes.toString("base64") } : { notice: bytes.length ? tooBig(a.type, bytes.length)! : FILE_FAILED };
  } catch {
    return { notice: FILE_FAILED };
  }
}

/** Whether an update came from the paired owner's chat (a message or a button press there): only those are captured. */
const ownerChat = (u: unknown, chatId: string | undefined) => {
  const x = u as { message?: { chat?: { id?: unknown } }; callback_query?: { message?: { chat?: { id?: unknown } } } }; // as: a Bot API update
  const id = x.message?.chat?.id ?? x.callback_query?.message?.chat?.id;
  return Boolean(chatId) && id !== undefined && String(id) === chatId;
};

/** One poll: getUpdates, then each update handled. `signal` stops it: an aborted getUpdates returns instead of retrying. */
export async function startTelegramPoll(cfg: ChatConfig, store: Store, deliver: (m: ChatMessage) => Promise<void>, log: Logger, extras?: TelegramExtras, signal?: AbortSignal): Promise<void> {
  const base = `https://api.telegram.org/bot${cfg.telegramToken}`;
  const tg = (method: string, body: unknown) =>
    // ignore: a failed Telegram call reads as no answer
    fetch(`${base}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }).catch(() => null);
  log.info("telegram polling started");
  const unpaired = { sent: new Map<string, number>(), inflight: 0, recent: [] as number[] };
  if (extras) await tg("setMyCommands", { commands: COMMANDS });
  // Each delivery's key for the kernel: the bot (the token's public id part, so a new bot's update ids never match an old one's) and the update.
  const bot = cfg.telegramToken.split(":")[0];
  for (;;) {
    let handling: number | undefined;
    try {
      const offset = Number(store.getKv("tg_offset") ?? 0);
      const q = new URLSearchParams({ timeout: "30", offset: String(offset), allowed_updates: '["message","callback_query"]' });
      const res = await fetch(`${base}/getUpdates?${q}`, { signal: signal ? AbortSignal.any([AbortSignal.timeout(45_000), signal]) : AbortSignal.timeout(45_000) });
      const data = (await res.json()) as { ok?: boolean; result?: { update_id: number }[] };
      if (!data.ok) throw new Error(`getUpdates ${res.status}`);
      for (const u of data.result ?? []) {
        handling = u.update_id;
        if (await extras?.start?.(u)) {
          store.setKv("tg_offset", String(u.update_id + 1));
          continue;
        }
        // Not awaited: a slow send to a stranger must not hold up the owner's own pairing or chat.
        if (!cfg.telegramChatId) void answerUnpaired(u, (chat_id, text) => tg("sendMessage", { chat_id, text }), log, unpaired);
        const key = `${bot}:${u.update_id}`;
        const m = fromTelegram(u, cfg.telegramChatId);
        const stopping = m && !m.forward && m.text.trim() === "/stop" && extras?.stop ? await extras.stop(m.replyTo) : null;
        const reply = m && !m.forward && extras?.approvals ? parseReply(m.text) : undefined;
        const unreachable = (err: Error) => ({ ok: false as const, reason: `couldn't reach the kernel (${err.message.slice(0, 100)}); try again, or decide it on the board` });
        const decided = reply ? { text: decidedText(await decideByReply(extras!.approvals!.kernel, store, reply.task, reply.decision, "owner").catch(unreachable), reply.decision) } : null;
        const quick = stopping ? { text: stopping } : decided ? decided : m && !m.forward && extras ? await extras.command(m.text) : null;
        if (quick) await extras!.reply(quick);
        else if (m && !store.getKv(`msg:${u.update_id}`)) {
          const { attach, ...words } = m;
          const got = attach ? await downloadFile(cfg.telegramToken, attach) : undefined;
          if (got && "notice" in got) {
            // The owner hears why before the update is let go: a notice that didn't send is retried with it.
            if ((await extras?.reply({ text: got.notice })) === false) throw new Error("the file notice didn't reach Telegram");
          }
          else await deliver({ ...words, key, ...(got ? { file: got } : {}) });
          store.setKv(`msg:${u.update_id}`, "1"); // a retry of this update (its voice note failed) doesn't deliver the caption again
        }
        const voice = extras && voiceFileId(u, cfg.telegramChatId);
        if (voice) {
          // The transcript and its echo are kept per update: a delivery that fails and is retried every 10 s transcribes and echoes once.
          const kept = store.getKv(`heard:${u.update_id}`) || undefined;
          const heard = kept ?? (extras.transcribe ? await extras.transcribe(voice).catch((err) => (log.warn({ err: String(err) }, "transcription failed"), "")) : null);
          if (heard && kept === undefined) store.setKv(`heard:${u.update_id}`, heard);
          if (heard === null) {
            await extras.reply({ text: VOICE_OFF });
            store.setKv(`heard:${u.update_id}`, "");
          } else if (!heard) {
            await extras.reply({ text: "I couldn't make out that voice note. Please type it." });
            store.setKv(`heard:${u.update_id}`, "");
          } else {
            // Echoed first and confirmed, so a misheard word is seen before anyone acts on it: a transcript the owner never saw is not delivered.
            if (!store.getKv(`echoed:${u.update_id}`)) {
              if ((await extras.reply({ text: `🎙 Heard: "${heard}"` })) === false) throw new Error("the transcript echo didn't reach Telegram");
              store.setKv(`echoed:${u.update_id}`, "1");
            }
            const replyTo = voiceReplyTo(u);
            await deliver({ source: "telegram", text: heard, voice: true, key: `${key}:voice`, ...(replyTo ? { replyTo } : {}) });
            // This update is done: its transcript and echo go with it, so a private transcript isn't kept after its delivery.
            store.setKv(`heard:${u.update_id}`, "");
            store.setKv(`echoed:${u.update_id}`, "");
          }
        }
        const card = extras?.approvals ? approvalPress(u, cfg.telegramChatId, store) : null;
        if (card) {
          const k = extras!.approvals!.kernel;
          const one = card.ids.length === 1;
          const r = one ? await decideCard(k, store, card.ids[0]!, card.decision, "owner").catch(unreachable) : undefined;
          // Even a list that fails as a whole keeps every card for the retry button: their tokens are still valid.
          const list = one ? undefined : await decideList(k, store, card.ids, card.decision, "owner").catch((err: Error) => ({ text: unreachable(err).reason, retry: card.ids }));
          const unreached = one ? (r && !r.ok && /couldn't reach/.test(r.reason) ? card.ids : []) : list!.retry;
          if (unreached.length) {
            store.setKv(`appr:${card.cb}`, JSON.stringify({ ids: unreached, decision: card.decision }));
            await tg("editMessageReplyMarkup", { chat_id: card.chatId, message_id: card.messageId, reply_markup: { inline_keyboard: [[{ text: `⚠ Retry ${unreached.length === 1 ? "this one" : `these ${unreached.length}`}`, callback_data: card.cb }]] } });
          } else {
            const label = one ? (r!.ok ? (r!.state === "rejected" ? "✗ Rejected" : "✓ Approved") : "⚠ Not decided") : card.decision === "approve" ? "✓ Approve all pressed" : "✗ Reject all pressed";
            await tg("editMessageReplyMarkup", { chat_id: card.chatId, message_id: card.messageId, reply_markup: { inline_keyboard: [[{ text: label, callback_data: "done" }]] } });
          }
          if (!one) store.setKv("batch:msg", "");
          await extras!.reply({ text: one ? decidedText(r!, card.decision) : list!.text });
        }
        const press = card ? null : fromTelegramCallback(u, cfg.telegramChatId, store);
        if (press) {
          // Used up only once delivered: a failure or a restart midway leaves it for the update's retry (the key makes that one post).
          await deliver({ ...press.message, key });
          store.setKv(`btn:${(u as any).callback_query.data}`, "");
          await tg("editMessageReplyMarkup", { chat_id: press.chatId, message_id: press.messageId, reply_markup: { inline_keyboard: [[{ text: `✓ ${press.label}`, callback_data: "done" }]] } });
        }
        const answer = card || press || !extras?.approvals ? null : fromAnswerCallback(u, cfg.telegramChatId, store);
        let said = press ? `Sent: ${press.label}` : undefined;
        if (answer) {
          const claimed = await pressAnswer({ ...answer, message: { ...answer.message, key } }, extras!.approvals!.kernel, store, deliver, key);
          if (claimed !== "taken") await tg("editMessageReplyMarkup", { chat_id: answer.chatId, message_id: answer.messageId, reply_markup: { inline_keyboard: [[{ text: claimed === "sent" ? `✓ ${answer.label}` : "Already answered", callback_data: "done" }]] } });
          said = claimed === "sent" ? `Sent: ${answer.label}` : claimed === "stale" ? "Already answered, or the question changed." : "Another answer is being sent; try again in a moment.";
        }
        if ((u as { callback_query?: { data?: string } }).callback_query?.data === "test") said = "Test received";
        const cbId = (u as { callback_query?: { id?: string } }).callback_query?.id;
        if (cbId) await tg("answerCallbackQuery", { callback_query_id: cbId, ...(said ? { text: said } : {}) });
        store.setKv("tg_offset", String(u.update_id + 1));
        for (const k of ["msg", "heard", "echoed"]) store.setKv(`${k}:${u.update_id}`, "");
        if (ownerChat(u, cfg.telegramChatId)) extras?.capture?.(u);
      }
    } catch (err) {
      // An update the kernel refuses for good (a deleted chat task, a removed agent) is skipped, or it blocks every later message.
      if (handling !== undefined && err instanceof KernelError && [400, 404, 422].includes(err.status)) {
        store.setKv("tg_offset", String(handling + 1));
        for (const k of ["msg", "heard", "echoed"]) store.setKv(`${k}:${handling}`, "");
        log.warn({ err: String(err).replace(cfg.telegramToken, "***"), update: handling }, "telegram update refused by the kernel; skipped");
        // ignore: a reply is best effort; the outcome is already recorded
        await extras?.reply({ text: "⚠ That message couldn't be delivered: the kernel refused it (its chat or agent may be gone). Send it again as a new message." }).catch(() => {});
        continue;
      }
      if (signal?.aborted) return;
      log.warn({ err: String(err).replace(cfg.telegramToken, "***") }, "telegram poll failed; retrying");
      await new Promise<void>((r) => {
        const t = setTimeout(r, 10_000);
        signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
      });
    }
  }
}
