// Types the web reads from the legacy board server's board.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { RosterFace } from "./activity";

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
