import type { Config } from "../config/index.ts";
import { effectKey, startEngine, type Engine } from "../engine/index.ts";
import { createIdentity, type Identity } from "../identity/index.ts";
import type { AttemptRef, Refusal, WorkspaceId } from "../kinds/index.ts";
import { authorize, billedCall, modelStep, reconcileSpend, reserveKeyed, settleKeyed, type BilledOpts, type KeyedStatus, type LimitsOf, type Receipt, type TrueUp } from "../policy/index.ts";
import { CORE_CONNECTION, createSettings, NO_MODULES, reviewWrapper, signatureOf, startHostApply, startSettingsView, type Settings, type SettingsPorts, type SettingsView, type UpdaterClient } from "../settings/index.ts";
import { migrate, openStore, type Store, type Tx } from "../store/index.ts";
import { createWrites, DEFAULT_SIGNATURE, type Executor, type ReviewHook, type SendGate, type ToolPorts, type Writes } from "../writes/index.ts";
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
  // The recheck before `sending` for writes the owner did not approve; absent, the install's autonomy decides.
  gate?: SendGate;
  // The loaded modules and their grant ceilings (phase 3a's registry); absent, the core alone.
  modules?: SettingsPorts;
  // Phase 7's updater, to which host settings are pushed; absent, host revisions wait.
  updater?: UpdaterClient;
  // The reply A6/P4 posts on the task after the engine's last retry (the loop's, for a chat task).
  failedReply?(tx: Tx, ref: AttemptRef): Promise<string | undefined>;
  // The install-wide spend limits and the per-task cap; absent, the settings rows, read in each reservation's
  // transaction. The provider's cost lookup for interrupted calls.
  limits?: LimitsOf;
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

// Policy's paid-call paths bound to this install's store, limits and true-up.
export type Billing = {
  billedCall<T>(ref: AttemptRef, step: string, o: BilledOpts<T>): Promise<T>;
  reserveKeyed(tx: Tx, ws: WorkspaceId, o: { key: string; component: string; estimateUsd: number }): Promise<{ id: string; fresh: boolean; status: KeyedStatus } | Refusal>;
  settleKeyed(tx: Tx, ws: WorkspaceId, key: string, receipt: Receipt): Promise<void>;
};

// The composition root: migrate as the owner, then run everything else as the app role, wiring implementations into ports.
export async function startCore(
  cfg: Config,
  deps: CoreDeps,
): Promise<{ store: Store; identity: Identity; engine: Engine; writes: Writes; billing: Billing; settings: Settings; view: SettingsView; pass(): Promise<void>; close(): Promise<void> }> {
  const owner = openStore(cfg, { role: "owner" });
  try {
    await migrate(owner, migrations);
  } finally {
    await owner.close();
  }
  const store = openStore(cfg);
  const identity = createIdentity(store, deps.secret);
  const base = { now: deps.now ?? (() => new Date()), attests: deps.attests ?? (() => false), ...(deps.failedReply ? { failedReply: deps.failedReply } : {}) };
  const ports = deps.modules ?? NO_MODULES;
  const settings = createSettings(store, ports, base.now);
  const view = await startSettingsView(store, settings.catalog);
  const limits: LimitsOf = deps.limits ?? settings.limits;
  // The `core` connection (settings changes) beside the module host's tools and executor.
  const hostTools = deps.tools;
  const tools: ToolPorts = {
    prepare: (ref, c) => (c.connection === CORE_CONNECTION ? settings.tools.prepare(ref, c) : hostTools ? hostTools.prepare(ref, c) : Promise.resolve({ args: c.args })),
    read: (ref, c) => (c.connection === CORE_CONNECTION ? settings.tools.read(ref, c) : hostTools ? hostTools.read(ref, c) : Promise.resolve({ kind: "refused", code: "not_wired", why: "no module host serves reads in this build" })),
    ...(hostTools?.render ? { render: (ref, c) => (c.connection === CORE_CONNECTION || !hostTools.render ? Promise.resolve({ rendered: undefined }) : hostTools.render(ref, c)) } : {}),
  };
  const vendor = deps.executor ?? unwired;
  const executor: Executor = {
    execute: (w) => (w.connection === CORE_CONNECTION ? settings.executor.execute(w) : vendor.execute(w)),
    status: (w) => (w.connection === CORE_CONNECTION ? (settings.executor.status?.(w) ?? Promise.resolve("unknown")) : (vendor.status?.(w) ?? Promise.resolve("unknown"))),
  };
  let writes: Writes | undefined;
  const started = await startEngine(
    store,
    (engine) => {
      const work: WorkDeps = { ...base, engine };
      const w = createWrites({
        store,
        engine,
        taskWaits: taskWaits(work),
        executor,
        review: reviewWrapper(deps.review ?? escalate),
        gate: deps.gate ?? settings.gate,
        route: settings.route,
        ports: tools,
        ...(deps.systemTools ? { systemTools: deps.systemTools } : {}),
        authorize: async (tx, ref, call) => authorize(tx, ref, call, await limits(tx, ref.ws)),
        signature: (ws) => signatureOf(view, ws, DEFAULT_SIGNATURE),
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
  const host = startHostApply(store, ports, deps.updater, { now: base.now });
  const billingDeps = { store, limits, effectKey, ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) };
  const billing: Billing = {
    billedCall: (ref, step, o) => billedCall(ref, step, o, billingDeps),
    reserveKeyed: (tx, ws, o) => reserveKeyed(tx, ws, o, limits),
    settleKeyed,
  };
  return {
    store,
    identity,
    engine: started.engine,
    writes,
    billing,
    settings,
    view,
    async pass() {
      await consumer.pass();
      await scheduler.pass();
    },
    async close() {
      await host.close();
      await view.close();
      await consumer.close();
      await scheduler.close();
      await started.close();
      await store.close();
    },
  };
}
