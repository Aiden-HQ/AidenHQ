import type { AttemptRef, WorkspaceId } from "../kinds/index.ts";
import { ModelError, backoffMs, modelCall, retryable, Turn, type CallRecord, type Models, type Spent, type TurnRequest } from "../models/index.ts";
import { holds, noteCall, releaseUnstarted, stampGeneration, TASK_USD } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import type { BilledCall } from "./core-kit.ts";

/**
 * The policy's stamp and release for one paid call. A storage failure there is the core's, not the provider's: it is
 * kept and rethrown, so `models` folding it into a transient model error never makes it look like a provider failure.
 */
function billingPorts(store: Store, ws: WorkspaceId) {
  let failed: unknown;
  const guard = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      failed = e;
      throw e;
    }
  };
  return {
    stamp: (id: string, gen: string) => guard(() => store.tx((tx) => stampGeneration(tx, { ws, id }, gen))),
    release: (id: string, call?: CallRecord) => guard(() => store.tx((tx) => releaseUnstarted(tx, { ws, id }, call))),
    note: (id: string, call: CallRecord, spent?: Spent) => guard(() => store.tx((tx) => noteCall(tx, ws, id, call, spent))),
    rethrow() {
      if (failed !== undefined) throw failed;
    },
  };
}

type TurnDeps = { store: Store; models: Models; billedCall: BilledCall };
type TurnOpts = {
  taskSince?: Date | undefined;
  onText?: (delta: string) => void;
  /** The price and output bound to send; priced from the request by default. */
  estimate?: { usd: number; maxOutput: number };
  /** Ends the retries when its caller does. */
  signal?: AbortSignal;
};

const WATCH_MS = 5_000;
/** Waits `ms`, ending early (false) when the caller's signal aborts or its attempt no longer holds its task (stopped, reassigned, closed). */
async function wait(ms: number, alive: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  for (let left = ms; left > 0; left -= WATCH_MS) {
    if (signal?.aborted) return false;
    await new Promise<void>((done) => {
      const onAbort = () => (clearTimeout(t), done());
      const t = setTimeout(() => (signal?.removeEventListener("abort", onAbort), done()), Math.min(left, WATCH_MS));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (left > WATCH_MS && !(await alive())) return false;
  }
  return !signal?.aborted && (await alive());
}

/**
 * One model turn, priced and settled by the policy under `step`, and the one owner of its retries: a call proven to have run
 * nothing (`transient`) is made again as a new `try` row after a backoff that honours the provider's `Retry-After`, with no
 * cap on the tries (a caller that stopped holding its work ends them: the reservation refuses). Any other failure comes back
 * as its ModelError for the caller to judge, never replayed; a policy, billing or storage failure throws as usual.
 */
export async function billedTurn(d: TurnDeps, ref: AttemptRef, step: string, req: TurnRequest, o: TurnOpts = {}): Promise<Turn | ModelError> {
  for (let n = 1; ; n++) {
    const ports = billingPorts(d.store, ref.ws);
    try {
      const est = o.estimate ?? d.models.estimateUsd(req, TASK_USD);
      return await d.billedCall(ref, step, {
        schema: Turn,
        estimateUsd: est.usd,
        ...(o.taskSince ? { taskSince: o.taskSince } : {}),
        ...(o.signal ? { signal: o.signal } : {}),
        call: modelCall(d.models, { ...req, maxOutput: est.maxOutput }, { ...ports, ...(o.onText ? { onText: o.onText } : {}) }),
      });
    } catch (err) {
      ports.rethrow();
      if (!(err instanceof ModelError)) throw err;
      if (!retryable(err.kind) || o.signal?.aborted) return err;
      if (!(await wait(backoffMs(n, err.retryAfterMs), () => d.store.tx((tx) => holds(tx, ref)), o.signal))) return err;
    }
  }
}
