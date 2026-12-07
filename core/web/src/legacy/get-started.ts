// Types the web reads from the legacy board server's get-started.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { HireRow, TrialState } from "./teammates";

/** Expanded from the legacy server's schema type (get-started.ts). */
export type StepId = "model" | "teammate" | "reach";

export type StepState = "todo" | "done" | "skipped";

/** What an account chose on Home, the only thing stored. */
export interface Saved {
  skipped: StepId[];
  dismissed: boolean;
  /** The recommended teammate's ref once the owner pressed Start: the first look runs when its module, connections and a model are ready. */
  wanted?: string;
  tips: { hidden: boolean; dismissed: string[] };
}

/** The live state each step is derived from. */
export interface Facts {
  model: { ready: boolean; state: "ready" | "quota" | "auth" };
  /** The recommended teammate (null: none has its sources connected yet, so the step asks to connect one) and whether its start ran. */
  teammate: { row: HireRow; started: boolean; look: TrialState } | null;
  /** notify_transports: the owner's own choice is in instance.yaml. */
  reach: { set: boolean; transports: string[] };
}

export interface GetStarted {
  /** The owner's card: open while a step waits, "done" once none does (a summary with Dismiss), "hidden" after Dismiss. */
  phase: "open" | "done" | "hidden";
  steps: { id: StepId; state: StepState }[];
  model: Facts["model"];
  teammate: null | { row: HireRow; wanted: boolean; started: boolean; look: TrialState };
  reach: Facts["reach"];
  tips: Saved["tips"];
}
