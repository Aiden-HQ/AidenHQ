// The updater on a real machine: every dependency the verbs, the install and the service loops take, bound to Docker, the vault
// files, GitHub and the host's own tools. Tested by the fake-host install tests and, for the real thing, on a throwaway server.
import { lookup } from "node:dns/promises";
import { z } from "zod";
import { chownSync, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { errText, reserveBytes, type ModuleServiceSpec } from "../kinds/index.ts";
import { type Exposure, type Front, PROJECT, Paths, UID, keyFingerprint, masterKeyFile } from "./compose.ts";
import { CoreManifest, compareCore, isDev, runningOf, settled } from "./decide.ts";
import { devOnto, forward, holdsRelease, installedUpdater, reached, skippedStop } from "./dev-build.ts";
import { applyConfig, applyHost, configStore, hostStore, recoverHost, type Applied, type HostDeps } from "./config.ts";
import { trustedOf } from "./trusted-web.ts";
import { ancestorSshSession, chooseDefault, exposureStore, frontAnswers, joinWithVaultKey, sshTunnel, syncFirewall, tailscaleUp, withKeptPort, type ExposureOps, type HostFacts } from "./exposure.ts";
import { publicIPv4Problem } from "./caddy.ts";
import type { Secrets } from "./grafana-token.ts";
import { composeServices, createHealth, publicPing } from "./health.ts";
import { createReboot, flagSince, installedKernel, packageLocked } from "./reboot.ts";
import { checkPhases, routeWatch } from "./overdue.ts";
import { ensureGrafanaToken } from "./grafana-token.ts";
import { textfileDir, writeTextfile, writeHostMetrics, type ContainerExits } from "./host-metrics.ts";
import { CommandFailed, dockerHost, exec as realExec, writeWhole, type Exec, type Statfs } from "./host.ts";
import { launcherPreparing, releaseDigests, rollbackManifests } from "./images.ts";
import type { InstallDeps } from "./install.ts";
import { Refused, github, readChannel, releaseChoice, type ReleaseSource } from "./manifest.ts";
import type { verifySigned } from "./signed.ts";
import { pendingSelfUpdateStore, resumePending } from "./pending.ts";
import { diskUsage, reclaim } from "./reclaim.ts";
import { EXIT_RESTART, Restart, SelfUpdated, archKey, replaceBinary, resume, withSettled } from "./run.ts";
export { SelfUpdated } from "./run.ts";
import { hostSetup, type Roots } from "./setup.ts";
import { nightWatch } from "./night.ts";
import { Busy, STATE_DIR, chainStore, cutoverStore, fileStore, nightStore, type StateStore } from "./state.ts";
import { productTelemetry } from "./telemetry.ts";
import { syncLauncherRules } from "./launcher-firewall.ts";
import { hostReadings } from "./telemetry-host.ts";
import { legacyLeftovers } from "./legacy-host.ts";
import { reclaimLegacy } from "./legacy-reclaim.ts";
import { hostProbe, verifyRoute } from "./route.ts";
import type { ApiDeps, Available, Config, ConfigResult } from "./api.ts";
import { RESTART_MS, serviceRestart } from "./module-restart.ts";

/** How long a background job waits for its turn at the updater lock. */
const TURN_MS = 60_000;
/** The kernel asks for these restarts (restarting it would kill the caller), and the launcher owns live session computers: neither is restartable. */
const NOT_RESTARTABLE = new Set(["kernel", "launcher"]);

export const BIN = "/usr/local/lib/aidenhq/aidenhq-updater";
const LOCAL: Exposure = { mode: "local", lan: false };
export { sha256File } from "./dumps.ts";
const good = (r: { status: number } | { error: string }) => "status" in r && r.status === 200;
const envValue = (file: string, key: string): string | undefined => (existsSync(file) ? new RegExp(`^${key}=(.*)$`, "m").exec(readFileSync(file, "utf8"))?.[1] : undefined);

/** What product telemetry reads from this process and host; tests pass their own (the test preload turns the real one off). */
type TelemetryOpts = { env?: Record<string, string | undefined>; readFile?: (path: string) => string | null; url?: string; timeoutMs?: number; arch?: string };
const readHostFile = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

export function wire(o: { telemetry?: TelemetryOpts; paths?: Paths; source?: ReleaseSource; verify?: typeof verifySigned; say?(line: string): void; dir?: string; exec?: Exec; now?: () => number; sleep?: (ms: number) => Promise<void>; fetch?: typeof fetch; roots?: Roots; statfs?: Statfs; bin?: string; stream?: (argv: string[], cwd: string) => Promise<number>; lookup?: (host: string) => Promise<string[]>; rebootFlag?: () => number | null; bootId?: () => string; kernels?: NonNullable<Parameters<typeof installedKernel>[0]>["kernels"] } = {}) {
  const exec = o.exec ?? realExec;
  const bin = o.bin ?? BIN;
  const now = o.now ?? (() => Date.now());
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const doFetch = o.fetch ?? fetch;
  const statfs = o.statfs ?? statfsSync;
  const paths = o.paths ?? Paths;
  const dir = o.dir ?? STATE_DIR;
  const pending = pendingSelfUpdateStore(dir);
  const say = o.say ?? ((l: string) => console.log(l));
  const stream = o.stream ?? ((argv: string[], cwd: string) => Bun.spawn(argv, { cwd, stdout: "inherit", stderr: "inherit" }).exited);
  const source = o.source ?? github(doFetch, { sleep, verify: o.verify });
  // Every settled run, whichever process drives it, journals its outcome for product telemetry.
  const store: StateStore = { ...fileStore(dir), settled: (s) => telemetry.record(s), problem: (check, episode) => telemetry.problem(check, episode) };
  const expo = exposureStore(dir);
  const cfg = configStore(dir);
  const telemetry = productTelemetry({
    dir,
    env: o.telemetry?.env ?? process.env,
    now,
    fetch: doFetch,
    ...(o.telemetry?.url ? { url: o.telemetry.url } : {}),
    ...(o.telemetry?.timeoutMs ? { timeoutMs: o.telemetry.timeoutMs } : {}),
    readFile: o.telemetry?.readFile ?? readHostFile,
    arch: o.telemetry?.arch ?? process.arch,
    docker: async () => {
      const r = await exec(["docker", "version", "--format", "{{.Server.Version}}"], { timeoutMs: 10_000 });
      return r.code === 0 ? r.out.trim() : null;
    },
    exposure: () => {
      try {
        return expo.read().mode;
      } catch {
        return null;
      }
    },
    settings: () => cfg.read(),
    state: () => store.read(),
    retryPending: async () => Object.keys(await store.retries()).length > 0,
    available: () => available?.release ?? null,
    // The health jobs' own last disk reading and /live probe: nothing is measured twice.
    hostReadings: (prev) => hostReadings({ now, disk: () => health.diskNow(), live: () => healthDeps.live(), state: () => store.read(), run: exec, readFile: o.telemetry?.readFile ?? readHostFile }, prev),
  });
  const compose = ["docker", "compose", "-p", PROJECT, "-f", join(paths.opt, "compose.yaml")];
  // The host facts a route check reads (`ss`, `tailscale`, `ufw`) are bounded: a hung one fails the check, never holds the health tick.
  const probe = () => {
    const probeKey = envValue(join(paths.opt, "kernel.env"), "AIDENHQ_PROBE_KEY");
    return hostProbe(async (argv) => {
      const r = await exec(argv, { timeoutMs: 30_000 });
      // Unknown, never a fact: a `ufw status` cut off must not read as no firewall.
      if (r.timedOut) throw new Error(`${argv.join(" ")} did not answer within 30 s`);
      return r;
    }, { fetch: doFetch, now, sleep, ...(probeKey ? { probeKey } : {}) });
  };
  const shipsGate = () => {
    try {
      return Boolean(CoreManifest.parse(JSON.parse(readFileSync(join(paths.opt, "manifest.json"), "utf8"))).images.gate);
    } catch {
      return false;
    }
  };
  const releases = () => rollbackManifests(paths.opt);
  const verifyExposure = (e: Exposure) => verifyRoute(e, probe(), { gate: shipsGate() });

  // One vault secret through the kernel image's `aidenhq secret`, a one-off from the kernel's own definition (so it runs whether or not
  // the kernel is up): the updater holds no master key and no database password. A read is written to a root-only file on a folder the
  // kernel mounts, never stdout (every container logs to the journal), and never argv; an error carries only stderr.
  const secrets: Secrets = {
    async get(name) {
      const dir = join(paths.run, "updater");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, `secret-get-${crypto.randomUUID()}`);
      writeFileSync(file, "", { mode: 0o600 });
      // The kernel writes as its own uid: the file is its own, the folder stays root's.
      if (process.getuid?.() === 0) chownSync(file, UID, UID);
      try {
        const r = await exec([...compose, "run", "--rm", "-T", "kernel", "secret", "get", name, "--out", file], { timeoutMs: 120_000 });
        if (r.code === 3) return undefined;
        if (r.code !== 0) throw new Error(`reading ${name} from the vault failed (exit ${r.code}): ${r.err.trim().slice(-300)}`);
        return readFileSync(file, "utf8").trim() || undefined;
      } finally {
        rmSync(file, { force: true });
      }
    },
    async put(name, value) {
      mkdirSync(paths.run, { recursive: true, mode: 0o700 });
      const file = join(paths.run, `secret-${crypto.randomUUID()}`);
      writeFileSync(file, value, { mode: 0o600 });
      try {
        const r = await exec([...compose, "run", "--rm", "-T", "kernel", "secret", "put", name], { stdinFile: file, timeoutMs: 120_000 });
        if (r.code !== 0) throw new Error(`writing ${name} to the vault failed (exit ${r.code}): ${r.err.trim().slice(-300)}`);
      } finally {
        rmSync(file, { force: true });
      }
    },
  };
  const host = dockerHost({
    paths,
    exec,
    now,
    sleep,
    statfs,
    fetch: doFetch,
    disabled: (module, service, reason) => store.alert(`module-service:${module}/${service}`, `The ${module} module's ${service} service is not running: ${reason}.`),
    told: (id, text) => store.alert(id, text),
    state: async () => {
      const c = cfg.read();
      return { exposure: expo.read(), launcher: true, foreignEnabled: c.foreign_enabled, foreignEnv: c.foreign_env, moduleServices: c.module_services, moduleDoor: c.module_door, ...(c.front ? { front: c.front } : {}) };
    },
    verifyRoute: async () => {
      const r = await verifyExposure(expo.read());
      return r.ok ? { ok: true } : { ok: false, hop: r.hop };
    },
    // An update converges the release's pins too, but never adds tailscale this install was told to leave out.
    packages: async () => {
      const setup = hostSetup({ run: exec, paths, ...(o.roots ? { roots: o.roots } : {}), log: say, tailscale: (await exec(["sh", "-c", "command -v tailscale || command -v tailscaled"])).code === 0 });
      // The install restarts Docker; rewrite a unit that still requires it before systemd can stop this run mid-apt.
      await setup.unit(bin, false);
      const requires = await exec(["systemctl", "show", "-p", "Requires", "--value", "aidenhq-updater.service"]);
      if (requires.code === 0 && requires.out.split(/\s+/).includes("docker.service")) throw new Error("the updater unit still requires docker.service: the package step would be stopped when Docker restarts");
      await setup.packages({ base: false });
    },
    selfReplace: (release, sha256) => replaceBinary({ source, release, sha256, bin, stateDir: dir, devBuilds: join(paths.data, "dev-builds") }),
    // The update's drain reads the kernel's work only: a CI runner's job (the idle reboot counts those) outlives the update.
    drain: (timeoutMs) => kernelDrain(timeoutMs),
    busy: (timeoutMs) => kernelBusy(timeoutMs),
    // The dump remembers which release it is the database of: `restore-dump` records that release, never a guess.
    // And the master key's fingerprint (`key`), so a restore refuses another install's key before it changes anything.
    recordOf: async (of) => {
      const s = await store.read();
      // During an update the database is the running release's (`from`); a backup between updates is the settled one's.
      const from = of ?? (s && settled(s) ? runningOf(s) : (s?.from ?? null));
      const keyFile = masterKeyFile(paths);
      return { from, key: existsSync(keyFile) ? keyFingerprint(readFileSync(keyFile, "utf8")) : undefined };
    },
    // A release can publish a port the last one did not (a module's own web service): the host firewall follows every start, not only a settings push.
    afterUp: () => syncFirewall(ops, expo.read()).catch((e: unknown) => console.error("updater: syncing the firewall after the start failed", e)),
  });
  const ops: ExposureOps = {
    paths,
    run: exec,
    door: () => cfg.read().module_door,
    enabled: () => cfg.read().foreign_enabled,
    published: () => host.published(),
  };
  // The settings' host state, applied as one desired state: rendered from the stores, brought up, the firewall and the kernel's
  // module networks following it (an `up` may have recreated the kernel, which starts without them).
  let launcherHeld = false;
  const hostDeps: HostDeps = {
    store: hostStore(dir, expo, cfg),
    up: async () => {
      await host.rerender(expo.read());
      // A launcher stopped because its computers' firewall could not load (serve) stays stopped: every other service comes up.
      let only: string[] = [];
      if (launcherHeld) {
        const listed = await exec([...compose, "config", "--services"]);
        only = listed.out.split("\n").map((l) => l.trim()).filter((n) => n && n !== "launcher");
        if (listed.code !== 0 || !only.length) throw new Error(`listing the compose services failed (exit ${listed.code}): ${(listed.err || listed.out).trim().slice(0, 300)}`);
      }
      // The front door's own Caddy first: a port the old one holds may be one the board's Caddy now publishes.
      if (cfg.read().front) {
        const f = await exec([...compose, "up", "-d", "--no-deps", "front"]);
        if (f.code !== 0) throw new Error(`starting the front door's listener failed (exit ${f.code}): ${(f.err || f.out).trim().slice(0, 300)}`);
      }
      const r = await exec([...compose, "up", "-d", "--remove-orphans", ...only]);
      if (r.code !== 0) throw new Error(`applying the new compose file failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
      await syncFirewall(ops, expo.read());
      await host.joinModuleNetworks();
    },
    verify: verifyExposure,
    frontAnswers: (f) => frontAnswers(f, doFetch, { now, sleep }),
  };
  /** The installer's exposure switch: the same apply, with only the route changed. */
  const switchTo = (previous: Exposure, next: Exposure): Promise<Applied> => {
    const now = hostDeps.store.read();
    return applyHost(hostDeps, { ...now, exposure: previous }, { ...now, exposure: next });
  };

  async function facts(): Promise<HostFacts> {
    const tailnet = await probe().tailnet();
    // The address the default route leaves from: public when it is a public unicast address.
    const r = await exec(["ip", "-4", "route", "get", "1.1.1.1"]);
    const ip = /src (\d+\.\d+\.\d+\.\d+)/.exec(r.out)?.[1] ?? null;
    return { tailnet, publicIPv4: ip && publicIPv4Problem(ip) === null ? ip : null };
  }
  /** The Exposure for a mode on this host, with the board port a cut-over install kept there. */
  async function resolve(mode: string): Promise<Exposure> {
    return withKeptPort(await resolveFresh(mode), dir);
  }
  async function resolveFresh(mode: string): Promise<Exposure> {
    const f = await facts();
    switch (mode) {
      case "local":
        return LOCAL;
      case "public":
        if (!f.publicIPv4) throw new Error("this host has no public IPv4 address to serve HTTPS on");
        return { mode: "public", ip: f.publicIPv4 };
      case "tailscale": {
        // A host installed with --no-tailscale gets the pinned package first, from its pinned repository, and nothing else.
        const install = () => hostSetup({ run: exec, paths, ...(o.roots ? { roots: o.roots } : {}), log: (l) => console.error(`updater: ${l}`) }).tailscale();
        const tailnet = f.tailnet ?? ((await joinWithVaultKey({ run: exec, vault: (name) => secrets.get(name), dir: join(paths.run, "updater"), install })) ? await probe().tailnet() : null);
        if (!tailnet) throw new Error("this host is not on a tailnet: run `tailscale up` first, or put a tailnet auth key in the vault as tailscale_authkey");
        return { mode: "tailscale", name: tailnet.name, ip: tailnet.ip };
      }
      default:
        throw new Error(`${mode} is not an exposure this host can serve`);
    }
  }

  const running = async () => {
    const s = await store.read();
    return s ? runningOf(s) : null;
  };
  // Replaces the updater binary for a newer-format release; the caller restarts the service (or, on the socket, exits) into it.
  const selfUpdate = async (release: string, sha256: string) => {
    await replaceBinary({ source, release, sha256, bin, stateDir: dir, devBuilds: join(paths.data, "dev-builds") });
    throw new SelfUpdated(`the updater replaced itself for ${release}`);
  };
  const { verified, choose, newest } = releaseChoice({ source, running, arch: archKey(), selfUpdate });

  /** A named release for a host on a dev build: it must contain the dev commit (dev-build.ts `forward`) and jump no stop the dev
   *  commit lacks, checked from the published manifest's kernel before verifying it may replace the updater. `reached` is what
   *  stands for the dev build in the release's `min_from` (runUpgrade). */
  const forwardVerified = async (release: string, selfUpdate: boolean): Promise<{ manifest: CoreManifest; sha256: string; reached?: string }> => {
    const run = await running();
    if (!run || !isDev(run.release)) return verified(release, selfUpdate);
    let at: string | undefined;
    const got = await verified(release, selfUpdate, async (kernel) => {
      await forward(doFetch, run, { release, kernel });
      const { stops } = await readChannel(source);
      // Only a stop before the release can be jumped or be its `min_from`: a later one is never looked up.
      at = await reached(run, stops.filter((s) => compareCore(s, release) < 0), (sha, r) => holdsRelease(doFetch, sha, r, source));
      const stop = skippedStop(at, stops, release);
      if (stop) throw new Refused(`the release line's required stop ${stop} comes before ${release}, and ${run.release} does not contain it: ${stop} has to be installed first, so the update stays pending`);
    });
    return at ? { ...got, reached: at } : got;
  };

  let available: Available | null = null;
  let listing: Promise<string[]> | undefined;
  const night = nightWatch({ last: nightStore(dir), now, zone: () => cfg.read().timezone });
  const apiDeps: ApiDeps = {
    store,
    verify: async (release, review) => (release ? verified(release, true, undefined, review?.manifest_sha256) : newest()),
    selfUpdate,
    pendingSelfUpdate: pending,
    chain: chainStore(dir),
    night: { missed: night.missed, had: night.had, busy: () => working() },
    now: () => new Date(now()),
    lock: () =>
      new Promise((resolveLock) => {
        let free!: () => void;
        const held = new Promise<void>((r) => (free = r));
        withSettled(dir, store, async () => {
          resolveLock(free);
          await held;
        }).catch(() => resolveLock(null));
      }),
    upgrade: async (m, x) => {
      const { runUpgrade } = await import("./run.ts");
      try {
        return await runUpgrade(host, store, m, { origin: "kernel", manifestSha256: x.sha256, force: x.force, nightly: x.nightly });
      } catch (e) {
        if (e instanceof Restart) process.exit(EXIT_RESTART);
        throw e;
      }
    },
    check: async () => {
      available = null;
      // Only a host that runs a release has an update; a fresh one installs through the installer.
      const got = (await running()) ? await choose(false) : null;
      if (got && "self" in got) {
        // A newer format this binary cannot read: the review needs its raw manifest, and its stable fields are all it can trust.
        available = { release: got.release, kernel: got.kernel, manifest_sha256: got.sha256, upgrade: got.raw.upgrade === "manual" ? "manual" : "auto", notes: Array.isArray(got.raw.notes) ? got.raw.notes.filter((n): n is string => typeof n === "string") : [], manifest: got.raw };
      } else if (got) {
        available = { release: got.manifest.release, kernel: got.manifest.kernel, manifest_sha256: got.sha256, upgrade: got.manifest.upgrade, notes: got.manifest.notes, manifest: z.record(z.string(), z.unknown()).parse(JSON.parse(JSON.stringify(got.manifest))) };
      }
      return available;
    },
    available: () => available,
    settings: async () => cfg.read(),
    config: applyConfig({
      config: cfg,
      store: hostDeps.store,
      apply: (previous, next, commit) => applyHost(hostDeps, previous, next, commit),
      recover: () => recoverHost(hostDeps),
      resolve,
      alert: (id, text) => store.alert(id, text),
    }),
    usedBy: () => health.usedBy(),
    disk: async () => {
      const d = await host.disk();
      return { free: d.free, reserve: reserveBytes(d.total), total: d.total, fs: paths.data };
    },
    // The services this host can restart are every compose service but the kernel (the caller) and the launcher (live session
    // computers). Calls that arrive together share one listing.
    moduleServices: () =>
      (listing ??= (async () => {
        const r = await exec([...compose, "config", "--services"], { timeoutMs: RESTART_MS });
        if (r.code !== 0) throw new Error(`listing the compose services failed: ${(r.err || r.out).trim().slice(0, 300)}`);
        return r.out.split("\n").map((l) => l.trim()).filter((n) => n && !NOT_RESTARTABLE.has(n));
      })().finally(() => (listing = undefined))),
    telemetry: { host: () => telemetry.host(), consent: (on, cut) => telemetry.consent(on, cut) },
    // A deadline, so a hung Docker daemon never keeps the lock; a recreate cut off by it may have happened.
    restart: serviceRestart({ exec, compose, joinModuleNetworks: () => host.joinModuleNetworks(), before: (service) => host.beforeRestart(service), ...(o.now ? { now: o.now } : {}), ...(o.sleep ? { sleep: o.sleep } : {}) }),
  };

  const probeKey = () => envValue(join(paths.opt, "kernel.env"), "AIDENHQ_PROBE_KEY");
  const kernelCall = (path: string, method: "GET" | "POST", timeoutMs = 10_000) => doFetch(`http://127.0.0.1:3121${path}`, { method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: probeKey() ? { "x-aidenhq-probe": probeKey() ?? "" } : {} });
  // The kernel's own probes, shared by the update's `draining` and the idle reboot.
  const kernelDrain = async (timeoutMs?: number) => {
    const r = await kernelCall("/v1/drain", "POST", timeoutMs);
    if (r.status !== 200) throw new Error(`the kernel answered ${r.status}`);
  };
  const kernelBusy = async (timeoutMs?: number) => {
    const r = await kernelCall("/v1/busy", "GET", timeoutMs).catch(() => undefined);
    return r?.status === 200 ? z.object({ busy: z.number() }).parse(await r.json()).busy : undefined;
  };
  // The kernel's running work, and the self-hosted CI runners holding a job (the launcher's own test: only a job starts Runner.Worker;
  // a runner Docker cannot read counts as busy). The kernel unreadable is unknown, never idle.
  const working = async (): Promise<number | undefined> => {
    const work = await kernelBusy();
    if (work === undefined) return undefined;
    const ps = await exec(["docker", "ps", "--filter", "label=aidenhq.kind=runner", "--format", "{{.ID}}"], { timeoutMs: 15_000 });
    if (ps.code !== 0) return undefined;
    let jobs = 0;
    for (const id of ps.out.split("\n").filter(Boolean)) {
      const top = await exec(["docker", "top", id], { timeoutMs: 15_000 });
      if (top.code !== 0 || /Runner\.Worker/.test(top.out)) jobs++;
    }
    return work + jobs;
  };
  const bootId = (): string => {
    if (o.bootId) return o.bootId();
    try {
      return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch {
      return "";
    }
  };
  // The background jobs that take the updater lock take turns in this process: on their own timers they would otherwise find each
  // other holding it and skip their turn every round. One waits a minute at most (a long sweep never holds back the low-disk alert),
  // then is Busy; so is any holder outside the jobs (an update, a kernel verb).
  let busy = false;
  // Those waiting, first come first served; one that gives up leaves the line.
  const waiting = new Set<() => void>();
  const inTurn = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (busy) {
      const handed = await new Promise<boolean>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiting.delete(wake);
          resolve(false);
        }, TURN_MS);
        waiting.add(wake);
      });
      if (!handed) throw new Busy("another of the updater's jobs holds the lock");
    }
    busy = true;
    try {
      return await fn();
    } finally {
      // Handed straight to the next in line, so none can slip in between.
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else busy = false;
    }
  };
  const settledJob = <T>(fn: () => Promise<T>): Promise<T> => inTurn(() => withSettled(dir, store, fn));
  // A package convergence the update deferred (sandbox work was live) runs once no work is running, under the same lock a
  // settings push takes: the daemon restart then stops no check, build or session.
  const convergePackages = () =>
    settledJob(async () => {
      if (!host.packagesPending()) return;
      await host.packages();
      if (!host.packagesPending()) say("updater: converged the host's Docker packages to this release's pins");
    }).catch((e: unknown) => {
      if (!(e instanceof Busy)) console.error("updater: converging deferred host packages failed:", errText(e));
    });

  const kernelTried = join(dir, "reboot-kernel");
  const newKernel = installedKernel({ store, tried: kernelTried, ...(o.kernels ? { kernels: o.kernels } : {}) });
  const reboot = createReboot({
    store,
    now,
    zone: () => cfg.read().timezone,
    needed: () => {
      const flag = (o.rebootFlag ?? flagSince)();
      const since = newKernel.since();
      if (flag === null) return since;
      if (since === null) return flag;
      return Math.min(flag, since);
    },
    busy: () => working(),
    packages: async () => {
      for (const unit of ["apt-daily.service", "apt-daily-upgrade.service", "aidenhq-kernel-updates.service"]) {
        const r = await exec(["systemctl", "is-active", unit], { timeoutMs: 15_000 });
        if (r.out.trim() === "active" || r.out.trim() === "activating") return true;
      }
      // apt and dpkg take POSIX record locks, which `flock` cannot see: lslocks reads every lock's path from /proc/locks.
      const locks = await exec(["lslocks", "--noheadings", "--output", "PATH"], { timeoutMs: 15_000 });
      if (locks.code === 0) return packageLocked(locks.out);
      // Without lslocks, the old flock probe still catches a holder that used flock.
      return (await exec(["flock", "-n", "/var/lib/dpkg/lock-frontend", "true"], { timeoutMs: 15_000 })).code !== 0;
    },
    stopPackageTimers: async () => {
      // Timers, not services, are what start a transaction; stopping them is temporary and the reboot starts them again.
      const r = await exec(["systemctl", "stop", "apt-daily.timer", "apt-daily-upgrade.timer", "aidenhq-kernel-updates.timer"], { timeoutMs: 15_000 });
      if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300));
    },
    // A reboot that does not go ahead (a package run started, or `systemctl reboot` failed) must not leave the timers off.
    startPackageTimers: async () => {
      const r = await exec(["systemctl", "start", "apt-daily.timer", "apt-daily-upgrade.timer", "aidenhq-kernel-updates.timer"], { timeoutMs: 15_000 });
      if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300));
    },
    mark: {
      read: () => {
        const file = join(dir, "reboot-drain");
        const text = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
        const [at, boot = ""] = text.split(/\s+/);
        return at !== undefined && /^\d+$/.test(at) ? { at: Number(at), boot } : null;
      },
      write: (at) => (at === null ? rmSync(join(dir, "reboot-drain"), { force: true }) : writeWhole(join(dir, "reboot-drain"), `${at} ${bootId()}\n`, { mode: 0o600 })),
    },
    // Held for the minutes the queued shutdown takes to arrive: an update never starts under it.
    hold: () => sleep(5 * 60_000),
    drain: () => kernelDrain(),
    // An update or an apply holds the lock for its whole run: the reboot never starts under one, and nothing starts under it.
    locked: async (fn) => {
      try {
        await settledJob(fn);
        return "ran";
      } catch (e) {
        if (e instanceof Busy) return "busy";
        throw e;
      }
    },
    reboot: async () => {
      // Remember which kernel this reboot was for: if the machine comes back on the same one, the bootloader is not selecting
      // the newer image, and another reboot would not apply it. A failed reboot clears the note so it is tried again.
      const tried = newKernel.pending();
      if (tried !== null) {
        try {
          writeWhole(kernelTried, `${tried.running} ${tried.newest}\n`, { mode: 0o600 });
        } catch (e) {
          console.error(`updater: recording the kernel reboot failed: ${String(e)}`);
        }
      }
      const r = await exec(["systemctl", "reboot"]);
      if (r.code !== 0) {
        if (tried !== null) rmSync(kernelTried, { force: true });
        throw new Error((r.err || r.out).trim().slice(0, 300));
      }
    },
    resume: () => apiDeps.restart("kernel"),
    boot: () => bootId(),
    log: (m) => console.error(`updater: ${m}`),
  });

  // The ladder's routine (every four hours) and tight (the disk alert's condition) rungs. Under the lock as the reserve prune is: an
  // upgrade's freshly pulled image is not yet in a container, so a busy lock skips the round rather than race the upgrade's pulls.
  const record = join(dir, "legacy-reclaim.json");
  const reclaimRung = async (level: "routine" | "tight") => {
    await settledJob(async () => {
      // Read under the lock an upgrade swaps the manifests under. Unreadable, the keep set is unknown: every image stays rather
      // than the rollback targets going (reclaim reports it).
      let keep: string[] | undefined;
      try {
        keep = releaseDigests(releases());
      } catch (e) {
        console.error("updater: reading the release images failed, so the reclaim keeps every image:", errText(e));
      }
      const out = await reclaim(level, { run: exec, now, preparing: launcherPreparing(paths.data), ...(keep ? { keep } : {}) });
      for (const p of out.problems) console.error(`updater: reclaiming Docker (${level}) failed:`, p);
      if (out.removedContainers || out.removedImages) console.error(`updater: reclaiming Docker (${level}) removed ${out.removedContainers} one-off containers and ${out.removedImages} images`);
    }).catch((e: unknown) => {
      if (!(e instanceof Busy)) throw e;
    });
    // The old install's leftovers on the routine rung only: the tight one runs on the low-disk alert's path, which a cleanup that measures
    // and removes tens of GB must not hold. Outside the lock: a settled `good` cutover never changes again.
    if (level !== "routine") return;
    await reclaimLegacy({
      run: exec,
      cutover: () => cutoverStore(dir).read(),
      read: () => (existsSync(record) ? readFileSync(record, "utf8") : null),
      write: (text) => writeWhole(record, text, { mode: 0o600 }),
      leftovers: (root) => legacyLeftovers({ root, exec }),
      protect: Object.values(paths),
      alert: (id, text, kind) => store.alert(id, text, kind),
      // cutover.ts `finish`: a local module whose archive failed is told as `cutover:<attempt>:archive:<module>`.
      unarchived: async (attempt) => (await store.alerts()).flatMap((a) => (a.id.startsWith(`cutover:${attempt}:archive:`) ? [a.id.slice(`cutover:${attempt}:archive:`.length)] : [])),
      now: () => new Date(now()),
    }).catch((e: unknown) => console.error("updater: removing legacy's leftover data:", errText(e)));
  };

  // Docker never retries a container that failed to start, as Caddy does when the daemon restarts before its published address is back.
  const startCaddy = () =>
    settledJob(async () => {
      const ask = async (args: string[]) => {
        const r = await exec([...compose, "ps", "--all", ...args], { timeoutMs: 30_000 });
        if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300));
        return r.out;
      };
      // Read again under the lock: an update or a stop may have run since the health pass listed them.
      const listed = composeServices(await ask(["--format", "json"]));
      if (!listed.some((x) => x.name === "kernel" && x.running) || !listed.some((x) => x.name === "caddy" && !x.running)) return;
      const r = await exec(["docker", "start", (await ask(["-q", "caddy"])).trim()], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300));
    }).catch((e: unknown) => {
      if (!(e instanceof Busy)) console.error("updater: starting caddy failed:", errText(e));
    });

  const healthDeps = {
    store,
    now,
    disk: apiDeps.disk,
    usage: () => {
      const s = statfs(paths.data);
      const folders = { "launcher run folders": join(paths.data, "launcher", "runs"), Postgres: join(paths.data, "postgres"), dumps: paths.dumps };
      return diskUsage(exec, folders, (s.blocks - s.bfree) * s.bsize, statSync(paths.data).dev);
    },
    prune: async () => {
      // Never while an upgrade or a settings push holds the lock: a busy lock skips this round.
      await settledJob(() => host.prune(releases())).catch((e: unknown) => {
        if (!(e instanceof Busy)) throw e;
      });
    },
    tight: () => reclaimRung("tight"),
    live: async () => good(await probe().get("http://127.0.0.1:3121/live")),
    ready: async () => good(await probe().get("http://127.0.0.1:3121/ready")),
    deadman: async () => cfg.read().deadman_url,
    startCaddy,
    services: async () => {
      const r = await exec([...compose, "ps", "--all", "--format", "json"]);
      if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300));
      const configured = await exec([...compose, "config", "--services"]);
      if (configured.code !== 0) throw new Error((configured.err || configured.out).trim().slice(0, 300));
      return composeServices(r.out, configured.out.split("\n").map((l) => l.trim()).filter(Boolean));
    },
    ping: publicPing({ lookup: o.lookup ?? (async (h) => (await lookup(h, { family: 4, all: true })).map((a) => a.address)), get: (url, init) => doFetch(url, init) }),
  };
  const health = createHealth(healthDeps);
  // Every minute: services placed without runsc are placed again once the host has it, and a kernel the compose file recreated
  // (a new release, an exposure switch) joins its module networks again. Under the lock: a busy one skips the round.
  const networks = () =>
    settledJob(async () => {
      // A placement that failed does not keep the kernel from its networks; it is still told.
      let failed: unknown;
      await host.reconcilePlacement().catch((e: unknown) => void (failed = e));
      await host.superviseIsolated().catch((e: unknown) => void (failed ??= e));
      await host.joinModuleNetworks().catch((e: unknown) => void (failed ??= e));
      if (failed) throw failed;
    }).catch((e: unknown) => {
      if (!(e instanceof Busy)) throw e;
    });
  // One look with no wait for a certificate (the two-failure rule is the patience): a failing hop never holds the job.
  const route = routeWatch(store, async () => {
    const r = await verifyRoute(expo.read(), probe(), { gate: shipsGate(), waitMs: 0 });
    return r.ok ? { ok: true } : { ok: false, hop: r.hop };
  });

  const kernel = async (args: string[]) => {
    const r = await exec([...compose, "exec", "-T", "kernel", "aidenhq", ...args]);
    // CommandFailed keeps the whole streams for the install log; its message is the output's end.
    if (r.code !== 0) throw new CommandFailed(`aidenhq ${args[0] ?? ""}`, r);
    return r.out;
  };

  const setup = hostSetup({ run: exec, paths, ...(o.roots ? { roots: o.roots } : {}), log: say });
  // A host that is not on a tailnet joins it with the install's auth key (read from a root-only file, never argv). A failure is told, and
  // the install carries on with the mode that works (`tailscale` is then refused by resolve, naming the sign-in step, unless the
  // vault's `tailscale_authkey` joins it).
  let joined = false;
  const joinTailnet = async (f: { tailscale?: boolean; tsKeyFile?: string }) => {
    if (joined || f.tailscale === false || !f.tsKeyFile) return;
    joined = true;
    if (await probe().tailnet()) return;
    await tailscaleUp(exec, f.tsKeyFile).catch((e: unknown) => say(`${errText(e)} (TS_AUTHKEY)`));
  };
  /** The install runs in the Mac's Linux VM: the installer says so, and a later command reads what it recorded. */
  const macVm = () => (process.env.AIDENHQ_HOST_KIND?.trim() || telemetry.hostKind()) === "mac-vm";
  const installDeps = (f: { release?: string; openrouterKey?: string; tailscale?: boolean; tsKeyFile?: string }): InstallDeps => ({
    say,
    store,
    telemetry,
    host,
    manifest: async (release, x) => {
      let s = await store.read();
      if (![s?.to, s?.from].some((m) => m && isDev(m.release))) return release ? verified(release, x.selfUpdate) : newest(true);
      // Around a dev build the target is chosen from what runs once an unfinished update has settled (the installer holds the
      // lock): a resumed run that rolled back is never retried, and a run the installer itself started carries on.
      if (s && !settled(s) && x.selfUpdate) {
        await resume(host, store);
        s = await store.read();
        // A resumed run that failed is this command's outcome: never a second attempt in the same command.
        if (s?.phase.startsWith("failed")) throw new Refused(`the resumed update to ${s.to.release} ended ${s.phase} (${s.why}); ${runningOf(s)?.release ?? "nothing"} runs: see \`aidenhq-updater status\`, then run the command again`);
        // Finished: a rerun stays on what it just resumed.
        if (s && (!release || s.to.release === release)) return { manifest: s.to, sha256: s.manifestSha256 };
      }
      const run = s && settled(s) ? runningOf(s) : null;
      // A named release moves forward only (checked before it may replace the updater); a re-run takes the installed updater.
      if (release) return forwardVerified(release, x.selfUpdate);
      const picked = await newest(true);
      const digest = await host.selfDigest();
      // After a rollback the installed binary can be the failed target's, which the channel may no longer list.
      const recorded = run && s && s.to.release !== run.release ? s.to : undefined;
      if (!run || !isDev(picked.manifest.release)) return picked;
      // The re-run takes the installed updater, which compiles nothing: its source must be known to be recorded.
      const from = await installedUpdater(source, run, digest, archKey(), recorded);
      if (!from) throw new Refused(`cannot tell which product commit the installed updater was built from (${digest}): \`aidenhq-updater update --build <sha>\` installs the updater built from that commit`);
      return { ...picked, manifest: { ...devOnto(picked.manifest, run, digest, archKey()), updater_kernel: from } };
    },
    setup: { packages: () => hostSetup({ run: exec, paths, ...(o.roots ? { roots: o.roots } : {}), log: say, tailscale: f.tailscale !== false }).packages(), dirs: setup.dirs, unit: (start) => setup.unit(bin, start), removeUnit: setup.removeUnit },
    daemon: async (runsc) => void (await host.applyDaemonConfig(runsc)),
    seed: async (o) => {
      const { seedFiles } = await import("./seed.ts");
      seedFiles(paths, f.openrouterKey, { firstRun: o.firstRun });
    },
    exposure: { recover: async () => {
        const r = await recoverHost(hostDeps);
        if (r && !r.restored) throw new Error(`a settings change (exposure ${r.undone}) the updater was making was cut short and could not be undone: fix what failed first`);
      }, read: () => expo.read(), facts: async () => (await joinTailnet(f), facts()), resolve: async (mode) => (await joinTailnet(f), resolve(mode)), switch: switchTo, verify: async (e) => (e.mode === "tailscale" && (await joinTailnet(f)), verifyExposure(e)) },
    kernel,
    down: async () => {
      const r = await exec([...compose, "down"]);
      if (r.code !== 0) throw new Error(`docker compose down failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
      // The uninstall takes back the ufw rules it made for the launcher; one it can't is said, and the uninstall goes on.
      await syncLauncherRules(exec, []).catch((e: unknown) => console.error(`updater: removing the launcher's ufw rules failed (${errText(e)}); remove the rules marked aidenhq-launcher by hand`));
    },
    macVm: macVm(),
    sshTunnel: async () => {
      // sudo drops SSH_CONNECTION: the bootstrap passes the operator's own as AIDENHQ_SSH_CONNECTION, and a direct `sudo aidenhq-updater
      // link` finds it on the sudo's ancestor shell.
      const fqdn = (await exec(["hostname", "-f"])).out.trim();
      const read = (path: string) => { try { return readFileSync(path, "latin1"); } catch { return null; } };
      const session = process.env.AIDENHQ_SSH_CONNECTION || process.env.SSH_CONNECTION || ancestorSshSession(process.ppid, read);
      return sshTunnel({ user: process.env.SUDO_USER ?? process.env.USER ?? "root", sshConnection: session, publicIPv4: (await facts()).publicIPv4, hostname: fqdn || hostname() });
    },
  });

  // The host metrics monitoring's rules join on (host-metrics.ts): one round, run every 30 s by `serve`.
  const containerExits: ContainerExits = new Map();
  const textfiles = textfileDir(exec);
  const hostMetrics = () => writeHostMetrics({ run: exec, dir: async () => (cfg.read().foreign_enabled.includes("monitoring") ? textfiles() : null), write: writeTextfile, containerExits });

  // Grafana's Viewer token, whole under the updater's lock and only while no update is unfinished: it writes the vault through the kernel
  // image, a database writer an update's quiesce does not see. A busy lock skips the round.
  const grafana = { secrets, run: exec, fetch: doFetch, now: () => new Date(now()), alert: (id: string, text: string) => store.alert(id, text), refused: {}, held: {} };
  const grafanaToken = () => settledJob(() => ensureGrafanaToken(grafana)).catch((e: unknown) => {
    if (e instanceof Busy) return null;
    throw e;
  });
  return { telemetry, grafanaToken, phases: () => checkPhases(store, now()), exec, now, sleep, fetch: doFetch, statfs, stream, source, paths, dir, store, expo, cfg, resolve, host, ops, hostDeps, holdLauncher: () => void (launcherHeld = true), api: apiDeps, health, reclaim: reclaimRung, networks, route, reboot, night, hostMetrics, inTurn, settledJob, convergePackages, kernel, installDeps, facts, macVm, newest, verified, forwardVerified, running, verifyExposure, compose, secrets, resumePending: () => resumePending({ store, pending, verify: (release, sha256) => verified(release, true, undefined, sha256), upgrade: apiDeps.upgrade, selfUpdate }) };
}

export { chooseDefault };
