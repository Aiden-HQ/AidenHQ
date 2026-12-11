import { expect, test } from "bun:test";
import { composeServices, createHealth, diskUsage, fileStore, publicPing, type HealthDeps } from "../../src/updater/index.ts";
import { memFs } from "./world.ts";

function setup(o: { freeNow?: () => number; total?: number; usage?: () => Promise<string>; free?: number[]; live?: () => boolean; ready?: boolean; deadman?: string | null; services?: () => { name: string; running: boolean; core: boolean }[]; reclaim?: (tight?: boolean) => Promise<void>; cache?: (tight?: boolean) => Promise<void> } = {}) {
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
    ...(o.reclaim ? { reclaim: async (tight?: boolean) => {
      calls.push(tight ? "reclaim tight" : "reclaim");
      await o.reclaim?.(tight);
    } } : {}),
    ...(o.cache ? { cache: async (tight?: boolean) => {
      calls.push(tight ? "cache tight" : "cache");
      await o.cache?.(tight);
    } } : {}),
  };
  const health = createHealth(deps);
  const alerts = async () => (await store.alerts()).map((a) => a.id.split(":")[0]);
  const at = async (minutes: number) => {
    clock.t += minutes * 60_000;
    await health.tick();
  };
  return { health, calls, alerts, at, store };
}

test("the Docker reclaim runs every four hours, and a failed one never stops the tick", async () => {
  const w = setup({ deadman: "https://ping.example.test/x", reclaim: async () => {
    throw new Error("boom");
  } });
  const reclaims = () => w.calls.filter((x) => x === "reclaim").length;
  await w.health.tick();
  await w.health.tick();
  expect(reclaims()).toBe(1);
  await w.at(3 * 60);
  expect(reclaims()).toBe(1);
  await w.at(60);
  expect(reclaims()).toBe(2);
  // The tick carried on past the failure: each later tick reached the dead-man ping.
  expect(w.calls.filter((x) => x.startsWith("ping")).length).toBe(3);
});

test("free disk below the reserve prunes first, and alerts only if still low", async () => {
  const fixed = setup({ free: [5e9, 40e9] });
  await fixed.health.tick();
  expect(fixed.calls).toEqual(["prune"]);
  expect(await fixed.alerts()).toEqual([]);
  const still = setup({ free: [5e9, 6e9] });
  await still.health.tick();
  expect(still.calls).toEqual(["prune"]);
  expect(await still.alerts()).toEqual(["disk"]);
});

test("a low disk is one incident per filesystem episode, not every hour, resolved when room is back, raised again only after that", async () => {
  // Low for 2.5 hours, room again, then low again: two episodes, the first resolved.
  const disk = { free: 5e9 };
  const w = setup({ freeNow: () => disk.free });
  for (let i = 0; i < 10; i++) await w.at(15);
  const entries = async () => (await w.store.alerts()).map((a) => ({ kind: a.kind ?? "alert", cause: a.cause, episode: a.episode }));
  expect(await entries()).toEqual([{ kind: "alert", cause: "disk:data", episode: expect.any(String) }]);
  const first = (await entries())[0]?.episode;
  disk.free = 50e9;
  await w.at(15);
  expect(await entries()).toEqual([{ kind: "alert", cause: "disk:data", episode: first }, { kind: "resolved", cause: "disk:data", episode: first }]);
  disk.free = 5e9;
  await w.at(15);
  expect((await entries()).at(-1)).toMatchObject({ kind: "alert", cause: "disk:data" });
  expect((await entries()).at(-1)?.episode).not.toBe(first);
});

test("/live failing for 5 minutes alerts once, and an answer in between starts over", async () => {
  let up = false;
  const w = setup({ live: () => up });
  await w.health.tick();
  await w.at(4);
  expect(await w.alerts()).toEqual([]);
  await w.at(1);
  await w.at(1);
  expect(await w.alerts()).toEqual(["live"]);
  up = true;
  await w.at(1);
  up = false;
  await w.at(1);
  await w.at(4);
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

test("a service stopped for 5 minutes is one incident per outage, resolved only when the listing shows it running, also across an updater restart", async () => {
  let list: { name: string; running: boolean; core: boolean }[] | undefined = [{ name: "caddy", running: false, core: true }, { name: "prometheus", running: true, core: false }, { name: "kernel", running: false, core: true }];
  const w = setup({ services: () => {
    if (!list) throw new Error("docker did not answer");
    return list;
  } });
  await w.health.tick();
  await w.at(4);
  expect(await w.store.alerts()).toEqual([]);
  await w.at(1);
  await w.at(1);
  const raised = await w.store.alerts();
  // A core service is critical; the kernel's own outage is `/live`'s.
  expect(raised).toEqual([expect.objectContaining({ id: "service:caddy:1000000", cause: "service:caddy", episode: "1000000", severity: "critical" })]);
  // A listing that fails is no recovery, nor a service the release no longer lists.
  list = undefined;
  await w.at(1);
  list = [{ name: "prometheus", running: false, core: false }];
  await w.at(1);
  expect((await w.store.alerts()).filter((a) => a.kind === "resolved")).toEqual([]);
  // A new updater (restarted) still knows the open outage from the spool, and resolves it on sight of the service running.
  const restarted = createHealth({ store: w.store, now: () => 2_000_000, disk: async () => ({ free: 100e9, reserve: 15e9 }), prune: async () => undefined, live: async () => true, ready: async () => true, deadman: async () => null, ping: async () => undefined, services: async () => [{ name: "caddy", running: true, core: true }] });
  await restarted.tick();
  expect((await w.store.alerts()).at(-1)).toMatchObject({ id: "service:caddy:1000000:resolved", kind: "resolved", cause: "service:caddy", episode: "1000000" });
  await restarted.tick();
  expect((await w.store.alerts()).filter((a) => a.kind === "resolved")).toHaveLength(1);
});

test("a disk alert names where the disk goes, by product area, largest first; an area that cannot be read counts as other", async () => {
  const run = async (argv: string[]) => {
    const at = argv.join(" ");
    if (argv[0] === "stat") return { code: 0, out: "10\n", err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/launcher/runs") return { code: 0, out: "130000000000\t/var/lib/aidenhq/launcher/runs\n", err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/postgres") return { code: 0, out: "4000000000\t/var/lib/aidenhq/postgres\n", err: "" };
    if (at.startsWith("du ")) return { code: 1, out: "", err: "du: cannot access" };
    if (at === "docker info --format {{.DockerRootDir}}") return { code: 0, out: "/var/lib/docker\n", err: "" };
    if (at === "docker info --format {{.Driver}}") return { code: 0, out: "overlay2\n", err: "" };
    return { code: 0, out: [{ Type: "Images", Size: "50GB" }, { Type: "Build Cache", Size: "20.5GB" }, { Type: "Local Volumes", Size: "40GB" }, { Type: "Containers", Size: "1.5GB" }].map((r) => JSON.stringify(r)).join("\n"), err: "" };
  };
  const where = await diskUsage(run, { "launcher run folders": "/var/lib/aidenhq/launcher/runs", Postgres: "/var/lib/aidenhq/postgres", dumps: "/var/lib/aidenhq/dumps" }, 400e9, 10);
  expect(where).toBe("other 154 GB, launcher run folders 130 GB, images 50 GB, Docker volumes (agent workspaces, app data) 40 GB, build cache 21 GB, Postgres 4.0 GB, containers 1.5 GB");
  const w = setup({ free: [5e9, 6e9], usage: async () => where });
  await w.health.tick();
  expect((await w.store.alerts())[0]?.text).toContain(`Used by: ${where}.`);
});

test("a disk alert keeps usage on another filesystem out of the measured disk's totals", async () => {
  const run = async (argv: string[]) => {
    const at = argv.join(" ");
    if (argv[0] === "stat") return { code: 0, out: `${argv[3] === "/var/lib/docker" ? "11" : "10"}\n`, err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/launcher/runs") return { code: 0, out: "30000000000\t/var/lib/aidenhq/launcher/runs\n", err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/postgres") return { code: 0, out: "20000000000\t/var/lib/aidenhq/postgres\n", err: "" };
    if (at.startsWith("du ")) return { code: 1, out: "", err: "du: cannot access" };
    if (at === "docker info --format {{.DockerRootDir}}") return { code: 0, out: "/var/lib/docker\n", err: "" };
    if (at === "docker info --format {{.Driver}}") return { code: 0, out: "overlay2\n", err: "" };
    return { code: 0, out: [{ Type: "Images", Size: "50GB" }, { Type: "Local Volumes", Size: "40GB" }, { Type: "Containers", Size: "1.5GB" }].map((r) => JSON.stringify(r)).join("\n"), err: "" };
  };
  const where = await diskUsage(run, { "launcher run folders": "/var/lib/aidenhq/launcher/runs", Postgres: "/var/lib/aidenhq/postgres", dumps: "/var/lib/aidenhq/dumps" }, 100e9, 10);
  expect(where).toBe("images (another filesystem) 50 GB, other 50 GB, Docker volumes (agent workspaces, app data) (another filesystem) 40 GB, launcher run folders 30 GB, Postgres 20 GB, containers (another filesystem) 1.5 GB");
});

test("Docker images in a separately mounted containerd store are not subtracted from this disk", async () => {
  const run = async (argv: string[]) => {
    const at = argv.join(" ");
    if (argv[0] === "stat") return { code: 0, out: `${argv[3] === "/var/lib/containerd" ? "11" : "10"}\n`, err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/launcher/runs") return { code: 0, out: "30000000000\t/var/lib/aidenhq/launcher/runs\n", err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/postgres") return { code: 0, out: "20000000000\t/var/lib/aidenhq/postgres\n", err: "" };
    if (at.startsWith("du ")) return { code: 1, out: "", err: "du: cannot access" };
    if (at === "docker info --format {{.DockerRootDir}}") return { code: 0, out: "/var/lib/docker\n", err: "" };
    if (at === "docker info --format {{.Driver}}") return { code: 0, out: "overlayfs\n", err: "" };
    return { code: 0, out: [{ Type: "Images", Size: "50GB" }, { Type: "Local Volumes", Size: "40GB" }, { Type: "Containers", Size: "1.5GB" }].map((r) => JSON.stringify(r)).join("\n"), err: "" };
  };
  const where = await diskUsage(run, { "launcher run folders": "/var/lib/aidenhq/launcher/runs", Postgres: "/var/lib/aidenhq/postgres", dumps: "/var/lib/aidenhq/dumps" }, 100e9, 10);
  expect(where).toBe("images (another filesystem) 50 GB, Docker volumes (agent workspaces, app data) 40 GB, launcher run folders 30 GB, Postgres 20 GB, other 10 GB, containers (another filesystem) 1.5 GB");
});

test("Docker images in the containerd store are measured where that store lives, apart from the volume root", async () => {
  const run = async (argv: string[]) => {
    const at = argv.join(" ");
    // Docker's volume root moved to a second disk; its containerd image store stays on the measured one.
    if (argv[0] === "stat") return { code: 0, out: `${argv[3] === "/var/lib/docker" ? "11" : "10"}\n`, err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/launcher/runs") return { code: 0, out: "30000000000\t/var/lib/aidenhq/launcher/runs\n", err: "" };
    if (at === "du -sxB1 /var/lib/aidenhq/postgres") return { code: 0, out: "20000000000\t/var/lib/aidenhq/postgres\n", err: "" };
    if (at.startsWith("du ")) return { code: 1, out: "", err: "du: cannot access" };
    if (at === "docker info --format {{.DockerRootDir}}") return { code: 0, out: "/var/lib/docker\n", err: "" };
    if (at === "docker info --format {{.Driver}}") return { code: 0, out: "overlayfs\n", err: "" };
    return { code: 0, out: [{ Type: "Images", Size: "40GB" }, { Type: "Build Cache", Size: "10GB" }, { Type: "Local Volumes", Size: "40GB" }, { Type: "Containers", Size: "1GB" }].map((r) => JSON.stringify(r)).join("\n"), err: "" };
  };
  const where = await diskUsage(run, { "launcher run folders": "/var/lib/aidenhq/launcher/runs", Postgres: "/var/lib/aidenhq/postgres", dumps: "/var/lib/aidenhq/dumps" }, 150e9, 10);
  expect(where).toBe("other 49 GB, images 40 GB, Docker volumes (agent workspaces, app data) (another filesystem) 40 GB, launcher run folders 30 GB, Postgres 20 GB, build cache 10 GB, containers 1.0 GB");
});

test("an empty breakdown reads as no breakdown", async () => {
  const w = setup({ free: [30e9], usage: async () => "" });
  await w.health.tick();
  expect(w.health.usedBy()).toBeNull();
});

test("a crowded disk is measured for the fleet's read whether or not it is low, and the reading clears with the crowding", async () => {
  const w = setup({ free: [30e9, 60e9], usage: async () => "launcher run folders 60 GB, other 10 GB" });
  await w.health.tick();
  // 70% used, well above the reserve: no alert, but the operator can read where the disk goes.
  expect(w.health.usedBy()).toBe("launcher run folders 60 GB, other 10 GB");
  expect(await w.alerts()).toEqual([]);
  await w.at(16);
  expect(w.health.usedBy()).toBeNull();
});

test("a disk over 80% used for 15 minutes runs the no-age reclaim, leaving the reserve prune alone", async () => {
  const w = setup({ free: [19e9], total: 100e9, reclaim: async () => undefined, cache: async () => undefined });
  await w.health.tick();
  // DiskSpaceLow's `for: 15m`: the first reading over 80% is not yet the alert.
  expect(w.calls).not.toContain("reclaim tight");
  await w.at(15);
  expect(w.calls).toContain("reclaim tight");
  expect(w.calls).toContain("cache tight");
  expect(w.calls).not.toContain("prune");
  expect(await w.alerts()).toEqual([]);
});

test("a disk under 80% with no forecast takes no no-age reclaim", async () => {
  const w = setup({ free: [21e9], total: 100e9, reclaim: async () => undefined, cache: async () => undefined });
  await w.health.tick();
  expect(w.calls).not.toContain("reclaim tight");
  expect(w.calls).not.toContain("cache tight");
  expect(w.calls).not.toContain("prune");
});

test("6 h of falling samples trigger the alert's forecast clause while free is under half", async () => {
  const free = Array.from({ length: 24 }, (_, i) => 90e9 - i * 2e9);
  const w = setup({ free, total: 100e9, reclaim: async () => undefined, cache: async () => undefined });
  await w.health.tick();
  for (let i = 0; i < 23; i++) await w.at(15);
  expect(w.calls).not.toContain("reclaim tight");
  await w.at(15);
  expect(w.calls).toContain("reclaim tight");
});

test("a falling disk with under 6 h of samples leaves the forecast clause inert", async () => {
  const w = setup({ free: [80e9, 70e9, 60e9, 50e9, 40e9], total: 100e9, reclaim: async () => undefined, cache: async () => undefined });
  await w.health.tick();
  for (let i = 0; i < 4; i++) await w.at(15);
  expect(w.calls).not.toContain("reclaim tight");
});

test("a sweep still running at the next disk tick does not postpone the reserve prune", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  // 19 GB free (81% used) for 15 minutes starts the tight sweep; the next tick reads 10 GB, below the 15 GB reserve.
  const w = setup({ free: [19e9, 19e9, 10e9, 10e9, 10e9], total: 100e9, reclaim: (tight) => (tight ? held : Promise.resolve()), cache: async () => undefined });
  await w.health.tick();
  w.calls.length = 0;
  const sweep = w.at(15);
  while (!w.calls.includes("reclaim tight")) await new Promise((resolve) => setTimeout(resolve, 1));
  await w.at(15);
  expect(w.calls).toContain("prune");
  expect(await w.alerts()).toContain("disk");
  release();
  await sweep;
});

test("a reserve prune that fails still reads the disk again and raises the low-disk alert", async () => {
  const w = setup({ free: [5e9, 6e9] });
  const health = createHealth({ store: w.store, now: () => 1_000_000, disk: async () => ({ free: 5e9, reserve: 15e9, total: 100e9 }), prune: async () => { throw new Error("removing image sha256:x: storage driver failed"); }, live: async () => true, ready: async () => true, deadman: async () => null, ping: async () => undefined });
  await health.tick();
  expect(await w.alerts()).toEqual(["disk"]);
});

test("a stopped service spooled before causes existed: running ends that outage, still stopped is raised as a new one", async () => {
  let list = [{ name: "prometheus", running: false, core: false }, { name: "grafana", running: true, core: false }];
  const w = setup({ services: () => list });
  await w.store.alert("service:module:prometheus:123", "The prometheus service has been stopped for over 5 minutes.");
  await w.store.alert("service:module:grafana:124", "The grafana service has been stopped for over 5 minutes.");
  await w.store.ack(["service:module:prometheus:123", "service:module:grafana:124"]);
  await w.health.tick();
  // grafana runs: the old outage resolves under its spooled episode.
  expect((await w.store.alerts()).filter((a) => a.kind === "resolved")).toEqual([expect.objectContaining({ cause: "service:grafana", episode: "124" })]);
  await w.at(6);
  // prometheus is still stopped: its own outage now, not the spooled one.
  expect((await w.store.alerts()).filter((a) => a.cause === "service:prometheus")).toEqual([expect.objectContaining({ id: "service:prometheus:1000000", episode: "1000000" })]);
  list = [{ name: "prometheus", running: true, core: false }, { name: "grafana", running: true, core: false }];
  await w.at(1);
  expect((await w.store.alerts()).at(-1)).toMatchObject({ kind: "resolved", cause: "service:prometheus", episode: "1000000" });
});
