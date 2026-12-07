// The upgrade shell against a recording Host and an in-memory Fs: every phase resumes to a defined state, migrate never
// runs twice, the dump is restored at most once, and from `reopening` on nothing rolls back (the plan's Review Focus 2 and 4).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Busy, Refused, Restart, archKey, fileStore, repair, replaceBinary, resume, runUpgrade, withLock, type UpdaterState } from "../../src/updater/index.ts";
import { Killed, PREVIOUS, TARGET, fakeHost, h, manifest, memFs, sha256, source, state, world } from "./world.ts";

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
  // What each alert was about (an id is release:attempt:what).
  const alertIds = async () => (await store.alerts()).map((a) => a.id.split(":").at(-1));
  return { log, fs, store, host, hostCalls, alertIds };
}
const opts = { origin: "kernel" as const, manifestSha256: h("9") };
const UPGRADE = ["selfDigest", "installedSchema", "disk", "missingImageBytes", "dbBytes", "pull", "stop", "dump", "migrate", `up ${TARGET.release}`, "prepared", `open ${TARGET.release}`, "ready", "verifyRoute", "prune"];
const BACK = [`up ${PREVIOUS.release}`, "ready"];

describe("runUpgrade", () => {
  test("a two-release schema upgrade (17 to 19) dumps, migrates once and reopens", async () => {
    const w = setup();
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "good", settled: true, dumped: true, from: { release: PREVIOUS.release } });
    expect(w.hostCalls()).toEqual(UPGRADE);
    expect(await w.alertIds()).toEqual(["good"]);
  });

  test("no migration in the target: no dump", async () => {
    const w = setup();
    const s = await runUpgrade(w.host, w.store, manifest({ release: "core-2026.12.20", schema: 17 }), opts);
    expect(s).toMatchObject({ phase: "good", dumped: false });
    expect(w.hostCalls()).not.toContain("dump");
    expect(w.hostCalls()).not.toContain("dbBytes");
  });

  test("a fresh install (no release was running) records no updated alert; an update still does", async () => {
    const fresh = setup(null);
    expect(await runUpgrade(fresh.host, fresh.store, TARGET, opts)).toMatchObject({ phase: "good", from: null });
    expect(await fresh.alertIds()).toEqual([]);
    const update = setup();
    expect(await runUpgrade(update.host, update.store, TARGET, opts)).toMatchObject({ phase: "good" });
    expect((await update.store.alerts()).map((a) => [a.id.split(":").at(-1), a.text])).toEqual([["good", `AidenHQ is updated to ${TARGET.release}.`]]);
  });

  test("reopening is written and its directory fsynced before open is called", async () => {
    const w = setup();
    await runUpgrade(w.host, w.store, TARGET, opts);
    const at = w.log.indexOf("write state.json.tmp reopening");
    expect(at).toBeGreaterThan(-1);
    expect(w.log.slice(at, at + 4)).toEqual(["write state.json.tmp reopening", "rename state.json", `fsyncDir ${DIR}`, `open ${TARGET.release}`]);
  });

  test("preflight refuses before anything stops, with the numbers", async () => {
    const w = setup();
    w.host.disk = async () => ({ free: 1e9, total: 100e9 });
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "failed" });
    expect(s.why).toMatch(/not enough disk: 1000000000 bytes free/);
    expect(w.hostCalls()).not.toContain("stop");
    expect(w.hostCalls()).not.toContain("pull");
  });

  test("rollback after migrate: the dump is restored, the previous release starts, one alert", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared within 180 s";
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "failed", why: "prepared: not prepared within 180 s" });
    expect(w.hostCalls().slice(UPGRADE.indexOf("prepared"))).toEqual(["prepared", "stop", "restoreDump", ...BACK]);
    expect(await w.alertIds()).toEqual(["failed"]);
  });

  test("prepared failure with no dump rolls back without a restore (the held kernel sent nothing)", async () => {
    const w = setup();
    w.host.fail.prepared = "handshake never answered";
    const s = await runUpgrade(w.host, w.store, manifest({ release: "core-2026.12.20", schema: 17 }), opts);
    expect(s.phase).toBe("failed");
    expect(w.hostCalls().slice(-4)).toEqual(["prepared", "stop", ...BACK]);
  });

  test("a route failure after reopen keeps the release, moves to local and alerts once; nothing is restored", async () => {
    const w = setup();
    w.host.route = { ok: false, hop: "public: 203.0.113.7:443 not reachable from this host" };
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "good", settled: true });
    expect(w.hostCalls()).toContain("exposeLocal");
    expect(w.hostCalls()).not.toContain("restoreDump");
    expect(await w.alertIds()).toEqual(["route", "good"]);
  });

  test("a force run onto the running release never rolls back", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared";
    const s = await runUpgrade(w.host, w.store, PREVIOUS, { ...opts, origin: "cli", force: true });
    expect(s).toMatchObject({ phase: "failed", force: true });
    expect(w.hostCalls()).not.toContain("restoreDump");
    expect(w.hostCalls().at(-1)).toBe("prepared");
  });

  test("refuses an unfinished run, a manual release, a release not newer, and a force onto another release", async () => {
    const busy = setup(state("migrated"));
    await expect(runUpgrade(busy.host, busy.store, TARGET, opts)).rejects.toBeInstanceOf(Busy);
    const w = setup();
    await expect(runUpgrade(w.host, w.store, manifest({ release: "core-2026.12.27", upgrade: "manual" }), opts)).rejects.toThrow(/run the installer/);
    await expect(runUpgrade(w.host, w.store, PREVIOUS, opts)).rejects.toThrow(/not newer/);
    await expect(runUpgrade(w.host, w.store, TARGET, { ...opts, force: true })).rejects.toBeInstanceOf(Refused);
    expect(w.hostCalls()).toEqual([]);
  });

  test("a migrate whose reply was lost: the migrator is waited for, and the schema decides", async () => {
    const w = setup();
    w.host.migrate = async () => {
      w.log.push("migrate");
      w.host.installed = 19;
      throw new Error("lost the docker connection");
    };
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good" });
    expect(w.hostCalls().slice(8, 11)).toEqual(["migrate", "migrationEnded", "installedSchema"]);
    const v = setup();
    v.host.fail.migrate = "migration 0019 failed";
    expect(await runUpgrade(v.host, v.store, TARGET, opts)).toMatchObject({ phase: "failed", why: "migrated: migration 0019 failed" });
    expect(v.hostCalls().slice(-4)).toEqual(["migrationEnded", "installedSchema", ...BACK]);
  });

  test("an explicit target refuses a checkpoint the host has not reached", async () => {
    const w = setup();
    await expect(runUpgrade(w.host, w.store, manifest({ release: "core-2026.12.27", min_from: "core-2026.12.20" }), opts)).rejects.toThrow(/needs core-2026.12.20 installed first/);
    expect(w.hostCalls()).toEqual([]);
  });

  test("after failed_hard nothing upgrades until repair; repair re-runs only the step that failed", async () => {
    const w = setup(state("failed_hard", { why: "rollback: restore failed", last: "rollback", dumped: true }));
    for (const origin of ["kernel", "cli", "install"] as const) await expect(runUpgrade(w.host, w.store, TARGET, { ...opts, origin })).rejects.toThrow(/run the installer again to repair first/);
    expect(await repair(w.host, w.store)).toMatchObject({ phase: "failed" });
    expect(w.hostCalls()).toEqual(["stop", "restoreDump", ...BACK]);
    // Once the previous release had started, repair only starts it again: it may have sent since the restore.
    const v = setup(state("failed_hard", { why: "restored: not ready", last: "restored", dumped: true }));
    expect(await repair(v.host, v.store)).toMatchObject({ phase: "failed" });
    expect(v.hostCalls()).toEqual(BACK);
    expect(await runUpgrade(v.host, v.store, TARGET, opts)).toMatchObject({ phase: "good" });
  });

  test("a migrate whose outcome cannot be read stops at migrated for the next start", async () => {
    const w = setup();
    w.host.fail.migrate = "lost the docker connection";
    w.host.fail.migrationEnded = "docker is not answering";
    await expect(runUpgrade(w.host, w.store, TARGET, opts)).rejects.toThrow(/outcome is unknown/);
    expect(await w.store.read()).toMatchObject({ phase: "migrated" });
    expect(w.hostCalls()).not.toContain(`up ${PREVIOUS.release}`);
  });

  test("with no migration due a migrate failure is a failure, never read back from the schema", async () => {
    const w = setup();
    w.host.fail.migrate = "0007_x.sql was edited after it was applied";
    w.host.fail.migrationEnded = "docker is not answering";
    expect(await runUpgrade(w.host, w.store, manifest({ release: "core-2026.12.20", schema: 17 }), opts)).toMatchObject({ phase: "failed", why: "migrated: 0007_x.sql was edited after it was applied" });
    expect(w.hostCalls().slice(-3)).toEqual(["migrate", ...BACK]);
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

  test("a route check that throws still moves to local; a failed switch says so", async () => {
    const w = setup();
    w.host.verifyRoute = async () => {
      throw new Error("probe crashed");
    };
    w.host.fail.exposeLocal = "caddy reload failed";
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good", settled: true });
    expect(w.hostCalls()).toContain("exposeLocal");
    expect(await w.alertIds()).toEqual(["route", "local", "good"]);
    expect((await w.store.alerts())[0]?.text).toMatch(/probe crashed/);
    expect((await w.store.alerts())[1]?.text).toMatch(/caddy reload failed/);
    // The route alert is on disk before the switch.
    expect(w.log.indexOf("write alerts.json.tmp")).toBeLessThan(w.log.indexOf("exposeLocal"));
  });

  test("a finish whose alert cannot be recorded stays unsettled for the next start", async () => {
    const w = setup();
    const alert = w.store.alert;
    w.store.alert = async (id, text) => {
      if (id.endsWith(":good")) throw new Error("disk full");
      return alert(id, text);
    };
    await expect(runUpgrade(w.host, w.store, TARGET, opts)).rejects.toThrow(/disk full/);
    expect(await w.store.read()).toMatchObject({ phase: "good", settled: false });
    w.store.alert = alert;
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "good", settled: true });
  });

  test("a failed force run does not claim the release is serving", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared";
    await runUpgrade(w.host, w.store, PREVIOUS, { ...opts, origin: "cli", force: true });
    expect((await w.store.alerts())[0]?.text).toMatch(/stays installed but may not be serving/);
  });

  test("a retry of the same release is a new attempt: its failure is told again", async () => {
    let t = 0;
    const now = () => new Date(Date.UTC(2026, 11, 6, 0, 0, t++));
    const w = setup();
    w.host.disk = async () => ({ free: 1e9, total: 100e9 });
    await runUpgrade(w.host, w.store, TARGET, { ...opts, now });
    w.host.disk = async () => ({ free: 500e9, total: 1000e9 });
    w.host.fail.prepared = "not prepared";
    await runUpgrade(w.host, w.store, TARGET, { ...opts, now });
    expect((await w.store.alerts()).map((a) => a.text)).toEqual([expect.stringMatching(/not enough disk/), expect.stringMatching(/not prepared/)]);
  });

  test("a failed release can be retried by hand: the previous release is still the one running", async () => {
    const w = setup({ ...state("failed"), why: "prepared: x" });
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "good", from: { release: PREVIOUS.release } });
  });

  test("self-update: replace, exit for restart, then the new binary carries the same run on", async () => {
    const w = setup();
    w.host.digest = `sha256:${h("0")}`;
    await expect(runUpgrade(w.host, w.store, TARGET, opts)).rejects.toBeInstanceOf(Restart);
    expect(await w.store.read()).toMatchObject({ phase: "verified", replaced: true });
    expect(w.hostCalls()).toEqual(["selfDigest", "selfReplace"]);
    w.host.digest = TARGET.updater[archKey()];
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "good", settled: true });
  });

  test("self-update that still mismatches after the restart fails instead of looping", async () => {
    const w = setup(state("verified", { replaced: true }));
    w.host.digest = `sha256:${h("0")}`;
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "failed" });
    expect(w.hostCalls()).toEqual(["selfDigest"]);
  });
});

describe("the night's retry record", () => {
  // A clock one hour on per read, so each settled state carries a distinct `at`.
  const clock = () => {
    let t = 0;
    return () => new Date(Date.UTC(2026, 11, 6, 0, 0, t++ * 3600));
  };

  test("a pull-only failure records a retry due 18 h out, and its alert says the night tries again", async () => {
    const w = setup();
    w.host.fail.pull = "manifest unknown: the connection reset";
    const s = await runUpgrade(w.host, w.store, TARGET, { ...opts, now: clock() });
    expect(s).toMatchObject({ phase: "failed", last: "pulled" });
    expect(w.hostCalls()).not.toContain("stop");
    // The first failed pull is not a retry: 0 retries used, with three more allowed.
    expect((await w.store.retries())[TARGET.release]).toEqual({ attempts: 0, at: s.at, after: new Date(Date.parse(s.at) + 18 * 3_600_000).toISOString() });
    expect((await w.store.alerts())[0]?.text).toMatch(/failed at the image pull .*nothing was switched/);
  });

  test("the initial failure plus three retries: the fourth failure keeps the third record and records nothing new", async () => {
    const w = setup();
    w.host.fail.pull = "connection reset";
    const now = clock();
    // The initial pull and the three nightly retries all fail.
    for (let i = 0; i < 4; i++) await runUpgrade(w.host, w.store, TARGET, { ...opts, now });
    expect((await w.store.retries())[TARGET.release]).toMatchObject({ attempts: 3 });
    // The last try's alert no longer promises another night: it says the cap was reached and Update now is next.
    expect((await w.store.alerts()).at(-1)?.text).toMatch(/The night tried it 3 times; after that Update now does/);
  });

  test("a manual Update now failure never uses a nightly retry, and a failure at the cap still moves `after` on", async () => {
    const w = setup();
    w.host.fail.pull = "connection reset";
    // Update now (`nightly: false`) fails at the pull: the night may still retry it later, so a record starts, but at 0 attempts
    // (the first failure is never charged) and with the backoff in front of it.
    const now = clock();
    const manual = await runUpgrade(w.host, w.store, TARGET, { ...opts, nightly: false, now });
    expect(manual).toMatchObject({ phase: "failed", last: "pulled" });
    expect((await w.store.retries())[TARGET.release]).toMatchObject({ attempts: 0, at: manual.at, after: new Date(Date.parse(manual.at) + 18 * 3_600_000).toISOString() });
    expect((await w.store.alerts()).at(-1)?.text).toMatch(/The night tries this again/);

    // The root CLI is the owner's own run too: its first failure is not charged either.
    const cli = setup();
    cli.host.fail.pull = "connection reset";
    await runUpgrade(cli.host, cli.store, TARGET, { ...opts, origin: "cli" });
    expect((await cli.store.retries())[TARGET.release]).toMatchObject({ attempts: 0 });

    // A manual failure after a nightly one moves the backoff on without using a nightly retry.
    await w.store.retryFailed(TARGET.release, new Date("2026-12-06T00:00:00Z"));
    const scheduled = (await w.store.retries())[TARGET.release];
    const later = await runUpgrade(w.host, w.store, TARGET, { ...opts, nightly: false, now: () => new Date("2026-12-07T00:00:00Z") });
    const deferred = (await w.store.retries())[TARGET.release];
    expect(deferred).toMatchObject({ attempts: scheduled?.attempts, at: later.at, after: new Date(Date.parse(later.at) + 18 * 3_600_000).toISOString() });

    // At the cap, an older kernel's filing (no field, read as the night) still advances `after` so it is not hourly.
    const c = setup();
    c.host.fail.pull = "connection reset";
    for (let i = 0; i < 3; i++) await c.store.retryFailed(TARGET.release, new Date(Date.UTC(2026, 11, 6 + i, 0)));
    const before = (await c.store.retries())[TARGET.release]?.after;
    const s = await runUpgrade(c.host, c.store, TARGET, { ...opts, now: () => new Date("2026-12-10T00:00:00Z") });
    expect(s).toMatchObject({ phase: "failed", last: "pulled" });
    const rec = (await c.store.retries())[TARGET.release];
    expect(rec).toMatchObject({ attempts: 3, at: "2026-12-10T00:00:00.000Z", after: "2026-12-10T18:00:00.000Z" });
    expect(rec?.after).not.toBe(before);
  });

  test("a good state clears the record", async () => {
    const w = setup();
    await w.store.retryFailed(TARGET.release, new Date("2026-12-06T00:00:00Z"));
    expect(await runUpgrade(w.host, w.store, TARGET, opts)).toMatchObject({ phase: "good" });
    expect(await w.store.retries()).toEqual({});
  });

  test("a failure after the pull is never retried and keeps today's text", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared";
    await runUpgrade(w.host, w.store, TARGET, { ...opts, now: clock() });
    expect(await w.store.retries()).toEqual({});
    expect((await w.store.alerts())[0]?.text).toMatch(/will not be retried automatically/);
    // Nor a pull failure of a force run, which is the owner's own request, not the night's.
    const f = setup();
    f.host.fail.pull = "connection reset";
    await runUpgrade(f.host, f.store, PREVIOUS, { ...opts, origin: "cli", force: true });
    expect(await f.store.retries()).toEqual({});
  });
});

describe("resume", () => {
  // Each recorded phase, resumed with a Host where everything succeeds: where it ends and exactly what it calls.
  const fromPhase: [UpdaterState, UpdaterState["phase"], string[]][] = [
    [state("verified"), "good", UPGRADE],
    [state("preflight"), "good", UPGRADE.slice(1)],
    [state("pulled", { dumpDue: true }), "good", UPGRADE.slice(5)],
    [state("stopped", { dumpDue: true }), "failed", BACK],
    [state("dumped", { dumpDue: true }), "failed", BACK],
    [state("migrated", { dumpDue: true, dumped: true }), "good", ["migrationEnded", "installedSchema", ...UPGRADE.slice(9)]],
    [state("started", { dumped: true }), "good", UPGRADE.slice(9)],
    [state("prepared", { dumped: true }), "good", UPGRADE.slice(10)],
    [state("reopening", { dumped: true }), "good", UPGRADE.slice(11)],
    [state("good", { dumped: true }), "good", UPGRADE.slice(11)],
    [state("rollback", { dumped: true, why: "prepared: x" }), "failed", ["stop", "restoreDump", ...BACK]],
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

  test("migrated with no migration due runs the migrator again: the schema proves nothing", async () => {
    const w = setup(state("migrated", { dumpDue: false }), { installed: 19 });
    expect((await resume(w.host, w.store))?.phase).toBe("good");
    expect(w.hostCalls().slice(0, 4)).toEqual(["migrationEnded", "installedSchema", "migrate", `up ${TARGET.release}`]);
  });

  test("migrated with the schema still at 17: the migration did not apply, so the old release restarts", async () => {
    const w = setup(state("migrated", { dumpDue: true, dumped: true }), { installed: 17 });
    expect((await resume(w.host, w.store))?.phase).toBe("failed");
    expect(w.hostCalls()).toEqual(["migrationEnded", "installedSchema", ...BACK]);
  });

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

  test("reopening never rolls back: a kernel down after its first send is waited for, then failed_forward with one alert", async () => {
    const w = setup(state("reopening", { dumped: true }));
    w.host.fail.ready = "/ready did not answer within 180 s";
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "failed_forward" });
    expect(w.hostCalls()).toEqual([`open ${TARGET.release}`, "ready"]);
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
    expect(w.hostCalls().slice(-2)).toEqual(BACK);
  });

  test("an alert already recorded is not added again when a step is resumed", async () => {
    const w = setup();
    await w.store.alert("core-2026.12.20:a:failed", "first");
    await w.store.alert("core-2026.12.20:a:failed", "second");
    expect((await w.store.alerts()).map((a) => a.text)).toEqual(["first"]);
  });

  test("a settled failure whose alert was lost before the kill is told on the next start, once", async () => {
    const w = setup(state("failed_hard", { why: "rollback: restore failed" }));
    await resume(w.host, w.store);
    await resume(w.host, w.store);
    expect(await w.alertIds()).toEqual(["failed_hard"]);
    expect(w.hostCalls()).toEqual([]);
  });

  test("no state, or a settled one, resumes to nothing", async () => {
    const none = setup(null);
    expect(await resume(none.host, none.store)).toBeNull();
    const w = setup(state("good", { settled: true }));
    await resume(w.host, w.store);
    expect(w.hostCalls()).toEqual([]);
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

  test("one lock: a second holder is Busy until the first lets go", async () => {
    let inner: unknown = null;
    await withLock(dir, async () => {
      inner = await withLock(dir, async () => "ran").catch((e: unknown) => e);
    });
    expect(inner).toBeInstanceOf(Busy);
    expect(await withLock(dir, async () => "ran")).toBe("ran");
  });

  test("replaceBinary: checked, self-tested, old kept as .prev; a wrong digest or a failing selftest changes nothing", async () => {
    const bin = join(dir, "aidenhq-updater");
    writeFileSync(bin, "#!/bin/sh\necho old\n");
    chmodSync(bin, 0o755);
    const good = new TextEncoder().encode("#!/bin/sh\n[ \"$1\" = selftest ] && echo new\n");
    const bad = new TextEncoder().encode("#!/bin/sh\nexit 3\n");
    const file = `aidenhq-updater-${archKey()}`;
    await expect(replaceBinary({ source: source(world(), { [file]: good }), release: "core-2026.12.20", sha256: `sha256:${h("0")}`, bin, stateDir: dir })).rejects.toThrow(/not sha256:0000/);
    await expect(replaceBinary({ source: source(world(), { [file]: bad }), release: "core-2026.12.20", sha256: `sha256:${sha256(bad)}`, bin, stateDir: dir })).rejects.toThrow(/selftest/);
    expect(readFileSync(bin, "utf8")).toContain("echo old");
    expect(existsSync(`${bin}.new`)).toBe(false);
    await replaceBinary({ source: source(world(), { [file]: good }), release: "core-2026.12.20", sha256: `sha256:${sha256(good)}`, bin, stateDir: dir });
    expect(readFileSync(bin, "utf8")).toContain("echo new");
    expect(readFileSync(`${bin}.prev`, "utf8")).toContain("echo old");
  });
});
