import { expect, test } from "bun:test";
import { composeServices, createHealth, fileStore, publicPing, type HealthDeps } from "../../src/updater/index.ts";
import { memFs } from "./world.ts";

function setup(o: { free?: number[]; live?: () => boolean; ready?: boolean; deadman?: string | null; services?: () => { name: string; running: boolean; core: boolean }[] } = {}) {
  const log: string[] = [];
  const store = fileStore("/var/lib/aidenhq/updater", memFs(log));
  const clock = { t: 1_000_000 };
  const calls: string[] = [];
  const free = [...(o.free ?? [100e9])];
  const deps: HealthDeps = {
    store, now: () => clock.t,
    disk: async () => ({ free: free.length > 1 ? (free.shift() ?? 0) : (free[0] ?? 0), reserve: 15e9 }),
    prune: async () => void calls.push("prune"),
    live: async () => o.live?.() ?? true,
    ready: async () => o.ready ?? true,
    deadman: async () => o.deadman ?? null,
    ping: async (u) => void calls.push(`ping ${u}`),
    ...(o.services ? { services: async () => o.services?.() ?? [] } : {}),
  };
  const health = createHealth(deps);
  const alerts = async () => (await store.alerts()).map((a) => a.id.split(":")[0]);
  const at = async (minutes: number) => {
    clock.t += minutes * 60_000;
    await health.tick();
  };
  return { health, calls, alerts, at, store };
}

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

test("a service stopped for 5 minutes alerts once per episode, a core one apart from a module's", async () => {
  let list = [{ name: "caddy", running: false, core: true }, { name: "prometheus", running: true, core: false }, { name: "kernel", running: false, core: true }];
  const w = setup({ services: () => list });
  await w.health.tick();
  await w.at(4);
  expect(await w.alerts()).toEqual([]);
  await w.at(1);
  await w.at(1);
  expect(await w.alerts()).toEqual(["service"]);
  expect((await w.store.alerts()).map((a) => a.id.split(":").slice(0, 3).join(":"))).toEqual(["service:core:caddy"]);
  list = [{ name: "caddy", running: true, core: true }, { name: "prometheus", running: false, core: false }];
  await w.at(1);
  await w.at(6);
  expect((await w.store.alerts()).map((a) => a.id.split(":").slice(0, 3).join(":"))).toEqual(["service:core:caddy", "service:module:prometheus"]);
});
