// Types the web reads from the legacy board server's activity.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { Step } from "./codex-activity";
import type { FaceKit } from "@aidenhq/sdk/face-kit";

/** Expanded from the legacy server's schema type (activity.ts). */
export type PlanItem = { text: string; state: "todo" | "done" | "doing"; };

export interface TaskRef {
  identifier: string;
  title?: string;
}

export interface Session {
  id: string;
  agent: string;
  /** The agent behind the run. */
  agentId: string | null;
  state: "working" | "queued";
  startedAt: string | null;
  /** The agent's latest message, when its session log has one. */
  said?: string;
  saidAt?: string;
  /** The agent's own task list (Codex's plan). */
  plan?: PlanItem[];
  /** Its tool calls so far. */
  steps?: Step[];
  /** The task the run belongs to: the user's task, or a routine's run task ("Process task replies"). */
  run: TaskRef | null;
  /** The user's tasks it works on: the task itself, or those a routine run names. */
  tasks: TaskRef[];
}

export interface Finished {
  id: string;
  agent: string;
  agentId: string | null;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  detail?: string;
  run: TaskRef | null;
  tasks: TaskRef[];
}

export interface RosterAgent {
  id: string;
  name: string;
  /** Its definition key (module.yaml / agents/<key>), when setup made it. */
  key?: string;
  /** A teammate (an agent the owner sees by name); without one the agent is hidden staff. */
  teammate?: RosterTeammate;
  /** Its one-line routing description. */
  title: string | null;
  /** Where it sits on the Agents page, from what setup wrote (never from its name): a module's agent or the instance's own. */
  system: boolean;
  /** Its definition's `department:`, resolved from the one registry. */
  department: Department;
  model: string | null;
  /** Who it reports to (an agent id): the Agents page's reporting tree. */
  reportsTo: string | null;
  /** A team record (compile's teams): its members, in order. The record never runs. */
  team?: { name: string; members: { key: string; name: string }[] };
  /** A team member: its team record's key. */
  memberOf?: string;
  /** Its parallel jobs (an Engineer's `max_parallel`), the team's capacity. */
  maxParallel?: number;
  /** What the kernel's jobs say (agentState); paused is the owner's setting on the agent. A team record rolls up its members. */
  state: AgentState;
  /** Failing: the latest failure's first error line. Waiting: why the earliest wait was parked. */
  stateNote?: string;
  /** Waiting: when the earliest parked wait is due. */
  waitUntil?: string;
  /** Running and waiting jobs now, and when the oldest running one started. */
  running: number;
  queued: number;
  workingSince: string | null;
  schedules: { title: string; paused: boolean; nextRunAt: string | null }[];
  lastRunAt: string | null;
  lastRunStatus: string | null;
}

export interface Department {
  id: string;
  name: string;
  description?: string;
  /** Its place in the registry (kernel/defaults.json `departments`, then the instance's). */
  order: number;
}

/** A teammate's face: its shipped file the board serves, the kit spec its module picked, or none (the kit draws one from the key). */
export type RosterFace = { src: string } | { kit: FaceKit } | null;

export interface RosterTeammate { job: string; sample: string; staff: string[]; controls: string[]; face: RosterFace }

export type AgentState = "working" | "queued" | "waiting" | "idle" | "failing" | "paused";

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
