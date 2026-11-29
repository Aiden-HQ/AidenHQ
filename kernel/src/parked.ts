// Parked work comes back by itself. A plan limit or a lost sign-in pauses the provider (gateway/lib.ts): nothing new is admitted
// and a wake waits with its workspace, but a job already running when the pause began fails on its next model call. When the pause
// ends (the limit cleared, the owner reconnected, or the owner switched to another provider) each task whose latest job ended
// failed inside the pause gets one wake, so it picks up where it was with no one asking. The wake's key carries the failed job's
// id, so a second unpause (or a restart's) never wakes it twice. The cause is one dispatch recognizes (loop.ts RESUME
// `provider_recovered`): a prose cause is dropped as "nothing new to act on" for a task that already ran a turn.
import type { DatabaseSync } from "node:sqlite";

type Open = (b: { key: string; task: string; agent: string; cause: string }) => void;

/** Wakes the tasks whose latest job failed or timed out at or after `sinceMs` (the pause's start); how many. */
export function wakeParked(db: DatabaseSync, open: Open, sinceMs: number): number {
  const rows = db.prepare(`SELECT j.id, j.agent, j.task FROM jobs j
    WHERE j.authority IS NOT NULL AND j.profile != 'check' AND j.state IN ('failed', 'timeout') AND j.ended >= ?
      AND NOT EXISTS (SELECT 1 FROM jobs n WHERE n.agent = j.agent AND n.task = j.task AND n.authority IS NOT NULL AND n.at > j.at)`).all(sinceMs) as { id: string; agent: string; task: string }[];
  for (const r of rows) open({ key: `resume:${r.task}:${r.id}`, task: r.task, agent: r.agent, cause: "provider_recovered" });
  return rows.length;
}
