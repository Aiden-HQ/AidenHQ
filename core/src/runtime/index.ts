import { availableParallelism, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { effectKey, startEngine, type Engine } from "../engine/index.ts";
import type { BoardOpts, BoardPart, OwnerUpdates } from "../board/index.ts";
import type { AppsHost, AppsPart, ExportAuthority, WorkspaceFiles } from "../apps/index.ts";
import type { CutoverPart } from "../cutover/index.ts";
import { startHttp, type Http } from "../http/index.ts";
import { createIdentity, type Identity, type KeyWrapper } from "../identity/index.ts";
import type { HostPorts } from "../loop/index.ts";
import { installLocalTools, installWebTools } from "../tool-rows/index.ts";
import { CODE, onceEvery, refuse, secretValues, taskIdentifier, WorkspaceId, type Actor, type AgentId, type AttemptRef, type Refusal, type SandboxId, type TaskId } from "../kinds/index.ts";
import { moduleRetention, appSources, appUrl, appUrls, asText, createGate, gateSecret, identityKeys, markSignedOut, readModuleSecret, mountAppCalls, mountSignin, startModuleHost, type GateDeps, type ModuleHost, type ModuleHostOpts } from "../modhost/index.ts";
import { createNotices, type Channel, type Notices } from "../notify/index.ts";
import { serialLane, singleFlight } from "../proc/index.ts";
import { authorize, authorizeAgent, billedCall, modelStep, readTotals, reconcileSpend, reserveKeyed, settle, spendMeter, settleEstimates, type BilledOpts, type GenerationLookup, type KeyedBilling, type LimitsOf, type TrueUp } from "../policy/index.ts";
import { CORE_CONNECTION, createSettings, installCoreTools, NO_MODULES, phoneDecides, reviewWrapper, seedDefault, signatureOf, startHostApply, summonsOn, startSettingsView, type Settings, type SettingsPorts, type SettingsView, type UpdaterClient } from "../settings/index.ts";
import { routineDue } from "./routine-due.ts";
import { bindSettingsHostFns, registrySettingsPorts } from "./settings-host.ts";
import { FLEET_OPERATE, fleetOps, installFleetTools, type FleetHost } from "./fleet-ops.ts";
import { bindIncidents } from "./incidents.ts";
import { installSourceReplayTools, sourceReplayOps, SOURCE_REPLAY } from "./source-replay.ts";
import { validZone } from "../schedule/index.ts";
import { isSummonReply, reactions, reactTarget, settleSummon, spawnSettle, startRouter, summonReplyTo } from "../conversation/index.ts";
import { applySchema, recordConnection, accountsHandler, connectAccount, disconnectAccount, owe, oweAccountTx, drainPasses, dueNow, pausePasses, wake, spawnAccountsSync, mountWebhooks, push, reconcileAll, reconcileScopes, replay, replayEnvelopes, resync, scopesRowsGone, sourceReader, sourcesRetention, warehouseReader, startListeners, type LoadedSource, type SourceCalls, type SourceNeeds, type SourcesDeps, type Listeners, type SignedIn, type SourceWebhook, type Vault, type Via , type Summon } from "../sources/index.ts";
import type { AgentCalls, AgentInbox, AgentRuns, CodeSession, GatewayDeps, GitCache } from "../sandbox/index.ts";
import { migrate, openStore, workspaces, type Store, type Tx } from "../store/index.ts";
import { appEffectKey, createWrites, moduleEffectKey, DEFAULT_SIGNATURE, type Executor, type ReviewHook, type SendGate, type ToolPorts, type Writes } from "../writes/index.ts";
import { attemptHandler, boxAttempt, incidentPort, resumeCapped, startConsumer, startDeliveryHealth, startScheduler, taskWaits, type AttemptBody, type IncidentPort, type AttemptCtx, type ConsumerPorts, type WorkDeps } from "../work/index.ts";
import { consumerGate, consumerPorts, reactionAllowed, syncSubscribers } from "./routing.ts";
import type { Checks, CodePart, SandboxOpts } from "../code/index.ts";
import { bindSourceHostFns, connectBuiltinSources, hostSources, loadedSource, registerSourceOps, workerSourceCalls } from "./sources.ts";
import { bindFactWaits } from "./fact-waits.ts";
import { bindOwnerWords } from "./owner-words.ts";
import { startModuleConvergence } from "./modules-live.ts";
import { seedProviders } from "./providers.ts";
import { bindBoxOps } from "./box-ops.ts";
import { moduleWaits } from "./task-waits.ts";
import { bindDeployBranches, bindReviewGate, registerCodeOps } from "./code-ops.ts";
import { linkedStateFrom, registerLinkedOps } from "./linked-state.ts";

export { seedProviders } from "./providers.ts";
export { linkedStateFrom } from "./linked-state.ts";
export type { FleetHost } from "./fleet-ops.ts";
export { hostSources, workerSourceCalls, type DeclHost } from "./sources.ts";
export { routineDue } from "./routine-due.ts";
export { consumerGate } from "./routing.ts";
export { catalogsLoaded, configuredModels, mountBusy, mountDrain, openCanaryTargets, settleCanary, startCanary } from "./canary.ts";
export { boxInventory, carryForward, fileProof, PROOF_AGENT, proofAgent, proofResults, providerConnected, proveRelease, startBoxProof, type BoxProofDeps, type BoxRoute, type Inventory, type ProofRef } from "./box-proof.ts";

// The parts built on the core's own store and billing (the agent loop): its body, reviewer and failure reply.
type LoopParts = { body: AttemptBody; review?: ReviewHook; failedReply?(tx: Tx, ref: AttemptRef): Promise<string | undefined>; agentCalls?(attempt: (ref: AttemptRef, item: string, sandbox: string) => Promise<AttemptCtx | undefined>): AgentCalls; agentInbox?: AgentInbox; agentStream?(ref: AttemptRef, delta: string): void };
type CoreDeps = {
  // A scripted body (tests), or `loop`, which builds the body and its siblings once the store exists.
  body?: AttemptBody;
  loop?(x: { store: Store; billing: Billing; host?: HostPorts; runs?: AgentRuns }): LoopParts;
  secret(name: string): string;
  /** The vault's data key wrapped under the owner's password (the kernel's vault; absent in tests that open none). */
  wrapKey?: KeyWrapper;
  now?(): Date;
  attests?(connection: string): boolean;
  leaseSeconds?: number;
  retry?: { attempts: number; baseSeconds: number };
  replyExpiryMs?: number;
  // The module host: loads modules, runs their workers and serves their tools; absent, `tools` (if any) serves them. The
  // runtime gives it the settings' secret check.
  modules?: Omit<ModuleHostOpts, "checkSecret">;
  // The kernel's HTTP listener (sign-in routes and callbacks); absent, none is started.
  http?: { port: number; hostname?: string };
  // The reopen gate: a kernel on a release that has not reopened is held, so the claim loop, the scheduler, the subscription
  // consumer and every ingress door wait for `whenOpen()`. Absent, the core is open from the start.
  reopen?: { whenOpen(): Promise<void>; isOpen(): boolean };
  // The secret the updater sends to read the sign-in callback inventory (`AIDENHQ_PROBE_KEY`); absent, that route answers nothing.
  probeKey?: string;
  // The migrations directory (default: the package's own); the lifecycle's `migrate` entry may add a test-only one.
  migrations?: URL;
  // The Board on that same listener (it brings its own listen options, so not beside `http`); absent, no Board runs.
  board?: BoardOpts;
  // Tool ports in place of the module host's (a build without it, or the recorded-task eval's replay, which serves some
  // connections from a recording); absent, the module host's, else no tools are wired.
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
  // The modules' own services the Fleet Steward's fleet_operate restarts, through the updater; absent, a restart is refused.
  fleetHost?: FleetHost;
  // The update loop the owner's Update now and Retry ask (lifecycle `startUpdates`): absent, those tools refuse `not_wired`.
  updates?: OwnerUpdates;
  // Off in a test that counts the pushes: the one-time push of the current host state at start.
  hostStartup?: boolean;
  // Off in a test world, whose cron ticks would race the ticks the test sends by hand: no module tick is posted by the scheduler.
  moduleTicks?: boolean;
  // The reply A6/P4 posts on the task after the engine's last retry (the loop's, for a chat task).
  failedReply?(tx: Tx, ref: AttemptRef): Promise<string | undefined>;
  // The install-wide spend limits and the per-task cap; absent, the settings rows, read in each reservation's
  // transaction. The provider's cost lookup for interrupted calls.
  limits?: LimitsOf;
  trueUp?: TrueUp;
  // The provider's record of a generation, to settle old calls nothing ever priced.
  generation?: GenerationLookup;
  // Kernel-composed receipts allowed as system writes, such as the summon reaction.
  systemTools?: readonly { connection?: string; tool: string }[];
  // The owner's notice transports without the module host (tests); with it, every loaded module's declared `channel`.
  notices?: { ws: WorkspaceId; channels: Channel[]; leaseMs?: number };
  // The source runner without the module host (tests): the loaded sources (their declarations are applied as schemas at
  // start) and the port that runs their ops. With the module host and no `sources`, every source a loaded module declares
  // runs on its worker. Absent both, no source runs.
  // The apps platform's deploy port (the launcher's `app` kind), its image builder and the app-facing caller address;
  // absent, the `apps.*` host functions are not registered and no app runs.
  apps?: Pick<AppsHost, "port" | "images" | "dataDir" | "toolsUrl" | "identityKeys" | "appUrl" | "jobs" | "renderImage" | "lookup" | "agentsOrgs" | "watchMs" | "onFiling"> & { runWaitMs?: number; workspace?: WorkspaceFiles };
  sources?: {
    ws: WorkspaceId;
    loaded: { module: string; connection: string; decl: unknown; listen?: boolean; webhook?: SourceWebhook; reads?: string[]; summon?: Summon; chats?: boolean }[];
    calls: SourceCalls;
    vault: Vault;
  };
  // What decides bulk-off streams (default: bulk off, every loaded module enabled, no app sources).
  sourceNeeds?: SourceNeeds;
  // Module subscriber code and `calls` lists for a build without the module host (tests, with `sources`, whose workspace
  // they serve); absent, the host's.
  consumer?: Pick<ConsumerPorts, "subscribers" | "callsOf" | "trusted" | "dbOnly">;
  // The apps gate (core/modules/apps-platform/gate), with the module host: `appOrigin` is AIDENHQ_APP_ORIGIN (each exposed
  // app's door, `{app}` in an origin; absent, no doors) and `url` the gate's visitor door the app-session relay reaches.
  appsGate?: { appOrigin?: string; doorOrigin?: string; url?: string };
  sandbox?: SandboxOpts;
  // Seconds.
  decisionExpiry?: number;
  deliveryExpiry?: number;
  // The optional subsystems, as values: a build composes only the parts it is handed (the kernel hands every one). The Board
  // and the apps need theirs; without `cutover` no carried work resumes and no legacy import runs.
  parts: { board?: BoardPart; apps?: AppsPart; cutover?: CutoverPart; code?: CodePart };
};

// One retry path: a transient model failure fails its step and the engine retries it, backing off 1 s, 2 s, 4 s, 8 s.
const ATTEMPT_RETRY = { attempts: 5, baseSeconds: 1 };
export const LEASE_SECONDS = 120;
const packagedMigrations = new URL("../../migrations/", import.meta.url);
const DAY = 86_400;
const SOURCES_RECONCILE_MS = 3_600_000;
const loadedModules: SourceNeeds = {
  async bulkIngest(tx, ws, connection) {
    const { rows } = await tx.query("select bulk_ingest from core.connections where workspace_id = $1 and name = $2", [ws, connection]);
    return rows[0]?.bulk_ingest === true;
  },
  async enabled(tx, ws) {
    const { rows } = await tx.query("select name from core.modules where workspace_id = $1 and state = 'loaded'", [ws]);
    return { features: rows.map((r) => String(r.name)), appSources: await appSources(tx, ws) };
  },
};
const unwired: Executor = { execute: async () => ({ outcome: "failed", error: "no executor is wired in this build" }) };
const escalate: ReviewHook = async () => ({ decision: "escalate", reason: "no reviewer is wired in this build" });

// Policy's paid-call paths bound to this install's store, limits and true-up.
export type Billing = KeyedBilling & { billedCall<T>(ref: AttemptRef, step: string, o: BilledOpts<T>): Promise<T> };

// The composition root: migrate as the owner, then run everything else as the app role, wiring implementations into ports.
export async function startCore(
  databaseUrl: string,
  deps: CoreDeps,
): Promise<{
  store: Store;
  identity: Identity;
  incidents: IncidentPort;
  engine: Engine;
  work: WorkDeps;
  writes: Writes;
  billing: Billing;
  settings: Settings;
  view: SettingsView;
  modules?: ModuleHost;
  /** The box gateway's deps, where computers run: the model canary sends through them. */
  gateway?: GatewayDeps;
  // A module's box op as a session's box asks it (box-ops.ts), the same function the box route calls.
  boxOp?: ReturnType<typeof bindBoxOps>;
  // An agent box's MCP calls (ADR 0024), the same port the box route serves; absent when the core runs scripted bodies.
  agentCalls?: AgentCalls | undefined;
  agentInbox?: AgentInbox | undefined;
  notices?: Notices;
  updates?: OwnerUpdates;
  http?: Http;
  sources?: SourcesApi;
  subscriptions: SubscriptionsApi;
  /** What the instance's main holds for each named local module beyond its running pin (the kernel's minute drift check). */
  pinDrift?: (ws: WorkspaceId, names: string[]) => Promise<Map<string, { from: string | null; files: string[]; removed: boolean }> | undefined>;
  sandbox?: { code: CodeSession; stop: CodePart["stopSandbox"]; pass(): Promise<void>; wake(): void; retain(): Promise<void>; checks: Checks; prebuild(): Promise<void> };
  pass(): Promise<void>;
  pause(): void;
  close(): Promise<void>;
}> {
  const owner = openStore(databaseUrl, { role: "owner" });
  try {
    await migrate(owner, deps.migrations ?? packagedMigrations);
  } finally {
    await owner.close();
  }
  if (deps.board && deps.http) throw new Error("runtime: the Board brings the listener: pass board.listen, not http");
  if (deps.board && !deps.parts.board) throw new Error("runtime: a Board needs its part (parts.board)");
  if (deps.board && !deps.modules) throw new Error("runtime: a Board runs beside the module host (modules)");
  if (deps.apps && !deps.parts.apps) throw new Error("runtime: the apps need their part (parts.apps)");
  if (deps.sandbox && !deps.parts.code) throw new Error("runtime: a sandbox needs its part (parts.code)");
  const { board: boardPart, apps: appsPart, cutover, code: kit } = deps.parts;
  if (deps.board && deps.modules && deps.board.ws !== deps.modules.ws) throw new Error("runtime: the Board and the module host serve different workspaces");
  // The module host's sign-ins return to the board's https address, when it has one.
  const boardHttps = deps.board?.origin?.startsWith("https:") ? deps.board.origin : undefined;
  const store = openStore(databaseUrl);
  const identity = createIdentity(store, deps.secret, boardHttps !== undefined, deps.wrapKey);
  // Absent an explicit port, settings read the module host started below (none: the core alone).
  let loadedHost: ModuleHost | undefined;
  const ports = deps.settings ?? (deps.modules ? registrySettingsPorts(deps.modules.ws, () => loadedHost) : NO_MODULES);
  const settings = createSettings(store, ports, deps.now ?? (() => new Date()));
  await store.tx(async (tx) => {
    await installCoreTools(tx);
    await installFleetTools(tx);
    await installSourceReplayTools(tx);
    await installLocalTools(tx);
    await installWebTools(tx);
  });
  // The code tools' rows before the modules load, so a default grant naming one (the tasks module's library_change) or a module agent's optional `code?` grant finds them on the first start.
  if (deps.sandbox && kit) {
    for (const ws of await workspaces(store)) await store.tx((tx) => kit.installCodeTools(tx, ws));
  }
  const view = await startSettingsView(store, settings.catalog);
  // Every limit check reads the kernel's one running total (ADR 0032).
  const meterNow = deps.now;
  const meter = spendMeter(store, readTotals, meterNow ? { now: () => meterNow().getTime() } : {});
  const limitsFrom = deps.limits ?? settings.limits;
  const limits = async (tx: Tx, ws: WorkspaceId) => ({ ...(await limitsFrom(tx, ws)), meter });
  const billingDeps = { store, limits, effectKey, ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) };
  const billing: Billing = {
    billedCall: (ref, step, o) => billedCall(ref, step, o, billingDeps),
    reserveKeyed: (tx, ws, o) => reserveKeyed(tx, ws, o, limits),
    settle,
  };
  const providersWs = deps.modules?.ws ?? deps.board?.ws;
  if (providersWs) await seedProviders(store, providersWs);
  const mods = deps.modules;
  const host = mods
    ? await startModuleHost(store, {
        ...(boardHttps ? { board: boardHttps } : {}),
        // Settings as saved now (a test may hand its own view); the host serves a module only its own keys.
        settings: {
          get: (module, key) => {
            // A key the catalog gives another module (a duplicate declaration) reads as this module's own default.
            const owner = settings.catalog(mods.ws).decl(key)?.module;
            if (owner !== undefined && owner !== module) return undefined;
            return asText(view.get(mods.ws, key));
          },
        },
        ...mods,
        ...(deps.reopen ? { held: () => !deps.reopen?.isOpen() } : {}),
        databaseUrl,
        admin: () => openStore(databaseUrl, { role: "owner" }),
        limits,
        mint: identity.mintCapToken,
        verify: identity.verifyCapToken,
        // Every module secret save runs the settings' check first (its declared shape, then the module's own hook).
        checkSecret: (s) => settings.checkSecret(mods.ws, s),
        // The loader writes manifest values through settings (a saved value is kept) and takes the install's timezone
        // from its saved row.
        seed: seedDefault,
        // A stored zone that no longer reads as one (saved before validation) runs as UTC rather than refusing modules.
        timezone: async () => {
          const v = (await store.pool.query("select value from core.settings where workspace_id = $1 and key = 'timezone'", [mods.ws])).rows[0]?.value;
          return typeof v === "string" && validZone(v) ? v : "UTC";
        },
      })
    : undefined;
  loadedHost = host;
  // The settings catalog knows the loaded modules' keys and conditions only now, as each call's lookup did before.
  host?.registry.resolve();
  const settling = new Set<Promise<unknown>>();
  if (host) {
    const ws = host.registry.ws;
    bindSettingsHostFns(host, settings, ws);
    // A loaded module's own setting, saved: its connections read it again. The install's timezone: its routines move.
    const failed = (err: unknown) => console.error("runtime: applying a settings change to the modules failed", err);
    // `close` waits for these before the store ends, so none outlives the pool.
    const applying = (run: Promise<unknown>) => {
      const p = run.catch(failed).finally(() => settling.delete(p));
      settling.add(p);
    };
    view.onChange((w, keys) => {
      if (w !== ws) return;
      if (keys.includes("timezone")) applying(host.timezoneChanged());
      if (keys.some((k) => host.registry.modules.has(settings.catalog(ws).decl(k)?.module ?? ""))) applying(host.settingsChanged());
    });
  }
  const sb = deps.sandbox && kit ? { ...deps.sandbox, kit } : undefined;
  // The holder tools every loaded module's `publish_scope` names, read live so an enabled or removed module counts at once.
  const holderTools = sb?.publish?.holderTools ?? (() => [...(host?.registry.modules.values() ?? [])].flatMap((m) => (m.manifest.publish_scope ? [m.manifest.publish_scope.holder_tool] : [])));
  // Without the install's publish settings (the protected repos) no PR opens, as no push lands.
  // A maintained repo's `security_prs` entry decides where security fixes open PRs; the install's list covers the rest.
  const publish = sb?.publish ? { ...sb.publish, securityPrs: sb.kit.securityPrsFrom(host, sb.publish.securityPrs) } : undefined;
  // A box's app session goes through the gate (only it reaches an app's network), opened at the box listener's port.
  const boxPort = deps.sandbox ? new URL(deps.sandbox.launcher.boxUrl).port : "";
  const appSessions =
    host && deps.modules && kit
      ? kit.boxAppSessions({ store, vault: deps.modules.vault, limits, gateSecret: () => gateSecret(deps.modules!.vault), gateUrl: deps.appsGate?.url ?? "http://gate:3130", origin: (app) => `http://${app}.app-session.localhost${boxPort ? `:${boxPort}` : ""}` })
      : undefined;
  const boxOp =
    host && deps.modules
      ? bindBoxOps(host, deps.modules.vault, store, limits, { ...(deps.apps?.jobs ? { jobs: deps.apps.jobs } : {}), ...(deps.apps?.renderImage ? { image: deps.apps.renderImage } : {}), ...(appSessions ? { appSessions } : {}) })
      : undefined;
  if (host) {
    registerCodeOps(host);
    bindReviewGate(host);
  }
  if (host && kit && deps.modules) kit.bindAppSetup(host, store, deps.modules.vault, sb?.githubApi ? { api: sb.githubApi } : {});
  if (host && kit) kit.bindCodeHostFns(host, store, host.registry.ws, publish && sb ? { ...publish, holderTools, listed: sb.scope.listed, agentsOrgs: sb.scope.agentsOrgs } : undefined);
  const git = sb ? sb.kit.gitCache(sb.dataDir, sb.codeHost) : undefined;
  // An app's code (the owner's Claude's `app/` folder): the app starter and the ci template a new app's repository is seeded with, read from the
  // applied product's modules, and an existing app's repository at its head.
  const publishScope = { agentsOrgs: sb?.scope.agentsOrgs ?? (() => []), productRepo: sb?.publish?.productRepo ?? (() => undefined), instanceRepo: sb?.publish?.instanceRepo ?? (() => undefined) };
  const appCodeApi =
    sb && git && host
      ? sb.kit.appCode({
          git,
          folders: () => [join(host.registry.modules.get("apps-platform")?.dir ?? "/nonexistent", "starter"), ...(host.registry.modules.has("ci") ? [join(host.registry.modules.get("ci")?.dir ?? "/nonexistent", "template")] : [])],
          head: async (repo) => ((await sb.codeHost.reachable(repo, { fresh: true }).catch(() => false)) ? (await git.fetch(repo)).head : undefined),
          destination: (repo, existing) => sb.kit.repoRefusal(repo, publishScope, { existing: existing === true }),
          validate: (args) => {
            const a = sb.kit.PublishArgs.safeParse(args);
            return a.success ? sb.kit.publishRefusal(a.data, publishScope) : refuse("bad_args", "pass { repo, branch, title, body, files, base | seed }");
          },
        })
      : undefined;
  const appTickets = kit?.ownerTickets();
  if (host && git && sb) sb.kit.bindRepairFn(host, git, sb.scope.listed);
  if (host && sb) sb.kit.bindCreateCheckFn(host, publish?.instanceRepo);
  if (host) registerLinkedOps(host);
  const launcher = sb ? sb.kit.launcherClient({ url: sb.launcher.url, key: sb.launcher.key }) : undefined;
  const now = deps.now ?? (() => new Date());
  // Check runs (phase 6), served to the modules that declare `checks:` (and the local code host's merges) through the host API.
  const checks: Checks | undefined =
    sb && launcher
      ? { run: (b) => sb.kit.runCheck(store, b, { now: now(), limits }), result: sb.kit.checkResult, verify: (receipt, binding) => sb.kit.verifyReceipt(deps.secret("receipt_secret"), receipt, binding), kept: (id, max) => launcher.file(id, "keep", max) }
      : undefined;
  if (host && sb && checks) {
    sb.kit.bindCheckFns(host, { store, ws: host.registry.ws, checks, codeHost: sb.codeHost, listed: sb.scope.listed, ...(git ? { git } : {}) });
    if (sb.localRepos) sb.kit.bindLocalRepoFns(host, { store, ws: host.registry.ws, changes: sb.kit.localChanges(sb.localRepos), checks, scope: sb.publish ? { ...sb.publish, holderTools, agentsOrgs: sb.scope.agentsOrgs } : undefined });
  }
  const code =
    sb && git && launcher
      ? sb.kit.codeSession({ store, codeHost: sb.codeHost, git, listed: sb.scope.listed, agentsOrgs: sb.scope.agentsOrgs, limits, launcher, boxUrl: sb.launcher.boxUrl, baseImage: sb.image, now, ...(sb.harness ? { harness: sb.harness } : {}), ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) })
      : undefined;
  // An agent's run as a Codex turn in its computer (ADR 0024), wherever the core runs a launcher.
  // An Engineer's run brings the repos its task names that sessions may reach (the instance repo too); every other run only the listed ones.
  const namedFacts = sb ? { codeHost: sb.codeHost, agentsOrgs: sb.scope.agentsOrgs, holderTools, securityPrs: publish?.securityPrs ?? (() => undefined) } : undefined;
  const named = sb && namedFacts ? { clone: { ...namedFacts, listed: sb.scope.clone ?? sb.scope.listed }, listed: { ...namedFacts, listed: sb.scope.listed } } : undefined;
  // A run log is masked against the install's own secrets, as well as the token shapes maskLog knows.
  const runSecrets = sb?.secrets ?? (deps.modules ? () => deps.modules!.vault.list().flatMap((name) => secretValues(deps.modules!.vault.get(name) ?? "")) : undefined);
  const runs = sb && launcher ? sb.kit.agentRuns({ store, limits, launcher, boxUrl: sb.launcher.boxUrl, now, ...(runSecrets ? { secrets: runSecrets } : {}), ...(named ? { named } : {}), ...(host ? { reviewModels: sb.kit.reviewModelsFrom(host, ...(sb.resolve ? [sb.resolve] : [])) } : {}), log: (msg, f) => console.error(msg, f ?? {}), ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) }) : undefined;
  const loop = deps.loop?.({ store, billing, ...(runs ? { runs } : {}), ...(host ? { host: { modules: host.loaded, skills: host.skills, guides: host.guides, declared: host.declared, fleet: consumerGate(host), linkedState: linkedStateFrom(host), ...(named && sb ? { filing: sb.kit.filingGate({ store, named: named.clone }) } : {}), ...(boardPart ? { setupGuide: boardPart.setupGuide(host, boardHttps, deps.board?.origin) } : {}) } } : {}) });
  const loopBody = loop?.body ?? deps.body;
  if (!loopBody) throw new Error("runtime: startCore needs a body or a loop");
  // An imported write's self-task runs its obligation, every other task the loop.
  const body = cutover ? cutover.importBody(store, loopBody) : loopBody;
  // A hook the caller supplies wins; otherwise the loop's own one decides.
  const review = deps.review ?? loop?.review ?? escalate;
  const failedReply = deps.failedReply ?? loop?.failedReply;
  // The `core` connection (settings changes) beside the module host's tools and the vendor executor.
  const hostTools = deps.tools ?? host?.tools;
  const push =
    sb?.publish && git && launcher
      ? sb.kit.codePush({ store, git, codeHost: sb.codeHost, launcher, facts: sb.facts ?? (host ? sb.kit.moduleFacts(host, sb.codeHost, sb.kit.shipMarkersFor(store, host.registry.ws)) : sb.kit.openPrFacts(sb.codeHost)), scope: { listed: sb.scope.listed, agentsOrgs: sb.scope.agentsOrgs, ...sb.publish, ...(publish ? { securityPrs: publish.securityPrs } : {}), holderTools }, ...(host && deps.modules ? { pin: pinLocal(store, host, settings, deps.modules.ws, sb.publish.instanceRepo, (repo) => sb.codeHost.remote(repo)) } : {}), ...(appCodeApi && appTickets ? { app: { pulls: sb.kit.githubPulls({ codeHost: sb.codeHost }), starter: appCodeApi.starter, tickets: appTickets, published: host ? sb.kit.publicationRecorder(host) : async () => undefined } } : {}) })
      : undefined;
  const noCode = { kind: "refused" as const, code: "not_wired", why: "pushes need the computers launcher and the install's publish settings" };
  // The settler's fleet operations and an agent's scope replay ride the `core` connection beside the settings tools; they act once the engine is up.
  let sourcesDeps: SourcesDeps | undefined;
  let fleetWork: WorkDeps | undefined;
  const fleet = fleetOps({
    store,
    work: () => fleetWork,
    now,
    replay: (ws, sub, position, ...rest) => replaySubscription(ws, sub, position, ...rest),
    ...(deps.fleetHost ? { host: deps.fleetHost } : {}),
    owe: async (tx, ws, source, account) => (sourcesDeps ? oweAccountTx(sourcesDeps, tx, ws, source, account) : undefined),
    sources: () => sourcesDeps,
    resync: async (ws, source, account, scope, claim) => (sourcesDeps ? resync(sourcesDeps, ws, source, account, scope, undefined, { claim }) : refuse("not_wired", "the source runner is not up yet: file it again")),
  });
  const replayTool = sourceReplayOps({ store, now, sources: () => sourcesDeps });
  const tools: ToolPorts = {
    prepare: (ref, c) =>
      c.connection === CORE_CONNECTION
        ? c.tool === FLEET_OPERATE ? fleet.ports.prepare(ref, c) : c.tool === SOURCE_REPLAY ? replayTool.ports.prepare(ref, c) : settings.tools.prepare(ref, c)
      : c.connection === CODE ? (push ? push.prepare(ref, c) : Promise.resolve(noCode))
      : hostTools ? hostTools.prepare(ref, c) : Promise.resolve({ args: c.args }),
    read: (ref, c) =>
      c.connection === CORE_CONNECTION ? settings.tools.read(ref, c)
      : c.connection === CODE ? Promise.resolve(noCode)
      : hostTools ? hostTools.read(ref, c) : Promise.resolve({ kind: "refused", code: "not_wired", why: "no module host serves reads in this build" }),
    ...(hostTools?.render ? { render: (ref, c) => (c.connection === CORE_CONNECTION || !hostTools.render ? Promise.resolve({ rendered: undefined }) : hostTools.render(ref, c)) } : {}),
  };
  const vendor = deps.executor ?? host?.executor ?? unwired;
  const coreStatus = async (w: { ws: WorkspaceId; connection: string; effectKey: string }) => {
    // Each core write is proved by its own tool's record; the settings executor answers for every other core tool.
    const fleetStatus = await fleet.executor.status(w);
    if (fleetStatus !== undefined) return fleetStatus;
    const replayStatus = await replayTool.executor.status(w);
    if (replayStatus !== undefined) return replayStatus;
    return (await settings.executor.status?.(w)) ?? "unknown";
  };
  const executor: Executor = {
    execute: (w) =>
      w.connection === CORE_CONNECTION
        ? w.tool === FLEET_OPERATE ? fleet.executor.execute(w) : w.tool === SOURCE_REPLAY ? replayTool.executor.execute(w) : settings.executor.execute(w)
      : w.connection === CODE ? (push ? push.executor.execute(w) : Promise.resolve({ outcome: "failed" as const, error: noCode.why }))
      : vendor.execute(w),
    status: (w) =>
      w.connection === CORE_CONNECTION ? coreStatus(w)
      : w.connection === CODE ? (push?.executor.status?.(w) ?? Promise.resolve("unsupported" as const))
      : (vendor.status?.(w) ?? Promise.resolve("unsupported" as const)),
  };
  const attests = host ? host.registry.attests : (deps.attests ?? (() => false));
  const origin = deps.board?.origin;
  const base = { now: deps.now ?? (() => new Date()), attests, ...(host ? { due: routineDue(host, store, host.registry.ws), waits: moduleWaits(host, (msg, f) => console.error(msg, f ?? {})) } : {}), ...(failedReply ? { failedReply } : {}), ...(origin ? { taskLink: (n: number) => `${origin}/#/t/${taskIdentifier(n)}` } : {}) };
  const sourceList = new Map<string, LoadedSource>();
  if (host) bindOwnerWords(host, { store, ws: host.registry.ws, work: base });
  const incidents = incidentPort((fn) => store.tx(fn), () => fleetWork);
  if (host) bindIncidents(host, { store, ws: host.registry.ws, run: incidents });
  if (host) registerSourceOps(host);
  // The apps gate's view of the install (its route table, who a visitor is): the deployed apps' keys and addresses come from it too.
  const gateDeps: GateDeps | undefined = host && deps.modules
    ? { store, ws: host.registry.ws, vault: deps.modules.vault, ...(appSessions ? { boxSession: appSessions.check } : {}), signin: () => deps.board?.origin ?? http?.url ?? "", ...(deps.appsGate?.appOrigin ? { appOrigin: deps.appsGate.appOrigin } : {}), ...(deps.appsGate?.doorOrigin ? { doorOrigin: deps.appsGate.doorOrigin } : {}), setting: (k) => view.get(host.registry.ws, k), session: (c) => identity.session(c) }
    : undefined;
  if (host && deps.apps && appsPart && gateDeps) {
    const db = String((await store.pool.query("select current_database() as db")).rows[0]?.db);
    const g = gateDeps;
    // App images build from source on the computers launcher, from the kernel's git cache: a trusted app from the agents orgs,
    // the synced orgs (github_orgs) or local/*, an untrusted one from any repository (legacy checkOrg).
    const ownerOf = (repo: string) => repo.split("/")[0]?.toLowerCase() ?? "";
    const buildable = (repo: string) => {
      const orgs = [...(sb?.scope.agentsOrgs() ?? []), ...[view.get(host.registry.ws, "github_orgs")].flat().filter((o): o is string => typeof o === "string")].map((o) => o.toLowerCase());
      return ownerOf(repo) === "local" || orgs.includes(ownerOf(repo));
    };
    const images = deps.apps.images ?? (sb && git ? appsPart.appImages({ ws: host.registry.ws, git, builds: appsPart.launcherBuilds({ url: sb.launcher.url, key: sb.launcher.key }), buildable, never: (repo) => repo.toLowerCase() === sb.publish?.instanceRepo()?.toLowerCase() }) : undefined);
    const ws = host.registry.ws;
    // `writes` is set once the engine starts; a deploy filed before then is refused and filed again on the next tick.
    const moduleWrite: AppsHost["moduleWrite"] = (w) => {
      const filing = writes ? writes.moduleWrite(ws, { ...w, authority: "external" }) : Promise.reject(new Error("the kernel's writes are not up yet"));
      deps.apps?.onFiling?.(filing);
      return filing;
    };
    const filed: AppsHost["filed"] = async (module, key) => ((await store.pool.query("select 1 from core.writes where workspace_id = $1 and effect_key = $2", [ws, moduleEffectKey(module, key)])).rowCount ?? 0) > 0;
    const appsHost = { identityKeys: async () => identityKeys(g.vault), appUrl: (name: string) => appUrl(g, name), appUrls: () => appUrls(g), boardOrigin: g.signin, setting: g.setting, ...deps.apps, ...(images ? { images } : {}), moduleWrite, filed, closed: () => closing, ws, store, vault: g.vault, database: db };
    const bound = appsPart.bindAppHostFns(host, appsHost);
    bindDeployBranches(host, bound.deployBranches);
    appsPart.bindPreviewHostFns(host, appsHost);
  } else if (host) {
    bindDeployBranches(host, async () => []);
  }
  const srcCfg = deps.sources ?? (host && deps.modules ? { ws: host.registry.ws, vault: deps.modules.vault, calls: workerSourceCalls(host), loaded: [] } : undefined);
  // `<module>/<source>` of each source whose declaration failed (a worker still starting): read again on a later reconcile pass.
  const declFailed = new Set<string>();
  const declRetryDue = onceEvery(30_000);
  // A cutover's unknown deliveries, settled from the system of record at start and then hourly (a vendor that was down is asked again).
  const DOUBTS_MS = 3_600_000;
  let lastDoubts = 0;
  let doubting = false;
  // A slow vendor lookup holds up nothing else and never overlaps itself.
  const estimates = singleFlight(async () => {
    const n = await settleEstimates(store, deps.generation);
    if (n) console.error(`spend: settled ${n} calls that were closed at their estimate`);
  });
  const schemaDeps = srcCfg ? { databaseUrl, admin: () => openStore(databaseUrl, { role: "owner" }), store, vault: srcCfg.vault } : undefined;
  if (host && deps.apps && appsPart && deps.modules && schemaDeps) {
    // An export file is written through the launcher into the calling attempt's own workspace; a build without one (tests,
    // or a kernel with no computers) answers that an export has nowhere to write, and source_new stays the path.
    const workspace: WorkspaceFiles | undefined = deps.apps.workspace ?? (launcher ? {
      write: (box, name, data) => launcher.workspace(box.sandbox, box.gen, name, data),
      remove: (box, name) => launcher.workspaceRemove(box.sandbox, box.gen, name),
    } : undefined);
    // A grant revoked before the write withholds the file; one revoked during the launcher call removes it and refuses the
    // result, so no cursor advances. Both checks are short transactions: no pooled connection or lock is held across the write.
    const exportAuthority: ExportAuthority = async (ref, write) => {
      const check = () => store.tx(async (tx) => authorize(tx, ref, { connection: "apps", tool: "source_export" }, await limits(tx, ref.ws)));
      const before = await check();
      if (before.kind === "refused") return { refused: before.why };
      await write();
      const after = await check();
      if (after.kind === "refused") return { refused: after.why };
      return { ok: true } as const;
    };
    appsPart.bindAppDataHostFns(host, { ws: host.registry.ws, store, vault: deps.modules.vault, port: deps.apps.port, reader: warehouseReader(schemaDeps), exportAuthority, ...(workspace ? { workspace } : {}), ...(deps.apps.runWaitMs === undefined ? {} : { runWaitMs: deps.apps.runWaitMs }) });
  }
  if (srcCfg && schemaDeps) {
    for (const l of srcCfg.loaded) {
      const decl = await applySchema(schemaDeps, srcCfg.ws, l.module, l.decl);
      const loaded = loadedSource(l.module, l, decl, l.listen ?? false);
      await recordConnection(store, srcCfg.ws, decl.name, loaded.connection);
      sourceList.set(decl.name, loaded);
    }
    if (host && !deps.sources) for (const l of await hostSources(host, schemaDeps, srcCfg.ws, undefined, declFailed)) sourceList.set(l.decl.name, l);
    // The sources' views may have changed: every app login reads exactly its declared sources' views again.
    await host?.apps.reconcile();
  }
  const channels = (): Channel[] =>
    host
      ? [...host.registry.modules.values()].flatMap((m) => Object.entries(m.manifest.connections ?? {}).flatMap(([connection, c]) => (c.channel ? [{ module: m.name, connection, tool: c.channel.send, silent: c.channel.silent === true, ...(c.channel.typing ? { typing: c.channel.typing } : {}), ...(c.channel.unpaired ? { unpaired: c.channel.unpaired } : {}), ...(c.channel.by_entry ? { byEntry: c.channel.by_entry } : {}) }] : [])))
      : (deps.notices?.channels ?? []);
  // The runner runs wherever sources can load, even with none loaded yet: a module the owner turns on live brings its own.
  const runSources = srcCfg;
  let writes: Writes | undefined;
  // The attempt as an agent box's call acts for it (ADR 0024), set once the engine builds the attempt handler.
  let forBox: ((ref: AttemptRef, item: string, sandbox: string) => Promise<AttemptCtx | undefined>) | undefined;
  for (const src of sourceList.values()) {
    if (src.summon && !reactionAllowed(host, src)) {
      console.error(`runtime: source ${src.decl.name}'s summon reaction ${String(src.summon.react)} is not a write tool of a connection of its module (a bare tool name is one of ${src.connection}); summons are off for it`);
      const { summon: _off, ...rest } = src;
      sourceList.set(src.decl.name, rest);
    }
  }
  const summonOf = (connection: string) => {
    const src = [...sourceList.values()].find((x) => x.connection === connection && x.summon);
    return src?.summon ? { src, react: src.summon.react } : undefined;
  };
  // Kernel receipts: the caller's, each source's summon reaction and every channel's notice transport, typing and
  // unpaired line.
  // The summon reactions are this start's (a module reload keeps them); the channels' are read at each write, so a
  // channel turned on live can send.
  const summonReactions = [...sourceList.values()].flatMap((x) => (x.summon ? reactions(x.summon).map((react) => reactTarget(x.connection, react)) : []));
  const startReceipts = [...(deps.systemTools ?? []), ...summonReactions];
  const kernelReceipt = (call: { connection: string; tool: string }) =>
    summonReactions.some((t) => t.connection === call.connection && t.tool === call.tool)
      ? { kind: "refused" as const, code: "tool_refuses" as const, why: `${call.connection} ${call.tool} is the kernel's acknowledgement of a summons; an agent does not call it` }
      : undefined;
  const systemTools = () => [
    ...startReceipts,
    ...channels().flatMap((c) => [c.tool, c.typing, c.unpaired].flatMap((tool) => (tool ? [{ connection: c.connection, tool }] : []))),
    // A notice into a thread that came in by another identity sends through that entry's tool (`slack:app:<id>`): the kernel
    // receipt must name it, or the system write is refused as not allowed.
    ...channels().flatMap((c) => Object.values(c.byEntry ?? {}).flatMap((ref) => {
      const dot = ref.indexOf(".");
      return dot > 0 ? [{ connection: ref.slice(0, dot), tool: ref.slice(dot + 1) }] : [{ connection: c.connection, tool: ref }];
    })),
  ];
  const summonCheck: SourceCalls["summonCheck"] = runSources ? (...a) => runSources.calls.summonCheck(...a) : async () => {
    throw new Error("no source runs in this build");
  };
  // The accounts signed in to a connection, for the sources on it; undefined when it signs nobody in.
  const signedIn: SignedIn = async (c) => (host?.credentials.signsIn(c) ? (await host.credentials.accounts(c)).map((a) => a.account) : await host?.pairedAccounts(c));
  const opened = deps.reopen ? deps.reopen.whenOpen() : Promise.resolve();
  const started = await startEngine(
    store,
    (engine) => {
      const work: WorkDeps = { ...base, engine };
      fleetWork = work;
      const w = createWrites({
        store,
        engine,
        taskWaits: taskWaits(work),
        executor,
        review: reviewWrapper(host ? host.review(review) : review),
        gate: deps.gate ?? settings.gate,
        route: settings.route,
        ports: tools,
        systemTools,
        // A summoned task's reply into its own conversation is granted by the task itself (the claim the router filed it from).
        // A summons' 👀 is the kernel's receipt only: no grant reaches it, whatever the module lists it under.
        authorize: async (tx, ref, call) => kernelReceipt(call) ?? authorize(tx, ref, call, await limits(tx, ref.ws), async (t, r, c) => {
          return isSummonReply(await summonReplyTo(t, r.ws, r.task, r.agent, summonOf, r.attempt), c);
        }),
        authorizeAgent: async (tx, ws, by, call, authority) => kernelReceipt(call) ?? authorizeAgent(tx, ws, by, call, authority, await limits(tx, ws)),
        signature: (ws) => signatureOf(view, ws, DEFAULT_SIGNATURE),
        decisionExpiry: deps.decisionExpiry ?? 7 * DAY,
        deliveryExpiry: deps.deliveryExpiry ?? DAY,
        now: base.now,
      });
      writes = w;
      const attemptDeps = {
        ...work,
        store,
        mint: identity.mintAgentToken,
        ...(deps.replyExpiryMs ? { replyExpiryMs: deps.replyExpiryMs } : {}),
        model: (a: Parameters<typeof modelStep>[1]) => modelStep(store, a, { limits, ...(deps.trueUp ? { trueUp: deps.trueUp } : {}) }),
        tool: (a: Parameters<typeof w.toolStep>[0]) => w.toolStep(a),
        replyTo: (tx: Tx, ws: WorkspaceId, task: TaskId, agent: AgentId, attempt?: string) => summonReplyTo(tx, ws, task, agent, summonOf, attempt),
      };
      const attempt = attemptHandler(attemptDeps, body);
      forBox = boxAttempt(attemptDeps);
      const summon = settleSummon({ ...work, store, summonOf, summonsOn, signature: (ws) => signatureOf(view, ws, DEFAULT_SIGNATURE), calls: { summonCheck }, systemWrite: (ws, x) => w.systemWrite(ws, x) });
      if (!runSources) return { attempt, summon };
      const s: SourcesDeps = {
        store,
        calls: runSources.calls,
        needs: deps.sourceNeeds ?? loadedModules,
        now: base.now,
        attests,
        source: (n) => sourceList.get(n),
        loaded: () => [...sourceList.values()],
        // The state a scope waits on the owner with opens that connection's Connect dialog.
        ...(origin ? { connectLink: (connection: string) => `${origin}/#/settings/connections?connect=${encodeURIComponent(connection)}` } : {}),
      };
      sourcesDeps = s;
      return { attempt, summon, accounts: accountsHandler(s, signedIn) };
    },
    { leaseSeconds: deps.leaseSeconds ?? LEASE_SECONDS, retry: deps.retry ?? ATTEMPT_RETRY, ...(deps.reopen ? { open: opened } : {}) },
  );
  if (!writes) throw new Error("runtime: the engine started without building its handlers");
  // Owner notices: the intake follows the log's `notice.owner` events and delivers each through a channel's system write.
  let notices: Notices | undefined;
  const noticeWs = host?.registry.ws ?? deps.notices?.ws;
  if (noticeWs) {
    const ws = noticeWs;
    const wr = writes;
    notices = createNotices({
      store,
      ws,
      // Every channel; up unless its connection is known and not connected now (a credential-free one, like push, is
      // connected once loaded).
      channels: async () => {
        const { rows } = await store.pool.query("select name from core.connections where workspace_id = $1 and status <> 'connected'", [ws]);
        const down = new Set(rows.map((r) => String(r.name)));
        return channels().map((c) => ({ ...c, up: !down.has(c.connection) }));
      },
      moduleOf: (connection) => [...(host?.registry.modules.values() ?? [])].find((m) => Object.hasOwn(m.manifest.connections ?? {}, connection))?.name ?? channels().find((c) => c.connection === connection)?.module,
      setting: (key) => view.get(ws, key),
      phoneDecides: (tx, call) => phoneDecides(tx, ws, call, settings.catalog(ws)),
      systemWrite: (w, call) => wr.systemWrite(w, call),
      systemResume: (w, call) => wr.systemResume(w, call),
      now: base.now,
      ...(deps.notices?.leaseMs ? { leaseMs: deps.notices.leaseMs } : {}),
    });
  }
  const work: WorkDeps = { ...base, engine: started.engine };
  if (host) bindFactWaits(host, { store, ws: host.registry.ws, work });
  const w = writes;
  const sd = sourcesDeps;
  if (sd && host && runSources) await connectBuiltinSources(host, sd, runSources.ws);
  // A slow module's proof holds up no other reconciling and never overlaps itself.
  const proving = singleFlight(() => w.proveUnknowns());
  // Vendor listings run on their own, so a slow vendor never holds up spend and send recovery.
  const sourcesDue = onceEvery(SOURCES_RECONCILE_MS);
  const sourcesReconcile = singleFlight(async () => sd && (await reconcileAll(sd)));
  const appsFollow = host ? followApps(store, host.registry.ws, () => host.apps.reconcile().then(() => (deps.apps && appsPart ? appsPart.retireApps({ ws: host.registry.ws, store, port: deps.apps.port }) : undefined))) : undefined;
  const reconciler =
    sb && launcher && git
      ? sb.kit.startReconciler(
          store,
          {
            launcher,
            engine: started.engine,
            mint: identity.mintSandboxToken,
            // The module host's skill index by default: an agent's skills reach its harness.
            skillDir:
              sb.skillDir ??
              ((ws, id) => {
                // Only the module host's own workspace: another workspace's session never gets its skill files.
                const f = host && host.registry.ws === ws ? host.skills().get(id)?.file : undefined;
                return f ? dirname(f) : undefined;
              }),
            image: sb.image,
            scanScope: async (repo) => {
              const product = sb.publish?.productRepo?.();
              if (!product) return { scanProduct: false, productRepo: false };
              return { scanProduct: sb.kit.securityPrsOpen(product, await sb.kit.securityPrsKnown(host, sb.publish?.securityPrs ?? (() => undefined))(product), sb.scope.agentsOrgs()), productRepo: product.toLowerCase() === repo.toLowerCase() };
            },
            git,
            // Empty when the vault has none: the check then ends with no receipt, said loudly.
            receiptSecret: () => {
              try {
                return deps.secret("receipt_secret");
              } catch {
                // ignore: a missing key is the empty key, which the reconciler reports
                return "";
              }
            },
            computersMax: sb.computersMax ?? ((ws) => computersMaxOf(view.get(ws, "computers_max"))),
            now,
            // Held like the scheduler: no launch, stop or settle until the reopen row exists.
            whenOpen: () => opened,
            planSignedOut: (ws, startedAt) => store.tx((tx) => markSignedOut(tx, ws, "claude", startedAt)),
            ...(deps.trueUp ? { trueUp: deps.trueUp } : {}),
            ...(sb.stallMs ? { stallMs: sb.stallMs } : {}),
          },
          { backstopMs: sb.backstopMs ?? 5000 },
        )
      : undefined;
  // The self-hosted CI runners, behind the same reopen gate: a held core never registers runners beside legacy's.
  const runners = host && launcher && sb ? sb.kit.startCiRunners({ store, host, ws: host.registry.ws, incidents, view, launcher, whenOpen: () => opened, productRepo: () => sb.publish?.productRepo?.() ?? undefined, ...(sb.githubApi ? { api: sb.githubApi } : {}) }) : undefined;
  // Repo images on their schedule, behind the same reopen gate; the computer image is every repo image's base.
  const prebuilder =
    sb && launcher && git
      ? sb.kit.startPrebuilder(store, { launcher, git, baseImage: sb.image, listed: sb.scope.listed, now, whenOpen: () => opened }, { everyMs: sb.prebuildEveryMs ?? 30 * 60_000 })
      : undefined;
  if (host) await syncSubscribers(store, host.registry.ws, host);
  // Each source connection's accounts against its sign-ins (a sign-in saved or removed while no source ran), as retried runs.
  const queueAccountSync = async (sources: LoadedSource[], tag: string) => {
    if (!host) return;
    const ws = host.registry.ws;
    await store.tx(async (tx) => {
      for (const c of new Set(sources.map((l) => l.connection))) await spawnAccountsSync(started.engine, tx, ws, c, `${tag}:${c}`);
    });
  };

  // A module the owner turned on or off: its subscriptions follow, and its sources where a source runner runs.
  // `only`: just those `<module>/<source>` (a retry of declarations that failed): the module's other sources stay as they are.
  const modulesChanged = async (changed: string[], only?: ReadonlySet<string>) => {
    if (!host) return;
    await syncSubscribers(store, host.registry.ws, host);
    if (deps.sources) return;
    if (!runSources || !schemaDeps) {
      const waiting = changed.filter((n) => Object.keys(host.registry.modules.get(n)?.manifest.sources ?? {}).length);
      if (waiting.length) console.error(`runtime: ${waiting.join(", ")} declare sources, but this kernel has no source runner (it started without a module host): they ingest from the next start`);
      return;
    }
    if (only) for (const k of only) declFailed.delete(k);
    else for (const n of changed) for (const k of declFailed) if (k.startsWith(`${n}/`)) declFailed.delete(k);
    if (!only) for (const [k, s] of sourceList) if (changed.includes(s.module)) sourceList.delete(k);
    // A summon reaction stays only where it is one of this start's kernel receipts; a new one joins at the next start.
    const added: LoadedSource[] = [];
    for (const l of await hostSources(host, schemaDeps, host.registry.ws, changed, declFailed, only)) {
      const { summon, ...rest } = l;
      // A reaction-less summon needs no receipt; a reaction must be one of this start's.
      const receipt = summon && reactionAllowed(host, l) && reactions(summon).every((react) => startReceipts.some((t) => t.connection === reactTarget(l.connection, react).connection && t.tool === reactTarget(l.connection, react).tool));
      const src = receipt ? l : rest;
      sourceList.set(l.decl.name, src);
      added.push(src);
    }
    // What start-up does for every source, for the ones just added: built-ins connect, sign-ins get their account sync.
    if (sd) {
      await connectBuiltinSources(host, sd, host.registry.ws, added);
      // A failure here fails the pass: module convergence retries the module.
      await queueAccountSync(added, `enable:${crypto.randomUUID()}`);
      for (const l of added) if (l.webhook) console.error(`sources: ${l.decl.name}'s webhook route mounts at the next start`);
    }
    // A recovered source's schema and views are now there to grant: every app login reads its declared sources again.
    if (only && added.length) await host.apps.reconcile();
  };
  const router = startRouter({
    ...work,
    store,
    summonOf,
    summonsOn,
    signature: (ws) => signatureOf(view, ws, DEFAULT_SIGNATURE),
    ...(sd ? { accountsChanged: async (tx: Tx, ws: WorkspaceId, connection: string, position: bigint, account?: string) => void (sd.loaded().some((l) => l.connection === connection) && (await spawnAccountsSync(started.engine, tx, ws, connection, position.toString(), account))) } : {}),
  });
  // The lease keeper starts a source's `listen`, which takes vendor traffic: a held kernel starts none (it opens with the writers).
  const gatedListeners = sd ? gateListeners(sd) : undefined;
  const startWriters = () => {
    gatedListeners?.open();
    // The first pass only records what the modules and apps are, before any convergence can change them.
    appsFollow?.kick();
    // Once at start, each source connection's accounts against its sign-ins (a sign-in saved or removed while no
    // kernel ran), as retried runs.
    if (sd && host) {
      const ws = host.registry.ws;
      void queueAccountSync(sd.loaded(), `start:${crypto.randomUUID()}`).catch((err: unknown) => console.error("sources: the start-up account sync could not be queued", err));
    }
    const scheduler = startScheduler(store, work, {
      ...(deps.moduleTicks === false ? { ticks: false } : {}),
      reconcile: async () => {
        await reconcileSpend(store, deps.trueUp);
        // A task refused at its cap runs again once the spend the cap counts is back under it.
        await resumeCapped(store, work, limits).catch((err: unknown) => console.error("spend: resuming tasks held at their cap failed", err));
        void estimates.run().catch((err: unknown) => console.error("spend: settling estimated calls failed", err));
        await modulesLive?.kick();
        await w.reconcileSends();
        void proving.run().catch((err: unknown) => console.error("writes: proving unknown deliveries failed", err));
        // On its own pass, so a slow vendor holds up nothing below and never overlaps itself.
        if (cutover && !doubting && Date.now() - lastDoubts >= DOUBTS_MS) {
          lastDoubts = Date.now();
          doubting = true;
          void cutover.settleDoubts({ store, writes: w, work, facts: sb ? cutover.githubDoubtFacts({ credential: async (repo) => (await sb.codeHost.as(repo, "pulls")).token }) : {} })
            .catch((err: unknown) => console.error("cutover: settling unknown deliveries failed", err))
            .finally(() => void (doubting = false));
        }
        if (declFailed.size && declRetryDue()) {
          const retry = new Set(declFailed);
          await modulesChanged([...new Set([...retry].map((k) => k.split("/")[0] ?? ""))], retry).catch((err: unknown) => {
              // Still pending: the pass that failed (a read, the account sync) is tried again as a whole.
              for (const k of retry) declFailed.add(k);
              console.error("sources: reading the failed declarations again failed", err);
            });
        }
        appsFollow?.kick();
        if (sd && !sourcesReconcile.busy && sourcesDue()) void sourcesReconcile.run().catch((err: unknown) => console.error("sources: reconcile failed", err));
      },
      ...(sd
        ? {
            due: () => dueNow(sd),
          }
        : {}),
      ...(sd || reconciler || host
        ? {
            retain: async () => {
              if (host) await moduleRetention(host, now());
              if (sd) await sourcesRetention(sd);
              if (reconciler) await reconciler.retain();
            },
          }
        : {}),
    });
    const cports = { ...consumerPorts({ ...(host ? { host } : {}), writes: () => writes, sources: () => [...sourceList.values()], tapDeps: (ws) => (writes ? { decide: writes.decide, covers: (tx, call) => phoneDecides(tx, ws, call, settings.catalog(ws)) } : undefined) }), ...(deps.consumer && deps.sources ? { ...deps.consumer, workspace: deps.sources.ws } : {}) };
    const consumer = startConsumer(store, work, { route: router.pass, ports: cports });
    const health = cports.workspace ? startDeliveryHealth(store, work, { ws: cports.workspace, gate: consumerGate(host), delivery: consumer.delivery }) : undefined;
    // Owner notices send like every other writer: only once the kernel is open.
    notices?.start();
    return { scheduler, consumer, health, hostApply: startHostApply(store, ports, deps.updater, { now: base.now, ...(deps.hostStartup === false ? { startup: false } : {}) }) };
  };
  // Behind the reopen gate with the other writers: a held kernel starts or stops no module.
  let modulesLive: Awaited<ReturnType<typeof startModuleConvergence>> | undefined;
  const startModulesLive = async () => {
    // The apps follow once the modules' sources are in place: their grants read the source schemas.
    if (host && !closing) modulesLive = await startModuleConvergence(store, host, (names) => modulesChanged(names).finally(() => appsFollow?.changed()));
  };
  // The `sources.*` host functions exist before the writers open the lease keeper, whose first pass starts each listen at once.
  const reader = runSources && schemaDeps ? sourceReader(schemaDeps) : undefined;
  const listeners = gatedListeners?.listeners;
  if (sd && runSources && listeners && reader && host) bindSourceHostFns(host, { ...sd, ws: runSources.ws, holder: listeners.holder, reader, wake: (source, account) => wake(sd, runSources.ws, source, account, listeners.holder) });
  // Held: no scheduler pass, no reconcile (it settles sends) and no subscription position moves until the reopen row exists.
  let writers: ReturnType<typeof startWriters> | undefined;
  let closing = false;
  let paused = false;
  if (deps.reopen)
    void opened.then(async () => {
      if (closing || paused) return;
      writers = startWriters();
      await startModulesLive();
    }).catch((err: unknown) => console.error("runtime: waiting for the reopen failed", err));
  else {
    writers = startWriters();
    await startModulesLive();
  }
  const listen = deps.board && boardPart ? boardPart.listen(deps.board.listen) : deps.http;
  const http = listen ? startHttp({ ...listen, ...(deps.reopen ? { held: () => !deps.reopen?.isOpen() } : {}) }) : undefined;
  const gate = http && gateDeps ? createGate(gateDeps) : undefined;
  if (http && gate) {
    gate.mount(http);
    gate.relay(http, deps.appsGate?.url ?? "http://gate:3130");
  }
  if (http && host) mountSignin(http, host.signin, { ws: host.registry.ws, session: identity.session, ...(deps.board?.origin ? { origin: deps.board.origin } : {}), ...(deps.probeKey ? { probeKey: deps.probeKey } : {}) });
  if (http && host && gate) {
    const ws = host.registry.ws;
    mountAppCalls(http, {
      apps: host.apps,
      fromGate: gate.isGate,
      ws,
      store,
      access: async (connection, tool) => {
        const { rows } = await store.pool.query("select access from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, connection, tool]);
        const a = rows[0]?.access;
        return a === "read" || a === "write" || a === "destructive" ? a : undefined;
      },
      open: (connection, tool) => {
        const list = host.registry.connection(connection)?.decl.tools.app;
        return list === undefined || list.includes(tool);
      },
      read: (by, call) => host.readAs(by, call, "external"),
      write: (call) => w.moduleWrite(ws, call),
      effectKey: appEffectKey,
    });
    if (gateDeps && appsPart) appsPart.mountAppRequests(http, { fromGate: gate.isGate, gate: gateDeps, host, work });
  }
  // Q6: one poisoned or skipped event delivered again (an agent's input, or a module handler's run). Held until the
  // reopen row exists, so nothing is delivered while the kernel is gated.
  const replaySubscription = (ws: WorkspaceId, sub: string, position: bigint, ...rest: [by: Actor, still?: (tx?: Tx) => Promise<void | Refusal>]) => (writers ? writers.consumer.replay(ws, sub, position, ...rest) : Promise.resolve(refuse("held", "the kernel is held until it reopens")));
  // The Board runs beside the module host, the sources and the notices it serves: production always has them.
  // The module host brings the sources, the notices and the apps gate with it (checked at the start).
  if (deps.board && !(http && boardPart && mods && host && sd && notices && gate)) throw new Error("runtime: the Board needs the listener, its part, the module host, the sources and the notices");
  const board = http && deps.board && boardPart && mods && host && sd && notices && gate ? await boardPart.startBoard(http, { store, identity, settings: { ...settings, limits }, view, writes, billing, work, ports, secret: deps.secret, modules: host, vault: mods.vault, notices, ...(sb && git ? { instanceBase: async () => { const repo = sb.publish?.instanceRepo(); return repo ? (await git.fetch(repo)).head : null; } } : {}), ...(appCodeApi && appTickets ? { appCode: appCodeApi, appTickets } : {}), ...(sb ? { agentsOrgs: sb.scope.agentsOrgs } : {}), ...(sb?.publish && git ? { instanceModule: async (name: string) => instanceModule(git, sb.publish?.instanceRepo(), name) } : {}), ...(sb?.publish ? { pin: pinLocal(store, host, settings, mods.ws, sb.publish.instanceRepo, (repo) => sb.codeHost.remote(repo)) } : {}), appSessions: { mint: (ws, user, app, role) => gate.appSession(ws, user, app, role) }, sources: { resync: (ws: WorkspaceId, source: string, account: string, scope: string) => resync(sd, ws, source, account, scope), scopesEmpty: (q: Tx, ws: WorkspaceId, source: string, scopes: readonly string[]) => scopesRowsGone(sd, q, ws, source, scopes), replay: replaySubscription } }, deps.updates ? { ...deps.board, updates: deps.updates } : deps.board) : undefined;
  // An agent box's MCP calls (ADR 0024), acting as the attempt that holds its work item.
  const agentCalls = loop?.agentCalls?.((ref, item, sandbox) => {
    if (!forBox) throw new Error("the engine has not started");
    return forBox(ref, item, sandbox);
  });
  // The box gateway's deps: the box routes' and the model canary's, which sends through the same path.
  const gateway = sb ? { limits, price: sb.price, ...(sb.account ? { account: sb.account } : {}), ...(sb.memory ? { memory: sb.memory } : {}), ...(sb.resolve ? { resolve: sb.resolve } : {}), openrouterKey: sb.openrouterKey, ...(sb.chatgpt ? { chatgpt: sb.chatgpt } : {}), ...(sb.claude ? { claude: sb.claude } : {}), ...(sb.classify ? { classify: sb.classify } : {}), ...(deps.trueUp ? { trueUp: deps.trueUp } : {}), ...(sb.upstream ? { upstream: sb.upstream } : {}) } : undefined;
  if (http && sb && git && reconciler && gateway) {
    const routes = sb.kit.sandboxRoutes(store, {
      launcherKey: sb.launcher.key,
      read: identity.readSandboxToken,
      codeHost: sb.codeHost,
      git,
      listed: sb.scope.listed,
      tokenRefusal: sb.kit.gitTokenGate(store, settings.autonomy),
      ...(host ? { appNeed: sb.kit.appNeed(store, host.registry.ws) } : {}),
      ...(host ? { scopeNeed: sb.kit.scopeNeed(store, host.registry.ws) } : {}),
      ...(sb.scope.clone ? { clone: sb.scope.clone } : {}),
      ...(sb.publish ? { instanceRepo: sb.publish.instanceRepo } : {}),
      tools: sb.kit.readTools(store, tools, limits),
      render: sb.kit.resultText,
      gateway,
      // A box's container ended: the sandbox reconciler looks, and a runner's slot starts its next runner.
      wake: () => {
        reconciler.wake();
        runners?.wake();
      },
      ...(boxOp ? { boxOp } : {}),
      ...(appSessions ? { appRelay: appSessions.relay } : {}),
      ...(agentCalls ? { agentCalls } : {}),
      ...(loop?.agentInbox ? { agentInbox: loop.agentInbox } : {}),
      ...(loop?.agentStream ? { agentStream: loop.agentStream } : {}),
    });
    // The listener's reopen gate answers 503 before it is open: nothing bills spend from a held kernel, and the harness retries.
    for (const r of routes) http.route(r.method, r.pattern, r.handler, { ...(r.maxBody ? { maxBody: r.maxBody } : {}), ...(r.stream ? { stream: true } : {}) });
  }
  // Last: every kernel route is registered, so a module's webhook path that one already holds turns that webhook off, never the boot.
  if (sd && runSources && listeners && reader && http) mountWebhooks(http, { ...sd, ws: runSources.ws, secret: (module, name) => readModuleSecret(runSources.vault, module, name) });
  // An install that crossed before the cutover carried `owner/profile.md` gets it at this start (once; see cutover/profile-repair.ts).
  if (cutover && sb && git && deps.modules) {
    const repo = sb.publish?.instanceRepo;
    void cutover.repairOwnerProfile({
      store,
      settings,
      ws: deps.modules.ws,
      log: (m) => console.error(`kernel: ${m}`),
      instanceProfile: async () => {
        const name = repo?.();
        if (!name) throw new Error("no instance repository is set");
        const entry = (await git.tree(name, (await git.fetch(name)).head, "owner", 1024 * 1024))?.find((e) => e.path === "profile.md");
        if (!entry) return "";
        if (!entry.bytes) throw new Error("owner/profile.md is not a readable file under 1 MiB");
        return entry.bytes.toString("utf8");
      },
    }).catch((e: unknown) => console.error("kernel: the owner profile repair failed", e));
  }
  return {
    store,
    identity,
    // Raise and resolve incidents from core producers (the updater's alerts, the CI runners): `work/incidents.ts`.
    incidents,
    // An agent box's MCP calls (ADR 0024); absent when the core runs scripted bodies.
    agentCalls,
    agentInbox: loop?.agentInbox,
    engine: started.engine,
    work,
    writes,
    billing,
    settings,
    view,
    ...(host ? { modules: host } : {}),
    ...(gateway ? { gateway: { ...gateway, store } } : {}),
    ...(boxOp ? { boxOp } : {}),
    ...(runners ? { runners } : {}),
    ...(notices ? { notices } : {}),
    ...(deps.updates ? { updates: deps.updates } : {}),
    ...(sd && listeners ? { sources: sourcesApi(sd, listeners, started.engine) } : {}),
    ...(http ? { http } : {}),
    ...(code && reconciler && sb
      ? {
          sandbox: {
            code,
            stop: sb.kit.stopSandbox,
            pass: reconciler.pass,
            wake: reconciler.wake,
            retain: reconciler.retain,
            prebuild: async () => await prebuilder?.pass(),
            checks: checks ?? { run: (b) => sb.kit.runCheck(store, b, { now: now(), limits }), result: sb.kit.checkResult, verify: (receipt, binding) => sb.kit.verifyReceipt(deps.secret("receipt_secret"), receipt, binding), kept: async () => undefined },
          },
        }
      : {}),
    ...(sb && git
      ? {
          pinDrift: async (w: WorkspaceId, names: string[]) => {
            const repo = sb.publish?.instanceRepo();
            if (!repo) return undefined;
            const { head } = await git.fetch(repo);
            const out = new Map<string, { from: string | null; files: string[]; removed: boolean }>();
            // One module's pin that can't be read (a rewritten history) is left out, so the rest are still checked.
            for (const name of names) {
              const c = await sb.kit.pinChange({ store, git }, { ws: w, repo, name, to: head, max: 0 }).catch((err: unknown) => console.error(`kernel: the pin of the local module ${name} could not be compared with main`, err));
              if (c) out.set(name, { from: c.from, files: c.files, removed: !(await git.tree(repo, head, `modules/${name}`, 0)) });
            }
            return out;
          },
        }
      : {}),
    subscriptions: {
      replay: replaySubscription,
      // One look at every module's delivery (the minute check), now.
      health: async () => await writers?.health?.check(),
    },
    async pass() {
      await writers?.consumer.pass();
      await writers?.scheduler.pass();
    },
    // No more starts (a drain): claims, source passes, the consumer and the scheduler. `close` still waits for what is running.
    pause() {
      paused = true;
      started.pause();
      if (sourcesDeps) pausePasses(sourcesDeps);
      for (const w of [writers?.consumer, writers?.scheduler]) void w?.close().catch((err: unknown) => console.error("runtime: pausing a writer failed", err));
      void appsFollow?.close();
    },
    async close() {
      closing = true;
      // A stage slower than a second names itself while it is still running, and again with its time when it ends: the SIGTERM
      // drain may give up on it first.
      const stage = async (name: string, run: () => Promise<unknown> | undefined) => {
        const began = performance.now();
        const slow = setTimeout(() => console.warn(JSON.stringify({ msg: "close stage still running", stage: name, ms: 1000 })), 1000);
        try {
          await run();
        } finally {
          clearTimeout(slow);
        }
        const ms = Math.round(performance.now() - began);
        if (ms >= 1000) console.warn(JSON.stringify({ msg: "close stage", stage: name, ms }));
      };
      await stage("http", () => http?.stop());
      await stage("listeners", () => listeners?.stop());
      await stage("board", () => board?.close());
      await stage("prebuilder", () => prebuilder?.close());
      await stage("reconciler", () => reconciler?.close());
      await stage("runners", () => runners?.close());
      await stage("host apply", () => writers?.hostApply.close());
      await stage("view", () => view.close());
      await stage("delivery health", () => writers?.health?.close());
      await stage("consumer", () => writers?.consumer.close());
      await stage("scheduler", () => writers?.scheduler.close());
      await stage("source passes", () => (sourcesDeps ? drainPasses(sourcesDeps) : undefined));
      await stage("settling", () => Promise.all(settling));
      await stage("sources reconciling", () => sourcesReconcile.idle());
      await stage("estimates", () => estimates.idle());
      await stage("proving", () => proving.idle());
      await stage("apps reconcile", () => appsFollow?.close());
      await stage("work claims", () => started.close());
      await stage("notices", () => notices?.stop());
      await stage("modules live", () => modulesLive?.close());
      await stage("module host", () => host?.stop());
      await stage("reader", () => reader?.close());
      await store.close();
    },
  };
}

type SubscriptionsApi = { replay(ws: WorkspaceId, sub: string, position: bigint, ...rest: [by: Actor, still?: (tx?: Tx) => Promise<void | Refusal>]): Promise<void | Refusal>; health(): Promise<void> };

// The source runner's entries for connection lifecycle and the owner's resync (phase 5's Board and 3a's sign-ins call
// these).
type SourcesApi = ReturnType<typeof sourcesApi>;
/** The listener lease keeper, created now but started by `open()`: the same handle serves before and after (its holder is fixed). */
function gateListeners(sd: SourcesDeps): { listeners: Listeners; open(): void } {
  const holder = crypto.randomUUID();
  let live: Listeners | undefined;
  return {
    listeners: { holder, pass: async () => void (await live?.pass()), stop: async () => void (await live?.stop()) },
    open() {
      live ??= startListeners(sd, { holder });
    },
  };
}

function sourcesApi(d: SourcesDeps, listeners: Listeners, engine: Engine) {
  return {
    connect: (ws: WorkspaceId, source: string, account: string) => connectAccount(d, ws, source, account),
    disconnect: (ws: WorkspaceId, source: string, account: string) => disconnectAccount(d, ws, source, account),
    reconcile: (ws: WorkspaceId, source: string, account: string) => reconcileScopes(d, ws, source, account),
    resync: (ws: WorkspaceId, source: string, account: string, scope: string, o?: { claim?: (tx: Tx) => Promise<void | Refusal> }) => resync(d, ws, source, account, scope, undefined, o),
    replayScope: (ws: WorkspaceId, source: string, account: string, scope: string, from: string) => replay(d, ws, source, account, scope, from),
    gap: (ws: WorkspaceId, source: string, account: string, scopes: string[] | undefined, from?: Date) => owe(d, ws, source, account, scopes, from ? { from } : {}),
    due: () => dueNow(d),
    // A doorbell's ring for an account (what `sources.wake` does for the listen holding its lease).
    wake: (ws: WorkspaceId, source: string, account: string) => wake(d, ws, source, account, listeners.holder),
    spawnSettle: (tx: Tx, ws: WorkspaceId, claim: string) => spawnSettle(engine, tx, ws, claim),
    // The lease keeper's pass, and its holder id (a listen push carries it).
    keep: () => listeners.pass(),
    holder: listeners.holder,
    push: (ws: WorkspaceId, key: { source: string; account?: string }, envelope: unknown, o: { via: Via; holder?: string }) => push(d, ws, key, envelope, o),
    replay: (ws: WorkspaceId, source: string, account: string, envelopes: unknown[]) => replayEnvelopes(d, ws, { source, account }, envelopes),
  };
}

/** A local module's files at the instance repository's main, and that commit: what `build_kit` hands down, and the base its proposal names. */
export async function instanceModule(git: GitCache, repo: string | undefined, name: string): Promise<{ base: string; files: { path: string; mode?: string; data?: Buffer }[] } | Refusal> {
  if (!repo) return refuse("no_instance_repo", "this install has no instance repository");
  const { head } = await git.fetch(repo);
  // The listing's own byte bound is the folder's (24 MiB): what a download leaves out (build output) is dropped after, so it never counts.
  const tree = await git.tree(repo, head, `modules/${name}`, 24 * 1024 * 1024);
  if (!tree) return refuse("no_module", `the instance repository has no local module ${name}`);
  // A regular file carries its bytes; any other entry (a symlink or submodule, no size) is kept with its mode, so the download
  // refuses it rather than leaving it out (the proposal would delete it).
  return { base: head, files: tree.map((e) => ({ path: e.path, mode: e.mode, ...(e.bytes ? { data: e.bytes } : {}) })) };
}

/**
 * A module the owner switched off or on: its apps' source grants and credentials follow (their app calls stopped at once).
 * `changed`, once the modules converged and their sources are in place, reconciles at once; `kick`, the minute pass, only when
 * the modules or apps differ from the last pass (a change no convergence made), or hourly as a backstop. The first kicked pass
 * records what it finds. A failed pass is tried again at the next kick.
 */
function followApps(store: Store, ws: WorkspaceId, reconcile: () => Promise<unknown>) {
  let seen: string | undefined;
  let at = Date.now();
  let owed = false;
  const pass = async (forced: boolean) => {
    const { rows } = await store.pool.query(
      `select coalesce((select string_agg(name || ':' || enabled, ',' order by name) from core.modules where workspace_id = $1), '')
         || '|' || coalesce((select string_agg(name || ':' || enabled, ',' order by name) from core.apps where workspace_id = $1), '') as f`,
      [ws],
    );
    const now = String(rows[0]?.f);
    if (seen === undefined && !forced) seen = now;
    else if (forced || now !== seen || Date.now() - at >= SOURCES_RECONCILE_MS) {
      await reconcile();
      seen = now;
      at = Date.now();
    }
  };
  const lane = serialLane("apps: reconcile", async () => {
    const forced = owed;
    owed = false;
    await pass(forced).catch((err: unknown) => {
      owed ||= forced;
      throw err;
    });
    return false;
  });
  return {
    kick: () => void lane.kick(),
    changed() {
      owed = true;
      void lane.kick();
    },
    close: lane.close,
  };
}

/** Puts the local module `name` at the instance-repository commit `sha`: its pinned source is saved as the owner's own settings save, once the reviewed change that made the commit has landed. */
function pinLocal(store: Store, host: ModuleHost, settings: Settings, ws: WorkspaceId, repoOf: () => string | undefined, remote: (repo: string) => string) {
  return async (name: string, sha: string, current?: () => Promise<boolean>): Promise<string | undefined> => {
    const repo = repoOf();
    if (!repo) return "this install has no instance repository";
    const got = await host.localDigest(name, sha, remote(repo));
    if ("refused" in got) return got.refused;
    // An explicit disable stays: the pin only moves the source. A module never installed is made, on.
    const had = (await store.pool.query("select enabled from core.modules where workspace_id = $1 and name = $2", [ws, name])).rows[0];
    if (!had) await store.pool.query("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'local', $3, 'refused', 'pinned: loading') on conflict do nothing", [ws, name, got.digest]);
    const subject = { kind: "module" as const, module: name };
    const [cur] = await settings.read(ws, [subject]);
    // The caller's check holds after the revision was read: a pin moved meanwhile keeps its commit, and says so (a pin landing
    // after this read moves the revision, and the save below then conflicts).
    if (current && !(await current())) return "the module was pinned at another commit meanwhile";
    const on = had ? had.enabled === true : true;
    const saved = await settings.save(ws, { changes: [{ subject, value: { on, source: { repo, path: `modules/${name}`, sha, digest: got.digest } }, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "import" });
    return "why" in saved ? saved.why : undefined;
  };
}

/** `computers_max` as set, else the smaller of the host's memory in GB divided by 1.5 and its usable vCPUs, within 4 to 64 (the setting's documented default). */
export function computersMaxOf(v: unknown, ramBytes = totalmem(), parallelism = availableParallelism()): number {
  if (typeof v === "number" && Number.isInteger(v) && v >= 1) return Math.min(64, v);
  return Math.max(4, Math.min(64, Math.floor(ramBytes / 1024 ** 3 / 1.5), parallelism));
}
