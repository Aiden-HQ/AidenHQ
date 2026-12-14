import type { AgentId, EligibleOffer, Principal, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import type { Member } from "./audience.ts";

/** An agent's offers as the owner left them: the module's ceilings narrowed by `agent_offers`. Lane 0 stub: none. */
export async function resolveOffers(_tx: Tx, _ws: WorkspaceId, _agent: AgentId): Promise<EligibleOffer[]> {
  return [];
}
/** The offers this principal may be admitted to in this audience, each cell at most min(module, owner, principal, audience floor). Lane 0 stub: none. */
export async function eligibleOffers(_tx: Tx, _ws: WorkspaceId, _agent: AgentId, _principal: Principal, _audience: Member[]): Promise<EligibleOffer[]> {
  return [];
}
