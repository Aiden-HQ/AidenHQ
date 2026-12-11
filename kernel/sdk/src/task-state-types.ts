// A task's state as the kernel serves it (GET /v1/tasks/state): the one definition of its shape, computed in kernel/src/task-state.ts; the board reads it through its copy (scripts/sync-shared.ts). Types only: no imports, no code.

export type Kind = "done" | "working" | "waiting" | "idle";
export type Reason =
  | "closed" | "cancelled"
  | "job_running"
  | "job_queued" | "job_held" | "card_review" | "card_owner" | "owner_wait" | "delegator_wait" | "handback" | "owner_task"
  | "blocked" | "agent_wait" | "module_wait" | "scheduled" | "chat_turn" | "backlog"
  | "failed" | "unpolled" | "orphaned" | "unknown" | "history_expired";
export type Attention = { who: "owner" | "agent" | "reviewer"; why: "card" | "owner_wait" | "delegator_wait" | "handback" | "failed" | "stalled_wait" | "unpolled" | "orphaned" | "unknown" | "history_expired"; ref: string; /** When what it names began (the board orders asks by it). */ since: string };
export type Lane = "needs_you" | "working" | "waiting" | "blocked" | "idle" | "done";
export type TaskState = {
  kind: Kind; reason: Reason; ref?: string; since: string; holder: string | null; attention: Attention[];
  lane: Lane;
  /** An open blocker (`task:<id>`), whatever the representative reason: a queued job or a wait can outrank it. */
  blocker?: string;
  stage?: string;
  question?: string;
  /** What the open wait's question is about (notify's `detail`, e.g. the draft to send), beside the question. */
  detail?: string;
  wait_since?: string;
  /** The open owner or delegator wait's own deadline (`until`), so a retry of its question reuses the wait instead of re-arming it. */
  wait_until?: string;
  note?: string;
  scheduled_for?: string;
  waits_on?: string;
  /** An open delegator wait re-asking a question already answered: the Steward's incident detector does not raise it while this wait stands. */
  ask_settled?: true;
  /** When the task was last reopened (a status leaving done or cancelled), while it is open: a close needs evidence newer than this. */
  reopened_at?: string;
};
/** `origin`: what created the task (`task.created` `data.origin`): a routine's `routine_execution`, `module:<key>`, or null for a person or agent. `holder_name`/`holder_gone` name a holder Paperclip reports terminated (an unmapped holder stays its raw id). */
export type StateRow = TaskState & { task: string; identifier: string | null;
  /** The idle wakes since the task's last recorded progress (a `pr.pushed`, a `task.status_changed`, or a wake of any other cause), within a rolling 24 hours. */
  idle_wakes: number; origin: string | null; holder_name?: string; holder_gone?: true;
  /** When the task last recorded progress (the newest `pr.pushed`, `task.status_changed` or non-idle `wake.opened`), if any: the idle count starts after it. */
  progress_at?: string;
  /** When the task's last idle wake ended (bound, dropped or covered); with it the idle sweep re-fires a `history_expired` task whose own `since` never moves. */
  swept_since?: string };
export type StateRead = { as_of: string; tasks: StateRow[]; counts: { needs_you: number; failed: number; unexplained_idle: number } };
/** What the kernel's issue mirror last recorded of a task from Paperclip (GET /v1/tasks/issues); a task the kernel has never seen has no row. */
export type IssueRow = { id: string; identifier: string | null; title: string | null; status: string | null; assignee: string | null; parent: string | null; updated_at: string | null };
/** What an agent's wait ends on (task_wait `on`, kernel idle.ts): a PR or issue (`owner/repo#N`) reaching `until`, a commit merged or deployed, or a task closing. Merged and closed both end at any close: an unmerged close is a dead end either way. */
export type WaitOn = { ref: string; until: "merged" | "closed" | "deployed" } | { sha: string; until: "merged" | "deployed" } | { task: string };
