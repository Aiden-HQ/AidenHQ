// The persisted guard around a write executor that sends as the owner's own account (a chat message, a reaction): each record id
// runs at most once (the `writes` table: sending, done, failed, unknown), a send cut off by a restart is never retried blind
// ("outcome unknown"), and a rate cap (the `send_log` table: so many an hour, one action per chat per gap). The module keeps its
// transport call and argument checks. One process (the module's service) owns the guard for its file: a `sending` row this process
// isn't sending was cut off by a restart. Node built-ins only.
import type { DatabaseSync } from "node:sqlite";
import { tx } from "./sqlite.ts";

type Result = { ok: boolean; text: string };
const HOUR_MS = 3_600_000;
const fmt = (t: number) => new Date(t).toISOString();

/**
 * `chat`: the column naming the chat in both tables (`writes (id, state, <chat>, message_id, text, at, body)` and
 * `send_log (at, <chat>)`, which the module creates). `unknown`: what the owner is told about a send a restart cut off.
 */
export function sendGuard(db: DatabaseSync, o: { chat: string; capPerHour: number; gapMs: number; unknown: string; now?: () => number }) {
  if (!/^\w+$/.test(o.chat)) throw new Error(`not a column name: ${o.chat}`);
  const now = o.now ?? Date.now;
  const q = {
    get: db.prepare(`SELECT state, text FROM writes WHERE id = ?`),
    set: db.prepare(`UPDATE writes SET state = ?, text = ?, message_id = ? WHERE id = ?`),
    recent: db.prepare(`SELECT at FROM send_log WHERE at > ? ORDER BY at`),
    last: db.prepare(`SELECT MAX(at) AS at FROM send_log WHERE ${o.chat} = ?`),
    add: db.prepare(`INSERT INTO writes (id, state, ${o.chat}, at, body) VALUES (?, 'sending', ?, ?, ?)`),
    log: db.prepare(`INSERT INTO send_log (at, ${o.chat}) VALUES (?, ?)`),
  };
  // Writes this process is sending right now: a 'sending' row not in here was cut off by a restart.
  const inflight = new Set<string>();
  return {
    /** The outcome of a record already run (or running); undefined when it never ran. A send a restart cut off becomes `unknown` here. */
    replay(id: string): Result | undefined {
      const prev = q.get.get(id) as { state: string; text: string | null } | undefined;
      if (!prev) return undefined;
      if (prev.state === "sending" && inflight.has(id)) return { ok: false, text: "Still sending: this request is in flight. Ask again in a moment for its outcome." };
      if (prev.state === "sending" || prev.state === "unknown") {
        if (prev.state === "sending") q.set.run("unknown", o.unknown, null, id);
        return { ok: false, text: prev.state === "unknown" && prev.text ? prev.text : o.unknown };
      }
      return { ok: prev.state === "done", text: prev.text ?? "" };
    },
    /**
     * Takes a slot under the cap and records the send as in flight (`body`: the words as the chat will show them, for the
     * module's echo match) with `also`, the module's own rows, in the same transaction; or answers the cap's refusal. Call it synchronously after `replay`, before the transport call.
     */
    begin(id: string, chat: string | number, body?: string | null, also?: () => void): Result | undefined {
      const t = now();
      // The caps are read and the slot taken in one transaction.
      const refused = tx(db, (): Result | undefined => {
        const recent = q.recent.all(t - HOUR_MS) as { at: number }[];
        if (recent.length >= o.capPerHour) return { ok: false, text: `Send cap reached (${o.capPerHour} an hour): try again after ${fmt(recent[0]!.at + HOUR_MS)}.` };
        const last = q.last.get(chat) as { at: number | null };
        if (last.at !== null && t - last.at < o.gapMs) return { ok: false, text: `Send cap reached (one action per chat every ${o.gapMs / 1000} s): try again after ${fmt(last.at + o.gapMs)}.` };
        q.add.run(id, chat, t, body ?? null);
        q.log.run(t, chat);
        also?.();
        return undefined;
      });
      if (!refused) inflight.add(id);
      return refused;
    },
    /** Records the outcome and returns it as the executor's answer. */
    finish(id: string, state: "done" | "failed" | "unknown", text: string, messageId?: string | number): Result {
      inflight.delete(id);
      q.set.run(state, text, messageId ?? null, id);
      return { ok: state === "done", text };
    },
  };
}
export type SendGuard = ReturnType<typeof sendGuard>;
