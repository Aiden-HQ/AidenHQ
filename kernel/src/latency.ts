// Owner message → first agent reply, one row per message, read with one SQL query (kernel.db, table `reply_latency`):
//   SELECT via, COUNT(*) n, MIN(CASE WHEN rk >= 0.50 * n THEN ms END) p50_ms, MIN(CASE WHEN rk >= 0.95 * n THEN ms END) p95_ms
//   FROM (SELECT via, ms, ROW_NUMBER() OVER (PARTITION BY via ORDER BY ms) rk, COUNT(*) OVER (PARTITION BY via) n
//         FROM (SELECT via, reply_at - owner_at AS ms FROM reply_latency
//               WHERE reply_at IS NOT NULL AND owner_at > (strftime('%s', 'now', '-7 days') * 1000))) GROUP BY via;
// `via`: `task` (a comment on a task: its time to the reply of the job that answered it) or `lane` (the fast chat lane's turn).
import type { DatabaseSync } from "node:sqlite";

export function createLatency(db: DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS reply_latency (id TEXT PRIMARY KEY, via TEXT NOT NULL, task TEXT NOT NULL, owner_at INTEGER NOT NULL, reply_at INTEGER)");
  return {
    /** The owner's message arrived (a lane turn's words, posted as the owner). */
    said: (id: string, via: string, task: string, at = Date.now()) => void db.prepare("INSERT OR IGNORE INTO reply_latency (id, via, task, owner_at) VALUES (?, ?, ?, ?)").run(id, via, task, at),
    /** The reply to message `id` landed: the first one counts. */
    replied: (id: string, at = Date.now()) => void db.prepare("UPDATE reply_latency SET reply_at = ? WHERE id = ? AND reply_at IS NULL").run(at, id),
    /** A job's first reply on a task: counted from the earliest comment its wakes covered. */
    jobReplied(job: string, task: string, at = Date.now()) {
      const c = db.prepare("SELECT MIN(at) AS at FROM wakes WHERE job = ? AND key LIKE 'comment:%'").get(job) as { at: number | null };
      if (c.at) db.prepare("INSERT OR IGNORE INTO reply_latency (id, via, task, owner_at, reply_at) VALUES (?, 'task', ?, ?, ?)").run(job, task, c.at, at);
    },
  };
}
export type Latency = ReturnType<typeof createLatency>;
