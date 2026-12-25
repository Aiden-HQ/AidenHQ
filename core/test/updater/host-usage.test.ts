// `host.usage` through the wired updater's hourly tick: made-up cgroup files, Docker output and journal lines.
import { expect, test } from "bun:test";
import { endedLine } from "../../launcher/protocol.ts";
import { world } from "./telemetry-world.ts";

const HOUR = 3_600_000;
const hex = (c: string) => c.repeat(64);
const PG = hex("a");
const KERNEL = hex("b");
const scope = (id: string) => `docker-${id}.scope`;

/** A host an hour at a time: what runs, each unit's counters, and what the journal and the launcher logged since. */
function host() {
  const files: Record<string, string> = {
    "/proc/sys/kernel/random/boot_id": "boot-1\n",
    "/proc/stat": "cpu  1 2 3\ncpu0 1\ncpu1 1\ncpu2 1\ncpu3 1\nintr 9\n",
    "/proc/meminfo": "MemTotal:       8000000 kB\nMemFree: 1 kB\n",
  };
  const running = new Map<string, Record<string, string>>();
  const h = {
    files,
    consumed: [] as [string, number][],
    /** The launcher's lines: box, kind, and how long after now it was logged (ms). */
    ended: [] as [string, string, number?][],
    now: () => 0,
    journal: true,
    docker: true,
    inspect: true,
    whileListing: async () => {},
    argv: [] as string[][],
    /** A unit's cgroup: its CPU so far (s) and memory, of which `cache` is inactive file cache. */
    unit(unit: string, cpuS: number, mem = 0, cache = 0) {
      const dir = `/sys/fs/cgroup/system.slice/${unit}`;
      files[`${dir}/cpu.stat`] = `usage_usec ${cpuS * 1e6}\nuser_usec 1\n`;
      files[`${dir}/memory.current`] = `${mem}\n`;
      files[`${dir}/memory.stat`] = `anon 5\ninactive_file ${cache}\nactive_file 3\n`;
    },
    run(id: string, labels: Record<string, string>, cpuS: number, mem = 0, cache = 0) {
      running.set(id, labels);
      h.unit(scope(id), cpuS, mem, cache);
    },
    exec: async (argv: string[]) => {
      h.argv.push(argv);
      if (argv[1] === "ps") await h.whileListing();
      const ok = (out: string) => ({ code: 0, out, err: "" });
      const fail = { code: 1, out: "", err: "boom" };
      if (argv[0] === "docker" && argv[1] === "ps") return h.docker ? ok([...running.keys()].join("\n")) : fail;
      if (argv[1] === "inspect" && !h.inspect) return { code: 1, out: "[]", err: "Cannot connect to the Docker daemon" };
      if (argv[1] === "inspect") return ok(JSON.stringify([...running].map(([Id, Labels]) => ({ Id, Name: "/x", RestartCount: 0, State: { Running: true, Restarting: false, ExitCode: 0, OOMKilled: false, FinishedAt: "0001-01-01T00:00:00Z" }, Config: { Image: "i", Labels } }))));
      if (argv[0] !== "journalctl") return ok("");
      if (!h.journal) return fail;
      if (argv.includes("CONTAINER_NAME=aidenhq-launcher-1")) {
        const lines: [string, number][] = [["launcher: sweep: other words", -1000], ...h.ended.map(([id, kind, ms = -1000]): [string, number] => [endedLine(id, kind), ms])];
        return ok(lines.map(([MESSAGE, ms]) => JSON.stringify({ MESSAGE, __REALTIME_TIMESTAMP: String((h.now() + ms) * 1000) })).join("\n"));
      }
      return ok(h.consumed.map(([unit, s]) => JSON.stringify({ UNIT: unit, CPU_USAGE_NSEC: String(s * 1e9) })).join("\n"));
    },
  };
  h.run(PG, { "com.docker.compose.project": "aidenhq", "com.docker.compose.service": "postgres" }, 100, 900, 300);
  h.run(KERNEL, { "com.docker.compose.project": "aidenhq", "com.docker.compose.service": "kernel" }, 100, 500);
  for (const [u, s] of [["aidenhq-updater.service", 10], ["docker.service", 20], ["containerd.service", 30]] as const) h.unit(u, s, 100, 40);
  return h;
}

async function ticking() {
  const h = host();
  const t = world({ files: h.files, exec: h.exec });
  await t.w.telemetry.ensure();
  h.now = () => t.clock.t;
  const usage = () => t.posts.flatMap((p) => p.events).filter((e) => e.kind === "host.usage");
  const tick = async () => {
    t.clock.t += HOUR;
    await t.w.telemetry.tick();
    return usage().at(-1)!;
  };
  return { h, t, tick, usage };
}

test("a normal hour: cores averaged from the counters, memory without inactive file cache, the machine's size", async () => {
  const { h, t, tick, usage } = await ticking();
  // The first reading has nothing to measure from.
  expect(await tick()).toMatchObject({ window_s: null, agent_boxes: null, vcpus: 4, mem_total_bytes: 8_192_000_000, roles: { postgres: { cpu_cores: null, mem_bytes: 600 }, docker: { cpu_cores: null, mem_bytes: 120 } } });
  h.unit(scope(PG), 100 + 36, 900, 300);
  h.unit(scope(KERNEL), 100 + 360, 500);
  h.unit("aidenhq-updater.service", 10, 100, 40);
  h.unit("docker.service", 20 + 18, 100, 40);
  h.unit("containerd.service", 30 + 18, 100, 40);
  const e = await tick();
  expect(e).toMatchObject({ window_s: 3600, agent_boxes: 0 });
  expect(e.roles).toEqual({ postgres: { cpu_cores: 0.01, mem_bytes: 600 }, kernel: { cpu_cores: 0.1, mem_bytes: 500 }, updater: { cpu_cores: 0, mem_bytes: 60 }, docker: { cpu_cores: 0.01, mem_bytes: 120 } });
  // Once an hour, and two journal reads for it.
  const reads = () => h.argv.filter((a) => a[0] === "journalctl").length;
  expect(reads()).toBe(2);
  t.clock.t += 60_000;
  await t.w.telemetry.tick();
  expect([usage().length, reads()]).toEqual([2, 2]);
  expect(JSON.stringify(usage())).not.toContain(PG.slice(0, 12));
});

test("a restart and boxes that came and went: their journaled CPU counts, by the launcher's word for what they were", async () => {
  const { h, tick } = await ticking();
  await tick();
  // The kernel used 50 s more, stopped at 150 s, and has used 30 s since it started again.
  h.consumed.push([scope(KERNEL), 150]);
  h.unit(scope(KERNEL), 30, 500);
  // Two agent boxes and a CI job ran and left; a third agent box was too small for systemd to log; a foreign container left too.
  h.consumed.push([scope(hex("c")), 720], [scope(hex("d")), 360], [scope(hex("e")), 1800], [scope(hex("9")), 999]);
  h.ended.push([hex("c"), "session"], [hex("d"), "check"], [hex("e"), "runner"], [hex("f"), "session"]);
  const e = await tick();
  expect(e.agent_boxes).toBe(3);
  expect(e.roles).toMatchObject({ kernel: { cpu_cores: 0.022 }, agent: { cpu_cores: 0.3, mem_bytes: 0 }, runner: { cpu_cores: 0.5, mem_bytes: 0 } });
  expect(Object.keys(e.roles as object).sort()).toEqual(["agent", "docker", "kernel", "postgres", "runner", "updater"]);
});

test("an unreadable value is null, never 0; a reboot or a journal that fails leaves no CPU; no Docker, no event", async () => {
  const { h, tick, usage } = await ticking();
  await tick();
  delete h.files[`/sys/fs/cgroup/system.slice/${scope(PG)}/cpu.stat`];
  delete h.files["/sys/fs/cgroup/system.slice/containerd.service/memory.current"];
  delete h.files["/proc/meminfo"];
  expect(await tick()).toMatchObject({ mem_total_bytes: null, roles: { postgres: { cpu_cores: null, mem_bytes: 600 }, kernel: { cpu_cores: 0 }, docker: { cpu_cores: 0, mem_bytes: null } } });
  h.journal = false;
  expect(await tick()).toMatchObject({ window_s: 3600, agent_boxes: null, roles: { kernel: { cpu_cores: null, mem_bytes: 500 } } });
  h.journal = true;
  h.files["/proc/sys/kernel/random/boot_id"] = "boot-2\n";
  expect(await tick()).toMatchObject({ window_s: null, agent_boxes: null, roles: { kernel: { cpu_cores: null } } });
  h.docker = false;
  const sent = usage().length;
  await tick();
  expect(usage()).toHaveLength(sent);
});

test("a container gone between the listing and its counter counts once, from the journal", async () => {
  const { h, tick } = await ticking();
  await tick();
  for (const f of ["cpu.stat", "memory.current", "memory.stat"]) delete h.files[`/sys/fs/cgroup/system.slice/${scope(KERNEL)}/${f}`];
  h.consumed.push([scope(KERNEL), 136]);
  expect((await tick()).roles).toMatchObject({ kernel: { cpu_cores: 0.01, mem_bytes: 0 } });
});

test("a box the launcher logs after the cutoff keeps its CPU and role; one that only logged counts in the next window", async () => {
  const { h, tick } = await ticking();
  await tick();
  h.consumed.push([scope(hex("c")), 360]);
  h.ended.push([hex("c"), "session", 50], [hex("d"), "session", 50]);
  expect(await tick()).toMatchObject({ agent_boxes: 1, roles: { agent: { cpu_cores: 0.1 } } });
});

test("cgroups that are not where Docker's systemd driver puts them read as null, finished boxes too", async () => {
  const { h, tick } = await ticking();
  for (const id of [PG, KERNEL]) for (const f of ["cpu.stat", "memory.current", "memory.stat"]) delete h.files[`/sys/fs/cgroup/system.slice/${scope(id)}/${f}`];
  await tick();
  h.ended.push([hex("c"), "session"]);
  expect((await tick()).roles).toMatchObject({ agent: { cpu_cores: null }, kernel: { cpu_cores: null, mem_bytes: null } });
});

test("a reading Docker missed is taken at a later tick of the same hour", async () => {
  const { h, t, tick, usage } = await ticking();
  await tick();
  h.inspect = false;
  await tick();
  expect(usage()).toHaveLength(1);
  h.inspect = true;
  t.clock.t += 60_000;
  await t.w.telemetry.tick();
  expect(usage()).toHaveLength(2);
});

test("a consent change while Docker is being read drops the reading", async () => {
  const { h, t, tick, usage } = await ticking();
  await tick();
  h.whileListing = async () => {
    h.whileListing = async () => {};
    await t.w.telemetry.consent(false);
    await t.w.telemetry.consent(true);
  };
  await tick();
  expect(usage()).toHaveLength(1);
  expect(t.journal().usage).toBeNull();
});

test("telemetry off reads nothing, and the first reading after it spans none of it", async () => {
  const { h, t, tick, usage } = await ticking();
  await tick();
  await t.w.telemetry.consent(false);
  h.argv.length = 0;
  h.consumed.push([scope(hex("c")), 720]);
  await tick();
  expect(h.argv.filter((a) => a[0] === "journalctl" || a[1] === "ps")).toEqual([]);
  expect(t.journal().usage).toBeNull();
  await t.w.telemetry.consent(true);
  expect(await tick()).toMatchObject({ window_s: null, roles: { kernel: { cpu_cores: null } } });
  expect(usage()).toHaveLength(2);
});
