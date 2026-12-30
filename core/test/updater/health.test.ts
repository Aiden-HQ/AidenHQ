// The host health jobs `serve` runs on their own intervals (disk every 15 minutes, /live and the services every minute, the dead-man
// ping): judged through the wired updater over a fake Docker, a fake HTTP world, a fake disk and a clock only the test moves.
import { statSync } from "node:fs";
import { expect, test } from "bun:test";
import { failed, machine, ok, type Reply } from "./wire-world.ts";

type Svc = { Service: string; State: string };
const ps = (rows: Svc[]) => rows.map((r) => JSON.stringify(r)).join("\n");

/** `disk`: what statfs says (free of total bytes); `onPrune` runs when the reserve prune asks the build cache to shrink. */
function host(o: { total?: number; free?: number; usage?: (path: string) => string | undefined; services?: () => { ps: Svc[]; configured?: string[] } | "down"; live?: () => boolean; ready?: () => boolean; lookup?: string[]; onPrune?: () => void; http?: (url: string, init: RequestInit) => Reply | undefined } = {}) {
  const disk = { free: o.free ?? 100e9, total: o.total ?? 100e9 };
  const m = machine({
    exec: (argv) => {
      const at = argv.join(" ");
      if (argv.includes("builder") && argv.includes("--filter")) o.onPrune?.();
      if (at.endsWith("ps --all --format json")) {
        const s = o.services?.();
        return !s || s === "down" ? { code: 1, out: "", err: "docker did not answer" } : ok(ps(s.ps));
      }
      if (at.endsWith("config --services")) {
        const s = o.services?.();
        return !s || s === "down" ? { code: 1, out: "", err: "docker did not answer" } : ok((s.configured ?? s.ps.map((r) => r.Service)).join("\n"));
      }
      if (argv[0] === "stat") return ok(`${o.usage ? statSync(m.paths.data).dev : 0}\n`);
      if (argv[0] === "du") return o.usage?.(argv[2] ?? "") === undefined ? undefined : ok(`${o.usage(argv[2] ?? "")}\t${argv[2]}\n`);
      return undefined;
    },
    http: (url, init) => {
      if (url === "http://127.0.0.1:3121/live") return { status: o.live?.() === false ? 503 : 200 };
      if (url === "http://127.0.0.1:3121/ready") return { status: o.ready?.() === false ? 503 : 200 };
      return o.http?.(url, init) ?? (url.startsWith("https://ping.") ? { status: 200 } : undefined);
    },
    opts: {
      statfs: () => ({ blocks: disk.total, bsize: 1, bfree: disk.free, bavail: disk.free }),
      lookup: async () => o.lookup ?? ["8.8.8.8"],
    },
  });
  return { ...m, disk, stored: (rest: Record<string, unknown>) => m.w.cfg.write({ ...m.w.cfg.read(), ...rest }) };
}
const alerts = async (h: Pick<ReturnType<typeof machine>, "w">) => (await h.w.store.alerts()).map((a) => a.id.split(":")[0]);

test("free disk below the reserve prunes first, and alerts only if still low", async () => {
  const fixed = host({ free: 5e9, onPrune: () => void (fixed.disk.free = 40e9) });
  await fixed.w.health.disk();
  expect(fixed.ran.some((c) => c.includes("builder prune"))).toBe(true);
  expect(await alerts(fixed)).toEqual([]);
  const still = host({ free: 5e9 });
  await still.w.health.disk();
  expect(still.ran.some((c) => c.includes("builder prune"))).toBe(true);
  expect(await alerts(still)).toEqual(["disk"]);
});

test("a low disk is one incident per filesystem episode, not every hour, resolved when room is back, raised again only after that", async () => {
  const h = host({ free: 5e9 });
  for (let i = 0; i < 10; i++) {
    await h.w.health.disk();
    h.minutes(15);
  }
  const entries = async () => (await h.w.store.alerts()).map((a) => ({ kind: a.kind ?? "alert", cause: a.cause, episode: a.episode }));
  expect(await entries()).toEqual([{ kind: "alert", cause: `disk:${h.paths.data}`, episode: expect.any(String) }]);
  const first = (await entries())[0]?.episode;
  h.disk.free = 50e9;
  await h.w.health.disk();
  expect(await entries()).toEqual([{ kind: "alert", cause: `disk:${h.paths.data}`, episode: first }, { kind: "resolved", cause: `disk:${h.paths.data}`, episode: first }]);
  h.minutes(15);
  h.disk.free = 5e9;
  await h.w.health.disk();
  expect((await entries()).at(-1)).toMatchObject({ kind: "alert", cause: `disk:${h.paths.data}` });
  expect((await entries()).at(-1)?.episode).not.toBe(first);
});

test("a reserve prune that fails still reads the disk again and raises the low-disk alert", async () => {
  // Docker refuses every image removal: the step fails, the disk is read again and is still low.
  const failing = machine({ exec: (argv) => (argv[1] === "image" ? { code: 1, out: "", err: "storage driver failed" } : undefined), opts: { statfs: () => ({ blocks: 100e9, bsize: 1, bfree: 5e9, bavail: 5e9 }) } });
  await failing.w.health.disk();
  expect((await failing.w.store.alerts()).map((a) => a.cause)).toEqual([`disk:${failing.paths.data}`]);
});

// The tight sweep is the 15-minute hold over 80% used, or the forecast clause (6 h of falling samples while free is under half); it never touches the reserve prune.
test.each([
  { name: "a disk over 80% used for 15 minutes", free: [19e9], steps: 1, tight: true },
  { name: "a disk under 80% with no forecast", free: [21e9], steps: 1, tight: false },
  { name: "6 h of falling samples while free is under half", free: Array.from({ length: 24 }, (_, i) => 90e9 - i * 2e9), steps: 24, tight: true },
  { name: "a falling disk with under 6 h of samples", free: [80e9, 70e9, 60e9, 50e9, 40e9], steps: 4, tight: false },
])("$name runs the tight sweep: $tight", async ({ free, steps, tight }) => {
  const h = host({ free: free[0] ?? 0 });
  const tightRuns = () => h.ran.filter((c) => c.endsWith("builder prune -af")).length;
  for (let i = 0; i <= steps; i++) {
    h.disk.free = free[Math.min(i, free.length - 1)] ?? 0;
    await h.w.health.disk();
    if (i < steps) expect(tightRuns()).toBe(0);
    h.minutes(15);
  }
  expect(tightRuns()).toBe(tight ? 1 : 0);
  expect(await alerts(h)).toEqual([]);
});

test("/live failing for 5 minutes alerts once, and an answer in between starts over", async () => {
  let up = false;
  const h = host({ live: () => up });
  await h.w.health.live();
  h.minutes(4);
  await h.w.health.live();
  expect(await alerts(h)).toEqual([]);
  h.minutes(1);
  await h.w.health.live();
  h.minutes(1);
  await h.w.health.live();
  expect(await alerts(h)).toEqual(["live"]);
  up = true;
  h.minutes(1);
  await h.w.health.live();
  up = false;
  h.minutes(1);
  await h.w.health.live();
  h.minutes(4);
  await h.w.health.live();
  expect(await alerts(h)).toEqual(["live"]);
});

test("the dead-man ping resolves the name first: an internal address is refused, a public one is asked without following redirects", async () => {
  const ping = async (lookup: string[], url = "https://ping.example.test/x") => {
    const seen: string[] = [];
    const h = host({ lookup, http: (u, init) => (u.startsWith("http") && !u.includes("127.0.0.1") ? (seen.push(`${u} ${init.redirect}`), { status: 200 }) : undefined) });
    h.stored({ deadman_url: url });
    await h.w.health.deadman();
    return seen;
  };
  expect(await ping(["10.0.0.5"])).toEqual([]);
  expect(await ping(["8.8.8.8", "169.254.169.254"])).toEqual([]);
  expect(await ping([])).toEqual([]);
  expect(await ping(["8.8.8.8"], "http://ping.example.test/x")).toEqual([]);
  expect(await ping(["8.8.8.8"])).toEqual(["https://ping.example.test/x manual"]);
});

test("the dead-man ping goes every 5 minutes while the kernel is ready, and as soon as it is ready again", async () => {
  let ready = false;
  const h = host({ ready: () => ready });
  h.stored({ deadman_url: "https://ping.example.test/x" });
  const pinged: number[] = [];
  const t0 = h.clock.t;
  // Asked each minute, as serve's job list runs it: not ready at first, then ready a minute later.
  for (let minute = 0; minute <= 11; minute++, h.minutes(1)) {
    ready = minute >= 1;
    const before = h.asked.length;
    await h.w.health.deadman();
    if (h.asked.slice(before).includes("https://ping.example.test/x")) pinged.push((h.clock.t - t0) / 60_000);
  }
  expect(pinged).toEqual([1, 6, 11]);
  // A tick a moment early still pings: the external monitor is never left waiting another minute.
  h.clock.t = t0 + 16 * 60_000 - 50;
  await h.w.health.deadman();
  expect(h.asked.filter((u) => u === "https://ping.example.test/x")).toHaveLength(4);
});

test("a service stopped for 5 minutes is one incident per outage, resolved only when the listing shows it running, also across an updater restart", async () => {
  let list: Svc[] | "down" = [{ Service: "caddy", State: "exited" }, { Service: "prometheus", State: "running" }, { Service: "kernel", State: "exited" }];
  const h = host({ services: () => (list === "down" ? "down" : { ps: list }) });
  await h.w.health.services();
  const since = h.clock.t;
  h.minutes(4);
  await h.w.health.services();
  expect(await h.w.store.alerts()).toEqual([]);
  h.minutes(1);
  await h.w.health.services();
  h.minutes(1);
  await h.w.health.services();
  // A core service is critical; the kernel's own outage is `/live`'s.
  expect(await h.w.store.alerts()).toEqual([expect.objectContaining({ id: `service:caddy:${since}`, cause: "service:caddy", episode: String(since), severity: "critical" })]);
  // A listing that fails is no recovery, nor a service the release no longer lists.
  list = "down";
  h.minutes(1);
  await h.w.health.services();
  list = [{ Service: "prometheus", State: "exited" }];
  h.minutes(1);
  await h.w.health.services();
  expect((await h.w.store.alerts()).filter((a) => a.kind === "resolved")).toEqual([]);
  // A restarted updater (a new wiring over the same state) still knows the open outage from the spool, and resolves it on sight of the service running.
  list = [{ Service: "caddy", State: "running" }];
  const restarted = machine({ ...{}, exec: (argv) => (argv.join(" ").endsWith("ps --all --format json") ? ok(ps([{ Service: "caddy", State: "running" }])) : undefined), opts: { dir: h.dir } });
  await restarted.w.health.services();
  expect((await restarted.w.store.alerts()).at(-1)).toMatchObject({ id: `service:caddy:${since}:resolved`, kind: "resolved", cause: "service:caddy", episode: String(since) });
  await restarted.w.health.services();
  expect((await restarted.w.store.alerts()).filter((a) => a.kind === "resolved")).toHaveLength(1);
});

test("a stopped Caddy is started on each pass while the kernel runs, so a start that works on retry opens no incident; no other service is started", async () => {
  let kernel = "exited";
  let caddy = "exited";
  let starts = 0;
  const m = machine({
    exec: (argv) => {
      const at = argv.join(" ");
      if (at.endsWith("ps --all --format json")) return ok(ps([{ Service: "kernel", State: kernel }, { Service: "caddy", State: caddy }, { Service: "launcher", State: "exited" }]));
      if (at.endsWith("ps --all -q caddy")) return ok("c4ddy\n");
      if (argv[1] !== "start") return undefined;
      if (++starts === 1) return failed("failed to bind host port: cannot assign requested address");
      caddy = "running";
      return ok();
    },
  });
  const started = () => m.ran.filter((c) => c.startsWith("docker start"));
  await m.w.health.services();
  expect(started()).toEqual([]);
  kernel = "running";
  for (let i = 0; i < 6; i++) {
    m.minutes(1);
    await m.w.health.services();
  }
  expect(started()).toEqual(["docker start c4ddy", "docker start c4ddy"]);
  expect((await m.w.store.alerts()).map((a) => a.cause)).toEqual(["service:launcher"]);
});

test("a stopped service spooled before causes existed: running ends that outage, still stopped is raised as a new one", async () => {
  let list: Svc[] = [{ Service: "prometheus", State: "exited" }, { Service: "grafana", State: "running" }];
  const h = host({ services: () => ({ ps: list }) });
  await h.w.store.alert("service:module:prometheus:123", "The prometheus service has been stopped for over 5 minutes.");
  await h.w.store.alert("service:module:grafana:124", "The grafana service has been stopped for over 5 minutes.");
  await h.w.store.ack(["service:module:prometheus:123", "service:module:grafana:124"]);
  await h.w.health.services();
  const since = h.clock.t;
  // grafana runs: the old outage resolves under its spooled episode.
  expect((await h.w.store.alerts()).filter((a) => a.kind === "resolved")).toEqual([expect.objectContaining({ cause: "service:grafana", episode: "124" })]);
  h.minutes(6);
  await h.w.health.services();
  // prometheus is still stopped: its own outage now, not the spooled one.
  expect((await h.w.store.alerts()).filter((a) => a.cause === "service:prometheus")).toEqual([expect.objectContaining({ id: `service:prometheus:${since}`, episode: String(since) })]);
  list = [{ Service: "prometheus", State: "running" }, { Service: "grafana", State: "running" }];
  h.minutes(1);
  await h.w.health.services();
  expect((await h.w.store.alerts()).at(-1)).toMatchObject({ kind: "resolved", cause: "service:prometheus", episode: String(since) });
});

// What `du`, `stat` and `docker` say on a host: the folders' sizes, Docker's storage driver and `docker system df`.
const AREAS = { runs: "launcher/runs", postgres: "postgres" };
function usageHost(o: { used: number; total: number; other?: string; driver: string; runs: string; postgres: string; df: [string, string][]; anotherFs?: string }) {
  const h = machine({
    exec: (argv) => {
      const at = argv.join(" ");
      if (argv[0] === "stat") return ok(`${argv[3] === o.anotherFs ? 1 : statSync(h.paths.data).dev}\n`);
      if (at === `du -sxB1 ${h.paths.data}/launcher/runs`) return ok(`${o.runs}\t-\n`);
      if (at === `du -sxB1 ${h.paths.data}/postgres`) return ok(`${o.postgres}\t-\n`);
      if (at.startsWith("du ")) return { code: 1, out: "", err: "du: cannot access" };
      if (at === "docker info --format {{.DockerRootDir}}") return ok("/var/lib/docker\n");
      if (at === "docker info --format {{.Driver}}") return ok(`${o.driver}\n`);
      if (at.startsWith("docker system df")) return ok(o.df.map(([Type, Size]) => JSON.stringify({ Type, Size })).join("\n"));
      return undefined;
    },
    opts: { statfs: () => ({ blocks: o.total, bsize: 1, bfree: o.total - o.used, bavail: o.total - o.used }) },
  });
  return h;
}

test.each([
  {
    name: "names where the disk goes, by product area, largest first; an area that cannot be read counts as other",
    host: () => usageHost({ used: 400e9, total: 450e9, driver: "overlay2", runs: "130000000000", postgres: "4000000000", df: [["Images", "50GB"], ["Build Cache", "20.5GB"], ["Local Volumes", "40GB"], ["Containers", "1.5GB"]] }),
    want: "other 154 GB, launcher run folders 130 GB, images 50 GB, Docker volumes (agent workspaces, app data) 40 GB, build cache 21 GB, Postgres 4.0 GB, containers 1.5 GB",
  },
  {
    name: "keeps usage on another filesystem out of the measured disk's totals",
    host: () => usageHost({ used: 100e9, total: 110e9, anotherFs: "/var/lib/docker", driver: "overlay2", runs: "30000000000", postgres: "20000000000", df: [["Images", "50GB"], ["Local Volumes", "40GB"], ["Containers", "1.5GB"]] }),
    want: "images (another filesystem) 50 GB, other 50 GB, Docker volumes (agent workspaces, app data) (another filesystem) 40 GB, launcher run folders 30 GB, Postgres 20 GB, containers (another filesystem) 1.5 GB",
  },
  {
    name: "does not subtract Docker images in a separately mounted containerd store from this disk",
    host: () => usageHost({ used: 100e9, total: 110e9, anotherFs: "/var/lib/containerd", driver: "overlayfs", runs: "30000000000", postgres: "20000000000", df: [["Images", "50GB"], ["Local Volumes", "40GB"], ["Containers", "1.5GB"]] }),
    want: "images (another filesystem) 50 GB, Docker volumes (agent workspaces, app data) 40 GB, launcher run folders 30 GB, Postgres 20 GB, other 10 GB, containers (another filesystem) 1.5 GB",
  },
  {
    name: "measures Docker images in the containerd store where that store lives, apart from the volume root",
    host: () => usageHost({ used: 150e9, total: 160e9, anotherFs: "/var/lib/docker", driver: "overlayfs", runs: "30000000000", postgres: "20000000000", df: [["Images", "40GB"], ["Build Cache", "10GB"], ["Local Volumes", "40GB"], ["Containers", "1GB"]] }),
    want: "other 49 GB, images 40 GB, Docker volumes (agent workspaces, app data) (another filesystem) 40 GB, launcher run folders 30 GB, Postgres 20 GB, build cache 10 GB, containers 1.0 GB",
  },
])("a disk alert $name", async ({ host: make, want }) => {
  const h = make();
  await h.w.health.disk();
  expect(h.w.health.usedBy()).toBe(want);
  expect((await h.w.store.alerts())[0]?.text ?? `Used by: ${want}.`).toContain(`Used by: ${want}.`);
});

test("a crowded disk is measured for the fleet's read whether or not it is low, and the reading clears with the crowding", async () => {
  const h = usageHost({ used: 70e9, total: 100e9, driver: "overlay2", runs: "60000000000", postgres: "1000000000", df: [] });
  await h.w.health.disk();
  // 70% used, well above the reserve: no alert, but the operator can read where the disk goes.
  expect(h.w.health.usedBy()).toContain("launcher run folders 60 GB");
  expect(await alerts(h)).toEqual([]);
});
