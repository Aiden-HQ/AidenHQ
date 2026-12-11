// A work pass's one absolute deadline: reads and rounds stop at the call's deadline minus the reserve the kernel needs to file the calls
// a pass returns. The deadline is converted once to the monotonic clock, so a clock step never lengthens or shortens a pass.
import { EVENT_BUDGET_MS, readTool, type HostApi } from "@aidenhq/core-sdk";

/** Room a pass keeps after its reads: the calls it returns are filed inline before the handler answers, inside the same deadline. */
export const PASS_RESERVE_MS = 5_000;

/** What filing a returned call costs before the handler's answer counts, by tool: a merge, close, branch or repair write is a slow vendor write, a note or thread a cheap one. */
export const CALL_COST_MS: Record<string, number> = { pr_merge: 5_000, pr_close: 5_000, branch_delete: 5_000, pr_update_branch: 5_000, pr_rerun: 5_000, pr_apply_repair: 5_000, pr_retarget: 5_000, code_review_run: 5_000 };
export const DEFAULT_CALL_COST_MS = 1_000;
/** One call effect's filing cost, and a set of effects' total: the real per-tool cost, never a flat second per call. */
const effectCost = (e: { kind: string; tool?: string | undefined }) => (e.kind === "call" ? (CALL_COST_MS[e.tool ?? ""] ?? DEFAULT_CALL_COST_MS) : 0);
export const effectsCost = (effects: { kind: string; tool?: string | undefined }[]) => effects.reduce((n, e) => n + effectCost(e), 0);

/** A read or round that did not fit the pass: the PR or duty is left due for the next pass, never a failed one. */
export class PassCut extends Error {
  constructor(what = "the pass ran out of time") {
    super(`ship: ${what}`);
    this.name = "PassCut";
  }
}
/** Whether an error is a pass cut, by name too (a bundled copy of this module carries its own class). */
export const isPassCut = (err: unknown): err is PassCut => err instanceof Error && err.name === "PassCut";

/** The pass's one absolute deadline on the monotonic clock: the call's epoch deadline minus the reserve, converted once. */
export function passDeadline(ctx: HostApi): number {
  return performance.now() + Math.max(0, ctx.call.deadline() - Date.now() - PASS_RESERVE_MS);
}
/** Whether work still fits before the pass deadline, keeping `ms` for the work itself. */
export const roomIn = (cutoff: number, ms = 0) => performance.now() + ms < cutoff;

/** Whether a batch starts no further event: its own budget is spent, or the call's reserve is all that is left. Either way the events
 *  already handled are stored, so the kernel's retry skips them and starts at the next one. */
export const batchYield = (elapsedMs: number, deadline: number, now: number) => elapsedMs >= EVENT_BUDGET_MS || deadline - now < PASS_RESERVE_MS;

/** A read's answer, or undefined when the pass deadline passes first; the read goes on unread and its failure is swallowed. */
export async function within<T>(cutoff: number, read: Promise<T>): Promise<T | undefined> {
  const left = cutoff - performance.now();
  if (left <= 0) {
    void read.catch(() => undefined);
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), left);
  });
  try {
    const won = await Promise.race([read.then((value) => ({ value })), expired]);
    if (won === undefined) {
      void read.catch(() => undefined);
      return undefined;
    }
    return won.value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** One code-host read inside the pass: a cut is a deferral, never a shortened answer. */
export async function readWithin(ctx: HostApi, cutoff: number, connection: string, tool: string, args: unknown): Promise<unknown> {
  if (!roomIn(cutoff)) throw new PassCut(`the ${tool} read did not start inside the pass`);
  const answer = await within(cutoff, readTool(ctx, connection, tool, args));
  if (answer === undefined) throw new PassCut(`the ${tool} read did not finish inside the pass`);
  return answer;
}
