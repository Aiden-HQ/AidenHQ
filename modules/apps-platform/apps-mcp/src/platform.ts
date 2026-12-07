// Shared wiring: registry, engine, health probe, status rows, incident webhook.
import type { LocalAppBuild } from "./local-build.js";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dbName, dropPreviewDatabase, provisionDatabase, WAREHOUSE } from "./database.js";
import { SOURCES_SQL, sourcesProvisioner } from "./warehouse-sources.js";
import { APP_SOURCES_SQL, appLogins, appSourcesProvisioner } from "./app-sources.js";
import { createEngine, NOTHING_STARTED, type Engine, type ProbeOutcome } from "./deploy.js";
import { composeRuntime, type Runtime } from "./runtime.js";
import { NoPod, type kubeRuntime } from "./kube-runtime.js";
import { apiTarget, SEND_SCRIPT, targetContainer, TIMEOUT_MS, type ApiRequest, type Resolve, type Send } from "./api.js";
import { AGENT_TIMEOUT_MS, CHECK_SCRIPT, CHECK_TIMEOUT_MS, PlatformFault, agentProbeScope, identityProbeArgs, identityDoors, mergeScans, noHttpSurface, processUids, identityPorts, identityProbes, unprobedServices, judgeAgent, judgePage, plan, probeResult, type Declared, type Kind, type PageFacts, type PortAnswers, type ProbeResult } from "./checks.js";
import { MANIFEST_FILE, parseManifest } from "./manifest.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { BROWSER_IMAGE, CANARY_NETWORK, RENDER_TIMEOUT_MS, renderArgs, VIEW_SCRIPT, WEB_NETWORK, type Lookup, type Render, type ViewTarget, type ViewResult } from "./view.js";
import { checkout, checkoutPr, commitMessage, diffForDeploy, resolveCommit, show, type GitEnv } from "./git.js";
import { loadRegistry, type App } from "./registry.js";
import { pickService, scriptCommand } from "./run.js";
import { posix } from "node:path";
import { openStore, type Store } from "./store.js";
import { EDGE_CONTAINER, edgeTarget, exposes, tailnetNode, writeServeConfig, type EdgeTarget } from "./tailnet.js";
import { agentSigner, forgedIdentity, IDENTITY_HEADER, memberScope } from "./identity.js";
import { readonlyPool, type WarehouseDeps } from "./sources.js";
import { parseChecks, probeFailure, PROBE, withoutSamples, type Quality } from "./quality.js";
import { oneShotAnswer, oneShotInput, oneShotName, oneShotRun } from "./one-shot.js";
import { previewApp } from "./previews.js";
import { certificates, doorHost, doorIp, doorUrl, NO_DOOR, RESERVED_NAME, WAITING_FOR_NODE, WAITING_FOR_TUNNEL, NOT_SERVED, readDoor, tlsCheck, WAITING_FOR_CERTIFICATE, type TlsCheck } from "./doors.js";

const run = promisify(execFile);

/** Writes a file other services read, when it changed; atomic (a reader never sees half of it). */
function writeAtomic(file: string, text: string): void {
  try {
    if (readFileSync(file, "utf8") === text) return;
  // ignore: an unreadable file is simply rewritten
  } catch {}
  writeFileSync(`${file}.tmp`, text, { mode: 0o644 });
  renameSync(`${file}.tmp`, file);
}

export type AppsEvent = { connection: "apps"; kind: "app.deployed" | "app.incident"; resource: string; id: string; data: Record<string, string> };

/** Whether a failure came from the docker exec wrapper (it attaches stdout, exit code and `killed`), not from our own checks. */
const dockerFailure = (err: unknown): boolean => typeof err === "object" && err !== null && "stdout" in err && "killed" in err;

/** A probe failure's own fields: the helper's stdout (a `PROBE <class>` or `HTTP <status>` line), its exit code, and whether it timed out. */
const probeSignal = (err: unknown) => {
  const field = (key: string): unknown => (typeof err === "object" && err !== null && key in err ? Reflect.get(err, key) : undefined);
  const stdout = field("stdout"), code = field("code"), killed = field("killed");
  return { stdout: typeof stdout === "string" ? stdout : "", code: typeof code === "number" ? code : undefined, killed: killed === true };
};

interface PlatformConfig {
  /** A local module's app service image, built in a build box by the kernel (local-build.ts kernelBuilder). */
  buildLocalImage?: (b: LocalAppBuild) => Promise<string>;
  /** Hosted: where apps run (kube-runtime.ts) and how their images build (local-build.ts contextBuilder). */
  kube?: ReturnType<typeof kubeRuntime>;
  buildContext?: (b: { app: string; service: string; dir: string }) => Promise<string>;
  registryPath: string; // the compiled registry (config/apps.modules.yaml)
  appsData: string;
  secretsDir: string;
  hostSecretsDir: string;
  identityKeyFile: string; // apps-mcp's Ed25519 key (vault identity/apps.pem): agents' identity at apps (identity.ts)
  identityKeysHostFile: string; // the public keys.json as the Docker daemon sees it: mounted into every app
  dbPath: string;
  urlBase: string; // https://aidenhq-apps.<tailnet>.ts.net: the apps' own tailnet node, never the board's host; "" on no tailnet (loopback)
  edgeDir: string; // the apps node's serve config dir (tailnet.ts)
  healthImage: string; // apps-mcp's own image (self-image.ts): helper containers run in it
  git: GitEnv;
  gateFile?: string; // the gate's compiled config (config/gate.json): its `previews` turns on shared apps' previews
  appsNodeFile?: string; // config/apps-node (compile): `tailnet` when the apps' tailnet node is the instance's door (tailnet.ts tailnetNode)
  previewsFile?: string; // which shared apps' previews run, for the gate (scripts/edge.ts PREVIEWS_FILE)
  doorsFile?: string; // which apps the gate's doors serve, on which loopback port (doors.ts), beside the previews file
  /** Tells the owner one thing needs them (a `decision` notice, de-duplicated by `key`): the kernel's /v1/notify. */
  notify?: (text: string, key: string) => Promise<void>;
  /** One source event on the apps connection, handed to the durable outbox that posts it to the kernel's log: `app.deployed` after a healthy deploy, `app.incident` when one opens. */
  event?: (e: AppsEvent) => Promise<void>;
  /** An app with `calls:`: its credential from the kernel (principal.ts), and the kernel's apps listener its code calls. */
  appCredential?: (app: App) => Promise<void>;
  toolsUrl?: string;
  /** The apps node's `tailscale status --json` (tests stub it). */
  nodeStatus?: () => Promise<{ BackendState?: string; AuthURL?: string }>;
  tlsCheck?: TlsCheck; // a public door's certificate check (doors.ts); tests stub it
  /** The Docker client every engine call goes through (tests inject a failing one); default: `docker` via execFile. */
  exec?: (args: string[], o?: { env?: Record<string, string>; input?: string; timeout?: number; both?: boolean }) => Promise<string>;
}

export function createPlatform(cfg: PlatformConfig, log: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void }) {
  const sign = agentSigner(cfg.identityKeyFile);
  const store = openStore(cfg.dbPath);
  const apps = (): App[] => loadRegistry(cfg.registryPath);
  const find = (name: string): App => apps().find((a) => a.name === name) ?? (() => { throw new Error(`unknown app ${name}`); })();
  const healthy = new Map<string, boolean>();
  // Each app's quality checks from its last probe (quality.ts): findings only, never part of `healthy`.
  const quality = new Map<string, Quality>();
  // Why each app's last failed health probe failed (a class, or `health answered HTTP <status>`), and whether the app itself
  // answered: the only failure the post-deploy watch rolls back on (loops.ts).
  const failures = new Map<string, { why: string; appSide: boolean }>();
  // Each app whose last probe couldn't run because the platform's own Docker call failed (daemon unreachable or erroring),
  // with the short reason: a platform fault, never the app's. Such an app reads as unknown, and the health tick opens no
  // incident for it (loops.ts). A probe that runs clears it, whatever it answers.
  const faults = new Map<string, string>();
  const cache = new Map<string, Awaited<ReturnType<typeof status>>>(); // last computed status per app: the health tick fills it
  const errors = new Map<string, string>(); // why the last reconcile of an app failed before anything started

  const exec: NonNullable<PlatformConfig["exec"]> = cfg.exec ?? (async (args, o) => {
    try {
      const p = run("docker", args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("DOCKER_"))), ...o?.env }, maxBuffer: 50e6, timeout: o?.timeout ?? 900_000 });
      if (o?.input !== undefined) p.child.stdin?.end(o.input); // stdin, so SQL with a password never shows in argv
      const r = await p;
      return o?.both ? `${r.stdout}${r.stderr}` : r.stdout;
    } catch (err: any) {
      const e = new Error(`docker ${args.slice(0, 3).join(" ")} failed${err.killed ? " (timed out)" : ""}: ${String(err.stderr || err.message).trim().slice(-600)}`);
      throw Object.assign(e, { stdout: String(err.stdout ?? ""), killed: Boolean(err.killed), code: typeof err.code === "number" ? err.code : undefined });
    }
  });

  const rt: Runtime = cfg.kube ?? composeRuntime({ exec, appsData: cfg.appsData });
  /** A node script run here (hosted: apps-mcp reaches app pods directly), failing like `exec` does: code, stdout, killed. */
  const local = (script: string, args: string[], o: { input?: string; timeout?: number } = {}) => new Promise<string>((ok, no) => {
    const c = execFile(process.execPath, ["-e", script, ...args], { timeout: o.timeout ?? 120_000, maxBuffer: 50e6 }, (err, stdout, stderr) => (err ? no(Object.assign(new Error(`${String(stderr || err.message).trim().slice(-600)}`), { stdout, killed: Boolean(err.killed), code: typeof err.code === "number" ? err.code : undefined })) : ok(stdout)));
    c.stdin?.end(o.input ?? "");
  });
  const WH = { app: WAREHOUSE.app, service: WAREHOUSE.service };
  // In the warehouse's own container as its superuser (local socket auth there): no network path or password.
  const superSql = (q: string) => rt.execIn(WH, ["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "warehouse", "-d", WAREHOUSE.db], { input: q }).then(() => undefined);
  const dropPreviewDb = (name: string) => superSql(dropPreviewDatabase(name));
  // The sources' roles and schemas (warehouse-sources.ts), one step of every loop tick.
  const provisionSources = sourcesProvisioner({
    points: process.env.WAREHOUSE_POINTS_FILE ?? "/config/points/warehouse.json",
    sql: SOURCES_SQL,
    // Ready over TCP: on a fresh volume the image first runs its init scripts on a socket-only server, which must finish first.
    container: () => rt.execIn(WH, ["pg_isready", "-q", "-h", "127.0.0.1", "-U", "warehouse", "-d", WAREHOUSE.db], { timeout: 15_000 })
      .then(() => rt.instanceOf(WH), () => undefined),
    run: superSql,
    log,
  });
  // The grants for the sources apps declare (app-sources.ts): every tick, and right after a login is provisioned.
  const provisionAppSources = appSourcesProvisioner({
    points: process.env.WAREHOUSE_POINTS_FILE ?? "/config/points/warehouse.json",
    sql: APP_SOURCES_SQL,
    logins: () => appLogins(apps(), store.previews()),
    container: () => rt.execIn(WH, ["pg_isready", "-q", "-h", "127.0.0.1", "-U", "warehouse", "-d", WAREHOUSE.db], { timeout: 15_000 }).then(() => rt.instanceOf(WH), () => undefined),
    run: superSql,
    log,
  });

  /** The health probe as a one-shot with its answer in a file: the same path as every other helper (one-shot.ts). */
  const oneShotProbe = (app: App): Promise<string> => {
    const answer = oneShotAnswer(cfg.appsData, "probe");
    const args = ["run", "--rm", ...answer.mount, "--pull", "never", "--network", `app-${app.name}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "64m", cfg.healthImage, "node", "-e", PROBE, app.health.url!];
    return oneShotRun(exec, args, oneShotName("probe"), answer.answer, { timeout: 45_000 }).finally(answer.cleanup);
  };
  /** Could the platform's Docker client reach the daemon just now? Asked only when a failed probe printed no class of its own. */
  const daemonAnswers = (): Promise<boolean> => exec(["version", "--format", "{{.Server.Version}}"], { timeout: 5000 }).then(() => true, () => false);
  /** The platform-fault reason for a failure that isn't the app's (`probe could not run: <error>`). */
  const faultReason = (err: unknown) => `probe could not run: ${String(err instanceof Error ? err.message : err).trim().slice(0, 200)}`;
  /**
   * Whether the platform itself couldn't run a probe. The probe printed its own class when it ran (a refused connection, no
   * status in time), so only a failure with none of that is the platform's; hosted, the probe reaches the pod with no Docker
   * call at all, so a hosted failure without a class is the platform's too.
   */
  const couldNotRun = async (err: unknown): Promise<boolean> => {
    if (err instanceof NoPod) return false; // the app's pod is gone: its outage, not a failure to query the platform
    // The runner already decided this: a `wait` failed with the helper still present. The daemon may answer `version` by the
    // time it is asked, so the check below would call it the app's; the runner's own verdict is the one to trust.
    if (err instanceof PlatformFault) return true;
    if (/^PROBE (\S+)$/m.test(probeSignal(err).stdout)) return false;
    return cfg.kube ? true : !(await daemonAnswers());
  };

  // The app's own answer, from the probe's `HTTP <status>` line: an error, and hosted (the probe never follows a redirect) a
  // 3xx too, which is its response. Composed, a followed redirect never surfaces a 3xx, so only 4xx/5xx count.
  const STATUS = cfg.kube ? /^HTTP ([345]\d\d)$/ : /^HTTP ([45]\d\d)$/;
  const probe = async (app: App): Promise<ProbeOutcome> => {
    const started = Date.now();
    let ok = false;
    let fault: string | undefined;
    try {
      faults.delete(app.name); // this probe ran (or its docker call did): no platform fault stands
      if (app.health.url) {
        // Hosted: every compose service name of the app is its pod's address (kube-runtime.ts).
        const run = cfg.kube ? (async () => { const u = new URL(app.health.url!); u.hostname = await cfg.kube!.address(app); return local(PROBE, [u.href, "manual"]); })() : oneShotProbe(app);
        const out = await run.then(
          (o) => (failures.delete(app.name), o),
          async (err: unknown) => {
            const { stdout, code, killed } = probeSignal(err);
            // The probe's own exit 2 with `HTTP <status>`: the app answered with an error and, hosted (where the probe never
            // follows a redirect), with a 3xx, which is its response too. Composed, a followed redirect never surfaces a 3xx.
            const status = code === 2 ? STATUS.exec(stdout.trim())?.[1] : undefined;
            if (status) failures.set(app.name, { why: `health answered HTTP ${status}`, appSide: true });
            else if (err instanceof NoPod) {
              // The app has no running pod (exited, evicted, CrashLoopBackOff): its outage, with the class an exited container raises.
              failures.set(app.name, { why: `health probe failed: ${String(err.message).slice(0, 200)}`, appSide: false });
            } else if (await couldNotRun(err)) {
              fault = faultReason(err); // not an app answer: records no `ok = false`
              failures.set(app.name, { why: fault, appSide: false });
              return undefined;
            } else {
              // A refused connection names the port it tried: an app listening elsewhere inside its container is the usual cause.
              const why = probeFailure({ stdout, exit: code, killed });
              failures.set(app.name, { why: why.endsWith("connection-refused") ? `${why} on port ${new URL(app.health.url!).port || 80}: nothing listens there inside the app's container (health.url names the container's port, not \`port:\`)` : why, appSide: false });
            }
            return undefined;
          },
        );
        if (fault) {
          // Its checks weren't evaluated either: unknown, and a stale `ok` reading doesn't persist.
          quality.set(app.name, { state: "unknown", why: fault });
          log.warn({ app: app.name, err: fault }, "health probe could not run");
        } else {
          ok = out !== undefined;
          // Down: its checks weren't evaluated (unknown keeps their findings open; the outage is the availability incident's).
          quality.set(app.name, out !== undefined ? parseChecks(out) : { state: "unknown", why: "the health check failed" });
        }
      } else {
        failures.delete(app.name); // a class recorded for an earlier url isn't this app's reason
        ok = await engine.containersHealthy(app);
      }
    } catch (err) {
      // The platform's own call failed: a platform fault, never the app's, so `healthy` keeps its last reading and status reads
      // unknown. A call that failed with the daemon answering is an older failure, recorded as the class it is.
      if (await couldNotRun(err)) fault = faultReason(err);
      failures.set(app.name, { why: fault ?? probeFailure({}), appSide: false });
      if (fault && app.health.url) quality.set(app.name, { state: "unknown", why: fault });
      log.warn({ app: app.name, err: String(err) }, "health probe failed");
    }
    if (fault) {
      faults.set(app.name, fault);
      return { ok: false, fault, ms: Date.now() - started };
    }
    healthy.set(app.name, ok);
    return { ok, ms: Date.now() - started };
  };

  /** Is the apps' tailnet node this instance's door now: configured (tailnet.ts tailnetNode) and logged in? Re-read on use. */
  const node = (): boolean => nodeConfigured() && nodeUp;
  const engine: Engine = createEngine({
    exec,
    runtime: rt,
    ...(cfg.buildContext ? { buildContext: cfg.buildContext } : {}),
    ...(cfg.buildLocalImage ? { buildLocalImage: cfg.buildLocalImage } : {}),
    store,
    appsData: cfg.appsData,
    secretsDir: cfg.secretsDir,
    hostSecretsDir: cfg.hostSecretsDir,
    identityKeysHostFile: cfg.identityKeysHostFile,
    tailnetNode: () => node(),
    checkout: (app, sha) => (app.preview ? checkoutPr(cfg.git, app, sha!) : checkout(cfg.git, app, sha)), // a preview: its PR head (previews.ts)
    probe: (app) => probe(app),
    probeFailure: (app) => healthFailure(app),
    check: (app, declared) => checkApp(app, declared),
    identity: (app) => identityCheck(app),
    expose: () => syncEdge().catch((err) => log.warn({ err: String(err) }, "apps node sync failed")),
    provisionDb: async (app) => {
      await provisionDatabase(app, { secretsDir: cfg.secretsDir, sql: superSql });
      // Its declared sources are set up and readable before it starts (its startup may query them): until then the deploy is
      // refused before anything runs, and the reconcile loop retries it.
      if (app.sources.length) {
        await provisionSources();
        await provisionAppSources(dbName(app.name));
      }
    },
    ...(cfg.appCredential ? { appCredential: cfg.appCredential } : {}),
    ...(cfg.toolsUrl ? { toolsUrl: cfg.toolsUrl } : {}),
    log,
    // One event per deploy row: the kernel's log dedupes on (connection, id), so a retry is one event and a redeploy another.
    deployed: (app, e) => (cfg.event?.({ connection: "apps", kind: "app.deployed", resource: app.name, id: `deploy:${e.id}`, data: { sha: e.sha } }) ?? Promise.resolve())
      .catch((err) => log.warn({ app: app.name, err: String(err) }, "app.deployed event not sent")),
  });

  /**
   * The apps' tailnet node (tailnet.ts): serves exactly the exposed, once-healthy local apps, joins each one's own network
   * and leaves the networks of the rest (before reap's `compose down`, which can't remove a network the node is on).
   */
  async function syncEdge(): Promise<void> {
    const want = new Map<string, EdgeTarget>();
    const all = apps();
    await refreshNode(all.some((a) => exposes(a) && a.host === "local" && store.publishable(a.name))).catch((err) => log.warn({ err: String(err) }, "apps node login check failed"));
    // Healthy previews of served apps too (previews.ts), at their own ports.
    const previews = store.previews().flatMap((r) => {
      const parent = all.find((a) => a.name === r.app);
      return r.status === "healthy" && parent ? [previewApp(parent, r.pr, r.port)] : [];
    });
    // The gate's doors (doors.ts) first: the same apps the node would serve, at their registry port on the host's loopback.
    // Written before any app's generated Compose file is read, so a withheld app's door closes even when a Compose file
    // elsewhere is unreadable (a throw below must not leave a withdrawn route up).
    try {
      const reserved = readDoor(cfg.gateFile)?.reserved ?? [];
      const targets = (list: App[]) => `${JSON.stringify(Object.fromEntries(list.map((a) => { try { return [a.name, rt.door(a, engine.deployed(a) ? engine.compose(a) : undefined)]; } catch (err) { log.warn({ app: a.name, err: String(err) }, "door target unreadable: no door"); return [a.name, undefined]; } }).filter(([, t]) => t !== undefined)), null, 1)}\n`;
      const served = all.filter((a) => a.port && a.host === "local" && store.publishable(a.name));
      if (cfg.doorsFile) {
        writeAtomic(cfg.doorsFile, targets(served.filter((a) => exposes(a) && !reserved.includes(a.name))));
        // Every app that serves HTTP, exposed or not, for the owner's app sessions (the gate's `app_sessions`, beside the doors).
        writeAtomic(posix.join(posix.dirname(cfg.doorsFile), "apps.json"), targets(served));
      }
    } catch (err) {
      log.warn({ err: String(err) }, "doors file not written");
    }
    // Each app's own target, read one at a time: one unreadable Compose file must not keep the others from being served.
    for (const app of [...all, ...previews]) {
      if (!exposes(app) || app.host !== "local" || !store.publishable(app.name)) continue;
      let t: EdgeTarget | undefined;
      try {
        t = engine.deployed(app) ? edgeTarget(app, engine.compose(app)) : undefined;
      } catch (err) {
        log.warn({ app: app.name, err: String(err) }, "apps node target skipped");
      }
      if (t) want.set(`app-${app.name}`, t);
    }
    writeServeConfig(cfg.edgeDir, [...want.values()]);
    // The gate's view: shared apps' healthy previews and their loopback ports (it checks each against its own config).
    try {
      if (cfg.previewsFile) writeAtomic(cfg.previewsFile, `${JSON.stringify(Object.fromEntries(previews.filter((p) => p.share?.host).map((p) => [p.name, p.port])), null, 1)}\n`);
    } catch (err) {
      log.warn({ err: String(err) }, "previews file not written");
    }
    if (!node()) return; // no apps node container without Tailscale (compose profile off)
    const joined = Object.keys(JSON.parse(await exec(["inspect", EDGE_CONTAINER, "--format", "{{json .NetworkSettings.Networks}}"])) ?? {}).filter((n) => n.startsWith("app-"));
    const changes = [
      ...joined.filter((n) => !want.has(n)).map((n) => ["disconnect", n]),
      ...[...want.keys()].filter((n) => !joined.includes(n)).map((n) => ["connect", n]),
    ];
    for (const [op, net] of changes) await exec(["network", op!, net!, EDGE_CONTAINER]).catch((err) => log.warn({ net, err: String(err) }, `apps node network ${op} failed`));
  }

  /**
   * The apps' tailnet node is a door only once it is logged in (`tailscale status` BackendState Running): until then apps
   * require a signed identity, as without a node. A node with no join key signs in once: when an app is served and it says
   * NeedsLogin, the owner gets a generic decision, and its login link (a bearer secret: whoever opens it can put the node on
   * their own tailnet) is shown only on the board's Apps page, behind the owner's sign-in (/internal/apps-node).
   */
  let nodeUp = false;
  let nodeLogin: string | undefined;
  let askedLogin = false;
  const nodeConfigured = (): boolean => tailnetNode(cfg.appsNodeFile, cfg.urlBase);
  const nodeStatus = cfg.nodeStatus ?? (async () => JSON.parse(await exec(["exec", EDGE_CONTAINER, "tailscale", "--socket=/tmp/tailscaled.sock", "status", "--json"])) as { BackendState?: string; AuthURL?: string });
  async function refreshNode(needed: boolean): Promise<void> {
    if (!nodeConfigured()) {
      nodeUp = false;
      nodeLogin = undefined;
      return;
    }
    let st = await nodeStatus().catch(() => ({}) as { BackendState?: string; AuthURL?: string });
    if (needed && st.BackendState === "NeedsLogin" && !st.AuthURL) {
      // ignore: a failed start is seen by the status read right below
      await exec(["exec", EDGE_CONTAINER, "tailscale", "--socket=/tmp/tailscaled.sock", "up", "--timeout=5s", `--hostname=${process.env.APPS_TS_HOSTNAME || "aidenhq-apps"}`]).catch(() => {});
      st = await nodeStatus().catch(() => st);
    }
    nodeUp = st.BackendState === "Running";
    nodeLogin = st.BackendState === "NeedsLogin" ? st.AuthURL : undefined;
    if (nodeUp) askedLogin = false;
    if (nodeLogin && needed && cfg.notify && !askedLogin) {
      await cfg.notify("Agent-built apps need one Tailscale sign-in: open the board's Apps page to approve it.", "apps-edge:login");
      askedLogin = true;
    }
  }

  // An unshared app opens on the apps' tailnet node. Without one there is no door a browser can use: the app requires a signed
  // identity (tailnet.ts anonymousCallers) and only the gate mints one for people, so a loopback link would only be refused;
  // the status row says `unpublished` instead (the board explains it).
  const nodeUrl = (app: App): string | undefined => (exposes(app) && node() ? `${cfg.urlBase}:${app.port}` : undefined);
  const certOk = certificates(cfg.tlsCheck ?? tlsCheck);
  /**
   * The gate's door for an exposed app without the node (doors.ts): its URL once it opens, else why not. Local: once the
   * app is served (in the doors file). Public: once its certificate verifies too. A Cloudflare domain: once the gate answers
   * there. Never a link that would only be refused.
   */
  const door = (app: App): { url?: string; unpublished?: string } => {
    if (nodeConfigured() && !nodeUp) return { unpublished: WAITING_FOR_NODE };
    const d = readDoor(cfg.gateFile);
    if (!d) return { unpublished: NO_DOOR };
    if (d.reserved.includes(app.name)) return { unpublished: RESERVED_NAME };
    if (!(app.host === "local" && store.publishable(app.name))) return { unpublished: NOT_SERVED };
    const ip = doorIp(d.base);
    if (d.scheme === "https" && !certOk(doorHost(d, app.name), ip)) return { unpublished: ip ? WAITING_FOR_CERTIFICATE : WAITING_FOR_TUNNEL };
    return { url: doorUrl(d, app.name) };
  };
  const url = (app: App): string | undefined => (app.share?.host ? `https://${app.share.host}` : (nodeUrl(app) ?? (exposes(app) ? door(app).url : undefined)));
  /** Does the gate serve previews (settings.edge.previews)? Re-read on use, as apply rewrites it. */
  const gatePreviews = (): boolean => {
    try {
      return !!cfg.gateFile && !!JSON.parse(readFileSync(cfg.gateFile, "utf8")).previews;
    } catch {
      return false;
    }
  };
  /**
   * Does the instance name a test user (settings.edge.test_user)? The canary tool exists only then, as the design says: a
   * default install lists no tool it can never run. Re-read on use, like the previews setting.
   */
  const gateTestUser = (): boolean => {
    try {
      return !!cfg.gateFile && !!JSON.parse(readFileSync(cfg.gateFile, "utf8")).test_user;
    } catch {
      return false;
    }
  };
  /** A preview's URL (previews.ts): its gate host when the gate serves previews, else the apps' tailnet node (none without one). */
  const previewUrl = (app: App): string | undefined => (app.share?.host ? (gatePreviews() ? `https://${app.share.host}` : undefined) : nodeUrl(app));
  /**
   * Whether this app's previews are switched off for good (previews.ts): a shared app's only door is the gate, and with
   * settings.edge.previews off the gate serves none. A missing URL for any other reason is a flap, which keeps them.
   */
  const previewOff = (app: App): boolean => !!app.share?.host && !gatePreviews();

  async function status(app: App) {
    const last = store.lastDeploy(app.name);
    const inc = store.openIncident(app.name);
    // A deploy that got nothing running reads as failed: a failed first deploy, or one whose build never ran and had nothing to fall back on.
    // An app under a platform fault (its probe couldn't run: the Docker client is broken) is unknown, never unhealthy: the
    // containers' own reading would also fail with the socket, and the fault is the platform's, not the app's.
    const fault = faults.get(app.name);
    // A deploy whose own identity gate couldn't run is unknown: the app is up, but nothing verified the commit.
    const cur = store.deployed(app.name);
    const gateFault = cur?.status === "unknown" ? cur.detail : undefined;
    const state = !last ? "not deployed" : last.status === "failed" || (last.status === "build_failed" && !store.goodDeploys(app.name).length) ? "failed" : fault || gateFault ? "unknown" : (healthy.get(app.name) ?? (await engine.containersHealthy(app).catch(() => false))) ? "healthy" : "unhealthy";
    // A faulted attempt with nothing running (the unverified revision was stopped and no previous one could be restored)
    // must not report itself as the deployed revision: its detail is the state reason, not a running commit.
    const shown = (store.running(app.name) || cur?.status !== "unknown") ? { sha: cur?.sha, deployed_at: cur?.at, deployed_by: cur?.by } : {};
    // ignore: a failed read reads as none
    const stats = last && last.status !== "failed" ? await engine.stats(app).catch(() => undefined) : undefined;
    return {
      name: app.name, repo: app.repo, healthy: state === "healthy", state, ...shown, auto_deploy: app.auto_deploy, owner: app.owner, url: url(app), ...(exposes(app) && !node() && door(app).unpublished ? { unpublished: door(app).unpublished } : {}), panel: app.panel,
      // Recent deploys (newest first): who deployed which commit and how it ended, so a reader can check a merged commit was
      // deployed by the platform's own auto-deploy rather than by hand. Deep enough that a merged commit hasn't scrolled out.
      deploys: store.recentDeploys(app.name, 20).map(({ sha, at, by, status }) => ({ sha, at, by, status })),
      // Its open PRs' previews (previews.ts): reviewers may open them; nothing depends on them.
      previews: store.previews().filter((r) => r.app === app.name).map((r) => ({ pr: r.pr, sha: r.sha, state: r.status, url: previewUrl(previewApp(app, r.pr, r.port)), ...(r.reason ? { reason: r.reason } : {}) })),
      ...(inc ? { incident: { opened_at: inc.opened_at, kind: inc.kind, detail: inc.detail } } : {}),
      ...((gateFault ?? fault) ? { state_reason: gateFault ?? fault } : {}),
      ...(stats ? { stats } : {}),
    };
  }

  // Before the first health tick the row is still identified (repo and auto_deploy), so a reader can match it to its app.
  const cached = (app: App) => cache.get(app.name) ?? { name: app.name, repo: app.repo, auto_deploy: app.auto_deploy, healthy: false, state: "unknown" };
  // The cache feeds /internal/status, which has no per-caller app check: a PR's failure text stays out of it.
  const refresh = async (app: App) => {
    const row = await status(app);
    cache.set(app.name, { ...row, previews: row.previews.map(({ reason: _reason, ...p }) => p) });
  };

  /** Registry plus (cached) status, for the catalog. */
  async function listing() {
    return apps().map((a) => ({ name: a.name, description: a.description, owner: a.owner, repo: a.repo, url: url(a), access: a.access, stateful: a.stateful, sources: a.sources, actions: a.actions, reads: a.api?.reads ?? [], connects: a.connects, status: cached(a).state }));
  }

  /** Opens an incident unless one is already open (coalesced), and tells the maintainer's routine through the event log (ids only: it reads the detail with app_list). */
  async function raise(app: string, kind: string, detail: string): Promise<void> {
    if (store.openIncident(app)) return;
    const id = store.addIncident(app, kind, detail.slice(0, 200));
    await (cfg.event?.({ connection: "apps", kind: "app.incident", resource: app, id: `incident:${id}`, data: { incident: kind } }) ?? Promise.resolve())
      .catch((err) => log.warn({ app, err: String(err) }, "app.incident event not sent"));
  }

  // The commit a deploy card names, and what deploying it changes from the running commit.
  const commit = async (app: App, sha: string) => {
    const c = await resolveCommit(cfg.git, app, sha);
    // Only the app's own directory: that is all the deploy rebuilds. A diff that can't be read (too big, an object
    // missing) never blocks the card: it just can't be reviewed (Tier 2).
    return { ...c, ...(await diffForDeploy(cfg.git, app, store.running(app.name) ?? store.goodDeploys(app.name)[0]?.sha, c.sha).catch(() => ({ diff: "", truncated: true }))) };
  };

  /**
   * What an app_run would run now: the running commit (its newest deploy record that started must be healthy and not disqualified: a revision
   * the post-deploy watch failed stays running when its rollback couldn't be built, and an older healthy record of it must not
   * speak for it), the service, and the script's command at that commit.
   */
  async function runPlan(app: App, script: string, service?: string): Promise<{ sha: string; service: string; command: string }> {
    const sha = store.running(app.name);
    // An attempt at this commit that started nothing left the running containers as they were, so it says nothing of them; a failed `up` may have replaced some, so that record does.
    const row = sha ? store.deploysOf(app.name, sha).find((d) => !(d.status === "build_failed" && d.detail.includes(NOTHING_STARTED))) : undefined;
    if (!row || row.status !== "healthy" || row.disqualified) throw new Error(`${app.name} isn't running a healthy deploy (${row ? (row.disqualified ? "failed its post-deploy checks" : row.status) : "not deployed"})`);
    const command = scriptCommand(await show(cfg.git, app, row.sha, posix.join(app.path, "package.json")), script);
    const svc = pickService(engine.services(app), service);
    return { sha: row.sha, service: svc, command };
  }
  /** app_api's transport: a one-shot container on the app's network (like the probe). The request, bearer included, goes in a
   * read-only file the container reads, never argv or stdin; the answer comes back in a file it writes, not on the hijacked
   * attach (one-shot.ts oneShotRun says why). */
  /** status 0: the request got no answer (body: why). Throws only when the container couldn't run. */
  const sendRaw = async (req: ApiRequest, container: string): Promise<{ status: number; headers: Record<string, string>; body: string }> => {
    // Hosted, `container` is the app pod's address: the request goes there from here instead of from inside its namespace.
    if (cfg.kube) {
      if (!/^[0-9a-f.:]{3,45}$/.test(container)) throw new Error("bad pod address");
      const u = new URL(req.url);
      u.hostname = container.includes(":") ? `[${container}]` : container;
      return JSON.parse(await local(SEND_SCRIPT, [], { input: JSON.stringify({ ...req, url: u.href }), timeout: (req.timeout ?? TIMEOUT_MS) + 15_000 }));
    }
    if (!/^[0-9a-f]{64}$/.test(container)) throw new Error("bad container id");
    const input = oneShotInput(cfg.appsData, JSON.stringify(req), "send");
    try {
      const out = await oneShotRun(exec, ["run", "--rm", ...input.mount, ...input.answerMount, "--pull", "never", "--network", `container:${container}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "128m", cfg.healthImage, "node", "-e", SEND_SCRIPT, input.path], oneShotName("send"), input.answer, { timeout: (req.timeout ?? TIMEOUT_MS) + 15_000 });
      // as: the send helper's stdout, generated by SEND_SCRIPT from the app's answer; parsed at this boundary.
      return JSON.parse(out) as { status: number; headers: Record<string, string>; body: string };
    } finally {
      input.cleanup();
    }
  };
  const sendApi: Send = async (_app, req, container) => {
    const r = await sendRaw(req, container);
    if (!r.status) throw new Error(r.body);
    return r;
  };
  /** app_api's target lookup by compose labels (api.ts targetContainer re-checks them on the full id). */
  const resolveApi: Resolve = async (app, service) => {
    if (cfg.kube) throw new Error("a hosted app has no compose containers: its pod's address is the target");
    return {
    ids: await exec([...(app.host === "local" ? [] : ["--context", app.host]), "ps", "-q", "--filter", `label=com.docker.compose.project=app-${app.name}`, "--filter", `label=com.docker.compose.service=${service}`, "--filter", `network=app-${app.name}`]),
    inspect: (id) => exec([...(app.host === "local" ? [] : ["--context", app.host]), "inspect", id]),
    };
  };
  /** The container app_api and the agent probe send from (compose), or the app pod's address (hosted). */
  const targetApi = (app: App, service: string) => (cfg.kube ? cfg.kube.address(app) : targetContainer(app, service, resolveApi));
  /** Where a page render of the app runs and the host it loads: in the app's container's namespace on 127.0.0.1 (compose), or
   * a render pod its policy admits, loading the app pod's address (hosted, as app_api does). */
  const viewTarget = async (app: App, service: string): Promise<ViewTarget> => {
    if (!cfg.kube) return { network: `container:${await targetContainer(app, service, resolveApi)}`, host: "127.0.0.1" };
    const ip = await cfg.kube.address(app);
    return { network: `app:${app.name}`, host: ip.includes(":") ? `[${ip}]` : ip };
  };
  const auditApi = (o: object) => log.info(o, "app_api"); // who called which app path, and the status; never bodies or the token

  // app_view / web_view: at most two renders at once, in the computer image the apply builds on this host (never pulled), or
  // hosted in a render Job of the release's computer image (kube-runtime.ts render).
  let renders = 0;
  const queue: (() => void)[] = [];
  const haveImage = () => (cfg.kube ? Promise.resolve(true) : exec(["image", "inspect", BROWSER_IMAGE]).then(() => true, () => false));
  const NO_IMAGE = `the computer image (${BROWSER_IMAGE}) isn't built on this host yet: ops/computer-images.sh builds it on every apply`;
  /** One run of a renderer script (view.ts's image and hardening) on a docker network, or hosted its render pod: its stdout. */
  const renderWith = async (network: string, script: string, input: object, timeout: number, before?: () => Promise<object>): Promise<string> => {
    if (!(await haveImage())) throw new Error(NO_IMAGE);
    if (renders >= 2) await new Promise<void>((ok) => queue.push(ok)); // a finishing render hands its slot over
    else renders++;
    const name = `aidenhq-view-${randomBytes(6).toString("hex")}`;
    // `before` runs once the slot is this render's (hosted: once its pod runs), so a one-time code (the canary's handoff) is
    // minted as the browser starts rather than when it joined the queue.
    const full = async () => (before ? { ...input, ...(await before()) } : input);
    try {
      if (cfg.kube) {
        const app = /^app:([a-z0-9-]+)$/.exec(network)?.[1];
        if (!app && network !== WEB_NETWORK) throw new Error(`bad render network ${network}`);
        return await cfg.kube.render(app ? { app, internet: find(app).internet } : {}, script, full, timeout);
      }
      const input = oneShotInput(cfg.appsData, JSON.stringify(await full()), "render");
      try {
        return await oneShotRun(exec, renderArgs(network, BROWSER_IMAGE, script, input.path, input.answerMount), name, input.answer, { timeout });
      } finally {
        input.cleanup();
      }
    } catch (e) {
      // ignore: a killed `docker run` leaves its container running
      if (!cfg.kube) await exec(["rm", "-f", name]).catch(() => undefined); // a killed `docker run` leaves its container running
      throw e;
    } finally {
      const next = queue.shift();
      if (next) next();
      else renders--;
    }
  };
  const render: Render = async (network, req, before) => {
    const r = JSON.parse(await renderWith(network, VIEW_SCRIPT, req, RENDER_TIMEOUT_MS, before)) as ViewResult;
    if (r.error) throw new Error(r.error);
    return r;
  };

  /**
   * The render and agent probes (checks.ts) on a deployed local app, from inside its own container's network namespace like
   * app_view and app_api. A probe that can't run (remote host, renderer or Docker trouble) is a warning, never a failure.
   */
  async function checkApp(app: App, declared: Declared): Promise<ProbeResult[]> {
    const p = plan(app, declared);
    const all: [Kind, string][] = [...p.render.map((x): [Kind, string] => ["render", x.path]), ...p.agent.map((x): [Kind, string] => ["agent", x.path])];
    const skip = (why: string) => all.map(([k, path]) => probeResult(k, path, [{ hard: false, what: `not checked: ${why}` }]));
    if (!all.length) return [];
    if (app.host !== "local") return skip(`${app.name} runs on docker context ${app.host}`);
    if (!app.health.url) return skip("no health.url names the service and port");
    const t = apiTarget(app);
    const container = await targetApi(app, t.service);
    const at = (host: string) => `${t.protocol}//${host}${t.port ? `:${t.port}` : ""}`;
    const base = at("127.0.0.1");
    const out: ProbeResult[] = [];
    let shot: string | undefined;
    // Without the computer image (built by the apply), the render probes are skipped with a warning, never failed.
    const browser = p.render.length ? await haveImage() : false;
    if (p.render.length && !browser) out.push(...p.render.map((x) => probeResult("render", x.path, [{ hard: false, what: `not checked: ${NO_IMAGE}` }])));
    if (p.render.length && browser) {
      // Signed once the browser starts (a hosted render pod can take minutes), so the token's five minutes cover the render.
      let secret = "";
      const headers = async () => ((secret = sign(app.name, "deploy-check", memberScope())), { headers: { [IDENTITY_HEADER]: secret } });
      let facts: { pages: PageFacts[]; error?: string } = { pages: [] };
      try {
        const v = await viewTarget(app, t.service);
        const raw = await renderWith(v.network, CHECK_SCRIPT, { pages: p.render.map((x) => ({ path: x.path, url: at(v.host) + x.path })) }, CHECK_TIMEOUT_MS + 10_000, headers);
        facts = JSON.parse(secret ? raw.replaceAll(secret, "***") : raw);
      } catch (e) {
        facts = { pages: [], error: String((e as Error).message ?? e) };
      }
      shot = facts.pages.find((g) => g.path === "/")?.png;
      for (const x of p.render) {
        const f = facts.pages.find((g) => g.path === x.path);
        out.push(probeResult("render", x.path, f ? judgePage(f, x.declared) : [{ hard: false, what: `not checked: the renderer didn't finish${facts.error ? ` (${facts.error.slice(0, 120)})` : ""}` }]));
      }
    }
    for (const x of p.agent) {
      if (!app.api) {
        out.push(probeResult("agent", x.path, [{ hard: true, what: "checks.agent is declared but the app has no agent API (api: in the registry)" }]));
        continue;
      }
      let token: string;
      try {
        token = sign(app.name, "deploy-check", agentProbeScope(app, x.path));
      } catch (e) {
        out.push(probeResult("agent", x.path, [{ hard: true, what: String((e as Error).message) }]));
        continue;
      }
      const req: ApiRequest = { url: base + x.path, method: "GET", headers: { [IDENTITY_HEADER]: token, accept: "application/json" }, timeout: AGENT_TIMEOUT_MS };
      const r = await sendRaw(req, container).catch(() => ({ status: -1, headers: {}, body: "" }));
      out.push(probeResult("agent", x.path, r.status < 0 ? [{ hard: false, what: "not checked: the probe container didn't run" }] : judgeAgent(r, x.declared)));
    }
    // The newest desktop screenshot of the front page, as app_view keeps it (mcp.ts), for the board's Live stage; never from a
    // check with a hard finding (a deploy that is about to be rolled back), and a failed write changes no verdict.
    const png = shot;
    if (png && !out.some((r) => r.findings.some((f) => f.hard))) {
      try { store.putShot(app.name, Buffer.from(png, "base64")); } catch (e) { log.warn({ err: String((e as Error).message ?? e) }, "front-page screenshot not stored"); }
    }
    return out;
  }

  /**
   * The identity gate (checks.ts identityProbes) on every container of a deployed app: every TCP socket it listens on or
   * exposes, probed from inside its own network namespace (IDENTITY_SCRIPT) on the address it is bound to, whatever the
   * registry and compose say. A compose service that could take connections but isn't running fails it, as does anything
   * that keeps a probe from running (deploy.ts). The probe runs in apps-mcp's own image (healthImage, apps-mcp's own, never
   * pulled).
   */
  async function identityCheck(app: App): Promise<ProbeResult> {
    try {
      return await identityScan(app);
    } catch (err) {
      // A failure one of the platform's own calls raised (a local Docker call or the scan's one-shot, a hosted scan) is
      // the tooling's: the scan's own findings never throw. A check this code raised says something about the app's own
      // containers (no id, a service with no running container) and stays a hard finding. A hosted app's missing pod is
      // its outage, not a fault (as for the health probe).
      // A PlatformFault is already the platform's (the request file could not be staged): pass it through unchanged.
      if (err instanceof PlatformFault) throw err;
      if (!(cfg.kube ? !(err instanceof NoPod) : dockerFailure(err))) throw err;
      throw new PlatformFault(`the identity probe couldn't run: ${(err instanceof Error ? err.message : String(err)).trim().slice(0, 200)}`);
    }
  }

  async function identityScan(app: App): Promise<ProbeResult> {
    if (app.host !== "local") throw new Error(`${app.name} runs on docker context ${app.host}, where apps-mcp can't probe it`);
    const compose = engine.compose(app);
    const required = identityDoors(app, compose);
    if (cfg.kube) {
      // Hosted: the app pod's listeners, read in the pod and probed on its address (kube-runtime.ts scan).
      const forged = forgedIdentity(app.name, sign);
      const probes = identityProbes(app, node(), app.health.url ? new URL(app.health.url).pathname : undefined);
      const declared = Object.values<any>(compose.services ?? {}).flatMap((s) => [...(s.ports ?? []).map((p: any) => Number(p.target)), ...(s.expose ?? []).map((p: unknown) => parseInt(String(p), 10))]);
      const { service, scan } = await cfg.kube.scan(app, compose, { ports: [...new Set([...declared, ...required.map((d) => Number(d.port))])].filter((p) => p > 0), tls: true, probes: probes.map((p) => ({ method: p.method, path: p.path, headers: p.forged ? { [IDENTITY_HEADER]: forged } : {} })) });
      const ports: PortAnswers[] = (scan.sockets as any[]).map((k) => ({ service: required.find((d) => Number(d.port) === k.port)?.service ?? service, port: k.port, host: k.host, listening: k.listening, ...(k.raw ? { raw: k.raw } : {}), ...(k.tls ? { tls: k.tls } : {}), answers: k.statuses.map((status: number, i: number) => ({ probe: probes[i]!, status })) }));
      return identityPorts(ports, required, [], noHttpSurface(app));
    }
    const ids = (await exec(["ps", "-a", "-q", "--filter", `label=com.docker.compose.project=app-${app.name}`])).split("\n").map((x) => x.trim()).filter(Boolean);
    const all = await Promise.all(ids.map(async (id) => (JSON.parse(await exec(["inspect", id])) as any[])[0]));
    const containers = all.filter((c) => c?.State?.Running);
    const idle = unprobedServices(compose, all, await engine.hashes(app));
    if (idle.length) throw new Error(`${idle.join(", ")} ${idle.length === 1 ? "has" : "have"} no running container (only a port-less one-shot job of this deploy that exited 0 may stop): the gate can't probe it`);
    const forged = forgedIdentity(app.name, sign);
    const health = app.health.url ? new URL(app.health.url).pathname : undefined;
    const probes = identityProbes(app, node(), health);
    const noHttp = noHttpSurface(app);
    const ports: PortAnswers[] = [], denied: string[] = [];
    for (const c of containers) {
      if (!/^[0-9a-f]{64}$/.test(c?.Id ?? "")) throw new Error(`${app.name}: a container has no id`);
      const service = String(c.Config?.Labels?.["com.docker.compose.service"] ?? "");
      const exposed = Object.keys(c.Config?.ExposedPorts ?? {}).filter((k) => k.endsWith("/tcp")).map((k) => parseInt(k, 10));
      const ips = Object.values<any>(c.NetworkSettings?.Networks ?? {}).flatMap((n) => [n.IPAddress, n.GlobalIPv6Address]).filter(Boolean);
      // `tls`: every socket that answered no HTTP gets a ClientHello, so a TLS listener is hard on any app shape, never skipped.
      const input = { ports: [...exposed, ...required.filter((d) => d.service === service).map((d) => Number(d.port))], ips, tls: true, probes: probes.map((p) => ({ method: p.method, path: p.path, headers: p.forged ? { [IDENTITY_HEADER]: forged } : {} })) };
      const scans = [];
      for (const uid of processUids(await exec(["top", c.Id, "-eo", "uid,pid"]))) {
        // Staging the request is the platform's own work (a full or read-only filesystem), not a fact about the app: a
        // failure here is a PlatformFault, exactly like the one-shot's own Docker failure.
        let file: ReturnType<typeof oneShotInput>;
        try {
          file = oneShotInput(cfg.appsData, JSON.stringify(input), "identity");
        } catch (err) {
          throw new PlatformFault(`the identity probe couldn't run: staging its request failed: ${(err instanceof Error ? err.message : String(err)).trim().slice(0, 160)}`);
        }
        try {
          scans.push(JSON.parse(await oneShotRun(exec, identityProbeArgs(cfg.healthImage, c.Id, uid, file.path, file.answerMount), oneShotName("identity"), file.answer, { timeout: 300_000 })));
        } finally {
          file.cleanup();
        }
      }
      const scan = mergeScans(scans);
      denied.push(...scan.denied.map((p) => `${service}:${p}`));
      for (const k of scan.sockets)
        ports.push({ service, port: k.port, host: k.host, listening: k.listening, ...(k.raw ? { raw: k.raw } : {}), ...(k.tls ? { tls: k.tls } : {}), answers: k.statuses.map((status, i) => ({ probe: probes[i]!, status })) });
    }
    return identityPorts(ports, required, denied, noHttp);
  }

  /**
   * app_check: the probes now, with the running commit's declared paths (its manifest; unreadable: the inferred ones). The
   * caller picks only the app: the probes and their identity are the deploy's own (agentProbeScope), whoever asks.
   */
  async function checkNow(app: App): Promise<ProbeResult[]> {
    const sha = store.running(app.name);
    // ignore: a failed read reads as none
    const text = sha ? await show(cfg.git, app, sha, posix.join(app.path, MANIFEST_FILE)).catch(() => undefined) : undefined;
    let declared: Declared = {};
    try {
      declared = parseManifest(text).checks ?? {};
    // ignore: a manifest that doesn't parse declares no checks
    } catch {}
    return engine.check(app, declared);
  }
  const lookup: Lookup = (host) => dnsLookup(host, { all: true });
  const auditView = (o: object) => log.info(o, "view");
  // Agents' warehouse reads (sources.ts): the readonly login, opened on first use (the warehouse may deploy after us).
  let roPool: ReturnType<typeof readonlyPool>;
  const warehouse = (): WarehouseDeps => {
    roPool ??= readonlyPool(cfg.secretsDir);
    if (!roPool) throw new Error("the warehouse isn't set up (no apps/warehouse/READONLY_PASSWORD in the vault)");
    return {
      pool: roPool,
      sql: (script, vars) => rt.execIn(WH, ["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-U", "warehouse", "-d", WAREHOUSE.db], { input: script }),
    };
  };
  /** Why the app's last health probe failed (a class, or `health answered HTTP <status>`), else undefined. */
  const healthFailure = (app: App): string | undefined => failures.get(app.name)?.why;
  /** Whether the app itself answered (an HTTP error): the post-deploy watch's only rollback evidence. */
  const appAnswered = (app: App): boolean => failures.get(app.name)?.appSide ?? false;
  /** A deployed commit whose message carries a `No-Auto-Rollback:` trailer (a security fix): the watch only raises it. Unreadable counts as marked. */
  const noAutoRollback = async (app: App, sha: string): Promise<boolean> =>
    commitMessage(cfg.git, app, sha).then((m) => /^no-auto-rollback(?::|\s*$)/im.test(m), (err) => (log.warn({ app: app.name, err: String(err) }, "commit message unreadable"), true));
  /** An app's quality checks from its last probe, samples included (app_status, for a caller who may read the app). */
  const qualityFor = (a: App): Quality => quality.get(a.name) ?? { state: "unknown", why: "not probed yet" };
  /** Every probed app's checks without samples (the board's detector raises the failing ones; samples never leave here). */
  const qualityOf = () => apps().filter((a) => a.health.url).map((a) => ({ name: a.name, ...withoutSamples(qualityFor(a)) }));
  // The test-user canary's one-shot browser (canary.ts): the same image and hardening as a view, on the canary network.
  // ops/vm/canary-net.sh gives that bridge its isolation table (inter-container traffic off, everything but the test
  // listener dropped). The unit is host-side, so this cannot read it; what it can prove is that the bridge is the one the
  // script left: its name, its own subnet and gateway, and inter-container traffic off. Anything else (an ordinary bridge
  // merely carrying the name, a re-created one the rules do not match) refuses the launch rather than running a signed-in
  // browser on a network the firewall may not guard.
  const canaryRun = async (network: string, script: string, input: object, timeout: number, before?: () => Promise<object>) => {
    // exposure gateway refuses share.host and settings.edge.test_user, so a hosted instance has no test listener to render.
    if (cfg.kube) throw new Error("the test-user canary needs a shared app and settings.edge.test_user, which a hosted instance doesn't have");
    if (network === CANARY_NETWORK) {
      const got = (await exec(["network", "inspect", "--format", '{{index .Options "com.docker.network.bridge.name"}}|{{index .Options "com.docker.network.bridge.enable_icc"}}|{{range .IPAM.Config}}{{.Subnet}}|{{.Gateway}}{{end}}', network], { timeout: 15_000 }).catch(() => "")).trim();
      if (got !== "ahq-canary|false|10.231.6.0/24|10.231.6.1") throw new Error(`the canary network isn't the guarded one (want ahq-canary|false|10.231.6.0/24|10.231.6.1, found ${got || "nothing"}): run ops/vm/canary-net.sh on the host, then retry`);
      // A network of the right shape proves nothing about its rules: a reboot restores the bridge before the isolation unit
      // runs, and a firewall reload can drop the rule under it. So the launch checks the isolation itself from a helper on the
      // canary network: the test listener must answer (the bridge is up and the rule admits its one port), and the host's other
      // services and the Internet must not (the rule is loaded). A drop is silent, so a timeout counts as blocked as much as a
      // refusal does; only a real connection is a leak. One external address would not do, because a host or upstream that
      // blocks it looks the same as the rule; the other destinations are this host's own listeners on its other bridges.
      const probe = [
        'const net=require("net");',
        'const one=(h,p)=>new Promise(ok=>{const s=net.connect({host:h,port:p});const t=setTimeout(()=>{s.destroy();ok("timeout")},3000);',
        's.on("connect",()=>{clearTimeout(t);s.destroy();ok("open")});s.on("error",()=>{clearTimeout(t);ok("blocked")})});',
        '(async()=>{const listener=await one("10.231.6.1",3132);const open=[];',
        'for(const [h,p] of [["10.231.0.1",3130],["10.231.2.1",8200],["1.1.1.1",443]]) if(await one(h,p)==="open") open.push(h+":"+p);',
        'console.log("RESULT "+JSON.stringify({listener,open}))})();',
      ].join("");
      const out = await exec(["run", "--rm", "--network", network, cfg.healthImage, "node", "-e", probe], { timeout: 90_000, both: true }).catch((e: Error) => e.message);
      const line = String(out).split("\n").reverse().find((x) => x.includes("RESULT "));
      const v = (() => { try { return JSON.parse(line!.slice(line!.indexOf("RESULT ") + 7)); } catch { return null; } })() as { listener?: string; open?: string[] } | null;
      if (!v || v.listener !== "open") throw new Error(`the canary bridge ${network} can't reach its test listener, so its isolation rule is not in place: run ops/vm/canary-net.sh on the host, then retry`);
      if (v.open?.length) throw new Error(`the canary bridge ${network} isn't isolated (${v.open.join(", ")} answered): run ops/vm/canary-net.sh on the host, then retry`);
    }
    return renderWith(network, script, input, timeout, before);
  };
  return { provisionSources, provisionAppSources, previewUrl, previewOff, gateTestUser, dropPreviewDb, healthFailure, appAnswered, noAutoRollback, sign, checkNow, qualityOf, qualityFor, syncEdge, node, nodeState: () => ({ up: nodeUp, ...(nodeLogin ? { login_url: nodeLogin } : {}) }), warehouse, render, canaryRun, lookup, auditView, auditApi, viewTarget, targetApi, sendApi, runPlan, store, engine, probe, apps, find, status, cached, refresh, errors, listing, raise, cfg, commit };
}
export type Platform = ReturnType<typeof createPlatform>;
