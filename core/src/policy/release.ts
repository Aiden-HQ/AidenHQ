import type { Release, RequestPolicy, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

/** A result as a bound run may receive it, with what was released; or the capability's error code and declared message. */
export type Released = { ok: true; result: unknown; release: Release | null } | { ok: false; code: string; why: string };

/**
 * Every result a bound run receives (kernel tools, web, worker and HTTP connector results): validated against the
 * capability's `result`, an error replaced by its code and the connector's declared message, and a `Release` recorded under a
 * stable id. Lane 0 stub: passes the result through and records nothing.
 */
export async function releaseResult(
  _tx: Tx,
  _ws: WorkspaceId,
  _o: { policy: RequestPolicy; attempt: string | null; capability: { name: string; version: number } | null; effect: string },
  outcome: { ok: true; result: unknown } | { ok: false; error: string },
): Promise<Released> {
  return outcome.ok ? { ok: true, result: outcome.result, release: null } : { ok: false, code: "failed", why: outcome.error };
}
