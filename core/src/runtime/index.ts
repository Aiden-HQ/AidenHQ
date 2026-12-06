import type { Config } from "../config/index.ts";
import { effectKey, startEngine, type Engine } from "../engine/index.ts";
import { boardListen } from "../board/index.ts";
import { startHttp, type Http } from "../http/index.ts";
import { createIdentity, type Identity } from "../identity/index.ts";
import type { HostPorts } from "../loop/index.ts";
import type { AttemptRef, Refusal, WorkspaceId } from "../kinds/index.ts";
import { appSources, mountAppCalls, mountSignin, startModuleHost, type ModuleHost, type ModuleHostOpts } from "../modhost/index.ts";
import { authorize, authorizeAgent, billedCall, modelStep, reconcileSpend, reserveKeyed, settleKeyed, type BilledOpts, type KeyedStatus, type LimitsOf, type Receipt, type TrueUp } from "../policy/index.ts";
import { CORE_CONNECTION, createSettings, NO_MODULES, reviewWrapper, signatureOf, startHostApply, startSettingsView, type Settings, type SettingsPorts, type SettingsView, type UpdaterClient } from "../settings/index.ts";
import { applySchema, connectAccount, disconnectAccount, dueSources, reconcileAll, reconcileScopes, resync, sourceHandler, sourcesRetention, type LoadedSource, type SourceCalls, type SourceNeeds, type SourcesDeps, type Vault } from "../sources/index.ts";
import { migrate, openStore, type Store, type Tx } from "../store/index.ts";
import { appEffectKey, createWrites, DEFAULT_SIGNATURE, type Executor, type ReviewHook, type SendGate, type ToolPorts, type Writes } from "../writes/index.ts";
import { attemptHandler, startConsumer, startScheduler, taskWaits, type AttemptBody, type WorkDeps } from "../work/index.ts";
import { startBoard, type BoardOpts } from "./board.ts";

export type { BoardOpts } from "./board.ts";

// The parts built on the core's own store and billing (the agent loop): its body, reviewer and failure reply.
type LoopParts = { body: AttemptBody; review?: ReviewHook; failedReply?(tx: Tx, ref: AttemptRef): Promise<string | undefined> };
type CoreDeps = {
  // A scripted body (tests), or `loop`, which builds the body and its siblings once the store exists.
  body?: AttemptBody;
  loop?(x: { store: Store; billing: Billing; host?: HostPorts }): LoopParts;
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
  // The reopen gate: a kernel on a release that has not reopened is held, so the claim loop, the scheduler, the subscription
  // consumer and every ingress door wait for `whenOpen()`. Absent, the core is open from the start.
  reopen?: { whenOpen(): Promise<void>; isOpen(): boolean };
  // The migrations directory (default: the package's own); the lifecycle's `migrate` entry may add a test-only one.
  migrations?: URL;
  // The Board on that same listener (it brings its own listen options, so not beside `http`); absent, no Board runs.
  board?: BoardOpts;
  // Tool ports for a build without the module host; absent, no tools are wired.
  tools?: ToolPorts;
  // The vendor side of every write; absent, the module host's executor, else a write fails as unwired.
  executor?: Executor;
  // The reviewer of destructive writes; absent, each escalates to the owner.
  review?: ReviewHook;
  // The recheck before `sending` for writes the owner did not approve; absent, the install's autonomy decides.
  gate?: SendGate;
  // What settings reads of the loaded modules (declarations, grant ceilings, their own check); absent, the core alone.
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
const packagedMigrations = new URL("../../migrations/", import.meta.url);
const DAY = 86_400;
const SOURCES_RECONCILE_MS = 3_600_000;
const loadedModules: SourceNeeds = {
  bulkIngest: async () => false,
  async enabled(tx, ws) {
    const { rows } = await tx.query("select name from core.modules where workspace_id = $1 and state = 'loaded'", [ws]);
    return { features: rows.map((r) => String(r.name)), appSources: await appSources(tx, ws) };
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

// The composition root: migrate as the owner, then run everything else as the app role, wiring implementations into ports.
export async function startCore(
  cfg: Config,
  deps: CoreDeps,
): Promise<{ store: Store; identity: Identity; engine: Engine; writes: Writes; billing: Billing; settings: Settings; view: SettingsView; modules?: ModuleHost; http?: Http; sources?: SourcesApi; pass(): Promise<void>; pause(): void; close(): Promise<void> }> {
  const owner = openStore(cfg, { role: "owner" });
  try {
    await migrate(owner, deps.migrations ?? packagedMigrations);
  } finally {
    await owner.close();
  }
  if (deps.board && deps.http) throw new Error("runtime: the Board brings the listener: pass board.listen, not http");
  if (deps.board && deps.modules && deps.board.ws !== deps.modules.ws) throw new Error("runtime: the Board and the module host serve different workspaces");
  // The module host's sign-ins return to the board's https address, when it has one.
  const boardHttps = deps.board?.origin?.startsWith("https:") ? deps.board.origin : undefined;
  const store = openStore(cfg);
  const identity = createIdentity(store, deps.secret);
  const ports = deps.settings ?? NO_MODULES;
  const settings = createSettings(store, ports, deps.now ?? (() => new Date()));
  const view = await startSettingsView(store, settings.catalog);
  const limits: LimitsOf = deps.limits ?? settings.limits;
  const billingDeps = { store, limits, effectKey, ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) };
  const billing: Billing = {
    billedCall: (ref, step, o) => billedCall(ref, step, o, billingDeps),
    reserveKeyed: (tx, ws, o) => reserveKeyed(tx, ws, o, limits),
    settleKeyed,
  };
  const host = deps.modules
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
  const loop = deps.loop?.({ store, billing, ...(host ? { host: { modules: host.loaded, skills: host.skills } } : {}) });
  const body = loop?.body ?? deps.body;
  if (!body) throw new Error("runtime: startCore needs a body or a loop");
  // A hook the caller supplies wins; otherwise the loop's own one decides.
  const review = deps.review ?? loop?.review ?? escalate;
  const failedReply = deps.failedReply ?? loop?.failedReply;
  // The `core` connection (settings changes) beside the module host's tools and the vendor executor.
  const hostTools = host?.tools ?? deps.tools;
  const tools: ToolPorts = {
    prepare: (ref, c) => (c.connection === CORE_CONNECTION ? settings.tools.prepare(ref, c) : hostTools ? hostTools.prepare(ref, c) : Promise.resolve({ args: c.args })),
    read: (ref, c) => (c.connection === CORE_CONNECTION ? settings.tools.read(ref, c) : hostTools ? hostTools.read(ref, c) : Promise.resolve({ kind: "refused", code: "not_wired", why: "no module host serves reads in this build" })),
    ...(hostTools?.render ? { render: (ref, c) => (c.connection === CORE_CONNECTION || !hostTools.render ? Promise.resolve({ rendered: undefined }) : hostTools.render(ref, c)) } : {}),
  };
  const vendor = deps.executor ?? host?.executor ?? unwired;
  const executor: Executor = {
    execute: (w) => (w.connection === CORE_CONNECTION ? settings.executor.execute(w) : vendor.execute(w)),
    status: (w) => (w.connection === CORE_CONNECTION ? (settings.executor.status?.(w) ?? Promise.resolve("unknown")) : (vendor.status?.(w) ?? Promise.resolve("unknown"))),
  };
  const attests = host ? host.registry.attests : (deps.attests ?? (() => false));
  const base = { now: deps.now ?? (() => new Date()), attests, ...(failedReply ? { failedReply } : {}) };
  const sourceList = new Map<string, LoadedSource>();
  if (deps.sources) {
    const schemaDeps = { databaseUrl: cfg.databaseUrl, admin: () => openStore(cfg, { role: "owner" }), store, vault: deps.sources.vault };
    for (const l of deps.sources.loaded) {
      const decl = await applySchema(schemaDeps, deps.sources.ws, l.module, l.decl);
      sourceList.set(decl.name, { module: l.module, connection: l.connection, decl });
    }
    // The sources' views may have changed: every app login reads exactly its declared sources' views again.
    await host?.apps.reconcile();
  }
  let sourcesDeps: SourcesDeps | undefined;
  let writes: Writes | undefined;
  const opened = deps.reopen ? deps.reopen.whenOpen() : Promise.resolve();
  const started = await startEngine(
    store,
    (engine) => {
      const work: WorkDeps = { ...base, engine };
      const w = createWrites({
        store,
        engine,
        taskWaits: taskWaits(work),
        executor,
        review: reviewWrapper(host ? host.review(review) : review),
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
    { leaseSeconds: deps.leaseSeconds ?? 120, retry: deps.retry ?? ATTEMPT_RETRY, ...(deps.reopen ? { open: opened } : {}) },
  );
  if (!writes) throw new Error("runtime: the engine started without building its handlers");
  const work: WorkDeps = { ...base, engine: started.engine };
  const w = writes;
  const sd = sourcesDeps;
  let lastSourcesReconcile = 0;
  let lastAppsReconcile = Date.now();
  let modulesSeen: string | undefined;
  let sourcesReconciling: Promise<void> | undefined;
  const startWriters = () => {
    const scheduler = startScheduler(store, work, {
      reconcile: async () => {
        await reconcileSpend(store, deps.trueUp);
        await w.reconcileSends();
        // A module the owner switched off or on: its apps' source grants and credentials follow on this pass (its app
        // calls stopped at once); hourly as well, as a backstop.
        if (host) {
          const { rows } = await store.pool.query("select coalesce(string_agg(name || ':' || enabled, ',' order by name), '') as f from core.modules where workspace_id = $1", [host.registry.ws]);
          const seen = String(rows[0]?.f);
          if (modulesSeen === undefined) modulesSeen = seen;
          else if (seen !== modulesSeen || Date.now() - lastAppsReconcile >= SOURCES_RECONCILE_MS) {
            // Recorded only once it succeeds, so a failed pass is retried on the next one.
            const ok = await host.apps.reconcile().then(
              () => true,
              (err: unknown) => (console.error("apps: reconcile failed", err), false),
            );
            if (ok) {
              modulesSeen = seen;
              lastAppsReconcile = Date.now();
            }
          }
        }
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
    return { scheduler, consumer: startConsumer(store, work), hostApply: startHostApply(store, ports, deps.updater, { now: base.now }) };
  };
  // Held: no scheduler pass, no reconcile (it settles sends) and no subscription position moves until the reopen row exists.
  let writers: ReturnType<typeof startWriters> | undefined;
  let closing = false;
  if (deps.reopen) void opened.then(() => void (!closing && (writers = startWriters())), (err: unknown) => console.error("runtime: waiting for the reopen failed", err));
  else writers = startWriters();
  const listen = deps.board ? boardListen(deps.board.listen) : deps.http;
  const http = listen ? startHttp({ ...listen, ...(deps.reopen ? { held: () => !deps.reopen?.isOpen() } : {}) }) : undefined;
  if (http && host) mountSignin(http, host.signin, { ws: host.registry.ws, session: identity.session });
  if (http && host) {
    const ws = host.registry.ws;
    mountAppCalls(http, {
      apps: host.apps,
      ws,
      store,
      access: async (connection, tool) => {
        const { rows } = await store.pool.query("select access from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, connection, tool]);
        const a = rows[0]?.access;
        return a === "read" || a === "write" || a === "destructive" ? a : undefined;
      },
      open: (connection, tool) => {
        const list = host.registry.ownerOf(connection)?.manifest.connections?.[connection]?.tools.app;
        return list === undefined || list.includes(tool);
      },
      read: (by, call) => host.readAs(by, call, "external"),
      write: (call) => w.moduleWrite(ws, call),
      effectKey: appEffectKey,
    });
  }
  const board = http && deps.board ? startBoard(http, { store, identity, settings, view, writes, secret: deps.secret }, deps.board) : undefined;
  return {
    store,
    identity,
    engine: started.engine,
    writes,
    billing,
    settings,
    view,
    ...(host ? { modules: host } : {}),
    ...(sd ? { sources: sourcesApi(sd) } : {}),
    ...(http ? { http } : {}),
    async pass() {
      await writers?.consumer.pass();
      await writers?.scheduler.pass();
    },
    // No more claims (a drain); `close` still waits for what is running.
    pause() {
      started.pause();
    },
    async close() {
      closing = true;
      await http?.stop();
      await board?.close();
      await writers?.hostApply.close();
      await view.close();
      await writers?.consumer.close();
      await writers?.scheduler.close();
      await sourcesReconciling;
      await started.close();
      await host?.stop();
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
