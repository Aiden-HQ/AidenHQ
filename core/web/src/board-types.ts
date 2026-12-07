// The board's view types that no contract type stands in for yet: tasks, crews, files, grades, and the assignee shapes the
// web reads. Types only; the Board contract (core/src/board/contract.ts) owns the rest.
import type { FaceKit } from "@aidenhq/sdk/face-kit";
import type { StateRow } from "@aidenhq/sdk/task-state-types";

export interface Step {
  at: string;
  kind: "tool" | "thought" | "message";
  text: string;
}

export type GradeState = "open" | "met" | "unmet" | "failed";

export interface Deliverable {
  kind: "pr" | "app" | "apply" | "file" | "report" | "issue";
  ref: string;
}

export interface Label {
  id: string;
  name: string;
  color: string;
}

export interface FileView {
  id: string;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  /** "me" for the user's uploads, else "agent". */
  by: "me" | "agent";
  /** The text version of another file (a PDF's), which the board doesn't list separately. */
  textOf: string | null;
}

export type CrewState = "needs" | "failed" | "working" | "queued" | "waiting" | "done";

/** One agent on a task: its state, and the issues it works in (one, or a fan-out's many). */
export interface CrewMember {
  agent: string;
  state: CrewState;
  issues: { id: string; identifier: string; title: string; state: CrewState }[];
  /** A fan-out: how many of its issues have finished. */
  finished?: number;
  since?: string | null;
}

export interface RecurringView {
  /** The schedule in words ("Mon–Fri at 8:00 AM"). */
  summary: string;
  /** The schedule as the owner wrote it. */
  schedule: string;
  repos: string[];
  paused: boolean;
  /** The zone the owner named for this task's triggers; null: the instance's zone. */
  zone: string | null;
  /** The earliest enabled trigger's next run; none when paused. */
  nextRunAt: string | null;
}

type ParentRef = { identifier: string; title: string };

/**
 * A row's task as the detail drawer shows it: when it was filed, its labels, project (id) and open parent, the agent holding
 * it, and where it came from. `source` is the description's `## Source` block (Intake's and the meeting notes' format):
 * its `Type:`, its `Permalink:`/`Link:` address (http(s) only) and every other `Key: value` line in order. `reason` and
 * `suggested` are its `## Reason` and `## Suggested action`; a description without a Source block gives its opening as `body`.
 */
export type About = {
  created: string;
  labels: string[];
  project: string | null;
  parent: ParentRef | null;
  holder: string | null;
  source: { type: string | null; url: string | null; fields: [string, string][] } | null;
  reason?: string;
  suggested?: string;
  body?: string;
};

/**
 * A row with what its refs name, read from where the board already has it (see `shown`): `refLabel` for the primary reason's
 * `ref` (the web's one chip wording reads it), `refs` for each attention entry's and the blocker's (a card's callout reads those).
 */
export type ShownState = StateRow & { refLabel?: string; refs?: Record<string, string>; /** The name of the agent `waits_on` names. */ waits_on_name?: string };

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

/** Expanded from the legacy server's schema type (activity.ts). */
export type PlanItem = { text: string; state: "todo" | "done" | "doing"; };

export interface TaskRef {
  identifier: string;
  title?: string;
}

/** A teammate's face: its shipped file the board serves, the kit spec its module picked, or none (the kit draws one from the key). */
export type RosterFace = { src: string } | { kit: FaceKit } | null;

export interface Working {
  agent: string;
  since: string | null;
  queued: boolean;
  said?: string;
  saidAt?: string;
  plan?: PlanItem[];
  /** What a Codex agent has done so far, from its session log (live-activity.ts). */
  steps?: Step[];
}

export type Engine = "codex" | "codex-openrouter" | "claude" | "openrouter";

/** Someone a task can be assigned to from the board: the user, the Researcher, an Engineer, or any other agent. */
export interface Assignee {
  key: string; // "me" or the agent id
  kind: "me" | "assistant" | "engineer" | "agent";
  name: string;
  engine?: Engine;
  defaultModel?: string;
  /** Models offered for this Engineer (config/paperclip.yaml `models`), besides Paperclip's list. */
  models?: string[];
  efforts?: string[];
  /** Its face's seed: the definition key (stable across renames), else the Paperclip id ("me" for the owner). */
  seed: string;
  /** A teammate's face (activity.ts teammateOf); none for "me" and hidden agents. */
  face?: RosterFace;
  /** Its one-line routing description (what the agent serves): the assign picker's role and its suggestion. */
  role?: string;
}

/** Expanded from the legacy server's schema type (board.ts). */
export type Update = { title?: string | undefined; description?: string | undefined; status?: "todo" | "in_progress" | "done" | "cancelled" | undefined; priority?: "critical" | "high" | "medium" | "low" | undefined; assignee?: string | undefined; note?: string | undefined; model?: string | undefined; effort?: string | undefined; labelIds?: string[] | undefined; };
