// The root `aidenhq-updater update <release> | --build <sha> [--force] [--detach]` (docs/design/dev-deploy.md). The command starts a
// transient systemd unit that runs the same command as the worker, so the run survives the SSH session; without `--detach` it
// follows the unit's log and exits with the update's result. The worker queues behind any running update, does nothing when the
// host already runs the target, runs `runUpgrade`, and prints the phase timings.
import { createHash } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CORE_NAME, type CoreManifest, type UpdaterState, interruption, isDev, phaseSeconds, runningOf, settled } from "./decide.ts";
import { buildDev, devOnto, forward, holdsRelease, reached, replacedUpdater, skippedStop, updaterSource } from "./dev-build.ts";
import { Refused, readChannel } from "./manifest.ts";
import { Restart, archKey, devUpdaterFile, runUpgrade, type Host, type ServerSteps } from "./run.ts";
import { Busy, withLock, type StateStore } from "./state.ts";
import { exec, type Exec } from "./host.ts";
import { reserveBytes, errText } from "../kinds/index.ts";
import type { wire } from "./wire.ts";

/** Set on the unit: this process is the worker, not the command that starts it. */
export const WORKER = "AIDENHQ_UPDATE_WORKER";
const USAGE = "usage: aidenhq-updater update <release> | --build <full product sha> [--force] [--detach]";
const QUEUE_POLL_MS = 3_000;

type UpdateRequest = { release: string; build: false; force: boolean } | { sha: string; build: true; force: boolean };

/** The request, checked before anything starts: a published release name, or a full sha to build. */
export function updateRequest(args: string[]): UpdateRequest {
  const force = args.includes("--force");
  const at = args.indexOf("--build");
  if (at >= 0) {
    const sha = args[at + 1] ?? "";
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Refused(`--build needs a full 40-hex product sha (${USAGE})`);
    return { sha, build: true, force };
  }
  const release = args.find((a) => !a.startsWith("--"));
  if (!release) throw new Error(USAGE);
  if (!CORE_NAME.test(release)) throw new Refused(`${JSON.stringify(release.slice(0, 60))} is not a core release name`);
  return { release, build: false, force };
}

/** Starts the worker unit; without `--detach`, follows its log until it ends and returns its exit code. */
export async function launch(args: string[], run: Exec = exec): Promise<number> {
  const unit = `aidenhq-update-${Date.now()}`;
  const rest = args.filter((a) => a !== "--detach");
  const start = ["systemd-run", `--unit=${unit}`, "--collect", "--quiet", `--setenv=${WORKER}=1`, `--description=aidenhq-updater update ${rest.join(" ")}`];
  const worker = [process.execPath, "update", ...rest];
  if (args.includes("--detach")) {
    const r = await run([...start, ...worker]);
    if (r.code !== 0) throw new Error(`starting ${unit} failed: ${(r.err || r.out).trim().slice(0, 300)}`);
    console.log(`started ${unit}: follow it with \`journalctl -fu ${unit}\`; \`aidenhq-updater status\` shows the update`);
    return 0;
  }
  console.log(`running in ${unit} (it carries on if this session ends: \`journalctl -fu ${unit}\` follows it again)`);
  const log = Bun.spawn(["journalctl", "-f", "-o", "cat", "-n", "all", "-u", unit], { stdout: "inherit", stderr: "inherit" });
  const unitRun = Bun.spawn([...start, "--wait", ...worker], { stdout: "inherit", stderr: "inherit" });
  const code = await unitRun.exited;
  // The journal delivers the unit's last lines a moment after it ends.
  await Bun.sleep(1_000);
  log.kill();
  return code;
}

type WorkerDeps = {
  store: StateStore;
  dir: string;
  /** Where dev builds write their manifests and compiled updaters. */
  devBuilds: string;
  /** A server's own: the root command runs only there. */
  host: Host & ServerSteps;
  /** A published release, verified end to end (it may replace the updater for a newer format first). */
  verified(release: string): Promise<{ manifest: CoreManifest; sha256: string; reached?: string }>;
  /** `updater`: the updater the build compiled from its commit, when the installed one lacks its source. */
  build(sha: string, running: CoreManifest, recorded?: CoreManifest): Promise<{ manifest: CoreManifest; sha256: string; updater?: string }>;
  /** What the installed updater was built from when it can run the target; null when the target needs its own (dev-build.ts `updaterSource`). */
  updater(running: CoreManifest, target: string, recorded?: CoreManifest): Promise<string | null>;
  /** The forward-only check against the product's history (dev-build.ts `forward`). */
  forward(running: CoreManifest | null, target: CoreManifest): Promise<void>;
  /** The release line's required stops (the distro's stable channel). */
  stops(): Promise<string[]>;
  /** Whether product commit `sha` contains the published release's commit. */
  holds(sha: string, release: string): Promise<boolean>;
  /** After the updater replaced its binary: the service restarts and carries the run on. */
  restartService(): Promise<void>;
  sleep(ms: number): Promise<void>;
};

/** `host`: the one the run drives (the wired Docker host unless a caller passes its own). */
export function workerDeps(w: ReturnType<typeof wire>, host: WorkerDeps["host"] = w.host): WorkerDeps {
  return {
    store: w.store,
    dir: w.dir,
    devBuilds: join(w.paths.data, "dev-builds"),
    host,
    sleep: w.sleep,
    verified: (release) => w.forwardVerified(release, true),
    build: async (sha, running, recorded) => {
      const built = await buildDev({
        run: w.exec,
        stream: w.stream,
        get: w.fetch,
        source: w.source,
        dir: join(w.paths.data, "dev-builds"),
        selfDigest: () => host.selfDigest(),
        installedDigest: () => host.installedDigest(),
        arch: archKey(),
        // The room where Docker keeps images and build cache, which may be another filesystem than the install's data.
        // The containerd image store keeps images and snapshots in its own root: the one with less room above its reserve decides.
        disk: async () => {
          const root = (await w.exec(["docker", "info", "--format", "{{.DockerRootDir}}"])).out.trim() || "/var/lib/docker";
          const all = [root, "/var/lib/containerd"].flatMap((p) => { try { return [w.statfs(p)]; } catch (e) { if (e instanceof Error && "code" in e && e.code === "ENOENT") return []; throw e; } }).map((f) => ({ free: f.bavail * f.bsize, total: f.blocks * f.bsize }));
          return all.sort((a, b) => a.free - reserveBytes(a.total) - (b.free - reserveBytes(b.total)))[0] ?? { free: 0, total: 0 };
        },
        say: (l) => console.log(l),
      }, sha, running, recorded);
      await w.host.capBuildCache().catch((e: unknown) => console.log(`capping the build cache failed: ${errText(e)}`));
      return built;
    },
    updater: async (running, target, recorded) => updaterSource(w.source, w.fetch, running, target, await host.selfDigest(), archKey(), recorded),
    forward: (running, target) => forward(w.fetch, running, target),
    stops: async () => (await readChannel(w.source)).stops,
    holds: (sha, release) => holdsRelease(w.fetch, sha, release, w.source),
    restartService: async () => {
      const r = await w.exec(["systemctl", "restart", "aidenhq-updater.service"]);
      if (r.code !== 0) throw new Error(`the updater replaced itself, but restarting its service failed (${(r.err || r.out).trim().slice(0, 300)}): run \`systemctl restart aidenhq-updater\`; it carries the update on`);
    },
  };
}

/** Runs `fn` under the updater lock once no update is unfinished: a second request waits its turn, however long the first takes. */
async function queued<T>(d: WorkerDeps, fn: (s: UpdaterState | null) => Promise<T>): Promise<T> {
  let told = false;
  for (;;) {
    try {
      return await withLock(d.dir, async () => {
        const s = await d.store.read();
        if (s && !settled(s)) throw new Busy(`the update to ${s.to.release} is unfinished (${s.phase})`);
        return fn(s);
      });
    } catch (e) {
      if (!(e instanceof Busy)) throw e;
      if (!told) console.log(`queued: ${e.message}; this update runs once it is done`);
      told = true;
      await d.sleep(QUEUE_POLL_MS);
    }
  }
}

const good = (s: UpdaterState | null): s is UpdaterState => s?.phase === "good" && s.settled;

/** The last run's target when it differs from what runs (a rolled-back update): its manifest is the one whose binary may be installed. */
const lastTarget = (s: UpdaterState | null, running: CoreManifest | null): CoreManifest | undefined =>
  s && running && s.to.release !== running.release ? s.to : undefined;

/** What the request means against the running release: nothing to do, a re-run of the running manifest, or a fresh run. */
function decide(s: UpdaterState | null, req: UpdateRequest): { noop: string } | { rerun: CoreManifest } | null {
  const running = s ? runningOf(s) : null;
  if (!running) return null;
  const same = req.build ? running.kernel === req.sha : running.release === req.release;
  // As for a release (runUpgrade): `--force` re-runs only what runs, never another commit.
  if (!same && req.build && req.force) throw new Refused(`--force re-runs only the running build: ${req.sha.slice(0, 12)} is not running (${running.release} is)`);
  if (!same) return null;
  if (!req.force) return good(s) ? { noop: `${running.release} already runs ${req.build ? req.sha.slice(0, 12) : "here"}: nothing to do (--force re-runs it)` } : null;
  // A release's own commit is re-run as that release, so its reopen record always names a release this host has opened.
  if (req.build && !isDev(running.release)) throw new Refused(`${req.sha.slice(0, 12)} is ${running.release}'s commit: re-run it with \`aidenhq-updater update ${running.release} --force\``);
  return req.build ? { rerun: running } : null;
}

async function noSkippedStop(d: WorkerDeps, running: CoreManifest, target: { release: string; kernel: string }): Promise<void> {
  const stops = await d.stops();
  const stop = skippedStop(await reached(running, stops, d.holds), stops, target.release);
  // A stop cut after the dev commit is not jumped by it (nor any later one): the commit holds none of their changes. A clean server
  // rebuilding an older backup's dev build on its base meets this.
  if (!stop || !(await d.holds(target.kernel, stop))) return;
  throw new Refused(`the release line's required stop ${stop} is ahead of this host: \`aidenhq-updater update ${stop}\` first, then build`);
}

/** Every phase's seconds and the result, the result last (a caller reads the final line). */
function report(s: UpdaterState): number {
  const t = phaseSeconds(s, s.at);
  const phases = Object.entries(t).filter(([k]) => k !== "total" && k !== "dark").map(([k, v]) => `${k} ${v} s`);
  const seen = Object.entries(interruption(s)).map(([k, v]) => `${k} ${v} s`);
  const stops = (s.stops ?? []).map((x) => `${x.name} ${x.s} s${x.code === 137 ? " (killed)" : ""}`);
  if (seen.length || stops.length) console.log(`interruption: ${seen.join(", ") || "not seen"}${stops.length ? `; stops: ${stops.join(", ")}` : ""}`);
  console.log(`phase timings: ${phases.join(", ")}; total ${t.total ?? 0} s${t.dark !== undefined ? `, board dark ${t.dark} s` : ""}`);
  console.log(`${s.to.release}: ${s.phase}${s.why ? ` (${s.why})` : ""}`);
  return s.phase === "good" ? 0 : 1;
}

/** The unit's work: build (a dev build, outside the lock), then queue, decide, run and report. */
export async function updateWorker(d: WorkerDeps, req: UpdateRequest): Promise<number> {
  let built: { manifest: CoreManifest; sha256: string; updater?: string } | null = null;
  if (req.build) {
    const s = await d.store.read();
    const running = s ? runningOf(s) : null;
    if (!running) throw new Refused("no release is installed here: install one first");
    // Nothing to build for a no-op or a re-run; the decisions are taken again under the lock.
    if (!decide(s, req)) {
      await noSkippedStop(d, running, { release: `dev-${req.sha.slice(0, 12)}`, kernel: req.sha });
      built = await d.build(req.sha, running, lastTarget(s, running));
    }
  }
  let target = "";
  try {
    const end = await queued(d, async (s) => {
      const what = decide(s, req);
      if (what && "noop" in what) return what.noop;
      const running = s ? runningOf(s) : null;
      const published = what || req.build ? null : await d.verified(req.release);
      const picked = what ? what.rerun : req.build ? built?.manifest : published?.manifest;
      if (!picked || !running) throw new Refused("what runs here changed while this update was built: run the command again");
      // A dev manifest takes what runs now (another update may have run while this one waited or built): its base and updater.
      let manifest: CoreManifest;
      if (isDev(picked.release)) {
        // The run is bound to the binary this process runs; refuse it if another update replaced that binary while it waited.
        const self = await d.host.selfDigest();
        replacedUpdater(self, await d.host.installedDigest(), picked.kernel);
        if (!what && built?.updater) {
          // The updater compiled from the commit itself (its `updater_kernel`): bound to this run under the lock, where the run's
          // self-update reads (and then removes) it.
          manifest = devOnto(picked, running, picked.updater[archKey()] ?? "", archKey());
          renameSync(built.updater, devUpdaterFile(d.devBuilds, picked.release, archKey()));
        } else {
          const inherited = devOnto(picked, running, self, archKey());
          const from = await d.updater(running, inherited.kernel, lastTarget(s, running));
          // A re-run unpacks no source, so it compiles nothing: it runs only with an updater that has its commit's source.
          if (!from) throw new Refused(what ? `the installed updater lacks ${picked.release}'s updater source, and a re-run compiles none: \`aidenhq-updater update --build <sha>\` builds a commit with its own updater` : "what runs here changed while this update was built: run the command again");
          manifest = { ...inherited, updater_kernel: from };
        }
      } else {
        manifest = picked;
      }
      target = manifest.release;
      // A published release was checked as it was verified (wire.ts `forwardVerified`); a dev build is checked here.
      if (!what && isDev(target)) {
        await d.forward(running, manifest);
        await noSkippedStop(d, running, manifest);
      }
      // A published release keeps the digest of the bytes it was verified from; a local manifest is hashed as built.
      const next = { manifest, sha256: published?.sha256 ?? createHash("sha256").update(JSON.stringify(manifest)).digest("hex") };
      // `--force` on a release re-runs the running one (after `restore-dump` stopped it, it has no newer version to update to).
      return runUpgrade(d.host, d.store, next.manifest, { origin: "cli", manifestSha256: next.sha256, force: what !== null || (!req.build && req.force), ...(published?.reached ? { reached: published.reached } : {}) });
    });
    if (typeof end === "string") {
      console.log(end);
      return 0;
    }
    return report(end);
  } catch (e) {
    if (!(e instanceof Restart)) throw e;
    // The new binary is on disk and the run is recorded: the service restarts and carries it on; this unit waits for its end.
    const attempt = (await d.store.read())?.attempt;
    await d.restartService();
    console.log("the updater replaced itself; its service carries the update on");
    for (;;) {
      await d.sleep(QUEUE_POLL_MS);
      const s = await d.store.read();
      if (s && s.attempt === attempt) {
        if (settled(s)) return report(s);
        continue;
      }
      // A queued update started once this one settled: its outcome is the notice it left (an update that ends good says so).
      const ok = (await d.store.alerts()).some((a) => a.id === `${target}:${attempt}:good`);
      console.log(`${target}: ${ok ? "good" : "failed"} (a queued update has started since; \`aidenhq-updater status\` and \`journalctl -u aidenhq-updater\` have this one's phases)`);
      return ok ? 0 : 1;
    }
  } finally {
    // Never bound to a run (a refusal under the lock, a no-op): a later build compiles its own.
    if (built?.updater) rmSync(built.updater, { force: true });
  }
}
