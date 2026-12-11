// The one disk-reclaim ladder (legacy ops/prune-docker.sh and its timer): one-off containers, unused images and the build cache,
// each step as hard as its level says (LADDER). An update's settle and the reserve prune run through `Host.prune`, the 4-hourly
// routine and the disk alert's tight sweep through the health loop. Volumes are never pruned and nothing is forced: `docker rm`
// takes no `-f` and no `-v`. A step that fails is a problem with its cause and never stops the others.
import { z } from "zod";
import { errText } from "../kinds/index.ts";
import { buildCacheCeilingGb, diskBytesAt } from "./daemon.ts";
type Result = { code: number; out: string; err: string };
import { pruneUnusedImages, type Preparing } from "./images.ts";

type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

/** Containers older than this, stopped, and outside every owner's labels go. */
export const ONEOFF_LABEL = "aidenhq.oneoff=1";
export const ONEOFF_STOPPED_MS = 24 * 60 * 60_000;
/** How long the one-off step may take in all: it runs under the updater lock. */
const SWEEP_MS = 5 * 60_000;

/**
 * One container's line from `docker inspect`: still running, when it stopped, and the labels that say someone else owns it
 * (a compose service, a computer box, or a sandbox the launcher keeps for its row).
 */
const Inspected = z.object({ running: z.boolean(), finishedAt: z.string(), compose: z.string(), computer: z.string(), sandbox: z.string() });
export type Inspected = z.infer<typeof Inspected>;

const LABEL_FORMAT = '{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "aidenhq.computer"}}|{{index .Config.Labels "aidenhq.sandbox"}}';
const INSPECT_FORMAT = `{{.State.Running}}|{{.State.FinishedAt}}|${LABEL_FORMAT}`;

/** The inspect line parsed, or null when it cannot be read (the caller keeps the container). */
export function inspected(out: string): Inspected | null {
  const [running, finishedAt = "", compose = "", computer = "", sandbox = ""] = out.trim().split("|");
  if (running !== "true" && running !== "false") return null;
  return { running: running === "true", finishedAt, compose, computer, sandbox };
}

/** How long a container has been stopped, or null when it is not a candidate: running, owned by someone else, or never started. */
export function stoppedFor(c: Inspected, now: number): number | null {
  if (c.running || c.compose !== "" || c.computer !== "" || c.sandbox !== "") return null;
  const at = Date.parse(c.finishedAt);
  // A container never started has Docker's zero time (`0001-01-01T00:00:00Z`): there is no stop to measure a day against.
  if (!Number.isFinite(at) || at <= 0 || at > now) return null;
  return now - at;
}

const Bytes = z.object({ Type: z.string(), Size: z.string() });
const BYTE_UNITS: Record<string, number> = { "": 1, B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 };

/** Docker's size text (`23.7GB (94%)`) in bytes, or null when it cannot be read: an unknown unit is never guessed. */
function sizeBytes(text: string): number | null {
  const parts = /^([0-9]+(?:\.[0-9]+)?)([a-zA-Z]*)/.exec(text.trim());
  if (!parts) return null;
  const scale = BYTE_UNITS[parts[2] ?? ""];
  return scale === undefined ? null : Math.round(Number(parts[1]) * scale);
}

// Docker's own areas in `docker system df`, by the name the disk alert gives them.
const DOCKER_AREAS: Record<string, string> = { Images: "images", "Build Cache": "build cache", "Local Volumes": "Docker volumes (agent workspaces, app data)", Containers: "containers" };

/**
 * Where the used disk goes, by product area, largest first: each folder in `folders` (`du`) and Docker's own areas, then the
 * rest of `device` as "other". An area on another filesystem is named as such and never subtracted from `used`. An area that
 * cannot be read is left out (and so counted in "other"), never guessed.
 */
export async function diskUsage(run: Run, folders: Record<string, string>, used: number, device: number): Promise<string> {
  const areas: { name: string; bytes: number; measured: boolean }[] = [];
  const deviceOf = async (path: string): Promise<number | null> => {
    const r = await run(["stat", "-c", "%d", path], { timeoutMs: 60_000 });
    const n = r.code === 0 ? Number(r.out.trim()) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  for (const [name, path] of Object.entries(folders)) {
    // Allocated bytes on this filesystem only, as the disk counts them.
    const r = await run(["du", "-sxB1", path], { timeoutMs: 60_000 });
    const n = r.code === 0 ? Number(/^\d+/.exec(r.out)?.[0]) : NaN;
    if (!Number.isFinite(n)) continue;
    const measured = (await deviceOf(path)) === device;
    areas.push({ name: measured ? name : `${name} (another filesystem)`, bytes: n, measured });
  }
  const root = await run(["docker", "info", "--format", "{{.DockerRootDir}}"], { timeoutMs: 60_000 });
  const dockerRoot = root.code === 0 ? await deviceOf(root.out.trim()) : null;
  // The containerd image store (`overlayfs`) keeps images, snapshots and containers in its own root, apart from the volumes
  // in DockerRootDir: subtract an area only when its own store is on the measured filesystem.
  const driver = await run(["docker", "info", "--format", "{{.Driver}}"], { timeoutMs: 60_000 });
  const containerd = await deviceOf("/var/lib/containerd");
  const containerdStore = driver.code === 0 && driver.out.trim() === "overlayfs";
  const imagesMeasured = (containerdStore ? containerd : dockerRoot) === device;
  const volumesMeasured = dockerRoot === device;
  const df = await run(["docker", "system", "df", "--format", "{{json .}}"], { timeoutMs: 60_000 });
  for (const line of df.code === 0 ? df.out.split("\n").filter(Boolean) : []) {
    const row = Bytes.safeParse(JSON.parse(line));
    const name = row.success ? DOCKER_AREAS[row.data.Type] : undefined;
    const size = row.success ? sizeBytes(row.data.Size) : null;
    if (!name || size === null) continue;
    const measured = name === "Docker volumes (agent workspaces, app data)" ? volumesMeasured : imagesMeasured;
    areas.push({ name: measured ? name : `${name} (another filesystem)`, bytes: size, measured });
  }
  const measured = areas.reduce((a, x) => a + (x.measured ? x.bytes : 0), 0);
  areas.push({ name: "other", bytes: Math.max(0, used - measured), measured: true });
  const gb = (n: number) => `${(n / 1e9).toFixed(n < 10e9 ? 1 : 0)} GB`;
  return areas.sort((a, b) => b.bytes - a.bytes).map((a) => `${a.name} ${gb(a.bytes)}`).join(", ");
}

const HOUR = 60 * 60_000;
export type Level = "settle" | "reserve" | "routine" | "tight";
/** One rung: one-offs stopped at least `oneoffAgeMs` go (null: the step does not run), unused images older than `imageAgeMs`
 * (images.ts keeps the releases' and `aidenhq.keep` ones whatever their age, and every image younger than its FRESH_MS), and the
 * build cache: untouched, aged a week then cut to its ceiling, or every unused record. */
type Rung = { oneoffAgeMs: number | null; imageAgeMs: number; cache: "none" | "ceiling" | "all" };
const LADDER: Record<Level, Rung> = {
  // An update's settle: images only, the health loop caps the cache on its own schedule.
  settle: { oneoffAgeMs: null, imageAgeMs: 0, cache: "none" },
  // Free disk below the reserve an update needs.
  reserve: { oneoffAgeMs: null, imageAgeMs: 0, cache: "ceiling" },
  // Every four hours, as legacy's prune-docker.timer.
  routine: { oneoffAgeMs: ONEOFF_STOPPED_MS, imageAgeMs: 48 * HOUR, cache: "ceiling" },
  // The disk alert's condition held for its 15 minutes: no age window at all.
  tight: { oneoffAgeMs: 0, imageAgeMs: 0, cache: "all" },
};

export type ReclaimDeps = {
  run: Run;
  /** Milliseconds since the epoch. */
  now(): number;
  /** The digests the current and previous release manifests name. Absent or empty when they could not be read, and then no image
   * is removed: a manifest that cannot be read is not permission to remove the rollback images. */
  keep?: string[];
  /** The launcher's in-flight preparations: no image is removed while one exists (it has no container yet). */
  preparing?: Preparing;
};

export type ReclaimOutcome = { removedContainers: number; removedImages: number; problems: string[] };

/** Whether Docker still lists `id`: a container that vanished between a read and its removal is not a failure. */
const listed = async (run: Run, id: string): Promise<boolean | null> => {
  const r = await run(["docker", "ps", "-aq"], { timeoutMs: 60_000 });
  return r.code === 0 ? r.out.split("\n").map((l) => l.trim()).includes(id) : null;
};
const why = (r: Result, what: string) => (r.err || r.out).trim().slice(0, 300) || `${what} exited ${r.code}`;

/** The one-off step: stopped one-offs at least `minStopped` old that nobody else owns go, each read twice so one restarted
 * between the reads stays. */
async function oneoffs(d: ReclaimDeps, minStopped: number, problems: string[]): Promise<number> {
  const started = d.now();
  const r = await d.run(["docker", "ps", "-aq", "--filter", `label=${ONEOFF_LABEL}`], { timeoutMs: 60_000 });
  if (r.code !== 0) {
    problems.push(`listing the one-off containers: ${why(r, "docker ps")}`);
    return 0;
  }
  let removed = 0;
  const read = async (id: string): Promise<Inspected | null | "gone"> => {
    const x = await d.run(["docker", "inspect", "-f", INSPECT_FORMAT, id], { timeoutMs: 60_000 });
    if (x.code === 0) return inspected(x.out);
    return (await listed(d.run, id)) === false ? "gone" : null;
  };
  for (const id of r.out.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (d.now() - started >= SWEEP_MS) {
      problems.push("removing the one-off containers: the sweep ran out of time");
      break;
    }
    try {
      const first = await read(id);
      if (first === "gone") continue;
      // An unreadable state is a problem; the container stays.
      if (first === null) {
        problems.push(`inspecting container ${id}: its state could not be read`);
        continue;
      }
      const stopped = stoppedFor(first, d.now());
      if (stopped === null || stopped < minStopped) continue;
      // Read again just before the removal: a one-off restarted since the last look is kept.
      const again = await read(id);
      if (again === "gone") continue;
      if (again === null) {
        problems.push(`inspecting container ${id}: its state could not be read before removing it`);
        continue;
      }
      const since = stoppedFor(again, d.now());
      if (since === null || since < minStopped) continue;
      const rm = await d.run(["docker", "rm", id], { timeoutMs: 60_000 });
      // A container that went away by itself counts as removed; one that refused to go is a problem.
      if (rm.code === 0 || (await listed(d.run, id)) === false) removed += 1;
      else problems.push(`removing container ${id}: ${why(rm, "docker rm")}`);
    } catch (e) {
      problems.push(`removing container ${id}: ${errText(e)}`);
    }
  }
  return removed;
}

/** The host daemon's build cache (app images build there, core/launcher/appbuild.ts): `ceiling` removes what no build used for 7
 * days, then cuts the cache to its ceiling (daemon.ts buildCacheCeilingGb); `all` removes every unused record. Bounded as legacy's
 * (`timeout -k`): `timeout` kills its whole process group, the buildx plugin docker hands the prune to included, so a daemon that
 * stops answering never holds the updater's lock. */
export async function pruneBuildCache(run: Run, cache: "ceiling" | "all"): Promise<string[]> {
  const prune = (...a: string[]) => run(["timeout", "-k", "30s", "15m", "docker", "builder", "prune", "-af", ...a]);
  if (cache === "all") {
    const all = await prune();
    return all.code === 0 ? [] : [`pruning the build cache failed (${all.code}): ${all.err.trim().slice(0, 300)}`];
  }
  const aged = await prune("--filter", "until=168h");
  const root = await run(["docker", "info", "-f", "{{.DockerRootDir}}"], { timeoutMs: 15_000 });
  const gb = buildCacheCeilingGb(root.code === 0 && root.out.trim() ? diskBytesAt(root.out.trim()) : undefined);
  // `--max-used-space` is the current flag; an older daemon knows only `--keep-storage`.
  let capped = await prune("--max-used-space", `${gb}GB`);
  if (capped.code !== 0) capped = await prune("--keep-storage", `${gb}GB`);
  return ([["the week's unused build cache", aged], ["the build cache over its ceiling", capped]] as const).flatMap(([what, r]) => (r.code === 0 ? [] : [`pruning ${what} failed (${r.code}): ${r.err.trim().slice(0, 300)}`]));
}

/** One rung of the ladder: one-offs, then images, then the build cache. Never throws: each step's failure is a problem with its
 * cause, and the other steps still run. The caller holds the updater lock (an upgrade's freshly pulled image is in no container yet). */
export async function reclaim(level: Level, d: ReclaimDeps): Promise<ReclaimOutcome> {
  const rung = LADDER[level];
  const problems: string[] = [];
  const step = async <T>(what: string, fn: () => Promise<T>, none: T): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      problems.push(`${what}: ${errText(e)}`);
      return none;
    }
  };
  const removedContainers = rung.oneoffAgeMs === null ? 0 : await step("removing the one-off containers", () => oneoffs(d, rung.oneoffAgeMs ?? 0, problems), 0);
  const removedImages = await step("pruning the images", async () => {
    if (!d.keep?.length) throw new Error("the release images could not be read, so every image was kept");
    const out = await pruneUnusedImages(d.run, new Set(d.keep), { minAgeMs: rung.imageAgeMs, now: d.now(), ...(d.preparing ? { preparing: d.preparing } : {}) });
    if (out.listing) problems.push(`listing images: ${why(out.listing, "docker image ls")}`);
    problems.push(...out.problems);
    return out.removed;
  }, 0);
  if (rung.cache !== "none") {
    const cache = rung.cache;
    problems.push(...(await step("pruning the build cache", () => pruneBuildCache(d.run, cache), [])));
  }
  return { removedContainers, removedImages, problems };
}
