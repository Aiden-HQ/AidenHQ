// The host metrics the monitoring module's rules and dashboards join on (legacy's ops/host-metrics.sh, a user timer every 30 s), as
// node-exporter textfiles: `units.prom` (systemd units), `containers.prom` (every container on the host, its running state, restart
// count and health, and the cgroup id cAdvisor names it by), `docker.prom` (Docker's disk breakdown and the build-cache prune) and
// `reclaim.prom` (the Docker reclaim's last run and its counts). Only the updater holds the host's Docker and systemd, so it writes
// them into the monitoring module's textfile volume (the one node-exporter mounts read-only) on its own 30 s loop, taking no lock.
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PROJECT } from "./compose.ts";
import type { BuildCachePrune, Result } from "./host.ts";
import { errText } from "../kinds/index.ts";
import { moduleVolume } from "./module-services.ts";
import { renderReclaim, type ReclaimState } from "./reclaim.ts";

/** The docker volume node-exporter's `textfile` volume is (the release's `foreign.monitoring.services.node-exporter.volumes`; a test keeps them equal). */
export const TEXTFILE_VOLUME = `${PROJECT}_${moduleVolume("monitoring", "textfile")}`;
export const HOST_METRICS_MS = 30_000;

type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

// Label values come from systemd and Docker names: keep [A-Za-z0-9_.@:/ -] only, so none can break out of its quotes.
const clean = (s: string) => s.replace(/[^A-Za-z0-9_.@:/ -]/g, "_");

/** The unit lines of `systemctl list-units --all --plain --no-legend`: the name and its active state. */
function unitRows(out: string): { unit: string; active: string }[] {
  return out.split("\n").flatMap((line) => {
    const [unit, , active] = line.trim().split(/\s+/);
    return unit && active ? [{ unit: clean(unit), active }] : [];
  });
}

/** `units.prom`: AidenHQ's systemd units (the host's own, the updater runs as root), active and failed, and the enabled ones (declared). */
export function renderUnits(listed: string, enabled: string): string {
  const lines = [
    "# HELP aidenhq_unit_active 1 when the AidenHQ systemd unit is active.",
    "# TYPE aidenhq_unit_active gauge",
    "# HELP aidenhq_unit_failed 1 when the AidenHQ systemd unit has failed.",
    "# TYPE aidenhq_unit_failed gauge",
    "# HELP aidenhq_unit_declared 1 while systemd has the AidenHQ unit enabled (declared): the set an apply keeps running.",
    "# TYPE aidenhq_unit_declared gauge",
  ];
  for (const { unit, active } of unitRows(listed)) {
    lines.push(`aidenhq_unit_active{scope="system",unit="${unit}"} ${active === "active" ? 1 : 0}`);
    lines.push(`aidenhq_unit_failed{scope="system",unit="${unit}"} ${active === "failed" ? 1 : 0}`);
  }
  // A template (`name@.service`) is no unit an apply keeps running.
  const declared = new Set(enabled.split("\n").map((l) => l.trim().split(/\s+/)[0] ?? "").filter((u) => u && !u.includes("@.")).map(clean));
  for (const unit of [...declared].sort()) lines.push(`aidenhq_unit_declared{scope="system",unit="${unit}"} 1`);
  return `${lines.join("\n")}\n`;
}

const Inspect = z.array(
  z.object({
    Id: z.string(),
    Name: z.string(),
    RestartCount: z.number(),
    State: z.object({ Running: z.boolean(), Health: z.object({ Status: z.string() }).nullish() }).loose(),
    Config: z.object({ Image: z.string(), Labels: z.record(z.string(), z.string()).nullish() }).loose(),
  }).loose(),
);

/**
 * `containers.prom`: every container on the host, whatever started it. A compose service carries its project and service; an app is the
 * launcher's `aidenhq.kind=app` box, whose sandbox id (`app-<name>`) is its project; anything else only a name (`-`). A filter narrower than
 * the host drops a live container from every join cAdvisor's per-cgroup numbers take their names through. A stopped one keeps its 0
 * when it is a compose service or an app (a down service reads as down, not as missing); the finished one-offs the updater and the launcher
 * run (`docker run --rm`) have no identity worth a series, and the security scan's syft runs for a whole batch and is no part of the fleet.
 */
export function renderContainers(inspected: unknown): string {
  const rows = Inspect.parse(inspected);
  const lines = [
    "# HELP aidenhq_container_running 1 when the compose container is running.",
    "# TYPE aidenhq_container_running gauge",
    "# HELP aidenhq_container_restarts Docker's restart count for the container (its restart policy at work).",
    "# TYPE aidenhq_container_restarts gauge",
    "# HELP aidenhq_container_unhealthy 1 when the container's healthcheck reports unhealthy.",
    "# TYPE aidenhq_container_unhealthy gauge",
  ];
  for (const r of rows) {
    const labels = r.Config.Labels ?? {};
    const sandbox = labels["aidenhq.sandbox"] ?? "";
    const isApp = labels["aidenhq.kind"] === "app" && sandbox !== "";
    const composeProject = labels["com.docker.compose.project"] ?? "";
    const project = composeProject || (isApp ? sandbox : "-");
    if (r.Config.Image.includes("anchore/syft")) continue;
    if (!r.State.Running && project === "-") continue;
    const l = `id="/system.slice/docker-${clean(r.Id)}.scope",project="${clean(project)}",service="${clean(labels["com.docker.compose.service"] ?? "-")}",name="${clean(r.Name.replace(/^\//, ""))}"`;
    lines.push(`aidenhq_container_running{${l}} ${r.State.Running ? 1 : 0}`);
    lines.push(`aidenhq_container_restarts{${l}} ${r.RestartCount}`);
    lines.push(`aidenhq_container_unhealthy{${l}} ${r.State.Health?.Status === "unhealthy" ? 1 : 0}`);
  }
  return `${lines.join("\n")}\n`;
}

const DOCKER_DF_CACHE_MS = 5 * 60_000;
const DOCKER_DF_TIMEOUT_MS = 10_000;
const DOCKER_GAUGES = [
  ["images", "Docker images"],
  ["containers", "Docker containers' writable layers"],
  ["build_cache", "the Docker build cache"],
  ["volumes", "local Docker volumes"],
] as const;
const DOCKER_TYPE: Record<string, string> = { Images: "images", Containers: "containers", "Build Cache": "build_cache", "Local Volumes": "volumes" };
const BYTE_UNITS: Record<string, number> = { "": 1, B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 };

const DfRow = z.object({ Type: z.string(), Size: z.string(), Reclaimable: z.string().optional() }).loose();
type DfRow = z.infer<typeof DfRow>;

/** The last successful `docker system df` read and when it was taken (ms), kept across rounds so the 30 s loop does not walk Docker. */
export type DockerDfCache = Partial<{ at: number; rows: DfRow[] }>;

/** Docker's size text (`23.7GB (94%)`) in bytes, or null when it cannot be read; an unknown unit is never guessed. */
function sizeBytes(text: string): number | null {
  const parts = /^([0-9]+(?:\.[0-9]+)?)([a-zA-Z]*)/.exec(text.trim());
  if (!parts) return null;
  const unit = parts[2] ?? "";
  if (!Object.hasOwn(BYTE_UNITS, unit)) return null;
  const scale = BYTE_UNITS[unit];
  return scale === undefined ? null : Math.round(Number(parts[1]) * scale);
}

/** The size and reclaimable series the `docker system df` rows carry, in legacy's names; an unknown type or unreadable size is skipped. */
function dockerGauges(rows: DfRow[]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    const gauge = Object.hasOwn(DOCKER_TYPE, row.Type) ? DOCKER_TYPE[row.Type] : undefined;
    if (gauge === undefined) continue;
    const size = sizeBytes(row.Size);
    if (size === null) continue;
    lines.push(`aidenhq_docker_${gauge}_size_bytes ${size}`);
    const reclaimable = row.Reclaimable === undefined ? null : sizeBytes(row.Reclaimable);
    if (reclaimable !== null) lines.push(`aidenhq_docker_${gauge}_reclaimable_bytes ${reclaimable}`);
  }
  return lines;
}

/** `docker.prom`: the Docker disk breakdown (`collect_ok` says whether it is known) and the build-cache prune's last run and success. */
function renderDocker(sizes: string[], ok: boolean, prune: BuildCachePrune | null): string {
  const lines = [
    "# HELP aidenhq_docker_collect_ok 1 when the sizes come from a docker system df read inside the cache window (5 min); 0 when the read failed or timed out, in which case no size is reported at all (unknown, not zero).",
    "# TYPE aidenhq_docker_collect_ok gauge",
    `aidenhq_docker_collect_ok ${ok ? 1 : 0}`,
  ];
  if (ok) {
    for (const [gauge, what] of DOCKER_GAUGES) {
      lines.push(`# HELP aidenhq_docker_${gauge}_size_bytes Disk used by ${what} (docker system df).`);
      lines.push(`# TYPE aidenhq_docker_${gauge}_size_bytes gauge`);
      lines.push(`# HELP aidenhq_docker_${gauge}_reclaimable_bytes Disk Docker reports reclaimable for ${what} (docker system df).`);
      lines.push(`# TYPE aidenhq_docker_${gauge}_reclaimable_bytes gauge`);
    }
    lines.push(...sizes);
  }
  if (prune) {
    lines.push("# HELP aidenhq_docker_build_cache_prune_last_run_timestamp_seconds Unix time of the last build-cache prune attempt (the updater's only prune).");
    lines.push("# TYPE aidenhq_docker_build_cache_prune_last_run_timestamp_seconds gauge");
    lines.push(`aidenhq_docker_build_cache_prune_last_run_timestamp_seconds ${prune.last_run}`);
    if (prune.last_success !== null) {
      lines.push("# HELP aidenhq_docker_build_cache_prune_last_success_timestamp_seconds Unix time the build-cache prune last succeeded.");
      lines.push("# TYPE aidenhq_docker_build_cache_prune_last_success_timestamp_seconds gauge");
      lines.push(`aidenhq_docker_build_cache_prune_last_success_timestamp_seconds ${prune.last_success}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** The `docker system df` rows, or null when this round could not read them; a success is cached for 5 minutes, never a failure.
 *  A clock that stepped backwards re-reads too: a negative age is not inside the window. */
async function dockerDf(d: HostMetricsDeps, problems: string[]): Promise<DfRow[] | null> {
  const now = d.now?.() ?? Date.now();
  const age = d.cache.at === undefined ? Infinity : now - d.cache.at;
  if (d.cache.rows !== undefined && age >= 0 && age < DOCKER_DF_CACHE_MS) return d.cache.rows;
  const r = await d.run(["docker", "system", "df", "--format", "{{json .}}"], { timeoutMs: DOCKER_DF_TIMEOUT_MS });
  if (r.code !== 0) {
    problems.push(`docker system df: ${(r.err || r.out).trim().slice(0, 200)}`);
    return null;
  }
  const rows = r.out.split("\n").filter((line) => line.trim()).flatMap((line) => {
    try {
      const parsed = DfRow.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
  if (!rows.length) {
    problems.push("docker system df: no rows");
    return null;
  }
  d.cache.at = now;
  d.cache.rows = rows;
  return rows;
}

export type HostMetricsDeps = {
  run: Run;
  /** The folder the textfile volume is at on the host, or null when there is none (the module is off). */
  dir(): Promise<string | null>;
  /** Writes `<dir>/<name>` whole: node-exporter never reads half a file. */
  write(dir: string, name: string, text: string): void;
  /** Keeps the last `docker system df` answer in memory between rounds (wire keeps one across the 30 s loop). */
  cache: DockerDfCache;
  /** The clock the 5-minute cache window reads (tests inject one). */
  now?(): number;
  /** The build-cache prune's recorded outcome, if `capBuildCache` has run. */
  prune?(): BuildCachePrune | null;
  /** The Docker reclaim's last run (`reclaim.json`), null before it ran or when it has none. */
  reclaim?(): Promise<ReclaimState | null>;
};

/** One round: every file. A failing systemd or Docker source leaves its own file as it was (it goes stale, which `HostMetricsStale`
 *  tells); `docker.prom` is always rewritten, with `collect_ok 0` when Docker could not be read. */
export async function writeHostMetrics(d: HostMetricsDeps): Promise<string[]> {
  const dir = await d.dir();
  if (!dir) return [];
  const problems: string[] = [];
  const wrote: string[] = [];
  const units = await d.run(["systemctl", "list-units", "--all", "--plain", "--no-legend", "--no-pager", "aidenhq-*", "prune-*"], { timeoutMs: 15_000 });
  if (units.code === 0) {
    const enabled = await d.run(["systemctl", "list-unit-files", "--state=enabled", "--plain", "--no-legend", "--no-pager", "aidenhq-*", "prune-*"], { timeoutMs: 15_000 });
    d.write(dir, "units.prom", renderUnits(units.out, enabled.code === 0 ? enabled.out : ""));
    wrote.push("units.prom");
  } else problems.push(`systemctl: ${(units.err || units.out).trim().slice(0, 200)}`);
  const ids = await d.run(["docker", "ps", "-aq", "--no-trunc"], { timeoutMs: 15_000 });
  if (ids.code !== 0) problems.push(`docker ps: ${(ids.err || ids.out).trim().slice(0, 200)}`);
  else {
    const list = [...new Set(ids.out.split("\n").map((l) => l.trim()).filter(Boolean))];
    const inspected = list.length ? await d.run(["docker", "inspect", ...list], { timeoutMs: 20_000 }) : { code: 0, out: "[]", err: "" };
    // A container removed between the listing and the inspect makes docker exit 1 but still print the rest: that array is read, and only
    // when every complaint is a missing container (a daemon that went away prints `[]` too, and must not blank the snapshot).
    const gone = inspected.err.split("\n").map((l) => l.trim()).filter(Boolean).every((l) => /^Error: No such (object|container)/i.test(l));
    if (inspected.code !== 0 && !(gone && inspected.out.trimStart().startsWith("["))) problems.push(`docker inspect: ${(inspected.err || inspected.out).trim().slice(0, 200)}`);
    else {
      d.write(dir, "containers.prom", renderContainers(JSON.parse(inspected.out)));
      wrote.push("containers.prom");
    }
  }
  let rows: DfRow[] | null = null;
  try {
    rows = await dockerDf(d, problems);
  } catch (e) {
    problems.push(`docker system df: ${errText(e).slice(0, 200)}`);
  }
  const sizes = rows ? dockerGauges(rows) : [];
  if (rows && !sizes.length) problems.push("docker system df: no recognizable size rows");
  d.write(dir, "docker.prom", renderDocker(sizes, sizes.length > 0, d.prune?.() ?? null));
  wrote.push("docker.prom");
  // A reclaim that has not run yet still gets a file: `ok 0` and nothing else, so HostMetricsStale's mtime is fresh (unknown is
  // not a stale writer) and no count is invented.
  if (d.reclaim) {
    const state = await d.reclaim().catch(() => null);
    d.write(dir, "reclaim.prom", renderReclaim(state));
    wrote.push("reclaim.prom");
  }
  if (problems.length) throw new Error(`host metrics: ${problems.join("; ")}`);
  return wrote;
}

/** The textfile volume's folder on the host (`docker volume inspect`), null while the volume does not exist. */
export const textfileDir = (run: Run) => async (): Promise<string | null> => {
  const r = await run(["docker", "volume", "inspect", "-f", "{{.Mountpoint}}", TEXTFILE_VOLUME], { timeoutMs: 10_000 });
  if (r.code !== 0) {
    if (/no such volume/i.test(r.err)) return null;
    throw new Error(`reading ${TEXTFILE_VOLUME} failed (exit ${r.code}): ${r.err.trim().slice(0, 200)}`);
  }
  return r.out.trim() || null;
};

/** Temp file, then rename: a name that does not end in `.prom` is no textfile to node-exporter, and 0644 is what its user (nobody) reads. */
export function writeAtomic(dir: string, name: string, text: string): void {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  writeFileSync(tmp, text, { mode: 0o644 });
  renameSync(tmp, join(dir, name));
}

/** Runs `round` every `ms`, never two at once (a slow docker makes the next tick wait, not stack up); a failure is logged once per cause. */
export function startHostMetrics(round: () => Promise<unknown>, ms = HOST_METRICS_MS): { stop(): void } {
  let busy = false;
  let last = "";
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await round();
      last = "";
    } catch (e) {
      const text = errText(e);
      if (text !== last) console.error("updater: writing the host metrics failed:", text);
      last = text;
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), ms);
  return { stop: () => clearInterval(timer) };
}
