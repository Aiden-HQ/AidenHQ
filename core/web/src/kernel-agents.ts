// The Agents door's reads and actions on the kernel's Board API: the roster and its attention strip, one agent's page, its chat,
// Costs, Flow and the sources' Resync and Replay. Saves go through kernel-settings.ts.
import { kernel, type C, type Of } from "./kernel";

type AgentsRead = Of<typeof C.Agents>;
export type RosterAgent = Of<typeof C.RosterAgent>;

export const agentsApi = {
  read: () => kernel.get<AgentsRead>("/api/agents"),
};
