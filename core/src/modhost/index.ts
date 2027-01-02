import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { read as readEvents, recordNotice, type OwnerNotice } from "../events/index.ts";
import { notifyBrake } from "../notify/index.ts";
import type { AttemptRef, Authority, Refusal, WorkspaceId } from "../kinds/index.ts";
import { authorize, authorizeAgent, holds, type LimitsOf } from "../policy/index.ts";
import { lockDeclarations, type Store } from "../store/index.ts";
import type { Executor, ReviewHook, ToolPorts, ToolResult } from "../writes/index.ts";
import { addedConnections, type Added } from "./added.ts";
import { ADDED_MODULE } from "./module.ts";
import { appsAccess, type Apps } from "./apps.ts";
import type { AppMints } from "./app-account.ts";
import { credentialStore, type CredentialStore } from "./credentials.ts";
import { createExecutor } from "./executor.ts";
import { hostFns, ownSourceRead, localComputeRead } from "./host-api.ts";
import type { Credentials } from "./outbound.ts";
import { createMcp } from "./mcp.ts";
import { modDb, type Vault } from "./moddb.ts";
import { netPolicy, type NetPolicy } from "./netpolicy.ts";
import { readOrganisations, sharedApp, type OrgEntry } from "./organisations.ts";
import { catalogue, type Facts } from "./suggest.ts";
import { loadSkills, type SkillIndex } from "./skills.ts";
import { rezoneRoutines, seedAgentRules, syncTeams, uncoveredRequiredConnection, type DeclOpts, type Seed } from "./declarations.ts";
import { claimPass } from "./claims.ts";
import type { Manifest, Tier } from "@aidenhq/core-sdk";
import { effectiveAccess, type Access } from "./access.ts";
import { consentOf, type Consent } from "./consent.ts";
import { codeRefused, dropUndeclared, KERNEL_DIGEST, publishOrder, readCandidate, readModules, readNamed, refuseModule, publishModule, registryOf, retractModules, seedKernelModule, settleDeclarations, settleServices, type Bundles, type LoadedModule, type ModuleDirs, type PinnedDir, type Registry, type SettingsView } from "./registry.ts";
import { dropParked } from "../work/index.ts";
import { fetchLocal, marketplacesOf, pinnedRoots, savedMarketplaces, type FetchOpts, type InstanceAt, type Marketplace } from "./fetch.ts";
import type { AdapterPairing } from "./adapter-client.ts";
import type { Listed } from "./tool-list.ts";
import { detectSandbox, devSandbox, type Sandbox } from "./sandbox.ts";
import { defaultServiceUrl, ownServiceUrl, serviceCredentials, serviceFns, type ServiceCredential } from "./services.ts";
import { serialQueue } from "./serial.ts";
import { answerFns } from "./answers.ts";
import { findFns } from "./finds.ts";
import { stagedFns } from "./staged.ts";
export { CHECK_INPUT_MAX } from "./staged.ts";
export { moduleRetention } from "./retention.ts";
export { currentManifest, migrate } from "./api3/index.ts";
import { accountIdentityFns } from "./account-identity.ts";
import { ownerCode, pairingFns, type Pairing } from "./owner-code.ts";
import { signins, type Signin } from "./signin.ts";
import { shareFns, type MarketplaceHeads, type RepoTrees } from "./share.ts";
import { moduleSecrets, type ModuleSecrets, type SecretCheck } from "./module-secrets.ts";
export { moduleSecretName, pasteableSecrets, readModuleSecret } from "./module-secrets.ts";
import { clearHangProblem, markHangProblem, recordApp, reportStatus } from "./status.ts";
import { createToolHost } from "./tools.ts";
import { HostRefused, opNamespaces, OWNER_CALL, startWorkers, type CallBy, type HostFn, type LiveCall, type Workers } from "./workers.ts";
import { AgentId, errText, log } from "../kinds/index.ts";

export { adapterClient, adapterKeys, type AdapterAt } from "./adapter-client.ts";
export { ADDED_MODULE } from "./module.ts";
export { type Added } from "./added.ts";
export { appSources, mountAppCalls } from "./apps.ts";
export { accessView, knownRoles, log as logRole, setRole } from "./app-roles.ts";
export { canaryApp, checkTestSession, endTestSession, mintTestSession, TestUser } from "./test-sessions.ts";
export { AppIdentity, MyApps, appPasses, appsKeyId, appUrl, appUrls, createGate, doorService, gateSecret, identityKeys, whoIs, GATE_HEADER, PASS_DOOR, type AppPasses, type GateDeps } from "./gate.ts";
export { keyId } from "./app-identity.ts";
export { createExecutor } from "./executor.ts";
export type { AppMint, AppMints } from "./app-account.ts";
export { checkPlan } from "./plan-check.ts";
export { Plan, Rendered } from "./plan-check.ts"; // test seam: core flow tests check the plan and stored rendered schemas directly
export type { Vault } from "./moddb.ts";
export { MASTER_KEY_FILE, openVault, readMasterKey, rewrapServer, secretPath, type DbVault } from "./vault.ts";
export { openServerWrap, openWrapsFile, parseWrapsFile, serverWrap, Wrap, type WrapsFile } from "./keywrap.ts";
export { netPolicy, type NetPolicy } from "./netpolicy.ts";
export { createMcp } from "./mcp.ts"; // test seam: a write's 401, a caller's end and a deadline at the MCP client itself
export { KIT_KINDS, kitFiles } from "./kits.ts";
export { ownerAction } from "./setup.ts";
export { readsOf, syncTeams } from "./declarations.ts";
export { checkLocalModules } from "./check-local.ts";
export { type LoadedModule, type Registry, type SettingsView } from "./registry.ts";
export { TIER } from "./module.ts";
export { redirectOf, resolveRoute, signinOrigin } from "./route.ts";
import { authOf } from "./connection.ts";
export { authOf, resolveConnections, signingSecret } from "./connection.ts";
export { channelReceipts, KERNEL_DIGEST, notReadOnly, reservedNameClaim, seedKernelModule } from "./registry.ts";
export type { Access } from "./access.ts";
export { About } from "./about.ts";
export { bringsOf, consentOf } from "./consent.ts";
export { AGENT_KEY, browse, NOT_LOADED_YET, settleUnsplitCaches, fetchListed, fetchPinned, listedAt, placeLocal, marketplacesOf, resolveRef, sameRepo, savedMarketplaces, type FetchOpts, type Marketplace } from "./fetch.ts";
export { READ_MAX } from "./share.ts";
export { bwrapSandbox, detectSandbox, isolatedRunner } from "./sandbox.ts";
export { devSandbox } from "./sandbox.ts"; // test seam: a flow test builds a local module worker without bwrap
export { declaresOwnerGranted, suggestions, type Facts } from "./suggest.ts";
export { asEnv, connectedValue, inUse, moduleServices, onDemandServices, ownServiceUrl, type OnDemand, SERVICE_CORE_SETTINGS, serviceSettings } from "./services.ts";
export { mountSignin, probeAuthorized, RECHECK_MS, type Signin } from "./signin.ts";
export { type Pairing } from "./owner-code.ts";
export { markSignedOut, OUTAGE_NOTICE_MS, recordApp, reportNeed, reportStatus, statusWriter, STATUS_COLS, StatusAccount, StatusRow, type Status } from "./status.ts";
export { reportHealth } from "./status.ts"; // test seam: a flow test reports a vendor answer while a module is hung
export { loadSkills, type SkillIndex } from "./skills.ts";
export { HostRefused, type InvokeResult, type LiveCall } from "./workers.ts";

export type ModuleHostOpts = {
  ws: WorkspaceId;
  dirs: ModuleDirs;
  runDir: string;
  // Where module bundles are cached (default `<runDir>/bundles`). Each bundle is keyed by its content and written by rename, so
  // several hosts may share one folder (the tests do: a module is bundled once per run, not once per world).
  bundleDir?: string;
  vault: Vault;
  // Defaults: the platform's sandbox, the kernel's credential store, the public-internet net policy.
  sandbox?: Sandbox | { unavailable: string };
  credentials?: Credentials;
  // The install's Apps (the kernel's mints: the code host's own, and the checker's): a connection that declares `app` writes and reads as its identity's App where it covers the target.
  mints?: AppMints;
  // The repos whose writes go out as the owner's own sign-in, unsigned, on a connection that declares `app` (github-identity.md).
  ownerRepos?: () => string[];
  // The board's https address, if it has one: where a sign-in's vendor may return (route.ts).
  board?: string;
  net?: NetPolicy;
  // How long a device sign-in waits between asks of the vendor, given the interval the vendor named (milliseconds; default that interval).
  deviceWaitMs?(interval: number): number;
  // While the kernel is held (a cutover or an upgrade before its commit point), no sign-in is refreshed: a vendor that rotates
  // its refresh token would sign out the install that still owns it.
  held?: () => boolean;
  livenessMs?: number;
  // The foreign-runtime adapters' client (Task 8); absent, adapter writes fail before anything is sent.
  adapter?: Executor & {
    account?(connection: string): Promise<string | undefined>;
    read?(connection: string, tool: string, args: unknown, timeoutMs?: number): Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;
    list?(connection: string, timeoutMs?: number): Promise<Listed[] | undefined>;
    pair?: AdapterPairing;
  };
  // The instance's own rules per agent key (its `agents/<key>.md`): the seed for `core.agents.rules`; undefined leaves
  // existing rules untouched, `{}` seeds null for every key, and a key mapped to undefined keeps its stored rule. Read
  // again for every publish pass and on an instance-repository change, never kept for the host's lifetime.
  instance?: () => Promise<{ agentRules: Record<string, string | undefined> } | undefined>;
  // Where pinned modules are fetched to (`data/modules`) and how: each enabled module with a saved source loads from its
  // pin, or is refused, never from an unpinned folder of the same name. Absent, saved pins are not resolved here.
  pins?: { root: string; fetch: FetchOpts; instance?: InstanceAt };
  now?(): Date;
  // Where the kernel reaches a module's own service; default its container on the module's network (phase 7 joins it).
  serviceUrl?(module: string, service: string, port: number): string;
  // A module's setting as the install holds it now (a connection's `${settings.x}` address or header is read through it
  // on every call); default: the manifest's declared default. `settingsChanged()` follows a change.
  settings?: SettingsView;
  // The instance repo read at a commit (the git cache), for the library's share export; absent, nothing is shared.
  repos?: RepoTrees;
  // Marketplace heads for advisories (phase 5's pinned fetch binds it); absent, every marketplace reads as unread.
  marketplaces?: MarketplaceHeads;
  // The settings' check of a pasted or cleared module secret, run before every save of one.
  checkSecret: SecretCheck;
};
export type ModuleHost = {
  registry: Registry;
  // Where the kernel reaches a module's service.
  serviceUrl(module: string, service: string, port: number): string;
  // The modules loaded now (their core.modules rows in state 'loaded'), sorted: the context's `modules()` port.
  loaded(): string[];
  // Every loaded module's skills, whatever its tier: the context's `skills()` port.
  skills(): SkillIndex;
  // Each connection's `guide` (when to use it), by connection name: the context's `guides()` port.
  guides(): ReadonlyMap<string, string>;
  // The tools each agent's manifest grants one by one (`<connection>.<tool>`, by agent key): the context's `declared()` port.
  declared(): ReadonlyMap<string, ReadonlySet<string>>;
  // Publishes one module revision's rows (the loader's entry on `module.changed`) against the loaded modules.
  publish(m: LoadedModule): Promise<{ ok: true } | { refused: string }>;
  // Converges the running modules on their rows after a `module` revision: the modules it started or stopped, and
  // whether any failed and waits to be tried again.
  converge(): Promise<{ changed: string[]; retry: boolean }>;
  // One row of a view in a module's own schema (the Board's teammate card reads an app's state this way), as the module's own role:
  // `state` and `detail` where its `agent` is the key; undefined when it has no row, or the view is not readable.
  agentStatus(module: string, view: string, agent: string): Promise<{ state: string; detail: string } | undefined>;
  // One read statement in a loaded module's own schema as its runtime role (the detector's worklist count); a module not loaded has no rows.
  ownRows(module: string, sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  workers: Workers;
  // The sandbox module code runs in, with the bwrap form its probe chose, or why none could start.
  sandbox: string;
  tools: ToolPorts;
  // The one signed write executor for this workspace's connections.
  executor: Executor;
  // Every connection's tool list into the catalog (tools/list and the workers' hook:tools), with the drift rule.
  refresh(o?: { live?: boolean; module?: string; connection?: string }): Promise<void>;
  // The digest a local module's folder has at `sha` of the instance repository (fetched into the pin store) and where it
  // was placed, for its pinned source.
  localDigest(name: string, sha: string, url: string): Promise<{ digest: string; dir: string } | { refused: string }>;
  // Validates the local module fetched at `dir` as the loader reads it (its pin's sibling `rules/` its rules) and, when it
  // would load, calls `save` to record the pin and converges it before releasing the admission turn, so competing pins
  // cannot pass against the same old registry. Answers why the pin was refused, or `save`'s refusal.
  pinLocal(dir: string, save: () => Promise<string | undefined>): Promise<string | undefined>;
  // A module's setting changed: sessions to the old address end and every tool list is asked for again.
  settingsChanged(): Promise<void>;
  // The install's timezone changed: the routines that run in it move to it.
  timezoneChanged(): Promise<void>;
  // What a module's tree would hand out here, read as `tier` (third-party for a marketplace candidate or a share): its
  // install run and rolled back (access.ts). Only the install, update and share dialogs ask; never a list or a page read.
  consent(dir: string, tier: Tier, /** Given what it requires, the modules one save turns on with it. */ alsoOn?: (requires: string[]) => string[]): Promise<{ consent: Consent; access: Access; manifest: Manifest } | { refused: string } | { busy: string }>;
  credentials: CredentialStore;
  // The modules' pasted secrets: the owner's checked saves, an organisation's shared values, which are set (never a value).
  secrets: ModuleSecrets;
  signin: Signin;
  // The owner's own connections (an MCP server or an HTTP API), served as one kernel-owned module.
  added: Added;
  // The organisations catalogue (`organisations.json` beside the official modules) as the loaded modules resolve it.
  organisations(): OrgEntry[];
  // The official catalogue's manifests (the folder the product ships), read once: what the Library's suggestions choose from.
  catalogue(): Facts[];
  // The bearer of a module's service declared with `credential` (services.ts): for the kernel's own requests to it only.
  serviceCredential: ServiceCredential;
  // The account an adapter connection is linked as, which its sources follow: `[account]` while linked, `[]` once unlinked, undefined
  // when the connection is not an adapter's or its state is unknown (a failing health read changes nothing).
  pairedAccounts(connection: string): Promise<string[] | undefined>;
  // Code pairing: the owner's identity on an attesting connection (owner-code.ts).
  pairing: Pairing;
  // The runtime's review hook, with each destructive tool's declared `review` applied first.
  review(inner: ReviewHook): ReviewHook;
  registerHostFn(name: string, args: z.ZodType, run: (call: LiveCall, args: unknown) => Promise<unknown>, declared: HostFn["declared"], db?: HostFn["db"]): void;
  registerOpNamespace(prefix: string, rest: z.ZodType): void;
  // The apps modules declare: their logins, source grants and caller credentials (apps.ts).
  apps: Apps;
  // A read as one module's agent outside any attempt, through its grants (a module's `calls.as`, an app's owner).
  readAs(by: CallBy, c: { connection: string; tool: string; args: unknown }, authority: Authority): Promise<ToolResult | Refusal>;
  // The owner's own read outside any attempt (a module page's read tool), through the tool host's read path.
  // `o.timeoutMs` bounds the read, cutting it off at the deadline.
  readOwner(c: { connection: string; tool: string; args: unknown }, o?: { timeoutMs?: number }): Promise<ToolResult>;
  stop(): Promise<void>;
};

const HUNG_KILLS = 3;
const SDK = new URL("../../sdk/src/", import.meta.url);

// The SDK and the worker's main file, built once per start: every module bundle resolves the SDK to this file.
async function buildLib(runDir: string): Promise<{ lib: string; sdk: string }> {
  const lib = join(runDir, "lib");
  mkdirSync(lib, { recursive: true });
  for (const [entry, out] of [["index.ts", "sdk.js"], ["main.ts", "main.js"]] as const) {
    const r = await Bun.build({ entrypoints: [new URL(entry, SDK).pathname], target: "bun", format: "esm" });
    const file = r.outputs[0];
    if (!r.success || !file) throw new Error(`modhost: building the SDK's ${entry} failed: ${r.logs.map((l) => l.message).join("; ")}`);
    await Bun.write(join(lib, out), file);
  }
  return { lib, sdk: join(lib, "sdk.js") };
}

// The board's https address: an http one would hand an https-only vendor a plain callback, so it is refused.
function httpsBoard(board: string): URL {
  const u = new URL(board);
  if (u.protocol !== "https:") throw new Error(`modhost: the board address ${u.origin} is not https; leave it unset where the board has no https address`);
  return u;
}

// `seed`: settings' `seedDefault`, the loader's one way to write a value the owner may change (a saved one is kept).
// `timezone`: the install's saved timezone, read at start and again on each settings change.
type HostWiring = { databaseUrl: string; admin(): Store; limits: LimitsOf; mint(worker: string, gen: number): string; verify(token: string): { worker: string; gen: number } | undefined; seed: Seed; timezone(): Promise<string> };

/** A setting as connection text (an address, a header): a string as is, a number or a boolean written out, else none. */
export const asText = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);

export async function startModuleHost(store: Store, o: ModuleHostOpts & HostWiring): Promise<ModuleHost> {
  mkdirSync(o.runDir, { recursive: true, mode: 0o700 });
  const sandbox = o.sandbox ?? (() => {
    const s = detectSandbox();
    return "sandbox" in s ? s.sandbox : s;
  })();
  const { lib, sdk } = await buildLib(o.runDir);
  const db = modDb({ databaseUrl: o.databaseUrl, admin: o.admin, store, ws: o.ws, vault: o.vault });
  const apps = appsAccess({ store, admin: o.admin, ws: o.ws, vault: o.vault });
  // The install's timezone as saved now: routines that name none (or `${settings.timezone}`) run in it.
  // The instance's agent rules: read again for every declarations pass and when the instance repository changes or an
  // agent's rules are reset, so a republish or a Reset never seeds from a snapshot taken at startup.
  const readInstance = async (): Promise<DeclOpts["instance"]> => {
    if (!o.instance) return undefined;
    try {
      return await o.instance();
    } catch (err) {
      log("error", "modhost", "the instance repository's agent rules could not be read: stored rules are kept", err);
      return undefined;
    }
  };
  const decl: DeclOpts = { seed: o.seed, timezone: await o.timezone(), now: o.now ?? (() => new Date()) };
  const refreshInstance = async () => {
    const next = await readInstance();
    if (next === undefined) delete decl.instance;
    else decl.instance = next;
  };
  // A module's own setting only: as saved (`o.settings`), else its declared default.
  const settingOf = (m: LoadedModule, key: string): string | undefined => {
    const d = m.manifest.settings?.[key];
    if (!d) return undefined;
    return o.settings?.get(m.name, key) ?? asText(d.default);
  };
  const declaredSetting: SettingsView = {
    get(module, key) {
      const m = modules?.get(module);
      return m && settingOf(m, key);
    },
  };
  let modules: Map<string, LoadedModule> | undefined;
  // A destructive tool's `review: ${settings.x}` as the owner's setting reads now: owner or on (a "needs the owner" switch)
  // is the owner's, none goes unreviewed, ai or off the AI reviewer's. Undefined for a fixed review (the tool row holds it)
  // or a value it can't read, which keeps the row's strictest.
  const liveReview = (connection: string, tool: string): "ai" | "owner" | "none" | undefined => {
    for (const m of modules?.values() ?? []) {
      const declared = m.manifest.connections?.[connection]?.tools.review?.[tool];
      const key = declared === undefined ? undefined : /^\$\{settings\.([A-Za-z0-9_.-]+)\}$/.exec(declared)?.[1];
      if (!key) continue;
      const v = declaredSetting.get(m.name, key);
      return v === "owner" || v === "on" ? "owner" : v === "none" ? "none" : v === "ai" || v === "off" ? "ai" : undefined;
    }
    return undefined;
  };
  // A saved pin decides its module: it loads from its pinned source or is refused, ahead of any folder of the same name.
  // A third-party pin whose folder is gone is fetched again through its saved marketplace.
  const marketplaces = async (): Promise<Marketplace[]> => {
    try {
      return marketplacesOf(await savedMarketplaces(store, o.ws));
    } catch (e) {
      log("error", "modhost", "the saved marketplaces can't be read", e);
      return [];
    }
  };
  // The modules whose pin could not be fetched on the last read: a pass tries them again (a refusal about what the pin names is final).
  const unfetched = new Set<string>();
  const pinnedNow = async (): Promise<PinnedDir[]> => {
    const got = await pinnedNowRead();
    unfetched.clear();
    for (const p of got) if ("refused" in p && p.retry) unfetched.add(p.name);
    return got;
  };
  const pinnedNowRead = async (): Promise<PinnedDir[]> =>
    o.pins
      ? await pinnedRoots(store, o.ws, { ...o.pins, marketplaces: await marketplaces() })
      : (await store.pool.query("select name, tier from core.modules where workspace_id = $1 and enabled and source is not null order by name", [o.ws])).rows.map((r) => ({
          name: String(r.name),
          tier: r.tier === "local" ? ("local" as const) : ("third-party" as const),
          refused: "its pinned source can't be fetched: this install has no module fetch configured",
        }));
  let shipped: Facts[] | undefined;
  // Where modules are read from now: the folders, with the pinned roots a caller hands (a test's) and then every enabled
  // module's saved pin ahead of them.
  const dirsNow = async (): Promise<ModuleDirs> => ({ ...o.dirs, pinned: [...(o.dirs.pinned ?? []), ...(await pinnedNow())] });
  const bundles = { lib, out: o.bundleDir ?? join(o.runDir, "bundles"), sdk, builder: new URL("./bundle.ts", import.meta.url).pathname };
  // Where the event log stood before the load: a module revision from here on is applied live (`converge`).
  const headBefore = z.coerce.bigint().parse((await store.pool.query("select coalesce((select position from events.heads where workspace_id = $1), 0) as p", [o.ws])).rows[0]?.p);
  // The owner's connections' module name is the kernel's: no folder may take it. A module recorded under that name
  // before keeps it, and owner-added connections are then not served (said once, loudly).
  const addedTaken = await seedKernelModule(store, o.ws, ADDED_MODULE, []).then(
    () => undefined,
    (err: unknown) => `a module named ${ADDED_MODULE} holds the name the owner's connections use: ${errText(err)}`,
  );
  if (addedTaken) log("error", "modhost", `${addedTaken}`);
  const loadRead = await readModules(store, o.ws, await dirsNow(), { bundles, sandbox });
  // Filled by the start's admission below, as by every live pass after it.
  const registry = registryOf(o.ws, new Map(), loadRead.refused, settingOf);
  modules = registry.modules;
  // Each loaded module's skills loaded at its publish, so the whole index builds.
  const skillIndex = () => loadSkills([...registry.modules.values()].map((m) => ({ module: m.name, dir: m.dir })));
  let skills = skillIndex();
  // Passes publish one at a time, each against the live revisions. A revision's code is running in a worker before its
  // module is routed to it, and a published one replaces its predecessor in the registry, the worker's routing and the
  // skill index; a refused one, or one whose code does not start, changes nothing.
  let publishing: Promise<unknown> = Promise.resolve();
  // Module admission and local pin validation run one at a time: a pin previews against the modules admitted before it.
  let admitting: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = admitting.then(fn);
    admitting = run.catch(() => undefined);
    return run;
  };
  // A running revision whose steps after its code went live have not all succeeded: the next pass runs them again (its
  // digest already runs, so it is not published a second time).
  const unfinished = new Set<string>();
  const finish = async (name: string) => {
    const m = registry.modules.get(name);
    if (m) await dropUndeclared(store, o.ws, m);
    await apps.provision(name);
    await apps.reconcile();
    // A revision may move a connection's endpoint: its saved accounts are checked against the new destination.
    await reconcileBindings("release_changed");
    // The revision's worker declares its own tools: the catalog reads them before the publish answers (vendors' lists
    // stay on the background refresh).
    await toolHost.refreshStrict(name);
    unfinished.delete(name);
  };
  // `final`: its code can't start (its tier, or tried alone), which no later try in the same pass changes.
  type Published = { ok: true } | { refused: string; final?: true } | { error: unknown };
  // One revision's rows, then its own schema, migrated before its code can be reached. A migration that fails puts the
  // running revision's rows back, so its code keeps its own declarations; a first revision is refused on its row.
  const publishRows = async (m: LoadedModule, opts: Parameters<typeof publishModule>[3], start: boolean) => {
    const published = await publishModule(store, o.ws, m, opts);
    const r = "refused" in published ? published : await db.provision(m);
    if ("refused" in r && !("refused" in published)) await putBack(m, registry.modules.get(m.name), r.refused, opts, start);
    return r;
  };
  // A revision published but not to run: the running one's rows come back (against what runs, not the pass's candidates), or
  // a first revision is refused on its row.
  const putBack = async (m: LoadedModule, before: LoadedModule | undefined, why: string, opts: Parameters<typeof publishModule>[3], start: boolean) => {
    if (before) {
      const back = await publishModule(store, o.ws, before, { ...opts, rivals: registry.modules });
      if ("refused" in back) log("error", "modhost", `module ${m.name}'s running revision could not be restored: ${back.refused}`);
      // What only the refused revision declared goes with it.
      else await dropUndeclared(store, o.ws, before);
      return;
    }
    await refuseModule(store, o.ws, m.name, m.tier, why, m.digest);
    // Contributions adopted by this first revision never reach a module that did not start (a start settles once, at its end).
    if (!start) await settleDeclarations(store, o.ws, registry.modules, decl.seed);
  };
  // A pass of revisions, at start and live alike: their code starts in one batch beside what runs, then each publishes in
  // order; only the admitted revisions' code is then routed. `rivals`: the pass's revisions whose names compete
  // (claims.ts). At start `all` is every module the load read and `settled` false, so a declaration may name a module that
  // publishes after it; the start settles and finishes all at once after its last pass.
  const publishPass = (mods: readonly LoadedModule[], o2: { rivals: ReadonlyMap<string, LoadedModule>; start?: { all: ReadonlyMap<string, LoadedModule> } }) => {
    const run = publishing.then(async () => {
      await refreshInstance();
      const out = new Map<string, Published>();
      const pass = (name: string) => mods.find((m) => m.name === name)!;
      const runnable = mods.filter((m) => {
        const refused = m.bundle ? codeRefused(m.tier, sandbox) : undefined;
        if (refused) out.set(m.name, { refused, final: true });
        return !refused;
      });
      const code = await workers.stage(runnable);
      const admitted = new Set<string>();
      const before = new Map<string, LoadedModule | undefined>();
      const opts = { ...decl, all: o2.start?.all ?? registry.modules, admitted: registry.modules, settled: !o2.start, rivals: o2.rivals };
      for (const m of publishOrder(runnable)) {
        const bad = code.refused.get(m.name);
        if (bad) {
          out.set(m.name, code.alone.has(m.name) ? { refused: bad, final: true } : { refused: bad });
          continue;
        }
        try {
          const r = await publishRows(m, opts, o2.start !== undefined);
          out.set(m.name, r);
          if ("refused" in r) continue;
          admitted.add(m.name);
          before.set(m.name, registry.modules.get(m.name));
          registry.modules.set(m.name, m);
          registry.resolve();
        } catch (err) {
          out.set(m.name, { error: err });
        }
      }
      try {
        await code.commit(admitted);
      } catch (err) {
        // No route moved: the running revisions come back whole, then their rows in their own order, and the pass is
        // published again on the next one.
        for (const [name, was] of before) {
          if (was) registry.modules.set(name, was);
          else registry.modules.delete(name);
          out.set(name, { error: err });
        }
        registry.resolve();
        for (const m of publishOrder([...before].map(([name, was]) => was ?? pass(name)))) await putBack(m, before.get(m.name), errText(err), opts, o2.start !== undefined);
        return out;
      }
      if (!admitted.size) return out;
      // Only now, with its migration and its worker both through, does a revision drop what it no longer declares (`finish` and
      // the start's finishing run it again).
      for (const name of admitted) await dropUndeclared(store, o.ws, pass(name)).catch((err: unknown) => log("error", "modhost", `module ${name} still holds what its revision dropped`, err));
      skills = skillIndex();
      for (const name of admitted) unfinished.add(name);
      if (o2.start) return out;
      // A provider turned on, or one dropping its last connection, settles what other admitted modules declared against it;
      // a settle that fails is run again by each pass until it succeeds.
      await settleDeclarations(store, o.ws, registry.modules, decl.seed).catch((err: unknown) => {
        regrant = true;
        log("error", "modhost", "the declarations were not settled after a publish; they are tried again", err);
      });
      for (const name of admitted) await finish(name).catch((err: unknown) => void out.set(name, { error: err }));
      return out;
    });
    publishing = run.catch(() => undefined);
    return run;
  };
  const publish = (m: LoadedModule): Promise<{ ok: true } | { refused: string }> =>
    inTurn(async () => {
      const r = (await publishPass([m], { rivals: new Map() })).get(m.name) ?? { refused: `module ${m.name} was not published` };
      if ("error" in r) throw r.error;
      return "refused" in r ? { refused: r.refused } : r;
    });
  // Modules' code leaves their workers (the rest of each worker keeps serving).
  const dropCode = async (ms: LoadedModule[]) => {
    const bare = ms.map(({ bundle: _code, ...m }) => m);
    const code = await workers.stage(bare);
    const [bad] = code.refused.values();
    if (bad !== undefined) {
      await code.abort();
      throw new Error(`modhost: stopping ${ms.map((m) => m.name).join(", ")}'s code failed: ${bad}`);
    }
    await code.commit(new Set(bare.map((m) => m.name)));
  };
  // A module turned off: nothing recorded reaches it any more, as for a module off at start, and its code leaves its
  // worker. Leaving the registry last, so a failed step is redone on a retry.
  const unpublish = (m: LoadedModule) => {
    const run = publishing.then(async () => {
      await store.tx((tx) => retractModules(tx, o.ws, [m.name]));
      const rest = new Map([...registry.modules].filter(([n]) => n !== m.name));
      await settleDeclarations(store, o.ws, rest, decl.seed);
      await dropCode([m]);
      registry.modules.delete(m.name);
      registry.resolve();
      unfinished.delete(m.name);
      skills = skillIndex();
      await apps.reconcile();
    });
    publishing = run.catch(() => undefined);
    return run;
  };
  // The one admission of candidate revisions, at start and live: names two candidates claim go by the one claim rule
  // before anything publishes. A candidate refused (a name another module held, or its own publish) is tried once more
  // after the rest of the pass: the holder may drop that name in a revision later in this same pass, and only then is the
  // claim free. `retry` gathers the modules to try again on the next pass; `errors`, what still failed outright at its last try.
  const admit = async (candidates: Iterable<LoadedModule>, a: { retry: Set<string>; start?: { all: Map<string, LoadedModule> } }) => {
    const changed: string[] = [];
    const errors = new Map<string, unknown>();
    const pass = async (mods: ReadonlyMap<string, LoadedModule>, last: boolean) => {
      const again: LoadedModule[] = [];
      let refusedNow = false;
      let claimed;
      try {
        claimed = await claimPass(store, o.ws, mods, registry.modules, last);
      } catch (err) {
        for (const name of mods.keys()) {
          a.retry.add(name);
          errors.set(name, err);
        }
        log("error", "modhost", "the modules' names could not be claimed; they are tried again", err);
        return again;
      }
      const refuse = async (m: LoadedModule, why: string, final = false) => {
        if (!last && !final) return void again.push(m);
        errors.delete(m.name);
        refusedNow = true;
        // A holder whose own publish failed this pass is retried, so keep this one in the pass that retries it.
        if (a.retry.size) a.retry.add(m.name);
        await refused(m.name, m.tier, why, m.digest);
      };
      // At start, what a declaration may name is what this pass and the passes before it kept.
      for (const { m } of claimed.lost) a.start?.all.delete(m.name);
      for (const m of claimed.kept.values()) a.start?.all.set(m.name, m);
      const kept = publishOrder([...claimed.kept.values()]);
      const results = await publishPass(kept, { rivals: claimed.kept, ...(a.start ? { start: a.start } : {}) }).catch((err: unknown) => new Map(kept.map((m) => [m.name, { error: err }])));
      for (const m of kept) {
        const r = results.get(m.name) ?? { error: new Error(`module ${m.name} was not published`) };
        // At start, a revision that did not publish is nothing a later declaration may name (a later try puts it back).
        if (!("ok" in r)) a.start?.all.delete(m.name);
        if ("ok" in r) {
          errors.delete(m.name);
          registry.refused.delete(m.name);
          changed.push(m.name);
        } else if ("refused" in r) await refuse(m, r.refused, r.final);
        else {
          a.retry.add(m.name);
          errors.set(m.name, r.error);
          // Still a claimant in the pass's last try, so a lower one never takes its names meanwhile.
          if (!last) again.push(m);
          log("error", "modhost", `module ${m.name} did not start; it is tried again`, r.error);
        }
      }
      // In the last try, a winner refused here frees its names: the candidates it beat get the last try again.
      if (last && refusedNow) return claimed.lost.map(({ m }) => m);
      for (const { m, why } of claimed.lost) await refuse(m, why);
      return again;
    };
    for (let left = await pass(new Map([...candidates].map((m) => [m.name, m])), false); left.length; ) left = await pass(new Map(left.map((m) => [m.name, m])), true);
    return { changed, errors };
  };
  // The owner's on/off and pin (`module.changed`, which every `module` revision appends): the host reads those events
  // from where it stood before its load and converges each named module on its row now. A module turned on, or pinned
  // elsewhere, is read again as a load reads it and published (several in the loader's order); one refused keeps its
  // reason on its row, and a refused new pin leaves the running revision as it was. A module with a foreign runtime
  // (`services`) starts here too, and the host apply then has its container started; a running module that has one, or whose
  // new pin adds one, changes at the next start. Answers the modules it started or stopped; one that
  // failed is tried again on the next pass.
  const ModRow = z.object({ tier: z.enum(["official", "local", "third-party"]), enabled: z.boolean(), source: z.unknown() });
  let cursor = headBefore;
  // A list setting some module's grants follow changed and its reseed has not succeeded yet.
  let regrant = false;
  // The instance repository changed, or a rules Reset needs its default read again: reseed loaded agents' rules from a
  // fresh snapshot, kept until the pass succeeds.
  let rulesAll = false;
  const rulesReset = new Set<AgentId>();
  // A pin the load could not fetch (the network, or a setting the kernel had not read yet) is tried again by the first pass.
  const retry = new Set<string>(unfetched);
  const convergeBody = async () => {
    const names = new Set(retry);
    retry.clear();
    // The list settings some module's default grants follow: a save of one reseeds the grants.
    const followed = new Set([...registry.modules.values()].flatMap((m) => (m.manifest.default_grants ?? []).flatMap((g) => (g.listed ? [`setting:${g.listed.setting}`] : []))));
    for (;;) {
      const page = await store.tx((tx) => readEvents(tx, o.ws, cursor, { kinds: ["module.changed", "settings.changed"], limit: 500 }));
      // Revisions pruned before they were read: every module is checked against its row.
      if (page.gap) {
        for (const r of (await store.pool.query("select name from core.modules where workspace_id = $1", [o.ws])).rows) names.add(String(r.name));
        // A followed setting may have changed in what was pruned: the grants are seeded again from the settings as they are.
        regrant = true;
        rulesAll = true;
        if (page.prunedThrough > cursor) cursor = page.prunedThrough;
      }
      for (const e of page.rows) {
        const m = z.object({ module: z.string() }).safeParse(e.body);
        if (m.success) names.add(m.data.module);
        if (e.kind === "settings.changed") {
          const body = z.object({ revision: z.string().optional(), subjects: z.array(z.string()) }).safeParse(e.body);
          if (body.success) {
            if (body.data.subjects.some((s) => followed.has(s))) regrant = true;
            if (body.data.subjects.includes("setting:instance_repo")) rulesAll = true;
            // A Reset saves null for the rules subject; a self_change saves text. Only a reset re-reads the default.
            const revision = body.data.revision;
            const reset = revision === undefined ? [] : body.data.subjects.filter((s) => /^agent:[^:]+:rules$/i.test(s));
            if (revision !== undefined && reset.length) {
              for (const r of (await store.pool.query("select subject_key from core.revision_changes where workspace_id = $1 and revision_id = $2 and subject_key = any($3) and after is null", [o.ws, revision, reset])).rows) {
                const id = AgentId.safeParse(String(r.subject_key).split(":")[1]);
                if (id.success) rulesReset.add(id.data);
              }
            }
          }
        }
        cursor = e.position;
      }
      if (page.rows.length < 500) break;
    }
    const changed: string[] = [];
    const starting: LoadedModule[] = [];
    const finishing: string[] = [];
    for (const name of [...names].sort()) {
      try {
        const got = (await store.pool.query("select tier, enabled, source, digest from core.modules where workspace_id = $1 and name = $2", [o.ws, name])).rows[0];
        // The kernel's own row (the model providers) is no module folder: never started, stopped or refused here.
        if (got?.digest === KERNEL_DIGEST) continue;
        const row = ModRow.safeParse(got);
        const live = registry.modules.get(name);
        // A running module with a foreign runtime changes only at a start; one whose start left steps undone finishes them here.
        if (live?.manifest.services) {
          if (unfinished.has(name)) finishing.push(name);
          continue;
        }
        if (!row.success || !row.data.enabled) {
          if (live) {
            await unpublish(live);
            changed.push(name);
          } else await store.tx((tx) => dropParked(tx, o.ws, name));
          continue;
        }
        const found = await readNamed(store, o.ws, await dirsNow(), name, { bundles, sandbox });
        if (live && found?.module?.manifest.services) continue;
        // The tree its saved pin resolves to now decides: the same digest is the revision already running.
        if (found?.module && !found.why) {
          if (found.module.digest !== live?.digest) starting.push(found.module);
          else if (unfinished.has(name)) finishing.push(name);
        }
        else {
          await refused(name, found?.tier ?? row.data.tier, found?.why ?? "no module folder or pinned source holds it", found?.digest);
          if (unfetched.has(name)) retry.add(name);
        }
      } catch (err) {
        retry.add(name);
        log("error", "modhost", `module ${name} did not converge on its row; it is tried again`, err);
      }
    }
    for (const name of finishing) {
      try {
        const run = publishing.then(() => finish(name));
        publishing = run.catch(() => undefined);
        await run;
        changed.push(name);
      } catch (err) {
        retry.add(name);
        log("error", "modhost", `module ${name}'s revision runs but its apps, bindings or tools are not updated; it is tried again`, err);
      }
    }
    changed.push(...(await admit(starting, { retry })).changed);
    // A followed list setting changed: every module agent's grants are seeded again against it.
    // Kept until it succeeds: a failed pass is tried again with the next.
    if (regrant) {
      try {
        await settleDeclarations(store, o.ws, registry.modules, decl.seed);
        regrant = false;
      } catch (err) {
        log("error", "modhost", "the grants a list setting drives were not seeded; they are tried again", err);
      }
    }
    // The instance repository changed, or an agent's rules were reset: read the rules snapshot again and reseed the
    // loaded module agents from it, so the next republish or Reset uses the current default.
    if (rulesAll || rulesReset.size) {
      const run = publishing.then(async () => {
        await refreshInstance();
        await store.tx(async (tx) => {
          await lockDeclarations(tx, o.ws);
          const seed = { tx, ws: o.ws, instance: decl.instance, seed: decl.seed };
          if (rulesAll) await seedAgentRules(registry.modules.values(), seed);
          else for (const id of rulesReset) await seedAgentRules(registry.modules.values(), seed, id);
          await syncTeams(tx, o.ws, decl.seed);
        });
      });
      // ignore: the failure is logged and retried on the next pass
      publishing = run.catch(() => undefined);
      try {
        await run;
        rulesAll = false;
        rulesReset.clear();
      } catch (err) {
        log("error", "modhost", "the instance agent rules were not seeded again; they are tried again", err);
      }
    }
    return { changed, retry: retry.size > 0 || regrant || rulesAll || rulesReset.size > 0 };
  };
  const converge = () => inTurn(convergeBody);
  // A module that can't start: a running one keeps its revision, one not running records why on its row.
  const refused = async (name: string, tier: LoadedModule["tier"], why: string, digest?: string) => {
    if (registry.modules.has(name)) return log("error", "modhost", `module ${name}'s new source is refused, its running revision stays: ${why}`);
    registry.refused.set(name, why);
    await refuseModule(store, o.ws, name, tier, why, digest);
  };
  const fns = new Map<string, HostFn>();
  const ops = opNamespaces();

  // Module code calling a connection's tool: as the attempt the call carries, through `authorize`; with none, as the
  // module's `calls.as` agent. Reads run at once; a write from module code inside an attempt lands with the write arms
  // effect (phase 4), and outside one it is a returned call effect (phase 4), never an inline send.
  const readAs = async (by: CallBy, c: { connection: string; tool: string; args: unknown }, authority: Authority, parent?: LiveCall): Promise<ToolResult | Refusal> => {
    const v = await store.tx(async (tx) => authorizeAgent(tx, o.ws, by, c, authority, await o.limits(tx, o.ws)));
    if (v.kind === "refused") return v;
    if (v.access !== "read") return { kind: "refused", code: "returned_effect", why: "outside an attempt a module files writes as returned call effects, never inline" };
    // A nested read keeps the identity its outer call acts for (an app's, say); the grants checked are `by`'s.
    const r = await toolHost.readFor(undefined, c, parent, parent?.by ?? by);
    // A grant revoked or an agent disabled while the read ran withholds its data.
    const after = await store.tx(async (tx) => authorizeAgent(tx, o.ws, by, c, authority, await o.limits(tx, o.ws)));
    return after.kind === "refused" ? after : r;
  };
  const callTool = async (call: LiveCall, c: { connection: string; tool: string; args: unknown }): Promise<unknown> => {
    const ref = call.ref;
    if (ref) {
      const v = await store.tx(async (tx) => authorize(tx, ref, { ...c, nested: true }, await o.limits(tx, ref.ws)));
      if (v.kind === "refused") return v;
      if (v.access !== "read") return { kind: "refused", code: "not_wired", why: "a write from module code inside an attempt is a returned call effect (phase 4), not an inline call" };
      const r = await toolHost.readFor(ref, c, call);
      const after = await store.tx(async (tx) => authorize(tx, ref, { ...c, nested: true }, await o.limits(tx, ref.ws)));
      return after.kind === "refused" ? after : r;
    }
    // A source's read of its own connection runs as the module itself (checked by host-api's `ownSourceRead`).
    // The account is the invocation's own, whatever the worker's arguments name.
    if (ownSourceRead(registry, call, c) && call.bound) {
      return toolHost.readFor(undefined, { ...c, account: call.bound.account, uncapped: true }, call);
    }
    if (localComputeRead(registry, call, c)) return toolHost.readFor(undefined, { ...c, account: "default", uncapped: true, ownTimeout: true }, call);
    // A tool the kernel called for an agent outside an attempt (a routine's pre-check) reads on as that agent, through its grants; an
    // app's or the owner's call never does.
    if (call.by && call.by.agent !== OWNER_CALL && !call.by.app) return readAs(call.by, c, "external", call);
    const as = call.module.manifest.calls?.as;
    if (as === undefined) return { kind: "refused", code: "no_identity", why: `module ${call.module.name} declares no calls.as agent for calls outside an attempt` };
    return readAs({ module: call.module.name, agent: as }, c, "external", call);
  };

  const notify = async (ref: AttemptRef | undefined, n: { key: string; notice: OwnerNotice; module: string }) => {
    // From a source run (no attempt): one notice per key from the module, so a notice a source offers on every pass is told once.
    if (!ref) {
      await store.tx((tx) => recordNotice(tx, o.ws, { source: n.module, key: `source-notice:${n.key}`, actor: { kind: "system" }, notice: n.notice }));
      return;
    }
    // Recorded only while the attempt still holds its task, under the module's key on that task, so a retry records
    // nothing new; the notice intake delivers it from the log.
    // The per-task brake on an agent's notices applies here as it does to the agent's own `notify` tool. The brake reads
    // the saved timezone itself; `decl.timezone` is only its fallback when the owner has saved none.
    const recorded = await store.tx(async (tx) => {
      if (!(await holds(tx, ref))) return undefined;
      const limit = await notifyBrake(tx, ref.ws, { agent: ref.agent, task: ref.task, kind: n.notice.kind, hasQuestions: n.notice.questions !== undefined, now: (o.now ?? (() => new Date()))(), timezone: decl.timezone, key: { source: n.module, id: `notice:${ref.task}:${n.key}` } });
      if (limit) return { limit };
      await recordNotice(tx, ref.ws, { source: n.module, key: `notice:${ref.task}:${n.key}`, actor: { kind: "agent", agent: ref.agent, attempt: ref.attempt }, task: ref.task, notice: n.notice });
      return {};
    });
    if (recorded === undefined) throw new HostRefused("this attempt no longer holds its task");
    if (recorded.limit) throw new HostRefused(recorded.limit);
  };

  const net = o.net ?? netPolicy();
  // The kernel's store; a caller's own headers port, when given, is what every vendor call signs with.
  const creds = credentialStore({ store, ws: o.ws, vault: o.vault, registry, net, ...(o.held ? { held: o.held } : {}) });
  // A connection whose saved accounts no longer fit its destination (a setting or a new revision moved its endpoint or
  // tenant) can't be used: the status record says so, so every surface shows the reconnect. One signed out only for
  // that is connected again once its accounts fit once more.
  // A secret map's entries are its accounts and need no sign-in: a row left `needs_connect` (carried, or made by an earlier load) while
  // the map holds an entry is connected, as nothing else would ever read it.
  const mapped = (name: string) => registry.connection(name)?.auth.kind === "secret_map";
  // `why`: what moved them when it was not the owner's own app: at a start or a publish, the release.
  const reconcileBindings = async (why: "release_changed" | "app_changed") => {
    const { rows } = await store.pool.query("select name from core.connections where workspace_id = $1 and (status in ('connected', 'needs_connect')) and module = any($2)", [o.ws, [...registry.modules.keys()]]);
    for (const r of rows) {
      const name = String(r.name);
      if (!(await creds.accounts(name)).length) continue;
      const fits = !(await creds.unbound(name));
      const changed = !fits && (await creds.appChanged(name));
      // Checked again under the row's lock: a sign-in or sign-out that finished meanwhile stands.
      await store.tx(async (tx) => {
        const now = await tx.query("select status, unbound from core.connections where workspace_id = $1 and name = $2 for update", [o.ws, name]);
        const row = now.rows[0];
        if (row?.status === "connected" && !fits) await reportStatus(tx, o.ws, name, { status: "needs_connect", unbound: true, reason: changed ? "app_changed" : why, ...(changed ? { problem: `Your ${registry.connection(name)?.decl.title ?? registry.connection(name)?.module.manifest.title ?? name} app changed since it was connected: Connect again` } : {}) });
        else if (row?.status === "needs_connect" && fits && (row.unbound === true || mapped(name))) await reportStatus(tx, o.ws, name, { status: "connected", how: "module" });
      });
    }
  };
  const credentials: Credentials = o.credentials ?? creds;
  for (const [k, f] of hostFns({
    store,
    ws: o.ws,
    registry,
    db,
    vault: o.vault,
    net,
    credentials,
    ...(o.mints ? { mints: o.mints } : {}),
    notify,
    callTool,
  })) fns.set(k, f);
  for (const [k, f] of shareFns({ store, ws: o.ws, vault: o.vault, ...(o.repos ? { repos: o.repos } : {}), ...(o.marketplaces ? { marketplaces: o.marketplaces } : {}) })) fns.set(k, f);
  const serviceCredential = serviceCredentials({ vault: o.vault, declared: (module, service) => registry.modules.get(module)?.manifest.services?.[service]?.credential === true });
  for (const [k, f] of serviceFns({ urlOf: o.serviceUrl ?? defaultServiceUrl, vault: o.vault, credential: serviceCredential })) fns.set(k, f);
  for (const [k, f] of Object.entries(pairingFns({ store, ws: o.ws, registry }))) fns.set(k, f);
  for (const [k, f] of Object.entries(accountIdentityFns({ store, ws: o.ws }))) fns.set(k, f);
  for (const [k, f] of Object.entries(answerFns({ store, ws: o.ws }))) fns.set(k, f);
  for (const [k, f] of Object.entries(findFns({ store, ws: o.ws, registry }))) fns.set(k, f);
  for (const [k, f] of Object.entries(stagedFns({ store, ws: o.ws }))) fns.set(k, f);
  // A module's hang reports and recoveries run in the order their observations arrived.
  const moduleStatus = serialQueue();
  // Where the sandbox can't start, the registry refused every module with code, so no worker is spawned at all.
  const workers = startWorkers({
    runDir: o.runDir,
    lib,
    sandbox: "unavailable" in sandbox ? devSandbox() : sandbox,
    livenessMs: o.livenessMs ?? 5_000,
    mint: o.mint,
    verify: o.verify,
    hostFns: fns,
    ops,
    hung: (module, kills, at) => {
      if (kills < HUNG_KILLS) return;
      void moduleStatus(module, () =>
        store.tx((tx) => markHangProblem(tx, o.ws, module, at)),
      ).catch((err: unknown) => log("error", "modhost", "recording a hanging module failed", err));
    },
    answered: (module, at) => {
      void moduleStatus(module, () =>
        clearHangProblem(store, o.ws, module, { connection: (name) => registry.connection(name), accounts: (name) => creds.accounts(name) }, at),
      ).catch((err: unknown) => log("error", "modhost", "clearing a hanging module's status failed", err));
    },
  });

  const mcp = createMcp({
    net,
    credentials,
    target: (connection) => {
      const c = registry.connection(connection);
      if (c?.transport !== "mcp" || c.endpoint === undefined) return undefined;
      return { url: c.endpoint, headers: c.headers, credential: c.auth.kind !== "none", timeoutMs: c.timeoutMs, ...(ownServiceUrl(c.module.name, c.module.manifest.services, c.endpoint) ? { own: true } : {}) };
    },
  });
  // A tool is callable only while a loaded module of this workspace serves its connection: a module removed or refused
  // since its rows were written serves nothing.
  const toolHost = createToolHost({ store, ws: o.ws, registry, workers, mcp, net, credentials, creds, ...(o.mints ? { mints: o.mints } : {}), ...(o.ownerRepos ? { ownerRepos: o.ownerRepos } : {}), ...(o.adapter?.account ? { adapterAccount: o.adapter.account } : {}), ...(o.adapter?.read ? { adapterRead: o.adapter.read } : {}), ...(o.adapter?.list ? { adapterList: o.adapter.list } : {}) });
  const settingsChanged = async () => {
    registry.resolve();
    mcp.reset();
    await toolHost.refresh();
    await reconcileBindings("app_changed");
  };
  const reentered = async (module: string, secret: string) => {
    for (const [name, c] of Object.entries(registry.modules.get(module)?.manifest.connections ?? {})) {
      const auth = authOf(c);
      if (auth.kind === "secret_map" && auth.secret_map === secret) await store.tx((tx) => recordApp(tx, o.ws, module, name, "reentered"));
    }
  };
  const secrets = moduleSecrets({ vault: o.vault, registry, creds, check: o.checkSecret, rebind: () => reconcileBindings("app_changed"), changed: settingsChanged, reentered });
  const executor = createExecutor({ store, ws: o.ws, registry, workers, mcp, net, credentials, creds, ...(o.mints ? { mints: o.mints } : {}), vault: o.vault, ...(o.board ? { board: httpsBoard(o.board).origin } : {}), ...(o.adapter ? { adapter: o.adapter } : {}), saveSecret: (module, name, value) => secrets.ownerSave(module, name, value, { issued: true }) });
  // The start admits every module the load read as a live pass admits a revision, against the whole read set.
  // A start that fails leaves no module code, tool refresh or pool behind.
  try {
    const started = await admit(loadRead.read.values(), { retry, start: { all: loadRead.read } });
    if (started.errors.size) throw [...started.errors.values()][0];
    // Nothing still recorded reaches a module that is off, wherever its folder is: no tools, schedules, prompts or agents.
    await store.tx(async (tx) => {
      await retractModules(tx, o.ws, [...loadRead.off]);
    });
    // A module loaded before whose folder is gone is refused too, so its connections and tools show it.
    for (const row of (await store.pool.query("select name, tier from core.modules where workspace_id = $1 and state = 'loaded' and enabled and digest <> $2", [o.ws, KERNEL_DIGEST])).rows) {
      const name = String(row.name);
      if (registry.modules.has(name) || registry.refused.has(name)) continue;
      await refused(name, ModRow.shape.tier.parse(row.tier), "its folder is gone");
    }
    // Grants seeded while a module that later refused was still in the load are retracted here. The services' introduction waits for the pass after the refusals below.
    await settleDeclarations(store, o.ws, registry.modules, decl.seed, { offers: false });
    // A module may publish before the provider whose prospective manifest it read. Once admission is final, a required
    // connection that provider did not make cannot run the consumer: refuse it, and settle again for what it provided.
    const uncovered: LoadedModule[] = [];
    for (let refusedAny = true; refusedAny; ) {
      refusedAny = false;
      for (const m of [...registry.modules.values()]) {
        const why = await store.tx((tx) => uncoveredRequiredConnection({ tx, ws: o.ws, all: registry.modules, admitted: registry.modules, settled: true }, m));
        if (!why) continue;
        registry.modules.delete(m.name);
        unfinished.delete(m.name);
        uncovered.push(m);
        await refused(m.name, m.tier, why, m.digest);
        refusedAny = true;
      }
      if (refusedAny) await settleDeclarations(store, o.ws, registry.modules, decl.seed, { offers: false });
    }
    // Admission is final: the modules left announce their offers and mark the services' introduction.
    await settleServices(store, o.ws);
    if (uncovered.length) {
      await dropCode(uncovered);
      skills = skillIndex();
    }
    // The start finishes its revisions together: each one's apps, then every app's grants, the bindings and (below) the tools.
    for (const name of [...unfinished]) {
      try {
        const m = registry.modules.get(name);
        if (m) await dropUndeclared(store, o.ws, m);
        await apps.provision(name);
        unfinished.delete(name);
      } catch (err) {
        retry.add(name);
        log("error", "modhost", `module ${name}'s dropped declarations or apps are not settled; it is tried again`, err);
      }
    }
    await apps.reconcile();
    // Against the settings as they read now: a reload since the load is not missed.
    registry.resolve();
    await reconcileBindings("release_changed");
  } catch (err) {
    await toolHost.stop();
    await workers.stop();
    await db.close();
    throw err;
  }
  const added = addedConnections({ store, ws: o.ws, vault: o.vault, net, creds, runDir: o.runDir, publish, refreshTools: (connection) => toolHost.refresh({ live: true, connection }), resetSessions: (c) => mcp.reset(c), ...(addedTaken ? { unavailable: addedTaken } : {}) });
  const mine = addedTaken ? undefined : await added.module();
  if (mine && "kind" in mine) log("error", "modhost", `the owner's connections can't be served: ${mine.why}`);
  else if (mine) {
    // A start never fails on it: the failure is logged, and the module's next change publishes it again.
    const r = await publish(mine).catch((err: unknown) => ({ refused: errText(err) }));
    if ("refused" in r) log("error", "modhost", `the owner's connections can't be served: ${r.refused}`);
  }

  // A drift found before applies at once; the vendors are asked again in the background, then every 10 minutes.
  await toolHost.refresh({ live: false });
  void toolHost.refresh();

  const signin = signins({
    store,
    ws: o.ws,
    vault: o.vault,
    registry,
    net,
    creds,
    ...(o.adapter?.pair ? { pair: o.adapter.pair } : {}),
    ...(o.deviceWaitMs ? { deviceWaitMs: o.deviceWaitMs } : {}),
    ...(o.board ? { board: httpsBoard(o.board) } : {}),
    probe: (connection, tool, args, bounds) => toolHost.readFor(undefined, { connection, tool, args }, undefined, undefined, bounds),
    ping: (connection, bounds) =>
      mcp.request(connection, "default", "tools/list", {}, { write: false, ...bounds }).then((r) =>
        r.kind === "ok" || r.kind === "rpc_error" ? "ok" : (r.kind === "http" && r.status === 401) || (r.kind === "not_sent" && r.unauthorized === true) ? "refused" : "unavailable",
      ),
    setting: (module, key) => declaredSetting.get(module, key),
    saveSecret: (module, name, value) => secrets.ownerSave(module, name, value, { issued: true }),
    shared: (module, idSecret) => sharedApp({ store, ws: o.ws, vault: o.vault, orgs: () => readOrganisations(join(o.dirs.official, "organisations.json"), registry.modules.values()) }, module, idSecret),
  });

  // A candidate module folder read as the loader reads it and its publish pass rolled back against the modules running now:
  // the one preview of what installing it would grant, and of whether a local pin may become the live revision.
  const previewCandidate = async (dir: string, tier: Tier, pinnedRulesDir?: string, read?: { bundles: Bundles; sandbox: Sandbox | { unavailable: string } }, alsoOn?: (requires: string[]) => string[]): Promise<{ m: LoadedModule; access: Access } | { refused: string } | { busy: string }> => {
    const m = await readCandidate(dir, tier, read);
    if ("refused" in m) return m;
    const candidate = pinnedRulesDir === undefined ? m : { ...m, pinnedRulesDir };
    // What the same save would turn on with it: published before it in the preview, as the loader orders them after.
    const beside: LoadedModule[] = [];
    const names = alsoOn?.(candidate.manifest.requires ?? []) ?? [];
    // An off one with a pinned source is read at it, as the loader reads it once on.
    const dirs = names.length && o.pins ? { ...o.dirs, pinned: [...(o.dirs.pinned ?? []), ...(await pinnedRoots(store, o.ws, { ...o.pins, marketplaces: await marketplaces() }, names))] } : await dirsNow();
    for (const name of names) {
      const found = await readNamed(store, o.ws, dirs, name, { bundles, sandbox });
      if (found?.module && !found.why) beside.push(found.module);
    }
    const all = new Map([...registry.modules, ...beside.map((x) => [x.name, x] as const)]);
    const access = await effectiveAccess(store, o.ws, candidate, { ...decl, all, admitted: registry.modules, settled: true, rivals: all }, beside);
    return "busy" in access ? access : { m: candidate, access };
  };

  return {
    serviceUrl: o.serviceUrl ?? defaultServiceUrl,
    registry,
    loaded: () => [...registry.modules.keys()].sort(),
    skills: () => skills,
    guides: () => new Map([...registry.modules.values()].flatMap((m) => Object.entries(m.manifest.connections ?? {}).flatMap(([n, c]) => (c.guide?.trim() ? [[n, c.guide.trim()] as const] : [])))),
    declared: () =>
      new Map([...registry.modules.values()].flatMap((m) => Object.entries(m.manifest.agents ?? {}).map(([key, a]) => [key, new Set(Object.entries(a.connections ?? {}).flatMap(([c, g]) => (Array.isArray(g) ? g.map((t) => `${c.replace(/\?$/, "")}.${t}`) : [])))] as const))),
    publish,
    converge,
    async agentStatus(module, view, agent) {
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(view) || !registry.modules.has(module)) return undefined;
      const r = await db.query(module, `select state, detail from "${view}" where agent = $1 limit 1`, [agent], Date.now() + 5_000).catch(() => undefined);
      const row = z.object({ state: z.string(), detail: z.string() }).safeParse(r?.rows[0]);
      return row.success ? row.data : undefined;
    },
    async ownRows(module, sql, params) {
      return registry.modules.has(module) ? (await db.query(module, sql, params, Date.now() + 5_000)).rows : [];
    },
    workers,
    sandbox: "unavailable" in sandbox ? `unavailable: ${sandbox.unavailable}` : sandbox.describe(),
    tools: toolHost.ports,
    executor,
    refresh: (o) => toolHost.refresh(o),
    localDigest: async (name, sha, url) => {
      if (!o.pins) return { refused: "this install keeps no pin store" };
      const got = await fetchLocal(o.pins.fetch, o.pins.root, { url }, name, sha);
      return "refused" in got ? got : { digest: got.digest, dir: got.dir };
    },
    pinLocal: (dir, save) =>
      inTurn(async () => {
        const got = await previewCandidate(dir, "local", join(dirname(dir), "rules"), { bundles, sandbox });
        if ("refused" in got) return got.refused;
        if ("busy" in got) return got.busy;
        if (got.access.refused) return got.access.refused;
        const why = await save();
        if (why !== undefined) return why;
        // The pin is saved: a convergence failure is retried by the listener, never reported as a refused pin.
        await convergeBody().catch((err: unknown) => log("error", "modhost", "the pinned module did not converge yet; it is tried again", err));
        return undefined;
      }),
    settingsChanged,
    consent: async (dir, tier, alsoOn) => {
      const got = await previewCandidate(dir, tier, undefined, undefined, alsoOn);
      if ("refused" in got) return got;
      if ("busy" in got) return got;
      return { consent: consentOf(got.m.manifest, got.access), access: got.access, manifest: got.m.manifest };
    },
    timezoneChanged: () => {
      // In turn with module publishes; the saved zone is read in turn too, so the last of two quick saves wins.
      const run = publishing.then(async () => {
        const tz = await o.timezone();
        if (tz === decl.timezone) return;
        await store.tx(async (tx) => {
          await lockDeclarations(tx, o.ws);
          for (const m of registry.modules.values()) await rezoneRoutines(tx, o.ws, m, { ...decl, timezone: tz });
        });
        // Only once committed: a failed rezone is tried again on the next change.
        decl.timezone = tz;
      });
      publishing = run.catch(() => undefined);
      return run;
    },
    credentials: creds,
    secrets,
    signin,
    added,
    organisations: () => readOrganisations(join(o.dirs.official, "organisations.json"), registry.modules.values()),
    catalogue: () => (shipped ??= catalogue(o.dirs.official)),
    serviceCredential,
    async pairedAccounts(connection) {
      if (registry.connection(connection)?.transport !== "adapter") return undefined;
      const { rows } = await store.pool.query("select status, account from core.connections where workspace_id = $1 and name = $2", [o.ws, connection]);
      const r = z.object({ status: z.string(), account: z.string().nullable() }).safeParse(rows[0]);
      if (!r.success) return undefined;
      if (r.data.status === "connected" && r.data.account) return [r.data.account];
      // Only an explicit disconnect forgets the account: a connection a recovering module put back to needs_connect keeps it, and its link stands.
      return r.data.status === "needs_connect" && r.data.account === null ? [] : undefined;
    },
    pairing: ownerCode({
      store,
      ws: o.ws,
      registry,
      // The connection's own read tool, run as the owner's page reads run: `tool` of the connection, or `connection.tool` of another of its module.
      read: async (connection, ref, args) => {
        const dot = ref.indexOf(".");
        const [own, tool] = dot > 0 ? [ref.slice(0, dot), ref.slice(dot + 1)] : [connection, ref];
        const m = registry.connection(connection)?.module;
        const r = await toolHost.readFor(undefined, { connection: own, tool, args }, undefined, m ? { module: m.name, agent: OWNER_CALL } : undefined);
        return r.kind === "ok" ? r.result : undefined;
      },
    }),
    review: (inner) => async (r) => {
      // This host's workspace only; a write it can't find there goes to the owner, the strictest rule.
      const { rows } = await store.pool.query(
        "select t.review, t.visibility from core.writes w join core.tools t on t.workspace_id = w.workspace_id and t.connection = w.connection and t.tool = w.tool where w.workspace_id = $1 and w.id = $2",
        [o.ws, r.write.id],
      );
      const review = (rows[0] ? liveReview(r.write.connection, r.write.tool) : undefined) ?? z.enum(["ai", "owner", "none"]).catch("owner").parse(rows[0]?.review);
      if (review === "owner") return { decision: "escalate", reason: "this tool always goes to the owner" };
      // A write someone other than the owner caused (its stored request policy) and seen beyond the workspace is read by the reviewer whatever the tool declares.
      if (review === "none" && (r.write.policy === null || rows[0]?.visibility === "workspace")) return { decision: "approve", reason: "this tool is declared to need no review" };
      return inner(r);
    },
    registerHostFn(name, args, run, declared, db) {
      if (fns.has(name)) throw new Error(`host function ${name} is already registered`);
      fns.set(name, { args, declared, run, ...(db ? { db } : {}) });
    },
    apps,
    readAs: (by, c, authority) => readAs(by, c, authority),
    // The owner's own page read: the module it asks acts for the owner (`OWNER_CALL`), never for an agent.
    readOwner(c, o) {
      const m = registry.connection(c.connection)?.module;
      return toolHost.readFor(undefined, c, undefined, m ? { module: m.name, agent: OWNER_CALL } : undefined, o);
    },
    registerOpNamespace(prefix, rest) {
      if (ops.has(prefix)) throw new Error(`op namespace ${prefix} is already registered`);
      ops.set(prefix, rest);
    },
    async stop() {
      signin.stop();
      await toolHost.stop();
      mcp.reset();
      await workers.stop();
      await db.close();
    },
  };
}

export { serialQueue } from "./serial.ts"; // test seam: the order a `serial` send group runs in
