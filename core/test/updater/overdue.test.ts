// While an update is unfinished the updater's background jobs (settings pushes, module restarts, the prune, the package convergence)
// wait for it: they run under `settledJob`, which refuses until state.json records the update ended. An update stuck in a phase is
// raised by the updater's own health loop and resolved once the state records it ended; while the update has the kernel and services
// down on purpose no down alert fires; and the route watch (serve's 15-minute job) raises one incident per two failed looks.
import { expect, test } from "bun:test";
import { fileStore } from "../../src/updater/index.ts";
import { machine, ok, type Reply } from "./wire-world.ts";
import { state } from "./world.ts";

const T0 = Date.parse("2026-12-06T00:00:00.000Z");
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const MIN = 60_000;
const READY: Reply = { status: 200, body: "aidenhq-ready core-2026.12.20" };

// A machine whose board is `up()` or not (nothing listens when it is not), with the route watch's looks counted.
function watching(o: { up?: () => boolean; onLook?: (n: number) => void; services?: () => string } = {}) {
  let looks = 0;
  const m = machine({
    start: T0,
    exec: (argv) => {
      const at = argv.join(" ");
      if (at === "ss -ltnH") {
        o.onLook?.(++looks);
        return o.up?.() === false ? ok("") : ok("LISTEN 0 4096 127.0.0.1:3121 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:3130 0.0.0.0:*");
      }
      if (at.endsWith("ps --all --format json")) return ok(o.services?.() ?? "");
      if (at.endsWith("config --services")) return ok("");
      return undefined;
    },
    http: (url) => {
      if (url === "http://127.0.0.1:3121/ready") return READY;
      if (url.endsWith("/api/sign-in")) return { status: 200, body: '{"login":"password","issuer":null}' };
      if (url.endsWith("/v1/signin/routes")) return { status: 200, body: JSON.stringify({ callbacks: ["/callback"] }) };
      if (url.includes("?probe=1")) return { status: 400, body: "Sign-in failed" };
      return undefined;
    },
  });
  return { ...m, looks: () => looks, set: (at: Parameters<typeof state>[0], extra: Parameters<typeof state>[1] = {}) => fileStore(m.dir).write(state(at, extra)) };
}

test("no settings push, module restart or prune lands while an update is unfinished", async () => {
  const x = watching();
  await x.set("migrated", { dumpDue: true, dumped: true });
  let ran = false;
  await expect(x.w.settledJob(async () => void (ran = true))).rejects.toThrow(/unfinished \(migrated\): it resumes first/);
  expect(ran).toBe(false);
  await x.set("good", { settled: true });
  await x.w.settledJob(async () => void (ran = true));
  expect(ran).toBe(true);
});

test("a phase past its deadline is raised once for its attempt, and resolved when the state records it ended", async () => {
  const x = watching();
  await x.set("migrated", { dumpDue: true, dumped: true, phases: { stopped: iso(0), dumped: iso(1), migrated: iso(2) } });
  x.clock.t = T0 + 20 * MIN;
  await x.w.phases();
  expect(await x.w.store.alerts()).toEqual([]);
  x.clock.t = T0 + 33 * MIN;
  await x.w.phases();
  x.clock.t = T0 + 40 * MIN;
  await x.w.phases();
  const raised = await x.w.store.alerts();
  const attempt = state("migrated").attempt;
  expect(raised.map((a) => a.id)).toEqual([`phase:migrated:${attempt}`]);
  expect(raised[0]?.text).toMatch(/at migrated for 31 minutes/);
  // The migration finished: the next phase's start is the evidence.
  await x.set("started", { dumpDue: true, dumped: true, phases: { stopped: iso(0), dumped: iso(1), migrated: iso(2), started: iso(41) } });
  x.clock.t = T0 + 42 * MIN;
  await x.w.phases();
  x.clock.t = T0 + 43 * MIN;
  await x.w.phases();
  expect(await x.ids()).toEqual([`phase:migrated:${attempt}`, `phase:migrated:${attempt}:resolved`]);
});

test("a phase raised for an attempt a newer one replaced is resolved", async () => {
  const x = watching();
  await x.set("pulled", { attempt: "B2", phases: { pulled: iso(0) } });
  await x.w.store.alert("phase:migrated:A1", "stuck", "alert", { cause: "phase:migrated", episode: "A1" });
  x.clock.t = T0 + MIN;
  await x.w.phases();
  expect(await x.ids()).toEqual(["phase:migrated:A1", "phase:migrated:A1:resolved"]);
});

test("a verified phase is given the updater binary's download budget before it is called stuck", async () => {
  const x = watching();
  await x.set("verified", { phases: { verified: iso(0) } });
  x.clock.t = T0 + 50 * MIN;
  await x.w.phases();
  expect(await x.w.store.alerts()).toEqual([]);
});

test("while an update has the kernel and services down, the health loop raises no down alert; once it settles they watch again", async () => {
  const x = watching({ services: () => JSON.stringify([{ Service: "caddy", State: "exited" }]) });
  await x.set("migrated", { dumpDue: true, dumped: true, phases: { migrated: iso(0) } });
  const minute = async () => (await x.w.health.live(), await x.w.health.services());
  for (let i = 0; i <= 10; i++, x.minutes(1)) await minute();
  expect((await x.w.store.alerts()).filter((a) => /^(live|service):/.test(a.id))).toEqual([]);
  await x.set("good", { settled: true });
  for (let i = 0; i <= 6; i++, x.minutes(1)) await minute();
  expect((await x.w.store.alerts()).filter((a) => /^(live|service):/.test(a.id)).map((a) => a.id.split(":")[0])).toEqual(["live", "service"]);
});

test("two failed checks in a row raise one route incident naming the hop, and the first verified check resolves it", async () => {
  let up = false;
  const x = watching({ up: () => up });
  await x.set("good", { settled: true });
  await x.w.route(T0);
  expect(await x.ids()).toEqual([]);
  await x.w.route(T0 + 15 * MIN);
  await x.w.route(T0 + 30 * MIN);
  expect(await x.ids()).toEqual([`route:down:${T0}`]);
  expect((await x.w.store.alerts())[0]?.text).toContain("local: nothing listens on 3121");
  up = true;
  await x.w.route(T0 + 45 * MIN);
  expect(await x.ids()).toEqual([`route:down:${T0}`, `route:down:${T0}:resolved`]);
});

test("a failure between two verified checks is one flap, not an incident", async () => {
  const answers = [false, true, false, true];
  const x = watching({ up: () => answers.shift() ?? true });
  await x.set("good", { settled: true });
  for (let i = 0; i < 4; i++) await x.w.route(T0 + i * 15 * MIN);
  expect(await x.ids()).toEqual([]);
});

test("during an update the route is the update's to check: no look, and no failure counted", async () => {
  const x = watching({ up: () => false });
  await x.set("migrated", { dumpDue: true, dumped: true });
  await x.w.route(T0);
  await x.w.route(T0 + 15 * MIN);
  expect(x.looks()).toBe(0);
  await x.set("good", { settled: true });
  await x.w.route(T0 + 30 * MIN);
  expect(await x.ids()).toEqual([]);
});

test("a look an update started during counts for nothing", async () => {
  // The second look overlaps an update that takes the board down and settles again on a new attempt.
  const x = watching({ up: () => false, onLook: (n) => n === 2 && void fileStore(x.dir).write(state("good", { settled: true, attempt: "B2" })) });
  await x.set("good", { settled: true });
  await x.w.route(T0);
  await x.w.route(T0 + 15 * MIN);
  expect(await x.w.store.alerts()).toEqual([]);
});

test("an update's route incident is the same cause: the watch raises no second one, and resolves an older updater's too", async () => {
  const x = watching({ up: () => false });
  await x.set("good", { settled: true });
  await x.w.store.alert("route:down:A1", "route failed", "alert", { cause: "route:down", episode: "A1" });
  await x.w.route(T0);
  await x.w.route(T0 + 15 * MIN);
  expect(await x.ids()).toEqual(["route:down:A1"]);
  const old = watching();
  await old.set("good", { settled: true });
  await old.w.store.alert("update:route:A1", "route failed", "alert", { cause: "update:route", episode: "A1" });
  await old.w.route(T0);
  expect(await old.ids()).toEqual(["update:route:A1", "update:route:A1:resolved"]);
});
