// Types the web reads from the legacy board server's recurring.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

// ------------------------------------------------------------------ view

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
