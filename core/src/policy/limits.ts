import type { RequestPolicy, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Automatic outsider limits, counted durably (`core.request_usage`, `core.spend.policy_id`) before any model runs. Lane 0
// stubs: every limit is ok and nothing is counted, so live behaviour is today's.

type LimitVerdict = { ok: true } | { ok: false; why: string };
const OK: LimitVerdict = { ok: true };

/** Admission: the sender's and the conversation's asks within their rolling windows. */
export async function admitLimits(_tx: Tx, _ws: WorkspaceId, _who: { sender: string; conversation: string | null }): Promise<LimitVerdict> {
  return OK;
}
/** Reserves one `call` usage row for a bound call's effect (once per effect key) and answers how many its attempt holds. */
export async function reserveCall(_tx: Tx, _ws: WorkspaceId, _policy: RequestPolicy, _call: { effect: string; attempt: string | null }): Promise<number> {
  return 0;
}
/** The shared outsider spend share, under `lockOutsideSpend`, for what a reservation attributed to `policy` adds to the day and month totals. */
export async function outsideBudget(_tx: Tx, _ws: WorkspaceId, _policy: RequestPolicy, _delta: { day: number; month: number }): Promise<LimitVerdict> {
  return OK;
}
/** A bound attempt's start: install-wide and per-principal concurrency. */
export async function boundStart(_tx: Tx, _ws: WorkspaceId, _policy: RequestPolicy): Promise<LimitVerdict> {
  return OK;
}
