import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { read as readEvents, recordNotice, type OwnerNotice } from "../events/index.ts";
import { notifyBrake } from "../notify/index.ts";
import type { AttemptRef, Authority, Refusal, WorkspaceId } from "../kinds/index.ts";
import { authorize, authorizeAgent, holds, type LimitsOf } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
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
import { tooShort } from "./redact.ts";
import { loadSkills, type SkillIndex } from "./skills.ts";
import { pointEntries, rezoneRoutines, type Seed } from "./declarations.ts";
import { authOf, signingSecret } from "./connection.ts";
import { TIER } from "./module.ts";
import { claimPass } from "./claims.ts";
import { codeRefused, KERNEL_DIGEST, loadModules, lockDeclarations, publishOrder, readNamed, refuseModule, publishModule, retractModule, seedKernelModule, settleDeclarations, type LoadedModule, type ModuleDirs, type PinnedDir, type Registry, type SettingsView } from "./registry.ts";
import { dropParked } from "../work/index.ts";
import { fetchLocal, marketplacesOf, pinnedRoots, savedMarketplaces, type FetchOpts, type InstanceAt, type Marketplace } from "./fetch.ts";
import type { AdapterPairing } from "./adapter-client.ts";
import { detectSandbox, devSandbox, type Sandbox } from "./sandbox.ts";
import { defaultServiceUrl, ownServiceUrl, serviceFns } from "./services.ts";
import { answerFns } from "./answers.ts";
import { findFns } from "./finds.ts";
import { stagedFns } from "./staged.ts";
export { CHECK_INPUT_MAX } from "./staged.ts";
export { moduleRetention } from "./retention.ts";
import { accountIdentityFns } from "./account-identity.ts";
import { ownerCode, pairingFns, type Pairing } from "./owner-code.ts";
import { signins, type Signin } from "./signin.ts";
import { shareFns, type MarketplaceHeads, type RepoTrees } from "./share.ts";
import { secretMaps, type SecretMaps } from "./secret-maps.ts";
export { secretMaps, type SecretMaps };
import { reportModuleStatus, reportStatus } from "./status.ts";
import { createToolHost } from "./tools.ts";
import { HostRefused, opNamespaces, OWNER_CALL, startWorkers, type CallBy, type HostFn, type LiveCall, type Workers } from "./workers.ts";
import { errText } from "../kinds/index.ts";

export { adapterClient, adapterKeys, mcpCall, type AdapterAt, type AdapterCall, type AdapterClient } from "./adapter-client.ts";
export { ADDED_MODULE } from "./module.ts";
export { ADDED_CALLBACK, propose, type Added, type AddedAuth, type AddedDef, type AddedTool } from "./added.ts";
export { appLogin, appSchema, appSources, appTokenSecret, mountAppCalls, type Apps } from "./apps.ts";
export { accessView, knownRoles, log as logRole, lockRole, setRole } from "./app-roles.ts";
export { canaryApp, checkTestSession, endTestSession, mintTestSession, TestUser } from "./test-sessions.ts";
export { AppIdentity, MyApps, appUrl, appUrls, createGate, doorService, gateSecret, gateTable, identityKeys, whoIs, myAppsFor, GATE_HEADER, type Gate, type GateDeps } from "./gate.ts";
export { agentSigner, IDENTITY_HEADER, READ_ONLY_MEMBER } from "./app-identity.ts";
export { connectionDir, credentialStore } from "./credentials.ts";
export { createExecutor } from "./executor.ts";
export type { AppMint, AppMints } from "./app-account.ts";
export { planNeed } from "./app-account.ts";
export { checkPlan } from "./plan-check.ts";
export { canRefresh, refresh, SignInError, SignInUnavailable, StoredToken } from "./oauth.ts";
export { createMcp } from "./mcp.ts";
export type { Vault } from "./moddb.ts";
export { MASTER_KEY_FILE, newMasterKey, openVault, readMasterKey, secretPath, type DbVault } from "./vault.ts";
export { netPolicy, type NetPolicy } from "./netpolicy.ts";
export { KIT_KINDS, kitFiles, type KitKind } from "./kits.ts";
export { ownerAction } from "./setup.ts";
export { readOrganisations } from "./organisations.ts";
export { ceilingOf, readRoutineEvent, readSkillTools, syncTeams, type Seed, type Subject } from "./declarations.ts";
export { type LoadedModule, type ModuleDirs, type Registry, type SettingsView } from "./registry.ts";
export { TIER } from "./module.ts";
export { callbackOrigin, redirectOf, resolveRoute, signinOrigin, SIGNIN_LOOPBACK, type Route, type RouteInput } from "./route.ts";
export { authOf, hasSettingRef, resolveConnections, signingSecret, type ConnectionAuth, type ResolvedConnection } from "./connection.ts";
export { KERNEL_DIGEST, loadModules, notReadOnly, readNamed, refuseModule, reservedNameClaim, seedKernelModule } from "./registry.ts";
export { browse, fetchListed, fetchLocal, fetchThirdParty, libraryListings, listedAt, placeLocal, marketplacesOf, pinnedRoots, resolveRef, savedMarketplaces, SHA, sourceOf, type FetchOpts, type Instance, type Listing, type Marketplace, type Run, type Where } from "./fetch.ts";
export { bwrapSandbox, detectSandbox, isolatedRunner, type IsolatedRun, type Sandbox } from "./sandbox.ts";
export { catalogue, suggestions, type Facts, type Suggestion } from "./suggest.ts";
export { consentOf, type Consent, type ConsentLine } from "./consent.ts";
export { asEnv, connectedValue, moduleServices, ownServiceUrl, SERVICE_CORE_SETTINGS, serviceSettings } from "./services.ts";
export { mountSignin, probeAuthorized, signins, type Signin, type SigninCheck } from "./signin.ts";
export { type Pairing } from "./owner-code.ts";
export { accountIdentityFns } from "./account-identity.ts";
export { shareFns, type Finding, type MarketplaceHeads, type RepoTrees } from "./share.ts";
export { LEGACY_SIGNED_OUT, legacySignedOut, markSignedOut, reportNeed, reportStatus, STATUS_COLS, StatusRow, type Status, type StatusReport } from "./status.ts";
export { loadSkills, type Skill, type SkillIndex } from "./skills.ts";
export { oversized } from "./tools.ts";
export { normaliseToolSchema } from "./tool-schema.ts";
export { HostRefused, type InvokeResult, type LiveCall, type Workers } from "./workers.ts";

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
  // The board's https address, if it has one: where a sign-in's vendor may return (route.ts).
  board?: string;
  net?: NetPolicy;
  // While the kernel is held (a cutover or an upgrade before its commit point), no sign-in is refreshed: a vendor that rotates
  // its refresh token would sign out the install that still owns it.
  held?: () => boolean;
  livenessMs?: number;
  // The foreign-runtime adapters' client (Task 8); absent, adapter writes fail before anything is sent.
  adapter?: Executor & { account?(connection: string): Promise<string | undefined>; read?(connection: string, tool: string, args: unknown, timeoutMs?: number): Promise<{ ok: true; result: unknown } | { ok: false; error: string }>; pair?: AdapterPairing };
  // The instance's own rules per agent key (its `agents/<key>.md`), appended to that agent's handbook.
  instance?: { agentRules: Record<string, string> };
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
};
export type ModuleHost = {
  registry: Registry;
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
  refresh(): Promise<void>;
  // The digest a local module's folder has at `sha` of the instance repository (fetched into the pin store), for its pinned source.
  localDigest(name: string, sha: string, url: string): Promise<{ digest: string } | { refused: string }>;
  // A module's setting changed: sessions to the old address end and every tool list is asked for again.
  settingsChanged(): Promise<void>;
  // The install's timezone changed: the routines that run in it move to it.
  timezoneChanged(): Promise<void>;
  credentials: CredentialStore;
  // The modules' JSON-map secrets: which keys are set (never a value) and the owner's write of one entry.
  secretMaps: SecretMaps;
  signin: Signin;
  // The owner's own connections (an MCP server or an HTTP API), served as one kernel-owned module.
  added: Added;
  // Writes one of a loaded module's pasteable secrets (`pasteableSecrets`); an empty value clears it. A secret a
  // connection signs with (its header key or path token) goes to the credential store, bound to that connection.
  saveSecret(module: string, name: string, value: string): Promise<{ ok: true } | Refusal>;
  // Whether a pasteable secret holds a value (never the value): the setup page opens past the steps whose secret is saved.
  secretSaved(module: string, name: string): boolean;
  // The organisations catalogue (`organisations.json` beside the official modules) as the loaded modules resolve it.
  organisations(): OrgEntry[];
  // The official catalogue's manifests (the folder the product ships), read once: what the Library's suggestions choose from.
  catalogue(): Facts[];
  // An organisation's shared values over the owner's own, all or nothing: `set` keeps the owner's value aside the first
  // time; `unset` puts it back (one the owner pasted since stays). A failed write restores everything it touched.
  shareSecrets(set: { module: string; secret: string; value: string }[], unset: { module: string; secret: string }[]): Promise<{ ok: true } | Refusal>;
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
  readOwner(c: { connection: string; tool: string; args: unknown }): Promise<ToolResult>;
  stop(): Promise<void>;
};

/** The secrets the owner may paste for a module: its host-bound `secrets`, its sign-in clients' values and its setup
 *  flows' paste steps. */
export function pasteableSecrets(m: Pick<LoadedModule, "manifest">): string[] {
  const clients = Object.values(m.manifest.connections ?? {}).flatMap((c) => {
    const auth = authOf(c);
    return auth.kind === "oauth" ? [auth.oauth.client?.id_secret, auth.oauth.client?.secret_secret] : [signingSecret(auth)];
  });
  const pasted = (m.manifest.setup_flows ?? []).flatMap((f) => f.steps.map((s) => s.secret));
  return [...new Set([...Object.keys(m.manifest.secrets ?? {}), ...clients, ...pasted].filter((s): s is string => typeof s === "string"))];
}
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
  const decl = { seed: o.seed, ...(o.instance ? { instance: o.instance } : {}), timezone: await o.timezone(), now: o.now ?? (() => new Date()) };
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
      // The loader keeps `none` for the product's own modules.
      if (!TIER[m.tier].liveReviewSetting) continue;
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
      console.error("modhost: the saved marketplaces can't be read", e);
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
  // Where modules are read from now: the folders, with every enabled module's saved pin ahead of them.
  const dirsNow = async (): Promise<ModuleDirs> => ({ ...o.dirs, pinned: [...(await pinnedNow()), ...(o.dirs.pinned ?? [])] });
  const bundles = { lib, out: o.bundleDir ?? join(o.runDir, "bundles"), sdk, builder: new URL("./bundle.ts", import.meta.url).pathname };
  // Where the event log stood before the load: a module revision from here on is applied live (`converge`).
  const headBefore = z.coerce.bigint().parse((await store.pool.query("select coalesce((select position from events.heads where workspace_id = $1), 0) as p", [o.ws])).rows[0]?.p);
  // The owner's connections' module name is the kernel's: no folder may take it. A module recorded under that name
  // before keeps it, and owner-added connections are then not served (said once, loudly).
  const addedTaken = await seedKernelModule(store, o.ws, ADDED_MODULE, []).then(
    () => undefined,
    (err: unknown) => `a module named ${ADDED_MODULE} holds the name the owner's connections use: ${errText(err)}`,
  );
  if (addedTaken) console.error(`modhost: ${addedTaken}`);
  const registry = await loadModules(store, o.ws, await dirsNow(), {
    setting: settingOf,
    bundles,
    sandbox,
    decl,
    prepare: async (m) => {
      const r = await db.provision(m);
      if ("ok" in r) await apps.provision(m.name);
      return r;
    },
  });
  await apps.reconcile();
  modules = registry.modules;
  // Each loaded module's skills loaded at its publish, so the whole index builds.
  const skillIndex = () => loadSkills([...registry.modules.values()].map((m) => ({ module: m.name, dir: m.dir })));
  let skills = skillIndex();
  // Revisions publish one at a time, each against the live revisions. A revision's code is running in a worker before
  // its rows commit, and a published one replaces its predecessor in the registry, the worker's routing and the skill
  // index; a refused one, or one whose code does not start, changes nothing.
  let publishing: Promise<unknown> = Promise.resolve();
  // A running revision whose steps after its code went live have not all succeeded: the next pass runs them again (its
  // digest already runs, so it is not published a second time).
  const unfinished = new Set<string>();
  const finish = async (name: string) => {
    await apps.provision(name);
    await apps.reconcile();
    // A revision may move a connection's endpoint: its saved accounts are checked against the new destination.
    await reconcileBindings();
    // The revision's worker declares its own tools: the catalog reads them before the publish answers (vendors' lists
    // stay on the background refresh).
    await toolHost.refreshStrict(name);
    unfinished.delete(name);
  };
  // `rivals`: the other revisions this pass starts, whose names compete with this one's (claims.ts).
  const publish = (m: LoadedModule, rivals: ReadonlyMap<string, LoadedModule> = new Map()) => {
    const run = publishing.then(async (): Promise<{ ok: true } | { refused: string }> => {
      const refused = m.bundle ? codeRefused(m.tier, sandbox) : undefined;
      if (refused) return { refused };
      const code = await workers.stage(m);
      if ("refused" in code) return code;
      let r: Awaited<ReturnType<typeof publishModule>> | undefined;
      try {
        const opts = { ...decl, all: registry.modules, admitted: registry.modules, settled: true, rivals };
        const published = await publishModule(store, o.ws, m, opts);
        // Its own schema is migrated before its code can be reached, as at load. A migration that fails puts the
        // previous revision's rows back, so its running code keeps its own declarations; a first revision is refused
        // as the loader refuses one.
        r = "refused" in published ? published : await db.provision(m);
        if ("refused" in r && !("refused" in published)) {
          const before = registry.modules.get(m.name);
          if (before) {
            // The running revision's own rows come back against what runs, not this pass's candidates.
            const back = await publishModule(store, o.ws, before, { ...opts, rivals: registry.modules });
            if ("refused" in back) console.error(`modhost: module ${m.name}'s running revision could not be restored: ${back.refused}`);
          } else {
            await refuseModule(store, o.ws, m.name, m.tier, r.refused, m.digest);
            // Contributions adopted by this first revision never reach a module that did not start.
            await settleDeclarations(store, o.ws, registry.modules, decl.seed);
          }
        }
      } finally {
        if (!r || !("ok" in r)) await code.abort();
      }
      if (!("ok" in r)) return r;
      code.commit();
      registry.modules.set(m.name, m);
      registry.resolve();
      // A provider turned on, or one dropping its last connection, settles what other admitted modules declared against it.
      await settleDeclarations(store, o.ws, registry.modules, decl.seed);
      skills = skillIndex();
      unfinished.add(m.name);
      await finish(m.name);
      return r;
    });
    publishing = run.catch(() => undefined);
    return run;
  };
  // A module turned off: nothing recorded reaches it any more, as for a module off at start, and its code leaves its
  // worker (the rest of that worker keeps serving). Leaving the registry last, so a failed step is redone on a retry.
  const unpublish = (m: LoadedModule) => {
    const run = publishing.then(async () => {
      await store.tx((tx) => retractModule(tx, o.ws, m.name));
      const rest = new Map([...registry.modules].filter(([n]) => n !== m.name));
      await settleDeclarations(store, o.ws, rest, decl.seed);
      const { bundle: _code, ...bare } = m;
      const code = await workers.stage(bare);
      if ("refused" in code) throw new Error(`modhost: stopping module ${m.name}'s code failed: ${code.refused}`);
      code.commit();
      registry.modules.delete(m.name);
      registry.resolve();
      unfinished.delete(m.name);
      skills = skillIndex();
      await apps.reconcile();
    });
    publishing = run.catch(() => undefined);
    return run;
  };
  // The owner's on/off and pin (`module.changed`, which every `module` revision appends): the host reads those events
  // from where it stood before its load and converges each named module on its row now. A module turned on, or pinned
  // elsewhere, is read again as a load reads it and published (several in the loader's order); one refused keeps its
  // reason on its row, and a refused new pin leaves the running revision as it was. A module with a foreign runtime
  // (`services`) changes at the next start, beside its container. Answers the modules it started or stopped; one that
  // failed is tried again on the next pass.
  const ModRow = z.object({ tier: z.enum(["official", "local", "third-party"]), enabled: z.boolean(), source: z.unknown() });
  let cursor = headBefore;
  // A list setting some module's grants follow changed and its reseed has not succeeded yet.
  let regrant = false;
  // A pin the load could not fetch (the network, or a setting the kernel had not read yet) is tried again by the first pass.
  const retry = new Set<string>(unfetched);
  let converging: Promise<unknown> = Promise.resolve();
  const converge = () => {
    const run = converging.then(async () => {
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
          if (page.prunedThrough > cursor) cursor = page.prunedThrough;
        }
        for (const e of page.rows) {
          const m = z.object({ module: z.string() }).safeParse(e.body);
          if (m.success) names.add(m.data.module);
          if (e.kind === "settings.changed" && z.object({ subjects: z.array(z.string()) }).safeParse(e.body).data?.subjects.some((s) => followed.has(s))) regrant = true;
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
          if (live?.manifest.services) continue;
          if (!row.success || !row.data.enabled) {
            if (live) {
              await unpublish(live);
              changed.push(name);
            } else await store.tx((tx) => dropParked(tx, o.ws, name));
            continue;
          }
          const found = await readNamed(store, o.ws, await dirsNow(), name, { bundles, sandbox });
          if (found?.module?.manifest.services) continue;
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
          console.error(`modhost: module ${name} did not converge on its row; it is tried again`, err);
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
          console.error(`modhost: module ${name}'s revision runs but its apps, bindings or tools are not updated; it is tried again`, err);
        }
      }
      // Names two candidates claim go by the one claim rule before anything publishes. A candidate refused (a name another
      // module held, or its own publish) is tried once more after the rest of the pass: the holder may drop that name in a
      // revision later in this same pass, and only then is the claim free.
      const start = async (pass: ReadonlyMap<string, LoadedModule>, last: boolean) => {
        const again: LoadedModule[] = [];
        let refusedNow = false;
        let claimed;
        try {
          claimed = await claimPass(store, o.ws, pass, registry.modules, last);
        } catch (err) {
          for (const name of pass.keys()) retry.add(name);
          console.error("modhost: the modules' names could not be claimed; they are tried again", err);
          return again;
        }
        const refuse = async (m: LoadedModule, why: string) => {
          if (!last) return void again.push(m);
          refusedNow = true;
          // A holder whose own publish failed this pass is retried, so keep this one in the pass that retries it.
          if (retry.size) retry.add(m.name);
          await refused(m.name, m.tier, why, m.digest);
        };
        for (const m of publishOrder([...claimed.kept.values()])) {
          try {
            const res = await publish(m, claimed.kept);
            if ("refused" in res) await refuse(m, res.refused);
            else {
              registry.refused.delete(m.name);
              changed.push(m.name);
            }
          } catch (err) {
            retry.add(m.name);
            // Still a claimant in the pass's last try, so a lower one never takes its names meanwhile.
            if (!last) again.push(m);
            console.error(`modhost: module ${m.name} did not start; it is tried again`, err);
          }
        }
        // In the last try, a winner refused here frees its names: the candidates it beat get the last try again.
        if (last && refusedNow) return claimed.lost.map(({ m }) => m);
        for (const { m, why } of claimed.lost) await refuse(m, why);
        return again;
      };
      for (let left = await start(new Map(starting.map((m) => [m.name, m])), false); left.length; ) left = await start(new Map(left.map((m) => [m.name, m])), true);
      // A followed list setting changed: every module agent's grants are seeded again against it.
      // Kept until it succeeds: a failed pass is tried again with the next.
      if (regrant) {
        try {
          await settleDeclarations(store, o.ws, registry.modules, decl.seed);
          regrant = false;
        } catch (err) {
          console.error("modhost: the grants a list setting drives were not seeded; they are tried again", err);
        }
      }
      return { changed, retry: retry.size > 0 || regrant };
    });
    converging = run.catch(() => undefined);
    return run;
  };
  // A module that can't start: a running one keeps its revision, one not running records why on its row.
  const refused = async (name: string, tier: LoadedModule["tier"], why: string, digest?: string) => {
    if (registry.modules.has(name)) return console.error(`modhost: module ${name}'s new source is refused, its running revision stays: ${why}`);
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
      const v = await store.tx(async (tx) => authorize(tx, ref, c, await o.limits(tx, ref.ws)));
      if (v.kind === "refused") return v;
      if (v.access !== "read") return { kind: "refused", code: "not_wired", why: "a write from module code inside an attempt is a returned call effect (phase 4), not an inline call" };
      const r = await toolHost.readFor(ref, c, call);
      const after = await store.tx(async (tx) => authorize(tx, ref, c, await o.limits(tx, ref.ws)));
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
    if (typeof as !== "string") return { kind: "refused", code: "no_identity", why: `module ${call.module.name} declares no calls.as agent for calls outside an attempt` };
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
      const limit = await notifyBrake(tx, ref.ws, { agent: ref.agent, task: ref.task, kind: n.notice.kind, now: (o.now ?? (() => new Date()))(), timezone: decl.timezone, key: { source: n.module, id: `notice:${ref.task}:${n.key}` } });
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
  const reconcileBindings = async () => {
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
        if (row?.status === "connected" && !fits) await reportStatus(tx, o.ws, name, { status: "needs_connect", unbound: true, ...(changed ? { problem: `Your ${registry.connection(name)?.decl.title ?? registry.connection(name)?.module.manifest.title ?? name} app changed since it was connected: Connect again` } : {}) });
        else if (row?.status === "needs_connect" && fits && (row.unbound === true || mapped(name))) await reportStatus(tx, o.ws, name, { status: "connected" });
      });
    }
  };
  // Against the settings as they read now: a reload since the load is not missed.
  registry.resolve();
  await reconcileBindings();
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
  for (const [k, f] of serviceFns({ urlOf: o.serviceUrl ?? defaultServiceUrl, vault: o.vault })) fns.set(k, f);
  for (const [k, f] of Object.entries(pairingFns({ store, ws: o.ws, registry }))) fns.set(k, f);
  for (const [k, f] of Object.entries(accountIdentityFns({ store, ws: o.ws }))) fns.set(k, f);
  for (const [k, f] of Object.entries(answerFns({ store, ws: o.ws }))) fns.set(k, f);
  for (const [k, f] of Object.entries(findFns({ store, ws: o.ws }))) fns.set(k, f);
  for (const [k, f] of Object.entries(stagedFns({ store, ws: o.ws }))) fns.set(k, f);
  // The entries other modules contribute to one of the calling module's own points.
  fns.set("points.read", {
    db: true,
    args: z.object({ point: z.string() }),
    declared: (m) => m.manifest.points !== undefined,
    run: async (call, a) => {
      const { point } = z.object({ point: z.string() }).parse(a);
      if (!call.module.manifest.points || !Object.hasOwn(call.module.manifest.points, point)) throw new HostRefused(`point ${point} is not declared by module ${call.module.name}`);
      return store.tx((tx) => pointEntries(tx, o.ws, call.module, point));
    },
  });

  // The workspace's team directory, for module code that routes work: each agent's key, name, description and whether
  // it is enabled, with the asked connections whose events it may read. A connection with a declared source is read
  // through that source's designated read tools; one without, through any of its read tools.
  const Directory = z.object({ connections: z.array(z.string().min(1)).max(50).default([]) });
  fns.set("agents.directory", {
    db: true,
    args: Directory,
    declared: (m) => m.manifest.agents !== undefined || m.manifest.calls !== undefined,
    run: async (_call, a) => {
      const { connections } = Directory.parse(a);
      const designated = (c: string): string[] | null => {
        const owner = [...registry.modules.values()].find((x) => x.manifest.connections?.[c]);
        const entries = Object.values(owner?.manifest.sources ?? {}).filter((e) => e.connection === c);
        return entries.length ? entries.flatMap((e) => e.reads) : null;
      };
      const { rows } = await store.pool.query(
        `select a.key, a.name, a.description, a.enabled, coalesce(array_agg(distinct g.connection || '.' || g.tool) filter (where g.tool is not null and t.access = 'read' and t.drift is null), '{}') as reads
         from core.agents a left join core.grants g on g.workspace_id = a.workspace_id and g.agent_id = a.id and g.connection = any($2)
         left join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
         where a.workspace_id = $1 group by a.workspace_id, a.id order by a.key`,
        [o.ws, connections],
      );
      const Agent = z.object({ key: z.string(), name: z.string(), description: z.string(), enabled: z.boolean(), reads: z.array(z.string()) });
      return rows.map((r) => {
        const x = Agent.parse(r);
        const may = connections.filter((c) => {
          const held = x.reads.filter((t) => t.startsWith(`${c}.`)).map((t) => t.slice(c.length + 1));
          const d = designated(c);
          return d === null ? held.length > 0 : held.some((t) => d.includes(t));
        });
        return { key: x.key, name: x.name, description: x.description, enabled: x.enabled, reads: may };
      });
    },
  });

  // Where the sandbox can't start, the registry refused every module with code, so no worker is spawned at all.
  const workers = startWorkers({
    registry,
    runDir: o.runDir,
    lib,
    sandbox: "unavailable" in sandbox ? devSandbox() : sandbox,
    livenessMs: o.livenessMs ?? 5_000,
    mint: o.mint,
    verify: o.verify,
    hostFns: fns,
    ops,
    hung: (module, kills) => {
      if (kills < HUNG_KILLS) return;
      void store
        .tx((tx) => reportModuleStatus(tx, o.ws, module, { status: "problem", problem: "keeps hanging" }))
        .catch((err: unknown) => console.error("modhost: recording a hanging module failed", err));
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
  const toolHost = createToolHost({ store, ws: o.ws, registry, workers, mcp, net, credentials, creds, ...(o.mints ? { mints: o.mints } : {}), ...(o.adapter?.account ? { adapterAccount: o.adapter.account } : {}), ...(o.adapter?.read ? { adapterRead: o.adapter.read } : {}) });
  const executor = createExecutor({ store, ws: o.ws, registry, workers, mcp, net, credentials, creds, ...(o.mints ? { mints: o.mints } : {}), vault: o.vault, ...(o.board ? { board: httpsBoard(o.board).origin } : {}), ...(o.adapter ? { adapter: o.adapter } : {}), saveSecret: (module, name, value) => ownSecret(module, name, value) });
  const added = addedConnections({ store, ws: o.ws, vault: o.vault, net, creds, runDir: o.runDir, publish, refreshTools: (connection) => toolHost.refresh({ live: true, connection }), resetSessions: (c) => mcp.reset(c), ...(addedTaken ? { unavailable: addedTaken } : {}) });
  const mine = addedTaken ? undefined : await added.module();
  if (mine && "kind" in mine) console.error(`modhost: the owner's connections can't be served: ${mine.why}`);
  else if (mine) {
    // A start never fails on it: the failure is logged, and the module's next change publishes it again.
    const r = await publish(mine).catch((err: unknown) => ({ refused: errText(err) }));
    if ("refused" in r) console.error(`modhost: the owner's connections can't be served: ${r.refused}`);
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
    ...(o.board ? { board: httpsBoard(o.board) } : {}),
    probe: (connection, tool, args) => toolHost.readFor(undefined, { connection, tool, args }),
    setting: (module, key) => declaredSetting.get(module, key),
    saveSecret: (module, name, value) => ownSecret(module, name, value),
    shared: (module, idSecret) => sharedApp({ store, ws: o.ws, vault: o.vault, orgs: () => readOrganisations(join(o.dirs.official, "organisations.json"), registry.modules.values()) }, module, idSecret),
  });

  // The connections of a module that sign with one of its secrets (a key header or a path token).
  const signingWith = (module: string, name: string) => Object.entries(registry.modules.get(module)?.manifest.connections ?? {}).filter(([, c]) => signingSecret(authOf(c)) === name);
  // A secret a connection signs with is a credential, held to a credential's shortest length; an empty one clears it.
  const shortCredential = (module: string, name: string, value: string): Refusal | undefined => {
    const why = value && signingWith(module, name).length ? tooShort(value) : undefined;
    return why ? { kind: "refused", code: "invalid", why } : undefined;
  };
  // A pasteable secret's one writer; a connection signing with it holds it as its credential too.
  const writeSecret = async (module: string, name: string, value: string): Promise<{ ok: true }> => {
    const signs = signingWith(module, name);
    // Read only by the kernel (a sign-in client, a host-bound header the worker's calls carry); never returned.
    if (value) await o.vault.put(`secrets/${module}/${name}`, value);
    // Cleared in place (an empty file reads as unset): a container that mounted the file keeps reading the same inode when a value is pasted again.
    else if (o.vault.get(`secrets/${module}/${name}`) !== undefined) await o.vault.put(`secrets/${module}/${name}`, "");
    // A connection signing with it holds it as its credential too, so it reads connected (or, cleared, signed out).
    for (const [connection] of signs) {
      if (value) await creds.put(connection, "default", { access_token: value });
      else for (const a of await creds.accounts(connection)) await creds.remove(connection, a.account);
    }
    // A sign-in client's id may be what the saved accounts were granted to.
    await reconcileBindings();
    return { ok: true };
  };
  const asideOf = (module: string, name: string) => `secrets-aside/${module}/${name}`;
  // The owner's own value now (pasted, or issued by the vendor to the owner's own press): an organisation's later return to own apps keeps it.
  const ownSecret = async (module: string, name: string, value: string): Promise<{ ok: true } | Refusal> => {
    const m = registry.modules.get(module);
    if (!m || !pasteableSecrets(m).includes(name)) return { kind: "refused", code: "not_found", why: `${module} declares no secret ${name}` };
    const short = shortCredential(module, name, value);
    if (short) return short;
    // A value of the wrong shape (a rotating `xoxe.xoxb-` where a lasting bot token belongs) is refused, never saved; an empty one clears it.
    const pattern = m.manifest.secrets?.[name]?.shape?.pattern;
    if (pattern && value && !new RegExp(pattern).test(value)) return { kind: "refused", code: "invalid", why: `${name} doesn't have its declared shape` };
    await o.vault.remove(asideOf(module, name));
    return writeSecret(module, name, value);
  };

  return {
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
    refresh: () => toolHost.refresh(),
    localDigest: async (name, sha, url) => {
      if (!o.pins) return { refused: "this install keeps no pin store" };
      const got = await fetchLocal(o.pins.fetch, o.pins.root, { url }, name, sha);
      return "refused" in got ? got : { digest: got.digest };
    },
    settingsChanged: async () => {
      registry.resolve();
      mcp.reset();
      await toolHost.refresh();
      await reconcileBindings();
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
    secretMaps: secretMaps(o.vault),
    signin,
    added,
    saveSecret: ownSecret,
    secretSaved: (module, name) => (o.vault.get(`secrets/${module}/${name}`) ?? "") !== "",
    organisations: () => readOrganisations(join(o.dirs.official, "organisations.json"), registry.modules.values()),
    catalogue: () => (shipped ??= catalogue(o.dirs.official)),
    async shareSecrets(set, unset) {
      for (const c of [...set, ...unset]) {
        const m = registry.modules.get(c.module);
        if (!m || !pasteableSecrets(m).includes(c.secret)) return { kind: "refused", code: "not_found", why: `${c.module} declares no secret ${c.secret}` };
      }
      for (const c of set) {
        const short = shortCredential(c.module, c.secret, c.value);
        if (short) return short;
      }
      const touched = [...set, ...unset].map((c) => ({ ...c, value: o.vault.get(`secrets/${c.module}/${c.secret}`), aside: o.vault.get(asideOf(c.module, c.secret)) }));
      try {
        for (const c of set) {
          if (o.vault.get(asideOf(c.module, c.secret)) === undefined) await o.vault.put(asideOf(c.module, c.secret), JSON.stringify({ v: o.vault.get(`secrets/${c.module}/${c.secret}`) ?? null }));
          await writeSecret(c.module, c.secret, c.value);
        }
        for (const c of unset) {
          const aside = o.vault.get(asideOf(c.module, c.secret));
          if (aside === undefined) continue;
          await writeSecret(c.module, c.secret, z.object({ v: z.string().nullable() }).parse(JSON.parse(aside)).v ?? "");
          await o.vault.remove(asideOf(c.module, c.secret));
        }
        return { ok: true };
      } catch (e) {
        for (const t of touched.reverse()) {
          await writeSecret(t.module, t.secret, t.value ?? "");
          if (t.aside === undefined) await o.vault.remove(asideOf(t.module, t.secret));
          else await o.vault.put(asideOf(t.module, t.secret), t.aside);
        }
        return { kind: "refused", code: "refused", why: `the organisation's values could not be saved: ${errText(e)}` };
      }
    },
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
        const [own, tool] = ref.includes(".") ? ref.split(".") : [connection, ref];
        const m = registry.connection(connection)?.module;
        const r = await toolHost.readFor(undefined, { connection: own ?? connection, tool: tool ?? ref, args }, undefined, m ? { module: m.name, agent: OWNER_CALL } : undefined);
        return r.kind === "ok" ? r.result : undefined;
      },
    }),
    review: (inner) => async (r) => {
      // This host's workspace only; a write it can't find there goes to the owner, the strictest rule.
      const { rows } = await store.pool.query(
        "select t.review from core.writes w join core.tools t on t.workspace_id = w.workspace_id and t.connection = w.connection and t.tool = w.tool where w.workspace_id = $1 and w.id = $2",
        [o.ws, r.write.id],
      );
      const review = (rows[0] ? liveReview(r.write.connection, r.write.tool) : undefined) ?? z.enum(["ai", "owner", "none"]).catch("owner").parse(rows[0]?.review);
      if (review === "owner") return { decision: "escalate", reason: "this tool always goes to the owner" };
      if (review === "none") return { decision: "approve", reason: "this tool is declared to need no review" };
      return inner(r);
    },
    registerHostFn(name, args, run, declared, db) {
      if (fns.has(name)) throw new Error(`host function ${name} is already registered`);
      fns.set(name, { args, declared, run, ...(db ? { db } : {}) });
    },
    apps,
    readAs: (by, c, authority) => readAs(by, c, authority),
    // The owner's own page read: the module it asks acts for the owner (`OWNER_CALL`), never for an agent.
    readOwner(c) {
      const m = registry.connection(c.connection)?.module;
      return toolHost.readFor(undefined, c, undefined, m ? { module: m.name, agent: OWNER_CALL } : undefined);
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

