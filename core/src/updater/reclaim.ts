// The periodic Docker reclaim the cutover's retirement of `prune-docker.service`/`.timer` left missing (legacy
// ops/prune-docker.sh): one-off containers stopped over a day and images unused for 48 h, every four hours beside the build
// cache cap, and with no age window while the disk alert's condition holds. Volumes are never pruned and nothing is forced:
// `docker rm` takes no `-f` and no `-v`. A step that fails is logged with its cause and never stops the others.
import { z } from "zod";
import { errText } from "../kinds/index.ts";
import type { Result } from "./host.ts";
import { pruneUnusedImages } from "./images.ts";

type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

/** Containers older than this, stopped, and outside every owner's labels go. */
export const ONEOFF_LABEL = "aidenhq.oneoff=1";
export const ONEOFF_STOPPED_MS = 24 * 60 * 60_000;
/** How long one sweep may take in all: the health loop holds its 4 h slot, not the updater lock. */
const SWEEP_MS = 5 * 60_000;
// `label!=aidenhq.keep` keeps every image carrying the label whatever its value: the computer image's `=true` and an app
// build's `=1` are both a rollback target (legacy's `label!=aidenhq.keep=true` missed the latter).
const IMAGE_PRUNE_ARGS = ["image", "prune", "-af", "--filter", "until=48h", "--filter", "label!=aidenhq.keep"] as const;

export const ReclaimState = z.object({
  last_run: z.number().int(),
  last_success: z.number().int().nullable(),
  removed_containers: z.number().int().nonnegative(),
  removed_images: z.number().int().nonnegative(),
  reclaimed_bytes: z.number().nonnegative().nullable(),
});
export type ReclaimState = z.infer<typeof ReclaimState>;

/** `reclaim.json`: what the last run did, for the reclaim textfile `host-metrics.ts` republishes every 30 s. */
export function readReclaim(text: string | null): ReclaimState | null {
  if (!text) return null;
  try {
    return ReclaimState.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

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

/** Everything `docker system df` reports, in bytes, or null when a row cannot be read (unknown, never a guess). */
async function diskBytes(run: Run): Promise<number | null> {
  const r = await run(["docker", "system", "df", "--format", "{{json .}}"], { timeoutMs: 60_000 });
  if (r.code !== 0) return null;
  let total = 0;
  for (const line of r.out.split("\n").filter(Boolean)) {
    const row = Bytes.safeParse(JSON.parse(line));
    const size = row.success ? sizeBytes(row.data.Size) : null;
    if (size === null) return null;
    total += size;
  }
  return total;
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

export type ReclaimDeps = {
  run: Run;
  /** Milliseconds since the epoch. */
  now(): number;
  /** The disk alert's condition holds: remove stopped one-offs and unused images with no age window. */
  tight?: boolean;
  /** The digests the current and previous release manifests name: the tight sweep keeps them as it keeps `aidenhq.keep`.
   * Absent or empty when they could not be read, and then no image is removed. */
  keep?: string[];
};

export type ReclaimOutcome = ReclaimState & { problems: string[] };

const log = (e: unknown) => console.error("updater: reclaiming Docker failed:", errText(e));
/** Whether Docker still lists `id`: a container that vanished between a read and its removal is not a failure. */
const listed = async (run: Run, id: string): Promise<boolean | null> => {
  const r = await run(["docker", "ps", "-aq"], { timeoutMs: 60_000 });
  return r.code === 0 ? r.out.split("\n").map((l) => l.trim()).includes(id) : null;
};

/**
 * The reclaim's own steps: one-off containers, then images unused for 48 h. With `tight` (the disk alert's condition holds)
 * both go regardless of age, the images through the same manifest-aware sweep `host.prune` runs so the current and previous
 * releases stay. The build cache stays `host.capBuildCache`'s, run by the health loop in the same slot. Never throws: each
 * step's failure is a problem and the others still run.
 */
export async function reclaimDocker(d: ReclaimDeps): Promise<ReclaimOutcome> {
  const started = d.now();
  const minStopped = d.tight ? 0 : ONEOFF_STOPPED_MS;
  const problems: string[] = [];
  const before = await diskBytes(d.run).catch(() => null);
  let removed = 0;
  let images = 0;
  let ok = true;

  const fail = (what: string, e: unknown) => {
    ok = false;
    problems.push(`${what}: ${errText(e)}`);
    log(`${what}: ${errText(e)}`);
  };

  let ids: string[] = [];
  try {
    const r = await d.run(["docker", "ps", "-aq", "--filter", `label=${ONEOFF_LABEL}`], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300) || `docker ps exited ${r.code}`);
    ids = r.out.split("\n").map((l) => l.trim()).filter(Boolean);
  } catch (e) {
    fail("listing the one-off containers", e);
  }

  for (const id of ids) {
    if (d.now() - started >= SWEEP_MS) {
      fail("removing the one-off containers", new Error("the sweep ran out of time"));
      break;
    }
    const read = async (): Promise<Inspected | null | "gone"> => {
      const r = await d.run(["docker", "inspect", "-f", INSPECT_FORMAT, id], { timeoutMs: 60_000 });
      if (r.code === 0) return inspected(r.out);
      return (await listed(d.run, id)) === false ? "gone" : null;
    };
    try {
      const first = await read();
      if (first === "gone") continue;
      if (first === null) {
        // An unreadable state is a problem; the container stays.
        fail(`inspecting container ${id}`, new Error("its state could not be read"));
        continue;
      }
      const stopped = stoppedFor(first, d.now());
      if (stopped === null || stopped < minStopped) continue;
      // Read again just before the removal: a one-off restarted since the last look is kept.
      const again = await read();
      if (again === "gone") continue;
      if (again === null) {
        fail(`inspecting container ${id}`, new Error("its state could not be read before removing it"));
        continue;
      }
      const since = stoppedFor(again, d.now());
      if (since === null || since < minStopped) continue;
      const r = await d.run(["docker", "rm", id], { timeoutMs: 60_000 });
      // A container that went away by itself counts as removed; one that refused to go is a problem.
      if (r.code === 0) removed += 1;
      else {
        const still = await listed(d.run, id);
        if (still === false) removed += 1;
        else fail(`removing container ${id}`, new Error((r.err || r.out).trim().slice(0, 300) || `docker rm exited ${r.code}`));
      }
    } catch (e) {
      fail(`removing container ${id}`, e);
    }
  }

  try {
    if (d.tight) {
      // A manifest that could not be read is not permission to remove the rollback images: keep every image and say so.
      if (!d.keep?.length) throw new Error("the release images could not be read, so every image was kept");
      const out = await pruneUnusedImages(d.run, new Set(d.keep));
      if (out.listing) throw new Error((out.listing.err || out.listing.out).trim().slice(0, 300) || `docker image ls exited ${out.listing.code}`);
      images = out.removed;
    } else {
      const r = await d.run(["timeout", "-k", "30s", "10m", "docker", ...IMAGE_PRUNE_ARGS], { timeoutMs: 10 * 60_000 + 30_000 });
      if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(0, 300) || `docker image prune exited ${r.code}`);
      images = r.out.split("\n").filter((l) => /^\s*deleted:\s+\S+/.test(l)).length;
    }
  } catch (e) {
    fail(d.tight ? "pruning the unused images" : "pruning the images unused for 48 h", e);
  }

  const after = await diskBytes(d.run).catch(() => null);
  const bytes = before !== null && after !== null ? Math.max(0, before - after) : null;
  const at = Math.floor(d.now() / 1000);
  return { last_run: at, last_success: ok ? at : null, removed_containers: removed, removed_images: images, reclaimed_bytes: bytes, problems };
}

/** `reclaim.prom`: the last run, its last success, and what it removed. Unknown values are omitted, never written as zero. */
export function renderReclaim(state: ReclaimState | null): string {
  const lines = [
    "# HELP aidenhq_docker_reclaim_ok 1 when the last reclaim finished every step.",
    "# TYPE aidenhq_docker_reclaim_ok gauge",
    "# HELP aidenhq_docker_reclaim_last_run_timestamp_seconds When the Docker reclaim last ran.",
    "# TYPE aidenhq_docker_reclaim_last_run_timestamp_seconds gauge",
    "# HELP aidenhq_docker_reclaim_last_success_timestamp_seconds When the Docker reclaim last finished every step.",
    "# TYPE aidenhq_docker_reclaim_last_success_timestamp_seconds gauge",
    "# HELP aidenhq_docker_reclaim_removed_containers One-off containers the last run removed.",
    "# TYPE aidenhq_docker_reclaim_removed_containers gauge",
    "# HELP aidenhq_docker_reclaim_removed_images Images the last run pruned.",
    "# TYPE aidenhq_docker_reclaim_removed_images gauge",
    "# HELP aidenhq_docker_reclaim_reclaimed_bytes Disk the last run freed (docker system df before and after).",
    "# TYPE aidenhq_docker_reclaim_reclaimed_bytes gauge",
  ];
  if (!state) return `${lines.join("\n")}\naidenhq_docker_reclaim_ok 0\n`;
  lines.push(`aidenhq_docker_reclaim_ok ${state.last_success !== null && state.last_success === state.last_run ? 1 : 0}`);
  lines.push(`aidenhq_docker_reclaim_last_run_timestamp_seconds ${state.last_run}`);
  if (state.last_success !== null) lines.push(`aidenhq_docker_reclaim_last_success_timestamp_seconds ${state.last_success}`);
  lines.push(`aidenhq_docker_reclaim_removed_containers ${state.removed_containers}`);
  lines.push(`aidenhq_docker_reclaim_removed_images ${state.removed_images}`);
  if (state.reclaimed_bytes !== null) lines.push(`aidenhq_docker_reclaim_reclaimed_bytes ${state.reclaimed_bytes}`);
  return `${lines.join("\n")}\n`;
}
