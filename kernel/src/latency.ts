// Owner message → first agent reply, one row per message, read with one SQL query (kernel.db, table `reply_latency`):
//   SELECT via, COUNT(*) n, MIN(CASE WHEN rk >= 0.50 * n THEN ms END) p50_ms, MIN(CASE WHEN rk >= 0.95 * n THEN ms END) p95_ms
//   FROM (SELECT via, ms, ROW_NUMBER() OVER (PARTITION BY via ORDER BY ms) rk, COUNT(*) OVER (PARTITION BY via) n
//         FROM (SELECT via, reply_at - owner_at AS ms FROM reply_latency
//               WHERE reply_at IS NOT NULL AND owner_at > (strftime('%s', 'now', '-7 days') * 1000))) GROUP BY via;
// `via`: `task` (a comment on a task: its time to the reply of the job that answered it) or `lane` (the fast chat lane's turn).
import type { DatabaseSync } from "node:sqlite";
import type { Facts } from "./facts.ts";

export function createLatency(db: DatabaseSync, log: (msg: string, f?: Record<string, unknown>) => void = () => {}, facts?: Facts) {
  db.exec("CREATE TABLE IF NOT EXISTS reply_latency (id TEXT PRIMARY KEY, via TEXT NOT NULL, task TEXT NOT NULL, owner_at INTEGER NOT NULL, reply_at INTEGER)");
  // Measurement never fails the write it measures.
  const safe = (f: () => void) => { try { f(); } catch (e) { log("reply latency not recorded", { err: (e as Error).message }); } };
  return {
    /** The owner's message arrived (a lane turn's words, or a board chat message read back when its reply lands). */
    said: (id: string, via: string, task: string, at = Date.now()) => safe(() => void db.prepare("INSERT OR IGNORE INTO reply_latency (id, via, task, owner_at) VALUES (?, ?, ?, ?)").run(id, via, task, at)),
    has: (id: string) => { try { return Boolean(db.prepare("SELECT 1 FROM reply_latency WHERE id = ?").get(id)); } catch { return true; } },
    /** The reply to message `id` landed: the first one counts. */
    replied: (id: string, at = Date.now()) => safe(() => void db.prepare("UPDATE reply_latency SET reply_at = ? WHERE id = ? AND reply_at IS NULL").run(at, id)),
    /**
     * A job's first reply on a task, counted from the comment that started it (its wake). Comments delivered into a live run
     * are not sampled: this measures the wake-to-job path. Only the owner's own comments are sampled: an agent's or a module's
     * comment starts a job too, but it is no owner message, and counting it would skew the task percentiles. The comment's
     * `task.commented` fact carries its author (`account:<id>` for the owner's, `agent:<key>` for an agent's); a comment with no
     * fact yet (the scan has not reached it) is left out rather than guessed.
     */
    jobReplied(job: string, task: string, at = Date.now()) {
      safe(() => {
        const c = db.prepare("SELECT key, at FROM wakes WHERE job = ? AND key LIKE 'comment:%' ORDER BY at LIMIT 1").get(job) as { key: string; at: number } | undefined;
        if (!c) return;
        const comment = c.key.slice("comment:".length);
        const f = facts?.forTask(task).find((x) => x.type === "task.commented" && x.version === comment);
        if (!f || !f.actor.startsWith("account:")) return;
        db.prepare("INSERT OR IGNORE INTO reply_latency (id, via, task, owner_at, reply_at) VALUES (?, 'task', ?, ?, ?)").run(c.key, task, c.at, at);
      });
    },
  };
}
export type Latency = ReturnType<typeof createLatency>;
