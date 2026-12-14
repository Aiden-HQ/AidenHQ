import type { Principal, RequestPolicy, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

/** Who an event's sender is: the subject from the logged actor, `team` only from the identity source. Lane 0 stub: anyone. */
export async function principalOf(_tx: Tx, _ws: WorkspaceId, sender: { issuer: string; id: string }): Promise<Principal> {
  return { subject: sender, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null };
}
/** A bound policy's principal as of now: a team member whose verification is older than its freshness is looked up again. Lane 0 stub: as recorded. */
export async function currentPrincipal(_tx: Tx, _ws: WorkspaceId, policy: RequestPolicy): Promise<Principal> {
  return policy.principal;
}
