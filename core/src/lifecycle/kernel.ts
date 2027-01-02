import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { toolsOf } from "@aidenhq/core-sdk";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appsPart } from "../apps/index.ts";
import { boardPart, firstRunRoutes } from "../board/index.ts";
import { isCoreTool } from "../tool-rows/index.ts";
import { search } from "../search/index.ts";
import { WorkspaceId, log as kernelLog, refuse } from "../kinds/index.ts";
import { wireName } from "../kinds/telemetry.ts";
import { zoneOr } from "../schedule/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR, type Facts } from "../loop/index.ts";
import { adapterClient, detectSandbox, settleUnsplitCaches, isolatedRunner, markSignedOut, statusWriter, netPolicy, ownServiceUrl, placeLocal, type AdapterAt, type FetchOpts, type ModuleHost, type Registry, type Signin } from "../modhost/index.ts";
import { modelHasWorked, providerReadiness } from "../board/index.ts";
import { activeFromSettings, createChatGPT, EMBEDDING_MODEL, createClaude, createModels, createOpenRouter, createOpenRouterSpeech, keyCheck, launcherClaudeBox, PROVIDER_CONNECTIONS, providerSignin, type ProviderId } from "../models/index.ts";
import { telemetryConsent, type SettingsView } from "../settings/index.ts";
import { catalogsLoaded, configuredModels, hostSources, mountBusy, mountDrain, openCanaryTargets, proofResults, proveRelease, providerConnected, settleCanary, startBoxProof, startCanary, startCore } from "../runtime/index.ts";
import { codePart, computersOpts, githubCodeHost, installApps, listedRepos, provisionInstanceRepo, repoSettings, launcherApps, launcherClient, launcherJobs, reviewTargetsFrom, runCanary } from "../code/index.ts";
import { mountOps, readAgents, startMetrics } from "../ops/index.ts";
import { MIGRATION_FILE, migrate, openStore, type Store } from "../store/index.ts";
import type { Writes } from "../writes/index.ts";
import { drain, markDrain } from "./drain.ts";
import { createLifecycle, mountLifecycle } from "./open.ts";
import { checkMissingSkills, checkPinDrift, checkRefusedModules } from "./module-compat.ts";
import { singleFlight, within } from "../proc/index.ts";
import { ownerNotice, ownerUpdates, startUpdates, updaterFor } from "./updates.ts";
import { upgradeProblems } from "./problems.ts";
import { deployPort, PRODUCT_REPO } from "./updater-client.ts";
import { startTelemetry } from "./telemetry.ts";
import { startHealthTelemetry } from "./telemetry-health.ts";
import { startBoardHealth } from "./telemetry-board.ts";
import { reportProblems } from "./telemetry-report.ts";
import { envVault } from "./links.ts";

type Env = Record<string, string | undefined>;
const packaged = new URL("../../migrations/", import.meta.url);

const ADAPTER_PORT = 8090;

/** Where a connection's adapter listens: the compose service the updater placed for it, reached by the transport service's name on the
 * internal network (the service carries that name as an alias). Absent until the module host has loaded the manifests. */
function adapterAt(registry: Registry | undefined, connection: string): AdapterAt | undefined {
  const auth = registry?.connection(connection)?.auth;
  return auth?.kind === "pairing" ? { service: auth.service, url: `http://${auth.service}:${ADAPTER_PORT}/mcp` } : undefined;
}

// Adapter tool schemas come from their MCP tools/list; ask now and on the minute pass, since an adapter may still be starting.
function refreshAdapters(modules: ModuleHost | undefined): void {
  if (!modules) return;
  for (const m of modules.registry.modules.values()) {
    for (const [connection, c] of Object.entries(m.manifest.connections ?? {})) {
      if (c.transport.kind === "adapter") void modules.refresh({ live: true, connection });
    }
  }
}

/** The database seam the vector extension upgrade reads and writes, narrowed so its decision is testable without a server. */
/** How often a saved model key nothing has proven yet is checked again. */
const KEY_RECHECK_MS = 5 * 60_000;
export type VectorRow = { installed?: string; available?: string; path?: string | null };
export type VectorDb = { query(text: string, values?: unknown[]): Promise<{ rows: VectorRow[]; rowCount: number | null }> };

/** Update pgvector after the updater has replaced the Postgres container. A migration runs against the old server, where the
 * extension's new script is absent; every later kernel start checks the server it actually reached. A server that still runs
 * 0.8.7, or one rolled back after the upgrade, has no forward path and is left alone. */
export async function upgradeVector(db: VectorDb): Promise<string | undefined> {
  const present = await db.query(
    `select e.extversion as installed, a.default_version as available
       from pg_extension e
       join pg_available_extensions a on a.name = e.extname
      where e.extname = 'vector'`,
  );
  const v = present.rows[0];
  if (!v?.installed || !v.available || v.installed === v.available) return undefined;
  const path = await db.query("select path from pg_extension_update_paths('vector') where source = $1 and target = $2", [v.installed, v.available]);
  if (!path.rows[0]?.path) return undefined;
  await db.query("alter extension vector update");
  return v.available;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** The `timezone` setting the schedules and the owner's day use; UTC only until the owner has saved one. */

/** The facts every agent's prompt carries: the agents org, product and instance repos are the same live settings the push scope and apps read; the owner's name, timezone and time format are read at each run, so a change applies to the next one. */
export const kernelFacts = (get: (key: string) => unknown, repos: Pick<ReturnType<typeof repoSettings>, "agentsOrgs" | "productRepo" | "instanceRepo">) => (): Facts => {
  const productRepo = repos.productRepo();
  const instanceRepo = repos.instanceRepo();
  return {
    ownerName: text(get("owner_name")) ?? "Owner",
    timezone: zoneOr(get("timezone")),
    timeFormat: get("time_format") === "24h" ? "24h" : "12h",
    agentsOrgs: repos.agentsOrgs(),
    ...(productRepo ? { productRepo } : {}),
    ...(instanceRepo ? { instanceRepo } : {}),
  };
};

/** The packaged migrations, plus (tests only) the files in `AIDENHQ_MIGRATIONS_EXTRA` merged into one directory. */
/** The kernel's run dir: its sockets and run-time files. */
export const kernelRunDir = (env: Env): string => env.AIDENHQ_RUN_DIR ?? join(tmpdir(), "aidenhq-run");

export function migrationsDir(env: Env): URL {
  const extra = env.AIDENHQ_MIGRATIONS_EXTRA;
  if (!extra) return packaged;
  const merged = mkdtempSync(join(tmpdir(), "aidenhq-migrations-"));
  const migrations = new Set([...readdirSync(packaged), ...readdirSync(extra)].filter((n) => MIGRATION_FILE.test(n)));
  for (const [from, files] of [[packaged.pathname, readdirSync(packaged)], [extra, readdirSync(extra)]] as const) {
    const copy = (n: string) => migrations.has(n) || (n.endsWith(".accepted") && migrations.has(n.slice(0, -".accepted".length)));
    for (const f of files.filter(copy)) copyFileSync(join(from, f), join(merged, f));
  }
  return new URL(`file://${merged}/`);
}

/** The Library's module fetch: the pinned git cache under `<data>/modules-cache`, plus the install's credential when it has one. */
export function libraryFetch(dataDir: string, credential?: (url: string) => Promise<string | undefined>): FetchOpts {
  return { cacheDir: join(dataDir, "modules-cache"), ...(credential ? { credential } : {}) };
}

/** The install's credential for a repository the owner named, looked up by the https URL the fetch names. */
export function libraryCredential(codeHost: { as(repo: string, access: "read"): Promise<{ token: string }> }): (url: string) => Promise<string | undefined> {
  return async (url) => {
    const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1];
    return repo ? (await codeHost.as(repo, "read")).token || undefined : undefined;
  };
}

/** `aidenhq migrate`: one transaction under the advisory lock, then the install's one workspace row (idempotent). */
export async function runMigrate(env: Env): Promise<string[]> {
  const owner = openStore(env.DATABASE_URL ?? "", { role: "owner" });
  try {
    const { applied } = await migrate(owner, migrationsDir(env));
    await owner.pool.query("insert into core.workspaces (id) select gen_random_uuid() where not exists (select 1 from core.workspaces)");
    return applied;
  } finally {
    await owner.close();
  }
}

// Migrations are the updater's step (dump, then `aidenhq migrate`), never a held kernel's: one still pending here means the
// updater skipped it, and applying it now would be a migration with no dump behind it.
async function assertMigrated(databaseUrl: string, dir: URL) {
  const owner = openStore(databaseUrl, { role: "owner" });
  try {
    const done = await owner.pool.query("select name from core_meta.migrations").then((r) => new Set<string>(r.rows.map((x: { name: string }) => x.name)), () => new Set<string>());
    const pending = readdirSync(dir).filter((f) => MIGRATION_FILE.test(f) && !done.has(f));
    if (pending.length) throw new Error(`migrations are pending (${pending.join(", ")}): the updater runs \`aidenhq migrate\` before it starts a kernel`);
  } finally {
    await owner.close();
  }
}

/** The checkpoint's settle (K96): stored state only an older kernel wrote, put in today's shape so the release after the checkpoint can
 * drop the code that reads the old one. Idempotent; each part is logged when it changed something. It runs while held: every release
 * a rollback can reach (the stop's `min_from` and later) already reads the shapes it writes. */
async function settleCheckpoint(writes: Pick<Writes, "releaseParked">, creds: Pick<ModuleHost["credentials"], "restampAll"> | undefined): Promise<void> {
  const parked = await writes.releaseParked();
  if (parked) kernelLog("error", "kernel", `released ${parked} runs parked on a delivery`);
  const restamped = (await creds?.restampAll()) ?? 0;
  if (restamped) kernelLog("error", "kernel", `restamped ${restamped} saved sign-ins in today's shape`);
}

/** OpenRouter's own answer to a key, which costs nothing: its status, undefined when it gave none. */
const openRouterKeyStatus = (key: string): Promise<number | undefined> =>
  fetch("https://openrouter.ai/api/v1/key", { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) }).then((r) => r.status, () => undefined);
/** Only a rejection (401 or 403) refuses a key; an unreachable service passes, so an offline install can finish. */
const openRouterAccepts = async (key: string): Promise<boolean> => ![401, 403].includes((await openRouterKeyStatus(key)) ?? 0);

/** Boot stages in order, each with the time since the one before; the first is the process start to `runKernel`. */
export function bootStages(now: () => number = performance.now.bind(performance), sinceStart = () => process.uptime() * 1000) {
  const stages: [string, number][] = [["process", Math.round(sinceStart())]];
  let last = now();
  return {
    lap(name: string) {
      const t = now();
      stages.push([name, Math.round(t - last)]);
      last = t;
    },
    summary: () => `${stages.reduce((n, [, ms]) => n + ms, 0)} ms (${stages.map(([name, ms]) => `${name} ${ms}`).join(", ")})`,
  };
}

/** `aidenhq kernel`: a held kernel that reports `prepared`, opens when its release has a reopen row, and drains on SIGTERM. */
export async function runKernel(env: Env): Promise<void> {
  const release = env.AIDENHQ_RELEASE;
  if (!release) throw new Error("AIDENHQ_RELEASE names this kernel's release; the updater's compose file sets it");
  const boot = bootStages();
  const databaseUrl = env.DATABASE_URL ?? "";
  const dir = migrationsDir(env);
  await assertMigrated(databaseUrl, dir);
  boot.lap("migrations check");
  const sandbox = detectSandbox();
  // No worker may run unsandboxed: without a sandbox the kernel never reports prepared.
  if ("unavailable" in sandbox) throw new Error(sandbox.unavailable);
  // The development sandbox (macOS) runs official code unsandboxed: the kernel entry accepts only the real one.
  if (sandbox.sandbox.kind !== "bwrap") throw new Error("the kernel needs the bubblewrap sandbox; the development sandbox is for tests only");

  const lcStore = openStore(databaseUrl);
  const owner = openStore(databaseUrl, { role: "owner" });
  const ws = WorkspaceId.parse((await owner.pool.query("select id from core.workspaces order by created_at limit 1")).rows[0]?.id);
  const vector = await upgradeVector(owner.pool);
  if (vector) kernelLog("error", "kernel", `the vector extension was updated to ${vector}`);
  await owner.close();
  boot.lap("workspace and vector");
  // Every secret decrypted now: a wrong or missing master key stops the start here, before anything could mint a replacement.
  const vault = await envVault(env, lcStore, ws, { listen: true });
  const secret = (name: string) => {
    const v = vault.get(name);
    if (v === undefined) throw new Error(`the vault has no secret ${name}`);
    return v;
  };
  boot.lap("vault");
  const lifecycle = createLifecycle(lcStore, release);

  const openrouter = createOpenRouter({ secret: { secret: (n) => vault.get(n) } });
  const chatgpt = createChatGPT({ store: { secret: (n) => vault.get(n), saveSecret: (n, v) => (v ? vault.put(n, v) : vault.remove(n)) }, log: (m, f) => kernelLog("error", "lifecycle", m, f ?? ""), now: Date.now, held: () => !lifecycle.isOpen() });
  // Claude on the owner's plan runs in the launcher's claude box, so it is offered only where the launcher runs computers.
  const launcherUrl = env.AIDENHQ_LAUNCHER_URL;
  const launcherKey = env.AIDENHQ_LAUNCHER_KEY_FILE;
  const claudeBox = launcherUrl && launcherKey && env.AIDENHQ_COMPUTER_IMAGE ? launcherClaudeBox({ url: launcherUrl, key: () => readFileSync(launcherKey, "utf8").trim() }) : undefined;
  const claude = claudeBox ? createClaude({ spawn: claudeBox.spawn, log: (m, f) => kernelLog("error", "lifecycle", m, f ?? ""), now: Date.now, warm: true }) : undefined;
  // The owner's provider and picks are live settings, read through the settings view once the core has started it.
  let view: SettingsView | undefined;
  const chosen = activeFromSettings((k) => view?.get(ws, k));
  const models = createModels({
    providers: [openrouter, chatgpt, ...(claude ? [claude] : [])],
    active: (of) => (view ? chosen(of) : undefined),
    // OpenRouter is the default and fails loudly at the vendor without its key; a plan provider must be signed in.
    ready: (id) => (id === "openrouter" ? Promise.resolve(undefined) : providerReadiness(lcStore, ws, { id: id === "chatgpt" ? "chatgpt" : "claude", label: id === "chatgpt" ? "ChatGPT" : "Claude" })),
    // A revoked or expired login or key reads as needing a reconnect, as a failed Test does (Get started asks for the model again until it is).
    // A failure from a call that began before the owner's latest sign-in says nothing about the new login.
    authFailed: (id, startedAt) => lcStore.tx((tx) => markSignedOut(tx, ws, id, startedAt)),
    log: (m, f) => kernelLog("error", "lifecycle", m, f ?? ""),
    // Each provider's last good price list survives a restart, so a start whose provider is slow still has prices.
    catalogs: {
      load: async (provider, account) => (await lcStore.tx((tx) => tx.query("select models from core.model_catalogs where workspace_id = $1 and provider = $2 and account = $3", [ws, provider, account]))).rows[0]?.models,
      save: async (provider, account, list) => void (await lcStore.tx((tx) => tx.query("insert into core.model_catalogs (workspace_id, provider, account, models, fetched_at) values ($1, $2, $3, $4, now()) on conflict (workspace_id, provider, account) do update set models = excluded.models, fetched_at = excluded.fetched_at", [ws, provider, account, JSON.stringify(list)]))),
    },
  });
  // The pasted key the Connections door saves: checked on its own (a provider built around the candidate), then kept.
  const keyed = openrouter.key;
  // One sign-in state for the process (a Claude login's generation, keys saving): the Board and first run
  // both reach the same workspace's rows, so a sign-out on one is seen by a check another began.
  let signins: ReturnType<typeof providerSignin> | undefined;
  const provider = (store: Store) =>
    (signins ??= providerSignin({
      store,
      report: statusWriter(store),
      credentials: { secret: (n) => vault.get(n), saveSecret: (n, v) => (v ? vault.put(n, v) : vault.remove(n)) },
      now: () => Date.now(),
      log: (m, f) => kernelLog("error", "lifecycle", m, f ?? ""),
      // A new or removed login: the warm process started on the old one goes.
      ...(claudeBox ? { claude: { spawn: claudeBox.spawn, changed: () => claude?.close?.() } } : {}),
      ...(keyed ? { keys: { openrouter: { secret: keyed.secret, check: keyCheck((key) => createOpenRouter({ secret: { secret: (n) => (n === keyed.secret ? key : vault.get(n)) } })), accepts: async (key) => (await openRouterKeyStatus(key)) === 200 } } } : {}),
    }));
  // The agents org, the instance repo and the product repo are the owner's settings (the github module's `github_fleet_org` and
  // `github_product_repo`, the core's `instance_repo`), read live like every setting.
  const repos = repoSettings((k) => view?.get(ws, k));
  const { agentsOrgs } = repos;
  const isolated = isolatedRunner();
  // web.fetch reaches the public web only: the module host's address check runs on every socket it opens.
  const net = netPolicy();
  const loop = createLoop({
    models,
    prompts: loadPrompts(PROMPTS_DIR),
    skills: () => new Map(),
    guides: () => new Map(),
    facts: kernelFacts((k) => view?.get(ws, k), repos),
    modules: () => [],
    now: () => new Date(),
    log: (m, f) => kernelLog("error", "lifecycle", m, f ?? ""),
    ...(isolated ? { isolated } : {}),
    searchTasks: async (tx, ws, q, o) => (await search(tx, WorkspaceId.parse(ws), q, { ...o, vector: null, model: EMBEDDING_MODEL })).rows,
    fetchPage: (url, o) => net.request(url, { method: "GET", headers: { accept: "text/html, text/plain, application/pdf;q=0.9, */*;q=0.5" }, ...o }),
  });
  const runDir = kernelRunDir(env);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  // The updater's socket (mounted in the release topology): host settings are pushed through it and updates asked of it.
  // The foreign-runtime adapters (Telegram, WhatsApp): the client signs each write and binds it to the account the adapter is signed
  // in as. It finds its adapters in the module host's registry, set once the core is up.
  let started: { registry: Registry | undefined } | undefined;
  const adapter = adapterClient({ store: lcStore, ws, vault, locate: (c) => adapterAt(started?.registry, c) });
  // No work starts until the owner's provider is bound and its catalog loaded: a restart never sends a task to a provider the owner didn't choose.
  let bound!: () => void;
  const warm = new Promise<void>((r) => (bound = r));
  const gate = { isOpen: () => lifecycle.isOpen(), whenOpen: () => Promise.all([lifecycle.whenOpen(), warm]).then(() => undefined) };
  const updater = updaterFor(env);
  // The launcher runs the declared apps when the updater gives the kernel its address and key; the gate's app door is
  // where an app reaches the caller route.
  // Page renders run the computer image as one-shot jobs on the same launcher.
  const dataDir = env.AIDENHQ_DATA_DIR ?? join(tmpdir(), "aidenhq-data");
  // The checkpoint's settle (K96), before any module fetch can use the cache. A cache left where it was costs only a fetch again.
  try {
    const unsplit = settleUnsplitCaches(libraryFetch(dataDir).cacheDir);
    if (unsplit) kernelLog("error", "kernel", `moved ${unsplit} module caches from before the trust split to the owned cache`);
  } catch (err) {
    kernelLog("error", "kernel", "moving the module caches from before the trust split failed", err);
  }
  const apps = launcherUrl && launcherKey ? { port: launcherApps({ url: launcherUrl, key: () => readFileSync(launcherKey, "utf8").trim() }), agentsOrgs, dataDir, toolsUrl: "http://gate:3131/apps/v1", jobs: launcherJobs(launcherClient({ url: launcherUrl, key: () => readFileSync(launcherKey, "utf8").trim() })), ...(env.AIDENHQ_COMPUTER_IMAGE ? { renderImage: env.AIDENHQ_COMPUTER_IMAGE } : {}) } : undefined;
  // The install's one GitHub App client: its installation and token caches serve the code host and the connections' `install` account alike.
  // `owner`: the owner's own GitHub sign-in (the github connection's default account), once the module host is up: the credential where the App is not installed.
  const github = githubCodeHost((name) => vault.get(name), { owner: async () => (await startedCore?.modules?.credentials.get("github"))?.value });
  const computers = computersOpts(env, { vault, models, github, chatgpt, ...(claude ? { claude } : {}), classify: (p, status, text) => (p === "chatgpt" ? chatgpt : p === "claude" && claude ? claude : openrouter).classify(status, text), dataDir, ...repos, listed: () => (startedCore?.modules && startedCore.view ? listedRepos(startedCore.modules, (k) => startedCore?.view?.get(ws, k)) : []) });
  // Fetched third-party modules land in `<data>/modules` (its git cache beside it): the Library lists and installs from it and the module host loads each pin from it.
  // A repository the owner named (the instance repository above all) is read with the install's own credential for it, as the kernel's other git reads are.
  const credential = computers ? libraryCredential(computers.codeHost) : undefined;
  // A local module's pin is fetched from the install's instance repository (the `instance_repo` setting, read live) and from no other.
  const instance = computers ? (repo: string) => (repo === repos.instanceRepo() ? { url: computers.codeHost.remote(repo) } : undefined) : undefined;
  const library = { root: join(dataDir, "modules"), fetch: libraryFetch(dataDir, credential), ...(instance ? { instance } : {}) };
  // The owner's Update now and Retry go through the same loop the hourly check does (a fresh one per call: it bills its own review).
  // The loop reads the billing and settings view from the core once it exists; the Board starts inside startCore.
  let startedCore: Awaited<ReturnType<typeof startCore>> | undefined;
  // One upgrade check, shared by the update loop and the digest's re-check; built once the core has its settings.
  let problems: ReturnType<typeof upgradeProblems> | undefined;
  // Graduation's release proof (`/api/box-proof`), on the core once it runs.
  const proofCore = () => startedCore ?? (() => { throw new Error("the core has not started yet: try again"); })();
  // A saved OpenRouter key is its setup (OpenRouter has no sign-in row of its own to say so); a plan is set up once it was signed in.
  const configured = (store: Store) => async (p: ProviderId) => (p === "openrouter" && keyed !== undefined && Boolean(vault.get(keyed.secret))) || providerConnected(store, ws, p);
  const boxProof = {
    release,
    ask: async () => {
      const c = proofCore();
      const r = await proveRelease({ store: c.store, ws, models, release, configured: configured(c.store), run: c.incidents, log: (m: string, f?: Record<string, unknown>) => kernelLog("error", "kernel", `${m}`, f ?? "") }, { kind: "ask" });
      return { notConfigured: r.inventory.notConfigured, proofs: r.proofs };
    },
    results: () => proofCore().store.tx((tx) => proofResults(tx, ws, release)),
  };
  // Product telemetry's kernel half, made once the core runs and started once it opens; only beside an updater (which owns the install id and the opt-out).
  let telemetry: ReturnType<typeof startTelemetry> | undefined;
  // Its health hours (error fingerprints, liveness), counted from open and written to the log the exporter pages.
  let health: ReturnType<typeof startHealthTelemetry> | undefined;
  let boardHealth: ReturnType<typeof startBoardHealth> | undefined;
  let reports: ReturnType<typeof reportProblems> | undefined;
  const ownerUpdatesNow = () =>
    ownerUpdates({ store: lcStore, ws, incidents: startedCore!.incidents, models, billing: startedCore!.billing, view: startedCore!.view, client: updater!, ...(problems ? { problems } : {}) });
  const ownerUpdateEntry = updater
    ? {
        updateNow: () => ownerUpdatesNow().updateNow(),
        retryRefused: (manifestSha256?: string) => ownerUpdatesNow().retryRefused(manifestSha256),
        refused: () => ownerUpdatesNow().refused(),
        status: () => ownerUpdatesNow().status(),
        privacy: () => (telemetry ? telemetry.privacy() : Promise.resolve({ on: false, off_reason: "no_updater" as const, last: null, preview: null })),
        boardHealth: async (p: Parameters<NonNullable<typeof boardHealth>["add"]>[0]) => void (await boardHealth?.add(p)),
        prepareReport: (note: string) => (reports ? reports.prepare(note) : Promise.resolve(refuse("not_wired", "The kernel is still starting. Try again in a moment."))),
        sendReport: (id: string) => (reports ? reports.send(id) : Promise.resolve(refuse("not_wired", "The kernel is still starting. Try again in a moment."))),
      }
    : undefined;
  const core = await startCore(databaseUrl, {
    // The kernel composes every part.
    parts: { board: boardPart, apps: appsPart, code: codePart },
    modelWorked: modelHasWorked,
    // What a call really cost, read back from the gateway's generation, so a close or the gateway books the true figure and not an estimate.
    trueUp: (g) => models.trueUp(g).catch(() => undefined),
    generation: (g) => models.generation(g),
    ...(computers ? { sandbox: computers } : {}),
    ...(updater ? { updater, fleetHost: updater } : {}),
    ...(ownerUpdateEntry ? { updates: ownerUpdateEntry } : {}),
    upgradeReview: (x) => {
      problems = upgradeProblems({
        store: x.store,
        ws: x.ws,
        // A report link to file needs no answer now: an info notice, never a page.
        owner: ownerNotice(x.store, x.ws, "info"),
        declErrors: () => x.settings.catalogErrors(x.ws),
        // Upgrade problems go to the product's own repository, the one the release came from (owner, 2026-12-09).
        repo: () => PRODUCT_REPO,
        now: x.now,
        // The running module host probes a candidate sign-in before the owner is paged; read when a pass runs, after startCore returns.
        get signinCheck() {
          const signin = startedCore?.modules?.signin;
          return signin ? (connection: string, o?: Parameters<Signin["check"]>[1]) => signin.check(connection, o) : undefined;
        },
        // The product repo's issues are read live before the owner is offered a link; read when a pass runs, after startCore returns.
        get issueStatus() {
          const modules = startedCore?.modules;
          return modules
            ? (fingerprints: string[], o?: { timeoutMs?: number }) =>
                modules.readOwner({ connection: "github", tool: "github_product_issue_status", args: { fingerprints, upstream: true } }, o)
            : undefined;
        },
      });
      return problems.revalidateNotice;
    },
    ...(apps ? { apps } : {}),
    // Every agent's fleet read carries the live deploy, as the updater reports it.
    loop: (x) => loop.build(updater ? { ...x, deploy: deployPort(updater) } : x),
    secret,
    wrapKey: (kind, pw) => vault.wrapKey(kind, pw),
    migrations: dir,
    reopen: gate,
    appsGate: { ...(env.AIDENHQ_APP_ORIGIN ? { appOrigin: env.AIDENHQ_APP_ORIGIN } : {}), ...(env.AIDENHQ_DOOR_ORIGIN ? { doorOrigin: env.AIDENHQ_DOOR_ORIGIN } : {}), ...(env.AIDENHQ_GATE_URL ? { url: env.AIDENHQ_GATE_URL } : {}) },
    ...(env.AIDENHQ_PROBE_KEY ? { probeKey: env.AIDENHQ_PROBE_KEY } : {}),
    // Task search is kept by the kernel itself, Board or not.
    models,
    search: { ws, embed: (texts, x) => models.embed(texts, x), models, ready: (what) => gate.isOpen() && (what === "summary" || !keyed || Boolean(vault.get(keyed.secret))) },
    // The Board is the listener: its API, the sign-in callbacks, first run and the built web (core/web/dist in the image).
    board: { ws, library, stream: loop.stream, models, speech: createOpenRouterSpeech({ secret: { secret: (n) => vault.get(n) } }), boxProof, providers: [{ id: "openrouter", label: "OpenRouter", terms: openrouter.terms, key: Boolean(keyed) }, { id: "chatgpt", label: "ChatGPT", terms: chatgpt.terms }, ...(claude ? [{ id: "claude" as const, label: "Claude", terms: claude.terms }] : [])], provider, routes: (p) => firstRunRoutes({ store: p.store, identity: p.identity, ws: p.ws, vault, verifyKey: openRouterAccepts, setKey: async (key) => { const r = await provider(p.store).setKey(p.ws, "openrouter", key); return "kind" in r ? r : { connected: true as const }; }, admit: async (own) => (own !== p.ws ? undefined : (await p.store.tx((tx) => p.settings.login(tx, p.ws))).oidc ? { kind: "refused" as const, code: "oidc_only", why: "this install signs in through its identity provider" } : undefined) }), ...(env.AIDENHQ_BOARD_ORIGIN ? { origin: env.AIDENHQ_BOARD_ORIGIN } : {}), listen: { port: Number(env.AIDENHQ_PORT ?? 3000), hostname: env.AIDENHQ_HOST ?? "0.0.0.0", webDir: env.AIDENHQ_WEB_DIR ?? new URL("../../web/dist", import.meta.url).pathname } },
    // GitHub writes and repository reads go as the install's App where it covers them (docs/design/github-identity.md).
    modules: { ws, adapter, mints: installApps(github.app, vault), pins: library, ...(env.AIDENHQ_BOARD_ORIGIN?.startsWith("https://") ? { board: env.AIDENHQ_BOARD_ORIGIN } : {}), dirs: { official: env.AIDENHQ_MODULES_DIR ?? new URL("../../modules/", import.meta.url).pathname }, runDir, vault, sandbox: sandbox.sandbox },
  });
  startedCore = core;
  if (updater) {
    const host = async () => (await updater.state()).telemetry;
    telemetry = startTelemetry({ store: core.store, ws, view: core.view, host, release, fetch, recipe: (m) => core.modules?.registry.modules.get(m)?.manifest.recipe !== undefined, shippedTool: (m, c, t) => {
      if (m === null) return isCoreTool(t);
      const declared = core.modules?.registry.modules.get(m)?.manifest.connections?.[c];
      return declared !== undefined && toolsOf(declared).some((x) => x.tool === t);
    } });
    const exporter = telemetry;
    boardHealth = startBoardHealth({ store: core.store, ws, view: core.view, sending: () => exporter.sending() });
    reports = reportProblems({ store: core.store, ws, view: core.view, host, updater: () => updater.state(), release, fetch });
    // A source is named only when an official module declares it; any other is `custom`.
    const officialSource = (source: string) => ([...(core.modules?.registry.modules.values() ?? [])].some((m) => m.tier === "official" && Object.hasOwn(m.manifest.sources ?? {}, source)) ? source : null);
    // A connection too: the one an official module ships, or the ChatGPT plan's own login.
    const officialConnection = (name: string) => (name === "chatgpt" || [...(core.modules?.registry.modules.values() ?? [])].some((m) => m.tier === "official" && Object.hasOwn(m.manifest.connections ?? {}, name)) ? wireName(name) : null);
    // Counted only while the exporter sends (the updater's opt-out and the owner's latest word, as its last pass judged them).
    health = startHealthTelemetry({ store: core.store, ws, view: core.view, consent: async () => exporter.sending(), officialSource, officialConnection, webDir: env.AIDENHQ_WEB_DIR ?? new URL("../../web/dist", import.meta.url).pathname });
  }
  boot.lap("core and modules");
  started = { registry: core.modules?.registry };
  // The start's background refresh runs before the registry is assigned, so adapter connections locate again now.
  refreshAdapters(core.modules);
  view = core.view;
  await provisionInstanceRepo(join(dataDir, "codehost-local"), repos.instanceRepo()).catch((err: unknown) => kernelLog("error", "kernel", "the local instance repository could not be created", err));
  boot.lap("instance repository");
  await models.hydrate();
  // A start with a saved list does not wait on the vendor; one with none does, and fails its calls loudly if it cannot load.
  const refreshed = models.refresh().catch((err: unknown) => kernelLog("error", "kernel", "the model catalog is not reachable yet", err));
  const noList = () => {
    try {
      return models.catalog() === "cold";
    } catch {
      return false;
    }
  };
  if (noList()) await refreshed;
  bound();
  boot.lap("models");
  // A new provider's price list loads now, not at the next hourly refresh.
  view.onChange((w, keys) => {
    if (w !== ws) return;
    if (keys.some((k) => k === "model_provider" || k === "model_picks")) void models.refresh().catch((err: unknown) => kernelLog("error", "kernel", "the model catalog is not reachable", err));
    // Off Claude, its warm process goes (an open run in the claude box).
    if (keys.includes("model_provider") && view?.get(ws, "model_provider") !== "claude") claude?.close?.();
  });
  if (!core.http) throw new Error("kernel: the listener did not start");
  mountLifecycle(core.http, lifecycle, { install: ws });
  // Once this release is open (an update's reopen, or any restart), one small request per configured model goes the way an agent's does;
  // what fails is the fleet's incident, probed again hourly until it answers (`settleCanary`).
  let canary: ReturnType<typeof startCanary> | undefined;
  let proofs: ReturnType<typeof startBoxProof> | undefined;
  let keyRecheck: ReturnType<typeof setInterval> | undefined;
  mountBusy(core.http, { probeKey: env.AIDENHQ_PROBE_KEY, store: core.store, ws });
  mountDrain(core.http, { probeKey: env.AIDENHQ_PROBE_KEY, pause: () => (markDrain(), core.pause()) });
  // The operator API (`ops_key`) rides the board's listener; `/metrics` has its own (`metrics_key`, 9464) so no public route can reach it.
  const metrics = startMetrics({ port: Number(env.AIDENHQ_METRICS_PORT ?? 9464), key: () => vault.get("metrics_key"), read: () => readAgents(core.store, ws) });
  mountOps(core.http, { store: core.store, ws, key: () => vault.get("ops_key"), settings: core.settings, work: () => core.work, identity: core.identity, ...(core.modules ? { signin: core.modules.signin } : {}), transport: (c) => core.modules?.registry.connection(c)?.transport, ...(updater ? { updater } : {}) });
  const gateway = core.gateway;
  if (gateway) {
    // A line that carries no `err` reports a normal outcome (a probe's summary, incidents moved).
    const log = (m: string, f?: Record<string, unknown>) => kernelLog(f && "err" in f ? "error" : "info", "kernel", m, f ?? "");
    const review = core.modules ? reviewTargetsFrom(core.modules, gateway.resolve) : undefined;
    void gate.whenOpen().then(async () => {
      // A key the install was given (seeded, or imported into the vault) that nothing has checked yet: checked here, so
      // the team starts on it without anyone pressing Test.
      const worked = async () => (await core.store.pool.query(`select ${modelHasWorked("$1::uuid")} as worked`, [ws])).rows[0]?.worked === true;
      // A check that fails (the provider not answering) is made again until a model works.
      const checkKey = async () => {
        if (await worked()) return clearInterval(keyRecheck);
        if (keyed && vault.get(keyed.secret)) await provider(core.store).test(ws, "openrouter");
      };
      const failed = (err: unknown) => log("the saved model key could not be checked", { err });
      keyRecheck = setInterval(() => void checkKey().catch(failed), KEY_RECHECK_MS);
      await checkKey().catch(failed);
      // A real agent run per route the agents take (box-proof.ts); its carry-forward of old model incidents runs before the probe.
      proofs = startBoxProof({ store: core.store, ws, models, release, configured: configured(core.store), run: core.incidents, log, now: core.work.now, ...(review ? { review } : {}) });
      await proofs.ready;
      canary = startCanary({
        log,
        run: async (only) => {
          // No model has worked: there is nothing to have broken, and no incident to file.
          const targets = !(await worked()) ? [] : (only ?? (await configuredModels(review ? { review } : {})));
          // Code review's models are OpenRouter's whatever runs the agents: its list loads beside the active provider's.
          await catalogsLoaded(models, [...new Set(targets.map((t) => t.provider))]);
          return runCanary({ store: core.store, ws, gateway, release, log }, targets);
        },
        settle: (r) => settleCanary(core.incidents, ws, r),
        open: () => openCanaryTargets(core.incidents, ws),
      });
    });
  }
  const host = core.modules;
  boot.lap("parts");
  // The checkpoint's settle (K96), before the release reports prepared: an update onto it never ends good without it, so no
  // later hop (the kernel's, the operator's CLI or a hosted rollout) can start from an unsettled host. A failure fails the start.
  await settleCheckpoint(core.writes, host?.credentials);
  boot.lap("checkpoint settle");
  lifecycle.markPrepared();
  kernelLog("info", "lifecycle", `kernel ${release}: prepared${lifecycle.isOpen() ? ", open" : ", held until reopened"}`);
  kernelLog("info", "kernel", `boot stages, ${boot.summary()}`);
  let updates: { stop(): void } | undefined;
  let attesting: ReturnType<typeof setInterval> | undefined;
  let stopping = false;
  void lifecycle.whenOpen()
    .then(async () => {
      // A sign-in that was only expired while the kernel held refreshes now, before the upgrade check reads the rows. A
      // vendor outage there is tried again on the minute pass while it lasts, never left signed out.
      let outages: string[] = [];
      let retryAll = false;
      const resume = async (checked?: Set<string>) => {
        if (!host) return;
        try {
          outages = (await host.signin.resumeSignins({ ...(outages.length ? { only: outages } : {}), ...(checked ? { checked } : {}) })).retry;
          retryAll = false;
        } catch (err) {
          // A pass that failed before naming its rows is tried again whole on the minute pass.
          retryAll = true;
          throw err;
        }
      };
      if (host) await resume().catch((err: unknown) => kernelLog("error", "kernel", "re-checking the saved sign-ins failed", err));
      if (stopping) return;
      const added = () => {
        if (!host) return undefined;
        return [...host.registry.modules.values()].flatMap((m) => (m.tier === "official" ? [] : [{ name: m.name, tier: m.tier, core: m.manifest.core }]));
      };
      telemetry?.start();
      health?.start();
      if (updater) updates = startUpdates({ store: core.store, ws, incidents: core.incidents, models, billing: core.billing, view: core.view, settings: core.settings, client: updater, added, ...(problems ? { problems } : {}) });
      // A carried adapter session (Telegram, WhatsApp) starts `needs_connect` and only the adapter knows it is signed in: asked every minute
      // once the core is open, so the first update after a move reconnects it with no owner step. Never overlaps itself.
      if (!host) return;
      // A local module whose files on the instance's main moved past its running pin is the fleet's to pin, reviewed. Its own
      // pass: a slow instance repository never holds up the sign-in checks, nor they it.
      const drift = core.pinDrift;
      const drifting = singleFlight(async () => drift && (await checkPinDrift({ store: core.store, ws, run: core.incidents, drift: (names) => drift(ws, names) })));
      // A connection that worked once and now reads a problem gets the normal check again, so a transient probe failure never sticks.
      // Its probes run beside the pass, a few at a time with a deadline each: one slow vendor never holds the sign-in and
      // refused-module work of the next minute, nor another vendor's recovery.
      const rechecking = singleFlight((skip: Set<string>) => host.signin.recheckProblems({ skip }));
      const providerCheck = singleFlight(() => provider(core.store).recheck(ws, chosen().provider, Date.now()));
      const checks = singleFlight(async () => {
        const checked = new Set<string>();
        if (outages.length || retryAll) await resume(checked).catch((err: unknown) => kernelLog("error", "kernel", "re-checking a saved sign-in failed", err));
        await host.signin.attestAdapters({ checked }).catch((err: unknown) => kernelLog("error", "kernel", "asking the adapters whether they are signed in failed", err));
        void rechecking.run(checked).catch((err: unknown) => kernelLog("error", "kernel", "re-checking a connection's problem failed", err));
        void providerCheck.run().catch((err: unknown) => kernelLog("error", "kernel", "re-checking the model provider's sign-in failed", err));
        // A vendor that has not answered for a day reaches the owner, once per outage.
        await host.signin.reportOutages({ now: Date.now() }).catch((err: unknown) => kernelLog("error", "kernel", "telling the owner of a vendor outage failed", err));
        // A module the install added that is refused at load is the fleet's incident, whether or not the updater answers.
        await checkRefusedModules({ store: core.store, ws, run: core.incidents }).catch((err: unknown) => kernelLog("error", "kernel", "checking the refused modules failed", err));
        await checkMissingSkills({ store: core.store, ws, run: core.incidents, modules: host.registry.modules.values(), skills: host.skills() }).catch((err: unknown) => kernelLog("error", "kernel", "checking the modules' skills failed", err));
      });
      const attest = () => {
        refreshAdapters(host);
        void drifting.run().catch((err: unknown) => kernelLog("error", "kernel", "checking the local modules' pins failed", err));
        void checks.run();
      };
      if (stopping) return;
      attest();
      attesting = setInterval(attest, 60_000);
    })
    .catch((err: unknown) => kernelLog("error", "kernel", "starting the open work failed", err));
  process.on("SIGTERM", () => {
    stopping = true;
    clearInterval(attesting);
    updates?.stop();
    telemetry?.stop();
    // The hour's Board counts so far are logged before the store drains.
    const counted = boardHealth?.stop() ?? Promise.resolve();
    canary?.stop();
    proofs?.stop();
    clearInterval(keyRecheck);
    void metrics?.stop();
    models.close();
    // The drain starts once the Board's counts are in; the health hour so far gets 2 s to reach the log beside it.
    // ignore: stop logs its own write failure; shutdown goes on either way.
    const flushed = within((health?.stop() ?? Promise.resolve()).catch(() => undefined), 2_000, () => undefined);
    void Promise.all([counted.then(() => drain(core)), flushed]).then(() => vault.close()).then(() => lifecycle.close()).then(() => process.exit(0));
  });
}
