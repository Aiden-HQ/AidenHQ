// Types the web reads from the legacy board server's sessions.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

/** One session as the kernel reads it (GET /v1/work?sessions=1 and ?session=<task>, kernel/src/work.ts; the board's key). */
export interface KernelSession {
  /** The task's id. */
  task: string;
  /**
   * starting: the job is being admitted. running: the harness is mid-turn (tokens flow). waiting: asleep, no tokens. stopped:
   * ended by the owner or finished. error: the job failed or was lost.
   */
  state: "starting" | "running" | "waiting" | "stopped" | "error";
  /** The launcher's lease for the live job; null once it ended. */
  lease: string | null;
  error: string | null;
  started_at: string;
  ended_at: string | null;
  last_activity: { at: string; text: string } | null;
  /** Billed so far, USD (the gateway ledger). */
  cost_usd: number;
}

/** What the page shows of a session. */
export interface SessionRow extends Omit<KernelSession, "lease" | "task"> {
  task: string;
  identifier: string;
  title: string;
  creator: { name: string; kind: "person" | "agent" };
  /** Whether this account may open the terminal and phone UI. */
  mine: boolean;
}
