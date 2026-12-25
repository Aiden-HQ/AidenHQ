import { HostFns } from "@aidenhq/core-sdk";
import { createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AppSpec, type AppStats, type AppStatus, JOB_INPUT_MAX, type AppPort } from "../../launcher/protocol.ts";
import { judge, judgeBy, failed, rollout, type Judging, type Verdict } from "./rollout.ts";
import { forgedIdentity, identityProbes, probeIdentity } from "./app-identity.ts";
import type { JobPort } from "../sandbox/index.ts";
import { ComposeRun } from "./app-compose.ts";
import { plainPath, publicUrl, type Lookup } from "./app-render.ts";
import { HELD_APPS_FILE, HELD_APPS_MAX_AGE_MS, HeldApps, type WorkspaceId, errText, log } from "../kinds/index.ts";
import { appsKeyId, endTestSession, HostRefused, mintTestSession, PASS_DOOR, type AppPasses, type LiveCall, type LoadedModule, type ModuleHost } from "../modhost/index.ts";
import { CANARY_SCRIPT, CANARY_TIMEOUT_MS, canaryOrigin, scrubHandoff } from "./canary.ts";
import { lockAppRoute, type Store } from "../store/index.ts";
import { appGone, firstDeployPending } from "./app-gone.ts";
import { BuildFailed, type AppImages, type Pulls } from "./app-images.ts";

// The apps platform's host functions (phase 3b Task 9): the declared apps run on the deploy port (`AppPort`, the
// launcher's `app` kind). The app's spec is assembled here from its live declaration and the vault, never from the
// worker's arguments: a worker names an app, a generation and an image, nothing else.

export type { AppImages } from "./app-images.ts";
export type AppsHost = {
  ws: WorkspaceId;
  store: Store;
  /** The kernel's own data folder, where the updater leaves the apps a dump-bearing update is holding down. */
  dataDir?: string;
  vault: { get(name: string): string | undefined; put(name: string, value: string): void };
  port: AppPort;
  // The gate's passes: a page render of one of the apps reaches it through the gate's pass door with one.
  passes: AppPasses;
  // The one image pull path (app-images.ts joinedPulls over `port.pull`), shared with the images' compose services.
  pulls: Pulls;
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
  /** Where an app's door is checked from (default `doorCheck`), and the board's origin its sign-in redirect names. */
  doorCheck?: (origin: string, board?: string) => Promise<{ ok: boolean; why?: string }>;
  boardOrigin?: () => string;
  /** How often a deploy waiting on its build looks at it (default 5 s). */
  watchMs?: number;
  /** Tests: how long a restored generation gets to answer healthy again (default 30 s). */
  restoredLookMs?: number;
  /** Tests: sees each write the kernel files for the platform in the background, to wait for it. */
  onFiling?: (filing: Promise<unknown>) => void;
};

const NAME = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const IMAGE = AppSpec.shape.image;
// What the app's list shows of its declaration (the page's Details).
const Listed = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  repo: z.string().optional(),
  own_repo: z.string().optional(),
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
  expose: z.boolean().optional(),
  api: z.object({ paths: z.array(z.string()) }).optional(),
  checks: z.object({ render: z.array(z.string()).optional(), agent: z.array(z.string()).optional() }).optional(),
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
// The limits of an app that declared none (1g, 1 CPU, 512 pids): an app that moved over keeps the room it had.
const DEFAULT_LIMITS = { memoryMb: 1024, cpus: 1, pids: 512 };
export const DEFAULT_GRACE_S = 60;
// How long the health tick waits for one app's launcher status before it reads that app as unknown.
const HEALTH_LOOK_MS = 8_000;
// How long a start may take and still replace the running generation: the launcher refuses a later cutover (`startBy`). Every
// image is on the host before the start (`apps.rollout` pulls them first), so a start never waits on a download.
export const START_WINDOW_MS = 45_000;
// What a rollout keeps of its call past the images' download for a failed verdict's restore (rollout.ts RESTORE_S); the start
// window and the app's grace come before it.
const RESTORE_MS = 45_000;
const PULL_MIN_MS = 5_000;
// An image built on this server: its local id.
const LOCAL_IMAGE = /^sha256:[0-9a-f]{64}$/;
// The identity gate's requests together, on one generation.
const IDENTITY_MS = 30_000;
// The vault key the deploy fingerprints are keyed with.
const CONFIG_KEY = "apps/config-key";
// How often a deploy waiting on its build looks at it.
const WATCH_MS = 5_000;
const WATCH_MAX_MS = 40 * 60_000;
// Page renders at once, install-wide: each is a browser.
const RENDERS_MAX = 2;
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
 * published target, else health.url's port. health.url is an address on the app's own network: another service's
 * name probes that service, another port is a health listener of the main service's own.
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
    // The host port in health.url while the service listens on another inside its container is a mix-up. Never the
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

// What Postgres answers a session of an app role that hit one of its limits (modhost/apps.ts ROLE_LIMITS), as the app logs it.
const DB_LIMIT = /canceling statement due to statement timeout|temporary file size exceeds temp_file_limit|idle-in-transaction timeout|transaction timeout/i;
// A little over the health tick's minute, so no line falls between two looks (a line seen twice joins the open incident).
const DB_LIMIT_SINCE_S = 90;
const errOf = (e: unknown) => errText(e).slice(0, 200);

/**
 * Whether `origin` opens: fetched as a visitor's browser would (its name through DNS, the proxy, TLS), never following a redirect. It
 * opens when its door answered: the gate's sign-in redirect to the board, a front door's challenge (Cloudflare Access), or a refusal
 * to an anonymous visitor (401). A `.localhost` origin resolves only on the server's own machine: it is reached through the gate.
 */
async function doorCheck(origin: string, board?: string): Promise<{ ok: boolean; why?: string }> {
  const u = new URL(origin);
  const local = u.hostname.endsWith(".localhost");
  const r = await fetch(local ? "http://gate:3130/" : `${u.origin}/`, { redirect: "manual", headers: local ? { host: u.host } : {}, signal: AbortSignal.timeout(HEALTH_LOOK_MS - 500) }).catch((e: unknown) => {
    const why = errOf(e);
    throw new Error(/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(why) ? "its name didn't resolve" : /certificate|TLS|SSL/i.test(why) ? "its certificate isn't ready" : `it didn't answer (${why})`);
  });
  await r.body?.cancel().catch(() => undefined);
  const to = r.headers.get("location");
  const host = to ? URL.parse(to, u.origin)?.hostname : undefined;
  const boardHost = board ? URL.parse(board)?.hostname : undefined;
  if (r.status >= 300 && r.status < 400 && host && (host === boardHost || host.endsWith(".cloudflareaccess.com"))) return { ok: true };
  if (r.status === 401) return { ok: true };
  return { ok: false, why: `its door answered ${r.status}` };
}

// One stalled launcher request never holds the health look (nor the tick's other work) past its own bound.
const withTimeout = <T>(p: Promise<T>, who: string) => Promise.race([p, new Promise<never>((_, reject) => void setTimeout(() => reject(new Error(`${who} did not answer in ${HEALTH_LOOK_MS / 1000} s`)), HEALTH_LOOK_MS).unref())]);

type HeldAppsRead = { down: Set<string>; started: Map<string, number> };

/** The apps the updater recorded as held down, from the marker it writes before stopping them. An absent, unreadable or stale
 *  marker holds nothing: an update that died mid-run must not hide a real outage forever. `started` maps a box the update
 *  brought back to when it did: the health tick holds each only through its own startup grace. */
function readHeldApps(dataDir: string | undefined, now = Date.now()): HeldAppsRead {
  const none: HeldAppsRead = { down: new Set(), started: new Map() };
  if (!dataDir) return none;
  try {
    const m = HeldApps.safeParse(JSON.parse(readFileSync(join(dataDir, HELD_APPS_FILE), "utf8")));
    if (!m.success || now - m.data.at > HELD_APPS_MAX_AGE_MS) return none;
    const started = new Map<string, number>();
    const back = m.data.started;
    if (back) for (const name of back.apps) started.set(name, back.at);
    return { down: new Set(m.data.apps), started };
  } catch {
    return none;
  }
}

/** An install that runs no apps deploys none: the code hosts watch no branch for them. */

/** Binds the `apps.*` host functions; answers the auto-deploying apps' branches, which the kernel serves as `codehost.deploy_branches`. */
export function bindAppHostFns(host: ModuleHost, d: AppsHost): { deployBranches(): Promise<{ repo: string; branch: string }[]> } {
  const declared = (m: LoadedModule) => m.manifest.powers?.includes("apps_host") === true;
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
  // A read is authorized by the module tool grant the kernel already checked: any identified agent reads any app, and an app's own call only itself.
  const mayRead = (who: { app?: string }, name: string) => who.app === undefined || who.app === name;
  // The enabled apps (or the one named) whose module is switched on and loaded; `anyState`: loaded or not (restarting, refused).
  const enabledApps = async (o: { name?: string; anyState?: true } = {}) =>
    (
      await d.store.pool.query(
        `select a.name, a.module, a.owner, a.decl, m.state, m.tier from core.apps a
           join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.enabled and ($3 or m.state = 'loaded')
         where a.workspace_id = $1 and a.enabled and ($2::text is null or a.name = $2) order by a.name`,
        [d.ws, o.name ?? null, o.anyState === true],
      )
    ).rows;
  const readable = async (call: LiveCall, name: string) => {
    const who = await callerOf(call);
    if (!mayRead(who, name)) throw new HostRefused(`app ${who.app} looks only at itself, not at app ${name}`);
    if (!(await enabledApps({ name }))[0]) throw new HostRefused(await appGone(d.store, d.ws, name, () => mayRead(who, name)));
  };
  const live = async (call: LiveCall, name: string): Promise<Decl> => {
    const [row] = await enabledApps({ name });
    const who = await callerOf(call);
    if (!row) throw new HostRefused(await appGone(d.store, d.ws, name, (app) => mayAct(call, who, { name, owner: app.owner })));
    if (who.app !== undefined && who.app !== name) throw new HostRefused(`app ${who.app} acts only on itself, not on app ${name}`);
    if (!mayAct(call, who, { name, owner: String(row.owner) })) throw new HostRefused(`only app ${name}'s owner (${String(row.owner)}) or the apps platform's own agents act on it`);
    return Decl.parse(row.decl);
  };
  const add = <S extends z.ZodType>(name: string, args: S, run: (call: LiveCall, a: z.infer<S>) => Promise<unknown>, db?: true) => host.registerHostFn(name, args, (call, a) => run(call, args.parse(a)), declared, db);
  const App = z.strictObject({ name: NAME });
  const Gen = z.strictObject({ name: NAME, gen: z.number().int().positive() });
  // An operational tool's precheck, before it records anything: the caller may act, and the launcher can answer for the app.
  add("apps.actionable", HostFns["apps.actionable"].args, async (call, a) => {
    await live(call, a.name);
    await d.port.status(a.name);
    return { ok: true };
  });

  // Every app this caller may read, each with its status, and (where it may act on the app) the owner and operational details.
  // `hidden`: how many enabled apps it leaves out for this caller (only an app's own call is held to itself), so app_list says so
  // instead of answering an empty list as if no app existed.
  add("apps.list", HostFns["apps.list"].args, async (call) => {
    const who = await callerOf(call);
    const rows = await enabledApps({ anyState: true });
    const shown = rows.filter((r) => mayRead(who, String(r.name)));
    const urls = await d.appUrls?.();
    const apps = shown.map((r) => {
      const decl = Listed.safeParse(r.decl);
      const x = decl.success ? decl.data : {};
      const repo = x.own_repo ?? x.repo;
      const url = urls?.get(String(r.name));
      const may = mayAct(call, who, { name: String(r.name), owner: String(r.owner) });
      return {
        name: String(r.name),
        module: String(r.module),
        ...(may ? { owner: String(r.owner) } : {}),
        title: x.title ?? String(r.name),
        description: x.description ?? "",
        ...(repo ? { repo } : {}),
        ...(may && x.sources?.length ? { sources: x.sources } : {}),
        ...(may && x.calls && Object.keys(x.calls).length ? { calls: x.calls } : {}),
        ...(may && x.actions?.length ? { actions: x.actions } : {}),
        ...(url ? { url } : {}),
        // Named, never dropped: an app whose module isn't loaded right now (restarting, or refused) is unknown, not gone.
        ...(r.state === "loaded" ? {} : { unavailable: `its module ${String(r.module)} isn't loaded right now (restarting or refused)` }),
      };
    });
    return { apps, hidden: rows.length - shown.length };
  });
  // `stats`: with the app's CPU and memory (one `docker stats` read: app_status asks, a deploy's health wait never does).
  add("apps.status", HostFns["apps.status"].args, async (call, a) => {
    await readable(call, a.name);
    const s = await d.port.status(a.name);
    if (!a.stats || !s || !d.port.stats) return s;
    const none: Record<string, AppStats> = {};
    const used = (await d.port.stats().catch((err: unknown) => (log("error", "apps", `reading ${a.name}'s CPU and memory failed`, err), none)))[a.name];
    return used ? { ...s, stats: used } : s;
  });
  // The periodic health tick's read: every enabled app's launcher status, for no agent (the module's own tick). A launcher that
  // cannot answer (Docker down, the socket gone) is the platform's fault, not the app's: it comes back as `fault`, never as an unhealthy app.
  add("apps.health", HostFns["apps.health"].args, async () => {
    const rows = await enabledApps();
    // Every app's CPU and memory in one read, beside the status reads; a launcher that can't say them leaves them out (they
    // decide no outage).
    const stats = withTimeout(d.port.stats?.() ?? Promise.resolve({}), "the launcher's stats").catch((err: unknown) => (log("error", "apps", "reading the apps' CPU and memory failed", err), {}));
    const held = readHeldApps(d.dataDir);
    const now = Date.now();
    const looks = await Promise.all(
      rows.map(async (r) => {
        const decl = Decl.safeParse(r.decl);
        const name = String(r.name);
        const grace = (decl.success ? decl.data.health?.grace_sec : undefined) ?? DEFAULT_GRACE_S;
        // A box the update brought back is held only through its startup grace: a health path still opening must not be
        // judged with the old deploy's expired grace.
        const since = held.started.get(name);
        const isHeld = held.down.has(name) || (since !== undefined && now - since < grace * 1000);
        const probe = { name, grace_sec: grace, liveness: !(decl.success && decl.data.health?.url), stateful: decl.success && decl.data.stateful === true, ...(isHeld ? { held: true } : {}) };
        try {
          return { ...probe, status: await withTimeout(d.port.status(probe.name), "the launcher") };
        } catch (err) {
          return { ...probe, fault: errText(err).slice(0, 300) };
        }
      }),
    );
    const used: Record<string, AppStats> = await stats;
    // Where each app opens, checked as a visitor reaches it, and the database limits an app's own log says it hit since the last look.
    const urls = (await d.appUrls?.().catch((e: unknown) => (log("error", "apps", "reading the apps' addresses failed", e), undefined))) ?? new Map<string, string>();
    const extra = await Promise.all(
      rows.map(async (r) => {
        const name = String(r.name);
        const decl = Decl.safeParse(r.decl);
        const url = urls.get(name);
        const door = url ? await withTimeout((d.doorCheck ?? doorCheck)(url, d.boardOrigin?.()), "the door check").catch((e: unknown) => ({ ok: false, why: errOf(e) })) : undefined;
        const log = decl.success && decl.data.database ? await withTimeout(d.port.logs(name, { tail: 200, since: DB_LIMIT_SINCE_S }), "the app's log").catch(() => "") : "";
        const hit = log.split("\n").find((l) => DB_LIMIT.test(l));
        return { ...(url ? { url, door } : {}), ...(hit ? { db_limit: hit.replace(/[\p{Cc}<>`]/gu, " ").trim().slice(0, 200) } : {}) };
      }),
    );
    return looks.map((l, i) => ({ ...l, ...(used[l.name] ? { stats: used[l.name] } : {}), ...extra[i] }));
  });
  // The newest lines of the app's services (`tail` 1-1000, one `service` or every one).
  add("apps.logs", HostFns["apps.logs"].args, async (call, a) => (await live(call, a.name), { log: await d.port.logs(a.name, { ...(a.service ? { service: a.service } : {}), ...(a.tail ? { tail: a.tail } : {}) }) }));
  // The app's image built from its repository at `sha` (default: its branch's head). A build still running after `wait_s`
  // answers `building` with the commit; it carries on, and asking again joins it.
  const images = () => d.images ?? (() => { throw new HostRefused("this install builds no app images (no computers launcher): deploy a digest-pinned image"); })();
  // What an app builds from, and whether it runs untrusted (every third-party module's app does, under gVisor; it builds
  // nothing and deploys digest-pinned images only).
  const sourceOf = async (name: string, decl: Decl) => {
    const { rows } = await d.store.pool.query("select m.tier from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module where a.workspace_id = $1 and a.name = $2", [d.ws, name]);
    const repo = decl.own_repo ?? decl.repo;
    const tier = rows[0]?.tier === undefined ? undefined : String(rows[0].tier);
    const { untrusted } = confinement(decl, tier);
    return { name, ...(repo ? { repo } : {}), ...(decl.path ? { path: decl.path } : {}), ...(decl.branch ? { branch: decl.branch } : {}), ...(decl.compose ? { compose: decl.compose } : {}), ...(untrusted ? { untrusted } : {}), ...(tier === "third-party" ? { thirdParty: true } : {}), ...healthHost(decl) };
  };
  const Sha = z.string().regex(/^[0-9a-f]{7,40}$/);
  // The full commit a deploy of `sha` (default: the branch's head) builds, building nothing.
  add("apps.commit", HostFns["apps.commit"].args, async (call, a) => {
    const decl = await live(call, a.name);
    return { sha: await images().commit(await sourceOf(a.name, decl), a.sha) };
  });
  // What a stateful deploy of `sha` (default: the branch's head) changes against `from`, the commit running now: the card the AI reviewer
  // reads. `stateful`: the app's declaration.
  add("apps.change", HostFns["apps.change"].args, async (call, a) => {
    const decl = await live(call, a.name);
    const src = await sourceOf(a.name, decl);
    const sha = await images().commit(src, a.sha);
    const change = images().change;
    return { sha, stateful: decl.stateful === true, ...(change ? await change(src, a.from, sha) : { diff: "", truncated: true, subject: "" }) };
  });
  // Whether the commit opts out of the post-deploy watch's rollback (a `No-Auto-Rollback:` trailer in its message).
  add("apps.no_auto_rollback", HostFns["apps.no_auto_rollback"].args, async (call, a) => {
    const decl = await live(call, a.name);
    const check = images().noAutoRollback;
    return { no_auto_rollback: check ? await check(await sourceOf(a.name, decl), a.sha) : false };
  });
  // The apps the platform's own reconcile pass deploys (for no agent): every enabled app with a
  // repository to build from (never a third-party module's: it deploys images only), with its repository (lowercase, as
  // the change feed names it) and branch. `auto`: it deploys when its branch moves (`auto_deploy`, default unless stateful); `first`: it gets its first
  // deploy once declared (every stateless app).
  const autoDeploying = async () =>
    (await enabledApps()).flatMap((r) => {
      if (r.tier === "third-party") return [];
      const decl = Decl.safeParse(r.decl);
      const repo = decl.success ? (decl.data.own_repo ?? decl.data.repo) : undefined;
      if (!decl.success || !repo) return [];
      const auto = decl.data.auto_deploy ?? decl.data.stateful !== true;
      const first = decl.data.stateful !== true;
      return auto || first ? [{ app: String(r.name), repo: repo.toLowerCase(), branch: decl.data.branch ?? "main", auto, first }] : [];
    });
  add("apps.auto_deploying", HostFns["apps.auto_deploying"].args, autoDeploying, true);
  // The branches a code host announces moves of for the apps' auto-deploy (its `push` events), whatever repositories it
  // watches otherwise: each auto-deploying app's repository and branch.
  // The local code host announces its own merges: only the other repositories' branches are named.
  const deployBranches = async () => [...new Map((await autoDeploying()).filter((a) => a.auto && !a.repo.startsWith("local/")).map((a) => [`${a.repo}@${a.branch}`, { repo: a.repo, branch: a.branch }])).values()];
  // Files one of the module's own `calls.tools.apps` calls in the background, as its `calls.as` agent, once per key: a subscriber pass
  // never waits on a deploy's build and health checks. Filed before and not in flight now: that filing ended, or a restart
  // cut it off mid-send (never sent again).
  const watching = new Set<string>();
  const fileLater = async (call: { module: { name: string; manifest: { calls?: unknown } } }, tool: string, args: Record<string, unknown>, key: string, o: { resumed: boolean; before?: () => Promise<boolean> }) => {
    const calls = z.object({ as: z.string(), tools: z.object({ apps: z.array(z.string()).optional() }).loose().optional() }).loose().safeParse(call.module.manifest.calls);
    if (!calls.success || !calls.data.tools?.apps?.includes(tool) || !d.moduleWrite) throw new HostRefused(`module ${call.module.name} files no ${tool} of its own on this install`);
    if (watching.has(key)) return { watching: true };
    if (await d.filed?.(call.module.name, key)) return { filed: true };
    watching.add(key);
    const file = d.moduleWrite;
    const as = calls.data.as;
    void (async () => {
      if ((o.before && !(await o.before())) || d.closed?.()) return;
      const r = await file({ module: call.module.name, agent: as, connection: "apps", tool, args, key, resumed: o.resumed });
      if (!(typeof r === "object" && r !== null && "kind" in r && r.kind === "ok")) log("error", "apps", `${tool} of ${String(args.name ?? args.app)} (${key}) was not run`, r);
    })()
      .catch((e: unknown) => log("error", "apps", `${tool} of ${String(args.name ?? args.app)} (${key}) failed`, e))
      .finally(() => watching.delete(key));
    return { watching: true };
  };
  // The pass's own deploys, rollbacks and incidents (reconcile.ts, health.ts), filed once per key.
  add("apps.file", HostFns["apps.file"].args, async (call, a) => fileLater(call, a.tool, a.args, a.key, { resumed: false }));
  // A deploy that waited on its build (the module's `pending_deploys` ask `req`), filed as `waited` once the build has ended.
  // One watch per hand-off (`attempt`); asking again re-arms it after a kernel restart.
  add("apps.deploy_when_built", HostFns["apps.deploy_when_built"].args, async (call, a) => {
    const decl = async () => (await d.store.pool.query("select decl from core.apps where workspace_id = $1 and name = $2 and enabled", [d.ws, a.name])).rows[0]?.decl;
    return fileLater(call, "app_deploy", { name: a.name, sha: a.sha, waited: true, req: a.req, ...(a.grace_sec ? { grace_sec: a.grace_sec } : {}) }, `deploy-built:${a.req}:${a.attempt}`, { resumed: true, before: async () => {
      // The commit is fetched first: a resumed ask (a restore onto a new server) can name one this server's cache does not hold yet.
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
        await Bun.sleep(d.watchMs ?? WATCH_MS);
      }
      return true;
    } });
  });
  // An image on the launcher's host, pinned by its digest, waited for up to `waitMs`; still downloading then, undefined (it
  // carries on, and a later call joins it).
  const pulled = async (ref: string, waitMs: number): Promise<string | undefined> => {
    const p = d.pulls.pull(ref);
    const got = await Promise.race([p, Bun.sleep(waitMs).then(() => undefined)]);
    if (got === undefined) p.catch((e: unknown) => log("error", "apps", `pulling ${ref} failed`, e));
    return got;
  };
  // `retry: false`: a build of this commit that already failed is the answer, not built again.
  // `image`: a digest-pinned image given as is, pulled onto the host instead (still downloading after `wait_s`: `downloading`).
  add("apps.image", z.strictObject({ name: NAME, sha: Sha.optional(), image: IMAGE.optional(), wait_s: z.number().int().min(0).max(120).optional(), retry: z.boolean().optional() }), async (call, a) => {
    const decl = await live(call, a.name);
    if (a.image !== undefined) {
      // One built here is its local id: nothing to pull.
      if (LOCAL_IMAGE.test(a.image)) return { image: a.image };
      const pinned = await pulled(a.image, (a.wait_s ?? 0) * 1000);
      return pinned === undefined ? { downloading: true } : { image: pinned };
    }
    try {
      return await images().image(await sourceOf(a.name, decl), a.sha, { waitMs: (a.wait_s ?? 0) * 1000, ...(a.retry === false ? { retry: false } : {}) });
    } catch (e) {
      // A build that ran and failed is the commit's own: an answer, apart from the host's refusals.
      if (e instanceof BuildFailed) return { failed: true, detail: e.message, deterministic: e.deterministic };
      throw e;
    }
  });
  // Where the build of `sha` stands, starting nothing (`gone`: the app is switched off or removed): the platform's own pass
  // over the deploys waiting on a build.
  add("apps.build_state", z.strictObject({ name: NAME, sha: z.string().regex(/^[0-9a-f]{40}$/) }), async (_call, a) => {
    const [row] = await enabledApps({ name: a.name });
    if (!row) return { state: "gone" };
    return images().state(await sourceOf(a.name, Decl.parse(row.decl)), a.sha);
  });
  // The app's built images but these (its serving one and the one a rollback returns to) go.
  // Every service's image of the kept generations: a few each.
  add("apps.image_keep", HostFns["apps.image_keep"].args, async (call, a) => {
    await live(call, a.name);
    await images().keep(a.name, a.keep);
    return { ok: true };
  });
  // The generation's spec, assembled here from the app's live declaration and the vault (never from the worker's arguments). `stage`:
  // the credential a starting generation carries (none while only its fingerprint is asked).
  const specOf = async (name: string, decl: Decl, image: string, run: ComposeRun | null | undefined, startBy: number, stage?: () => Promise<string>): Promise<AppSpec> => {
    const dbUrl = decl.database ? `postgres://${encodeURIComponent(await host.apps.login(name))}:${encodeURIComponent(await host.apps.password(name))}@postgres:5432/${encodeURIComponent(d.database)}` : undefined;
    const secrets: Record<string, string> = {};
    for (const key of decl.secrets ?? []) {
      // A declared *DATABASE_URL is the app's own login, never a pasted value.
      const v = dbUrl && key.endsWith("DATABASE_URL") ? dbUrl : d.vault.get(`apps/${name}/${key}`);
      if (v === undefined) throw new HostRefused(`app ${name}'s secret ${key} is not set: set it on the app's page, then deploy again`);
      secrets[key] = v;
    }
    if (dbUrl) secrets.DATABASE_URL = dbUrl;
    const calls = Object.keys(decl.calls ?? {}).length > 0;
    if (calls && stage) secrets.AIDENHQ_APP_TOKEN = await stage();
    if (d.identityKeys) secrets.AIDENHQ_IDENTITY_KEYS = await d.identityKeys();
    const url = await d.appUrl?.(name);
    // The platform's own values win over the compose file's; every service gets them.
    const platform: Record<string, string> = { AIDENHQ_APP: name, ...(calls && d.toolsUrl ? { AIDENHQ_TOOLS_URL: d.toolsUrl } : {}), ...(url ? { AIDENHQ_APP_URL: url } : {}) };
    const tier = (await d.store.pool.query("select m.tier from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module where a.workspace_id = $1 and a.name = $2", [d.ws, name])).rows[0]?.tier;
    return AppSpec.parse({ image, ...healthOf(decl, run), limits: limitsOf(decl), stateful: decl.stateful === true, secrets, startBy, ...confinement(decl, tier === undefined ? undefined : String(tier)), ...runOf(run, platform) });
  };
  // What a deploy would run, as one keyed hash: the image, the declaration's effect, every secret's value, the compose settings and
  // the limits; never what differs per generation (its start window, its credential). A deploy that matches the serving generation's
  // changes nothing. Keyed, so the record never holds a digest of a secret.
  const configOf = (spec: AppSpec): string => {
    const { startBy: _startBy, secrets, ...rest } = spec;
    const { AIDENHQ_APP_TOKEN: _token, ...kept } = secrets ?? {};
    const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v);
    return createHmac("sha256", configKey()).update(JSON.stringify(sorted({ ...rest, secrets: kept }))).digest("hex");
  };
  const configKey = () => {
    let k = d.vault.get(CONFIG_KEY);
    if (!k) d.vault.put(CONFIG_KEY, (k = randomBytes(32).toString("base64url")));
    return k;
  };
  // The fingerprint of what a deploy of `image` with these compose settings would run now (apps.rollout answers the same for what it
  // ran), and whether the app is judged by staying up (no health.url) rather than by its health path.
  add("apps.config", z.strictObject({ name: NAME, image: IMAGE, run: ComposeRun.nullable().optional() }), async (call, a) => {
    const decl = await live(call, a.name);
    return { config: configOf(await specOf(a.name, decl, a.image, a.run, Date.now() + START_WINDOW_MS)), liveness: !decl.health?.url };
  });
  // What the identity gate probes on an app, from its declaration (and whether the owner shared it at a host of its own). `app`: the
  // app whose sharing counts (a pull request preview is shared as its parent is).
  const probesOf = async (app: string, decl: Decl) => {
    const shared = (await d.store.pool.query("select 1 from core.app_access where workspace_id = $1 and app = $2 and host is not null", [d.ws, app])).rows.length > 0;
    return identityProbes({ expose: decl.expose === true || shared, api_paths: decl.api?.paths ?? [], health_path: decl.health?.url ? healthOf(decl).health : null });
  };
  const forged = (name: string) => () => forgedIdentity(name, appsKeyId(d.vault));
  // A generation the launcher runs, judged for the app: routed by `core.apps` once proven, its credential then the app's only one;
  // a failed one goes with its staged credential, and the generation it replaced (`prev`, kept by the launcher and still holding the
  // app's credential) runs again at its own address.
  const deployJudging = (module: string, name: string, gen: number, decl: Decl, prev: number | null): Judging => ({
    port: d.port,
    name,
    gen,
    liveness: !decl.health?.url,
    ...(d.restoredLookMs === undefined ? {} : { restoredLookMs: d.restoredLookMs }),
    // The declaration as it stands when the gate runs: one changed while the generation proved itself is probed as it is now.
    probes: async () => {
      const [row] = await enabledApps({ name });
      return probesOf(name, row ? Decl.parse(row.decl) : decl);
    },
    forged: forged(name),
    route: async (address) => {
      // The deploying module says whether the generation still serves the app's newest deploy ask (an auto-deploy a newer push
      // replaced while it proved itself does not), under the app's route lock, which the module's push recording takes before it
      // replaces an ask (apps-platform reconcile.ts): no newer ask lands between that answer and the route.
      const routed = await d.store.tx(async (tx): Promise<string | { superseded: string } | { row: Record<string, unknown> | undefined }> => {
        await lockAppRoute(tx, name);
        const now = await host.workers.invoke(module, "tool:apps.deploy_current", { name, gen }, 30_000, { bound: { connection: "apps", account: "default" } });
        if (!("ok" in now)) return `whether generation ${gen} is still ${name}'s newest deploy could not be read: ${now.why}`.slice(0, 400);
        const current = z.object({ current: z.boolean() }).safeParse(now.value);
        if (!current.success) return `whether generation ${gen} is still ${name}'s newest deploy could not be read`;
        if (!current.data.current) return { superseded: `a newer deploy of ${name} was asked for while generation ${gen} proved itself: it runs instead` };
        const row = (await tx.query("select address, gen from core.apps where workspace_id = $1 and name = $2", [d.ws, name])).rows[0];
        const up = await tx.query("update core.apps set address = $3, gen = $4 where workspace_id = $1 and name = $2 and (gen is null or gen <= $4) returning name", [d.ws, name, address, gen]);
        return up.rowCount ? { row } : `a newer generation of ${name} is routed`;
      });
      if (typeof routed === "string" || "superseded" in routed) return routed;
      const row = routed.row;
      try {
        await host.apps.activate(name, gen);
      } catch (e) {
        // Its credential didn't take over: the route goes back to the generation that still holds the app's credential.
        await d.store.pool.query("update core.apps set address = $3, gen = $4 where workspace_id = $1 and name = $2 and gen = $5", [d.ws, name, row?.address ?? null, row?.gen ?? null, gen]);
        return `generation ${gen}'s credential could not be activated: ${errText(e)}`.slice(0, 400);
      }
      // The generation it replaced was kept for a restore: no longer needed.
      await d.port.release(name, gen).catch((e: unknown) => log("error", "apps", `removing ${name}'s replaced generation failed`, e));
      return undefined;
    },
    restore:
      prev === null
        ? undefined
        : {
            gen: prev,
            run: async () => {
              await host.apps.discard(name, gen);
              const s = await d.port.restore(name, prev, gen);
              // Back at its own address, also when the failed one was routed already.
              if (s.address) await d.store.pool.query("update core.apps set address = $3, gen = $4 where workspace_id = $1 and name = $2 and gen in ($4, $5)", [d.ws, name, s.address, prev, gen]);
            },
          },
    retire: async () => {
      // Abandoned first: its credential goes even if the launcher's answer does not come back. The route goes before the stop is
      // tried: a container that will not stop is still not routed.
      await host.apps.discard(name, gen);
      await d.store.pool.query("update core.apps set address = null where workspace_id = $1 and name = $2 and gen <= $3", [d.ws, name, gen]);
      await d.port.stop(name, gen);
    },
  });
  // The launcher starts generation `gen`, stopping (keeping) the running one at the cutover. A refused start leaves that one running
  // and routed; only this generation's staged credential goes.
  const startGen = async (name: string, gen: number, spec: AppSpec): Promise<AppStatus> => {
    let s: AppStatus;
    try {
      s = await d.port.start(name, gen, spec);
    } catch (err) {
      const now = await d.port.status(name).catch((e: unknown) => (log("error", "apps", `reading ${name} after a failed start failed`, e), null));
      if (now?.gen !== gen) {
        await host.apps.discard(name, gen);
        throw err;
      }
      // The launcher did start this generation (its answer was lost): judged like any start.
      s = now;
    }
    // The cutover happened: the gate answers "not running" at once instead of waiting on the stopped container. The serving
    // credential stays: a failed verdict restores that generation as it was.
    await d.store.pool.query("update core.apps set address = null where workspace_id = $1 and name = $2 and gen < $3", [d.ws, name, gen]);
    return s;
  };
  // One rollout per app at a time: a deploy whose call ended leaves its rollout running here, and settling it joins that one.
  const rolling = new Map<string, Promise<Verdict & { config?: string }>>();
  const once = (name: string, run: () => Promise<Verdict & { config?: string }>) => {
    const p = run().finally(() => rolling.delete(name));
    rolling.set(name, p);
    return p;
  };
  const EndsAt = z.number().int().positive();
  // Generation `gen` of the app at `image` (`run`: the compose settings it was built with), rolled out by `until` (ms since epoch): its
  // spec assembled here from the app's live declaration and the vault, with a credential staged for it (the serving one stays valid
  // until this one is routed, so a restore needs nothing new). `prev`: the generation running now, which a failed verdict brings
  // back. `grace_sec`: the caller's shorter wait. Answers the verdict and the generation's fingerprint.
  add("apps.rollout", Gen.extend({ image: IMAGE, run: ComposeRun.nullable().optional(), prev: z.number().int().positive().nullable(), grace_sec: z.number().positive().optional(), until: EndsAt }), async (call, a) => {
    if (rolling.has(a.name)) return { healthy: false, started: false, detail: `a rollout of ${a.name} is still running: try again` };
    return once(a.name, async () => {
      let decl: Decl;
      let spec: AppSpec;
      try {
        decl = await live(call, a.name);
        // Every registry image of the generation on the host first (a restart's or rollback's may have been swept since it last ran);
        // one built here is its local id, kept by `apps.image_keep`. A download that would leave the call no time to judge and
        // restore starts nothing.
        // At least a few seconds: an image already here answers at once, whatever the budget.
        const waitMs = Math.max(PULL_MIN_MS, a.until - Date.now() - START_WINDOW_MS - RESTORE_MS - Math.min(a.grace_sec ?? Infinity, decl.health?.grace_sec ?? DEFAULT_GRACE_S) * 1000);
        const refs = [...new Set([a.image, ...(a.run?.services ?? []).map((x) => x.image)])].filter((r) => !LOCAL_IMAGE.test(r));
        if ((await Promise.all(refs.map((r) => pulled(r, waitMs)))).includes(undefined)) throw new HostRefused(`app ${a.name}'s image is still downloading: the running app keeps serving; deploy again in a few minutes`);
        spec = await specOf(a.name, decl, a.image, a.run, Date.now() + START_WINDOW_MS, () => host.apps.stage(a.name, a.gen));
      } catch (e) {
        return { healthy: false, started: false, detail: errText(e) };
      }
      const v = await rollout({ ...deployJudging(call.module.name, a.name, a.gen, decl, a.prev), start: () => startGen(a.name, a.gen, spec), grace: decl.health?.grace_sec ?? DEFAULT_GRACE_S, shorter: a.grace_sec, until: a.until });
      return v.started ? { ...v, config: configOf(spec) } : v;
    });
  });
  // A generation a restart left mid-rollout (still `starting` in the platform's record), settled as its own rollout would have:
  // routed already (only the record was lost) → healthy; running and proven by its grace → routed; anything else → failed, the
  // generation it replaced restored. One still rolling out here is joined.
  add("apps.settle", HostFns["apps.settle"].args, async (call, a) => {
    const rolling1 = rolling.get(a.name);
    if (rolling1) return rolling1;
    const decl = await live(call, a.name);
    const row = (await d.store.pool.query("select address, gen from core.apps where workspace_id = $1 and name = $2", [d.ws, a.name])).rows[0];
    const routed = row?.gen === null || row?.gen === undefined ? null : Number(row.gen);
    if (routed === a.gen && typeof row?.address === "string") {
      // Its credential's promotion too, should the rollout have ended between the two (it changes nothing when done).
      await host.apps.activate(a.name, a.gen);
      return { healthy: true, started: true, identity: "" };
    }
    // A launcher that can't answer now fails the call: the generation stays unsettled for the next look, never judged on no answer.
    const s = await d.port.status(a.name);
    // What it would replace: the routed generation (the route stays on it through the rollout), else the one running now.
    const prev = routed !== null && routed < a.gen ? routed : s && s.gen < a.gen && s.state === "running" ? s.gen : null;
    const o = deployJudging(call.module.name, a.name, a.gen, decl, prev);
    if (s?.gen !== a.gen) {
      // It never got a container, and the generation it would replace still runs and is routed (or there is none): nothing replaced
      // it. One the launcher already stopped for it, or that runs again unrouted (a restore cut off before its route), is restored, as
      // a failed verdict would.
      if (prev === null || (s?.gen === prev && s.state === "running" && typeof row?.address === "string")) return { healthy: false, started: false, detail: "cut off before it started (the kernel restarted)" };
      return failed(o, "cut off before it was judged (the kernel restarted)");
    }
    const deadline = judgeBy({ startedAt: s.startedAt, grace: decl.health?.grace_sec ?? DEFAULT_GRACE_S, until: a.until });
    return judge(o, { baseline: 0, deadline, graceS: Math.max(1, Math.round((deadline - Date.now()) / 1000)) });
  });
  // The identity gate on the routed generation (app_check reads it; a rollout runs it itself).
  add("apps.identity", HostFns["apps.identity"].args, async (call, a) => {
    const v = await viewer(call, a.name);
    if (v.gen === null || v.address === null) throw new HostRefused(`app ${a.name} isn't running: deploy or restart it first`);
    return probeIdentity({ port: d.port, name: a.name, gen: v.gen, probes: await probesOf(v.app, v.decl), forged: forged(a.name)(), until: Date.now() + IDENTITY_MS });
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
      `select a.name, a.owner, a.decl, a.gen, case when p.name is null then a.address else p.address end as address from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
         left join core.app_previews p on p.workspace_id = a.workspace_id and p.app = a.name and p.name = $2
       where a.workspace_id = $1 and (a.name = $2 or p.name is not null) and a.enabled`,
      [d.ws, name],
    );
    if (!rows[0]) throw new HostRefused(`${await appGone(d.store, d.ws, name, () => who.app === undefined || who.app === name)}: app_list names them`);
    const candidate = gen === undefined ? undefined : await d.port.status(name);
    const mine = candidate && candidate.gen === gen && candidate.state === "running" ? candidate : undefined;
    const address = gen === undefined ? z.string().nullable().parse(rows[0].address) : (mine?.address ?? null);
    return { app: String(rows[0].name), owner: String(rows[0].owner), who, gen: rows[0].gen === null ? null : Number(rows[0].gen), status: gen === undefined ? undefined : (mine ?? null), key: who.key, decl: Decl.parse(rows[0].decl), address };
  };
  // What a page check plans from: whether the app runs healthy, where its health answers, whether people open it, its agent API's
  // paths; and its owner, for a caller that may act on it (the platform's own agents address its incidents to them).
  add("apps.facts", HostFns["apps.facts"].args, async (call, a) => {
    const v = await viewer(call, a.name);
    const s = await d.port.status(a.name);
    // An app the owner gave a shared hostname is opened by people as an exposed one is: the gate serves it from core.app_access.
    const shared = (await d.store.pool.query("select 1 from core.app_access where workspace_id = $1 and app = $2 and host is not null", [d.ws, v.app])).rows.length > 0;
    return { name: a.name, ...(mayAct(call, v.who, { name: v.app, owner: v.owner }) ? { owner: v.owner } : {}), agent_declared: v.decl.checks?.agent !== undefined, renders: d.jobs !== undefined && d.renderImage !== undefined, running: v.address !== null, healthy: s?.healthy === true, state: s?.state ?? null, health_path: v.decl.health?.url ? healthOf(v.decl).health : null, expose: v.decl.expose === true || shared, stateful: v.decl.stateful === true, api_paths: v.decl.api?.paths ?? [], render_paths: v.decl.checks?.render ?? null };
  });
  // One page render (or page probe) in the computer image: the module's script on a network of its own whose one other member
  // is the gate's pass door, with a pass for one generation of the app as the calling agent, a member that may only read (the
  // gate signs that identity); or on the boxes network for a public web page. The kernel decides the network and the pass,
  // and the pass never comes back: it is written only into the job's input, redacted from its answer and ended after it.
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
  add("apps.render", HostFns["apps.render"].args, async (call, a) => {
    if (!d.jobs || !d.renderImage) throw new HostRefused("this install renders no pages: it has no computer image");
    let at: { url: string; origin: string; network: "boxes" | { canary: string }; as?: { app: string; key: string; address: string } };
    if ("app" in a.target) {
      const path = (() => {
        try {
          return plainPath(a.target.path);
        } catch (e) {
          throw new HostRefused(errText(e));
        }
      })();
      const v = await viewer(call, a.target.app, a.target.gen);
      if (!v.address) throw new HostRefused(v.gen === null ? `app ${a.target.app} ${firstDeployPending(v.decl, a.target.tried)}` : `app ${a.target.app} isn't running: deploy or restart it first`);
      at = { url: `${PASS_DOOR}${path}`, origin: PASS_DOOR, network: { canary: a.target.app }, as: { app: a.target.app, key: v.key, address: v.address } };
    } else {
      await callerOf(call);
      let u: URL;
      try {
        u = await publicUrl(a.target.url, d.lookup ?? (async (h) => dnsLookup(h, { all: true })));
      } catch (e) {
        throw new HostRefused(errText(e));
      }
      at = { url: u.href, origin: u.origin, network: "boxes" };
    }
    if (JSON.stringify(a.input).length > JOB_INPUT_MAX - 4096) throw new HostRefused("the render's input is too large");
    const done = await slot(call, a.wait_until);
    let secret: string | undefined;
    const redact = (s: string) => (secret ? s.replaceAll(secret, "***") : s);
    try {
      // The job's own budget: the render's, or what a caller with its own deadline has left. A caller's deadline is told to the script (`budget_ms`), which answers with
      // what it has before the launcher stops it.
      const budget = a.wait_until === undefined ? a.timeout_s * 1000 : Math.min(a.timeout_s * 1000, a.wait_until - Date.now());
      if (budget < 1000) throw new HostRefused("the caller's deadline passed while the page waited for a renderer");
      // Minted once the render has its slot, so it covers the render, never the wait.
      secret = at.as ? d.passes.mint("ahqr", { app: at.as.app, agent: at.as.key, origin: PASS_DOOR, address: at.as.address, until: Date.now() + budget + 10_000 }) : undefined;
      const input = JSON.stringify({ ...a.input, url: at.url, origin: at.origin, ...(a.wait_until === undefined ? {} : { budget_ms: budget }), ...(secret ? { headers: { "x-aidenhq-app-session": secret } } : {}) });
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
      throw new Error(redact(errText(e)));
    } finally {
      if (secret) d.passes.end(secret);
      done();
    }
  });
  // app_page_canary: one signed-in, page-level feedback submission as the owner's test user. Only
  // the agent's own app_page_canary call, on its own open task, mints (the grant to that tool is the test-user role
  // `kernel.app-tester`). The kernel runs its own renderer on the canary's own network with the one-time handoff code
  // written only into the job's input, scrubs the code from the answer, and revokes the session whatever happened.
  add("apps.canary", HostFns["apps.canary"].args, async (call, a) => {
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
      call.cleanup.push(() => void endTestSession({ store: d.store, ws: d.ws }, id, "call-ended").catch((e: unknown) => log("error", "apps", "revoking a test session failed", e)));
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
      throw new Error(redact(errText(e)));
    } finally {
      // The session never outlives the run, whatever happened above (a refused mint has none to revoke).
      if (session) session.revoked = await endTestSession({ store: d.store, ws: d.ws }, session.id, "run-finished").catch((e: unknown) => (log("error", "apps", "revoking a test session failed", e), false));
      done();
    }
  });
  return { deployBranches };
}

/** Stops every running app whose module was switched off or that its module no longer declares (its data is kept),
 * whichever generation the launcher runs, routed or still proving itself, and a degraded one whose other services still run (a
 * failed sidecar reads the whole generation as exited). */
export async function retireApps(d: Pick<AppsHost, "ws" | "store" | "port">): Promise<void> {
  const { rows } = await d.store.pool.query(
    `select a.name from core.apps a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
     where a.workspace_id = $1 and (not a.enabled or m.name is null or m.state <> 'loaded' or not m.enabled)`,
    [d.ws],
  );
  for (const r of rows) {
    const name = String(r.name);
    const s = await d.port.status(name);
    if (s && (s.state === "running" || s.services?.some((x) => x.state === "running"))) {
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
