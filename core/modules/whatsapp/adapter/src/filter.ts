// JIDs and what is stored of them. WhatsApp addresses one person by a phone-number JID or a LID, so every check compares canonical JIDs.
// (Which messages wake triage is the source's, not the adapter's.)
import type { Store } from "./store.js";

export type ChatKind = "dm" | "group";

export const stripDevice = (jid: string): string => jid.replace(/:\d+@/, "@");
const server = (jid: string) => jid.slice(jid.indexOf("@") + 1);
const isLid = (jid: string) => server(jid) === "lid";
const isPhone = (jid: string) => server(jid) === "s.whatsapp.net";

/** A group member as wa reports it ({jid, lid, phone, admin}); a bare JID string is accepted too. Every address the member goes by. */
export const memberIds = (m: unknown): string[] =>
  typeof m === "string"
    ? [m]
    : m !== null && typeof m === "object"
      ? ["jid", "lid", "phone"].map((k) => Object.getOwnPropertyDescriptor(m, k)?.value).filter((j): j is string => typeof j === "string" && j !== "")
      : [];

export const dropped = (jid: string): boolean => jid === "status@broadcast" || /@(broadcast|newsletter)$/.test(jid) || !jid.includes("@");
export const kindOf = (jid: string): ChatKind => (server(jid) === "g.us" ? "group" : "dm");

export interface Aliases {
  canon(jid: string): string;
  learn(a?: string, b?: string): void;
  /** The LIDs a phone JID went by before the pair was known. */
  lidsOf(phone: string): string[];
}

export function aliases(store: Pick<Store, "db" | "tx">): Aliases {
  const get = store.db.prepare(`SELECT phone FROM alias WHERE lid = ?`);
  const lids = store.db.prepare(`SELECT lid FROM alias WHERE phone = ?`);
  const put = store.db.prepare(`INSERT OR REPLACE INTO alias (lid, phone) VALUES (?, ?)`);
  // Rows written under the LID before the pair was known: reads canonicalise to the phone JID, so they move to it (a row that would
  // collide with one already under the phone JID stays behind, unread).
  const keyed = [["message", "chat"], ["message", "sender"], ["chat", "jid"], ["contact", "jid"], ["pending_edit", "chat"]];
  const rekey = keyed.map(([t, c]) => store.db.prepare(`UPDATE OR IGNORE ${t} SET ${c} = ? WHERE ${c} = ?`));
  const learnPair = (lid: string, phone: string) => {
    if ((get.get(lid) as { phone: string } | undefined)?.phone === phone) return; // as: the row is the alias table
    store.tx(() => {
      put.run(lid, phone);
      for (const u of rekey) u.run(phone, lid);
    });
  };
  const canon = (jid: string): string => {
    const j = stripDevice(jid);
    return isLid(j) ? ((get.get(j) as { phone: string } | undefined)?.phone ?? j) : j; // as: the row is the alias table
  };
  return {
    canon,
    lidsOf: (phone) => (lids.all(phone) as { lid: string }[]).map((r) => r.lid), // as: the column selected
    learn(a, b) {
      if (!a || !b) return;
      const x = stripDevice(a);
      const y = stripDevice(b);
      if (isLid(x) && isPhone(y)) learnPair(x, y);
      else if (isLid(y) && isPhone(x)) learnPair(y, x);
    },
  };
}

const exclusionJid = (s: string): string => (/^[0-9]+$/.test(s) ? `${s}@s.whatsapp.net` : /^[0-9]+-[0-9]+$/.test(s) ? `${s}@g.us` : s);

/** The excluded chats, compared canonically at each check (a LID learned later still matches an entry written as a phone number, and the reverse). */
/** The entries of `WHATSAPP_EXCLUDE_CHATS` (comma-separated, the module's setting as the release passes it): only well-formed ones count. */
export const exclusionEntries = (raw: string | undefined): string[] => (raw ?? "").split(",").map((s) => s.trim()).filter((s) => /^[0-9]{5,20}(-[0-9]{5,20})?(@(s\.whatsapp\.net|lid|g\.us))?$/.test(s));
export type Excluded = { has(canonJid: string): boolean };
export const exclusions = (entries: string[], canon: (jid: string) => string): Excluded => ({ has: (j) => entries.some((e) => canon(exclusionJid(e)) === j) });

export type Me = { jid: string; lid?: string; phone?: string; push_name?: string };

export type Msg = {
  chat: string; chat_alt?: string; id: string; sender: string; sender_alt?: string; from_me: boolean; ts: number; text?: string | null; quoted_id?: string | null;
  mentions?: string[]; media_kind?: string | null; is_edit?: boolean; edit_target?: string | null; is_revoke?: boolean; revoke_target?: string | null;
  reaction?: { target: string; emoji: string } | null;
  /** WhatsApp marks it forwarded: the words are someone else's, never the owner's instruction. */
  forwarded?: boolean;
};

export const storesChat = (jid: string, excluded: Excluded, canon: (j: string) => string): boolean => !excluded.has(canon(jid));

interface ChatKeys {
  /** The chat's key: the address it was first seen under, whichever address it is read by now. When two chats' pins meet (a LID paired with a phone number after both were seen) the older pin wins and the other becomes an address of it. */
  of(chat: string): string;
  /** Every address a key is known by, the key itself excluded. */
  addresses(key: string): string[];
}

/**
 * A chat's identity in the warehouse and in event ids. WhatsApp addresses one chat by a phone-number JID or a LID, and canonicalises the LID
 * to the phone JID once the pair is known: an id built from the canonical JID would change at that moment and announce everything again.
 * The key is pinned at first sight and never changes; `jid` stays the address a message is sent to.
 */
export function chatKeys(store: Pick<Store, "db" | "tx">, names: Aliases): ChatKeys {
  const db = store.db;
  const get = db.prepare(`SELECT key, pinned FROM chat_key WHERE jid = ?`);
  const put = db.prepare(`INSERT OR REPLACE INTO chat_key (jid, key, pinned) VALUES (?, ?, COALESCE((SELECT pinned FROM chat_key WHERE jid = ?), (SELECT COALESCE(MAX(pinned), 0) + 1 FROM chat_key)))`);
  const move = db.prepare(`UPDATE chat_key SET key = ? WHERE key = ?`);
  const addrs = db.prepare(`SELECT jid FROM chat_key WHERE key = ? AND jid <> ?`);
  const pinOf = (jid: string) => get.get(jid) as { key: string; pinned: number } | undefined; // as: the columns selected
  return {
    of(chat) {
      const known = [...new Set([chat, ...names.lidsOf(chat)])];
      const found = known.flatMap((j) => pinOf(j) ?? []);
      if (!found.length) {
        store.tx(() => known.forEach((j) => put.run(j, chat, j)));
        return chat;
      }
      const win = found.reduce((a, b) => (b.pinned < a.pinned ? b : a)).key;
      if (known.some((j) => pinOf(j)?.key !== win))
        store.tx(() => {
          for (const lost of new Set(found.map((f) => f.key))) if (lost !== win) move.run(win, lost);
          known.forEach((j) => put.run(j, win, j));
        });
      return win;
    },
    addresses: (key) => (addrs.all(key, key) as { jid: string }[]).map((r) => r.jid), // as: the column selected
  };
}

/**
 * Once, at the start: chats stored before the key existed are pinned to the key their rows already carry, and rows a LID left behind
 * beside the phone JID's (the alias move skips a collision) are merged into the phone JID's, a revoke on either winning.
 */
export function settleAliases(store: Pick<Store, "db" | "tx">, names: Aliases): void {
  const db = store.db;
  const keys = chatKeys(store, names);
  store.tx(() => {
    for (const { lid, phone } of db.prepare(`SELECT lid, phone FROM alias`).all() as { lid: string; phone: string }[]) { // as: the alias table
      db.prepare(`UPDATE message SET text = NULL, update_body = NULL, deleted = 1 WHERE chat = ? AND deleted = 0 AND id IN (SELECT id FROM message WHERE chat = ? AND deleted = 1)`).run(phone, lid);
      db.prepare(`DELETE FROM message WHERE chat = ? AND id IN (SELECT id FROM message WHERE chat = ?)`).run(lid, phone);
      db.prepare(`DELETE FROM chat WHERE jid = ? AND EXISTS (SELECT 1 FROM chat WHERE jid = ?)`).run(lid, phone);
      db.prepare(`DELETE FROM contact WHERE jid = ? AND EXISTS (SELECT 1 FROM contact WHERE jid = ?)`).run(lid, phone);
    }
    for (const { jid } of db.prepare(`SELECT jid FROM chat`).all() as { jid: string }[]) keys.of(jid); // as: the chat table
  });
}
