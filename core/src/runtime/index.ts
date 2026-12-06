import type { Config } from "../config/index.ts";
import { effectKey, startEngine, type Engine } from "../engine/index.ts";
import { boardListen } from "../board/index.ts";
import { startHttp, type Http } from "../http/index.ts";
import { createIdentity, type Identity } from "../identity/index.ts";
import type { AttemptRef, Refusal, WorkspaceId } from "../kinds/index.ts";
import { mountSignin, startModuleHost, type ModuleHost, type ModuleHostOpts } from "../modhost/index.ts";
import { authorize, authorizeAgent, billedCall, modelStep, reconcileSpend, reserveKeyed, settleKeyed, type BilledOpts, type KeyedStatus, type LimitsOf, type Receipt, type TrueUp } from "../policy/index.ts";
import { CORE_CONNECTION, createSettings, NO_MODULES, reviewWrapper, signatureOf, startHostApply, startSettingsView, type ModuleFacts, type Settings, type SettingsPorts, type SettingsView, type UpdaterClient } from "../settings/index.ts";
import { applySchema, connectAccount, disconnectAccount, dueSources, reconcileAll, reconcileScopes, resync, sourceHandler, sourcesRetention, type LoadedSource, type SourceCalls, type SourceNeeds, type SourcesDeps, type Vault } from "../sources/index.ts";
import { migrate, openStore, type Store, type Tx } from "../store/index.ts";
import { createWrites, DEFAULT_SIGNATURE, type Executor, type ReviewHook, type SendGate, type ToolPorts, type Writes } from "../writes/index.ts";
import { attemptHandler, startConsumer, startScheduler, taskWaits, type AttemptBody, type WorkDeps } from "../work/index.ts";
import { startBoard, type BoardOpts } from "./board.ts";

export type { BoardOpts } from "./board.ts";

// The parts built on the core's own store and billing (the agent loop): its body, reviewer and failure reply.
type LoopParts = { body: AttemptBody; review?: ReviewHook; failedReply?(tx: Tx, ref: AttemptRef): Promise<string | undefined> };
type CoreDeps = {
  // A scripted body (tests), or `loop`, which builds the body and its siblings once the store exists.
  body?: AttemptBody;
  loop?(x: { store: Store; billing: Billing }): LoopParts;
  secret(name: string): string;
  now?(): Date;
  attests?(connection: string): boolean;
  leaseSeconds?: number;
  retry?: { attempts: number; baseSeconds: number };
  replyExpiryMs?: number;
  // The module host: loads modules, runs their workers and serves their tools; absent, `tools` (if any) serves them.
  modules?: ModuleHostOpts;
  // The kernel's HTTP listener (sign-in routes and callbacks); absent, none is started.
  http?: { port: number; hostname?: string };
  // The Board on that same listener (it brings its own listen options, so not beside `http`); absent, no Board runs.
  board?: BoardOpts;
  // Tool ports for a build without the module host; absent, no tools are wired.
  tools?: ToolPorts;
  // The vendor side of every write; absent, a write fails as unwired.
  executor?: Executor;
  // The reviewer of destructive writes; absent, each escalates to the owner.
  review?: ReviewHook;
  // The recheck before `sending` for writes the owner did not approve; absent, the install's autonomy decides.
  gate?: SendGate;
  // The loaded modules and their grant ceilings when no module host runs (the settings tests' stand-in for 3a's registry);
  // absent with no host, the core alone.
  settings?: SettingsPorts;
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
  // The source runner: the loaded sources (their declarations are applied as schemas at start), the worker port that
  // runs their `scopes`, `start` and `fetch`, and what decides bulk-off streams (default: bulk off, every loaded
  // module enabled, no app sources). Absent, no source runs.
  sources?: { ws: WorkspaceId; loaded: { module: string; connection: string; decl: unknown }[]; calls: SourceCalls; vault: Vault; needs?: SourceNeeds };
  // Seconds.
  decisionExpiry?: number;
  deliveryExpiry?: number;
};

// One retry path: a transient model failure fails its step and the engine retries it, backing off 1 s, 2 s, 4 s, 8 s.
const ATTEMPT_RETRY = { attempts: 5, baseSeconds: 1 };
const migrations = new URL("../../migrations/", import.meta.url);
const DAY = 86_400;
const SOURCES_RECONCILE_MS = 3_600_000;
const loadedModules: SourceNeeds = {
  bulkIngest: async () => false,
  async enabled(tx, ws) {
    const { rows } = await tx.query("select name from core.modules where workspace_id = $1 and state = 'loaded'", [ws]);
    return { features: rows.map((r) => String(r.name)), appSources: [] };
  },
};
const unwired: Executor = { execute: async () => ({ outcome: "failed", error: "no executor is wired in this build" }) };
const escalate: ReviewHook = async () => ({ decision: "escalate", reason: "no reviewer is wired in this build" });

// Policy's paid-call paths bound to this install's store, limits and true-up.
export type Billing = {
  billedCall<T>(ref: AttemptRef, step: string, o: BilledOpts<T>): Promise<T>;
  reserveKeyed(tx: Tx, ws: WorkspaceId, o: { key: string; component: string; estimateUsd: number }): Promise<{ id: string; fresh: boolean; status: KeyedStatus } | Refusal>;
  settleKeyed(tx: Tx, ws: WorkspaceId, key: string, receipt: Receipt): Promise<void>;
};

// The settings' view of loaded modules: each manifest's declarations, tools and runtime, as the catalog reads them.
function factsOf(modules: ModuleHost): ModuleFacts[] {
  return [...modules.registry.modules.values()].map((m) => {
    const entries = Object.entries(m.manifest.connections ?? {});
    const writeTools = entries.flatMap(([connection, c]) => [...c.tools.write, ...c.tools.destructive].map((tool) => `${connection}.${tool}`));
    // A destructive tool the module reviews with the AI (or the owner) is a safeguard turning it off would remove.
    const reviewed = entries.some(([, c]) => c.tools.destructive.some((tool) => c.tools.review?.[tool] !== "none"));
    return {
      name: m.name,
      tier: m.tier,
      requires: m.manifest.requires ?? [],
      settings: m.manifest.settings ?? {},
      writeTools,
      safeguard: reviewed,
      foreign: m.later.services !== undefined,
      validates: false,
      secrets: Object.fromEntries(Object.entries(m.manifest.secrets ?? {}).map(([k, v]) => [k, v.shape ? { shape: v.shape } : {}])),
    };
  });
}

// The composition root: migrate as the owner, then run everything else as the app role, wiring implementations into ports.
export async function startCore(
  cfg: Config,
  deps: CoreDeps,
): Promise<{ store: Store; identity: Identity; engine: Engine; writes: Writes; billing: Billing; settings: Settings; view: SettingsView; modules?: ModuleHost; http?: Http; sources?: SourcesApi; pass(): Promise<void>; close(): Promise<void> }> {
  const owner = openStore(cfg, { role: "owner" });
  try {
    await migrate(owner, migrations);
  } finally {
    await owner.close();
  }
  if (deps.board && deps.http) throw new Error("runtime: the Board brings the listener: pass board.listen, not http");
  if (deps.board && deps.modules && deps.board.ws !== deps.modules.ws) throw new Error("runtime: the Board and the module host serve different workspaces");
  // The module host's sign-ins return to the board's https address, when it has one.
  const boardHttps = deps.board?.origin?.startsWith("https:") ? deps.board.origin : undefined;
  const store = openStore(cfg);
  const identity = createIdentity(store, deps.secret);
  // Forwarded to the module host before `settings` exists, and called only after it is built, below.
  const limits: LimitsOf = (tx, ws) => (deps.limits ?? settings.limits)(tx, ws);
  const modules = deps.modules
    ? await startModuleHost(store, {
        ...(boardHttps ? { board: boardHttps } : {}),
        ...deps.modules,
        databaseUrl: cfg.databaseUrl,
        admin: () => openStore(cfg, { role: "owner" }),
        limits,
        mint: identity.mintCapToken,
        verify: identity.verifyCapToken,
      })
    : undefined;
  // The loaded modules and their grant ceilings: the host's registry when one runs, a test's ports otherwise, else none.
  const ports: SettingsPorts = deps.settings ?? (modules ? { modules: () => factsOf(modules), ceilingOf: async (_tx, _ws, _agent, tools) => tools } : NO_MODULES);
  const settings = createSettings(store, ports, deps.now ?? (() => new Date()));
  const view = await startSettingsView(store, settings.catalog);
  const billingDeps = { store, limits, effectKey, ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) };
  const billing: Billing = {
    billedCall: (ref, step, o) => billedCall(ref, step, o, billingDeps),
    reserveKeyed: (tx, ws, o) => reserveKeyed(tx, ws, o, limits),
    settleKeyed,
  };
  const loop = deps.loop?.({ store, billing });
  const body = loop?.body ?? deps.body;
  if (!body) throw new Error("runtime: startCore needs a body or a loop");
  // A hook the caller supplies wins over the loop's; the module host's declared rules come first, and settings' autonomy
  // wrapper turns an owner-only settings change's approve into the owner's decision.
  const inner = deps.review ?? loop?.review ?? escalate;
  const review = reviewWrapper(modules ? modules.review(inner) : inner);
  const failedReply = deps.failedReply ?? loop?.failedReply;
  const hostTools = modules?.tools ?? deps.tools;
  const attests = modules ? modules.registry.attests : (deps.attests ?? (() => false));
  const base = { now: deps.now ?? (() => new Date()), attests, ...(failedReply ? { failedReply } : {}) };
  // The `core` connection (settings changes) beside the module host's tools and executor.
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
  const sourceList = new Map<string, LoadedSource>();
  if (deps.sources) {
    const schemaDeps = { databaseUrl: cfg.databaseUrl, admin: () => openStore(cfg, { role: "owner" }), store, vault: deps.sources.vault };
    for (const l of deps.sources.loaded) {
      const decl = await applySchema(schemaDeps, deps.sources.ws, l.module, l.decl);
      sourceList.set(decl.name, { module: l.module, connection: l.connection, decl });
    }
  }
  let sourcesDeps: SourcesDeps | undefined;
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
        review,
        gate: deps.gate ?? settings.gate,
        route: settings.route,
        ports: tools,
        ...(deps.systemTools ? { systemTools: deps.systemTools } : {}),
        authorize: async (tx, ref, call) => authorize(tx, ref, call, await limits(tx, ref.ws)),
        authorizeAgent: async (tx, ws, by, call, authority) => authorizeAgent(tx, ws, by, call, authority, await limits(tx, ws)),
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
        body,
      );
      if (!deps.sources) return { attempt };
      const s: SourcesDeps = { store, engine, calls: deps.sources.calls, needs: deps.sources.needs ?? loadedModules, now: base.now, attests, source: (n) => sourceList.get(n), loaded: () => [...sourceList.values()] };
      sourcesDeps = s;
      return { attempt, source: sourceHandler(s) };
    },
    { leaseSeconds: deps.leaseSeconds ?? 120, retry: deps.retry ?? ATTEMPT_RETRY },
  );
  if (!writes) throw new Error("runtime: the engine started without building its handlers");
  const work: WorkDeps = { ...base, engine: started.engine };
  const w = writes;
  const sd = sourcesDeps;
  let lastSourcesReconcile = 0;
  let sourcesReconciling: Promise<void> | undefined;
  const scheduler = startScheduler(store, work, {
    reconcile: async () => {
      await reconcileSpend(store, deps.trueUp);
      await w.reconcileSends();
      // Vendor listings run on their own, so a slow vendor never holds up spend and send recovery.
      if (sd && !sourcesReconciling && Date.now() - lastSourcesReconcile >= SOURCES_RECONCILE_MS) {
        lastSourcesReconcile = Date.now();
        sourcesReconciling = reconcileAll(sd)
          .catch((err: unknown) => console.error("sources: reconcile failed", err))
          .finally(() => {
            sourcesReconciling = undefined;
          });
      }
    },
    ...(sd ? { due: () => dueSources(sd), retain: () => sourcesRetention(sd) } : {}),
  });
  const consumer = startConsumer(store, work);
  const hostApply = startHostApply(store, ports, deps.updater, { now: base.now });
  const listen = deps.board ? boardListen(deps.board.listen) : deps.http;
  const http = listen ? startHttp(listen) : undefined;
  if (http && modules) mountSignin(http, modules.signin, { ws: modules.registry.ws, session: identity.session });
  const board =
    http && deps.board
      ? await startBoard(http, { store, identity, settings, view, writes, billing, work, ports, secret: deps.secret, ...(modules ? { modules } : {}), ...(sd ? { sources: { resync: (ws, source, account, scope) => resync(sd, ws, source, account, scope) } } : {}) }, deps.board)
      : undefined;
  return {
    store,
    identity,
    engine: started.engine,
    writes,
    billing,
    settings,
    view,
    ...(modules ? { modules } : {}),
    ...(sd ? { sources: sourcesApi(sd) } : {}),
    ...(http ? { http } : {}),
    async pass() {
      await consumer.pass();
      await scheduler.pass();
    },
    async close() {
      await hostApply.close();
      await view.close();
      await http?.stop();
      await board?.close();
      await consumer.close();
      await scheduler.close();
      await sourcesReconciling;
      await started.close();
      await modules?.stop();
      await store.close();
    },
  };
}

// The source runner's entries for connection lifecycle and the owner's resync (phase 5's Board and 3a's sign-ins call
// these).
type SourcesApi = ReturnType<typeof sourcesApi>;
function sourcesApi(d: SourcesDeps) {
  return {
    connect: (ws: WorkspaceId, source: string, account: string) => connectAccount(d, ws, source, account),
    disconnect: (ws: WorkspaceId, source: string, account: string) => disconnectAccount(d, ws, source, account),
    reconcile: (ws: WorkspaceId, source: string, account: string) => reconcileScopes(d, ws, source, account),
    resync: (ws: WorkspaceId, source: string, account: string, scope: string) => resync(d, ws, source, account, scope),
    due: () => dueSources(d),
  };
}
