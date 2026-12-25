// The host metrics the monitoring module's rules and dashboards join on (refreshed every 30 s), as
// node-exporter textfiles: `units.prom` (systemd units), `containers.prom` (every container on the host, its running state, restart
// count and health, and the cgroup id cAdvisor names it by) and `docker.prom` (whether the Docker daemon answered). Only the
// updater holds the host's Docker and systemd, so it writes them into the monitoring module's textfile volume (the one node-exporter
// mounts read-only) on its own 30 s job, taking no lock.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ContainerRole } from "../kinds/telemetry.ts";
import { PROJECT, RESERVED } from "./compose.ts";
import { writeWhole, type Result } from "./host.ts";
import { moduleVolume } from "./module-services.ts";
import { maskLogText } from "./log-mask.ts";

/** The docker volume node-exporter's `textfile` volume is (the release's `foreign.monitoring.services.node-exporter.volumes`; a test keeps them equal). */
const TEXTFILE_VOLUME = `${PROJECT}_${moduleVolume("monitoring", "textfile")}`;
export const HOST_METRICS_MS = 30_000;
/** Textfiles a past release wrote and this one no longer does: removed by name, or node-exporter keeps serving the last copy and
 *  `HostMetricsStale` fires forever. Never "every name this round did not write": a failed source keeps its file on purpose, and the
 *  kernel writes its own files in the same folder. */
const RETIRED_TEXTFILES: readonly string[] = ["reclaim.prom", "http.prom", "secrets.prom"];

/** The units the updater installs on the host: itself, the daily kernel-updates run with its timer, and a migrated install's apps node. */
const UNITS = ["aidenhq-updater.service", "aidenhq-kernel-updates.service", "aidenhq-kernel-updates.timer"];

type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

// Label values come from systemd and Docker names: keep [A-Za-z0-9_.@:/ -] only, so none can break out of its quotes.
const clean = (s: string) => s.replace(/[^A-Za-z0-9_.@:/ -]/g, "_");
/** A Prometheus label value: backslash, quote and newline are the only characters the text format needs escaped. */
const labelValue = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** Whether a `docker inspect` answered for every container still there. One removed since the listing makes docker exit 1 but still
 *  print the rest, so only a complaint about a missing container counts (a daemon that went away prints `[]` too). */
export function inspectedWhole(r: Result): boolean {
  const gone = r.err.split("\n").map((l) => l.trim()).filter(Boolean).every((l) => /^Error: No such (object|container)/i.test(l));
  return r.code === 0 || (gone && r.out.trimStart().startsWith("["));
}

/** The unit lines of `systemctl list-units --all --plain --no-legend`: the name and its active state. */
function unitRows(out: string): { unit: string; active: string }[] {
  return out.split("\n").flatMap((line) => {
    const [unit, , active] = line.trim().split(/\s+/);
    return unit && active ? [{ unit: clean(unit), active }] : [];
  });
}

/** `units.prom`: the systemd units the updater installs (`UNITS`), active and failed. */
function renderUnits(listed: string): string {
  const lines = [
    "# HELP aidenhq_unit_active 1 when the AidenHQ systemd unit is active.",
    "# TYPE aidenhq_unit_active gauge",
    "# HELP aidenhq_unit_failed 1 when the AidenHQ systemd unit has failed.",
    "# TYPE aidenhq_unit_failed gauge",
  ];
  for (const { unit, active } of unitRows(listed)) {
    lines.push(`aidenhq_unit_active{unit="${unit}"} ${active === "active" ? 1 : 0}`);
    lines.push(`aidenhq_unit_failed{unit="${unit}"} ${active === "failed" ? 1 : 0}`);
  }
  return `${lines.join("\n")}\n`;
}

const Inspect = z.array(
  z.object({
    Id: z.string(),
    Name: z.string(),
    RestartCount: z.number(),
    State: z.object({
      Running: z.boolean(),
      Restarting: z.boolean(),
      Health: z.object({ Status: z.string() }).nullish(),
      ExitCode: z.number(),
      OOMKilled: z.boolean(),
      FinishedAt: z.string(),
    }).loose(),
    Config: z.object({ Image: z.string(), Labels: z.record(z.string(), z.string()).nullish() }).loose(),
  }).loose(),
);

/** Docker's zero FinishedAt: the container has never exited. */
const NEVER_FINISHED = "0001-01-01T00:00:00";
const hasExit = (finished: string) => finished !== "" && !finished.startsWith(NEVER_FINISHED);
/** A shell exit code above 128 is the signal that ended the process (137 is 9, SIGKILL). */
const signalOf = (code: number) => (code > 128 ? code - 128 : 0);
const TAIL_CHARS = 600;

/** The last exit read for a container, kept across rounds: Docker resets ExitCode and OOMKilled on start, so a running container
 *  reports the facts captured while it was stopped or restarting, and no facts when that exit was never seen. */
type ContainerExit = { finished: string; exitCode: string; signal: string; oomKilled: string; tail: string | null };
export type ContainerExits = Map<string, ContainerExit>;

/** A Docker `--timestamps` stamp in nanoseconds: RFC3339Nano trims the fraction's trailing zeros, so the text is not a
 *  sort key, and `Date.parse` keeps only milliseconds, which ties two lines of the same millisecond and loses their order. */
function stampNanos(stamp: string): bigint | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/.exec(stamp);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}${m[3] ?? "Z"}`);
  if (!Number.isFinite(ms)) return null;
  return BigInt(ms) * 1_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
}

/** One stream's lines, each with its entry's stamp; a multi-line entry's later lines carry none and inherit it. */
function stampedLines(stream: string): { at: bigint | null; line: string }[] {
  let at: bigint | null = null;
  const out: { at: bigint | null; line: string }[] = [];
  for (const line of stream.split("\n")) {
    if (line.trim() === "") continue;
    at = stampNanos(line.split(" ")[0] ?? "") ?? at;
    out.push({ at, line });
  }
  return out;
}

/** The last logs of the run that exited, not the current run; a failed read leaves no tail and never fails the round.
 *  The tail becomes a metric label, so its sensitive values are masked before the 600-character bound is taken. */
async function tailOf(id: string, finished: string, run: Run, exits: ContainerExits): Promise<string | null> {
  const cached = exits.get(id);
  if (cached?.finished === finished) return cached.tail;
  let tail: string | null = null;
  try {
    const read = await run(["docker", "logs", "--tail", "20", "--until", finished, "--timestamps", id], { timeoutMs: 10_000 });
    // The CLI sends the container's stdout and stderr to its own streams; their stamps put them back in one order.
    const lines = [...stampedLines(read.out), ...stampedLines(read.err)];
    const ordered = lines.every((l) => l.at !== null) ? lines.sort((a, b) => (a.at! < b.at! ? -1 : a.at! > b.at! ? 1 : 0)) : lines;
    if (read.code === 0) tail = maskLogText(ordered.map((l) => l.line).join("\n").trim()).slice(-TAIL_CHARS) || null;
  } catch {
    tail = null;
  }
  exits.set(id, { finished, exitCode: "", signal: "", oomKilled: "", tail });
  return tail;
}

/** While stopped or restarting Docker keeps the exit's code and OOM flag; once running again it has reset both, so only a
 *  non-zero code or OOM flag can be trusted from a running container (and then only before its next start). */
const exitObserved = (r: { State: { Running: boolean; Restarting: boolean; ExitCode: number; OOMKilled: boolean } }) =>
  !r.State.Running || r.State.Restarting || r.State.ExitCode !== 0 || r.State.OOMKilled;

/**
 * `containers.prom`: every container on the host, whatever started it. A compose service carries its project and service; an app is the
 * launcher's `aidenhq.kind=app` box, whose sandbox id (`app-<name>`) is its project; anything else only a name (`-`). A filter narrower than
 * the host drops a live container from every join cAdvisor's per-cgroup numbers take their names through. A stopped one keeps its 0
 * when it is a compose service or an app (a down service reads as down, not as missing); the finished one-offs the updater and the launcher
 * run (`docker run --rm`) have no identity worth a series, and the security scan's syft runs for a whole batch and is no part of the fleet.
 */
async function renderContainers(inspected: unknown, run: Run, exits: ContainerExits): Promise<string> {
  const rows = Inspect.parse(inspected);
  const lines = [
    "# HELP aidenhq_container_running 1 when the compose container is running.",
    "# TYPE aidenhq_container_running gauge",
    "# HELP aidenhq_container_restarts Docker's restart count for the container (its restart policy at work).",
    "# TYPE aidenhq_container_restarts gauge",
    "# HELP aidenhq_container_unhealthy 1 when the container's healthcheck reports unhealthy.",
    "# TYPE aidenhq_container_unhealthy gauge",
    "# HELP aidenhq_container_last_exit 1 for each container with its last exit's code and signal, the OOMKilled flag, FinishedAt and, for the aidenhq project's containers, a bounded log tail; the exit facts are empty when it has not exited or its exit was not seen before Docker reset it, and the tail is absent when the log cannot be read.",
    "# TYPE aidenhq_container_last_exit gauge",
  ];
  const shown: { r: (typeof rows)[number]; l: string; tail: boolean }[] = [];
  for (const r of rows) {
    const labels = r.Config.Labels ?? {};
    const sandbox = labels["aidenhq.sandbox"] ?? "";
    const isApp = labels["aidenhq.kind"] === "app" && sandbox !== "";
    const composeProject = labels["com.docker.compose.project"] ?? "";
    const project = composeProject || (isApp ? sandbox : "-");
    if (r.Config.Image.includes("anchore/syft")) continue;
    if (!r.State.Running && project === "-") continue;
    const l = `id="/system.slice/docker-${clean(r.Id)}.scope",project="${clean(project)}",service="${clean(labels["com.docker.compose.service"] ?? "-")}",name="${clean(r.Name.replace(/^\//, ""))}"`;
    shown.push({ r, l, tail: project === PROJECT });
  }
  // A retired container's cache entry goes with it: no round can read its logs again.
  const ids = new Set(shown.map((s) => s.r.Id));
  for (const id of exits.keys()) if (!ids.has(id)) exits.delete(id);
  const read = new Map<string, string | null>();
  await Promise.all(shown.filter((s) => s.tail && hasExit(s.r.State.FinishedAt)).map(async (s) => {
    read.set(s.r.Id, await tailOf(s.r.Id, s.r.State.FinishedAt, run, exits));
  }));
  for (const { r, l, tail: withTail } of shown) {
    const finished = hasExit(r.State.FinishedAt) ? r.State.FinishedAt : "";
    let exitCode = "";
    let signal = "";
    let oomKilled = "0";
    if (finished !== "") {
      const cached = exits.get(r.Id);
      if (exitObserved(r)) {
        exitCode = String(r.State.ExitCode);
        signal = String(signalOf(r.State.ExitCode));
        oomKilled = r.State.OOMKilled ? "1" : "0";
      } else if (cached?.finished === finished) {
        exitCode = cached.exitCode;
        signal = cached.signal;
        oomKilled = cached.oomKilled;
      } else {
        oomKilled = "";
      }
      const tail = withTail ? read.get(r.Id) ?? null : null;
      exits.set(r.Id, { finished, exitCode, signal, oomKilled, tail });
    }
    const tail = finished === "" ? "" : withTail ? read.get(r.Id) ?? null : null;
    const tailLabel = finished === "" || !withTail ? ',tail=""' : tail === null ? "" : `,tail="${labelValue(tail)}"`;
    lines.push(`aidenhq_container_running{${l}} ${r.State.Running ? 1 : 0}`);
    lines.push(`aidenhq_container_restarts{${l}} ${r.RestartCount}`);
    lines.push(`aidenhq_container_unhealthy{${l}} ${r.State.Health?.Status === "unhealthy" ? 1 : 0}`);
    lines.push(`aidenhq_container_last_exit{${l},exit_code="${exitCode}",signal="${signal}",oom_killed="${oomKilled}",finished="${labelValue(finished)}"${tailLabel}} 1`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * AidenHQ's containers as product telemetry carries them (updater/telemetry-host.ts): the release's compose project and the launcher's
 * apps, nothing else on the host. The release's own services by name, a module's and an app's only as that, each with its running
 * state, Docker's restart count and its last exit (seen while it is stopped or restarting: Docker resets both once it runs again).
 * Never a container's name, image, labels or logs.
 */
export function containerHealth(inspected: unknown): { role: z.infer<typeof ContainerRole>; running: boolean; restarts: number; exit_code: number | null; oom_killed: boolean }[] {
  return Inspect.parse(inspected).flatMap((r) => {
    const labels = r.Config.Labels ?? {};
    const service = labels["com.docker.compose.service"] ?? "";
    const ours = labels["com.docker.compose.project"] === PROJECT;
    const app = labels["aidenhq.kind"] === "app";
    if (!ours && !app) return [];
    const own = ContainerRole.safeParse(service);
    const role = ours && RESERVED.has(service) && own.success ? own.data : app ? "app" : "module";
    const exited = hasExit(r.State.FinishedAt) && exitObserved(r);
    return [{ role, running: r.State.Running, restarts: Math.max(0, r.RestartCount), exit_code: exited && r.State.ExitCode >= 0 && r.State.ExitCode <= 255 ? r.State.ExitCode : null, oom_killed: exited && r.State.OOMKilled }];
  });
}

/** `docker.prom`: whether the Docker daemon answered this round's listing, rewritten every round so a daemon that stops answering
 *  reads as 0, never as a stale 1. */
const renderDocker = (ok: boolean) => ["# HELP aidenhq_docker_collect_ok 1 when the Docker daemon answered the round's container listing.", "# TYPE aidenhq_docker_collect_ok gauge", `aidenhq_docker_collect_ok ${ok ? 1 : 0}`].join("\n") + "\n";

type HostMetricsDeps = {
  run: Run;
  /** The folder the textfile volume is at on the host, or null when there is none (the module is off). */
  dir(): Promise<string | null>;
  /** Writes `<dir>/<name>` whole: node-exporter never reads half a file. */
  write(dir: string, name: string, text: string): void;
  /** The last exit read for each container, kept across rounds so its labels never change (wire keeps one across rounds). */
  containerExits: ContainerExits;
};

/** One round: every file. A failing systemd or Docker source leaves its own file as it was (it goes stale, which `HostMetricsStale`
 *  tells); `docker.prom` is always rewritten, with `collect_ok 0` when Docker did not answer. */
export async function writeHostMetrics(d: HostMetricsDeps): Promise<string[]> {
  const dir = await d.dir();
  if (!dir) return [];
  const problems: string[] = [];
  const wrote: string[] = [];
  const units = await d.run(["systemctl", "list-units", "--all", "--plain", "--no-legend", "--no-pager", ...UNITS], { timeoutMs: 15_000 });
  if (units.code === 0) {
    d.write(dir, "units.prom", renderUnits(units.out));
    wrote.push("units.prom");
  } else problems.push(`systemctl: ${(units.err || units.out).trim().slice(0, 200)}`);
  const ids = await d.run(["docker", "ps", "-aq", "--no-trunc"], { timeoutMs: 15_000 });
  if (ids.code !== 0) problems.push(`docker ps: ${(ids.err || ids.out).trim().slice(0, 200)}`);
  else {
    const list = [...new Set(ids.out.split("\n").map((l) => l.trim()).filter(Boolean))];
    const inspected = list.length ? await d.run(["docker", "inspect", ...list], { timeoutMs: 20_000 }) : { code: 0, out: "[]", err: "" };
    if (!inspectedWhole(inspected)) problems.push(`docker inspect: ${(inspected.err || inspected.out).trim().slice(0, 200)}`);
    else {
      d.write(dir, "containers.prom", await renderContainers(JSON.parse(inspected.out), d.run, d.containerExits));
      wrote.push("containers.prom");
    }
  }
  d.write(dir, "docker.prom", renderDocker(ids.code === 0));
  wrote.push("docker.prom");
  for (const name of RETIRED_TEXTFILES) rmSync(join(dir, name), { force: true });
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

/** Whole, at 0644 (node-exporter's user, nobody, reads it); its temp name does not end in `.prom`, so it is no textfile meanwhile. */
export const writeTextfile = (dir: string, name: string, text: string): void => writeWhole(join(dir, name), text);
