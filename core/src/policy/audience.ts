import type { Delivery, PolicyCall, Principal, RequestPolicy, Tier, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Who can see a bound run's answer. Lane 0 stubs: everyone is `anyone`, and every reply is deliverable.

export type Member = { principal: Principal; agent: boolean };
/** The conversation's current members with their principal facts (for mail: the ask's From, To and Cc). */
export async function audienceOf(_tx: Tx, _ws: WorkspaceId, _conversation: string): Promise<Member[]> {
  return [];
}
/** The conversation's audience as a bound call is decided on: its lowest tier, and whether it is a verified one-to-one with the principal. */
export async function audienceFacts(_tx: Tx, _ws: WorkspaceId, _policy: RequestPolicy): Promise<{ floor: Tier; oneToOne: boolean }> {
  return { floor: "anyone", oneToOne: false };
}
/** Re-reads a bound reply's actual recipients and checks every release the run could have seen against them. */
export async function deliverable(_tx: Tx, _ws: WorkspaceId, _policy: RequestPolicy, _call: PolicyCall): Promise<Delivery> {
  return { ok: true };
}
