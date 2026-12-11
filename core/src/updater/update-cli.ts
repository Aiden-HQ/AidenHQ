// The root `aidenhq-updater update <release> | --build <sha> [--force] [--detach]` (docs/design/dev-deploy.md). The command starts a
// transient systemd unit that runs the same command as the worker, so the run survives the SSH session; without `--detach` it
// follows the unit's log and exits with the update's result. The worker queues behind any running update, does nothing when the
// host already runs the target, runs `runUpgrade`, and prints the phase timings.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CORE_NAME, type CoreManifest, type UpdaterState, isDev, phaseSeconds, runningOf, settled } from "./decide.ts";
import { DEV_IMAGES, buildDev, forward } from "./dev-build.ts";
import { Refused } from "./manifest.ts";
import { Restart, archKey, runUpgrade, type Host } from "./run.ts";
import { Busy, withLock, type StateStore } from "./state.ts";
import { exec } from "./host.ts";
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
export async function launch(args: string[]): Promise<number> {
  const unit = `aidenhq-update-${Date.now()}`;
  const rest = args.filter((a) => a !== "--detach");
  const start = ["systemd-run", `--unit=${unit}`, "--collect", "--quiet", `--setenv=${WORKER}=1`, `--description=aidenhq-updater update ${rest.join(" ")}`];
  const worker = [process.execPath, "update", ...rest];
  if (args.includes("--detach")) {
    const r = await exec([...start, ...worker]);
    if (r.code !== 0) throw new Error(`starting ${unit} failed: ${(r.err || r.out).trim().slice(0, 300)}`);
    console.log(`started ${unit}: follow it with \`journalctl -fu ${unit}\`; \`aidenhq-updater status\` shows the update`);
    return 0;
  }
  console.log(`running in ${unit} (it carries on if this session ends: \`journalctl -fu ${unit}\` follows it again)`);
  const log = Bun.spawn(["journalctl", "-f", "-o", "cat", "-n", "all", "-u", unit], { stdout: "inherit", stderr: "inherit" });
  const run = Bun.spawn([...start, "--wait", ...worker], { stdout: "inherit", stderr: "inherit" });
  const code = await run.exited;
  // The journal delivers the unit's last lines a moment after it ends.
  await Bun.sleep(1_000);
  log.kill();
  return code;
}

export type WorkerDeps = {
  store: StateStore;
  dir: string;
  host: Host;
  /** A published release, verified end to end (it may replace the updater for a newer format first). */
  verified(release: string): Promise<{ manifest: CoreManifest; sha256: string }>;
  build(sha: string, running: CoreManifest): Promise<{ manifest: CoreManifest; sha256: string }>;
  /** The forward-only check against the product's history (dev-build.ts `forward`). */
  forward(running: CoreManifest | null, target: CoreManifest): Promise<void>;
  /** After the updater replaced its binary: the service restarts and carries the run on. */
  restartService(): Promise<void>;
  pollMs?: number;
};

export function workerDeps(w: ReturnType<typeof wire>): WorkerDeps {
  return {
    store: w.store,
    dir: w.dir,
    host: w.host,
    verified: (release) => w.verified(release, true),
    build: async (sha, running) => {
      const built = await buildDev({
        run: exec,
        stream: (argv, cwd) => Bun.spawn(argv, { cwd, stdout: "inherit", stderr: "inherit" }).exited,
        get: fetch,
        dir: join(w.paths.data, "dev-builds"),
        selfDigest: () => w.host.selfDigest(),
        arch: archKey(),
        disk: () => w.host.disk(),
        say: (l) => console.log(l),
        images: DEV_IMAGES,
      }, sha, running);
      await w.host.capBuildCache().catch((e: unknown) => console.log(`capping the build cache failed: ${e instanceof Error ? e.message : String(e)}`));
      return built;
    },
    forward: (running, target) => forward(fetch, running, target),
    restartService: async () => void (await exec(["systemctl", "restart", "aidenhq-updater.service"])),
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
      await Bun.sleep(d.pollMs ?? QUEUE_POLL_MS);
    }
  }
}

const good = (s: UpdaterState | null): s is UpdaterState => s?.phase === "good" && s.settled;

/** What the request means against the running release: nothing to do, a re-run of the running manifest, or a fresh run. */
function decide(s: UpdaterState | null, req: UpdateRequest): { noop: string } | { rerun: CoreManifest } | null {
  const running = s ? runningOf(s) : null;
  if (!running) return null;
  const same = req.build ? running.kernel === req.sha : running.release === req.release;
  if (!same) return null;
  if (!req.force) return good(s) ? { noop: `${running.release} already runs ${req.build ? req.sha.slice(0, 12) : "here"}: nothing to do (--force re-runs it)` } : null;
  // A release's own commit is re-run as that release, so its reopen record always names a release this host has opened.
  if (req.build && !isDev(running.release)) throw new Refused(`${req.sha.slice(0, 12)} is ${running.release}'s commit: re-run it with \`aidenhq-updater update ${running.release} --force\``);
  return req.build ? { rerun: running } : null;
}

/** Every phase's seconds and the result, the result last (a caller reads the final line). */
function report(s: UpdaterState): number {
  const t = phaseSeconds(s, s.at);
  const phases = Object.entries(t).filter(([k]) => k !== "total" && k !== "dark").map(([k, v]) => `${k} ${v} s`);
  console.log(`phase timings: ${phases.join(", ")}; total ${t.total ?? 0} s${t.dark !== undefined ? `, board dark ${t.dark} s` : ""}`);
  console.log(`${s.to.release}: ${s.phase}${s.why ? ` (${s.why})` : ""}`);
  return s.phase === "good" ? 0 : 1;
}

/** The unit's work: build (a dev build, outside the lock), then queue, decide, run and report. */
export async function updateWorker(d: WorkerDeps, req: UpdateRequest): Promise<number> {
  let built: { manifest: CoreManifest; sha256: string } | null = null;
  if (req.build) {
    const s = await d.store.read();
    const running = s ? runningOf(s) : null;
    if (!running) throw new Refused("no release is installed here: install one first");
    // Nothing to build for a no-op or a re-run; the decision is taken again under the lock.
    if (!decide(s, req)) built = await d.build(req.sha, running);
  }
  let attempt = "";
  let target = "";
  try {
    const end = await queued(d, async (s) => {
      const what = decide(s, req);
      if (what && "noop" in what) return what.noop;
      const running = s ? runningOf(s) : null;
      const next = what ? { manifest: what.rerun, sha256: createHash("sha256").update(JSON.stringify(what.rerun)).digest("hex") } : req.build ? built : await d.verified(req.release);
      if (!next) throw new Refused("what runs here changed while this update was built: run the command again");
      target = next.manifest.release;
      // Another update may have run while this one waited or built: the target must still contain what runs now.
      if (running && !what && (isDev(running.release) || isDev(target))) await d.forward(running, next.manifest);
      attempt = new Date().toISOString();
      // `--force` on a release re-runs the running one (after `restore-dump` stopped it, it has no newer version to update to).
      return runUpgrade(d.host, d.store, next.manifest, { origin: "cli", manifestSha256: next.sha256, force: what !== null || (!req.build && req.force) });
    });
    if (typeof end === "string") {
      console.log(end);
      return 0;
    }
    return report(end);
  } catch (e) {
    if (!(e instanceof Restart)) throw e;
    // The new binary is on disk and the run is recorded: the service restarts and carries it on; this unit waits for its end.
    await d.restartService();
    console.log("the updater replaced itself; its service carries the update on");
    for (;;) {
      await Bun.sleep(d.pollMs ?? QUEUE_POLL_MS);
      const s = await d.store.read();
      if (!s || s.to.release !== target || s.attempt < attempt) continue;
      if (settled(s)) return report(s);
    }
  }
}
