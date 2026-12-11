// A durable queue in a module's SQLite file (sqlite.ts), one target per sink, drained by event-send's drainLoop: a row leaves
// once its sink took it; a row the sink refuses for good is set aside (`dead`, kept for inspection, never retried) so the rows
// behind it still go. Node built-ins only.
import type { DatabaseSync } from "node:sqlite";
import { sendEvents, type EventPost, type SourceEventLike } from "./event-send.ts";

type Pass = { sent: number; left: number; retryAfterMs?: number };
type Row = { seq: number; payload: string };

export function outbox(db: DatabaseSync, target: string, now: () => number = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, dead INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS outbox_target_seq ON outbox (target, seq);`);
  const q = {
    push: db.prepare(`INSERT INTO outbox (target, payload, created_at) VALUES (?, ?, ?)`),
    next: db.prepare(`SELECT seq, payload FROM outbox WHERE target = ? AND dead = 0 ORDER BY seq LIMIT ?`),
    left: db.prepare(`SELECT count(*) AS n FROM outbox WHERE target = ? AND dead = 0`),
    done: db.prepare(`DELETE FROM outbox WHERE seq = ?`),
    dead: db.prepare(`UPDATE outbox SET dead = 1 WHERE seq = ?`),
  };
  const next = (limit: number) => q.next.all(target, limit) as Row[];
  const left = () => Number((q.left.get(target) as { n: number }).n);
  return {
    /** Queues one payload (stored as JSON); the caller kicks its drainLoop. */
    push: (payload: unknown): void => void q.push.run(target, JSON.stringify(payload), now()),
    left,
    /**
     * A drainLoop pass that hands rows to `deliver` one at a time, oldest first. A throw `permanent` names sets that row aside
     * (`onDead` reports it); any other throw ends the pass for drainLoop's backoff, with the row kept.
     */
    each: (deliver: (payload: any) => Promise<void>, permanent: (err: unknown) => boolean, onDead?: (seq: number, err: unknown) => void) => async (): Promise<Pass> => {
      // A set-aside row counts as moved: a pass of only refusals is progress, not a reason to back off.
      let moved = 0;
      for (const r of next(100)) {
        try {
          await deliver(JSON.parse(r.payload));
          q.done.run(r.seq);
        } catch (err) {
          if (!permanent(err)) throw err;
          q.dead.run(r.seq);
          onDead?.(r.seq, err);
        }
        moved++;
      }
      return { sent: moved, left: left() };
    },
    /**
     * A drainLoop pass that sends queued source events to the kernel's log in batches (sendEvents): a row leaves once the kernel
     * answered for its event; a refused one is set aside and handed to `onRefused`. The kernel's Retry-After goes to drainLoop.
     */
    events: (post: EventPost, onRefused?: (r: { id: string; why: string }) => void) => async (): Promise<Pass> => {
      const rows = next(500);
      if (!rows.length) return { sent: 0, left: 0 };
      // One row per id a pass (a live event and its replay share an id, and the kernel answers by id): the other goes next pass.
      const seqOf = new Map<string, number>(), events: SourceEventLike[] = [];
      for (const r of rows) {
        const e = JSON.parse(r.payload) as SourceEventLike;
        if (seqOf.has(e.id)) continue;
        seqOf.set(e.id, r.seq);
        events.push(e);
      }
      const r = await sendEvents(post, events);
      for (const id of r.sent) q.done.run(seqOf.get(id)!);
      for (const x of r.refused) {
        q.dead.run(seqOf.get(x.id)!);
        onRefused?.(x);
      }
      return { sent: r.sent.length + r.refused.length, left: left(), ...(r.retryAfterMs !== undefined ? { retryAfterMs: r.retryAfterMs } : {}) };
    },
  };
}
export type Outbox = ReturnType<typeof outbox>;
