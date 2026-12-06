// Types the web reads from the legacy board server's library.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

/**
 * A connection module a library entry needs (`optional`: used when connected, never blocks install). `title` is what the owner
 * calls it ("GitHub": the module's sign-in label or setup flow title, from compile); its name in words stands in without one.
 */
export interface LibraryNeed {
  module: string;
  title?: string;
  optional: boolean;
  /** Off on this instance: the owner turns it on from its Library entry (`entry`, its id) before connecting it. */
  installed?: boolean;
  entry?: string;
  connected: boolean;
}

// ------------------------------------------------------------------ Scheduled

export interface ScheduledLast {
  at: string | null;
  /** null: no verdict (still running, stopped, or a repeat's run, whose outcome the kernel doesn't tie to the routine). */
  ok: boolean | null;
  summary: string;
  fix?: { label: string; href: string };
}

export interface ScheduledRow {
  id: string;
  kind: "recipe" | "repeat";
  title: string;
  ref: string;
  routine: string;
  words?: string;
  crons?: string[];
  timezone: string | null;
  nextRunAt: string | null;
  paused: boolean;
  last: ScheduledLast | null;
}
