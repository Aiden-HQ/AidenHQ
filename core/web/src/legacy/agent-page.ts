// Types the web reads from the legacy board server's agent-page.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { ShownState } from "./task-state";
import type { RosterAgent, AgentState, RosterTeammate } from "./activity";

export interface AgentProfile {
  id: string;
  key: string;
  name: string;
  teammate?: RosterTeammate;
  title: string | null;
  state: AgentState;
  stateNote?: string;
  model: string | null;
  effort: string | null;
  reportsTo: string | null;
  /** Where its module comes from (a local module: the instance's own). */
  source: { module: string; marketplace: string | null; tier: string | null; revision: string | null } | null;
  schedules: RosterAgent["schedules"];
}

export interface TaskRow {
  identifier: string;
  title: string;
  /** The kernel's state of the task (none when it has no facts). */
  state: ShownState | null;
  updatedAt: string;
  /** The creator: an agent's name, "You" for the owner, null if unknown. */
  from: string | null;
}
