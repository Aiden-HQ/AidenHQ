// An update stuck in a phase is raised for the fleet by the updater's own health loop (it works while the kernel is down), and
// resolved once state.json records the phase ended; while the update has the services down on purpose, no down alert fires.
import { expect, test } from "bun:test";
import { checkPhases, createHealth, fileStore, routeWatch, withSettled, type HealthDeps, type UpdaterState } from "../../src/updater/index.ts";
import { memFs, state } from "./world.ts";

const DIR = "/var/lib/aidenhq/updater";
const T0 = Date.parse("2026-12-06T00:00:00.000Z");
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();

function setup(at: UpdaterState) {
  const fs = memFs([]);
  fs.files.set(`${DIR}/state.json`, JSON.stringify(at));
  return { fs, store: fileStore(DIR, fs) };
}

test("a phase past its deadline is raised once for its attempt, and resolved when the state records it ended", async () => {
  const w = setup(state("migrated", { dumpDue: true, dumped: true, phases: { stopped: iso(0), dumped: iso(1), migrated: iso(2) } }));
  await checkPhases(w.store, T0 + 20 * 60_000);
  expect(await w.store.alerts()).toEqual([]);
  await checkPhases(w.store, T0 + 33 * 60_000);
  await checkPhases(w.store, T0 + 40 * 60_000);
  const raised = await w.store.alerts();
  expect(raised.map((a) => a.id)).toEqual([`phase:migrated:${state("migrated").attempt}`]);
  expect(raised[0]?.text).toMatch(/at migrated for 31 minutes/);
  // The migration finished: the next phase's start is the evidence.
  w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("started", { dumpDue: true, dumped: true, phases: { stopped: iso(0), dumped: iso(1), migrated: iso(2), started: iso(41) } })));
  await checkPhases(w.store, T0 + 42 * 60_000);
  await checkPhases(w.store, T0 + 43 * 60_000);
  expect((await w.store.alerts()).map((a) => a.id)).toEqual([`phase:migrated:${state("migrated").attempt}`, `phase:migrated:${state("migrated").attempt}:resolved`]);
});

test("while an update has the kernel and services down, the health loop raises no down alert; once it settles they watch again", async () => {
  const w = setup(state("migrated", { dumpDue: true, dumped: true, phases: { migrated: iso(0) } }));
  let t = T0;
  const deps: HealthDeps = {
    store: w.store, now: () => t,
    disk: async () => ({ free: 100e9, reserve: 15e9, total: 200e9 }),
    prune: async () => undefined, live: async () => false, ready: async () => false, deadman: async () => null, ping: async () => undefined,
    services: async () => [{ name: "caddy", running: false, core: true }],
  };
  const health = createHealth(deps);
  for (let i = 0; i <= 10; i++, t += 60_000) await health.tick();
  expect((await w.store.alerts()).filter((a) => /^(live|service):/.test(a.id))).toEqual([]);
  w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("good", { settled: true })));
  for (let i = 0; i <= 6; i++, t += 60_000) await health.tick();
  expect((await w.store.alerts()).filter((a) => /^(live|service):/.test(a.id)).map((a) => a.id.split(":")[0])).toEqual(["live", "service"]);
});

test("no settings push, module restart or prune lands while an update is unfinished", async () => {
  const dir = (await import("node:fs")).mkdtempSync(`${(await import("node:os")).tmpdir()}/ahq-settled-`);
  const w = setup(state("migrated", { dumpDue: true, dumped: true }));
  let ran = false;
  await expect(withSettled(dir, w.store, async () => void (ran = true))).rejects.toThrow(/unfinished \(migrated\): it resumes first/);
  expect(ran).toBe(false);
  w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("good", { settled: true })));
  await withSettled(dir, w.store, async () => void (ran = true));
  expect(ran).toBe(true);
});

// The route watch, on the health loop's ticks: `answers` says what each check finds.
function watching(answers: () => { ok: true } | { ok: false; hop: string }, at: UpdaterState = state("good", { settled: true })) {
  const w = setup(at);
  let asked = 0;
  const watch = routeWatch(w.store, async () => (asked++, answers()));
  return { ...w, watch, asked: () => asked, ids: async () => (await w.store.alerts()).map((a) => a.id) };
}

test("a healthy route stays silent for an hour of ticks, checked every 15 minutes", async () => {
  const w = watching(() => ({ ok: true }));
  for (let min = 0; min <= 60; min++) await w.watch(T0 + min * 60_000);
  expect(w.asked()).toBe(5);
  expect(await w.ids()).toEqual([]);
});

test("two failed checks in a row raise one route incident naming the hop, and the first verified check resolves it", async () => {
  let ok = false;
  const w = watching(() => (ok ? { ok: true } : { ok: false, hop: "tailscale: no certificate" }));
  await w.watch(T0);
  expect(await w.ids()).toEqual([]);
  await w.watch(T0 + 15 * 60_000);
  await w.watch(T0 + 30 * 60_000);
  expect(await w.ids()).toEqual([`route:down:${T0}`]);
  expect((await w.store.alerts())[0]?.text).toContain("(tailscale: no certificate)");
  ok = true;
  await w.watch(T0 + 45 * 60_000);
  expect(await w.ids()).toEqual([`route:down:${T0}`, `route:down:${T0}:resolved`]);
});

test("a failure between two verified checks is one flap, not an incident", async () => {
  const answers = [false, true, false, true];
  const w = watching(() => (answers.shift() ? { ok: true } : { ok: false, hop: "cloudflare: tunnel not connected" }));
  for (let i = 0; i < 4; i++) await w.watch(T0 + i * 15 * 60_000);
  expect(await w.ids()).toEqual([]);
});

test("during an update the route is the update's to check: no look, and no failure counted", async () => {
  const w = watching(() => ({ ok: false, hop: "public: 203.0.113.7:443 not reachable from this host" }), state("migrated", { dumpDue: true, dumped: true }));
  await w.watch(T0);
  await w.watch(T0 + 15 * 60_000);
  expect(w.asked()).toBe(0);
  w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("good", { settled: true })));
  await w.watch(T0 + 30 * 60_000);
  expect(await w.ids()).toEqual([]);
});

test("a look an update started during counts for nothing", async () => {
  const w = setup(state("good", { settled: true }));
  let looks = 0;
  const watch = routeWatch(w.store, async () => {
    // The second look overlaps an update that takes the board down and settles again on a new attempt.
    if (++looks === 2) w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("good", { settled: true, attempt: "B2" })));
    return { ok: false, hop: "public: 203.0.113.7:443 not reachable from this host" };
  });
  await watch(T0);
  await watch(T0 + 15 * 60_000);
  expect(await w.store.alerts()).toEqual([]);
});

test("an update's route incident is the same cause: the watch raises no second one, and resolves an older updater's too", async () => {
  const w = watching(() => ({ ok: false, hop: "public: no certificate" }));
  await w.store.alert("route:down:A1", "route failed", "alert", { cause: "route:down", episode: "A1" });
  await w.watch(T0);
  await w.watch(T0 + 15 * 60_000);
  expect(await w.ids()).toEqual(["route:down:A1"]);
  const old = watching(() => ({ ok: true }));
  await old.store.alert("update:route:A1", "route failed", "alert", { cause: "update:route", episode: "A1" });
  await old.watch(T0);
  expect(await old.ids()).toEqual(["update:route:A1", "update:route:A1:resolved"]);
});

test("a phase raised for an attempt a newer one replaced is resolved", async () => {
  const w = setup(state("pulled", { attempt: "B2", phases: { pulled: iso(0) } }));
  await w.store.alert("phase:migrated:A1", "stuck", "alert", { cause: "phase:migrated", episode: "A1" });
  await checkPhases(w.store, T0 + 60_000);
  expect((await w.store.alerts()).map((a) => a.id)).toEqual(["phase:migrated:A1", "phase:migrated:A1:resolved"]);
});
