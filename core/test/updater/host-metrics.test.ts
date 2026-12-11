import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { DOCKER_DF_TIMEOUT_MS, Paths, TEXTFILE_VOLUME, moduleVolume, refreshDockerDf, renderCompose, renderContainers, textfileDir, writeAtomic, writeHostMetrics, type ContainerExits, type DockerDfState, type Exposure, type Result } from "../../src/updater/index.ts";
import { VENDOR_TOKEN_SAMPLES } from "../vendor-tokens.ts";
import { manifest } from "./world.ts";

const monitoring = new URL("../../modules/monitoring/", import.meta.url).pathname;
const read = (p: string) => readFileSync(join(monitoring, p), "utf8");

// What the rules and the Containers dashboard read, taken from them rather than listed here: every aidenhq_unit_* and
// aidenhq_container_* series an expression names, and the labels it matches, joins on or keeps from it.
type Rule = { expr?: string };
const exprs: string[] = [
  ...(parseYaml(read("prometheus/rules.yml")) as { groups: { rules: Rule[] }[] }).groups.flatMap((g) => g.rules.flatMap((r) => (r.expr ? [r.expr] : []))),
  ...(JSON.parse(read("grafana/dashboards/containers.json")) as { panels: { targets?: { expr?: string }[] }[] }).panels.flatMap((p) => (p.targets ?? []).flatMap((t) => (t.expr ? [t.expr] : []))),
];
const HOST_METRICS = /\baidenhq_(?:unit|container)_[a-z_]+\b/g;
const LABELS = ["id", "project", "service", "name", "unit", "exit_code", "signal", "oom_killed", "finished", "tail"];
function needed(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const e of exprs) {
    // The labels this expression takes through a match (`on`, `by`) for every series in it, plus each series's own matchers.
    const used = new Set<string>();
    for (const m of e.matchAll(/\b(?:on|by)\s*\(([^)]*)\)/g)) for (const l of (m[1] ?? "").split(",")) used.add(l.trim());
    const matched = new Map<string, Set<string>>();
    for (const m of e.matchAll(/\b(aidenhq_(?:unit|container)_[a-z_]+)\s*\{([^}]*)\}/g)) {
      const set = matched.get(m[1] ?? "") ?? new Set<string>();
      for (const l of (m[2] ?? "").matchAll(/([a-z_]+)\s*(?:=|!=|=~|!~)/g)) set.add(l[1] ?? "");
      matched.set(m[1] ?? "", set);
    }
    // `group_left`/`group_right` copy labels from the right operand only, which may be wrapped in an aggregation.
    const grouped = new Map<string, Set<string>>();
    for (const m of e.matchAll(/group_(?:left|right)\s*\(([^)]*)\)/g)) {
      const metric = /\baidenhq_(?:unit|container)_[a-z_]+\b/.exec(e.slice((m.index ?? 0) + m[0].length))?.[0];
      if (metric === undefined) continue;
      const set = grouped.get(metric) ?? new Set<string>();
      for (const l of (m[1] ?? "").split(",")) set.add(l.trim());
      grouped.set(metric, set);
    }
    for (const name of new Set(e.match(HOST_METRICS) ?? [])) {
      const set = out.get(name) ?? new Set<string>();
      for (const l of used) if (LABELS.includes(l)) set.add(l);
      for (const l of matched.get(name) ?? []) if (LABELS.includes(l)) set.add(l);
      for (const l of grouped.get(name) ?? []) if (LABELS.includes(l)) set.add(l);
      out.set(name, set);
    }
  }
  return out;
}

const inspect = (o: { id: string; name: string; running: boolean; restarting?: boolean; restarts?: number; health?: string; image?: string; labels?: Record<string, string>; exitCode?: number; oomKilled?: boolean; finishedAt?: string }) => ({
  Id: o.id,
  Name: `/${o.name}`,
  RestartCount: o.restarts ?? 0,
  State: {
    Running: o.running,
    Restarting: o.restarting ?? false,
    ...(o.health ? { Health: { Status: o.health } } : {}),
    ExitCode: o.exitCode ?? 0,
    OOMKilled: o.oomKilled ?? false,
    FinishedAt: o.finishedAt ?? "0001-01-01T00:00:00Z",
  },
  Config: { Image: o.image ?? "img", Labels: o.labels ?? {} },
});
const compose = (service: string) => ({ "com.docker.compose.project": "aidenhq", "com.docker.compose.service": service });
const CONTAINERS = [
  inspect({ id: "k1", name: "aidenhq-kernel-1", running: true, labels: compose("kernel") }),
  inspect({ id: "g1", name: "aidenhq-monitoring-grafana-1", running: false, labels: compose("monitoring-grafana"), finishedAt: "2026-12-10T18:00:00Z" }),
  inspect({ id: "l1", name: "aidenhq-launcher-1", running: true, restarts: 3, health: "unhealthy", labels: compose("launcher"), exitCode: 137, finishedAt: "2026-12-10T19:09:20Z" }),
  inspect({ id: "a1", name: "aidenhq-sbx-app-notes-g2", running: true, labels: { "aidenhq.sandbox": "app-notes", "aidenhq.kind": "app" } }),
  inspect({ id: "a2", name: "aidenhq-sbx-app-old-g1", running: false, labels: { "aidenhq.sandbox": "app-old", "aidenhq.kind": "app" }, finishedAt: "2026-12-10T18:30:00Z" }),
  inspect({ id: "j1", name: "aidenhq-sbx-job-9-g1", running: true, labels: { "aidenhq.sandbox": "job-9", "aidenhq.kind": "job" } }),
  inspect({ id: "o1", name: "aidenhq-migrate", running: false }),
  inspect({ id: "s1", name: "sbom-batch", running: true, image: "anchore/syft:v1.57.2@sha256:00" }),
];
const UNITS = ["aidenhq-updater.service loaded active running AidenHQ updater", "aidenhq-kernel-updates.service loaded failed failed Kernel updates", "aidenhq-kernel-updates.timer loaded active waiting Daily kernel updates", "aidenhq-apps-node.service loaded failed failed Apps node"].join("\n");
const DOCKER_DF = [
  '{"Type":"Images","TotalCount":3,"Active":2,"Size":"23.7GB","Reclaimable":"10GB (42%)"}',
  '{"Type":"Containers","TotalCount":1,"Active":1,"Size":"1.5MB","Reclaimable":"0B (0%)"}',
  '{"Type":"Local Volumes","TotalCount":2,"Active":1,"Size":"2GB","Reclaimable":"1GB (50%)"}',
  '{"Type":"Build Cache","TotalCount":5,"Active":0,"Size":"4GB","Reclaimable":"4GB (100%)"}',
].join("\n");

type Call = string[];
function host(
  o: {
    volume?: "missing" | string;
    fail?: string;
    logs?: (id: string) => Result | Promise<Result>;
    df?: () => Result | Promise<Result>;
    prune?: () => { last_run: number; last_success: number | null };
    now?: () => number;
    timings?: () => string | null;
    reclaim?: () => { last_run: number; last_success: number | null; removed_containers: number; removed_images: number; reclaimed_bytes: number | null } | null;
    cutover?: () => { state: "running" | "complete" | "failed" | "none"; detail: string; at: number } | null;
    retired?: string[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "host-metrics-"));
  const calls: Call[] = [];
  const caps: { key: string; timeoutMs?: number }[] = [];
  const cache: DockerDfState = {};
  const containerExits: ContainerExits = new Map();
  const run = async (argv: string[], opts?: { timeoutMs?: number }) => {
    calls.push(argv);
    caps.push({ key: argv.slice(0, 3).join(" "), ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
    const key = argv.slice(0, 2).join(" ");
    if (o.fail === key || o.fail === argv.slice(0, 3).join(" ")) return { code: 1, out: "", err: "boom" };
    switch (key) {
      case "docker volume":
        return o.volume === "missing" ? { code: 1, out: "", err: "Error response from daemon: no such volume: x" } : { code: 0, out: `${o.volume ?? dir}\n`, err: "" };
      case "systemctl list-units":
        return { code: 0, out: UNITS, err: "" };
      case "docker ps":
        return { code: 0, out: `${CONTAINERS.map((c) => c.Id).join("\n")}\nk1\n`, err: "" };
      case "docker inspect":
        return { code: 0, out: JSON.stringify(CONTAINERS), err: "" };
      case "docker logs": {
        const id = argv[argv.length - 1] ?? "";
        return o.logs ? await o.logs(id) : { code: 0, out: `log tail for ${id}\n`, err: "" };
      }
      case "docker system":
        return o.df ? await o.df() : { code: 0, out: DOCKER_DF, err: "" };
      default:
        throw new Error(`unexpected ${argv.join(" ")}`);
    }
  };
  return {
    dir,
    calls,
    caps,
    state: cache,
    exits: containerExits,
    refresh: () => refreshDockerDf({ run, state: cache, ...(o.now ? { now: o.now } : {}) }),
    round: () =>
      writeHostMetrics({
        run,
        dir: textfileDir(run),
        write: writeAtomic,
        cache,
        containerExits,
        ...(o.prune ? { prune: o.prune } : {}),
        ...(o.now ? { now: o.now } : {}),
        ...(o.reclaim ? { reclaim: async () => o.reclaim?.() ?? null } : {}),
        ...(o.timings ? { timings: async () => o.timings?.() ?? null } : {}),
        ...(o.cutover ? { cutover: () => o.cutover?.() ?? null } : {}),
        ...(o.retired ? { retired: o.retired } : {}),
      }),
    file: (n: string) => readFileSync(join(dir, n), "utf8"),
  };
}

test("units.prom asks systemd for exactly the units setup installs and writes active and failed for each", async () => {
  const h = host();
  await h.round();
  const listed = h.calls.find((c) => c[0] === "systemctl" && c[1] === "list-units") ?? [];
  expect(listed.slice(listed.indexOf("--no-pager") + 1)).toEqual(["aidenhq-updater.service", "aidenhq-kernel-updates.service", "aidenhq-kernel-updates.timer", "aidenhq-apps-node.service"]);
  const text = h.file("units.prom");
  expect(text).toContain('aidenhq_unit_failed{unit="aidenhq-kernel-updates.service"} 1');
  expect(text).toContain('aidenhq_unit_active{unit="aidenhq-kernel-updates.timer"} 1');
  expect(text).toContain('aidenhq_unit_failed{unit="aidenhq-apps-node.service"} 1');
  expect(text).not.toContain("declared");
  expect(text).not.toContain("scope=");
});

test("every aidenhq_unit_* and aidenhq_container_* series the rules and the Containers dashboard read is written, with the labels they match and join on", async () => {
  const want = needed();
  // The scan found what the rules are known to read: it is no empty check.
  expect([...want.keys()].sort()).toEqual(expect.arrayContaining(["aidenhq_container_last_exit", "aidenhq_container_restarts", "aidenhq_container_running", "aidenhq_container_unhealthy", "aidenhq_unit_active", "aidenhq_unit_failed"]));
  expect([...(want.get("aidenhq_container_running") ?? [])].sort()).toEqual(["id", "name", "project", "service"]);
  expect([...(want.get("aidenhq_container_last_exit") ?? [])].sort()).toEqual(["exit_code", "finished", "id", "oom_killed", "signal", "tail"]);
  const h = host();
  await h.round();
  const text = `${h.file("units.prom")}${h.file("containers.prom")}`;
  const written = new Map<string, Set<string>[]>();
  for (const m of text.matchAll(/^(aidenhq_[a-z_]+)\{([^}]*)\} /gm)) written.set(m[1] ?? "", [...(written.get(m[1] ?? "") ?? []), new Set([...(m[2] ?? "").matchAll(/([a-z_]+)="/g)].map((l) => l[1] ?? ""))]);
  for (const [metric, labels] of want) {
    // Every series carries every label an expression takes from it.
    expect([metric, written.has(metric)]).toEqual([metric, true]);
    for (const series of written.get(metric) ?? []) for (const l of labels) expect([metric, l, series.has(l)]).toEqual([metric, l, true]);
  }
});

const containerLine = (text: string, metric: string, id: string) => text.split("\n").find((l) => l.startsWith(metric) && l.includes(`id="/system.slice/docker-${id}.scope"`)) ?? "";

test("containers.prom carries the last exit's code, signal, OOMKilled flag, FinishedAt and a bounded log tail", async () => {
  const calls: string[][] = [];
  const long = `HEAD${"x".repeat(1_000)}\nvolume "data"\npanic: boom`;
  const text = await renderContainers([
    inspect({ id: "c1", name: "crashed", running: true, exitCode: 137, oomKilled: true, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") }),
    inspect({ id: "c2", name: "never-exited", running: true }),
    inspect({ id: "c3", name: "clean", running: true, restarting: true, finishedAt: "2026-12-10T18:00:00Z", labels: compose("kernel") }),
  ], async (argv) => {
    calls.push(argv);
    const id = argv[argv.length - 1];
    return { code: 0, out: id === "c1" ? long : "clean shutdown\n", err: "" };
  }, new Map());
  const crashed = containerLine(text, "aidenhq_container_last_exit", "c1");
  expect(crashed).toContain('exit_code="137"');
  expect(crashed).toContain('signal="9"');
  expect(crashed).toContain('oom_killed="1"');
  expect(crashed).toContain('finished="2026-12-10T19:09:20Z"');
  const tail = crashed.match(/tail="((?:\\.|[^"])*)"/)?.[1] ?? "";
  expect(tail).not.toContain("HEAD");
  expect(tail).toContain("panic: boom");
  expect(tail).toContain('\\n');
  expect(tail).toContain('\\"data\\"');
  const never = containerLine(text, "aidenhq_container_last_exit", "c2");
  expect(never).toContain('exit_code=""');
  expect(never).toContain('signal=""');
  expect(never).toContain('finished=""');
  expect(never).not.toContain("1970");
  const clean = containerLine(text, "aidenhq_container_last_exit", "c3");
  expect(clean).toContain('exit_code="0"');
  expect(clean).toContain('signal="0"');
  expect(clean).toContain('tail="clean shutdown"');
  expect(calls).toEqual([
    ["docker", "logs", "--tail", "20", "--until", "2026-12-10T19:09:20Z", "--timestamps", "c1"],
    ["docker", "logs", "--tail", "20", "--until", "2026-12-10T18:00:00Z", "--timestamps", "c3"],
  ]);
});

test("a tail is read once per exit, is stable across rounds, and its cache entry goes with the container", async () => {
  let calls = 0;
  const exits: ContainerExits = new Map();
  const run = async () => { calls++; return { code: 0, out: "same tail\n", err: "" }; };
  const rows = [inspect({ id: "c1", name: "crashed", running: true, exitCode: 137, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") })];
  const first = await renderContainers(rows, run, exits);
  const second = await renderContainers(rows, run, exits);
  expect(calls).toBe(1);
  expect(second).toBe(first);
  await renderContainers([], run, exits);
  expect(exits.size).toBe(0);
  await renderContainers(rows, run, exits);
  expect(calls).toBe(2);
});

test("a running container keeps the exit facts seen before Docker reset them, and says when it never saw the exit", async () => {
  const exits: ContainerExits = new Map();
  const run = async () => ({ code: 0, out: "panic: boom\n", err: "stderr: boom\n" });
  const finished = "2026-12-10T19:09:20Z";
  await renderContainers([inspect({ id: "c1", name: "crashed", running: false, exitCode: 137, finishedAt: finished, labels: compose("kernel") })], run, exits);
  const running = await renderContainers([inspect({ id: "c1", name: "crashed", running: true, finishedAt: finished, labels: compose("kernel") })], run, exits);
  const cached = containerLine(running, "aidenhq_container_last_exit", "c1");
  expect(cached).toContain('exit_code="137"');
  expect(cached).toContain('signal="9"');
  expect(cached).toContain("stderr: boom");
  const unseen = await renderContainers([inspect({ id: "c2", name: "missed", running: true, finishedAt: finished, labels: compose("kernel") })], run, exits);
  const unknown = containerLine(unseen, "aidenhq_container_last_exit", "c2");
  expect(unknown).toContain('exit_code=""');
  expect(unknown).toContain('signal=""');
  expect(unknown).toContain('oom_killed=""');
  expect(unknown).toContain(`finished="${finished}"`);
  expect(unknown).toContain("panic: boom");
});

test("a failed log read leaves the tail out and does not fail the round", async () => {
  const text = await renderContainers([inspect({ id: "c1", name: "crashed", running: true, exitCode: 137, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") })], async () => ({ code: 1, out: "", err: "boom" }), new Map());
  const crashed = containerLine(text, "aidenhq_container_last_exit", "c1");
  expect(crashed).toContain('exit_code="137"');
  expect(crashed).not.toContain("tail=");
});

test("the tail keeps the latest lines across stdout and stderr", async () => {
  const text = await renderContainers([inspect({ id: "c1", name: "crashed", running: true, exitCode: 137, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") })], async () => ({
    code: 0,
    out: "2026-12-10T19:09:20Z fatal: boom\n",
    err: `2026-12-10T19:09:19Z ${"e".repeat(800)}\n`,
  }), new Map());
  const crashed = containerLine(text, "aidenhq_container_last_exit", "c1");
  expect(crashed).toContain("fatal: boom");
});

test("a later line in the same millisecond stays after an earlier one, so the fatal message survives the bounded tail", async () => {
  // Date.parse keeps only the milliseconds, so both stamps tie there: only the full nanoseconds put the long stderr line first.
  const text = await renderContainers([inspect({ id: "c1", name: "crashed", running: true, exitCode: 137, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") })], async () => ({
    code: 0,
    out: "2026-12-10T19:09:20.123999999Z fatal: boom\n",
    err: `2026-12-10T19:09:20.123000001Z ${"e".repeat(900)}\n`,
  }), new Map());
  const crashed = containerLine(text, "aidenhq_container_last_exit", "c1");
  expect(crashed).toContain("fatal: boom");
});

test("the log tail masks credentials and the values a SQL error repeats before it becomes a label", async () => {
  const text = await renderContainers([inspect({ id: "c1", name: "crashed", running: true, exitCode: 137, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") })], async () => ({
    code: 0,
    out: [
      "2026-12-10T19:09:20.100000000Z connecting to postgres://aidenhq:sup3rs3cretpw@db:5432/core",
      "2026-12-10T19:09:20.200000000Z Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "2026-12-10T19:09:20.300000000Z FATAL password=hunter2",
      "2026-12-10T19:09:20.400000000Z 2026-12-10 19:09:20.123 UTC [42] DETAIL:  Key (email)=(alice@example.com) already exists.",
      "2026-12-10T19:09:20.500000000Z 2026-12-10 19:09:20.123 UTC [42] STATEMENT:  INSERT INTO users (email) VALUES (",
      "2026-12-10T19:09:20.500500000Z        'alice@example.com', 'Top secret')",
      "2026-12-10T19:09:20.600000000Z 2026-12-10 19:09:20.123 UTC [42] DETAIL:  Failing row contains (42, message (draft), alice@example.com).",
      '2026-12-10T19:09:20.700000000Z serialized error: {\\"password\\":\\"hunter3hunter3\\"}',
      "2026-12-10T19:09:20.800000000Z keeping this ordinary line",
    ].join("\n"),
    err: "",
  }), new Map());
  const crashed = containerLine(text, "aidenhq_container_last_exit", "c1");
  expect(crashed).toContain("[secret masked]");
  for (const secret of ["sup3rs3cretpw", "abcdefghijklmnopqrstuvwxyz123456", "hunter2", "hunter3hunter3", "alice@example.com", "Top secret", "message (draft)"]) expect(crashed).not.toContain(secret);
  expect(crashed).toContain("Key (email)=([secret masked])");
  expect(crashed).toContain("Failing row contains ([secret masked])");
  expect(crashed).toContain("already exists");
  expect(crashed).toContain("keeping this ordinary line");
});

test("every vendor token shape is masked in a published log tail", async () => {
  for (const token of VENDOR_TOKEN_SAMPLES) {
    const text = await renderContainers([inspect({ id: "c1", name: "crashed", running: true, exitCode: 1, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") })], async () => ({ code: 0, out: `before ${token} after`, err: "" }), new Map());
    const tail = containerLine(text, "aidenhq_container_last_exit", "c1");
    expect([token, tail.includes(token.split(/\s/).at(-1) ?? token), tail.includes("before [secret masked] after")]).toEqual([token, false, true]);
  }
});

test("a connection string's password holding / or @ is masked, and an escaped JSON secret ends at its closing quote", async () => {
  const text = await renderContainers([inspect({ id: "c1", name: "crashed", running: true, exitCode: 137, finishedAt: "2026-12-10T19:09:20Z", labels: compose("kernel") })], async () => ({
    code: 0,
    out: [
      "2026-12-10T19:09:20.100000000Z connecting to postgres://app:sup3r/secretpw@db:5432/x",
      "2026-12-10T19:09:20.200000000Z connecting to postgres://app:p@ssword9@db:5432/x",
      "2026-12-10T19:09:20.250000000Z connecting to postgres://app:p@ss/word@db:5432/x",
      '2026-12-10T19:09:20.300000000Z config [\\"password\\":\\"hunter4hunter4\\"]',
      '2026-12-10T19:09:20.400000000Z member (\\"token\\":\\"tok5tok5tok5\\")&',
    ].join("\n"),
    err: "",
  }), new Map());
  const crashed = containerLine(text, "aidenhq_container_last_exit", "c1");
  for (const secret of ["sup3r/secretpw", "p@ssword9", "p@ss/word", "hunter4hunter4", "tok5tok5tok5"]) expect(crashed).not.toContain(secret);
  expect(crashed).toContain("postgres://app:[secret masked]@db:5432/x");
});

test("reclaim.prom carries the reclaim's last run, and a file exists before it has ever run", async () => {
  const fresh = host({ reclaim: () => null });
  await fresh.round();
  expect(fresh.file("reclaim.prom")).toContain("aidenhq_docker_reclaim_ok 0");
  expect(fresh.file("reclaim.prom")).not.toMatch(/^aidenhq_docker_reclaim_last_run_timestamp/m);
  const ran = host({ reclaim: () => ({ last_run: 100, last_success: 90, removed_containers: 2, removed_images: 5, reclaimed_bytes: 1e9 }) });
  await ran.round();
  const text = ran.file("reclaim.prom");
  expect(text).toContain("aidenhq_docker_reclaim_ok 0");
  expect(text).toContain("aidenhq_docker_reclaim_last_success_timestamp_seconds 90");
  expect(text).toContain("aidenhq_docker_reclaim_removed_images 5");
});

test("a source that fails leaves its file as it was and the round says so; the other file is still written", async () => {
  const h = host({ fail: "docker ps" });
  await expect(h.round()).rejects.toThrow("host metrics: docker ps: boom");
  expect(readdirSync(h.dir).sort()).toEqual(["docker.prom", "units.prom"]);
  const s = host({ fail: "systemctl list-units" });
  await expect(s.round()).rejects.toThrow("host metrics: systemctl: boom");
  expect(readdirSync(s.dir).sort()).toEqual(["containers.prom", "docker.prom"]);
});

test("a file the round no longer writes is removed; a failed source's file and another writer's file stay", async () => {
  const h = host({ fail: "docker ps", retired: ["old.prom"] });
  for (const name of ["old.prom", "containers.prom", "kernel.prom"]) writeFileSync(join(h.dir, name), "# before\n");
  await expect(h.round()).rejects.toThrow("host metrics: docker ps: boom");
  expect(readdirSync(h.dir).sort()).toEqual(["containers.prom", "docker.prom", "kernel.prom", "units.prom"]);
  expect(h.file("containers.prom")).toBe("# before\n");
});

test("docker system df rows become the legacy docker.prom series", async () => {
  const h = host();
  await h.refresh();
  await h.round();
  const text = h.file("docker.prom");
  expect(text).toContain("aidenhq_docker_collect_ok 1");
  expect(text).toContain("aidenhq_docker_images_size_bytes 23700000000");
  expect(text).toContain("aidenhq_docker_images_reclaimable_bytes 10000000000");
  expect(text).toContain("aidenhq_docker_containers_size_bytes 1500000");
  expect(text).toContain("aidenhq_docker_containers_reclaimable_bytes 0");
  expect(text).toContain("aidenhq_docker_build_cache_size_bytes 4000000000");
  expect(text).toContain("aidenhq_docker_build_cache_reclaimable_bytes 4000000000");
  expect(text).toContain("aidenhq_docker_volumes_size_bytes 2000000000");
  expect(text).toContain("aidenhq_docker_volumes_reclaimable_bytes 1000000000");
});

test("the 30 s round never reads docker system df, and reports 0 without rows", async () => {
  const h = host();
  await h.round();
  expect(h.calls.filter((c) => c[0] === "docker" && c[1] === "system" && c[2] === "df")).toHaveLength(0);
  expect(h.file("docker.prom")).toContain("aidenhq_docker_collect_ok 0");
  expect(h.file("docker.prom")).not.toContain("_size_bytes");
});

test("a docker system df read slower than the old 10 s cap still yields rows, and the round serves them until they are 5 minutes old", async () => {
  let now = 1_765_260_000_000;
  // The read takes 15 s, longer than the old cap, and finishes: nothing kills it.
  const h = host({ now: () => now, df: () => { now += 15_000; return { code: 0, out: DOCKER_DF, err: "" }; } });
  expect(await h.refresh()).toBe(true);
  expect(h.caps.filter((c) => c.key === "docker system df")).toEqual([{ key: "docker system df", timeoutMs: DOCKER_DF_TIMEOUT_MS }]);
  await h.round();
  expect(h.calls.filter((c) => c[0] === "docker" && c[1] === "system" && c[2] === "df")).toHaveLength(1);
  const fresh = h.file("docker.prom");
  expect(fresh).toContain("aidenhq_docker_collect_ok 1");
  expect(fresh).toContain("aidenhq_docker_images_size_bytes 23700000000");
  expect(fresh).toContain("aidenhq_docker_volumes_reclaimable_bytes 1000000000");
  now += 4 * 60_000;
  await h.round();
  expect(h.file("docker.prom")).toContain("aidenhq_docker_collect_ok 1");
  now += 2 * 60_000;
  await h.round();
  const stale = h.file("docker.prom");
  expect(stale).toContain("aidenhq_docker_collect_ok 0");
  expect(stale).not.toContain("_size_bytes");
});

test("a timed-out docker system df read writes collect_ok 0, no sizes, and the exit code and timeout flag", async () => {
  let now = 1_765_260_000_000;
  const h = host({ now: () => now, df: () => { now += DOCKER_DF_TIMEOUT_MS; return { code: 137, out: "", err: "", timedOut: true }; } });
  await h.refresh();
  await h.round();
  const text = h.file("docker.prom");
  expect(text).toContain("aidenhq_docker_collect_ok 0");
  expect(text).toContain("aidenhq_docker_collect_exit_code 137");
  expect(text).toContain("aidenhq_docker_collect_timeout 1");
  expect(h.state.reason).toContain("timed out after 60 s");
  expect(text).not.toContain("_size_bytes");
  expect(text).not.toContain("_reclaimable_bytes");
});

test("a docker system df failure writes collect_ok 0, its exit code, and no sizes", async () => {
  const h = host({ fail: "docker system df" });
  await h.refresh();
  await h.round();
  const text = h.file("docker.prom");
  expect(text).toContain("aidenhq_docker_collect_ok 0");
  expect(text).toContain("aidenhq_docker_collect_exit_code 1");
  expect(text).toContain("aidenhq_docker_collect_timeout 0");
  expect(h.state.reason).toBe("boom");
  expect(text).not.toContain("_size_bytes");
});

test("a failed docker system df read is held off for the refresh interval, not retried every 30 s", async () => {
  let now = 1_765_260_000_000;
  const h = host({ now: () => now, df: () => ({ code: 137, out: "", err: "", timedOut: true }) });
  const dfCalls = () => h.calls.filter((c) => c[0] === "docker" && c[1] === "system" && c[2] === "df").length;
  expect(await h.refresh()).toBe(true);
  expect(dfCalls()).toBe(1);
  now += 60_000;
  expect(await h.refresh()).toBe(false);
  expect(dfCalls()).toBe(1);
  now += 3 * 60_000;
  expect(await h.refresh()).toBe(true);
  expect(dfCalls()).toBe(2);
});

test("docker.prom carries the build-cache prune's last run and success", async () => {
  const h = host({ prune: () => ({ last_run: 1_765_260_000, last_success: 1_765_250_000 }) });
  await h.round();
  const text = h.file("docker.prom");
  expect(text).toContain("aidenhq_docker_build_cache_prune_last_run_timestamp_seconds 1765260000");
  expect(text).toContain("aidenhq_docker_build_cache_prune_last_success_timestamp_seconds 1765250000");
});

test("the kernel's route timings are published as http.prom, and a kernel that does not answer leaves a file with no series", async () => {
  const text = "# TYPE aidenhq_http_request_duration_seconds histogram\naidenhq_http_request_duration_seconds_count{route=\"GET /api/home\"} 3\n";
  const up = host({ timings: () => text });
  expect(await up.round()).toContain("http.prom");
  expect(up.file("http.prom")).toBe(text);
  const down = host({ timings: () => null });
  await down.round();
  expect(down.file("http.prom")).not.toMatch(/^aidenhq_/m);
  // Without the dependency (monitoring off, no kernel route) nothing is written.
  const none = host();
  expect(await none.round()).not.toContain("http.prom");
});

test("secrets.prom carries the last cutover state and its reason, and says when none was recorded", async () => {
  const done = host({ cutover: () => ({ state: "complete", detail: "the secrets now live in the database; removed 1 vault unit", at: 1_765_260_000 }) });
  expect(await done.round()).toContain("secrets.prom");
  const text = done.file("secrets.prom");
  expect(text).toContain('aidenhq_secrets_cutover{state="complete",detail="the secrets now live in the database; removed 1 vault unit"} 1');
  const failed = host({ cutover: () => ({ state: "failed", detail: "the old vault could not mount at /var/lib/aidenhq/secrets: mountpoint is not empty", at: 1_765_260_000 }) });
  await failed.round();
  expect(failed.file("secrets.prom")).toContain('state="failed"');
  expect(failed.file("secrets.prom")).toContain("mountpoint is not empty");
  const before = host({ cutover: () => null });
  await before.round();
  expect(before.file("secrets.prom")).toContain('aidenhq_secrets_cutover{state="none",detail="no cutover recorded"} 1');
});
