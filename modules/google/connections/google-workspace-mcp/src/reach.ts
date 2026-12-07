// Agent email addresses (agent-reach spec): an address that lands in the owner's Gmail and that the owner can send as (a Workspace
// alias or group, or a plus-address) becomes an agent's own. This file holds the parts the mail feed and the summon calls share: the
// durable state, the address book and identity check, the send ledger (provenance for every agent send), and `toEvent`, which turns
// mail to or cc an address into the kernel event for its agent (`to_agent`, `entry`). mailfeed.ts reads each mailbox and decides
// which events a message becomes; summon.ts is the kernel's context/prepare/reply/react.
//
// One consumer per message: a message to an agent's address is that agent's reach event only, so Intake never sees it. With no
// address configured nothing here runs and gmail_send behaves as before.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { GoogleApiError, GoogleAuthError } from "./google.js";
import { automated, category, SEND_HEADER } from "./inbox.js";
import { header, messageText, type GmailMessage, type Workspace } from "./workspace.js";

export type Address = { agent: string; address: string };
const EMAIL = /^[^\s<>,;:"'()\\]+@[^\s<>,;:"'()\\]+\.[^\s<>,;:"'()\\]+$/;
export const isEmail = (v: string) => v.length <= 320 && EMAIL.test(v);

/** The setting `google_agent_addresses` as the service reads it (a JSON list of `{ agent, address }`): anything malformed is skipped. */
export function parseAddresses(json: string | undefined): Address[] {
  let raw: unknown;
  try { raw = JSON.parse(json || "[]"); } catch { return []; }
  const out: Address[] = [];
  for (const e of Array.isArray(raw) ? raw : []) {
    const agent = typeof e?.agent === "string" ? e.agent.trim() : "", address = typeof e?.address === "string" ? e.address.trim().toLowerCase() : "";
    if (agent && isEmail(address) && !out.some((o) => o.address === address)) out.push({ agent, address });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ durable state

type Send = { at: number; account: string; token: string; state: "pending" | "sent"; message_id?: string; thread_id?: string };
type Data = { cursors: Record<string, number>; history: Record<string, { id: string; at: number }>; starts: Record<string, number>; seen: Record<string, number>; sends: Record<string, Send>; drive?: Record<string, string>; feed?: Record<string, { at?: number; gap?: true }> };
const SEEN_KEEP_MS = 14 * 86_400_000, SENDS_KEEP_MS = 30 * 86_400_000;

/** The mail feed's checkpoint per account (its Gmail History id and when it was saved), when each agent address was first covered, the
 *  ids of events the feed has handed to the kernel, and the send ledger: one small JSON file in the service's state dir, written
 *  whole and renamed into place. Without a file it lives in memory (tests). `batch` writes once for everything set inside it. */
export class ReachState {
  private d: Data = { cursors: {}, history: {}, starts: {}, seen: {}, sends: {} };
  private depth = 0;
  private dirty = false;
  constructor(private readonly file?: string, now = Date.now()) {
    if (file && existsSync(file)) {
      try { this.d = { cursors: {}, history: {}, starts: {}, seen: {}, sends: {}, ...(JSON.parse(readFileSync(file, "utf8")) as Partial<Data>) }; } catch { /* unreadable: start clean, every mailbox starts at its current History id */ }
    }
    for (const [k, at] of Object.entries(this.d.seen)) if (at < now - SEEN_KEEP_MS) delete this.d.seen[k];
    for (const [k, s] of Object.entries(this.d.sends)) if (s.at < now - SENDS_KEEP_MS) delete this.d.sends[k];
  }
  private save() {
    if (this.depth) { this.dirty = true; return; }
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.d));
    renameSync(`${this.file}.tmp`, this.file);
  }
  batch<T>(fn: () => T): T {
    this.depth++;
    try { return fn(); } finally { if (--this.depth === 0 && this.dirty) { this.dirty = false; this.save(); } }
  }
  /** Where the agent-address poller before the mail feed had got to for an address (ms): read once, to catch up from there. */
  legacyCursor(address: string): number | undefined { return this.d.cursors[address]; }
  /** An account's saved Gmail History id and when it was saved. */
  history(account: string): { id: string; at: number } | undefined { return this.d.history[account]; }
  setHistory(account: string, id: string, at: number) { this.d.history[account] = { id, at }; this.save(); }
  /** Moves everything saved for an account to its new name (a legacy sign-in saved under its email). */
  rename(from: string, to: string) {
    for (const m of [this.d.history, this.d.drive ?? {}] as Record<string, unknown>[]) if (from in m) { m[to] = m[from]; delete m[from]; }
    this.save();
  }
  /** An account's Drive Changes page token (drivefeed.ts). */
  driveToken(account: string): string | undefined { return this.d.drive?.[account]; }
  setDriveToken(account: string, token: string) { (this.d.drive ??= {})[account] = token; this.save(); }
  /** A feed's health rows (feedhealth.ts), keyed `<source>\0<account>`: when its last normal pass row was written, and whether a
   *  gap marker is still open (the next healthy poll writes the pass that clears it, whatever the interval). */
  lastPass(key: string): number | undefined { return this.d.feed?.[key]?.at; }
  gapOpen(key: string): boolean { return this.d.feed?.[key]?.gap === true; }
  markGap(key: string) { ((this.d.feed ??= {})[key] ??= {}).gap = true; this.save(); }
  markPass(key: string, at: number) { const e = ((this.d.feed ??= {})[key] ??= {}); e.at = at; delete e.gap; this.save(); }
  /** When an address was first covered: mail from before it is never handed to the agent. */
  start(address: string): number | undefined { return this.d.starts[address]; }
  setStart(address: string, ms: number) { this.d.starts[address] = ms; this.save(); }
  seen(id: string): boolean { return id in this.d.seen; }
  markSeen(id: string, at: number) { this.d.seen[id] = at; this.save(); }
  /** Whether `token` is one of our own sends' (any mailbox: an agent-to-agent copy lands in another inbox, not in Sent). */
  ours(token: string): boolean { return Object.values(this.d.sends).some((x) => x.token === token); }
  send(key: string): Send | undefined { return this.d.sends[key]; }
  setSend(key: string, s: Send) { this.d.sends[key] = s; this.save(); }
  delSend(key: string) { delete this.d.sends[key]; this.save(); }
}

// ------------------------------------------------------------------------------------------------ identities

type Sender = { email: string; name?: string; primary: boolean; verified: boolean };
/** Each account's send-as list (`users.settings.sendAs`), kept 5 minutes. */
export class Identities {
  private readonly cache = new Map<string, { at: number; list: Sender[] }>();
  constructor(private readonly ws: (account: string) => Workspace | undefined, private readonly now = Date.now) {}
  private async list(account: string): Promise<Sender[]> {
    const hit = this.cache.get(account);
    if (hit && this.now() - hit.at < 300_000) return hit.list;
    const w = this.ws(account);
    if (!w) return [];
    const list = await w.sendAs();
    this.cache.set(account, { at: this.now(), list });
    return list;
  }
  /** Whether `account` may send as `address`: a verified send-as entry, or a plus-address of the account's own primary. */
  async check(account: string, address: string): Promise<{ ok: boolean; name?: string }> {
    const list = await this.list(account), a = address.toLowerCase();
    const hit = list.find((s) => s.email === a);
    if (hit) return { ok: hit.verified, ...(hit.name ? { name: hit.name } : {}) };
    const base = list.find((s) => s.primary), m = /^([^+@]+)\+[^@]+@(.+)$/.exec(a);
    if (base && m && `${m[1]}@${m[2]}` === base.email) return { ok: true, ...(base.name ? { name: base.name } : {}) };
    return { ok: false };
  }
  /** The first account (the primary first) that may send as `address`. */
  async owner(accounts: string[], address: string): Promise<{ account: string; name?: string } | undefined> {
    let failed: unknown;
    for (const account of accounts) {
      try {
        const c = await this.check(account, address);
        if (c.ok) return { account, ...(c.name ? { name: c.name } : {}) };
      } catch (err) { failed ??= err; }
    }
    // A lookup that failed proves nothing about who owns the address: it fails, it is never "nobody".
    if (failed) throw failed;
    return undefined;
  }
}

// ------------------------------------------------------------------------------------------------ send ledger

/** The token an agent send carries in SEND_HEADER: fresh for each logical send (the key and the attempt's time), and kept in its
 *  ledger record so only a retry of that send reconciles against it. */
export const tokenOf = (key: string, at: number) => createHash("sha256").update(`${key}:${at}`).digest("hex").slice(0, 32);
/** The key of a gmail_send: the same call again is the same send. A send through `draft_id` is its own call, distinct from a plain send of the same body. */
export const mailKey = (account: string, m: { to: string[]; cc?: string[]; bcc?: string[]; subject?: string; body: string; thread_id?: string; draft_id?: string }) =>
  // draft_id is appended only when present: a plain send's key stays byte-identical to before, so an in-flight plain send still reconciles.
  createHash("sha256").update(JSON.stringify([account, m.to, m.cc ?? [], m.bcc ?? [], m.subject ?? "", m.thread_id ?? "", m.body, ...(m.draft_id !== undefined ? [m.draft_id] : [])])).digest("hex");

/** A failure that may have sent the message anyway (the answer lost, a timeout, a 5xx): every other failure proves nothing was sent. */
export function ambiguous(err: unknown): boolean {
  if (err instanceof GoogleAuthError) return false;
  if (err instanceof GoogleApiError) return err.status >= 500 || err.status === 408;
  const e = err as { name?: string };
  return err instanceof TypeError || err instanceof SyntaxError || e?.name === "TimeoutError" || e?.name === "AbortError";
}

const PENDING_MS = 10 * 60_000;
type Sent = { message_id: string; thread_id: string };
/**
 * Every outbound Gmail write is recorded before it is attempted (the key, the account, the time) and stamped with its token in
 * SEND_HEADER. An attempt whose outcome is unknown stays pending; the next attempt with that key first looks for the stamped
 * message in the account's sent mail and returns it instead of sending twice. `once`: a finished key answers its stored result
 * (a reply, one per kernel record); otherwise a finished send does not stop an identical new one (gmail_send).
 */
export class SendLedger {
  private readonly inflight = new Map<string, Promise<unknown>>();
  constructor(private readonly state: ReachState, private readonly now = Date.now) {}
  run<T extends Sent>(key: string, account: string, ops: { send: (token: string) => Promise<T>; find: (token: string, sinceMs: number) => Promise<Sent | undefined> }, once = false): Promise<T | Sent> {
    const running = this.inflight.get(key) as Promise<T | Sent> | undefined;
    if (running) return running;
    const p = this.attempt(key, account, ops, once).finally(() => void this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
  private async attempt<T extends Sent>(key: string, account: string, ops: { send: (token: string) => Promise<T>; find: (token: string, sinceMs: number) => Promise<Sent | undefined> }, once: boolean): Promise<T | Sent> {
    const prior = this.state.send(key);
    if (prior?.state === "sent" && once && prior.message_id && prior.thread_id) return { message_id: prior.message_id, thread_id: prior.thread_id };
    if (prior?.state === "pending") {
      const found = await ops.find(prior.token, prior.at);
      if (found) { this.state.setSend(key, { ...prior, state: "sent", ...found }); return found; }
      // An empty search proves nothing yet (Sent can lag): the attempt stays pending for a while and is not resent.
      if (this.now() - prior.at < PENDING_MS) throw new Error("an earlier send of this message may have gone through: not resent yet, retry in a few minutes");
    }
    const at = this.now(), token = tokenOf(key, at);
    this.state.setSend(key, { at, account, token, state: "pending" });
    try {
      const r = await ops.send(token);
      this.state.setSend(key, { at, account, token, state: "sent", message_id: r.message_id, thread_id: r.thread_id });
      return r;
    } catch (err) {
      if (!ambiguous(err)) this.state.delSend(key);
      throw err;
    }
  }
}

// ------------------------------------------------------------------------------------------------ messages as events

/** What the kernel's event log takes (kernel/src/events.ts SourceEvent, with the reach fields). */
type ReachEvent = { connection: "google_workspace"; resource: string; id: string; kind: "message"; author: string; author_name?: string; text: string; bot: false; url: string; thread: string; from_owner: boolean; data: { subject: string }; to_agent: string; entry: string; truncated?: true };

/** The event id of a message as seen through one address: `<account>:<message id>:<address>`, so two agents cc'd on one mail are two events. */
export const eventId = (account: string, message: string, address: string) => `${account}:${message}:${address}`;
export function parseEventId(id: string): { account: string; message: string; address: string } | undefined {
  const [account, message, address, ...rest] = id.split(":");
  return account && message && address && !rest.length ? { account, message, address } : undefined;
}
/** The conversation's resource and entry-point id for one address on one account. */
const resourceOf = (account: string, address: string) => `${account}:${address}`;
export const entryOf = (account: string, address: string) => `gmail:${account}:${address}`;
export function parseResource(resource: string): { account: string; address: string } | undefined {
  const i = resource.indexOf(":");
  return i > 0 && i < resource.length - 1 ? { account: resource.slice(0, i), address: resource.slice(i + 1) } : undefined;
}
export function parseEntry(entry: string): { account: string; address: string } | undefined {
  return entry.startsWith("gmail:") ? parseResource(entry.slice(6)) : undefined;
}

/** The mailboxes of an address header (`Name <a@x>, b@y`): the address inside angle brackets, or the bare address, never text in a quoted
 *  display name (`"old@x.com" <new@x.com>` is new@x.com), lower-cased. */
export function mailboxesIn(h: string | undefined): string[] {
  const parts: string[] = [];
  let cur = "", quoted = false, depth = 0;
  const text = h ?? "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && (quoted || depth) && i + 1 < text.length) { cur += ch + text[++i]!; continue; } // a quoted pair
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "(") depth++;
    else if (!quoted && ch === ")" && depth) depth--;
    if (ch === "," && !quoted && !depth) { parts.push(cur); cur = ""; } else cur += ch;
  }
  parts.push(cur);
  return parts.flatMap((p) => {
    const bare = p.replace(/"(?:[^"\\]|\\.)*"/g, " ").replace(/\([^)]*\)/g, " ");
    const angle = /<([^<>\s]+)>/.exec(bare)?.[1] ?? bare.trim().split(/\s+/).find((t) => t.includes("@"));
    return angle && isEmail(angle.toLowerCase()) ? [angle.toLowerCase()] : [];
  });
}

/** A sender as a name and an address (`Ada L <ada@x.com>`). */
export function personOf(from: string | undefined): { address: string; name?: string } {
  const address = mailboxesIn(from)[0] ?? (from ?? "").trim().toLowerCase();
  const name = /^\s*"?([^"<]+?)"?\s*</.exec(from ?? "")?.[1]?.trim();
  return { address, ...(name ? { name } : {}) };
}

/** A forward or original-message marker in the languages the owner's mail arrives in, so a forward's sender never reads as the owner. */
const FORWARD_MARK = /^(?:begin forwarded message|weitergeleitete nachricht|message transf[ée]r[ée]|mensaje reenviado|messaggio inoltrato|mensagem encaminhada|doorgestuurd bericht|転送されたメッセージ|转发的邮件|原始邮件)/i;
/** A quoted-header block's first line and one of the header names that follows it, in those languages. */
const HEADER_START = /^\s*(?:from|von|de|da|van|fra|od|差出人|发件人|寄件人)\s*[:：]\s*\S/i;
const HEADER_FIELD = /^\s*(?:sent|date|to|subject|cc|gesendet|datum|an|betreff|envoy[ée]|envoy[ée]e|à|objet|enviado|fecha|para|asunto|inviato|data|a|oggetto|verzonden|aan|onderwerp|送信日時|宛先|件名|日時|主题|收件人|发送时间)\s*[:：]/i;

/** The new words of a message: the quoted history cut away (a `>` line, indented or not, `On … wrote:`, an original-message or forward rule). */
function newWords(text: string): string {
  const out: string[] = [];
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^_{8,}\s*$/.test(l) || FORWARD_MARK.test(l.trim()) || (HEADER_START.test(l) && lines.slice(i + 1, i + 6).some((x) => HEADER_FIELD.test(x))) || /^On .{5,300} wrote:\s*$/.test(l) || (/^On .{5,300}$/.test(l) && /^.*wrote:\s*$/.test(lines[i + 1] ?? "")) || /^-{2,}\s*(original message|forwarded message|original-nachricht|message d'origine|mensaje original|messaggio originale|mensagem original|oorspronkelijk bericht)/i.test(l)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The new words of a message's body: quoted history cut, in plain text or HTML. */
export const ownWords = (payload: GmailMessage["payload"]) => newWords(messageText(payload, false));

/** Whether a message is one of ours: an agent send (its token header), as a message of the owner's sent mail it is never the owner's words. */
// Only mail in the owner's own sent folder can be an agent send: an inbound message carrying the header is anyone's forgery, and is ordinary mail.
export const agentSend = (m: GmailMessage) => (m.labelIds ?? []).includes("SENT") && Boolean(header(m, SEND_HEADER));
/** Whether the owner wrote it: sent mail (never a draft) that no agent sent. */
export const fromOwner = (m: GmailMessage) => (m.labelIds ?? []).includes("SENT") && !(m.labelIds ?? []).includes("DRAFT") && !agentSend(m);

const EVENT_TEXT = 2000;
export function toEvent(m: GmailMessage, account: string, a: Address, link: (thread: string, account: string) => string, ours: (token: string) => boolean = () => false): ReachEvent | "echo" | "noise" | "draft" {
  const labels = m.labelIds ?? [];
  if (labels.includes("DRAFT")) return "draft";
  const token = header(m, SEND_HEADER);
  if (agentSend(m) || (token && ours(token))) return "echo";
  if (category(labels) || automated((n) => header(m, n), true)) return "noise";
  const who = personOf(header(m, "From"));
  // The owner's event carries only the owner's new words (a reply keeps the other person's subject, which must not read as the owner's);
  // the subject travels as data. Anyone else's message leads with it.
  const subject = (header(m, "Subject") ?? "(no subject)").replace(/\s+/g, " ").slice(0, 190), words = ownWords(m.payload);
  const mine = fromOwner(m);
  const text = mine ? words : `Subject: ${subject}\n\n${words}`;
  return {
    connection: "google_workspace", resource: resourceOf(account, a.address), id: eventId(account, m.id, a.address), kind: "message",
    author: who.address, ...(who.name ? { author_name: who.name } : {}), text: text.slice(0, EVENT_TEXT), bot: false, url: link(m.threadId, account),
    thread: m.threadId, from_owner: mine, data: { subject }, to_agent: a.agent, entry: entryOf(account, a.address), ...(text.length > EVENT_TEXT ? { truncated: true as const } : {}),
  };
}

/** The connected mailboxes: the primary account, every account, and one account's workspace. */
export interface Mailboxes { primary: string; accounts(): string[]; workspace(account: string): Workspace | undefined }
