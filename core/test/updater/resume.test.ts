// The upgrade shell against a recording Host and an in-memory Fs: every phase resumes to a defined state, migrate never
// runs again once it applied, the dump is restored at most once, and from `reopening` on nothing rolls back (the plan's Review Focus 2 and 4).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toPersonProblem } from "../../src/text/index.ts";
import { AppsStopped, Busy, Refused, Restart, archKey, fileStore, repair, resume, runUpgrade, wire, withLock, type UpdaterState } from "../../src/updater/index.ts";
import { Killed, PREVIOUS, TARGET, fakeHost, h, manifest, memFs, sha256, source, state } from "./world.ts";

const DIR = "/var/lib/aidenhq/updater";
// Running PREVIOUS (settled) unless a test records another state, or none (null).
const RUNNING = state("good", { to: PREVIOUS, from: null, settled: true });
function setup(at: UpdaterState | null = RUNNING, o: { installed?: number } = {}) {
  const log: string[] = [];
  const fs = memFs(log);
  const store = fileStore(DIR, fs, () => new Date("2026-12-06T00:00:00Z"));
  if (at) fs.files.set(`${DIR}/state.json`, JSON.stringify(at));
  const host = fakeHost(log, o);
  const hostCalls = () => log.filter((l) => !/^(write|rename|fsyncDir) /.test(l));
  // What each alert was about: an update incident's id is `update:<what>:<attempt>`, a notice's `<release>:<attempt>:<what>`.
  const alertIds = async () => (await store.alerts()).map((a) => (a.id.startsWith("route:") ? "route" : a.id.startsWith("update:") ? a.id.split(":")[1] : a.id.split(":").at(-1)));
  return { log, fs, store, host, hostCalls, alertIds };
}
const opts = { origin: "kernel" as const, manifestSha256: h("9") };
// With a dump due every writer is quiesced before it, the held release is checked through its route before it opens, and the
// module services and apps start again only after /ready.
const UP = `up ${TARGET.release}`;
const OPEN = [`open ${TARGET.release}`, "ready"];
const SETTLE = [UP, "resumeApps", "verifyRoute", "prune"];
// A running release drains first, while the board serves: the stop follows as soon as nothing runs.
const UPGRADE = ["selfDigest", "packages", "installedSchema", "missingImageBytes", "pruneDumps 2", "disk", "dbBytes", "pull", "drain", "busy", "quiesce", "dump", "migrate", UP, "prepared", `heldChecks ${TARGET.release}`, ...OPEN, ...SETTLE];
const AT = (c: string) => UPGRADE.indexOf(c);
const BACK = [`up ${PREVIOUS.release}`, "ready", "resumeApps"];
// Before a restore every launcher box stops too, as the manual restore does: the database is dropped under them.
const RESTORE = ["quiesce all", "restoreEnded", "restoreDump"];

describe("runUpgrade", () => {
  test("a two-release schema upgrade (17 to 19) dumps, migrates once and reopens", async () => {
    const w = setup();
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "good", settled: true, dumped: true, from: { release: PREVIOUS.release } });
    expect(w.hostCalls()).toEqual(UPGRADE);
    expect(await w.alertIds()).toEqual(["good"]);
  });

  test("a due dump prunes to two generations before its room check, retries after pruning to the current one, and nothing is pruned when none is due", async () => {
    const w = setup(RUNNING, { installed: 48 });
    await runUpgrade(w.host, w.store, { ...TARGET, schema: 48 }, opts);
    expect(w.hostCalls().filter((c) => c.startsWith("pruneDumps"))).toEqual([]);
    const tight = setup();
    let reads = 0;
    // The first read is short of room; once only the current generation is kept, the second has enough.
    tight.host.disk = async () => ({ free: ++reads === 1 ? 1e9 : 500e9, total: 1000e9 });
    expect(await runUpgrade(tight.host, tight.store, TARGET, opts)).toMatchObject({ phase: "good" });
    expect(tight.hostCalls().filter((c) => c.startsWith("pruneDumps"))).toEqual(["pruneDumps 2", "pruneDumps 1"]);
    expect(tight.hostCalls().indexOf("pruneDumps 1")).toBeLessThan(tight.hostCalls().indexOf("quiesce"));
  });

  test("a dump is due whenever the target's ledger differs from the database's, a squash's fewer rows included", async () => {
    for (const [installed, dumped] of [[47, true], [48, false], [50, true]] as const) {
      const w = setup(RUNNING, { installed });
      await runUpgrade(w.host, w.store, { ...TARGET, schema: 48 }, opts);
      expect(w.hostCalls().includes("dump")).toBe(dumped);
    }
  });

  test("an upgrade converges the package pins once, before the pull; a converged host still reaches good", async () => {
    const w = setup();
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good", settled: true });
    expect(w.hostCalls()).toEqual(UPGRADE);
    expect(w.hostCalls().filter((c) => c === "packages")).toHaveLength(1);
    expect(AT("packages")).toBeLessThan(AT("pull"));
  });

  test("a package failure ends failed at verified: nothing stops, the previous release keeps running and the night retries", async () => {
    const w = setup();
    w.host.fail.packages = "apt-get install failed (exit 100): the pinned docker-ce is not in the archive";
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "failed", last: "verified", from: { release: PREVIOUS.release }, why: expect.stringMatching(/^verified: apt-get install failed/) });
    expect(w.hostCalls()).toEqual(["selfDigest", "packages"]);
    expect(w.hostCalls()).not.toContain("stop");
    expect(w.hostCalls()).not.toContain("quiesce");
    expect(w.hostCalls()).not.toContain("restoreDump");
    expect((await w.store.retries())[TARGET.release]).toEqual({ attempts: 0, at: s.at, after: new Date(Date.parse(s.at) + 18 * 3_600_000).toISOString() });
    expect((await w.store.alerts())[0]?.text).toBe(`The update to ${TARGET.release} failed before anything was switched (verified: ${w.host.fail.packages}); ${PREVIOUS.release} keeps running. The night tries this again, up to 3 nights; after that Update now does.`);
  });

  test("no core migration but other module migrations: the dump is made, and a failed start restores it", async () => {
    const same = manifest({ release: TARGET.release, schema: 17 });
    const quiet = setup();
    expect(await runUpgrade(quiet.host, quiet.store, same, opts)).toMatchObject({ phase: "good", dumped: false });
    expect(quiet.hostCalls()).toContain("moduleMigrationsChanged");
    expect(quiet.hostCalls()).not.toContain("dump");
    const w = setup();
    w.host.modules = true;
    w.host.fail.prepared = "a module migration failed";
    expect(await runUpgrade(w.host, w.store, same, opts)).toMatchObject({ phase: "failed", dumped: true });
    expect(w.hostCalls()).toEqual(expect.arrayContaining(["moduleMigrationsChanged", "dump", "restoreDump"]));
    // The core schema already matches, so it proves nothing: a failed migrator stands.
    const bad = setup();
    bad.host.modules = true;
    bad.host.fail.migrate = "an applied migration was edited";
    expect(await runUpgrade(bad.host, bad.store, same, opts)).toMatchObject({ phase: "failed", why: "migrated: an applied migration was edited" });
    // The dump's room is checked once it is due, before anything stops.
    const full = setup();
    full.host.modules = true;
    full.host.disk = async () => ({ free: 1e9, total: 1000e9 });
    expect(await runUpgrade(full.host, full.store, same, opts)).toMatchObject({ phase: "failed", last: "preflight", why: expect.stringMatching(/^preflight: not enough disk/) });
    expect(full.hostCalls()).not.toContain("stop");
  });

  test("an occupied direct kernel port fails preflight before stopping the running release", async () => {
    const w = setup();
    w.host.directPortConflict = async () => "the launcher's kernel port 127.0.0.1:3122 is already in use by another process";
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "failed", last: "preflight", why: expect.stringContaining("127.0.0.1:3122") });
    expect(w.hostCalls()).not.toContain("stop");
    expect(w.hostCalls()).not.toContain("quiesce");
  });

  test("rollback after migrate: the dump is restored, the previous release starts, one alert", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared within 180 s";
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "failed", why: "prepared: not prepared within 180 s" });
    expect(w.hostCalls().slice(AT("prepared"))).toEqual(["prepared", ...RESTORE, ...BACK]);
    expect(await w.alertIds()).toEqual(["failed"]);
  });

  test("a route failure after reopen keeps the release and its configured exposure, records the hop and raises it once", async () => {
    const w = setup();
    w.host.route = { ok: false, hop: "public: 203.0.113.7:443 not reachable from this host" };
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "good", settled: true, routeHop: "public: 203.0.113.7:443 not reachable from this host" });
    // Nothing switches the exposure (the Host has no way to any more), and nothing is restored.
    expect(w.hostCalls()).toEqual(UPGRADE);
    expect(await w.alertIds()).toEqual(["route", "good"]);
    expect((await w.store.alerts())[0]?.text).toMatch(/keeps its configured address/);
  });

  test("a migrate whose reply was lost: the migrator is waited for, and the schema decides", async () => {
    const w = setup();
    w.host.migrate = async () => {
      w.log.push("migrate");
      w.host.installed = 19;
      throw new Error("lost the docker connection");
    };
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good" });
    expect(w.hostCalls().slice(AT("migrate"), AT("migrate") + 3)).toEqual(["migrate", "migrationEnded", "installedSchema"]);
    const v = setup();
    v.host.fail.migrate = "migration 0019 failed";
    expect(await runUpgrade(v.host, v.store, TARGET, opts)).toMatchObject({ phase: "failed", why: "migrated: migration 0019 failed" });
    expect(v.hostCalls().slice(-(2 + BACK.length))).toEqual(["migrationEnded", "installedSchema", ...BACK]);
  });

  test("after failed_hard nothing upgrades until repair; repair re-runs only the step that failed", async () => {
    const w = setup(state("failed_hard", { why: "rollback: restore failed", last: "rollback", dumped: true }));
    for (const origin of ["kernel", "cli", "install"] as const) await expect(runUpgrade(w.host, w.store, TARGET, { ...opts, origin })).rejects.toThrow(/rollback is not repaired yet: the update stays pending/);
    expect(await repair(w.host, w.store)).toMatchObject({ phase: "failed" });
    expect(w.hostCalls()).toEqual([...RESTORE, ...BACK]);
    // Once the previous release had started, repair only starts it again: it may have sent since the restore.
    const v = setup(state("failed_hard", { why: "restored: not ready", last: "restored", dumped: true }));
    expect(await repair(v.host, v.store)).toMatchObject({ phase: "failed" });
    expect(v.hostCalls()).toEqual(BACK);
    expect(await runUpgrade(v.host, v.store, TARGET, opts)).toMatchObject({ phase: "good" });
  });

  test("every alert a failed run raises names the condition, never a root command or an unfilled blank", async () => {
    const texts: string[] = [];
    const collect = async (w: ReturnType<typeof setup>) => void texts.push(...(await w.store.alerts()).map((a) => a.text));
    for (const step of ["pull", "migrate", "prepared", "open"]) {
      const w = setup();
      w.host.fail[step] = "boom";
      await runUpgrade(w.host, w.store, TARGET, opts);
      await collect(w);
    }
    const forced = setup(state("good", { to: TARGET, from: PREVIOUS, settled: true }));
    forced.host.fail.prepared = "boom";
    await runUpgrade(forced.host, forced.store, TARGET, { ...opts, force: true });
    await collect(forced);
    const hard = setup();
    hard.host.fail.prepared = "boom";
    hard.host.fail.restoreDump = "boom";
    await runUpgrade(hard.host, hard.store, TARGET, opts);
    await collect(hard);
    expect((await hard.store.read())?.phase).toBe("failed_hard");
    expect(texts.length).toBeGreaterThan(4);
    for (const t of texts) expect([t, toPersonProblem(t)]).toEqual([t, null]);
  });

  test("open losing its reply after writing the row: /ready decides, and the release is good", async () => {
    const w = setup();
    w.host.fail.open = "lost the reply";
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good", settled: true });
    const v = setup(state("reopening"));
    v.host.fail.open = "lost the reply";
    v.host.fail.ready = "not ready";
    expect(await resume(v.host, v.store)).toMatchObject({ phase: "failed_forward", why: "reopening: lost the reply; /ready: not ready" });
  });

  test("a route check that throws records why, and the exposure stays", async () => {
    const w = setup();
    w.host.verifyRoute = async () => {
      throw new Error("probe crashed");
    };
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good", settled: true, routeHop: "the route check failed: probe crashed" });
    expect(await w.alertIds()).toEqual(["route", "good"]);
  });

  test("listeners a host firewall drops are the owner's alert and a telemetry problem, never a rollback; the next settle that reaches them resolves it", async () => {
    const w = setup();
    const problems: string[] = [];
    const store = { ...w.store, problem: async (check: "box_network", episode: string) => void problems.push(`${check} ${episode}`) };
    let legs: { leg: "box" | "control"; iface: string | null }[] = [{ leg: "box", iface: "ahq-core-boxes" }];
    w.host.launcherReach = async () => legs;
    expect(await runUpgrade(w.host, store, TARGET, opts)).toMatchObject({ phase: "good", settled: true });
    const [alert] = (await w.store.alerts()).filter((a) => a.id.startsWith("launcher-reach:"));
    expect(alert?.text).toContain("a host firewall drops traffic from agent computers (interface ahq-core-boxes) to 10.231.10.1 port 8200");
    expect(alert?.text).toContain("sudo ufw insert 1 allow in on ahq-core-boxes to 10.231.10.1 port 8200 proto tcp");
    expect(problems).toEqual([expect.stringMatching(new RegExp(`^box_network ${TARGET.release}:\\d{4}-`))]);
    // The same block at the next update says nothing new; a different one replaces the alert with what is blocked now.
    const reach = async () => (await w.store.alerts()).filter((a) => a.id.startsWith("launcher-reach:")).map((a) => `${a.kind ?? "alert"}${a.text.includes("port 8201") ? " 8201" : ""}`);
    // Each later update is its own attempt (a minute apart).
    const at = (min: number) => ({ ...opts, now: () => new Date(Date.UTC(2026, 11, 7, 0, min)) });
    expect(await runUpgrade(w.host, store, manifest({ release: "core-2026.12.21", schema: 19 }), at(1))).toMatchObject({ phase: "good", settled: true });
    expect(await reach()).toEqual(["alert"]);
    legs = [{ leg: "control", iface: "br-caf3cc5c3fcb" }];
    expect(await runUpgrade(w.host, store, manifest({ release: "core-2026.12.22", schema: 19 }), at(2))).toMatchObject({ phase: "good", settled: true });
    expect(await reach()).toEqual(["alert", "resolved", "alert 8201"]);
    // A resumed settle of the same attempt that finds another block still leaves one open alert naming it.
    legs = [{ leg: "box", iface: "ahq-core-boxes" }];
    expect(await runUpgrade(w.host, store, manifest({ release: "core-2026.12.22.2", schema: 19 }), at(2))).toMatchObject({ phase: "good", settled: true });
    expect(await reach()).toEqual(["alert", "resolved", "alert 8201", "resolved", "alert"]);
    // Fixed by the next update: resolved, and nothing new is raised.
    legs = [];
    expect(await runUpgrade(w.host, store, manifest({ release: "core-2026.12.23", schema: 19 }), at(3))).toMatchObject({ phase: "good", settled: true });
    expect(await reach()).toEqual(["alert", "resolved", "alert 8201", "resolved", "alert", "resolved"]);
  });

  test("a stop's min_from holds the older hop", async () => {
    const old = setup(state("good", { to: manifest({ release: "core-2026.12.10.22" }), from: null, settled: true }));
    const next = manifest({ release: "core-2026.12.21", min_from: "core-2026.12.20" });
    await expect(runUpgrade(old.host, old.store, next, opts)).rejects.toThrow("core-2026.12.21 needs core-2026.12.20 installed first");
    expect(old.hostCalls()).toEqual([]);
  });

  test("self-update: replace, exit for restart, then the new binary carries the same run on", async () => {
    const w = setup();
    w.host.digest = `sha256:${h("0")}`;
    await expect(runUpgrade(w.host, w.store, TARGET, opts)).rejects.toBeInstanceOf(Restart);
    expect(await w.store.read()).toMatchObject({ phase: "verified", replaced: true });
    expect(w.hostCalls()).toEqual(["selfDigest", "selfReplace"]);
    w.host.digest = TARGET.updater[archKey()];
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "good", settled: true });
    // The restarted binary converges this release's pins before anything is pulled.
    expect(w.hostCalls()).toEqual(["selfDigest", "selfReplace", ...UPGRADE]);
    expect(w.hostCalls().indexOf("packages")).toBeLessThan(w.hostCalls().indexOf("pull"));
  });

});

describe("recovery", () => {
  // A clock one second on per read: every phase gets its own start.
  const ticking = () => {
    let t = 0;
    return () => new Date(Date.UTC(2026, 11, 6, 0, 0, t++));
  };

  test("a database that is not up yet stops the resume at its recorded phase, and the next try finishes it", async () => {
    const w = setup(state("migrated", { dumpDue: true, dumped: true }), { installed: 19 });
    w.host.dbDown = 1;
    await expect(resume(w.host, w.store)).rejects.toThrow();
    expect(await w.store.read()).toMatchObject({ phase: "migrated" });
    expect(w.hostCalls()).toEqual(["dbDown"]);
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "good", settled: true });
  });

  test("Postgres down during a rollback keeps the rollback pending: never failed_hard, and the dump is restored once", async () => {
    const w = setup(state("rollback", { dumped: true, why: "prepared: x" }));
    // Up for the step's first ask, down from the restore on.
    let asks = 0;
    w.host.dbReady = async () => ++asks === 1;
    w.host.fail.restoreDump = "server closed the connection unexpectedly";
    await expect(resume(w.host, w.store)).rejects.toThrow();
    expect(await w.store.read()).toMatchObject({ phase: "rollback" });
    w.host.dbReady = async () => true;
    delete w.host.fail.restoreDump;
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "failed" });
    // The replay stops every writer again and waits out any restore the first try left running before it drops the database.
    expect(w.hostCalls().slice(-(RESTORE.length + BACK.length))).toEqual([...RESTORE, ...BACK]);
  });

  test("a held release whose checks fail rolls back before anything opens", async () => {
    const w = setup();
    w.host.fail.heldChecks = "the board's loopback route did not reach the held core-2026.12.20 (last answer: 502)";
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "failed", why: expect.stringMatching(/^prepared: the board's loopback route/) });
    expect(w.hostCalls()).not.toContain(`open ${TARGET.release}`);
    expect(w.hostCalls()).toContain("restoreDump");
  });

  test("with no dump due the writers are left running: a plain stop, the whole release started at once, no apps to resume", async () => {
    const w = setup();
    const same = manifest({ release: TARGET.release, schema: 17 });
    expect(await runUpgrade(w.host, w.store, same, opts)).toMatchObject({ phase: "good", dumped: false });
    expect(w.hostCalls()).toContain("stop");
    expect(w.hostCalls()).not.toContain("quiesce");
    expect(w.hostCalls().filter((c) => c === UP)).toHaveLength(1);
    // Apps an earlier attempt left stopped (a failed_forward this run repairs) are still started once the release answers.
    expect(w.hostCalls().slice(-3)).toEqual(["resumeApps", "verifyRoute", "prune"]);
  });

  test("apps that would not start again after a dump-bearing update are raised; the release stays good", async () => {
    const w = setup();
    w.host.appsFailed = ["velocity (exit 1)"];
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good", settled: true });
    expect(await w.alertIds()).toEqual(["app-start", "good"]);
  });

  test("module services that will not start after reopen are raised, the apps still start, and the release stays good", async () => {
    const w = setup();
    let ups = 0;
    w.host.up = async (m) => {
      w.log.push(`up ${m.release}`);
      // The held start of the core services works; the full start after /ready does not.
      if (++ups === 2) throw new Error("prometheus: port is already allocated");
    };
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good", settled: true });
    expect(w.hostCalls()).toContain("resumeApps");
    expect(await w.alertIds()).toEqual(["module-start", "good"]);
  });

  test("a later successful update resolves the failure an earlier attempt raised", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared";
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "failed" });
    delete w.host.fail.prepared;
    // The owner's Update now, later (a distinct attempt).
    expect(await runUpgrade(w.host, w.store, TARGET, { ...opts, now: () => new Date("2026-12-07T00:00:00Z") })).toMatchObject({ phase: "good", settled: true });
    const ids = (await w.store.alerts()).map((a) => a.id);
    expect(ids.some((id) => /^update:failed:.+:resolved$/.test(id))).toBe(true);
  });

  test("every phase's start is recorded in state.json, and the dark time runs from the stop to the first /ready", async () => {
    const w = setup();
    const s = await runUpgrade(w.host, w.store, TARGET, { ...opts, now: ticking() });
    expect(Object.keys(s.phases ?? {})).toEqual(["verified", "preflight", "pulled", "draining", "stopped", "dumped", "migrated", "started", "prepared", "reopening", "good"]);
    // A fresh process reads the same times: nothing lives only in memory.
    const again = fileStore(DIR, w.fs);
    expect((await again.read())?.phases).toEqual(s.phases);
  });

  test("a resumed phase keeps its first start", async () => {
    const at = "2026-12-06T00:00:00.000Z";
    const w = setup(state("migrated", { dumpDue: true, dumped: true, phases: { stopped: at, dumped: at, migrated: "2026-12-06T00:01:00.000Z" } }), { installed: 19 });
    const s = await resume(w.host, w.store, ticking());
    expect(s?.phases?.migrated).toBe("2026-12-06T00:01:00.000Z");
  });
});

describe("what a person saw", () => {
  // Probes that read the run's progress from the host's call log: the running release answers until the stop, the target from its
  // open on; the apps (stopped only with a dump) answer once the settle resumed them; the kernel started an attempt at 00:01:00.
  function probed(w: ReturnType<typeof setup>, o: { boardThrows?: boolean } = {}) {
    const seen = (c: string) => w.hostCalls().some((x) => x.startsWith(c));
    w.host.probes = {
      board: async () => {
        if (o.boardThrows) throw new Error("connection refused");
        return seen("open") ? TARGET.release : seen("quiesce") || seen("stop") ? null : PREVIOUS.release;
      },
      apps: async () => (seen("quiesce") ? seen("resumeApps") : null),
      claimed: async () => "2026-12-06T00:01:00.000Z",
    };
    w.host.stops = [{ name: "aidenhq-kernel-1", s: 0.4, code: 0 }, { name: "aidenhq-gate-1", s: 10.1, code: 137 }];
  }
  // A clock 100 ms on per read; a sleep only yields, so the watches interleave with the run.
  const opts2 = () => {
    let t = 0;
    return { ...opts, now: () => new Date(Date.UTC(2026, 11, 6) + 100 * t++), sleep: async () => {} };
  };

  test("the board's last answer before the stop, its first after, the first claim and the apps' answers are recorded with each stop", async () => {
    const w = setup();
    probed(w);
    const s = await runUpgrade(w.host, w.store, TARGET, opts2());
    expect(s).toMatchObject({ phase: "good", settled: true, stops: w.host.stops });
    const m = s.marks ?? {};
    expect(Date.parse(m.board_last ?? "")).toBeLessThan(Date.parse(s.phases?.stopped ?? "") + 1000);
    expect(Date.parse(m.board_back ?? "")).toBeGreaterThan(Date.parse(s.phases?.reopening ?? ""));
    expect(Date.parse(m.apps ?? "")).toBeGreaterThan(Date.parse(m.board_back ?? ""));
    expect(m.work).toBe("2026-12-06T00:01:00.000Z");
    const down = Number(/the board was down ([\d.]+) s/.exec((await w.store.alerts()).at(-1)?.text ?? "")?.[1]);
    expect(down).toBeGreaterThan(0);
    // The record is state.json's: a fresh process reads the same.
    expect((await fileStore(DIR, w.fs).read())?.marks).toEqual(m);
  });

  test("a probe that fails never fails the run, and what it did not see stays out", async () => {
    const w = setup();
    probed(w, { boardThrows: true });
    const s = await runUpgrade(w.host, w.store, TARGET, opts2());
    expect(s).toMatchObject({ phase: "good", settled: true });
    expect(s.marks?.board_last).toBeUndefined();
    expect(s.marks?.board_back).toBeUndefined();
  });

  test("a force run counts its own release as back only after a miss once its containers started", async () => {
    const w = setup();
    probed(w);
    let reads = 0;
    const seen = (c: string) => w.hostCalls().some((x) => x.startsWith(c));
    // A blip at the first read, while the old kernel still serves.
    w.host.probes = { ...w.host.probes!, board: async () => (reads++ === 0 ? null : seen("up") ? PREVIOUS.release : seen("stop") || seen("quiesce") ? null : PREVIOUS.release) };
    const s = await runUpgrade(w.host, w.store, PREVIOUS, { ...opts2(), force: true });
    expect(s).toMatchObject({ phase: "good", settled: true });
    expect(Date.parse(s.marks?.board_back ?? "")).toBeGreaterThan(Date.parse(s.phases?.started ?? ""));
    expect(Date.parse(s.marks?.board_last ?? "")).toBeLessThan(Date.parse(s.phases?.started ?? ""));
  });

  test("a run without a dump reads no apps (none were stopped)", async () => {
    const w = setup();
    probed(w);
    const s = await runUpgrade(w.host, w.store, manifest({ release: TARGET.release, schema: 17 }), opts2());
    expect(s).toMatchObject({ phase: "good", dumped: false });
    expect(s.marks?.apps).toBeUndefined();
    expect(s.marks?.board_back).toBeDefined();
  });
});

describe("draining", () => {
  // A clock that moves only when the drain's wait sleeps, so the deadline is reached without wall time.
  function clock(start = "2026-12-06T00:00:00.000Z") {
    let t = Date.parse(start);
    return { now: () => new Date(t), sleep: async (ms: number) => void (t += ms), at: () => t - Date.parse(start) };
  }
  const drained = (calls: string[]) => calls.slice(calls.indexOf("pull") + 1, calls.indexOf("quiesce"));

  test("waits while work runs, and stops once nothing does", async () => {
    const w = setup();
    const c = clock();
    w.host.busyReads = [2, 1, 0];
    expect(await runUpgrade(w.host, w.store, TARGET, { ...opts, now: c.now, sleep: c.sleep })).toMatchObject({ phase: "good", settled: true });
    expect(drained(w.hostCalls())).toEqual(["drain", "busy", "busy", "busy"]);
  });

  test("busy past the deadline, or never readable: the stop follows at the deadline, and the update goes on", async () => {
    for (const reads of [[3], [undefined]]) {
      const w = setup();
      const c = clock();
      w.host.busyReads = reads;
      expect(await runUpgrade(w.host, w.store, TARGET, { ...opts, now: c.now, sleep: c.sleep })).toMatchObject({ phase: "good", settled: true });
      expect(c.at()).toBe(20_000);
      expect(w.hostCalls()).toContain("quiesce");
    }
  });

  test("a kernel that does not take the drain is stopped at once; a failing busy read never fails the update", async () => {
    const w = setup();
    w.host.fail.drain = "the kernel answered 404";
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good", settled: true });
    expect(drained(w.hostCalls())).toEqual(["drain"]);
    const b = setup();
    const c = clock();
    b.host.fail.busy = "connection refused";
    expect(await runUpgrade(b.host, b.store, TARGET, { ...opts, now: c.now, sleep: c.sleep })).toMatchObject({ phase: "good", settled: true });
    expect(c.at()).toBe(20_000);
  });

  test("a resume keeps the persisted deadline: it drains again, waits only what is left, and goes forward to the stop", async () => {
    const started = "2026-12-06T00:00:00.000Z";
    const c = clock("2026-12-06T00:00:15.000Z");
    const w = setup(state("draining", { dumpDue: true, phases: { draining: started } }));
    w.host.busyReads = [5];
    expect((await resume(w.host, w.store, c.now, c.sleep))?.phase).toBe("good");
    expect(c.at()).toBe(5_000);
    expect(w.hostCalls()[0]).toBe("drain");
    expect((await w.store.read())?.phases?.draining).toBe(started);
  });

  test("a fresh install has no kernel to drain", async () => {
    const w = setup(null);
    expect(await runUpgrade(w.host, w.store, TARGET, { ...opts, origin: "install" })).toMatchObject({ phase: "good" });
    expect(w.hostCalls()).not.toContain("drain");
  });
});

describe("the night's retry record", () => {
  // A clock one hour on per read, so each settled state carries a distinct `at`.
  const clock = () => {
    let t = 0;
    return () => new Date(Date.UTC(2026, 11, 6, 0, 0, t++ * 3600));
  };

  test("a pre-stop failure at the image pull records a retry due 18 h out, and its alert says the night tries again", async () => {
    const w = setup();
    w.host.fail.pull = "manifest unknown: the connection reset";
    const s = await runUpgrade(w.host, w.store, TARGET, { ...opts, now: clock() });
    expect(s).toMatchObject({ phase: "failed", last: "pulled" });
    expect(w.hostCalls()).not.toContain("stop");
    // The first failed attempt is not a retry: 0 retries used, with three more allowed.
    expect((await w.store.retries())[TARGET.release]).toEqual({ attempts: 0, at: s.at, after: new Date(Date.parse(s.at) + 18 * 3_600_000).toISOString() });
    expect((await w.store.alerts())[0]?.text).toMatch(/failed before anything was switched .* The night tries this again, up to 3 nights; after that Update now does\.$/);
  });

  test("a failure in verified records a retry due 18 h out and says the night tries again", async () => {
    const w = setup();
    w.host.digest = `sha256:${h("0")}`;
    w.host.fail.selfReplace = "the new updater download timed out";
    const s = await runUpgrade(w.host, w.store, TARGET, { ...opts, now: clock() });
    expect(s).toMatchObject({ phase: "failed", last: "verified" });
    expect(w.hostCalls()).toEqual(["selfDigest", "selfReplace"]);
    expect((await w.store.retries())[TARGET.release]).toEqual({ attempts: 0, at: s.at, after: new Date(Date.parse(s.at) + 18 * 3_600_000).toISOString() });
    const alerts = await w.store.alerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.cause).toBeUndefined();
    expect(alerts[0]?.text).toBe(`The update to ${TARGET.release} failed before anything was switched (verified: ${w.host.fail.selfReplace}); ${PREVIOUS.release} keeps running. The night tries this again, up to 3 nights; after that Update now does.`);
  });

  test("a verified package failure that leaves app boxes down raises the fleet incident and still retries", async () => {
    const w = setup();
    const why = "the package step left 1 app box stopped: app1 (No such container)";
    w.host.packages = async () => {
      w.log.push("packages");
      throw new AppsStopped(why);
    };
    const s = await runUpgrade(w.host, w.store, TARGET, { ...opts, now: clock() });
    expect(s).toMatchObject({ phase: "failed", last: "verified", appsStopped: true });
    expect(w.hostCalls()).toEqual(["selfDigest", "packages"]);
    expect((await w.store.retries())[TARGET.release]).toEqual({ attempts: 0, at: s.at, after: new Date(Date.parse(s.at) + 18 * 3_600_000).toISOString() });
    const alerts = await w.store.alerts();
    expect(alerts.map((a) => a.id)).toEqual([`update:failed:${s.attempt}`, `${TARGET.release}:${s.attempt}:failed`]);
    expect(alerts[0]).toMatchObject({ cause: "update:failed", episode: s.attempt });
    expect(alerts[0]?.text).toBe(`The update to ${TARGET.release} failed before anything was switched (verified: ${why}); ${PREVIOUS.release} keeps running. App boxes the package step could not start again are still down. The night tries this again, up to 3 nights; after that Update now does.`);
    expect(alerts[1]?.cause).toBeUndefined();
    expect(alerts[1]?.text).toBe(`The update to ${TARGET.release} failed before anything was switched (verified: ${why}); ${PREVIOUS.release} keeps running. The night tries this again, up to 3 nights; after that Update now does.`);
  });

  test("a failure after the stop clears the retry record and waits for Update now", async () => {
    const w = setup();
    await w.store.retryFailed(TARGET.release, new Date("2026-12-05T00:00:00Z"));
    w.host.fail.prepared = "not prepared within 180 s";
    const s = await runUpgrade(w.host, w.store, TARGET, { ...opts, now: clock() });
    expect(s).toMatchObject({ phase: "failed", why: "prepared: not prepared within 180 s" });
    expect((await w.store.retries())[TARGET.release]).toBeUndefined();
    expect((await w.store.alerts())[0]?.text).toBe(`The update to ${TARGET.release} failed and will not be retried automatically (prepared: not prepared within 180 s). ${PREVIOUS.release} keeps running.`);
  });

  test("on a host its platform updates, a pre-stop failure says only what failed and the release that keeps running", async () => {
    const w = setup();
    // A platform's host has no server steps.
    Reflect.deleteProperty(w.host, "server");
    w.host.fail.pull = "manifest unknown";
    await runUpgrade(w.host, w.store, TARGET, { ...opts, now: clock() });
    expect((await w.store.alerts())[0]?.text).toBe(`The update to ${TARGET.release} failed before anything was switched (pulled: manifest unknown); ${PREVIOUS.release} keeps running.`);
  });

});

describe("resume", () => {
  // Each recorded phase, resumed with a Host where everything succeeds: where it ends and exactly what it calls.
  const fromPhase: [UpdaterState, UpdaterState["phase"], string[]][] = [
    [state("verified"), "good", UPGRADE],
    [state("preflight"), "good", UPGRADE.slice(AT("installedSchema"))],
    [state("pulled", { dumpDue: true }), "good", UPGRADE.slice(AT("pull"))],
    [state("draining", { dumpDue: true }), "good", UPGRADE.slice(AT("drain"))],
    // Nothing was migrated yet: a resume runs the stop and the dump again and goes on forward.
    [state("stopped", { dumpDue: true }), "good", UPGRADE.slice(AT("quiesce"))],
    [state("dumped", { dumpDue: true }), "good", UPGRADE.slice(AT("dump"))],
    [state("migrated", { dumpDue: true, dumped: true }), "good", ["migrationEnded", "installedSchema", ...UPGRADE.slice(AT(UP))]],
    [state("started", { dumped: true }), "good", UPGRADE.slice(AT(UP))],
    [state("prepared", { dumped: true }), "good", UPGRADE.slice(AT("prepared"))],
    [state("reopening", { dumped: true }), "good", UPGRADE.slice(AT(OPEN[0] ?? ""))],
    // It had reopened: its services start again first (a kill in settle may have left them stopped).
    [state("good", { dumped: true, phases: { good: "2026-12-06T00:00:00.000Z" } }), "good", [UP, ...UPGRADE.slice(AT(OPEN[0] ?? ""))]],
    [state("rollback", { dumped: true, why: "prepared: x" }), "failed", [...RESTORE, ...BACK]],
    [state("restored", { dumped: true, why: "prepared: x" }), "failed", BACK],
    [state("reverting", { why: "stopped: x" }), "failed", BACK],
  ];
  for (const [at, end, calls] of fromPhase) {
    test(`from ${at.phase}: ends ${end}`, async () => {
      // The database is at the target's schema once the migration ran, at the previous one before.
      const w = setup(at, { installed: at.phase === "verified" || at.phase === "preflight" ? 17 : 19 });
      expect((await resume(w.host, w.store))?.phase).toBe(end);
      expect(w.hostCalls()).toEqual(calls);
      expect(w.hostCalls().filter((c) => c === "migrate").length).toBeLessThanOrEqual(1);
    });
  }

  test("killed at migrated after the migration applied: resumes to started, migrate ran once", async () => {
    const w = setup();
    w.host.installed = 17;
    w.fs.killOn = (p, t) => p.endsWith("state.json.tmp") && JSON.parse(t).phase === "started";
    await expect(runUpgrade(w.host, w.store, TARGET, opts)).rejects.toBeInstanceOf(Killed);
    expect(await w.store.read()).toMatchObject({ phase: "migrated" });
    w.fs.killOn = undefined;
    w.host.installed = 19;
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "good" });
    expect(w.hostCalls().filter((c) => c === "migrate")).toEqual(["migrate"]);
  });

  test("killed at migrated before the migration committed: the migration runs again and the run reaches good", async () => {
    // The kill took the migrator with it: the schema is still the previous release's.
    const w = setup(state("migrated", { dumpDue: true, dumped: true }), { installed: 17 });
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "good", settled: true });
    expect(w.hostCalls()).toEqual(["migrationEnded", "installedSchema", ...UPGRADE.slice(AT("migrate"))]);
    // A migrator that fails on the rerun reverts as a first run's would.
    const bad = setup(state("migrated", { dumpDue: true, dumped: true }), { installed: 17 });
    bad.host.fail.migrate = "migration 0019 failed";
    expect(await resume(bad.host, bad.store)).toMatchObject({ phase: "failed", why: "migrated: migration 0019 failed" });
    expect(bad.hostCalls()).toContain(`up ${PREVIOUS.release}`);
  });

  test("reopening never rolls back: a kernel down after its first send is waited for, then failed_forward with one alert", async () => {
    const w = setup(state("reopening", { dumped: true }));
    w.host.fail.ready = "/ready did not answer within 180 s";
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "failed_forward" });
    expect(w.hostCalls()).toEqual(OPEN);
    expect(await w.alertIds()).toEqual(["failed_forward"]);
    // A later start leaves a settled run alone.
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "failed_forward" });
    expect(w.hostCalls()).toHaveLength(2);
  });

  test("rollback never restores twice: killed after the previous release started, resume only starts it again", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared";
    w.fs.killOn = (p, t) => p.endsWith("state.json.tmp") && JSON.parse(t).phase === "failed";
    await expect(runUpgrade(w.host, w.store, TARGET, opts)).rejects.toBeInstanceOf(Killed);
    expect(await w.store.read()).toMatchObject({ phase: "restored", dumped: true });
    w.fs.killOn = undefined;
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "failed" });
    expect(w.hostCalls().filter((c) => c === "restoreDump")).toHaveLength(1);
    expect(w.hostCalls().slice(-BACK.length)).toEqual(BACK);
  });

});

describe("files on disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "updater-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("state.json round-trips through the real file store and refuses a corrupt file loudly", async () => {
    const store = fileStore(dir);
    await store.write(state("dumped"));
    expect(await store.read()).toEqual(state("dumped"));
    writeFileSync(join(dir, "state.json"), JSON.stringify({ phase: "dumped" }));
    await expect(store.read()).rejects.toThrow(/not a valid updater file/);
    rmSync(join(dir, "state.json"));
  });

  test("a newer-format release replaces the updater only when its binary matches the manifest digest and passes its selftest", async () => {
    const file = `aidenhq-updater-${archKey()}`;
    const original = "#!/bin/sh\necho original\n";
    const attempt = async (script: string, digest: string) => {
      const bin = join(dir, "bin", "aidenhq-updater");
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(bin, original, { mode: 0o755 });
      const bytes = new TextEncoder().encode(script);
      const next = { ...manifest(), format: 2, shape: "new", updater: { "linux-amd64": digest, "linux-arm64": digest } };
      const w = wire({ bin, source: source({ manifests: { [next.release]: next }, binaries: { [file]: bytes } }), dir, say: () => {} });
      const result = await w.verified(next.release, true).then(() => "ok", (e: Error) => e.message);
      return { result, installed: readFileSync(bin, "utf8"), digest: `sha256:${sha256(bytes)}` };
    };
    const wrong = await attempt("#!/bin/sh\nexit 0\n", `sha256:${h("0")}`);
    expect(wrong.result).toMatch(/not sha256:0000/);
    expect(wrong.installed).toBe(original);
    const script = "#!/bin/sh\nexit 3\n";
    const broken = await attempt(script, `sha256:${sha256(script)}`);
    expect(broken.result).toMatch(/failed its selftest/);
    expect(broken.installed).toBe(original);
    const good = "#!/bin/sh\nexit 0\n";
    const ok = await attempt(good, `sha256:${sha256(good)}`);
    expect(ok.result).toMatch(/replaced itself/);
    expect(ok.installed).toBe(good);
  });
});
