// The host metrics the monitoring module's rules and dashboards join on (legacy's ops/host-metrics.sh, a user timer every 30 s), as
// node-exporter textfiles: `units.prom` (systemd units), `containers.prom` (every container on the host, its running state, restart
// count and health, and the cgroup id cAdvisor names it by) and `reclaim.prom` (the Docker reclaim's last run and its counts). Only
// the updater holds the host's Docker and systemd, so it writes them into the monitoring module's textfile volume (the one
// node-exporter mounts read-only) on its own 30 s loop, taking no lock.
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PROJECT } from "./compose.ts";
import type { Result } from "./host.ts";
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

export type HostMetricsDeps = {
  run: Run;
  /** The folder the textfile volume is at on the host, or null when there is none (the module is off). */
  dir(): Promise<string | null>;
  /** Writes `<dir>/<name>` whole: node-exporter never reads half a file. */
  write(dir: string, name: string, text: string): void;
  /** The Docker reclaim's last run (`reclaim.json`), null before it ran or when it has none. */
  reclaim?(): Promise<ReclaimState | null>;
};

/** One round: both files. A source that fails leaves its file as it was (it goes stale, which `HostMetricsStale` tells), never an empty one. */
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
