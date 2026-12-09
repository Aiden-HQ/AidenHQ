// The upgrade shell against a recording Host and an in-memory Fs: every phase resumes to a defined state, migrate never
// runs twice, the dump is restored at most once, and from `reopening` on nothing rolls back (the plan's Review Focus 2 and 4).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Busy, Refused, Restart, archKey, fileStore, repair, replaceBinary, resume, runUpgrade, withLock, type UpdaterState } from "../../src/updater/index.ts";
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
  // What each alert was about (an id is release:attempt:what).
  const alertIds = async () => (await store.alerts()).map((a) => a.id.split(":").at(-1));
  return { log, fs, store, host, hostCalls, alertIds };
}
const opts = { origin: "kernel" as const, manifestSha256: h("9") };
const UPGRADE = ["selfDigest", "installedSchema", "disk", "missingImageBytes", "dbBytes", "pull", "stop", "dump", "migrate", `up ${TARGET.release}`, "prepared", `open ${TARGET.release}`, "ready", "verifyRoute", "tidySecrets", "prune"];
const BACK = [`up ${PREVIOUS.release}`, "ready"];

describe("runUpgrade", () => {
  test("a forced rerun starts the restored manual release from the CLI", async () => {
    const manual = manifest({ release: PREVIOUS.release, upgrade: "manual" });
    const afterRestore = state("failed", { to: manual, from: manual, settled: true, last: "restored", why: "restored by hand" });
    const refused = setup(afterRestore);
    await expect(runUpgrade(refused.host, refused.store, manual, { origin: "cli", manifestSha256: h("9") })).rejects.toThrow("manual upgrade");
    const w = setup(afterRestore);
    const s = await runUpgrade(w.host, w.store, manual, { origin: "cli", manifestSha256: h("9"), force: true });
    expect(s.phase).toBe("good");
    expect(w.hostCalls()).toContain(`up ${manual.release}`);
  });

  test("a two-release schema upgrade (17 to 19) dumps, migrates once and reopens", async () => {
    const w = setup();
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "good", settled: true, dumped: true, from: { release: PREVIOUS.release } });
    expect(w.hostCalls()).toEqual(UPGRADE);
    expect(await w.alertIds()).toEqual(["good"]);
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

  test("rollback after migrate: the dump is restored, the previous release starts, one alert", async () => {
    const w = setup();
    w.host.fail.prepared = "not prepared within 180 s";
    const s = await runUpgrade(w.host, w.store, TARGET, opts);
    expect(s).toMatchObject({ phase: "failed", why: "prepared: not prepared within 180 s" });
    expect(w.hostCalls().slice(UPGRADE.indexOf("prepared"))).toEqual(["prepared", "stop", "restoreDump", ...BACK]);
    expect(await w.alertIds()).toEqual(["failed"]);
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

  test("self-update: replace, exit for restart, then the new binary carries the same run on", async () => {
    const w = setup();
    w.host.digest = `sha256:${h("0")}`;
    await expect(runUpgrade(w.host, w.store, TARGET, opts)).rejects.toBeInstanceOf(Restart);
    expect(await w.store.read()).toMatchObject({ phase: "verified", replaced: true });
    expect(w.hostCalls()).toEqual(["selfDigest", "selfReplace"]);
    w.host.digest = TARGET.updater[archKey()];
    expect(await resume(w.host, w.store)).toMatchObject({ phase: "good", settled: true });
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

  test("replaceBinary: checked, self-tested, old kept as .prev; a wrong digest or a failing selftest changes nothing", async () => {
    const bin = join(dir, "aidenhq-updater");
    writeFileSync(bin, "#!/bin/sh\necho old\n");
    chmodSync(bin, 0o755);
    const good = new TextEncoder().encode("#!/bin/sh\n[ \"$1\" = selftest ] && echo new\n");
    const bad = new TextEncoder().encode("#!/bin/sh\nexit 3\n");
    const file = `aidenhq-updater-${archKey()}`;
    await expect(replaceBinary({ source: source({ binaries: { [file]: good } }), release: "core-2026.12.20", sha256: `sha256:${h("0")}`, bin, stateDir: dir })).rejects.toThrow(/not sha256:0000/);
    await expect(replaceBinary({ source: source({ binaries: { [file]: bad } }), release: "core-2026.12.20", sha256: `sha256:${sha256(bad)}`, bin, stateDir: dir })).rejects.toThrow(/selftest/);
    expect(readFileSync(bin, "utf8")).toContain("echo old");
    expect(existsSync(`${bin}.new`)).toBe(false);
    await replaceBinary({ source: source({ binaries: { [file]: good } }), release: "core-2026.12.20", sha256: `sha256:${sha256(good)}`, bin, stateDir: dir });
    expect(readFileSync(bin, "utf8")).toContain("echo new");
    expect(readFileSync(`${bin}.prev`, "utf8")).toContain("echo old");
  });
});
