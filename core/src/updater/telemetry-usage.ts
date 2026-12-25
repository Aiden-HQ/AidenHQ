// Product telemetry's `host.usage` (docs/operations/telemetry.md): AidenHQ's own CPU and memory by role, from two readings an hour
// apart of the cgroup v2 counters of its containers and of the updater's and Docker's units. A container that ended in between has no
// cgroup left: systemd logs each finished unit's CPU in the journal, and the launcher logs which box a finished container was.
import { z } from "zod";
import { Hour, UsageRole, type TelemetryEvent } from "../kinds/telemetry.ts";
import { PROJECT, RESERVED } from "./compose.ts";
import type { Result } from "./host.ts";

type HostUsage = Extract<TelemetryEvent, { kind: "host.usage" }>;
type Role = z.infer<typeof UsageRole>;

/** The last reading, kept in the telemetry journal: each unit's role and cumulative CPU. */
export const UsageSnapshot = z.object({ hour: z.string(), at: z.number(), boot: z.string(), units: z.record(z.string(), z.object({ role: UsageRole, usec: z.number().nullable() })) });
export type UsageSnapshot = z.infer<typeof UsageSnapshot>;

const UNITS: Record<string, Role> = { "aidenhq-updater.service": "updater", "docker.service": "docker", "containerd.service": "docker" };
const KINDS: Record<string, Role> = { app: "app", session: "agent", check: "agent", job: "job", scan: "job", runner: "runner", claude: "claude" };
/** systemd's "unit consumed resources" message. */
const CONSUMED = "MESSAGE_ID=ae8f7b866b0347b9af31fe1c80b127c0";
/** Past this a previous reading says nothing about the last hour (the updater was down, or Docker did not answer). */
const MAX_WINDOW_MS = 2 * 3_600_000;

const scope = (id: string) => `docker-${id}.scope`;
/** The UTC hour `at` falls in. */
export const hourStart = (at: number): string => Hour.parse(new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString());
const Listed = z.array(z.object({ Id: z.string(), State: z.object({ Running: z.boolean() }), Config: z.object({ Labels: z.record(z.string(), z.string()).nullish() }) }));
const Consumed = z.object({ UNIT: z.string(), CPU_USAGE_NSEC: z.coerce.number() });
const Logged = z.object({ MESSAGE: z.string(), __REALTIME_TIMESTAMP: z.coerce.number() });

function roleOf(labels: Record<string, string>): Role | undefined {
  const kind = labels["aidenhq.kind"];
  if (kind !== undefined) return KINDS[kind];
  if (labels["com.docker.compose.project"] !== PROJECT) return undefined;
  const service = labels["com.docker.compose.service"] ?? "";
  const own = UsageRole.safeParse(service);
  return RESERVED.has(service) && own.success ? own.data : "module";
}

type Probes = { run: (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>; readFile(path: string): string | null };

const match = (text: string | null, re: RegExp): number | null => {
  const m = re.exec(text ?? "");
  return m?.[1] ? Number(m[1]) : null;
};

/** One unit's cumulative CPU and the memory it holds that is not reclaimable file cache (docker stats' own measure). */
function counters(p: Probes, unit: string): { usec: number | null; mem: number | null } {
  const dir = `/sys/fs/cgroup/system.slice/${unit}`;
  const current = match(p.readFile(`${dir}/memory.current`), /^(\d+)/);
  const inactive = match(p.readFile(`${dir}/memory.stat`), /^inactive_file (\d+)$/m);
  return {
    usec: match(p.readFile(`${dir}/cpu.stat`), /^usage_usec (\d+)$/m),
    mem: current === null || inactive === null ? null : Math.max(0, current - inactive),
  };
}

/** The CPU of every unit that ended in (from, to], the role of each box the launcher saw end, and those it saw end by `to`; null when the
 *  journal can't be read. The launcher's read is open-ended: it may log an exit just after the cutoff its unit's CPU falls before. */
async function ended(p: Probes, from: number, to: number): Promise<{ usec: Map<string, number>; boxes: Map<string, Role>; left: string[] } | null> {
  const at = (ms: number) => `--since=@${(ms / 1000).toFixed(3)}`;
  const [consumed, launcher] = await Promise.all([
    p.run(["journalctl", "-q", "-o", "json", "--output-fields=UNIT,CPU_USAGE_NSEC", at(from), `--until=@${(to / 1000).toFixed(3)}`, "_PID=1", CONSUMED], { timeoutMs: 20_000 }),
    p.run(["journalctl", "-q", "-o", "json", "--output-fields=MESSAGE", at(from), `CONTAINER_NAME=${PROJECT}-launcher-1`], { timeoutMs: 20_000 }),
  ]);
  if (consumed.code !== 0 || launcher.code !== 0) return null;
  const usec = new Map<string, number>();
  for (const line of consumed.out.split("\n").filter(Boolean)) {
    const e = Consumed.safeParse(JSON.parse(line));
    if (e.success) usec.set(e.data.UNIT, (usec.get(e.data.UNIT) ?? 0) + e.data.CPU_USAGE_NSEC / 1000);
  }
  const boxes = new Map<string, Role>();
  const left: string[] = [];
  for (const line of launcher.out.split("\n").filter(Boolean)) {
    const e = Logged.safeParse(JSON.parse(line)).data;
    const [, id, kind] = /^launcher: ended ([0-9a-f]{64}) ([a-z]+)$/.exec(e?.MESSAGE ?? "") ?? [];
    const role = KINDS[kind ?? ""];
    if (!e || !role) continue;
    boxes.set(scope(id!), role);
    if (e.__REALTIME_TIMESTAMP <= to * 1000) left.push(scope(id!));
  }
  return { usec, boxes, left };
}

/**
 * One reading as `host.usage` plus the snapshot the next one is measured from; null when this hour's is already taken. `inspected` is
 * `docker inspect` of AidenHQ's containers. CPU is null without a usable previous reading; a value that can't be read is null.
 */
export async function hostUsage(p: Probes & { now(): number }, inspected: unknown, prev: UsageSnapshot | null): Promise<{ event: Omit<HostUsage, "id">; snapshot: UsageSnapshot } | null> {
  // The journal's cutoff, after the listing and right before the counters: an exit the listing saw is in this window.
  const at = p.now();
  const hour = hourStart(at);
  if (prev?.hour === hour) return null;
  const roles = new Map<string, Role>();
  const now = new Map<string, { role: Role; usec: number | null; mem: number | null }>();
  const add = (unit: string, role: Role) => now.set(unit, { role, ...counters(p, unit) });
  for (const c of Listed.parse(inspected)) {
    const role = roleOf(c.Config.Labels ?? {});
    if (!role) continue;
    roles.set(scope(c.Id), role);
    if (c.State.Running) add(scope(c.Id), role);
  }
  for (const [unit, role] of Object.entries(UNITS)) add(unit, role);

  const boot = p.readFile("/proc/sys/kernel/random/boot_id")?.trim() ?? "";
  const window = prev && boot && prev.boot === boot && at - prev.at > 0 && at - prev.at <= MAX_WINDOW_MS ? at - prev.at : null;
  const gone = window === null ? null : await ended(p, prev!.at, at);

  // A container listed as running whose cgroup was gone by the time it was read: the journal has its total.
  for (const [unit, v] of now) if (unit.startsWith("docker-") && v.usec === null && v.mem === null && gone?.usec.has(unit)) now.delete(unit);

  const used = new Map<Role, { cpu: number | null; mem: number | null }>();
  const role = (r: Role) => used.get(r) ?? used.set(r, { cpu: gone ? 0 : null, mem: 0 }).get(r)!;
  const agents = new Set<string>();
  // Every unit that ran in the window: running now, ended with CPU logged, or seen to end by the launcher.
  const units = new Set([...now.keys(), ...(gone?.usec.keys() ?? []), ...(gone?.left ?? [])]);
  // Containers running but none readable: their cgroups are elsewhere (Docker's cgroupfs driver), so a finished one is unknown too.
  const listed = [...now].filter(([unit]) => unit.startsWith("docker-"));
  const blind = listed.length > 0 && listed.every(([, v]) => v.usec === null);
  for (const unit of units) {
    const live = now.get(unit);
    const r = live?.role ?? roles.get(unit) ?? prev?.units[unit]?.role ?? gone?.boxes.get(unit) ?? UNITS[unit];
    if (!r) continue;
    const sum = role(r);
    if (r === "agent") agents.add(unit);
    if (live) sum.mem = sum.mem === null || live.mem === null ? null : sum.mem + live.mem;
    if (!gone || sum.cpu === null) continue;
    const before = prev!.units[unit];
    // A restart starts the counter again, and the earlier run's total is in the journal: ended + now - before covers it.
    if ((live && live.usec === null) || (before && before.usec === null) || (blind && unit.startsWith("docker-"))) sum.cpu = null;
    else sum.cpu += Math.max(0, (live?.usec ?? 0) + (gone.usec.get(unit) ?? 0) - (before?.usec ?? 0));
  }

  const cores = (usec: number | null) => (usec === null || window === null ? null : Math.min(4096, Math.round(usec / window) / 1000));
  const cpus = (p.readFile("/proc/stat") ?? "").match(/^cpu\d+ /gm)?.length ?? 0;
  const kb = match(p.readFile("/proc/meminfo"), /^MemTotal:\s+(\d+) kB$/m);
  return {
    event: {
      kind: "host.usage",
      at: new Date(at).toISOString(),
      hour,
      window_s: window === null ? null : Math.round(window / 1000),
      vcpus: cpus > 0 ? Math.min(4096, cpus) : null,
      mem_total_bytes: kb === null ? null : kb * 1024,
      agent_boxes: gone ? agents.size : null,
      roles: Object.fromEntries([...used].map(([r, v]) => [r, { cpu_cores: cores(v.cpu), mem_bytes: v.mem }])),
    },
    snapshot: { hour, at, boot, units: Object.fromEntries([...now].map(([u, v]) => [u, { role: v.role, usec: v.usec }])) },
  };
}
