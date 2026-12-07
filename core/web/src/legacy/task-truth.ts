// Types the web reads from the legacy board server's task-truth.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { Deliverable, GradeState } from "./grading";

export interface GradeShown {
  /** none: no rubric row (nothing is shown); unavailable: the module can't be read; open: checked after close. */
  state: "none" | "unavailable" | GradeState;
  /** `met` is absent until the check has read the task. */
  rubric: { text: string; met?: "yes" | "no"; reason?: string }[];
  /** Why the check could not be made (state failed). */
  reason?: string;
  checkedAt?: string;
  deliverable?: { kind: Deliverable["kind"]; ref: string; href?: string };
}

export interface Milestone {
  at: string;
  kind: "created" | "run_started" | "run_ended" | "asked_you" | "approved" | "applied" | "deployed";
  text: string;
  href?: string;
  runId?: string;
}
