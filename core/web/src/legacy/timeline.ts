// Types the web reads from the legacy board server's timeline.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export type Outcome = "running" | "done" | "failed" | "stopped";

export interface TimelineWrite {
  id: string;
  /** The kind as people read it (push, pr, merge, apply, or a module's kind whole). */
  action: string;
  tier: number;
  /** pending (with the reviewer or the owner), approved, ran, failed, rejected, closed. */
  state: "pending" | "approved" | "ran" | "failed" | "rejected" | "closed";
  /** Who decided, in words: code, the AI reviewer, the panel, you; null while pending or when nothing decided (Tier 0). */
  decidedBy: string | null;
}

export interface TimelineEntry {
  id: string;
  outcome: Outcome;
  /** The kernel's own end state (done, failed, timeout, lost, cancelled, running, admitted). */
  state: string;
  startedAt: string | null;
  endedAt: string | null;
  task: { id: string; identifier: string | null; title: string | null };
  /** What woke the agent, in words ("Your comment", "Schedule: Daily brief", "Assigned by Aiden"). */
  trigger: string;
  steps: number;
  /** What the gateway billed for the job; null while it runs or when the kernel no longer knows. */
  costUsd: number | null;
  error: string | null;
  writes: TimelineWrite[];
}
