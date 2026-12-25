// Product telemetry's host health (docs/operations/telemetry.md): one `host.health` reading a UTC hour (taken at its `at`, a snapshot, not an hour's summary), built by the updater (the
// process alive while the kernel is down or mid-update) from its own typed probes: the disk job's last reading and forecast, the
// kernel's /live, the update in flight (overdue.ts) and the containers (host-metrics.ts `containerHealth`, never their logs). The
// kernel's own liveness is the kernel's to send: this event never stands in for it.
import { z } from "zod";
import { ContainerRole, Hour, type TelemetryEvent } from "../kinds/telemetry.ts";
import { PROJECT } from "./compose.ts";
import { InFlight, type UpdaterState } from "./decide.ts";
import { containerHealth } from "./host-metrics.ts";
import { hostUsage, type UsageSnapshot } from "./host-usage.ts";
import type { Result } from "./host.ts";
import { inFlight } from "./overdue.ts";

type HostHealth = Extract<TelemetryEvent, { kind: "host.health" }>;
const GB = 1e9;
const MAX_SECONDS = 86_400 * 366;
const HOUR_MS = 3_600_000;

/** The host kernel's out-of-memory kills since boot, from /proc/vmstat's `oom_kill`; null when the line is absent or unreadable. */
function oomKills(vmstat: string | null): number | null {
  const m = /^oom_kill (\d+)$/m.exec(vmstat ?? "");
  return m?.[1] ? Math.min(10_000_000, Number(m[1])) : null;
}

/**
 * AidenHQ's own containers (the release's compose project and the launcher's boxes), read once an hour with two filtered listings
 * and one inspect; null when Docker does not answer.
 */
async function aidenhqContainers(run: (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>): Promise<unknown[] | null> {
  const ids = new Set<string>();
  for (const label of [`com.docker.compose.project=${PROJECT}`, "aidenhq.kind"]) {
    const r = await run(["docker", "ps", "-aq", "--no-trunc", "--filter", `label=${label}`], { timeoutMs: 15_000 });
    if (r.code !== 0) return null;
    for (const id of r.out.split("\n").map((l) => l.trim()).filter(Boolean)) ids.add(id);
  }
  if (!ids.size) return [];
  const inspected = await run(["docker", "inspect", ...ids], { timeoutMs: 20_000 });
  // A container removed between the listing and the inspect: docker still prints the rest.
  if (!inspected.out.trimStart().startsWith("[")) return null;
  return z.array(z.unknown()).parse(JSON.parse(inspected.out));
}

/** The UTC hour `at` falls in. */
const hourStart = (at: number): string => Hour.parse(new Date(Math.floor(at / HOUR_MS) * HOUR_MS).toISOString());

type Facts = {
  /** When the reading was taken, and the start of the hour it was taken in (one reading an hour). */
  at: string;
  hour: string;
  disk: { free: number; total: number; forecast: number | null } | null;
  kernelLive: boolean;
  update: { phase: string; ms: number; overdue: boolean } | null;
  containers: { role: z.infer<typeof ContainerRole>; running: boolean; restarts: number; exit_code: number | null; oom_killed: boolean }[];
  vmstat: string | null;
};

/** One hour's `host.health` (no id or release: the journal adds both); null before the disk job's first reading. */
function hostHealthEvent(f: Facts): Omit<HostHealth, "id"> | null {
  if (!f.disk || f.disk.total <= 0) return null;
  // An unsettled `good` (the release is up, its settling checks still run) has a deadline too.
  const phase = f.update ? z.union([InFlight, z.literal("good")]).safeParse(f.update.phase) : null;
  const gb = (bytes: number) => Math.max(-1_000_000, Math.min(1_000_000, Math.round(bytes / GB)));
  return {
    kind: "host.health",
    at: f.at,
    hour: f.hour,
    disk_free_pct: Math.max(0, Math.min(100, Math.round((f.disk.free / f.disk.total) * 100))),
    disk_free_gb: Math.max(0, gb(f.disk.free)),
    disk_forecast_gb: f.disk.forecast === null ? null : gb(f.disk.forecast),
    kernel_live: f.kernelLive,
    update: f.update && phase?.success ? { phase: phase.data, phase_s: Math.min(MAX_SECONDS, Math.round(f.update.ms / 1000)), overdue: f.update.overdue } : null,
    containers: f.containers.slice(0, 100).map((c) => ({ ...c, restarts: Math.min(10_000_000, c.restarts) })),
    oom_kills: oomKills(f.vmstat),
  };
}

type Probes = {
  now(): number;
  /** The disk job's last reading (health.ts `diskNow`): no probe of its own. */
  disk(): { free: number; total: number; forecast: number | null } | null;
  /** The kernel's /live, as the health job asks it. */
  live(): Promise<boolean>;
  state(): Promise<UpdaterState | null>;
  run: (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;
  readFile(path: string): string | null;
};

/**
 * One reading of the host, taken now and labelled with the hour it falls in (the updater queues one of each an hour): `host.health`,
 * and `host.usage` measured from the previous reading's snapshot.
 */
export async function hostReadings(p: Probes, prev: UsageSnapshot | null) {
  const at = p.now();
  // ignore: an unanswered probe reads as down / unknown, never a failed hour.
  const [live, state, inspected] = await Promise.all([p.live().catch(() => false), p.state().catch(() => null), aidenhqContainers(p.run).catch(() => null)]);
  const u = inFlight(state, at);
  const health = hostHealthEvent({ at: new Date(at).toISOString(), hour: hourStart(at), disk: p.disk(), kernelLive: live, update: u, containers: inspected ? containerHealth(inspected) : [], vmstat: p.readFile("/proc/vmstat") });
  // No listing, no usage: sums without the containers would read as idle.
  const usage = inspected ? await hostUsage(p, at, hourStart(at), inspected, prev).catch((e: unknown) => (console.error("updater: reading AidenHQ's CPU and memory failed:", e), null)) : null;
  return { health, usage };
}
