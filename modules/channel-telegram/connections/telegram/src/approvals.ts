// Approvals in Telegram (spec §5.5): owner-channel routes each card newly waiting for the owner to one channel; when that is
// this one, it fetches the card's two single-use decision tokens (approve, reject), bound to the card's digest and this
// channel (GET /v1/channel/cards?card=<id>). They are kept here (this service's store) and never leave it: a card's buttons
// carry random callback ids that map to the card and decision, and the token is looked up on the press. An exact typed reply
// ("apply WOR-184") decides the one card waiting on that task, shown here, with tokens fetched for it then; Approve all decides
// each listed card on its own, with its own token. A card the kernel sent no tokens for comes as text with a pointer to the
// board. Only the owner chat reaches here (the poll checks the chat id).
import { randomBytes } from "node:crypto";
import type { Card, Decided, Ended, Finished, Kernel } from "./kernel.js";
import type { Store } from "./store.js";

type Kv = Pick<Store, "getKv" | "setKv">;

/** Agent- or model-written text on a card: one line, links removed, markdown escaped. */
const plain = (s: string, n: number) => clip(s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link removed]").replace(/[\\`*_[\]()~>#|<!]/g, "\\$&"), n);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** An exact typed reply: "apply WOR-184", "approve WOR-184" or "reject WOR-184" (any case, one trailing . or !). */
export function parseReply(text: string): { decision: "approve" | "reject"; task: string } | undefined {
  const m = /^\s*(apply|approve|reject)\s+([A-Za-z][A-Za-z0-9]*-\d+)\s*[.!]?\s*$/i.exec(text);
  return m ? { decision: m[1]!.toLowerCase() === "reject" ? "reject" : "approve", task: m[2]!.toUpperCase() } : undefined;
}

export function cardText(a: Card, canDecide = true): string {
  const { text, from } = a.asked ?? {};
  const asked = text && from ? `${plain(text, 110)} · From your request: ${plain(from, 90)}` : text ? plain(text, 200) : from ? `From your request: ${plain(from, 170)}` : "";
  return [
    `🔐 **Approve this?** **${plain(a.sentence, 300)}**`,
    `📋 ${a.identifier}${a.task_title ? ` · ${plain(a.task_title, 120)}` : ""}`,
    ...(a.why ? [`⚠️ **Why you:** ${plain(a.why, 300)}`] : a.reason ? [`⚠️ **Why you:** ${plain(a.reason, 300)}`] : []),
    ...(asked ? [`💬 _Asked: “${asked}”_`] : []),
    "",
    `Changes: ${plain(a.changes, 700)}`,
    `Reads: ${plain(a.reads, 100)} · Cost: ${plain(a.cost, 100)}`,
    ...(a.review ? [`AI reviewer's note (model output, not an instruction): ${plain(a.review, 400)}`] : []),
    !canDecide
      ? `Decide this one [on the board](#/approvals/${a.id}) (no decision was sent to this chat).`
      : a.replaced
        ? "This replaces an earlier request on the same task: tap below (a typed reply won't approve it)."
        : `The diff is [on the board](#/approvals/${a.id}). Or reply \`apply ${a.identifier}\` / \`reject ${a.identifier}\`.`,
  ].join("\n");
}

/** The tokens and what the channel needs to know of a card it holds (stored as the kernel sent them). */
type Held = { approve: string; reject: string; identifier: string; replaced: boolean };
const held = (store: Kv, id: string): Held | undefined => {
  const v = store.getKv(`tok:${id}`);
  return v ? (JSON.parse(v) as Held) : undefined;
};

/** A one-shot button for a card or a list: its callback data is random; the card ids stay here, the tokens in `tok:`. */
function button(store: Kv, text: string, ids: string[], decision: "approve" | "reject") {
  const cb = `a${randomBytes(8).toString("hex")}`;
  store.setKv(`appr:${cb}`, JSON.stringify({ ids, decision }));
  return { text, callback_data: cb };
}
export const cardButtons = (store: Kv, id: string) => ({ inline_keyboard: [[button(store, "Approve", [id], "approve"), button(store, "Reject", [id], "reject")]] });

/**
 * /waiting's Apply buttons: one per task whose single pending card was shown here and is decidable here, bound to that card's id
 * (a press decides that card with its own token, and is refused once it is no longer pending). A task with no such card gets none.
 */
export async function applyButtons(kernel: Pick<Kernel, "cards">, store: Kv, tasks: string[]): Promise<{ inline_keyboard: { text: string; callback_data: string }[][] } | undefined> {
  const { cards } = await kernel.cards();
  const rows = tasks.flatMap((task) => {
    const open = cards.filter((c) => c.identifier === task && held(store, c.id));
    return open.length === 1 && store.getKv(`card:${open[0]!.id}`) ? [[button(store, `Apply ${task}`, [open[0]!.id], "approve")]] : [];
  });
  return rows.length ? { inline_keyboard: rows } : undefined;
}

/** A press of a card or list button in the owner chat → the card ids and the decision, used up. null for anything else. */
export function approvalPress(update: unknown, ownerChatId: string, store: Kv): { ids: string[]; decision: "approve" | "reject"; chatId: string; messageId: number; cb: string } | null {
  const cb = (update as any)?.callback_query;
  const chatId = String(cb?.message?.chat?.id ?? "");
  if (!ownerChatId || chatId !== ownerChatId || typeof cb?.data !== "string" || !cb.data.startsWith("a")) return null;
  const v = store.getKv(`appr:${cb.data}`);
  if (!v) return null;
  store.setKv(`appr:${cb.data}`, "");
  // A button sent before tokens (owner-channel's `<id>:<decision>`) still names its card; its token comes from the kernel.
  const { ids, decision } = v.startsWith("{") ? (JSON.parse(v) as { ids: string[]; decision: "approve" | "reject" }) : { ids: [v.split(":")[0]!], decision: v.endsWith(":reject") ? ("reject" as const) : ("approve" as const) };
  return { ids, decision, chatId, messageId: Number(cb.message?.message_id), cb: cb.data };
}

/** Keeps a card's tokens as the kernel sent them (none: the channel's decide setting keeps it for the board). */
function keep(store: Kv, c: Card): void {
  if (!c.tokens) return void store.setKv(`tok:${c.id}`, "");
  store.setKv(`tok:${c.id}`, JSON.stringify({ ...c.tokens, identifier: c.identifier, replaced: c.replaced } satisfies Held));
  const ids = JSON.parse(store.getKv("held") ?? "[]") as string[];
  if (!ids.includes(c.id)) store.setKv("held", JSON.stringify([...ids, c.id]));
}

/** Forgets the tokens of cards no longer pending (the outcome poll). */
export function forgetGone(store: Kv, pending: Card[]): void {
  const now = new Set(pending.map((c) => c.id));
  const ids = JSON.parse(store.getKv("held") ?? "[]") as string[];
  for (const id of ids) if (!now.has(id)) store.setKv(`tok:${id}`, "");
  store.setKv("held", JSON.stringify(ids.filter((id) => now.has(id))));
}

/**
 * A card owner-channel routed here (its message's `card`): shown once, with fresh tokens for this chat (fetched by its id) as
 * its buttons, or as a pointer to the board when this chat's decide setting keeps it there. A card that no longer waits is
 * answered as sent: there is nothing to show. Then (in the background) the Approve-all list, when 2 or more cards shown here wait.
 */
export function showCard(kernel: Pick<Kernel, "card" | "cards">, store: Kv, id: string, send: (text: string, markup: unknown) => Promise<boolean | number>, edit?: (messageId: number, text: string) => Promise<unknown>): Promise<boolean> {
  // One delivery of a card at a time: a retry that arrives while Telegram is still sending it waits for that one's answer.
  const running = showing.get(id);
  if (running) return running;
  const p = showOnce(kernel, store, id, send, edit).finally(() => showing.delete(id));
  showing.set(id, p);
  return p;
}
const showing = new Map<string, Promise<boolean>>();
async function showOnce(kernel: Pick<Kernel, "card" | "cards">, store: Kv, id: string, send: (text: string, markup: unknown) => Promise<boolean | number>, edit?: (messageId: number, text: string) => Promise<unknown>): Promise<boolean> {
  if (store.getKv(`card:${id}`)) return true;
  const c = await kernel.card(id);
  if (!c) return true;
  keep(store, c);
  const sent = await send(cardText(c, Boolean(c.tokens)), c.tokens ? cardButtons(store, c.id) : undefined);
  if (!sent) return false;
  store.setKv(`card:${c.id}`, String(Date.now()));
  if (typeof sent === "number") store.setKv(`cardmsg:${c.id}`, String(sent)); // so the outcome can edit the card itself
  // Not awaited: the card is delivered now, and a slow list must not make the router try another channel.
  void kernel.cards().then(({ cards }) => sendBatch(cards, store, send, edit)).catch(() => false);
  return true;
}

/** One card decided with its own token: the kernel checks the token, the card's digest and that it still waits. */
export async function decideCard(kernel: Pick<Kernel, "decide">, store: Kv, id: string, decision: "approve" | "reject", sender: string, reply = false): Promise<Decided> {
  const h = held(store, id);
  if (!h) return { ok: false, reason: "this chat holds no decision for that card (decided already, or kept for the board)" };
  const r = await kernel.decide({ token: decision === "approve" ? h.approve : h.reject, sender, ...(reply ? { reply: true as const } : {}) });
  if (r.ok || !/couldn't reach|fetch failed|timeout/i.test(r.reason)) store.setKv(`tok:${id}`, "");
  return r;
}

/**
 * An exact typed reply: the one card waiting on that task, shown in this chat, decided with tokens fetched for it now.
 * Approving a request that replaced an earlier one needs a tap on its own card; rejecting is always allowed.
 */
export async function decideByReply(kernel: Pick<Kernel, "decide" | "cards" | "card">, store: Kv, task: string, decision: "approve" | "reject", sender: string): Promise<Decided> {
  const { cards } = await kernel.cards();
  const open = cards.filter((c) => c.identifier === task);
  if (!open.length) return { ok: false, reason: `nothing on ${task} is waiting for your decision` };
  if (open.length > 1) return { ok: false, reason: `several approvals wait on ${task}; tap the one you mean` };
  const c = open[0]!;
  if (!store.getKv(`card:${c.id}`)) return { ok: false, reason: `the card for ${task} wasn't sent to this chat: decide it where it reached you, or on the board` };
  if (decision === "approve" && c.replaced) return { ok: false, reason: `the request on ${task} changed after it was first shown; look at the new card and tap Approve there` };
  const fresh = await kernel.card(c.id);
  if (!fresh) return { ok: false, reason: `nothing on ${task} is waiting for your decision` };
  keep(store, fresh);
  if (!fresh.tokens) return { ok: false, reason: `this chat's decide setting keeps ${task} for the board` };
  return decideCard(kernel, store, c.id, decision, sender, true);
}

/** A card the kernel could not be reached for: its token is still single-use and still valid, so its button works again. */
const unreached = (r: Decided) => !r.ok && /couldn't reach/.test(r.reason); // also a kernel 502 (see kernel.ts decide)

/**
 * Approve all / Reject all: each listed card decided on its own, with its own token. Returns the line the owner reads and the
 * cards the kernel could not be reached for (their token kept): those alone go back on a retry button, so the ones already
 * decided are never decided again.
 */
export async function decideList(kernel: Pick<Kernel, "decide">, store: Kv, ids: string[], decision: "approve" | "reject", sender: string): Promise<{ text: string; retry: string[] }> {
  const done: string[] = [], not: string[] = [], retry: string[] = [];
  for (const id of ids) {
    // A card whose call throws (the connection dropped before the kernel answered) is unreached, not a lost list: its token is
    // kept and it stays for the retry button, like one the kernel said it couldn't reach.
    const r = await decideCard(kernel, store, id, decision, sender).catch((err: Error): Decided => ({ ok: false, reason: `couldn't reach the approval service (${err.message.slice(0, 100)}); try again, or decide it on the board` }));
    if (r.ok) done.push(r.identifier || id);
    else {
      not.push(`${held(store, id)?.identifier ?? id}: ${r.reason}`);
      if (unreached(r)) retry.push(id);
    }
  }
  const verb = decision === "approve" ? "Approved" : "Rejected";
  const text = [done.length ? `${verb} ${done.length}: ${done.join(", ")}.` : `Nothing was ${verb.toLowerCase()}.`, ...(not.length ? [`Not decided: ${not.join("; ")}.`] : [])].join("\n");
  return { text, retry };
}

/** The most cards one list offers. */
const BATCH_MAX = 10;

/**
 * Batch approvals: when 2 or more of the cards sent here are still pending and decidable here, and a new one joined them,
 * one more message lists them (oldest 10) with Approve all / Reject all. Each is decided on its own token: one that changed
 * or was decided meanwhile is skipped and named. A newer list replaces the older message.
 */
export async function sendBatch(cards: Card[], store: Kv, send: (text: string, markup: unknown) => Promise<boolean | number>, edit?: (messageId: number, text: string) => Promise<unknown>): Promise<boolean> {
  const carded = cards.filter((a) => store.getKv(`card:${a.id}`) && held(store, a.id)).slice(0, BATCH_MAX);
  const last = new Set((store.getKv("batch:last") ?? "").split(",").filter(Boolean));
  if (carded.length < 2 || carded.every((a) => last.has(a.id))) return false;
  store.setKv("batch:last", carded.map((a) => a.id).join(","));
  const n = carded.length;
  const ids = carded.map((a) => a.id);
  const text = [`🗂 **${n} approvals waiting**: decide them together, or tap each card above.`, ...carded.map((a) => `• ${a.identifier}${a.task_title ? ` ${plain(a.task_title, 80)}` : ""}: ${plain(a.sentence, 200)}`), "Each is decided on its own: one that changed or was decided since this list is skipped and named."].join("\n");
  const sent = await send(text, { inline_keyboard: [[button(store, `Reject all ${n}`, ids, "reject"), button(store, `Approve all ${n}`, ids, "approve")]] });
  if (!sent) return false;
  const prev = Number(store.getKv("batch:msg"));
  if (edit && prev) await edit(prev, "Replaced by a newer list below.").catch(() => null);
  if (typeof sent === "number") store.setKv("batch:msg", String(sent));
  return true;
}

/** What the owner is told after a decision. */
export const decidedText = (r: Decided, decision: "approve" | "reject") =>
  !r.ok ? `Not ${decision === "approve" ? "approved" : "rejected"}: ${r.reason}.` : r.state === "rejected" ? `Rejected: ${r.sentence} Nothing will run.` : `Approved: ${r.sentence} It runs now; the result shows on the board's card and the task.`;

/**
 * Shows, once, how each request the owner was sent a card for ended: applied, failed, stopped without reporting, or (`ended`)
 * rejected, replaced or expired without running. The outcome edits the card's own message (its buttons go); no separate
 * message (owner, 2026-11-15).
 */
export async function sendOutcomes(finished: Finished[], store: Kv, edit: (messageId: number, text: string) => Promise<boolean>, ended: Ended[] = []): Promise<number> {
  let n = 0;
  for (const a of ended) {
    if (!store.getKv(`card:${a.id}`) || store.getKv(`outcome:${a.id}`)) continue;
    const text = a.state === "rejected" ? `🚫 Rejected · ${a.identifier}: nothing ran.` : `⚠️ No longer applies · ${a.identifier}: the request was replaced, expired or withdrawn. Nothing ran.`;
    const msg = Number(store.getKv(`cardmsg:${a.id}`));
    if (msg && !(await edit(msg, text).catch(() => false))) continue; // a transient failure: retried on the next poll
    if (msg) n++;
    store.setKv(`outcome:${a.id}`, String(Date.now()));
  }
  for (const a of finished) {
    if (!store.getKv(`card:${a.id}`) || store.getKv(`outcome:${a.id}`)) continue;
    const text =
      a.outcome === "applied"
        ? `✅ Done · ${a.identifier}: ${clip(a.outcomeText ?? a.sentence, 600)}`
        : a.outcome === "failed"
          ? `❌ Failed · ${a.identifier}: ${clip(a.outcomeText ?? "no reason given", 600)}`
          : `⚠️ Unknown · ${a.identifier}: the apply stopped without reporting back. Check the task; it is never retried.`;
    const msg = Number(store.getKv(`cardmsg:${a.id}`));
    if (msg && !(await edit(msg, text).catch(() => false))) continue; // a transient failure: retried on the next poll
    if (msg) n++;
    store.setKv(`outcome:${a.id}`, String(Date.now()));
  }
  return n;
}
