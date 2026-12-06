// Types the web reads from the legacy board server's feature-cost.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export interface FeatureCost {
  identifier: string;
  title: string;
  createdAt: string;
  /** Tasks in the feature, the root included. */
  tasks: number;
  usd: number;
  calls: number;
  /** Kernel jobs (agent runs) on the tree, and their wall time: for each, the span of its model calls on its task. */
  jobs: number;
  jobMs: number;
  /** From the root's creation to the last task's completion or merge; to now while any task is still open. */
  elapsedMs: number;
  running: boolean;
  prs: number;
  /** The tree was cut at the depth or size limit. */
  truncated: boolean;
}
