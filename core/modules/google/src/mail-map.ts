import { automatedMail, SEND_HEADER } from "@aidenhq/core-sdk";
import { header, messageText, type GmailMessage, type GmailPart } from "./mail.ts";

// What a Gmail message becomes as an event: the pure mapping half of the mail source. Message shapes and body text are the tools' (`mail.ts`); no state, no calls.

export type GmailRef = { id: string; threadId: string; labelIds?: string[] | undefined };

const CATEGORIES: Record<string, string> = {
  CATEGORY_PROMOTIONS: "category:promotions",
  CATEGORY_SOCIAL: "category:social",
  CATEGORY_UPDATES: "category:updates",
  CATEGORY_FORUMS: "category:forums",
};

export function category(labelIds: readonly string[] | undefined): string | undefined {
  for (const label of labelIds ?? []) if (CATEGORIES[label]) return CATEGORIES[label];
  return undefined;
}

/** Why a message is automated, from its headers and its `From` (`keepLists`: see `automatedMail`). */
export function automated(h: (name: string) => string | undefined, keepLists = false) {
  const addr = /<([^>]+)>/.exec(h("From") ?? "")?.[1] ?? h("From") ?? "";
  return automatedMail(h, addr, keepLists);
}

export const addresses = (s: string | undefined) => new Set((s ?? "").toLowerCase().match(/[^\s<>,;:"']+@[^\s<>,;:"']+/g) ?? []);

export function ccOnly(me: string, to: string | undefined, cc: string | undefined): boolean {
  const m = me.toLowerCase();
  return addresses(cc).has(m) && !addresses(to).has(m);
}

export const EMAIL = /^[^\s<>,;:"'()\\]+@[^\s<>,;:"'()\\]+\.[^\s<>,;:"'()\\]+$/;
export const isEmail = (v: string) => v.length <= 320 && EMAIL.test(v);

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


/** The calendar file of a message: its `text/calendar` part, inline or an attachment (invite.ics). */
export function calendarPart(p: GmailPart | undefined): GmailPart | undefined {
  if (!p) return undefined;
  if (/^(text\/calendar|application\/ics)\b/i.test(p.mimeType ?? "") || /\.ics$/i.test(p.filename ?? "")) if (p.body?.data || p.body?.attachmentId) return p;
  for (const c of p.parts ?? []) {
    const hit = calendarPart(c);
    if (hit) return hit;
  }
  return undefined;
}


// ---------------------------------------------------------------------------------------------------------------------
// Agent addresses (agent-reach): an address that lands in the owner's Gmail, that the owner can send as, is an agent's own.

export type Address = { agent: string; address: string };

/** The setting `google_agent_addresses` (a list of `{ agent, address }`): anything malformed is skipped. */
export function parseAddresses(raw: unknown): Address[] {
  const out: Address[] = [];
  for (const e of Array.isArray(raw) ? raw : []) {
    const agent = typeof e?.agent === "string" ? e.agent.trim() : "";
    const address = typeof e?.address === "string" ? e.address.trim().toLowerCase() : "";
    if (agent && isEmail(address) && !out.some((o) => o.address === address)) out.push({ agent, address });
  }
  return out;
}

/** Where `address` first appears in the message's To, then Cc, then Delivered-To headers (the order its alias events go in). */
export const addressOrder = (m: GmailMessage, address: string) => {
  const all = ["To", "Cc", "Delivered-To"].flatMap((h) => mailboxesIn(header(m, h)));
  const at = all.indexOf(address);
  return at < 0 ? all.length : at;
};
/** Whether an address header names `address` (To, Cc or Delivered-To: a group or alias delivery). */
export const addressedTo = (m: GmailMessage, address: string) => ["To", "Cc", "Delivered-To"].some((h) => mailboxesIn(header(m, h)).includes(address));

type Sender = { email: string; primary: boolean; verified: boolean };
/** Whether the mailbox may send as `address`: a verified send-as entry, or a plus-address of its own primary. */
export function mayUse(list: Sender[], address: string): boolean {
  const hit = list.find((s) => s.email === address);
  if (hit) return hit.verified;
  const base = list.find((s) => s.primary);
  const m = /^([^+@]+)\+[^@]+@(.+)$/.exec(address);
  return Boolean(base && m && `${m[1]}@${m[2]}` === base.email);
}

/** The event id of a message as seen through one address, so two agents cc'd on one mail are two events. */
const reachId = (account: string, message: string, address: string) => `${account}:${message}:${address}`;
const EVENT_TEXT = 2000;

/** The event for mail to or cc an agent's address (`to_agent`, `entry`); nothing for a draft, an echo or automated mail. */
/** A thread's own address in the mailbox `account` (its email address), whichever account the browser is on. */
export const gmailLink = (thread: string, account: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${encodeURIComponent(thread)}`;
export function reachEvent(m: GmailMessage, account: string, a: Address, link: (thread: string, account: string) => string) {
  const labels = m.labelIds ?? [];
  if (labels.includes("DRAFT") || agentSend(m)) return undefined;
  if (category(labels) || automated((n) => header(m, n), true)) return undefined;
  const who = personOf(header(m, "From"));
  const subject = (header(m, "Subject") ?? "(no subject)").replace(/\s+/g, " ").slice(0, 190);
  const words = ownWords(m.payload);
  const mine = fromOwner(m);
  const text = mine ? words : `Subject: ${subject}\n\n${words}`;
  return {
    // `object`: the one message every address's event names, so the kernel takes it as one ask, owned by the first address.
    resource: `${account}:${a.address}`, id: reachId(account, m.id, a.address), object: `${account}:${m.id}`, kind: "message", author: who.address, ...(who.name ? { author_name: who.name } : {}),
    text: text.slice(0, EVENT_TEXT), ...(text.length > EVENT_TEXT ? { truncated: true } : {}), bot: false, url: link(m.threadId, account), thread: m.threadId,
    from_owner: mine, data: { subject }, to_agent: a.agent, entry: `gmail:${account}:${a.address}`,
  };
}
