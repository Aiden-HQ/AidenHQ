import type { Config } from "../config/index.ts";
import { startEngine, type Engine } from "../engine/index.ts";
import { createIdentity } from "../identity/index.ts";
import { authorize, modelStep, reconcileSpend, type Limits, type TrueUp } from "../policy/index.ts";
import { migrate, openStore, type Store } from "../store/index.ts";
import { createWrites, DEFAULT_SIGNATURE, type Executor, type ReviewHook, type ToolPorts, type Writes } from "../writes/index.ts";
import { attemptHandler, startConsumer, startScheduler, taskWaits, type AttemptBody, type WorkDeps } from "../work/index.ts";

type CoreDeps = {
  body: AttemptBody;
  secret(name: string): string;
  now?(): Date;
  attests?(connection: string): boolean;
  leaseSeconds?: number;
  retry?: { attempts: number; baseSeconds: number };
  replyExpiryMs?: number;
  // The module host's tool registry, which the write record calls; absent, no tools are wired.
  tools?: ToolPorts;
  // The vendor side of every write; absent, a write fails as unwired.
  executor?: Executor;
  // The reviewer of destructive writes; absent, each escalates to the owner.
  review?: ReviewHook;
  // The install-wide spend limit (phase 5 binds it to settings) and the provider's cost lookup for interrupted calls.
  limits(): Limits;
  trueUp?: TrueUp;
  // Kernel-composed receipts allowed as system writes, such as the summon reaction.
  systemTools?: readonly { connection?: string; tool: string }[];
  // Seconds.
  decisionExpiry?: number;
  deliveryExpiry?: number;
};

// One retry path: a transient model failure fails its step and the engine retries it, backing off 1 s, 2 s, 4 s, 8 s.
const ATTEMPT_RETRY = { attempts: 5, baseSeconds: 1 };
const migrations = new URL("../../migrations/", import.meta.url);
const DAY = 86_400;
const unwired: Executor = { execute: async () => ({ outcome: "failed", error: "no executor is wired in this build" }) };
const escalate: ReviewHook = async () => ({ decision: "escalate", reason: "no reviewer is wired in this build" });

// The composition root: migrate as the owner, then run everything else as the app role, wiring implementations into ports.
export async function startCore(cfg: Config, deps: CoreDeps): Promise<{ store: Store; engine: Engine; writes: Writes; pass(): Promise<void>; close(): Promise<void> }> {
  const owner = openStore(cfg, { role: "owner" });
  try {
    await migrate(owner, migrations);
  } finally {
    await owner.close();
  }
  const store = openStore(cfg);
  const identity = createIdentity(store, deps.secret);
  const base = { now: deps.now ?? (() => new Date()), attests: deps.attests ?? (() => false) };
  const { limits } = deps;
  let writes: Writes | undefined;
  const started = await startEngine(
    store,
    (engine) => {
      const work: WorkDeps = { ...base, engine };
      const w = createWrites({
        store,
        engine,
        taskWaits: taskWaits(work),
        executor: deps.executor ?? unwired,
        review: deps.review ?? escalate,
        ...(deps.tools ? { ports: deps.tools } : {}),
        ...(deps.systemTools ? { systemTools: deps.systemTools } : {}),
        authorize: (tx, ref, call) => authorize(tx, ref, call, limits()),
        signature: DEFAULT_SIGNATURE,
        decisionExpiry: deps.decisionExpiry ?? 7 * DAY,
        deliveryExpiry: deps.deliveryExpiry ?? DAY,
        now: base.now,
      });
      writes = w;
      const attempt = attemptHandler(
        {
          ...work,
          store,
          mint: identity.mintAgentToken,
          ...(deps.replyExpiryMs ? { replyExpiryMs: deps.replyExpiryMs } : {}),
          model: (a) => modelStep(store, a, { limits, ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) }),
          tool: (a) => w.toolStep(a),
        },
        deps.body,
      );
      return { attempt };
    },
    { leaseSeconds: deps.leaseSeconds ?? 120, retry: deps.retry ?? ATTEMPT_RETRY },
  );
  if (!writes) throw new Error("runtime: the engine started without building its handlers");
  const work: WorkDeps = { ...base, engine: started.engine };
  const w = writes;
  const scheduler = startScheduler(store, work, {
    reconcile: async () => {
      await reconcileSpend(store, deps.trueUp);
      await w.reconcileSends();
    },
  });
  const consumer = startConsumer(store, work);
  return {
    store,
    engine: started.engine,
    writes,
    async pass() {
      await consumer.pass();
      await scheduler.pass();
    },
    async close() {
      await consumer.close();
      await scheduler.close();
      await started.close();
      await store.close();
    },
  };
}
