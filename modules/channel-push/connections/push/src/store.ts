// The channel's own state: the phones' push subscriptions, and each card's decision tokens (kept from the first issue, so a
// resend of the same card reuses them).
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

export interface Subscription { endpoint: string; keys: { p256dh: string; auth: string } }
export type Device = { id: string; label: string; created: string; last_ok: string | null };
export type Tokens = { approve: string; reject: string };

export function openStore(path: string) {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS device (id TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL, created TEXT NOT NULL, last_ok TEXT);
    CREATE TABLE IF NOT EXISTS card_token (card TEXT PRIMARY KEY, approve TEXT NOT NULL, reject TEXT NOT NULL, created TEXT NOT NULL);`);
  const add = db.prepare(`INSERT INTO device (id, endpoint, p256dh, auth, label, created) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label RETURNING id`);
  return {
    /** A device's subscription; the same endpoint again updates it (one row per phone). */
    addDevice: (s: Subscription, label: string, now = Date.now()): string => (add.get(randomUUID(), s.endpoint, s.keys.p256dh, s.keys.auth, label, new Date(now).toISOString()) as { id: string }).id,
    devices: (): Device[] => db.prepare(`SELECT id, label, created, last_ok FROM device ORDER BY created`).all() as Device[],
    subscriptions: (): { id: string; sub: Subscription }[] =>
      (db.prepare(`SELECT id, endpoint, p256dh, auth FROM device ORDER BY created`).all() as { id: string; endpoint: string; p256dh: string; auth: string }[]).map((r) => ({ id: r.id, sub: { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } } })),
    removeDevice: (id: string): boolean => db.prepare(`DELETE FROM device WHERE id = ?`).run(id).changes > 0,
    markOk: (id: string, now = Date.now()): void => void db.prepare(`UPDATE device SET last_ok = ? WHERE id = ?`).run(new Date(now).toISOString(), id),
    cardTokens: (card: string): Tokens | undefined => db.prepare(`SELECT approve, reject FROM card_token WHERE card = ?`).get(card) as Tokens | undefined,
    /** The first issue wins: a later save for the same card changes nothing. */
    saveCardTokens: (card: string, t: Tokens, now = Date.now()): void => void db.prepare(`INSERT OR IGNORE INTO card_token (card, approve, reject, created) VALUES (?, ?, ?, ?)`).run(card, t.approve, t.reject, new Date(now).toISOString()),
  };
}
export type Store = ReturnType<typeof openStore>;
