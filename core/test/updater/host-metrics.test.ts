import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { Paths, TEXTFILE_VOLUME, moduleVolume, renderCompose, textfileDir, writeAtomic, writeHostMetrics, type Exposure } from "../../src/updater/index.ts";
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
const LABELS = ["id", "project", "service", "name", "scope", "unit"];
function needed(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const e of exprs) {
    // The labels this expression takes through a join (`on`, `group_left`, `by`) and the matchers on the series themselves.
    const used = new Set<string>();
    for (const m of e.matchAll(/\b(?:on|by|group_left|group_right)\s*\(([^)]*)\)/g)) for (const l of (m[1] ?? "").split(",")) used.add(l.trim());
    for (const m of e.matchAll(/\baidenhq_(?:unit|container)_[a-z_]+\s*\{([^}]*)\}/g)) for (const l of (m[1] ?? "").matchAll(/([a-z_]+)\s*(?:=|!=|=~|!~)/g)) used.add(l[1] ?? "");
    for (const name of new Set(e.match(HOST_METRICS) ?? [])) {
      const set = out.get(name) ?? new Set<string>();
      for (const l of used) if (LABELS.includes(l)) set.add(l);
      out.set(name, set);
    }
  }
  return out;
}

const inspect = (o: { id: string; name: string; running: boolean; restarts?: number; health?: string; image?: string; labels?: Record<string, string> }) => ({
  Id: o.id,
  Name: `/${o.name}`,
  RestartCount: o.restarts ?? 0,
  State: { Running: o.running, ...(o.health ? { Health: { Status: o.health } } : {}) },
  Config: { Image: o.image ?? "img", Labels: o.labels ?? {} },
});
const compose = (service: string) => ({ "com.docker.compose.project": "aidenhq", "com.docker.compose.service": service });
const CONTAINERS = [
  inspect({ id: "k1", name: "aidenhq-kernel-1", running: true, labels: compose("kernel") }),
  inspect({ id: "g1", name: "aidenhq-monitoring-grafana-1", running: false, labels: compose("monitoring-grafana") }),
  inspect({ id: "l1", name: "aidenhq-launcher-1", running: true, restarts: 3, health: "unhealthy", labels: compose("launcher") }),
  inspect({ id: "a1", name: "aidenhq-sbx-app-notes-g2", running: true, labels: { "aidenhq.sandbox": "app-notes", "aidenhq.kind": "app" } }),
  inspect({ id: "a2", name: "aidenhq-sbx-app-old-g1", running: false, labels: { "aidenhq.sandbox": "app-old", "aidenhq.kind": "app" } }),
  inspect({ id: "j1", name: "aidenhq-sbx-job-9-g1", running: true, labels: { "aidenhq.sandbox": "job-9", "aidenhq.kind": "job" } }),
  inspect({ id: "o1", name: "aidenhq-migrate", running: false }),
  inspect({ id: "s1", name: "sbom-batch", running: true, image: "anchore/syft:v1.57.2@sha256:00" }),
];
const UNITS = ["aidenhq-updater.service loaded active running AidenHQ updater", "aidenhq-kernel-updates.service loaded failed failed Kernel updates", "prune-docker.service loaded inactive dead Prune", "aidenhq-ci-runner@3.service loaded active running a runner"].join("\n");
const ENABLED = ["aidenhq-updater.service enabled enabled", "aidenhq-ci-runner@.service enabled enabled", "prune-docker.timer enabled enabled"].join("\n");
const DOCKER_DF = [
  '{"Type":"Images","TotalCount":3,"Active":2,"Size":"23.7GB","Reclaimable":"10GB (42%)"}',
  '{"Type":"Containers","TotalCount":1,"Active":1,"Size":"1.5MB","Reclaimable":"0B (0%)"}',
  '{"Type":"Local Volumes","TotalCount":2,"Active":1,"Size":"2GB","Reclaimable":"1GB (50%)"}',
  '{"Type":"Build Cache","TotalCount":5,"Active":0,"Size":"4GB","Reclaimable":"4GB (100%)"}',
].join("\n");

type Call = string[];
function host(o: { volume?: "missing" | string; fail?: string; prune?: () => { last_run: number; last_success: number | null } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "host-metrics-"));
  const calls: Call[] = [];
  const cache = {};
  const run = async (argv: string[]) => {
    calls.push(argv);
    const key = argv.slice(0, 2).join(" ");
    if (o.fail === key || o.fail === argv.slice(0, 3).join(" ")) return { code: 1, out: "", err: "boom" };
    switch (key) {
      case "docker volume":
        return o.volume === "missing" ? { code: 1, out: "", err: "Error response from daemon: no such volume: x" } : { code: 0, out: `${o.volume ?? dir}\n`, err: "" };
      case "systemctl list-units":
        return { code: 0, out: UNITS, err: "" };
      case "systemctl list-unit-files":
        return { code: 0, out: ENABLED, err: "" };
      case "docker ps":
        return { code: 0, out: `${CONTAINERS.map((c) => c.Id).join("\n")}\nk1\n`, err: "" };
      case "docker inspect":
        return { code: 0, out: JSON.stringify(CONTAINERS), err: "" };
      case "docker system":
        return { code: 0, out: DOCKER_DF, err: "" };
      default:
        throw new Error(`unexpected ${argv.join(" ")}`);
    }
  };
  return { dir, calls, round: () => writeHostMetrics({ run, dir: textfileDir(run), write: writeAtomic, cache, ...(o.prune ? { prune: o.prune } : {}) }), file: (n: string) => readFileSync(join(dir, n), "utf8") };
}

test("a round writes units.prom, containers.prom and docker.prom in legacy's names and labels, whole and with nothing left beside them", async () => {
  const h = host();
  expect(await h.round()).toEqual(["units.prom", "containers.prom", "docker.prom"]);
  expect(readdirSync(h.dir).sort()).toEqual(["containers.prom", "docker.prom", "units.prom"]);
  const units = h.file("units.prom");
  expect(units).toContain('aidenhq_unit_active{scope="system",unit="aidenhq-updater.service"} 1');
  expect(units).toContain('aidenhq_unit_failed{scope="system",unit="aidenhq-updater.service"} 0');
  expect(units).toContain('aidenhq_unit_failed{scope="system",unit="aidenhq-kernel-updates.service"} 1');
  expect(units).toContain('aidenhq_unit_active{scope="system",unit="prune-docker.service"} 0');
  // Enabled units are declared; a template is no unit an apply keeps running.
  expect(units).toContain('aidenhq_unit_declared{scope="system",unit="aidenhq-updater.service"} 1');
  expect(units).toContain('aidenhq_unit_declared{scope="system",unit="prune-docker.timer"} 1');
  expect(units).not.toContain("ci-runner@.service");
  const containers = h.file("containers.prom");
  const kernel = 'id="/system.slice/docker-k1.scope",project="aidenhq",service="kernel",name="aidenhq-kernel-1"';
  expect(containers).toContain(`aidenhq_container_running{${kernel}} 1`);
  expect(containers).toContain(`aidenhq_container_restarts{${kernel}} 0`);
  expect(containers).toContain(`aidenhq_container_unhealthy{${kernel}} 0`);
  // A stopped compose service keeps its 0 (it reads as down, not missing); restarts and health come through.
  expect(containers).toContain('aidenhq_container_running{id="/system.slice/docker-g1.scope",project="aidenhq",service="monitoring-grafana",name="aidenhq-monitoring-grafana-1"} 0');
  expect(containers).toContain('aidenhq_container_restarts{id="/system.slice/docker-l1.scope",project="aidenhq",service="launcher",name="aidenhq-launcher-1"} 3');
  expect(containers).toContain('aidenhq_container_unhealthy{id="/system.slice/docker-l1.scope",project="aidenhq",service="launcher",name="aidenhq-launcher-1"} 1');
  // An app is its sandbox id's project (the rules' `project=~"app-.+"`), running or stopped; any other box only a name.
  expect(containers).toContain('aidenhq_container_running{id="/system.slice/docker-a1.scope",project="app-notes",service="-",name="aidenhq-sbx-app-notes-g2"} 1');
  expect(containers).toContain('aidenhq_container_running{id="/system.slice/docker-a2.scope",project="app-old",service="-",name="aidenhq-sbx-app-old-g1"} 0');
  expect(containers).toContain('aidenhq_container_running{id="/system.slice/docker-j1.scope",project="-",service="-",name="aidenhq-sbx-job-9-g1"} 1');
  // A finished one-off and the security scan's syft are no part of the fleet.
  expect(containers).not.toContain("aidenhq-migrate");
  expect(containers).not.toContain("sbom-batch");
  // One series per container even though docker ps listed one twice.
  expect(containers.match(/aidenhq_container_running\{.*name="aidenhq-kernel-1"\}/g)).toHaveLength(1);
});

test("every aidenhq_unit_* and aidenhq_container_* series the rules and the Containers dashboard read is written, with the labels they match and join on", async () => {
  const want = needed();
  // The scan found what the rules are known to read: it is no empty check.
  expect([...want.keys()].sort()).toEqual(expect.arrayContaining(["aidenhq_container_restarts", "aidenhq_container_running", "aidenhq_container_unhealthy", "aidenhq_unit_active", "aidenhq_unit_failed"]));
  expect([...(want.get("aidenhq_container_running") ?? [])].sort()).toEqual(["id", "name", "project", "service"]);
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

test("the matchers the rules use pick the right containers out of what is written", async () => {
  const h = host();
  await h.round();
  const containers = h.file("containers.prom");
  const running = (re: RegExp) => [...containers.matchAll(/^aidenhq_container_running\{([^}]*)\} (\d)$/gm)].filter((m) => re.test(m[1] ?? ""));
  // `project=~"app-.+"`: the apps, and only them.
  expect(running(/project="app-.+?"/).map((m) => /name="([^"]+)"/.exec(m[1] ?? "")?.[1])).toEqual(["aidenhq-sbx-app-notes-g2", "aidenhq-sbx-app-old-g1"]);
  // `project="aidenhq"`: the compose services, a stopped one at 0.
  expect(running(/project="aidenhq"/).map((m) => m[2])).toEqual(["1", "0", "1"]);
});

test("the textfile volume is the one node-exporter mounts, named as compose names it", () => {
  const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { images: Record<string, string>; foreign: Record<string, never> & { monitoring: { services: { "node-exporter": { volumes: string[] } } } } };
  expect(pins.foreign.monitoring.services["node-exporter"].volumes).toEqual(["textfile:/textfile:ro"]);
  // The images the release workflow builds itself are not in the pins: any digest stands in.
  const built = Object.fromEntries(["monitoring-prometheus", "monitoring-alertmanager", "monitoring-grafana"].map((b) => [b, `ghcr.io/aiden-hq/${b}@sha256:${"9".repeat(64)}`]));
  const release = manifest({ images: { ...manifest().images, ...pins.images, ...built }, foreign: pins.foreign });
  const doc = JSON.parse(renderCompose(release, { mode: "local", lan: false } satisfies Exposure, { launcher: false, foreignEnabled: ["monitoring"], foreignEnv: { monitoring: { grafana_root_url: "" } } }, Paths).replace(/^#.*\n/, "")) as { volumes: Record<string, unknown>; services: Record<string, { volumes?: string[] }> };
  expect(Object.keys(doc.volumes)).toContain(moduleVolume("monitoring", "textfile"));
  expect(doc.services["monitoring-node-exporter"]?.volumes).toContain(`${moduleVolume("monitoring", "textfile")}:/textfile:ro`);
  expect(TEXTFILE_VOLUME).toBe(`aidenhq_${moduleVolume("monitoring", "textfile")}`);
});

test("a docker inspect that fails for a reason other than a vanished container leaves containers.prom as it was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-metrics-"));
  const round = (err: string, code: number, out: string) =>
    writeHostMetrics({
      run: async (argv) => (argv[0] === "docker" && argv[1] === "inspect" ? { code, out, err } : argv[0] === "docker" && argv[1] === "ps" ? { code: 0, out: "k1\n", err: "" } : argv[0] === "docker" && argv[1] === "system" ? { code: 0, out: DOCKER_DF, err: "" } : argv[0] === "systemctl" ? { code: 0, out: "", err: "" } : { code: 0, out: "", err: "" }),
      dir: async () => dir,
      write: writeAtomic,
      cache: {},
    });
  await expect(round("Cannot connect to the Docker daemon", 1, "[]")).rejects.toThrow("docker inspect");
  expect(readdirSync(dir).sort()).toEqual(["docker.prom", "units.prom"]);
  // A container removed since the listing: the rest is read.
  expect(await round("Error: No such object: k1", 1, "[]")).toContain("containers.prom");
});

test("no textfile volume (monitoring off) writes nothing and asks nothing else of the host", async () => {
  const h = host({ volume: "missing" });
  expect(await h.round()).toEqual([]);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]?.slice(0, 3)).toEqual(["docker", "volume", "inspect"]);
});

test("a source that fails leaves its file as it was and the round says so; the other file is still written", async () => {
  const h = host({ fail: "docker ps" });
  await expect(h.round()).rejects.toThrow("host metrics: docker ps: boom");
  expect(readdirSync(h.dir).sort()).toEqual(["docker.prom", "units.prom"]);
  const s = host({ fail: "systemctl list-units" });
  await expect(s.round()).rejects.toThrow("host metrics: systemctl: boom");
  expect(readdirSync(s.dir).sort()).toEqual(["containers.prom", "docker.prom"]);
});

test("docker system df rows become the legacy docker.prom series", async () => {
  const h = host();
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

test("a docker system df failure writes collect_ok 0 and no sizes, and the round raises the cause", async () => {
  const h = host({ fail: "docker system df" });
  await expect(h.round()).rejects.toThrow("host metrics: docker system df: boom");
  const text = h.file("docker.prom");
  expect(text).toContain("aidenhq_docker_collect_ok 0");
  expect(text).not.toContain("_size_bytes");
  expect(text).not.toContain("_reclaimable_bytes");
});

test("docker.prom carries the build-cache prune's last run and success", async () => {
  const h = host({ prune: () => ({ last_run: 1_765_260_000, last_success: 1_765_250_000 }) });
  await h.round();
  const text = h.file("docker.prom");
  expect(text).toContain("aidenhq_docker_build_cache_prune_last_run_timestamp_seconds 1765260000");
  expect(text).toContain("aidenhq_docker_build_cache_prune_last_success_timestamp_seconds 1765250000");
});
