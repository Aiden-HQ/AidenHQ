// Types the web reads from the legacy board server's crew.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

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
