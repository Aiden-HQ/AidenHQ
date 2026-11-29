// The filter runs first (Aria's rule): before any other work it decides whether a message is stored and whether it wakes
// triage. Pure and synchronous: the caller resolves everything it needs. JIDs are normalised first: WhatsApp addresses one
// person by a phone-number JID or by a LID, and every check below compares canonical JIDs.
import type { Store } from "./store.js";

export type ChatKind = "dm" | "group";

/** `123:5@s.whatsapp.net` -> `123@s.whatsapp.net` (the device part never identifies a person). */
export const stripDevice = (jid: string): string => jid.replace(/:\d+@/, "@");
const server = (jid: string) => jid.slice(jid.indexOf("@") + 1);
const isLid = (jid: string) => server(jid) === "lid";
const isPhone = (jid: string) => server(jid) === "s.whatsapp.net";

/** A group member as wa reports it ({jid, lid, phone, admin}); a bare JID string is accepted too. Every address the member goes by. */
export const memberIds = (m: unknown): string[] =>
  typeof m === "string" ? [m] : m && typeof m === "object" ? [(m as any).jid, (m as any).lid, (m as any).phone].filter((j): j is string => typeof j === "string" && j !== "") : [];

/** Status updates, broadcast lists and channels (newsletters): never stored. */
export const dropped = (jid: string): boolean => jid === "status@broadcast" || /@(broadcast|newsletter)$/.test(jid) || !jid.includes("@");
export const kindOf = (jid: string): ChatKind => (server(jid) === "g.us" ? "group" : "dm");

export interface Aliases {
  /** The canonical JID: no device, and a LID replaced by its phone-number JID when that is known. */
  canon(jid: string): string;
  /** Records that a LID and a phone-number JID are one person (either order); a no-op for any other pair. */
  learn(a?: string, b?: string): void;
  /** The LIDs known to be this phone-number JID: warehouse rows written under them before the pair was known keep that key. */
  lidsOf(phone: string): string[];
}

export function aliases(store: Pick<Store, "db">): Aliases {
  const get = store.db.prepare(`SELECT phone FROM alias WHERE lid = ?`);
  const lids = store.db.prepare(`SELECT lid FROM alias WHERE phone = ?`);
  const put = store.db.prepare(`INSERT OR REPLACE INTO alias (lid, phone) VALUES (?, ?)`);
  // Rows written under the LID before the pair was known: reads canonicalise to the phone JID, so they move to it (a row that would
  // collide with one already under the phone JID stays behind, unread).
  const keyed = [["ingested", "chat"], ["message", "chat"], ["message", "sender"], ["chat", "jid"], ["contact", "jid"], ["agent_sent", "chat"], ["writes", "chat"], ["send_log", "chat"], ["summoned_chats", "chat"]];
  const rekey = keyed.map(([t, c]) => store.db.prepare(`UPDATE OR IGNORE ${t} SET ${c} = ? WHERE ${c} = ?`));
  const learnPair = (lid: string, phone: string) => {
    if ((get.get(lid) as { phone: string } | undefined)?.phone === phone) return;
    store.db.transaction(() => {
      put.run(lid, phone);
      for (const u of rekey) u.run(phone, lid);
    })();
  };
  const canon = (jid: string): string => {
    const j = stripDevice(jid);
    return isLid(j) ? ((get.get(j) as { phone: string } | undefined)?.phone ?? j) : j;
  };
  return {
    canon,
    lidsOf: (phone) => (lids.all(phone) as { lid: string }[]).map((r) => r.lid),
    learn(a, b) {
      if (!a || !b) return;
      const x = stripDevice(a);
      const y = stripDevice(b);
      if (isLid(x) && isPhone(y)) learnPair(x, y);
      else if (isLid(y) && isPhone(x)) learnPair(y, x);
    },
  };
}

/** An exclusion as written in the setting (bare digits, a phone JID, a LID or a group JID) as the JID it names. */
export const exclusionJid = (s: string): string => (/^[0-9]+$/.test(s) ? `${s}@s.whatsapp.net` : /^[0-9]+-[0-9]+$/.test(s) ? `${s}@g.us` : s);

/** The excluded chats, compared canonically at each check (a LID learned later still matches an entry written as a phone number, and the reverse). */
export type Excluded = { has(canonJid: string): boolean };
export const exclusions = (entries: string[], canon: (jid: string) => string): Excluded => ({ has: (j) => entries.some((e) => canon(exclusionJid(e)) === j) });

/** The signed-in account: its phone-number JID and its LID, and the names the owner is mentioned by. */
export type Me = { jid: string; lid?: string; phone?: string; push_name?: string };

export interface FilterCtx {
  chat: { jid: string; kind: ChatKind; muted: boolean };
  /** Canonical forms of the owner (phone JID and LID, device-free). */
  owner: Set<string>;
  excluded: Excluded;
  canon: (jid: string) => string;
  /** Whether that message in this chat is the user's own. */
  isOwnMessage(chat: string, id: string): boolean;
  /** Sent by an agent through the executor: stored, never an event. */
  agentSent: boolean;
  /** Read from history: stored, never an event. */
  history: boolean;
  /** A summons touched this chat: its messages are events even when muted. */
  summoned?: boolean;
}

export type Msg = {
  chat: string; chat_alt?: string; id: string; sender: string; sender_alt?: string; from_me: boolean; ts: number; text?: string | null; quoted_id?: string | null;
  mentions?: string[]; media_kind?: string | null; is_edit?: boolean; edit_target?: string | null; is_revoke?: boolean; revoke_target?: string | null;
  reaction?: { target: string; emoji: string } | null;
  /** WhatsApp marks it forwarded: the words are someone else's, never the owner's instruction. */
  forwarded?: boolean;
};

export type Verdict = { store: boolean; event: boolean; labels: string[]; mentions_me: boolean; replies_to_me: boolean };

/** Whether a chat's messages are stored at all: not excluded. (Muted groups are stored; only tagged ones wake triage.) */
export const storesChat = (jid: string, excluded: Excluded, canon: (j: string) => string): boolean => !excluded.has(canon(jid));

export const mentionsMe = (m: Msg, owner: Set<string>, canon: (j: string) => string): boolean => (m.mentions ?? []).some((j) => owner.has(canon(j)));

export function classify(m: Msg, ctx: FilterCtx): Verdict {
  const none: Verdict = { store: false, event: false, labels: [], mentions_me: false, replies_to_me: false };
  if (!storesChat(ctx.chat.jid, ctx.excluded, ctx.canon)) return none;
  const mentions_me = mentionsMe(m, ctx.owner, ctx.canon);
  const replies_to_me = !!m.quoted_id && ctx.isOwnMessage(ctx.chat.jid, m.quoted_id);
  const text = typeof m.text === "string" && m.text !== "";
  // Fixed rule (no setting): a muted group wakes triage only when it tags or replies to the owner. DMs, the owner's own words
  // and chats a summons touched always do. A message with no text or caption is stored, never an event.
  const event = !ctx.history && !ctx.agentSent && text && (ctx.chat.kind === "dm" || m.from_me || !ctx.chat.muted || mentions_me || replies_to_me || ctx.summoned === true);
  const labels = [ctx.chat.kind, ...(ctx.chat.muted ? ["muted"] : []), ...(mentions_me ? ["mentions_me"] : []), ...(replies_to_me ? ["replies_to_me"] : []), ...(m.forwarded ? ["forwarded"] : m.from_me ? ["outgoing"] : [])];
  return { store: true, event, labels, mentions_me, replies_to_me };
}
