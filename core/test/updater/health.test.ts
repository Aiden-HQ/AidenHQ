import { expect, spyOn, test } from "bun:test";
import { every } from "../../src/kinds/index.ts";
import { composeServices, createHealth, diskUsage, fileStore, publicPing, type HealthDeps } from "../../src/updater/index.ts";
import { memFs } from "./world.ts";

function setup(o: { freeNow?: () => number; total?: number; usage?: () => Promise<string>; free?: readonly number[]; live?: () => boolean; ready?: boolean; deadman?: string | null; services?: () => { name: string; running: boolean; core: boolean }[]; tight?: () => Promise<void> } = {}) {
  const log: string[] = [];
  const store = fileStore("/var/lib/aidenhq/updater", memFs(log));
  const clock = { t: 1_000_000 };
  const calls: string[] = [];
  const free = [...(o.free ?? [100e9])];
  const deps: HealthDeps = {
    store, now: () => clock.t,
    disk: async () => ({ free: o.freeNow ? o.freeNow() : free.length > 1 ? (free.shift() ?? 0) : (free[0] ?? 0), reserve: 15e9, total: o.total ?? 100e9 }),
    prune: async () => void calls.push("prune"),
    live: async () => o.live?.() ?? true,
    ready: async () => o.ready ?? true,
    deadman: async () => o.deadman ?? null,
    ping: async (u) => void calls.push(`ping ${u}`),
    ...(o.usage ? { usage: o.usage } : {}),
    ...(o.services ? { services: async () => o.services?.() ?? [] } : {}),
    tight: async () => {
      calls.push("tight");
      await o.tight?.();
    },
  };
  const health = createHealth(deps);
  const alerts = async () => (await store.alerts()).map((a) => a.id.split(":")[0]);
  // `job` after `minutes` more, as serve's job list runs it.
  const at = async (minutes: number, job: "disk" | "live" | "services") => {
    clock.t += minutes * 60_000;
    await health[job]();
  };
  return { health, calls, alerts, at, store };
}

test("a job never runs over itself, and its failure is logged once per cause until it succeeds", async () => {
  const said: string[] = [];
  const err = spyOn(console, "error").mockImplementation((...a: unknown[]) => void said.push(a.join(" ")));
  let runs = 0;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const job = every("updater: test job", 5, async () => {
    runs++;
    if (runs === 1) await held;
    if (runs <= 3) throw new Error("docker did not answer");
  });
  await Bun.sleep(30);
  expect(runs).toBe(1);
  release();
  while (runs < 4) await Bun.sleep(5);
  job.stop();
  err.mockRestore();
  expect(said).toEqual(["updater: test job failed: docker did not answer"]);
});

test("free disk below the reserve prunes first, and alerts only if still low", async () => {
  const fixed = setup({ free: [5e9, 40e9] });
  await fixed.health.disk();
  expect(fixed.calls).toEqual(["prune"]);
  expect(await fixed.alerts()).toEqual([]);
  const still = setup({ free: [5e9, 6e9] });
  await still.health.disk();
  expect(still.calls).toEqual(["prune"]);
  expect(await still.alerts()).toEqual(["disk"]);
});

test("a low disk is one incident per filesystem episode, not every hour, resolved when room is back, raised again only after that", async () => {
  // Low for 2.5 hours, room again, then low again: two episodes, the first resolved.
  const disk = { free: 5e9 };
  const w = setup({ freeNow: () => disk.free });
  for (let i = 0; i < 10; i++) await w.at(15, "disk");
  const entries = async () => (await w.store.alerts()).map((a) => ({ kind: a.kind ?? "alert", cause: a.cause, episode: a.episode }));
  expect(await entries()).toEqual([{ kind: "alert", cause: "disk:data", episode: expect.any(String) }]);
  const first = (await entries())[0]?.episode;
  disk.free = 50e9;
  await w.at(15, "disk");
  expect(await entries()).toEqual([{ kind: "alert", cause: "disk:data", episode: first }, { kind: "resolved", cause: "disk:data", episode: first }]);
  disk.free = 5e9;
  await w.at(15, "disk");
  expect((await entries()).at(-1)).toMatchObject({ kind: "alert", cause: "disk:data" });
  expect((await entries()).at(-1)?.episode).not.toBe(first);
});

test("/live failing for 5 minutes alerts once, and an answer in between starts over", async () => {
  let up = false;
  const w = setup({ live: () => up });
  await w.health.live();
  await w.at(4, "live");
  expect(await w.alerts()).toEqual([]);
  await w.at(1, "live");
  await w.at(1, "live");
  expect(await w.alerts()).toEqual(["live"]);
  up = true;
  await w.at(1, "live");
  up = false;
  await w.at(1, "live");
  await w.at(4, "live");
  expect(await w.alerts()).toEqual(["live"]);
});

test("the dead-man ping resolves the name first: an internal address is refused, a public one is asked without following redirects", async () => {
  const got: string[] = [];
  const ping = (addresses: string[]) => publicPing({ lookup: async () => addresses, get: async (url, init) => void got.push(`${url} ${init.redirect}`) });
  await expect(ping(["10.0.0.5"])("https://ping.example.test/x")).rejects.toThrow("private address");
  await expect(ping(["8.8.8.8", "169.254.169.254"])("https://ping.example.test/x")).rejects.toThrow("not a public unicast");
  await expect(ping([])("https://ping.example.test/x")).rejects.toThrow("does not resolve");
  await expect(ping(["8.8.8.8"])("http://ping.example.test/x")).rejects.toThrow("must be https");
  expect(got).toEqual([]);
  await ping(["8.8.8.8"])("https://ping.example.test/x");
  expect(got).toEqual(["https://ping.example.test/x manual"]);
});

test("the dead-man ping goes every 5 minutes while the kernel is ready, and as soon as it is ready again", async () => {
  let t = 0;
  let ready = false;
  const pinged: number[] = [];
  const health = createHealth({ store: fileStore("/var/lib/aidenhq/updater", memFs([])), now: () => t, disk: async () => ({ free: 100e9, reserve: 15e9 }), prune: async () => undefined, live: async () => true, ready: async () => ready, deadman: async () => "https://ping.example.test/x", ping: async () => void pinged.push(t / 60_000) });
  // Asked each minute, as serve's job list runs it: not ready at first, then ready a minute later.
  for (let minute = 0; minute <= 11; minute++, t += 60_000) {
    ready = minute >= 1;
    await health.deadman();
  }
  expect(pinged).toEqual([1, 6, 11]);
  // A tick a moment early still pings: the external monitor is never left waiting another minute.
  t = 16 * 60_000 - 50;
  await health.deadman();
  expect(pinged.length).toBe(4);
});

test("a service stopped for 5 minutes is one incident per outage, resolved only when the listing shows it running, also across an updater restart", async () => {
  let list: { name: string; running: boolean; core: boolean }[] | undefined = [{ name: "caddy", running: false, core: true }, { name: "prometheus", running: true, core: false }, { name: "kernel", running: false, core: true }];
  const w = setup({ services: () => {
    if (!list) throw new Error("docker did not answer");
    return list;
  } });
  await w.health.services();
  await w.at(4, "services");
  expect(await w.store.alerts()).toEqual([]);
  await w.at(1, "services");
  await w.at(1, "services");
  const raised = await w.store.alerts();
  // A core service is critical; the kernel's own outage is `/live`'s.
  expect(raised).toEqual([expect.objectContaining({ id: "service:caddy:1000000", cause: "service:caddy", episode: "1000000", severity: "critical" })]);
  // A listing that fails is no recovery, nor a service the release no longer lists.
  list = undefined;
  await w.at(1, "services");
  list = [{ name: "prometheus", running: false, core: false }];
  await w.at(1, "services");
  expect((await w.store.alerts()).filter((a) => a.kind === "resolved")).toEqual([]);
  // A new updater (restarted) still knows the open outage from the spool, and resolves it on sight of the service running.
  const restarted = createHealth({ store: w.store, now: () => 2_000_000, disk: async () => ({ free: 100e9, reserve: 15e9 }), prune: async () => undefined, live: async () => true, ready: async () => true, deadman: async () => null, ping: async () => undefined, services: async () => [{ name: "caddy", running: true, core: true }] });
  await restarted.services();
  expect((await w.store.alerts()).at(-1)).toMatchObject({ id: "service:caddy:1000000:resolved", kind: "resolved", cause: "service:caddy", episode: "1000000" });
  await restarted.services();
  expect((await w.store.alerts()).filter((a) => a.kind === "resolved")).toHaveLength(1);
});

// What `du`, `stat` and `docker` say on a host: the device each path is on, Docker's storage driver, `docker system df`, and the sizes of the named folders.
function usageRun(o: { device?: (path: string) => string; driver: string; runs: string; postgres: string; df: [string, string][] }) {
  return async (argv: string[]) => {
    const at = argv.join(" ");
    if (argv[0] === "stat") return { code: 0, out: `${o.device?.(argv[3] ?? "") ?? "10"}\n`, err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/launcher/runs") return { code: 0, out: `${o.runs}\t/var/lib/aidenhq/launcher/runs\n`, err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/postgres") return { code: 0, out: `${o.postgres}\t/var/lib/aidenhq/postgres\n`, err: "" };
    if (at.startsWith("du ")) return { code: 1, out: "", err: "du: cannot access" };
    if (at === "docker info --format {{.DockerRootDir}}") return { code: 0, out: "/var/lib/docker\n", err: "" };
    if (at === "docker info --format {{.Driver}}") return { code: 0, out: `${o.driver}\n`, err: "" };
    return { code: 0, out: o.df.map(([Type, Size]) => JSON.stringify({ Type, Size })).join("\n"), err: "" };
  };
}
const AREAS = { "launcher run folders": "/var/lib/aidenhq/launcher/runs", Postgres: "/var/lib/aidenhq/postgres", dumps: "/var/lib/aidenhq/dumps" };
const only = (path: string) => (p: string) => (p === path ? "11" : "10");

test.each([
  {
    name: "names where the disk goes, by product area, largest first; an area that cannot be read counts as other",
    run: usageRun({ driver: "overlay2", runs: "130000000000", postgres: "4000000000", df: [["Images", "50GB"], ["Build Cache", "20.5GB"], ["Local Volumes", "40GB"], ["Containers", "1.5GB"]] }),
    total: 400e9,
    want: "other 154 GB, launcher run folders 130 GB, images 50 GB, Docker volumes (agent workspaces, app data) 40 GB, build cache 21 GB, Postgres 4.0 GB, containers 1.5 GB",
  },
  {
    name: "keeps usage on another filesystem out of the measured disk's totals",
    run: usageRun({ device: only("/var/lib/docker"), driver: "overlay2", runs: "30000000000", postgres: "20000000000", df: [["Images", "50GB"], ["Local Volumes", "40GB"], ["Containers", "1.5GB"]] }),
    total: 100e9,
    want: "images (another filesystem) 50 GB, other 50 GB, Docker volumes (agent workspaces, app data) (another filesystem) 40 GB, launcher run folders 30 GB, Postgres 20 GB, containers (another filesystem) 1.5 GB",
  },
  {
    name: "does not subtract Docker images in a separately mounted containerd store from this disk",
    run: usageRun({ device: only("/var/lib/containerd"), driver: "overlayfs", runs: "30000000000", postgres: "20000000000", df: [["Images", "50GB"], ["Local Volumes", "40GB"], ["Containers", "1.5GB"]] }),
    total: 100e9,
    want: "images (another filesystem) 50 GB, Docker volumes (agent workspaces, app data) 40 GB, launcher run folders 30 GB, Postgres 20 GB, other 10 GB, containers (another filesystem) 1.5 GB",
  },
  {
    // Docker's volume root moved to a second disk; its containerd image store stays on the measured one.
    name: "measures Docker images in the containerd store where that store lives, apart from the volume root",
    run: usageRun({ device: only("/var/lib/docker"), driver: "overlayfs", runs: "30000000000", postgres: "20000000000", df: [["Images", "40GB"], ["Build Cache", "10GB"], ["Local Volumes", "40GB"], ["Containers", "1GB"]] }),
    total: 150e9,
    want: "other 49 GB, images 40 GB, Docker volumes (agent workspaces, app data) (another filesystem) 40 GB, launcher run folders 30 GB, Postgres 20 GB, build cache 10 GB, containers 1.0 GB",
  },
])("a disk alert $name", async ({ run, total, want }) => {
  expect(await diskUsage(run, AREAS, total, 10)).toBe(want);
});

test("a disk alert carries the breakdown", async () => {
  const w = setup({ free: [5e9, 6e9], usage: async () => "other 154 GB, images 50 GB" });
  await w.health.disk();
  expect((await w.store.alerts())[0]?.text).toContain("Used by: other 154 GB, images 50 GB.");
});

test("an empty breakdown reads as no breakdown", async () => {
  const w = setup({ free: [30e9], usage: async () => "" });
  await w.health.disk();
  expect(w.health.usedBy()).toBeNull();
});

test("a crowded disk is measured for the fleet's read whether or not it is low, and the reading clears with the crowding", async () => {
  const w = setup({ free: [30e9, 60e9], usage: async () => "launcher run folders 60 GB, other 10 GB" });
  await w.health.disk();
  // 70% used, well above the reserve: no alert, but the operator can read where the disk goes.
  expect(w.health.usedBy()).toBe("launcher run folders 60 GB, other 10 GB");
  expect(await w.alerts()).toEqual([]);
  await w.at(15, "disk");
  expect(w.health.usedBy()).toBeNull();
});

// The tight sweep is DiskSpaceLow's `for: 15m` over 80% used, or the alert's forecast clause (6 h of falling samples while free is under half); it never touches the reserve prune.
test.each([
  { name: "a disk over 80% used for 15 minutes", free: [19e9], steps: 1, tight: true },
  { name: "a disk under 80% with no forecast", free: [21e9], steps: 1, tight: false },
  { name: "6 h of falling samples while free is under half", free: Array.from({ length: 24 }, (_, i) => 90e9 - i * 2e9), steps: 24, tight: true },
  { name: "a falling disk with under 6 h of samples", free: [80e9, 70e9, 60e9, 50e9, 40e9], steps: 4, tight: false },
])("$name runs the tight sweep: $tight", async ({ free, steps, tight }) => {
  const w = setup({ free, total: 100e9 });
  await w.health.disk();
  expect(w.calls).toEqual([]);
  for (let i = 0; i < steps; i++) {
    expect(w.calls).toEqual([]);
    await w.at(15, "disk");
  }
  expect(w.calls).toEqual(tight ? ["tight"] : []);
  expect(await w.alerts()).toEqual([]);
});

test("a reserve prune that fails still reads the disk again and raises the low-disk alert", async () => {
  const w = setup({ free: [5e9, 6e9] });
  const health = createHealth({ store: w.store, now: () => 1_000_000, disk: async () => ({ free: 5e9, reserve: 15e9, total: 100e9 }), prune: async () => { throw new Error("removing image sha256:x: storage driver failed"); }, live: async () => true, ready: async () => true, deadman: async () => null, ping: async () => undefined });
  await health.disk();
  expect(await w.alerts()).toEqual(["disk"]);
});

test("a stopped service spooled before causes existed: running ends that outage, still stopped is raised as a new one", async () => {
  let list = [{ name: "prometheus", running: false, core: false }, { name: "grafana", running: true, core: false }];
  const w = setup({ services: () => list });
  await w.store.alert("service:module:prometheus:123", "The prometheus service has been stopped for over 5 minutes.");
  await w.store.alert("service:module:grafana:124", "The grafana service has been stopped for over 5 minutes.");
  await w.store.ack(["service:module:prometheus:123", "service:module:grafana:124"]);
  await w.health.services();
  // grafana runs: the old outage resolves under its spooled episode.
  expect((await w.store.alerts()).filter((a) => a.kind === "resolved")).toEqual([expect.objectContaining({ cause: "service:grafana", episode: "124" })]);
  await w.at(6, "services");
  // prometheus is still stopped: its own outage now, not the spooled one.
  expect((await w.store.alerts()).filter((a) => a.cause === "service:prometheus")).toEqual([expect.objectContaining({ id: "service:prometheus:1000000", episode: "1000000" })]);
  list = [{ name: "prometheus", running: true, core: false }, { name: "grafana", running: true, core: false }];
  await w.at(1, "services");
  expect((await w.store.alerts()).at(-1)).toMatchObject({ kind: "resolved", cause: "service:prometheus", episode: "1000000" });
});
