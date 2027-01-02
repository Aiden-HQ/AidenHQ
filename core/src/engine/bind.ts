import { Absurd, CancelledTask, FailedTask, SuspendTask, TimeoutError, type ClaimedTask, type JsonValue, type TaskContext } from "absurd-sdk";
import { z } from "zod";
import { log } from "../kinds/index.ts";
import { dueClock, type DueClock } from "../proc/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { claimScope, WAKE, wakeLoop } from "./wake.ts";

const QUEUE = "runs";
export type Json = JsonValue;

// The persisted envelope: decoded and its contract compared before the version-specific input is parsed.
const RunSpec = z.object({
  kind: z.string(),
  key: z.string(),
  input: z.unknown(),
  contract: z.number().int(),
  origKey: z.string().optional(),
});
type RunSpec = z.infer<typeof RunSpec>;

export type Engine = {
  spawn(tx: Tx, run: RunSpec): Promise<string>;
  signal(tx: Tx, name: `${string}:${string}`, payload: Json): Promise<void>;
  cancel(tx: Tx, runId: string): Promise<void>;
};

/** When a wait gives up; a function is read again once its time passes, since a host sleep can move it on. */
export type Expiry = Date | (() => Promise<Date>);
type WaitKind = "reply" | "decision" | "delivery" | "sandbox";
/** The durable name a run waits on and a signal wakes: every retry and successor of the work item finds it by these bytes. */
export const waitName = (origKey: string, kind: WaitKind, name: string): `${string}:${WaitKind}:${string}` => `${origKey}:${kind}:${name}`;
export type StepCtx = {
  runId: string;
  // The engine's attempt number for this run: unchanged across a wait, raised by a failure or a lease reclaim.
  attempt: number;
  final: boolean;
  origKey: string;
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  waitFor<T>(name: string, o: { kind: WaitKind; expiresAt?: Expiry; schema: z.ZodType<T> }): Promise<T | "expired">;
  sleepUntil(name: string, at: Date): Promise<void>;
  heartbeat(): Promise<void>;
};

export type Handler = {
  contract: number;
  run(input: unknown, ctx: StepCtx, spec: RunSpec): Promise<unknown>;
  // Row P7, in the successor's spawn transaction: move whatever points at the old run to the successor. False means the
  // old run no longer owns its work, and the successor is rolled back.
  replaced?(tx: Tx, old: string, successor: string): Promise<boolean>;
};

export function handler<I>(o: {
  contract: number;
  input: z.ZodType<I>;
  run(input: I, ctx: StepCtx, spec: RunSpec): Promise<unknown>;
  replaced?(tx: Tx, old: string, successor: string): Promise<boolean>;
}): Handler {
  return { ...o, run: (raw, ctx, spec) => o.run(o.input.parse(raw), ctx, spec) };
}

class Retired extends Error {}

// Suspension, cancellation and fencing (a lost lease, or a run whose handler already returned) unwind through the handler;
// a catch must rethrow them untouched.
export const isEngineControl = (err: unknown): boolean =>
  err instanceof SuspendTask || err instanceof CancelledTask || err instanceof FailedTask || err instanceof RunEnded;

type EngineOpts = {
  leaseSeconds: number;
  retry?: { attempts: number; baseSeconds: number };
  concurrency?: number;
  clock?: DueClock;
  // The claim loop starts only when this resolves (the reopen gate); closing before then abandons it. Absent: it starts now.
  open?: Promise<void>;
};

// Handlers are built from the engine, since a run spawns and signals through it.
export async function startEngine(store: Store, handlersFor: (engine: Engine) => Record<string, Handler>, o: EngineOpts) {
  const absurd = new Absurd({ db: store.pool, queueName: QUEUE, log: { log() {}, info() {}, warn: (msg: unknown, ...rest: unknown[]) => log("warn", "engine", String(msg), rest.length ? rest : undefined), error: (msg: unknown, ...rest: unknown[]) => log("error", "engine", String(msg), rest.length ? rest : undefined) } });
  const retry = o.retry ?? { attempts: 5, baseSeconds: 2 };
  const engine: Engine = {
    async spawn(tx, run) {
      const r = await absurd.bindToConnection(tx).spawn(run.kind, run, {
        queue: QUEUE,
        idempotencyKey: run.key,
        maxAttempts: retry.attempts,
        retryStrategy: { kind: "exponential", baseSeconds: retry.baseSeconds, factor: 2, maxSeconds: 300 },
      });
      await tx.query("select pg_notify($1, '')", [WAKE]);
      return r.taskID;
    },
    async signal(tx, name, payload) {
      await absurd.bindToConnection(tx).emitEvent(name, payload, QUEUE);
      await tx.query("select pg_notify($1, '')", [WAKE]);
    },
    async cancel(tx, runId) {
      await absurd.bindToConnection(tx).cancelTask(runId, QUEUE);
    },
  };

  for (const [kind, h] of Object.entries(handlersFor(engine))) {
    absurd.registerTask({ name: kind, queue: QUEUE }, async (params: unknown, tctx: TaskContext) => {
      const spec = RunSpec.parse(params);
      const claim = claimScope.getStore();
      if (!claim) throw new Error(`engine: run ${tctx.taskID} executed outside the wake loop`);
      const origKey = spec.origKey ?? spec.key;
      if (spec.contract !== h.contract) {
        const successor = await store
          .tx(async (tx) => {
            // Keyed by the run it replaces too: a rollback to an earlier contract spawns a fresh run, never the completed
            // one that contract left behind. `origKey` stays the item's, so effects and waits carry over.
            const id = await engine.spawn(tx, { ...spec, key: `${origKey}:c${h.contract}:from:${tctx.taskID}`, contract: h.contract, origKey });
            if (h.replaced && !(await h.replaced(tx, tctx.taskID, id))) throw new Retired();
            return id;
          })
          .catch((err: unknown) => {
            if (err instanceof Retired) return null;
            throw err;
          });
        return { incompatible: true, from: spec.contract, successor };
      }
      const fence = runFence();
      try {
        return await h.run(spec.input, stepCtx(tctx, claim, origKey, fence), spec);
      } finally {
        await fence.close();
      }
    });
  }
  let wake: Awaited<ReturnType<typeof wakeLoop>> | undefined;
  let abandoned = false;
  let abandon!: () => void;
  const abandoning = new Promise<void>((resolve) => (abandon = resolve));
  const begin = async () => {
    wake = await wakeLoop(store, absurd, { lease: o.leaseSeconds, concurrency: o.concurrency ?? 16, clock: o.clock ?? dueClock(store.pool) });
    if (abandoned) await wake.stop();
  };
  const started = o.open ? Promise.race([o.open, abandoning]).then(() => (abandoned ? undefined : begin())) : begin();
  if (!o.open) await started;
  return {
    engine,
    // No more claims; steps already running go on.
    pause() {
      abandoned = true;
      abandon();
      wake?.pause();
    },
    async close() {
      abandoned = true;
      abandon();
      await started;
      await wake?.stop();
    },
  };
}

/** Thrown into work a handler left running (a deadline race it won) when that work next touches its finished run. */
class RunEnded extends Error {
  constructor() {
    super("engine: the run already ended; work it left running stops here");
  }
}

type Fence = ReturnType<typeof runFence>;

// Absurd re-arms its lease watchdog (which exits the process at twice the lease) on every checkpoint and heartbeat, and
// accepts a checkpoint even after the run completed. So a run's context lives exactly as long as its handler: every SDK call
// checks the fence first, and once the handler settles, the calls that re-arm the watchdog or move the run (checkpoints,
// heartbeats, waits) finish before the SDK clears its timers. Lookups are only rechecked: they change nothing.
function runFence() {
  let closed = false;
  const inflight = new Set<Promise<unknown>>();
  const open = () => {
    if (closed) throw new RunEnded();
  };
  return {
    open,
    async lookup<T>(fn: () => Promise<T>): Promise<T> {
      open();
      const v = await fn();
      open();
      return v;
    },
    call<T>(fn: () => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new RunEnded());
      const p = fn();
      inflight.add(p);
      void p.then(
        () => inflight.delete(p),
        () => inflight.delete(p),
      );
      return p;
    },
    async close() {
      closed = true;
      await Promise.allSettled([...inflight]);
    },
  };
}

function stepCtx(t: TaskContext, claim: ClaimedTask, origKey: string, fence: Fence): StepCtx {
  return {
    runId: t.taskID,
    attempt: claim.attempt,
    final: claim.max_attempts !== null && claim.attempt >= claim.max_attempts,
    origKey,
    async step(name, fn) {
      const handle = await fence.lookup(() => t.beginStep<Awaited<ReturnType<typeof fn>>>(name));
      if (handle.done) return handle.state;
      // The step's own work is not drained: a stuck vendor call must not hold the run open after its handler returned.
      fence.open();
      const value = await fn();
      return fence.call(() => t.completeStep(handle, value));
    },
    waitFor: (name, o) => waitFor(t, fence, origKey, name, o),
    sleepUntil: (name, at) => fence.call(() => t.sleepUntil(`timer:${name}`, at)),
    heartbeat: () => fence.call(() => t.heartbeat()),
  };
}

async function waitFor<T>(t: TaskContext, fence: Fence, origKey: string, name: string, o: { kind: WaitKind; expiresAt?: Expiry; schema: z.ZodType<T> }): Promise<T | "expired"> {
  const stepName = `${o.kind}:${name}`;
  // Absurd stores no checkpoint for a timeout, so a replay would wait again; this marker makes expiry final.
  const expired = await fence.lookup(() => t.beginStep<boolean>(`${stepName}:expired`));
  if (expired.done) return "expired";
  const moves = typeof o.expiresAt === "function" ? o.expiresAt : undefined;
  for (;;) {
    const at = typeof o.expiresAt === "function" ? await o.expiresAt() : o.expiresAt;
    const timeout = at === undefined ? undefined : Math.max(0, Math.ceil((at.getTime() - Date.now()) / 1000));
    try {
      const payload = await fence.call(() => t.awaitEvent(waitName(origKey, o.kind, name), timeout === undefined ? { stepName } : { stepName, timeout }));
      // Waited on again in the claim its timeout woke, Absurd tells that timeout once more, as no payload.
      if (!moves || payload !== null) return o.schema.parse(payload);
    } catch (err) {
      if (!(err instanceof TimeoutError)) throw err;
    }
    if (moves && (await moves()).getTime() > Date.now()) continue;
    await fence.call(() => t.completeStep(expired, true));
    return "expired";
  }
}
