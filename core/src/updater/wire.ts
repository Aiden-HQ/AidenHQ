// The updater on a real machine: every dependency the verbs, the install and the service loops take, bound to Docker, the vault
// files, GitHub and the host's own tools. Tested by the fake-host install tests and, for the real thing, on a throwaway server.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { z } from "zod";
import { spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { hostname, release } from "node:os";
import { join } from "node:path";
import { reserveBytes, type ModuleServiceSpec } from "../kinds/index.ts";
import { type Exposure, type Front, PROJECT, Paths, UID, keyFingerprint, masterKeyFile } from "./compose.ts";
import { CoreManifest, chooseRelease, compareCore, runningOf, settled } from "./decide.ts";
import { applyConfig, configStore } from "./config.ts";
import { trustedOf } from "./trusted-web.ts";
import { ancestorSshSession, applyExposure, applyRoutes, chooseDefault, exposureStore, sshTunnel, switchExposure, syncFirewall, type ExposureOps, type HostFacts } from "./exposure.ts";
import { publicIPv4Problem } from "./caddy.ts";
import type { Secrets } from "./grafana-token.ts";
import { composeServices, createHealth, publicPing } from "./health.ts";
import { createReboot, flagSince, kernelRebootTried, newerKernel, packageLocked } from "./reboot.ts";
import { routeWatch } from "./overdue.ts";
import { startDockerDf, textfileDir, writeAtomic, writeHostMetrics, type ContainerExits, type DockerDfState } from "./host-metrics.ts";
import { CommandFailed, buildCachePruneFile, dockerHost, exec, readBuildCachePrune, type Exec, readSecretsCutover, rolesOf, secretsCutoverFile, writeWhole } from "./host.ts";
import { launcherPreparing, releaseDigests } from "./images.ts";
import type { InstallDeps } from "./install.ts";
import { Refused, fetchPublished, github, readChannel, verifyManifest, type ReleaseSource } from "./manifest.ts";
import { diskUsage, reclaimDocker, readReclaim, type ReclaimState } from "./reclaim.ts";
import { EXIT_RESTART, Restart, SelfUpdated, archKey, replaceBinary, unfinished, withSettled } from "./run.ts";
export { SelfUpdated } from "./run.ts";
import { hostSetup } from "./setup.ts";
import { Busy, STATE_DIR, cutoverStore, fileStore } from "./state.ts";
import { legacyHost } from "./legacy-host.ts";
import { reclaimLegacy } from "./legacy-reclaim.ts";
import { hostProbe, verifyRoute } from "./route.ts";
import { keptStore, withKept } from "./kept-addresses.ts";
import { RestartUnknown, type ApiDeps, type Available, type Config, type ConfigResult } from "./api.ts";

const RESTART_MS = 5 * 60_000;
/** The kernel asks for these restarts (restarting it would kill the caller), and the launcher owns live session computers: neither is restartable. */
const NOT_RESTARTABLE = new Set(["kernel", "launcher"]);
/** Where the Docker reclaim records its last run, which `reclaim.prom` reads. */
const reclaimStateFile = (dir: string) => join(dir, "reclaim.json");
/** The last success a failed run keeps: a failed run never erases when it last worked. */
async function reclaimState(dir: string): Promise<ReclaimState | null> {
  return readReclaim(await Bun.file(reclaimStateFile(dir)).text().catch(() => null));
}

/** Module networks are the updater's (`joinModuleNetworks`), never the launcher's sweep: a kernel restart rejoins them itself. */
const MODULE_NETWORK = /^aidenhq-mod-/;

/** The restart verb: one compose service recreated, and back only once it holds its networks again (and, for Postgres, accepts
 *  connections). Every wait has the same deadline, so a hung Docker daemon never keeps the lock. */
export function serviceRestart(d: { exec: Exec; compose: string[]; joinModuleNetworks(): Promise<void>; now?: () => number; sleep?: (ms: number) => Promise<unknown>; deadlineMs?: number }) {
  const { exec, compose } = d;
  // A monotonic clock: a host clock step never turns a cut-off recreate into a refusal.
  const now = d.now ?? (() => performance.now());
  const sleep = d.sleep ?? Bun.sleep;
  const deadline = d.deadlineMs ?? RESTART_MS;
  // A compose recreate keeps only the networks the compose file declares; the launcher attaches app networks (and the gate's
  // canary networks) by hand and rejoins them on its sweep.
  const networksOf = async (service: string): Promise<string[] | null> => {
    const ps = await exec([...compose, "ps", "-q", service], { timeoutMs: 30_000 });
    if (ps.code !== 0) return null;
    const id = ps.out.trim().split("\n")[0] ?? "";
    if (!id) return [];
    const r = await exec(["docker", "inspect", "--format", "{{json .NetworkSettings.Networks}}", id], { timeoutMs: 30_000 });
    if (r.code !== 0) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(r.out || "{}");
    } catch {
      return null;
    }
    const parsed = z.record(z.string(), z.unknown()).nullable().safeParse(raw);
    return parsed.success ? Object.keys(parsed.data ?? {}) : null;
  };
  // The kernel records the restart as done when this returns, so the service is only back once the launcher's sweep has
  // rejoined the networks it held. A network whose run ended during the recreate is gone on purpose.
  const rejoin = async (service: string, before: string[], at: number): Promise<void> => {
    for (;;) {
      const networks = await networksOf(service);
      if (!networks) throw new RestartUnknown(`restarting ${service} may have happened, but the networks it holds could not be read`);
      const held = new Set(networks);
      const missing = before.filter((network) => !held.has(network));
      const gone = new Set<string>();
      for (const network of missing) {
        const r = await exec(["docker", "network", "inspect", network], { timeoutMs: 10_000 });
        if (r.code !== 0 && /no such network/i.test(r.err)) gone.add(network);
      }
      if (!missing.some((network) => !gone.has(network))) return;
      if (now() - at >= deadline) throw new RestartUnknown(`restarting ${service} took over ${deadline / 60_000} minutes to rejoin its networks: it may have restarted`);
      await sleep(1_000);
    }
  };
  return async (service: string): Promise<void> => {
    const at = now();
    const before = await networksOf(service);
    if (!before) throw new Refused(`restarting ${service} failed: the networks it holds could not be read`);
    // Raced on its own timer too: a Compose plugin that outlives the killed CLI and holds its pipes never keeps the lock.
    const r = await Promise.race([exec([...compose, "up", "-d", "--force-recreate", "--no-deps", service], { timeoutMs: deadline }), sleep(deadline + 5_000).then(() => null)]);
    if (r?.code === 0) {
      // Readiness gets its own window: a slow recreate must not leave it less than the launcher's sweep needs.
      const ready = now();
      // A recreated kernel starts without its module networks: they are joined here, as after any `up`.
      // A failed join is logged (the health loop's minute sweep joins again); one cut off by the deadline may still be running.
      if (service === "kernel") {
        const join = d.joinModuleNetworks().then(() => true, (e: unknown) => (console.error("updater: joining the kernel to the module networks failed", e), true));
        if (!(await Promise.race([join, sleep(deadline).then(() => false)]))) throw new RestartUnknown(`restarting kernel took over ${deadline / 60_000} minutes to join its module networks: it may have restarted`);
      }
      await rejoin(service, before.filter((network) => !MODULE_NETWORK.test(network)), ready);
      // The kernel writes its result to Postgres as soon as this returns: a postgres recreate must accept connections first.
      if (service === "postgres") {
        for (;;) {
          if ((await exec([...compose, "exec", "-T", "postgres", "pg_isready", "-h", "127.0.0.1"], { timeoutMs: 10_000 })).code === 0) return;
          if (now() - ready >= deadline) throw new RestartUnknown(`restarting postgres took over ${deadline / 60_000} minutes to accept connections: it may have restarted`);
          await sleep(1_000);
        }
      }
      return;
    }
    if (!r || now() - at >= deadline) throw new RestartUnknown(`restarting ${service} took over ${deadline / 60_000} minutes and was cut off: it may have restarted`);
    throw new Refused(`restarting ${service} failed: ${(r.err || r.out).trim().slice(0, 300)}`);
  };
}

export const BIN = "/usr/local/lib/aidenhq/aidenhq-updater";
const LOCAL: Exposure = { mode: "local", lan: false };
/** sha256 hex of a file, streamed (a dump can be large). */
export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) h.update(chunk);
  return h.digest("hex");
}
const good = (r: { status: number } | { error: string }) => "status" in r && r.status === 200;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const envValue = (file: string, key: string): string | undefined => (existsSync(file) ? new RegExp(`^${key}=(.*)$`, "m").exec(readFileSync(file, "utf8"))?.[1] : undefined);

export function wire(o: { paths?: Paths; source?: ReleaseSource; say?(line: string): void; dir?: string } = {}) {
  const paths = o.paths ?? Paths;
  const dir = o.dir ?? STATE_DIR;
  const say = o.say ?? ((l: string) => console.log(l));
  const source = o.source ?? github();
  const store = fileStore(dir);
  const expo = exposureStore(dir);
  const cfg = configStore(dir);
  const kept = keptStore(dir);
  const compose = ["docker", "compose", "-p", PROJECT, "-f", join(paths.opt, "compose.yaml")];
  // The host facts a route check reads (`ss`, `tailscale`, `ufw`) are bounded: a hung one fails the check, never holds the health tick.
  const probe = () => hostProbe(async (argv) => {
    const r = await exec(argv, { timeoutMs: 30_000 });
    // Unknown, never a fact: a `ufw status` cut off must not read as no firewall.
    if (r.timedOut) throw new Error(`${argv.join(" ")} did not answer within 30 s`);
    return r;
  }, (k => (k ? { probeKey: k } : {}))(envValue(join(paths.opt, "kernel.env"), "AIDENHQ_PROBE_KEY")));
  const shipsGate = () => {
    try {
      return Boolean(CoreManifest.parse(JSON.parse(readFileSync(join(paths.opt, "manifest.json"), "utf8"))).images.gate);
    } catch {
      return false;
    }
  };
  // The current and previous releases the updater keeps the rollback images for; the previous manifest is absent on a
  // first install, and a manifest that exists but does not parse is an error its callers report.
  const releases = (): CoreManifest[] =>
    ["manifest.json", "manifest.prev.json"].flatMap((f) => {
      const p = join(paths.opt, f);
      return existsSync(p) ? [CoreManifest.parse(JSON.parse(readFileSync(p, "utf8")))] : [];
    });
  const verifyExposure = (e: Exposure) => verifyRoute(e, probe(), { gate: shipsGate() });

  // The foreign set and the front door a settings push is applying: an exposure switch in the same push renders them too, never the old ones.
  let staged: { enabled: string[]; env: Record<string, Record<string, string>>; services: ModuleServiceSpec[]; door: boolean } | undefined;
  let stagedFront: { front: Front | null } | undefined;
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
    disabled: (module, service, reason) => store.alert(`module-service:${module}/${service}`, `The ${module} module's ${service} service is not running: ${reason}.`),
    told: (id, text) => store.alert(id, text),
    state: async () => {
      const front = stagedFront ? stagedFront.front : cfg.read().front;
      return { exposure: expo.read(), launcher: true, foreignEnabled: staged?.enabled ?? cfg.read().foreign_enabled, foreignEnv: staged?.env ?? cfg.read().foreign_env, moduleServices: staged?.services ?? cfg.read().module_services, moduleDoor: staged?.door ?? cfg.read().module_door, ...(front ? { front } : {}) };
    },
    verifyRoute: async () => {
      const r = await verifyExposure(expo.read());
      return r.ok ? { ok: true } : { ok: false, hop: r.hop };
    },
    selfReplace: (release, sha256) => replaceBinary({ source, release, sha256, bin: BIN, stateDir: dir }),
  });
  // The dump remembers which release it is the database of: `restore-dump` records that release, never a guess.
  const baseDump = host.dump.bind(host);
  // Its roles file too (`roles`), so a dump restored on another server comes with the roles it was made with.
  // And the master key's fingerprint (`key`), so a restore refuses another install's key before it changes anything.
  host.dump = async (of) => {
    const s = await store.read();
    await baseDump();
    // During an update the database is the running release's (`from`); a backup between updates is the settled one's.
    const from = of ?? (s && settled(s) ? runningOf(s) : (s?.from ?? null));
    const keyFile = masterKeyFile(paths);
    const key = existsSync(keyFile) ? keyFingerprint(readFileSync(keyFile, "utf8")) : undefined;
    // Whole or absent: a record cut short would make every restore refuse a dump that is whole.
    writeWhole(join(paths.dumps, "pre-upgrade.dump.release"), `${JSON.stringify({ from, sha256: await sha256File(join(paths.dumps, "pre-upgrade.dump")), roles: await sha256File(rolesOf(paths)), key })}\n`, 0o600);
  };
  const ops: ExposureOps = {
    paths,
    run: exec,
    compose,
    rerender: (e) => host.rerender(e),
    door: () => staged?.door ?? cfg.read().module_door,
    enabled: () => staged?.enabled ?? cfg.read().foreign_enabled,
    published: () => host.published(),
    vault: (name) => secrets.get(name),
  };

  // A release can publish a port the last one did not (a module's own web service): the host firewall follows every start, not only a settings push.
  const baseUp = host.up.bind(host);
  host.up = async (release, x) => {
    await baseUp(release, x);
    await syncFirewall(ops, expo.read()).catch((e: unknown) => console.error("updater: syncing the firewall after the start failed", e));
  };

  async function facts(): Promise<HostFacts> {
    const tailnet = await probe().tailnet();
    // The address the default route leaves from: public when it is a public unicast address.
    const r = await exec(["ip", "-4", "route", "get", "1.1.1.1"]);
    const ip = /src (\d+\.\d+\.\d+\.\d+)/.exec(r.out)?.[1] ?? null;
    return { tailnet, publicIPv4: ip && publicIPv4Problem(ip) === null ? ip : null };
  }
  /** The Exposure for a mode on this host, with the addresses a migrated install kept there (kept-addresses.ts). A front door's
   * ports are not silently freed here: a settings push refuses one that would move the board's kept origin (config.ts). */
  async function resolve(mode: string, domain: string | undefined): Promise<Exposure> {
    return withKept(await resolveFresh(mode, domain), kept.read());
  }
  async function resolveFresh(mode: string, domain: string | undefined): Promise<Exposure> {
    const f = await facts();
    switch (mode) {
      case "local":
        return LOCAL;
      case "public":
        if (!f.publicIPv4) throw new Error("this host has no public IPv4 address to serve HTTPS on");
        return { mode: "public", ip: f.publicIPv4 };
      case "tailscale":
        if (!f.tailnet) throw new Error("this host is not on a tailnet: run `tailscale up` first");
        return { mode: "tailscale", name: f.tailnet.name, ip: f.tailnet.ip };
      case "cloudflare":
        if (!domain) throw new Error("cloudflare needs a domain");
        return { mode: "cloudflare", domain };
      default:
        throw new Error(`${mode} is not an exposure this host can serve`);
    }
  }

  const running = async () => {
    const s = await store.read();
    return s ? runningOf(s) : null;
  };
  /** A release, checked end to end (the owner's own authority for the root CLI and a named release). */
  async function verified(release: string, selfUpdate = false) {
    const { raw, sha256 } = await fetchPublished(source, release);
    const v = verifyManifest(raw, { assetSha256: sha256, running: (await running())?.release ?? null, origin: "cli", review: null });
    if ("needsSelfUpdate" in v) {
      // A release in a newer format than this binary reads: only the owner's own root command replaces the updater (never a check, a
      // dry run, or a request whose review has not been matched yet).
      if (!selfUpdate) throw new Refused(`${release} needs a newer updater: run \`aidenhq-updater update ${release}\` as root`);
      await replaceBinary({ source, release: v.release, sha256: v.updater[archKey()], bin: BIN, stateDir: dir });
      // The caller runs the same command again, by the binary that can read this release, once its own lock is released.
      throw new SelfUpdated(`the updater replaced itself for ${release}`);
    }
    return { manifest: v, sha256 };
  }
  /** The stable channel's releases (its newest and its stops) that verify, newer than the running one unless `all`: each costs a
   * download, so an up-to-date host reads none. A refused one is skipped. */
  async function promoted(all: boolean) {
    const run = await running();
    const c = await readChannel(source);
    const names = [...new Set([...(c.newest ? [c.newest] : []), ...c.stops])].filter((n) => all || !run || compareCore(n, run.release) > 0);
    const ok: { manifest: CoreManifest; sha256: string }[] = [];
    for (const n of names) {
      try {
        ok.push(await verified(n));
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
      }
    }
    return { run, ok, stops: c.stops };
  }
  /** The release an update takes (null: none), or the one a fresh install takes. */
  async function choose(forInstall: boolean) {
    const { run, ok: listed, stops } = await promoted(forInstall);
    // A host takes every listed stop on its way, whatever a later release's own `min_from` says.
    const ok = run ? listed.filter((x) => !stops.some((s) => compareCore(s, run.release) > 0 && compareCore(s, x.manifest.release) < 0)) : listed;
    // A fresh host installs the newest verified release: an upgrade prerequisite (`min_from`) is about a running release it does not have.
    const fresh = forInstall && !run ? [...ok].sort((a, b) => compareCore(b.manifest.release, a.manifest.release))[0]?.manifest : undefined;
    const pick = fresh ?? chooseRelease(ok.map((x) => x.manifest), run ?? { release: "core-0" });
    const m = pick && "manual" in pick ? pick.manual : pick;
    const found = ok.find((x) => x.manifest.release === m?.release);
    if (found || !forInstall || !run) return found ?? null;
    // The installer rerun with nothing newer stays on (and repairs) its release, listed or named by the owner.
    return ok.find((x) => x.manifest.release === run.release) ?? (await verified(run.release));
  }
  async function newest(forInstall = false): Promise<{ manifest: CoreManifest; sha256: string }> {
    const found = await choose(forInstall);
    if (!found) throw new Refused("no promoted core release is newer than this one: name one with --release");
    return found;
  }

  const applyOnce = (f: (c: Config) => Promise<ConfigResult>) => async (c: Config) => {
    try {
      return await f(c);
    } finally {
      staged = undefined;
      stagedFront = undefined;
      // An exposure switch (or any `up`) may have recreated the kernel, which starts without its module networks.
      await host.joinModuleNetworks().catch((e: unknown) => console.error("updater: joining the kernel to the module networks failed", e));
    }
  };
  let available: Available | null = null;
  let listing: Promise<string[]> | undefined;
  const apiDeps: ApiDeps = {
    store,
    verify: async (release) => (release ? verified(release) : newest()),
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
        return await runUpgrade(host, store, m, { origin: "kernel", manifestSha256: x.sha256, force: x.force, nightly: x.nightly ?? true });
      } catch (e) {
        if (e instanceof Restart) process.exit(EXIT_RESTART);
        throw e;
      }
    },
    check: async () => {
      available = null;
      // Only a host that runs a release has an update; a fresh one installs through the installer.
      const got = (await running()) ? await choose(false) : null;
      if (got) available = { release: got.manifest.release, kernel: got.manifest.kernel, manifest_sha256: got.sha256, upgrade: got.manifest.upgrade, notes: got.manifest.notes, manifest: z.record(z.string(), z.unknown()).parse(JSON.parse(JSON.stringify(got.manifest))) };
      return available;
    },
    available: () => available,
    config: applyOnce(applyConfig({
      config: cfg,
      exposure: expo,
      ops,
      verify: verifyExposure,
      resolve,
      routes: (e) => applyRoutes(ops, e),
      foreign: async (enabled, env, services, door) => {
        const was = staged?.door ?? cfg.read().module_door;
        const wasEnabled = staged?.enabled ?? cfg.read().foreign_enabled;
        staged = { enabled, env, services, door };
        await host.rerender(expo.read(), enabled, env, services);
        const r = await exec([...compose, "up", "-d", "--remove-orphans"]);
        if (r.code !== 0) throw new Error(`starting the foreign modules failed: ${(r.err || r.out).trim().slice(0, 300)}`);
        // 8447 opens and closes with the door, and a trusted web service's port with its module: compose republished Caddy's ports above, and the host firewall follows.
        if (door !== was || JSON.stringify(trustedOf(enabled)) !== JSON.stringify(trustedOf(wasEnabled))) await syncFirewall(ops, expo.read());
      },
      front: async (front) => {
        stagedFront = { front };
        await host.rerender(expo.read());
        // The front door's own Caddy: created, recreated for a new address, or removed when unset.
        const f = await exec([...compose, "up", "-d", "--remove-orphans"]);
        if (f.code !== 0) throw new Error(`starting the front door's listener failed: ${(f.err || f.out).trim().slice(0, 300)}`);
        // A front door on a trusted service's port takes that site down (and gives it back): the firewall follows what was published.
        await syncFirewall(ops, expo.read());
        if (!front) return;
        // Up only once the gate answers through it, on the address the front door uses.
        const url = `http://${front.address}:${front.port}/.aidenhq/live`;
        const end = Date.now() + 30_000;
        for (;;) {
          // The gate's own answer, never whatever else might hold that address and port.
          const ok = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) }).then(async (x) => x.status === 200 && (await x.text()).includes("aidenhq-gate"), () => false);
          if (ok) return;
          if (Date.now() > end) throw new Error(`the gate did not answer at ${url}`);
          await Bun.sleep(1000);
        }
      },
      alert: (id, text) => store.alert(id, text),
    })),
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
    // A deadline, so a hung Docker daemon never keeps the lock; a recreate cut off by it may have happened.
    restart: serviceRestart({ exec, compose, joinModuleNetworks: () => host.joinModuleNetworks() }),
  };

  const probeKey = () => envValue(join(paths.opt, "kernel.env"), "AIDENHQ_PROBE_KEY");
  const kernelCall = (path: string, method: "GET" | "POST") => fetch(`http://127.0.0.1:3121${path}`, { method, redirect: "manual", signal: AbortSignal.timeout(10_000), headers: probeKey() ? { "x-aidenhq-probe": probeKey() ?? "" } : {} });
  const bootId = (): string => {
    try {
      return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch {
      return "";
    }
  };
  const kernelTried = join(dir, "reboot-kernel");
  let triedKernel: { running: string; newest: string } | null = null;
  // A Debian or Ubuntu kernel install leaves no reboot flag: the newest installed kernel newer than the running one is the signal.
  const kernelSince = (): number | null => {
    let names: string[];
    try {
      names = readdirSync("/boot").filter((name) => name.startsWith("vmlinuz-"));
    } catch {
      return null;
    }
    const installed = names.map((name) => {
      const version = name.slice("vmlinuz-".length);
      let since = Date.now();
      try {
        since = statSync(`/var/lib/dpkg/info/linux-image-${version}.list`).mtimeMs;
      } catch {
        try {
          since = statSync(join("/boot", name)).mtimeMs;
        } catch {
          // Keep "now": the package's build time would make a just-installed kernel look a day old and force a drain.
        }
      }
      return { version, since };
    });
    // dpkg's own ordering, so kernel names compare as the distro compares them: the newest installed one wins.
    const compare = (a: string, b: string): number => {
      for (const [op, result] of [["gt", 1], ["eq", 0]] as const) {
        const r = spawnSync("dpkg", ["--compare-versions", a, op, b], { encoding: "utf8", timeout: 5_000 });
        if (r.status === 0) return result;
      }
      return -1;
    };
    const running = release();
    const newer = newerKernel(running, installed, compare);
    triedKernel = newer === null ? null : { running, newest: newer.version };
    if (triedKernel !== null) {
      try {
        if (kernelRebootTried(triedKernel.running, triedKernel.newest, readFileSync(kernelTried, "utf8"))) {
          // Stop the nightly reboot without going silent: the fleet must hear that the fix is installed but not running.
          void store
            .alert(
              `reboot:kernel:${triedKernel.running}:${triedKernel.newest}`,
              `The host rebooted to apply kernel ${triedKernel.newest} but came back running ${triedKernel.running}: the bootloader still selects the older kernel, which may carry the security holes the update fixed. Select the new kernel (update-grub / GRUB_DEFAULT) and reboot, or install it again; the updater will not reboot for it again until the running or installed kernel changes.`,
            )
            .catch((e: unknown) => console.error(`updater: reporting the kernel that did not take failed: ${String(e)}`));
          return null;
        }
      } catch {
        // No record yet: this is the first reboot for this kernel pair.
      }
    }
    return newer?.since ?? null;
  };
  const reboot = createReboot({
    store,
    now: () => Date.now(),
    zone: () => cfg.read().timezone,
    needed: () => {
      const flag = flagSince();
      const kernel = kernelSince();
      if (flag === null) return kernel;
      if (kernel === null) return flag;
      return Math.min(flag, kernel);
    },
    // The kernel's running work, and the self-hosted CI runners holding a job (the launcher's own test: only a job starts Runner.Worker;
    // a runner Docker cannot read counts as busy). The kernel unreadable is unknown, never idle.
    busy: async () => {
      const r = await kernelCall("/v1/busy", "GET").catch(() => undefined);
      if (r?.status !== 200) return undefined;
      const work = z.object({ busy: z.number() }).parse(await r.json()).busy;
      const ps = await exec(["docker", "ps", "--filter", "label=aidenhq.kind=runner", "--format", "{{.ID}}"], { timeoutMs: 15_000 });
      if (ps.code !== 0) return undefined;
      let jobs = 0;
      for (const id of ps.out.split("\n").filter(Boolean)) {
        const top = await exec(["docker", "top", id], { timeoutMs: 15_000 });
        if (top.code !== 0 || /Runner\.Worker/.test(top.out)) jobs++;
      }
      return work + jobs;
    },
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
      write: (at) => (at === null ? rmSync(join(dir, "reboot-drain"), { force: true }) : writeWhole(join(dir, "reboot-drain"), `${at} ${bootId()}\n`, 0o600)),
    },
    // Held for the minutes the queued shutdown takes to arrive: an update never starts under it.
    hold: () => Bun.sleep(5 * 60_000),
    drain: async () => {
      const r = await kernelCall("/v1/drain", "POST");
      if (r.status !== 200) throw new Error(`the kernel answered ${r.status}`);
    },
    // An update or an apply holds the lock for its whole run: the reboot never starts under one, and nothing starts under it.
    locked: async (fn) => {
      try {
        await withSettled(dir, store, fn);
        return "ran";
      } catch (e) {
        if (e instanceof Busy) return "busy";
        throw e;
      }
    },
    reboot: async () => {
      // Remember which kernel this reboot was for: if the machine comes back on the same one, the bootloader is not selecting
      // the newer image, and another reboot would not apply it. A failed reboot clears the note so it is tried again.
      if (triedKernel !== null) {
        try {
          writeWhole(kernelTried, `${triedKernel.running} ${triedKernel.newest}\n`, 0o600);
        } catch (e) {
          console.error(`updater: recording the kernel reboot failed: ${String(e)}`);
        }
      }
      const r = await exec(["systemctl", "reboot"]);
      if (r.code !== 0) {
        if (triedKernel !== null) rmSync(kernelTried, { force: true });
        throw new Error((r.err || r.out).trim().slice(0, 300));
      }
    },
    resume: () => apiDeps.restart("kernel"),
    boot: () => bootId(),
    log: (m) => console.error(`updater: ${m}`),
  });

  const health = createHealth({
    reboot: () => reboot.step(),
    store,
    now: () => Date.now(),
    // One look with no wait for a certificate (the two-failure rule is the patience): a failing hop never holds the health tick.
    route: routeWatch(store, async () => {
      const r = await verifyRoute(expo.read(), probe(), { gate: shipsGate(), waitMs: 0 });
      return r.ok ? { ok: true } : { ok: false, hop: r.hop };
    }),
    disk: apiDeps.disk,
    usage: () => {
      const s = statfsSync(paths.data);
      const folders = { "launcher run folders": join(paths.data, "launcher", "runs"), Postgres: join(paths.data, "postgres"), dumps: paths.dumps };
      return diskUsage(exec, folders, (s.blocks - s.bfree) * s.bsize, statSync(paths.data).dev);
    },
    prune: async () => {
      // Never while an upgrade or a settings push holds the lock: a busy lock skips this round.
      await withSettled(dir, store, () => host.prune(releases())).catch((e: unknown) => {
        if (!(e instanceof Busy)) throw e;
      });
    },
    cache: async (tight?: boolean) => {
      await withSettled(dir, store, () => host.capBuildCache(tight)).catch((e: unknown) => {
        if (!(e instanceof Busy)) throw e;
      });
    },
    // The one-off containers and old images legacy's unit reclaimed every four hours, or with no age window while the disk
    // alert's condition holds; the build cache stays `cache`'s step above. Under the lock as `prune` is: an upgrade's freshly
    // pulled image is not yet in a container, so a busy lock skips the round rather than race the upgrade's pulls. Written
    // beside state.json for the reclaim textfile.
    reclaim: async (tight?: boolean) => {
      await withSettled(dir, store, async () => {
        // Read under the lock an upgrade swaps the manifests under. Unreadable, the keep set is unknown: every image stays rather
        // than the rollback targets going (reclaimDocker reports it).
        let keep: string[] | undefined;
        try {
          keep = existsSync(join(paths.opt, "manifest.json")) ? releaseDigests(releases()) : undefined;
        } catch (e) {
          console.error("updater: reading the release images failed, so the reclaim keeps every image:", errText(e));
        }
        const out = await reclaimDocker({ run: exec, now: Date.now, preparing: launcherPreparing(paths.data), ...(tight ? { tight: true } : {}), ...(keep ? { keep } : {}) });
        const next: ReclaimState = { last_run: out.last_run, last_success: out.last_success ?? (await reclaimState(dir))?.last_success ?? null, removed_containers: out.removed_containers, removed_images: out.removed_images, reclaimed_bytes: out.reclaimed_bytes };
        writeWhole(reclaimStateFile(dir), `${JSON.stringify(next)}\n`);
      }).catch((e: unknown) => {
        if (!(e instanceof Busy)) throw e;
      });
      // Outside the lock: removing tens of GB takes minutes, and a settled `good` cutover never changes again.
      const record = join(dir, "legacy-reclaim.json");
      await reclaimLegacy({
        run: exec,
        cutover: () => cutoverStore(dir).read(),
        read: () => (existsSync(record) ? readFileSync(record, "utf8") : null),
        write: (text) => writeWhole(record, text, 0o600),
        leftovers: (root) => legacyHost({ root, exec }).leftovers(),
        protect: Object.values(paths),
        alert: (id, text, kind) => store.alert(id, text, kind),
        // cutover.ts `finish`: a local module whose archive failed is told as `cutover:<attempt>:archive:<module>`.
        unarchived: async (attempt) => (await store.alerts()).flatMap((a) => (a.id.startsWith(`cutover:${attempt}:archive:`) ? [a.id.slice(`cutover:${attempt}:archive:`.length)] : [])),
        now: () => new Date(),
      }).catch((e: unknown) => console.error("updater: removing legacy's leftover data:", errText(e)));
    },
    live: async () => good(await probe().get("http://127.0.0.1:3121/live")),
    ready: async () => good(await probe().get("http://127.0.0.1:3121/ready")),
    deadman: async () => cfg.read().deadman_url,
    // Every minute: services placed without runsc are placed again once the host has it, and a kernel the compose file recreated
    // (a new release, an exposure switch) joins its module networks again. Under the lock: a busy one skips the round.
    networks: () =>
      withSettled(dir, store, async () => {
        // A placement that failed does not keep the kernel from its networks; it is still told.
        let failed: unknown;
        await host.reconcilePlacement().catch((e: unknown) => void (failed = e));
        await host.joinModuleNetworks().catch((e: unknown) => void (failed ??= e));
        if (failed) throw failed;
      }).catch((e: unknown) => {
        if (!(e instanceof Busy)) throw e;
      }),
    services: async () => {
      const r = await exec([...compose, "ps", "--all", "--format", "json"]);
      if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300));
      const configured = await exec([...compose, "config", "--services"]);
      if (configured.code !== 0) throw new Error((configured.err || configured.out).trim().slice(0, 300));
      return composeServices(r.out, configured.out.split("\n").map((l) => l.trim()).filter(Boolean));
    },
    ping: publicPing({ lookup: async (h) => (await lookup(h, { family: 4, all: true })).map((a) => a.address), get: (url, init) => fetch(url, init) }),
  });

  const kernel = async (args: string[]) => {
    const r = await exec([...compose, "exec", "-T", "kernel", "aidenhq", ...args]);
    // CommandFailed keeps the whole streams for the install log; its message is the output's end.
    if (r.code !== 0) throw new CommandFailed(`aidenhq ${args[0] ?? ""}`, r);
    return r.out;
  };

  const setup = hostSetup({ run: exec, paths, log: say });
  // A host that is not on a tailnet joins it with the install's auth key (read from a root-only file, never argv). A failure is told, and
  // the install carries on with the mode that works (`tailscale` is then refused by resolve, naming the sign-in step).
  let joined = false;
  const joinTailnet = async (f: { tailscale?: boolean; tsKeyFile?: string }) => {
    if (joined || f.tailscale === false || !f.tsKeyFile) return;
    joined = true;
    if (await probe().tailnet()) return;
    const r = await exec(["tailscale", "up", `--auth-key=file:${f.tsKeyFile}`], { timeoutMs: 120_000 });
    if (r.code !== 0) say(`joining the tailnet with TS_AUTHKEY failed: ${(r.err || r.out).trim().slice(0, 300)}`);
  };
  const installDeps = (f: { release?: string; openrouterKey?: string; tailscale?: boolean; tsKeyFile?: string }): InstallDeps => ({
    say,
    tty: process.stdout.isTTY === true,
    store,
    host,
    manifest: (release, x) => (release ? verified(release, x.selfUpdate) : newest(true)),
    setup: { packages: () => hostSetup({ run: exec, paths, log: say, tailscale: f.tailscale !== false }).packages(), dirs: setup.dirs, unit: (start) => setup.unit(BIN, start), removeUnit: setup.removeUnit },
    daemon: async (runsc) => void (await host.applyDaemonConfig(runsc)),
    seed: async (o) => {
      const { seedFiles } = await import("./seed.ts");
      const key = seedFiles(paths, f.openrouterKey, { firstRun: o.firstRun });
      return key ? { key, file: masterKeyFile(paths) } : null;
    },
    exposure: { read: () => expo.read(), facts: async () => (await joinTailnet(f), facts()), resolve: async (mode, domain) => (await joinTailnet(f), resolve(mode, domain)), switch: (prev, next) => switchExposure(ops, verifyExposure, expo, prev, next), verify: async (e) => (e.mode === "tailscale" && (await joinTailnet(f)), verifyExposure(e)) },
    kernel,
    down: async () => {
      const r = await exec([...compose, "down"]);
      if (r.code !== 0) throw new Error(`docker compose down failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
    },
    sshTunnel: async () => {
      // sudo drops SSH_CONNECTION: the bootstrap passes the operator's own as AIDENHQ_SSH_CONNECTION, and a direct `sudo aidenhq-updater
      // link` finds it on the sudo's ancestor shell.
      const fqdn = (await exec(["hostname", "-f"])).out.trim();
      const read = (path: string) => { try { return readFileSync(path, "latin1"); } catch { return null; } };
      const session = process.env.AIDENHQ_SSH_CONNECTION || process.env.SSH_CONNECTION || ancestorSshSession(process.ppid, read);
      return sshTunnel({ user: process.env.SUDO_USER ?? process.env.USER ?? "root", sshConnection: session, publicIPv4: (await facts()).publicIPv4, hostname: fqdn || hostname() });
    },
  });

  // The host metrics monitoring's rules join on (host-metrics.ts): one round, run every 30 s by `serve`, and `docker system df` read
  // on its own slower loop so a large Docker store never holds the round.
  const dockerDf: DockerDfState = {};
  const containerExits: ContainerExits = new Map();
  const hostMetrics = () => writeHostMetrics({ run: exec, dir: textfileDir(exec), write: writeAtomic, cache: dockerDf, containerExits, prune: () => readBuildCachePrune(buildCachePruneFile(paths)), reclaim: () => reclaimState(dir),
    cutover: () => readSecretsCutover(secretsCutoverFile(paths)),
    // The kernel's route timings, behind the probe key like the canary.
    timings: async () => {
      const key = envValue(join(paths.opt, "kernel.env"), "AIDENHQ_PROBE_KEY");
      const r = await probe().get("http://127.0.0.1:3121/v1/http-timings", key ? { "x-aidenhq-probe": key } : undefined);
      return "status" in r && r.status === 200 ? r.body : null;
    } });
  const dockerDfReader = () => startDockerDf({ run: exec, state: dockerDf, enabled: async () => (await textfileDir(exec)()) !== null });

  return { paths, dir, store, expo, cfg, kept, resolve, host, ops, api: apiDeps, health, hostMetrics, dockerDfReader, kernel, installDeps, facts, newest, verified, running, verifyExposure, compose, secrets };
}

export { applyExposure, chooseDefault };
