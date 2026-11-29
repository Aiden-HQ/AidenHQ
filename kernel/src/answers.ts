// An owner's answer to an open question is claimed once per wait before it is posted: the board and Telegram both ask here, so
// two taps (or a tap on a question the agent has since replaced) post exactly one comment on the question's own wait. The claim
// holds only while the task's open owner wait is the one that started at `waitSince`; a claimant whose post fails releases it.
// A claim whose wait is still open after LEASE_MS never produced an answer (an answer ends the wait), so it can be taken again.
import type { DatabaseSync } from "node:sqlite";
import type { TaskStateRead } from "./task-state-read.ts";

const LEASE_MS = 60_000;

export function createAnswers({ db, states, now = () => Date.now() }: { db: DatabaseSync; states: Pick<TaskStateRead, "read">; now?: () => number }) {
  db.exec("CREATE TABLE IF NOT EXISTS answer_claims (key TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL)");
  /** The task's row and its claim key, or undefined when no owner wait that started at `waitSince` is open. */
  const open = (task: string, waitSince: string) => {
    const s = states.read({ ids: [task] }).tasks[0];
    return s && s.wait_since === waitSince && s.attention.some((a) => a.who === "owner" && a.why === "owner_wait") ? `answer:${s.task ?? task}:${waitSince}` : undefined;
  };
  return {
    claim(task: string, waitSince: string, by: string, delivery?: string): "ok" | "stale" | "taken" {
      const key = open(task, waitSince);
      if (!key) return "stale";
      const t = now();
      // A retry of the delivery that holds the claim resumes it, rather than being told `taken` (which would be acknowledged and lost):
      // `by` is the delivery when the channel has one, so the same update retried after a restart gets its claim back.
      const holder = delivery ? `${by}:${delivery}` : by;
      db.prepare("DELETE FROM answer_claims WHERE key = ? AND at < ?").run(key, t - LEASE_MS);
      if (db.prepare("INSERT OR IGNORE INTO answer_claims (key, by, at) VALUES (?, ?, ?)").run(key, holder, t).changes) return "ok";
      // With a delivery, the row that kept this insert out may be this very delivery's (a restart after the claim, before the answer): it
      // resumes it. Without one, `by` is the caller (a board tab, an owner), not a delivery: a second claim by the same caller is another
      // answer to the same wait — a double-click, two tabs — and is told `taken`, so only one posts.
      if (delivery && db.prepare("SELECT 1 FROM answer_claims WHERE key = ? AND by = ?").get(key, holder)) return "ok";
      return "taken";
    },
    release(task: string, waitSince: string, by: string, delivery?: string): void {
      const s = states.read({ ids: [task] }).tasks[0];
      // The holder is the claim's `by` (the delivery when the channel sent one): release only the caller's own claim.
      db.prepare("DELETE FROM answer_claims WHERE key = ? AND by = ?").run(`answer:${s?.task ?? task}:${waitSince}`, delivery ? `${by}:${delivery}` : by);
    },
  };
}
export type Answers = ReturnType<typeof createAnswers>;
