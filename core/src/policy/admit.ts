import type { AgentId, RequestPolicy, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { admitRequest, type AdmitDecision } from "./decide-admit.ts";
import { principalOf } from "./principal.ts";

/** A summons claim as admission reads it (`core.summon_claims`). */
export type ClaimRef = { id: string; kind: "summon" | "represent"; connection: string; conversation: string; message: string; agent: AgentId; sender: { issuer: string; id: string }; policy: RequestPolicy | null };

/**
 * The settle run's admission of a pending claim, after its exclusion check: authenticate, audience, limits, offers, pick one,
 * record. Lane 0 stub: decides from the claim alone (a summons as today, a represent claim closes), reading nothing else.
 */
export async function admitClaim(tx: Tx, ws: WorkspaceId, claim: ClaimRef): Promise<AdmitDecision> {
  return admitRequest({ claim: { kind: claim.kind, policy: claim.policy }, principal: await principalOf(tx, ws, claim.sender), audienceFloor: "anyone", limits: { ok: true }, offers: [], named: null });
}
/** A follow-up line on a filed claim, admitted against the claim's policy before it becomes an input. Lane 0 stub: as today. */
export async function admitLine(_tx: Tx, _ws: WorkspaceId, _claim: ClaimRef, _ask: string): Promise<AdmitDecision> {
  return { kind: "legacy" };
}
