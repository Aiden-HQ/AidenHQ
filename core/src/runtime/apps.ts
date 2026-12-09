import { lookup as dnsLookup } from "node:dns/promises";
import { z } from "zod";
import { AppSpec, type AppStats, JOB_INPUT_MAX, type AppPort } from "../../launcher/protocol.ts";
import type { JobPort } from "../sandbox/index.ts";
import { ComposeRun } from "./app-compose.ts";
import { agentSigner, IDENTITY_HEADER, READ_ONLY_MEMBER } from "./app-identity.ts";
import { plainPath, publicUrl, type Lookup } from "./app-render.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { endTestSession, HostRefused, mintTestSession, type LiveCall, type LoadedModule, type ModuleHost } from "../modhost/index.ts";
import { CANARY_SCRIPT, CANARY_TIMEOUT_MS, canaryOrigin, scrubHandoff } from "./canary.ts";
import type { Store } from "../store/index.ts";
import { bindLegacyGate } from "./apps-legacy.ts";
import { BuildFailed, type AppImages } from "./app-images.ts";
import { notReady } from "./app-unready.ts";

// The apps platform's host functions (phase 3b Task 9): the declared apps run on the deploy port (`AppPort`, the
// launcher's `app` kind). The app's spec is assembled here from its live declaration and the vault, never from the
// worker's arguments: a worker names an app, a generation and an image, nothing else.

export type { AppImages } from "./app-images.ts";
export type AppsHost = {
  ws: WorkspaceId;
  store: Store;
  vault: { get(name: string): string | undefined; put(name: string, value: string): void };
  port: AppPort;
  // One-shot jobs (the launcher's `job` kind) and the image a page render runs (the computer image: agent-browser and its
  // Chrome); absent either, `apps.render` answers that this install renders no pages.
  jobs?: JobPort;
  renderImage?: string;
  // How a web page's host resolves for the public-address check (default: the system resolver).
  lookup?: Lookup;
  images?: AppImages;
  // The app-facing address of the kernel's caller route (`/apps/v1`), through the gate; absent, an app with `calls` starts without it.
  toolsUrl?: string;
  // The database an app's own login connects to, and the host name its network gives Postgres.
  database: string;
  // The gate's identity public keys (its JWK set) every app verifies `X-AidenHQ-Identity` with, and an app's public origin.
  identityKeys?: () => Promise<string>;
  appUrl?: (name: string) => Promise<string | undefined>;
  // Every app's address, from one route table (a list asks once, not per app).
  appUrls?: () => Promise<Map<string, string>>;
  // Files a write as a module's own agent, outside any call (the deploy that waited on its build, once it is built).
  // `resumed`: a call the autonomy already let through (a deploy whose build outlasted its call), never held a second time.
  moduleWrite?: (w: { module: string; agent: string; connection: string; tool: string; args: Record<string, unknown>; key: string; resumed: boolean }) => Promise<unknown>;
  /** Whether a module write under this key was ever recorded. */
  filed?: (module: string, key: string) => Promise<boolean>;
  // Pull request previews (app-previews.ts): the instance's agents orgs (an app's repository there gets previews) and a setting's value.
  agentsOrgs?: () => string[];
  setting?: (key: string) => unknown;
  /** Whether the kernel is closing: a watch on a build ends instead of filing into a closed store. */
  closed?: () => boolean;
};

const NAME = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
// An app, or one of its pull request previews (app-previews.ts), to look at.
const SEEN = z.union([NAME, z.string().max(40).regex(/^[a-z][a-z0-9-]*-pr-[1-9][0-9]*$/)]);
const IMAGE = AppSpec.shape.image;
// What the app's list shows of its declaration (the page's Details).
const Listed = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  sources: z.array(z.string()).optional(),
  calls: z.record(z.string(), z.array(z.string())).optional(),
  actions: z.array(z.object({ name: z.string(), does: z.string(), inputs: z.array(z.string()).optional() })).optional(),
});
export const Decl = z.object({
  repo: z.string().optional(),
  own_repo: z.string().optional(),
  path: z.string().optional(),
  branch: z.string().optional(),
  compose: z.string().optional(),
  port: z.number().optional(),
  health: z.object({ url: z.string().optional(), grace_sec: z.number().optional() }).optional(),
  database: z.literal("warehouse").optional(),
  stateful: z.boolean().optional(),
  secrets: z.array(z.string()).optional(),
  sources: z.array(z.string()).optional(),
  calls: z.record(z.string(), z.array(z.string())).optional(),
  limits: z.object({ memory: z.string(), cpus: z.number(), pids: z.number() }).optional(),
  caps: z.array(z.string()).optional(),
  isolation: z.enum(["trusted", "untrusted"]).optional(),
  auto_deploy: z.boolean().optional(),
});
export type Decl = z.infer<typeof Decl>;
/**
 * How the launcher confines an app: its declared capabilities and isolation, from an official or local module. A third-party
 * module's app is the sandboxed tier: it always runs untrusted, and declaring a capability refuses it.
 */
export function confinement(decl: Decl, tier: string | undefined): { caps?: string[]; untrusted?: true } {
  if (tier === "third-party") {
    if (decl.caps?.length) throw new HostRefused("a third-party module's app adds no capability: remove caps from its declaration");
    return { untrusted: true };
  }
  return { ...(decl.caps?.length ? { caps: decl.caps } : {}), ...(decl.isolation === "untrusted" ? { untrusted: true as const } : {}) };
}
const DEFAULT_LIMITS = { memoryMb: 512, cpus: 1, pids: 256 };
export const DEFAULT_GRACE_S = 60;
// How long the health tick waits for one app's launcher status before it reads that app as unknown.
const HEALTH_LOOK_MS = 8_000;
// How long a start may take (an image pull included) and still replace the running generation: the launcher refuses a
// later cutover (`startBy`), and the caller's own deadline (`cutover_by`) shortens it, so the deploy call always
// outlives its start and can still judge, route and roll back. The wait covers the launcher's stop and run after it.
export const START_WINDOW_MS = 45_000;
// Docker's graceful stop of the replaced container (up to 30 s) and the new one's run.
const CUTOVER_MS = 45_000;
// How often a deploy waiting on its build looks at it.
const WATCH_MS = 5_000;
const WATCH_MAX_MS = 40 * 60_000;
// Page renders at once, install-wide: each is a browser.
const RENDERS_MAX = 2;
const RENDER_SCRIPT_MAX = 256 * 1024;
const RENDER_RESULT_MAX = 8 * 1024 * 1024;
const megabytes = (memory: string) => Number(memory.slice(0, -1)) * (memory.endsWith("g") ? 1024 : 1);
/** The launcher's limits for an app (or its previews): its declared ones, else the defaults. */
export const limitsOf = (d: Decl) => (d.limits ? { memoryMb: megabytes(d.limits.memory), cpus: d.limits.cpus, pids: d.limits.pids } : DEFAULT_LIMITS);

/** The compose file's container settings as the launcher's app spec names them: the main service's, and the others'. Each
 * service's environment is the file's with the platform's own values over it. */
export function runOf(r: ComposeRun | null | undefined, platform: Record<string, string>): Partial<AppSpec> & { env: Record<string, string> } {
  if (!r) return { env: platform };
  const settings = (x: Omit<ComposeRun, "port" | "service" | "services" | "needs">) => ({
    ...(x.read_only ? { readOnly: true as const } : {}), ...(x.tmpfs ? { tmpfs: x.tmpfs } : {}), ...(x.command ? { command: x.command } : {}), ...(x.entrypoint ? { entrypoint: x.entrypoint } : {}),
    ...(x.user ? { user: x.user } : {}), ...(x.working_dir ? { workdir: x.working_dir } : {}),
    ...(x.volumes ? { volumes: x.volumes.map((v) => ({ ...(v.name !== undefined ? { name: v.name } : {}), target: v.target, ...(v.read_only ? { readOnly: true as const } : {}) })) } : {}),
  });
  return {
    env: { ...r.env, ...platform },
    ...settings(r),
    ...(r.service !== undefined && r.services?.length ? { service: r.service, ...(r.needs ? { needs: r.needs } : {}), services: r.services.map((x) => ({ name: x.name, image: x.image, env: { ...x.env, ...platform }, ...settings(x), ...(x.restart ? { restart: x.restart } : {}), ...(x.late ? { late: x.late } : {}), ...(x.needs ? { needs: x.needs } : {}), ...(x.health ? { health: x.health } : {}) })) } : {}),
  };
}

/**
 * Where the app serves and where its health answers. `port:` is the host side; the container serves on its compose file's
 * published target (legacy), else health.url's port. health.url is an address on the app's own network: another service's
 * name probes that service (legacy's health alias), another port is a health listener of the main service's own.
 */
export function healthOf(d: Decl, run?: ComposeRun | null): { port: number; health: string; healthPort?: number; healthService?: string } {
  if (d.health?.url) {
    const u = new URL(d.health.url);
    // The launcher probes over plain http inside the app's own network.
    if (u.protocol !== "http:") throw new HostRefused(`health.url must be an http:// address inside the container (got ${u.protocol}//)`);
    const probe = Number(u.port || 80);
    const health = `${u.pathname}${u.search}`;
    const other = run?.services?.find((x) => x.name === u.hostname);
    const port = run?.port ?? (other ? d.port : probe);
    if (port === undefined) throw new HostRefused(`health.url names service ${u.hostname}: publish the main service's port in the compose file, so the app says where it serves`);
    if (other) return { port, health, healthPort: probe, healthService: other.name };
    // The host port in health.url while the service listens on another inside its container is legacy's mix-up. Never the
    // url's path in the text: a health url can carry a token.
    if (d.port !== undefined && probe === d.port && port !== d.port) throw new HostRefused(`health.url's port ${probe}, but the service listens on ${port} inside its container (\`port: ${d.port}\` is the host side): use http://${u.hostname}:${port}/ and its path in health.url`);
    return { port, health, ...(probe !== port ? { healthPort: probe } : {}) };
  }
  const port = run?.port ?? d.port;
  if (port === undefined) throw new HostRefused("the app declares neither health.url nor port: say where it listens");
  return { port, health: "/" };
}

// The host health.url names, which picks the main service of a compose file that publishes no port.
export const healthHost = (d: Decl): { healthHost?: string } => {
  const h = d.health?.url ? URL.parse(d.health.url)?.hostname : undefined;
  return h ? { healthHost: h } : {};
};

// One stalled launcher request never holds the health look (nor the tick's other work) past its own bound.
const withTimeout = <T>(p: Promise<T>, who: string) => Promise.race([p, new Promise<never>((_, reject) => void setTimeout(() => reject(new Error(`${who} did not answer in ${HEALTH_LOOK_MS / 1000} s`)), HEALTH_LOOK_MS).unref())]);

const deployBranches = (host: ModuleHost, list: () => Promise<{ repo: string; branch: string }[]>) => host.registerHostFn("codehost.deploy_branches", z.strictObject({}), list, (m) => m.tier !== "third-party");
/** An install that runs no apps deploys none: the code hosts watch no branch for them. */
export const bindNoAppHostFns = (host: ModuleHost): void => deployBranches(host, async () => []);

export function bindAppHostFns(host: ModuleHost, d: AppsHost): void {
  bindLegacyGate(host, d);
  const declared = (m: LoadedModule) => m.manifest.apps_host === true;
  // The app's live declaration, refused for a caller that is neither its owner nor one of the apps platform's own agents.
  // The caller is the attempt's agent, or the agent a call outside an attempt was filed as (a module write, an app's call,
  // a read as an agent's grants); a call with neither acts for no one and is refused.
  const callerOf = async (call: LiveCall): Promise<{ key: string; module: string; app?: string }> => {
    if (call.ref) {
      const row = (await d.store.pool.query("select key, module from core.agents where workspace_id = $1 and id = $2", [d.ws, call.ref.agent])).rows[0];
      if (row) return { key: String(row.key), module: String(row.module) };
    } else if (call.by) return { key: call.by.agent, module: call.by.module, ...(call.by.app !== undefined ? { app: call.by.app } : {}) };
    throw new HostRefused("this call acts for no agent");
  };
  // An app's own call acts on that app alone; an agent on the apps it owns; the apps platform's own agents on every app.
  const mayAct = (call: LiveCall, who: { key: string; module: string; app?: string }, app: { name: string; owner: string }) =>
    who.app !== undefined ? who.app === app.name : who.key === app.owner || who.module === call.module.name;
  const live = async (call: LiveCall, name: string): Promise<Decl> => {
    const { rows } = await d.store.pool.query(
      `select a.decl, a.owner, a.module, coalesce(m.enabled, false) as loaded_enabled, coalesce(m.state, 'missing') as module_state
         from core.apps a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
       where a.workspace_id = $1 and a.name = $2 and a.enabled`,
      [d.ws, name],
    );
    const row = rows[0];
    if (!row) throw new HostRefused(`no enabled app ${name}`);
    // Who may act on it first: an app the caller may not see says nothing of its module's state, which names the module — nor its
    // owner. While the module is not loaded, `apps.list` still leaves it out for that caller, so this refusal must read as if the app
    // were not there (as the registry's inner join used to answer), never as the ownership denial that names the owner.
    const who = await callerOf(call);
    if (who.app !== undefined && who.app !== name) throw new HostRefused(`app ${who.app} acts only on itself, not on app ${name}`);
    const unloaded = notReady(name, { module: String(row.module), enabled: row.loaded_enabled === true, state: String(row.module_state) });
    if (unloaded && !mayAct(call, who, { name, owner: String(row.owner) })) throw new HostRefused(`no enabled app ${name}`);
    if (!mayAct(call, who, { name, owner: String(row.owner) })) throw new HostRefused(`only app ${name}'s owner (${String(row.owner)}) or the apps platform's own agents act on it`);
    if (unloaded) throw new HostRefused(unloaded);
    return Decl.parse(row.decl);
  };
  const add = <S extends z.ZodType>(name: string, args: S, run: (call: LiveCall, a: z.infer<S>) => Promise<unknown>) => host.registerHostFn(name, args, (call, a) => run(call, args.parse(a)), declared);
  const App = z.strictObject({ name: NAME });
  const Gen = z.strictObject({ name: NAME, gen: z.number().int().positive() });

  // The apps this caller may act on, each with what its module declares (sources, calls, actions) and where people open it.
  add("apps.list", z.strictObject({}), async (call) => {
    const who = await callerOf(call);
    const { rows } = await d.store.pool.query(
      `select a.name, a.module, a.owner, a.decl, coalesce(m.enabled, false) as loaded_enabled, coalesce(m.state, 'missing') as module_state from core.apps a
         left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
       where a.workspace_id = $1 and a.enabled order by a.name`,
      [d.ws],
    );
    const shown = rows.filter((r) => mayAct(call, who, { name: String(r.name), owner: String(r.owner) }));
    const urls = await d.appUrls?.();
    return shown.map((r) => {
      const decl = Listed.safeParse(r.decl);
      const x = decl.success ? decl.data : {};
      const url = urls?.get(String(r.name));
      // An enabled app whose module is not loaded is listed with its reason, never dropped: "not ready" is not "does not exist".
      const unready = notReady(String(r.name), { module: String(r.module), enabled: r.loaded_enabled === true, state: String(r.module_state) });
      return {
        name: String(r.name),
        module: String(r.module),
        owner: String(r.owner),
        ...(unready ? { state: "unknown" as const, detail: unready } : {}),
        title: x.title ?? String(r.name),
        description: x.description ?? "",
        ...(x.sources?.length ? { sources: x.sources } : {}),
        ...(x.calls && Object.keys(x.calls).length ? { calls: x.calls } : {}),
        ...(x.actions?.length ? { actions: x.actions } : {}),
        ...(url ? { url } : {}),
      };
    });
  });
  // `stats`: with the app's CPU and memory (one `docker stats` read: app_status asks, a deploy's health wait never does).
  add("apps.status", z.strictObject({ name: NAME, stats: z.boolean().optional() }), async (call, a) => {
    await live(call, a.name);
    const s = await d.port.status(a.name);
    if (!a.stats || !s || !d.port.stats) return s;
    const none: Record<string, AppStats> = {};
    const used = (await d.port.stats().catch((err: unknown) => (console.error(`apps: reading ${a.name}'s CPU and memory failed`, err), none)))[a.name];
    return used ? { ...s, stats: used } : s;
  });
  // The periodic health tick's read: every enabled app's launcher status, for no agent (the module's own tick). A launcher that
  // cannot answer (Docker down, the socket gone) is the platform's fault, not the app's: it comes back as `fault`, never as an unhealthy app.
  add("apps.health", z.strictObject({}), async () => {
    const { rows } = await d.store.pool.query(
      `select a.name, a.decl from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where a.workspace_id = $1 and a.enabled order by a.name`,
      [d.ws],
    );
    // Every app's CPU and memory in one read, beside the status reads; a launcher that can't say them leaves them out (they
    // decide no outage).
    const stats = withTimeout(d.port.stats?.() ?? Promise.resolve({}), "the launcher's stats").catch((err: unknown) => (console.error("apps: reading the apps' CPU and memory failed", err), {}));
    const looks = await Promise.all(
      rows.map(async (r) => {
        const decl = Decl.safeParse(r.decl);
        // `first`: it is due an automatic first deploy (stateless, with a repository to build), as the reconcile pass files
        // one — an app that deploys only when asked is never "awaiting its first deploy" as a fault.
        const repo = decl.success ? (decl.data.own_repo ?? decl.data.repo) : undefined;
        const probe = {
          name: String(r.name),
          grace_sec: (decl.success ? decl.data.health?.grace_sec : undefined) ?? DEFAULT_GRACE_S,
          liveness: !(decl.success && decl.data.health?.url),
          stateful: decl.success && decl.data.stateful === true,
          first: decl.success && !!repo && decl.data.stateful !== true,
        };
        try {
          return { ...probe, status: await withTimeout(d.port.status(probe.name), "the launcher") };
        } catch (err) {
          return { ...probe, fault: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
        }
      }),
    );
    const used: Record<string, AppStats> = await stats;
    return looks.map((l) => (used[l.name] ? { ...l, stats: used[l.name] } : l));
  });
  // The newest lines of the app's services (legacy app_logs: `tail` 1-1000, one `service` or every one).
  add("apps.logs", App.extend({ tail: z.number().int().min(1).max(1000).optional(), service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/).optional() }), async (call, a) => (await live(call, a.name), { log: await d.port.logs(a.name, { ...(a.service ? { service: a.service } : {}), ...(a.tail ? { tail: a.tail } : {}) }) }));
  // The app's image built from its repository at `sha` (default: its branch's head). A build still running after `wait_s`
  // answers `building` with the commit; it carries on, and asking again joins it.
  const images = () => d.images ?? (() => { throw new HostRefused("this install builds no app images (no computers launcher): deploy a digest-pinned image"); })();
  // What an app builds from, and whether it runs untrusted (every third-party module's app does, under gVisor, and reads its
  // source anonymously: the install's private repositories never reach a third-party module's image).
  const sourceOf = async (name: string, decl: Decl) => {
    const { rows } = await d.store.pool.query("select m.tier from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module where a.workspace_id = $1 and a.name = $2", [d.ws, name]);
    const repo = decl.own_repo ?? decl.repo;
    const tier = rows[0]?.tier === undefined ? undefined : String(rows[0].tier);
    const { untrusted } = confinement(decl, tier);
    return { name, ...(repo ? { repo } : {}), ...(decl.path ? { path: decl.path } : {}), ...(decl.branch ? { branch: decl.branch } : {}), ...(decl.compose ? { compose: decl.compose } : {}), ...(untrusted ? { untrusted } : {}), ...(tier === "third-party" ? { thirdParty: true } : {}), ...healthHost(decl) };
  };
  const Sha = z.string().regex(/^[0-9a-f]{7,40}$/);
  // The full commit a deploy of `sha` (default: the branch's head) builds, building nothing.
  add("apps.commit", z.strictObject({ name: NAME, sha: Sha.optional() }), async (call, a) => {
    const decl = await live(call, a.name);
    return { sha: await images().commit(await sourceOf(a.name, decl), a.sha) };
  });
  // What a stateful deploy of `sha` (default: the branch's head) changes against `from`, the commit running now: the card the AI reviewer
  // reads (legacy's deploy plan). `stateful`: the app's declaration.
  add("apps.change", z.strictObject({ name: NAME, sha: Sha.optional(), from: z.string().regex(/^[0-9a-f]{40}$/).optional() }), async (call, a) => {
    const decl = await live(call, a.name);
    const src = await sourceOf(a.name, decl);
    const sha = await images().commit(src, a.sha);
    const change = images().change;
    return { sha, stateful: decl.stateful === true, ...(change ? await change(src, a.from, sha) : { diff: "", truncated: true, subject: "" }) };
  });
  // Whether the commit opts out of the post-deploy watch's rollback (a `No-Auto-Rollback:` trailer in its message).
  add("apps.no_auto_rollback", z.strictObject({ name: NAME, sha: z.string().regex(/^[0-9a-f]{40}$/) }), async (call, a) => {
    const decl = await live(call, a.name);
    const check = images().noAutoRollback;
    return { no_auto_rollback: check ? await check(await sourceOf(a.name, decl), a.sha) : false };
  });
  // The apps the platform's own reconcile pass deploys (for no agent), as legacy's reconcileTick: every enabled app with a
  // repository to build from, with its repository (lowercase, as the change feed names it) and
  // branch. `auto`: it deploys when its branch moves (`auto_deploy`, default unless stateful); `first`: it gets its first
  // deploy once declared (every stateless app).
  const autoDeploying = async () => {
    const { rows } = await d.store.pool.query(
      `select a.name, a.decl from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where a.workspace_id = $1 and a.enabled order by a.name`,
      [d.ws],
    );
    return rows.flatMap((r) => {
      const decl = Decl.safeParse(r.decl);
      const repo = decl.success ? (decl.data.own_repo ?? decl.data.repo) : undefined;
      if (!decl.success || !repo) return [];
      const auto = decl.data.auto_deploy ?? decl.data.stateful !== true;
      const first = decl.data.stateful !== true;
      return auto || first ? [{ app: String(r.name), repo: repo.toLowerCase(), branch: decl.data.branch ?? "main", auto, first }] : [];
    });
  };
  add("apps.auto_deploying", z.strictObject({}), autoDeploying);
  // The branches a code host announces moves of for the apps' auto-deploy (its `push` events), whatever repositories it
  // watches otherwise: each auto-deploying app's repository and branch.
  // The local code host announces its own merges: only the other repositories' branches are named.
  deployBranches(host, async () => [...new Map((await autoDeploying()).filter((a) => a.auto && !a.repo.startsWith("local/")).map((a) => [`${a.repo}@${a.branch}`, { repo: a.repo, branch: a.branch }])).values()]);
  // Files one of the module's own `apps` calls in the background, as its `calls.as` agent, once per key: a subscriber pass
  // never waits on a deploy's build and health checks. Filed before and not in flight now: that filing ended, or a restart
  // cut it off mid-send (never sent again).
  const watching = new Set<string>();
  const fileLater = async (call: { module: { name: string; manifest: { calls?: unknown } } }, tool: string, args: Record<string, unknown>, key: string, o: { resumed: boolean; before?: () => Promise<boolean> }) => {
    const calls = z.object({ as: z.string(), apps: z.array(z.string()).optional() }).loose().safeParse(call.module.manifest.calls);
    if (!calls.success || !calls.data.apps?.includes(tool) || !d.moduleWrite) throw new HostRefused(`module ${call.module.name} files no ${tool} of its own on this install`);
    if (watching.has(key)) return { watching: true };
    if (await d.filed?.(call.module.name, key)) return { filed: true };
    watching.add(key);
    const file = d.moduleWrite;
    const as = calls.data.as;
    void (async () => {
      if ((o.before && !(await o.before())) || d.closed?.()) return;
      const r = await file({ module: call.module.name, agent: as, connection: "apps", tool, args, key, resumed: o.resumed });
      if (!(typeof r === "object" && r !== null && "kind" in r && r.kind === "ok")) console.error(`apps: ${tool} of ${String(args.name ?? args.app)} (${key}) was not run`, r);
    })()
      .catch((e: unknown) => console.error(`apps: ${tool} of ${String(args.name ?? args.app)} (${key}) failed`, e))
      .finally(() => watching.delete(key));
    return { watching: true };
  };
  // The pass's own deploys, rollbacks and incidents (reconcile.ts, health.ts), filed once per key.
  add("apps.file", z.strictObject({ tool: z.enum(["app_deploy", "app_rollback", "app_incident"]), args: z.record(z.string(), z.unknown()), key: z.string().min(1).max(200) }), async (call, a) => fileLater(call, a.tool, a.args, a.key, { resumed: false }));
  // A deploy that waited on its build (the module's `pending_deploys` ask `req`), filed as `waited` once the build has ended.
  // One watch per hand-off (`attempt`); asking again re-arms it after a kernel restart.
  add("apps.deploy_when_built", z.strictObject({ name: NAME, sha: z.string().regex(/^[0-9a-f]{40}$/), req: z.string().regex(/^[0-9a-f-]{36}$/), attempt: z.number().int().positive(), grace_sec: z.number().int().positive().optional() }), async (call, a) => {
    const decl = async () => (await d.store.pool.query("select decl from core.apps where workspace_id = $1 and name = $2 and enabled", [d.ws, a.name])).rows[0]?.decl;
    return fileLater(call, "app_deploy", { name: a.name, sha: a.sha, waited: true, req: a.req, ...(a.grace_sec ? { grace_sec: a.grace_sec } : {}) }, `deploy-built:${a.req}:${a.attempt}`, { resumed: true, before: async () => {
      // The commit is fetched first: an ask carried from legacy (its import) names one this server's cache may not hold yet.
      // ignore: one that can't be fetched now is the deploy's own answer
      const first = await decl();
      if (first) await images().commit(await sourceOf(a.name, Decl.parse(first)), a.sha).catch(() => undefined);
      // The launcher ends a build at 30 minutes: past this the deploy is filed whatever the build says, and decides itself.
      for (const end = Date.now() + WATCH_MAX_MS; Date.now() < end; ) {
        if (d.closed?.()) return false;
        const raw = await decl();
        if (!raw) return false;
        // ignore: a launcher that doesn't answer now is asked again on the next round
        const s = await images().state(await sourceOf(a.name, Decl.parse(raw)), a.sha).catch(() => ({ state: "building" as const }));
        if (s.state !== "building") break;
        await Bun.sleep(WATCH_MS);
      }
      return true;
    } });
  });
  // `retry: false`: a build of this commit that already failed is the answer, not built again.
  add("apps.image", z.strictObject({ name: NAME, sha: Sha.optional(), wait_s: z.number().int().min(0).max(120).optional(), retry: z.boolean().optional() }), async (call, a) => {
    const decl = await live(call, a.name);
    try {
      return await images().image(await sourceOf(a.name, decl), a.sha, { waitMs: (a.wait_s ?? 0) * 1000, ...(a.retry === false ? { retry: false } : {}) });
    } catch (e) {
      // A build that ran and failed is the commit's own: an answer, apart from the host's refusals.
      if (e instanceof BuildFailed) return { failed: true, detail: e.message };
      throw e;
    }
  });
  // Where the build of `sha` stands, starting nothing (`gone`: the app is switched off or removed): the platform's own pass
  // over the deploys waiting on a build.
  add("apps.build_state", z.strictObject({ name: NAME, sha: z.string().regex(/^[0-9a-f]{40}$/) }), async (_call, a) => {
    const { rows } = await d.store.pool.query(
      `select a.decl from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where a.workspace_id = $1 and a.name = $2 and a.enabled`,
      [d.ws, a.name],
    );
    if (!rows[0]) return { state: "gone" };
    return images().state(await sourceOf(a.name, Decl.parse(rows[0].decl)), a.sha);
  });
  // The app's built images but these (its serving one and the one a rollback returns to) go.
  // Every service's image of the kept generations: a few each.
  add("apps.image_keep", z.strictObject({ name: NAME, keep: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/)).max(32) }), async (call, a) => {
    await live(call, a.name);
    await images().keep(a.name, a.keep);
    return { ok: true };
  });
  // A new generation of the app at `image`, with its secrets read now and a credential staged for it (the serving one
  // stays valid until this generation is healthy). Answers the launcher's status, the app's grace and whether it is judged
  // by staying up (no health.url) rather than by its health path.
  // `run`: the compose file's settings the generation was built with (apps.image's answer, kept with the generation).
  add("apps.start", z.strictObject({ name: NAME, gen: z.number().int().positive(), image: IMAGE, cutover_by: z.number().int().positive(), run: ComposeRun.nullable().optional() }), async (call, a) => {
    const decl = await live(call, a.name);
    const startBy = Math.min(Date.now() + START_WINDOW_MS, a.cutover_by);
    if (startBy <= Date.now()) throw new HostRefused(`no time is left to start app ${a.name} in this call`);
    const dbUrl = decl.database ? `postgres://${encodeURIComponent(await host.apps.login(a.name))}:${encodeURIComponent(host.apps.password(a.name))}@postgres:5432/${encodeURIComponent(d.database)}` : undefined;
    const secrets: Record<string, string> = {};
    for (const key of decl.secrets ?? []) {
      // A declared *DATABASE_URL is the app's own login, never a pasted value.
      const v = dbUrl && key.endsWith("DATABASE_URL") ? dbUrl : d.vault.get(`apps/${a.name}/${key}`);
      if (v === undefined) throw new HostRefused(`app ${a.name}'s secret ${key} is not set: set it on the app's page, then deploy again`);
      secrets[key] = v;
    }
    if (dbUrl) secrets.DATABASE_URL = dbUrl;
    const calls = Object.keys(decl.calls ?? {}).length > 0;
    if (calls) secrets.AIDENHQ_APP_TOKEN = await host.apps.stage(a.name, a.gen);
    if (d.identityKeys) secrets.AIDENHQ_IDENTITY_KEYS = await d.identityKeys();
    const url = await d.appUrl?.(a.name);
    // The platform's own values win over the compose file's.
    // Every service's (legacy gave each the platform's values).
    const platform: Record<string, string> = { AIDENHQ_APP: a.name, ...(calls && d.toolsUrl ? { AIDENHQ_TOOLS_URL: d.toolsUrl } : {}), ...(url ? { AIDENHQ_APP_URL: url } : {}) };
    const tier = (await d.store.pool.query("select m.tier from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module where a.workspace_id = $1 and a.name = $2", [d.ws, a.name])).rows[0]?.tier;
    const spec = AppSpec.parse({ image: a.image, ...healthOf(decl, a.run), limits: limitsOf(decl), stateful: decl.stateful === true, secrets, startBy, ...confinement(decl, tier === undefined ? undefined : String(tier)), ...runOf(a.run, platform) });
    // The launcher keeps the running generation serving through the pull and replaces it only at the cutover. A refused
    // or late start leaves it running and routed; only this generation's staged credential goes.
    const started = d.port.start(a.name, a.gen, spec);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HostRefused(`app ${a.name}'s image is still downloading: the running app keeps serving; deploy again in a few minutes`)), startBy - Date.now() + CUTOVER_MS);
    });
    // The cutover happened: the gate stops sending visitors to the replaced container, and its credential stops working.
    const cutOver = async () => {
      await d.store.pool.query("update core.apps set address = null where workspace_id = $1 and name = $2 and gen < $3", [d.ws, a.name, a.gen]);
      await host.apps.replaced(a.name, a.gen);
    };
    let s;
    try {
      s = await Promise.race([started, late]);
    } catch (err) {
      const now = await d.port.status(a.name).catch((e: unknown) => (console.error(`apps: reading ${a.name} after a failed start failed`, e), null));
      if (now?.gen === a.gen) {
        // The launcher did start this generation (its answer was lost): judged like any start.
        s = now;
      } else {
        // A start that still cuts over after this one gave up (its docker run began inside the window) replaced the routed
        // container, with a credential already withdrawn: it leaves the gate, and the deploy the answer asks for brings
        // the app back.
        // ignore: a late start refused by its window (`startBy`) or by Docker leaves the running generation as it was.
        started.then(cutOver, () => undefined).catch((e: unknown) => console.error(`apps: retiring ${a.name}'s replaced route failed`, e));
        await host.apps.discard(a.name, a.gen);
        // A refused cutover starts the previous container again, perhaps at a new address: the route follows it.
        if (now?.state === "running" && now.address) await d.store.pool.query("update core.apps set address = $3 where workspace_id = $1 and name = $2 and gen = $4 and address is not null", [d.ws, a.name, now.address, now.gen]);
        throw err;
      }
    } finally {
      clearTimeout(timer);
    }
    await cutOver();
    return { ...s, grace_sec: decl.health?.grace_sec ?? DEFAULT_GRACE_S, liveness: !decl.health?.url };
  });
  // The generation proved itself: the gate routes to it and its credential becomes the app's only one. Only a generation
  // the launcher reports running now, healthy (or, with no health path, not restarted since it was judged), is routed.
  add("apps.route", z.strictObject({ name: NAME, gen: z.number().int().positive(), restarts: z.number().int().min(0) }), async (call, a) => {
    const decl = await live(call, a.name);
    const s = await d.port.status(a.name);
    if (!s || s.gen !== a.gen || s.state !== "running" || !s.address) throw new HostRefused(`app ${a.name} is not running generation ${a.gen}`);
    if (decl.health?.url ? !s.healthy : s.restarts !== a.restarts) throw new HostRefused(`app ${a.name}'s generation ${a.gen} stopped answering healthy`);
    await d.store.pool.query("update core.apps set address = $3, gen = $4 where workspace_id = $1 and name = $2 and (gen is null or gen <= $4)", [d.ws, a.name, s.address, a.gen]);
    await host.apps.activate(a.name, a.gen);
    return { routed: a.gen, address: s.address };
  });
  // Any agent may look at an app it was granted a viewing tool for (the kernel checked that grant); an app's own call only
  // at itself. The app must be enabled and routed. Answers the caller's key.
  // `gen`: a candidate generation the launcher runs but the gate does not route yet (a deploy's checks run before the route): it is
  // reached directly at the address the launcher reports, and only while it is the generation running now.
  const viewer = async (call: LiveCall, name: string, gen?: number) => {
    const who = await callerOf(call);
    if (who.app !== undefined && who.app !== name) throw new HostRefused(`app ${who.app} looks only at itself, not at app ${name}`);
    // A pull request preview (app-previews.ts) is looked at as its parent's declaration at its own address.
    const { rows } = await d.store.pool.query(
      `select a.name, a.decl, a.module, coalesce(m.enabled, false) as loaded_enabled, coalesce(m.state, 'missing') as module_state, case when p.name is null then a.address else p.address end as address
         from core.apps a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
         left join core.app_previews p on p.workspace_id = a.workspace_id and p.app = a.name and p.name = $2
       where a.workspace_id = $1 and (a.name = $2 or p.name is not null) and a.enabled`,
      [d.ws, name],
    );
    if (!rows[0]) throw new HostRefused(`no enabled app ${name}: app_list names them`);
    // The parent's module must be loaded for either: a switched-off module stops routing its preview too. A preview is not one of
    // core.apps and carries its own `preview` flag, so a later not-running read tells a failed preview from a pending first deploy.
    const app = String(rows[0].name);
    const preview = name !== app;
    const unready = notReady(app, { module: String(rows[0].module), enabled: rows[0].loaded_enabled === true, state: String(rows[0].module_state) });
    if (unready) throw new HostRefused(unready);
    const candidate = gen === undefined ? undefined : await d.port.status(name);
    const mine = candidate && candidate.gen === gen && candidate.state === "running" ? candidate : undefined;
    const address = gen === undefined ? z.string().nullable().parse(rows[0].address) : (mine?.address ?? null);
    return { app, preview, status: gen === undefined ? undefined : (mine ?? null), key: who.key, decl: Decl.extend({ expose: z.boolean().optional(), api: z.object({ paths: z.array(z.string()) }).optional(), checks: z.object({ render: z.array(z.string()).optional(), agent: z.array(z.string()).optional() }).optional() }).parse(rows[0].decl), address };
  };
  // What a page check plans from: whether the app runs healthy, where its health answers, whether people open it, its agent API's paths.
  add("apps.facts", z.strictObject({ name: SEEN, gen: z.number().int().positive().optional() }), async (call, a) => {
    const v = await viewer(call, a.name, a.gen);
    // One read of the generation: for a candidate, the same status says whether it runs and whether it is healthy.
    const s = v.status !== undefined ? v.status : await d.port.status(a.name);
    // An app the owner gave a shared hostname is opened by people as an exposed one is: the gate serves it from core.app_access.
    const shared = (await d.store.pool.query("select 1 from core.app_access where workspace_id = $1 and app = $2 and host is not null", [d.ws, v.app])).rows.length > 0;
    return { name: a.name, ...(v.preview ? { preview: true } : {}), agent_declared: v.decl.checks?.agent !== undefined, renders: d.jobs !== undefined && d.renderImage !== undefined, running: v.address !== null, healthy: s?.healthy === true, state: s?.state ?? null, health_path: v.decl.health?.url ? healthOf(v.decl).health : null, expose: v.decl.expose === true || shared, stateful: v.decl.stateful === true, api_paths: v.decl.api?.paths ?? [], render_paths: v.decl.checks?.render ?? null };
  });
  // One page render (or page probe) in the computer image: the module's script on the app's own network, signed in as a
  // member that may only read, or on the boxes network for a public web page. The kernel decides the network and the
  // identity, and the identity never comes back: it is written only into the job's input and redacted from its answer.
  let renders = 0;
  const waiting: { turn: () => void }[] = [];
  // A render queues for a slot as long as its call lives: no refusal for waiting (a deploy's check and a person's page both wait
  // their turn), but a call that ended while it waited starts no browser. A caller with its own deadline (`until`, ms since epoch: a
  // deploy's check, which must keep time for its rollback) leaves the queue at it.
  const slot = (call: LiveCall, until?: number): Promise<() => void> => {
    const release = () => {
      const next = waiting.shift();
      if (next) next.turn();
      else renders--;
    };
    if (call.ended) throw new HostRefused("the call ended before the page was rendered");
    if (renders < RENDERS_MAX) {
      renders++;
      return Promise.resolve(release);
    }
    return new Promise((ok, no) => {
      const ended = () => new HostRefused("the call ended while the page waited for the renderer");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const w = {
        turn: () => {
          clearTimeout(timer);
          // Handed the slot after the call ended: pass it on at once.
          if (!call.ended) return ok(release);
          release();
          no(ended());
        },
      };
      const leave = (why: HostRefused) => {
        const i = waiting.indexOf(w);
        if (i < 0) return;
        waiting.splice(i, 1);
        clearTimeout(timer);
        no(why);
      };
      waiting.push(w);
      call.cleanup.push(() => leave(ended()));
      if (until !== undefined) timer = setTimeout(() => leave(new HostRefused("no renderer slot came free before the caller's deadline")), Math.max(0, until - Date.now()));
    });
  };
  const Render = z.strictObject({
    script: z.string().min(1).max(RENDER_SCRIPT_MAX),
    input: z.record(z.string(), z.unknown()),
    timeout_s: z.number().int().min(5).max(120),
    wait_until: z.number().int().positive().optional(),
    target: z.union([z.strictObject({ app: SEEN, path: z.string().max(2000), gen: z.number().int().positive().optional() }), z.strictObject({ url: z.string() })]),
  });
  add("apps.render", Render, async (call, a) => {
    let at: { url: string; origin: string; network: "boxes" | { app: string }; as?: { app: string; key: string } };
    if ("app" in a.target) {
      const path = (() => {
        try {
          return plainPath(a.target.path);
        } catch (e) {
          throw new HostRefused(e instanceof Error ? e.message : String(e));
        }
      })();
      const v = await viewer(call, a.target.app, a.target.gen);
      // A preview's own build that never got running is a failed preview, not an app awaiting its first deploy: the module tells
      // them apart from the deploy history (`app_view`).
      if (!v.address) throw new HostRefused(`app ${a.target.app}${v.preview ? " (a preview)" : ""} isn't running: deploy or restart it first`);
      const origin = `http://${v.address}`;
      at = { url: `${origin}${path}`, origin, network: { app: a.target.app }, as: { app: a.target.app, key: v.key } };
    } else {
      await callerOf(call);
      let u: URL;
      try {
        u = await publicUrl(a.target.url, d.lookup ?? (async (h) => dnsLookup(h, { all: true })));
      } catch (e) {
        throw new HostRefused(e instanceof Error ? e.message : String(e));
      }
      at = { url: u.href, origin: u.origin, network: "boxes" };
    }
    // The app (and who may see it) is resolved first: an app awaiting its first deploy is told so even on an install that
    // renders no pages, rather than the renderer's own absence hiding the app's state.
    if (!d.jobs || !d.renderImage) throw new HostRefused("this install renders no pages: it has no computer image");
    if (JSON.stringify(a.input).length > JOB_INPUT_MAX - 4096) throw new HostRefused("the render's input is too large");
    const done = await slot(call, a.wait_until);
    let secret: string | undefined;
    const redact = (s: string) => (secret ? s.replaceAll(secret, "***") : s);
    try {
      // The job's own budget: the render's, or what a caller with its own deadline has left. A caller's deadline is told to the script (`budget_ms`), which answers with
      // what it has before the launcher stops it.
      const budget = a.wait_until === undefined ? a.timeout_s * 1000 : Math.min(a.timeout_s * 1000, a.wait_until - Date.now());
      if (budget < 1000) throw new HostRefused("the caller's deadline passed while the page waited for a renderer");
      // Minted once the render has its slot, so its five minutes cover the render, never the wait.
      secret = at.as ? agentSigner(d.vault)(at.as.app, at.as.key, READ_ONLY_MEMBER) : undefined;
      const input = JSON.stringify({ ...a.input, url: at.url, origin: at.origin, ...(a.wait_until === undefined ? {} : { budget_ms: budget }), ...(secret ? { headers: { [IDENTITY_HEADER]: secret } } : {}) });
      const r = await d.jobs.run({ image: d.renderImage, command: ["node", "-e", a.script], input, timeoutMs: budget, network: at.network, resultMax: RENDER_RESULT_MAX });
      const raw = r.output === null ? null : redact(r.output);
      let result: unknown = null;
      if (raw !== null) {
        try {
          result = JSON.parse(raw);
        } catch {
          // ignore: an answer that isn't JSON is no answer; the log says why
          result = null;
        }
      }
      return { result, exit_code: r.exitCode, timed_out: r.timedOut, log: redact(r.log).slice(-2000) };
    } catch (e) {
      throw new Error(redact(e instanceof Error ? e.message : String(e)));
    } finally {
      done();
    }
  });
  // app_page_canary (legacy apps-mcp canary.ts): one signed-in, page-level feedback submission as the owner's test user. Only
  // the agent's own app_page_canary call, on its own open task, mints (the grant to that tool is the test-user role legacy
  // called kernel.app-tester). The kernel runs its own renderer on the canary's own network with the one-time handoff code
  // written only into the job's input, scrubs the code from the answer, and revokes the session whatever happened.
  add("apps.canary", z.strictObject({ app: NAME, text: z.string().min(1).max(4000), path: z.string().max(2000).optional(), width: z.number().int().min(320).max(1920).optional() }), async (call, a) => {
    if (!d.jobs || !d.renderImage) throw new HostRefused("this install renders no pages: it has no computer image");
    const ref = call.ref;
    if (call.op !== "tool:apps.app_page_canary" || !ref) throw new HostRefused("only an agent's own app_page_canary call, on its own task, signs in as the test user");
    await viewer(call, a.app);
    const done = await slot(call);
    let session: { id: string; expires: string; revoked: boolean } | undefined;
    let secrets: string[] = [];
    const redact = (s: string) => scrubHandoff(secrets.reduce((x, v) => x.replaceAll(v, "***"), s));
    try {
      // Minted once the render has its slot, so the session's minutes cover the run, never the wait; a call that ended while
      // it waited mints nothing.
      if (call.ended) throw new HostRefused("the call ended before the browser started");
      const m = await mintTestSession({ store: d.store, ws: d.ws }, { agent: ref.agent, task: ref.task, app: a.app, mode: "test-write" });
      if ("kind" in m) throw new HostRefused(m.why);
      session = { id: m.id, expires: m.expires, revoked: false };
      secrets = [m.code, m.state];
      // A call that ends (its caller gone) ends the session at once: the browser, if it still runs, is signed out.
      const id = m.id;
      call.cleanup.push(() => void endTestSession({ store: d.store, ws: d.ws }, id, "call-ended").catch((e: unknown) => console.error("apps: revoking a test session failed", e)));
      if (call.ended) throw new HostRefused("the call ended before the browser started");
      const input = JSON.stringify({ listener: canaryOrigin(a.app), path: a.path?.startsWith("/") ? a.path : "/", text: a.text, width: a.width ?? 1280, code: m.code, state: m.state });
      const r = await d.jobs.run({ image: d.renderImage, command: ["node", "-e", CANARY_SCRIPT], input, timeoutMs: CANARY_TIMEOUT_MS, network: { canary: a.app }, resultMax: RENDER_RESULT_MAX });
      let result: unknown = null;
      if (r.output !== null) {
        try {
          result = JSON.parse(redact(r.output));
        } catch {
          // ignore: an answer that isn't JSON is no answer; the log says why
          result = null;
        }
      }
      return { result, timed_out: r.timedOut, log: redact(r.log).slice(-2000), session };
    } catch (e) {
      if (e instanceof HostRefused) throw e;
      throw new Error(redact(e instanceof Error ? e.message : String(e)));
    } finally {
      // The session never outlives the run, whatever happened above (a refused mint has none to revoke).
      if (session) session.revoked = await endTestSession({ store: d.store, ws: d.ws }, session.id, "run-finished").catch((e: unknown) => (console.error("apps: revoking a test session failed", e), false));
      done();
    }
  });
  add("apps.stop", Gen, async (call, a) => {
    await live(call, a.name);
    // Abandoned first: its credential goes even if the launcher's answer does not come back.
    await host.apps.discard(a.name, a.gen);
    // The route goes before the stop is tried: a container that will not stop is still not routed.
    await d.store.pool.query("update core.apps set address = null where workspace_id = $1 and name = $2 and gen <= $3", [d.ws, a.name, a.gen]);
    await d.port.stop(a.name, a.gen);
    return { stopped: a.gen };
  });
}

/** Stops every running app whose module was switched off or that its module no longer declares (its data is kept),
 * whichever generation the launcher runs, routed or still proving itself. */
export async function retireApps(d: Pick<AppsHost, "ws" | "store" | "port">): Promise<void> {
  const { rows } = await d.store.pool.query(
    `select a.name from core.apps a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
     where a.workspace_id = $1 and (not a.enabled or m.name is null or m.state <> 'loaded' or not m.enabled)`,
    [d.ws],
  );
  for (const r of rows) {
    const name = String(r.name);
    const s = await d.port.status(name);
    if (s?.state === "running") {
      await d.port.stop(name, s.gen);
      // The stopped generation leaves the gate, never a newer one a re-enabled app deployed meanwhile.
      await d.store.pool.query("update core.apps set address = null where workspace_id = $1 and name = $2 and gen <= $3", [d.ws, name, s.gen]);
      continue;
    }
    // Nothing running: a leftover route goes, while the app is still switched off and no newer generation was routed.
    await d.store.pool.query(
      `update core.apps a set address = null where a.workspace_id = $1 and a.name = $2 and a.address is not null and ($3::int is null or a.gen <= $3)
         and (not a.enabled or not exists (select 1 from core.modules m where m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled))`,
      [d.ws, name, s?.gen ?? null],
    );
  }
}
