import type { AttemptRef, WorkspaceId } from "../kinds/index.ts";
import { ModelError, modelCall, Turn, type Models, type TurnRequest } from "../models/index.ts";
import { releaseUnstarted, stampGeneration, TASK_USD } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import type { BilledCall } from "./core-kit.ts";

/**
 * The policy's stamp and release for one paid call. A storage failure there is the core's, not the provider's: it is
 * kept and rethrown, so `models` folding it into a transient model error never makes it look like a provider failure.
 */
export function billingPorts(store: Store, ws: WorkspaceId) {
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
    stamp: (id: string, gen: string) => guard(() => store.tx((tx) => stampGeneration(tx, ws, id, gen))),
    release: (id: string) => guard(() => store.tx((tx) => releaseUnstarted(tx, ws, id))),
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
};

/**
 * One model turn, priced and settled by the policy under `step`. The provider's own failure comes back as its
 * ModelError for the caller to judge; a policy, billing or storage failure throws as usual.
 */
export async function billedTurn(d: TurnDeps, ref: AttemptRef, step: string, req: TurnRequest, o: TurnOpts = {}): Promise<Turn | ModelError> {
  const ports = billingPorts(d.store, ref.ws);
  try {
    const est = o.estimate ?? d.models.estimateUsd(req, TASK_USD);
    return await d.billedCall(ref, step, {
      schema: Turn,
      estimateUsd: est.usd,
      ...(o.taskSince ? { taskSince: o.taskSince } : {}),
      call: modelCall(d.models, { ...req, maxOutput: est.maxOutput }, { ...ports, ...(o.onText ? { onText: o.onText } : {}) }),
    });
  } catch (err) {
    ports.rethrow();
    if (err instanceof ModelError) return err;
    throw err;
  }
}
