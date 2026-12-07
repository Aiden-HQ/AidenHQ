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
