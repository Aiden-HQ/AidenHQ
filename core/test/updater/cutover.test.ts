// The cutover verb against a fake legacy host and a fake new core that share one call log (plan p8 Task 9). The fakes keep
// the state a real host would (units enabled and running, the freeze marker, the warehouse's read-only default, the vault),
// so each test checks where the host ends, not only which calls ran.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkedProblems, CLAIMED_MS, DRAIN_MS, KEPT_UNITS, Paths, cutoverPaths, LEGACY_UNITS, Refused, afterGood, cutover, cutoverDryRun, cutoverResume, cutoverStore, fileStore, legacyHost, unknownUnits, type Exec, type CoreSide, type CutoverDeps, type CutoverState, type LegacyContainer, type LegacyHost, type LegacyUnit } from "../../src/updater/index.ts";
import { bundledManifests, connectionsPlan, modulesDir } from "../../src/cutover/index.ts";
import { ciRunnerCounts, ciRunnersValue } from "../../src/updater/index.ts";
import { TARGET, h, manifest, memFs } from "./world.ts";

const ROOT = "/home/owner/aidenhq";
const DIR = "/var/lib/aidenhq/updater";
const SECRET = "legacy-auth-secret\n";

type Unit = LegacyUnit & { present: boolean };
type Box = LegacyContainer & { present: boolean };
type World = {
  log: string[];
  fail: Partial<Record<string, string>>;
  /** After this call's effect, the process dies: the call never returns, and `died` resolves. */
  hangAfter: string | null;
  died: Promise<void>;
  die(): void;
  clock: number;
  legacy: {
    units: Unit[]; extraUnits: string[]; containers: Box[]; frozen: boolean; locked: boolean;
    warehouseRO: boolean; warehouseOthers: number; claimed: number; waiting: number; paperclipRO: boolean; vault: Map<string, string>; jobs: { id: string; running: boolean }[]; killed: string[];
    /** Legacy's ci module and instance settings, and the runner units whose container runs a job now. */
    ci: { enabled: boolean; fleetOrg: string | null; group: string }; busyRunners: string[];
  };
  core: { mark: string | null; installed: boolean; running: Set<string>; vault: Map<string, string>; live: boolean; routed: number; opened: Set<string>; adopted: string | null; started: number; layouts: number; discards: number; apps: { app: string; line: string; copy: { name: string; kind: "volume" | "dir" } | null }[]; copied: string[] };
  /** What the warehouse looked like when `import --stage tail` was called. */
  tailSaw: { ro: boolean; others: number; running: boolean } | null;
  /** The instance checkout's git (null: legacy has none), its commits and the local modules the release's codemod reports. */
  git: { commits: { sha: string; message: string }[]; pushed: string[] } | null;
  local: { module: string; state: "ported" | "kept" | "needs_agent"; written: boolean; apps: string[]; agents: string[]; line: string }[];
  /** The instance commit each staging copied the local modules at. */
  stagedAt: (string | undefined)[];
  /** Legacy's instance checkout, and the local modules the final import stage reports it left off. */
  instance: string | null;
  finalLeft: string[];
  verifySaw: { warehouseRunning: boolean } | null;
};

const unit = (name: string, scope: "user" | "system", enabled = true, active = true): Unit => ({ name, scope, enabled, active, present: true });
const box = (id: string, project: string, service: string, running = true): Box => ({ id, name: `${project}-${service}-1`, project, service, running, restart: "unless-stopped", present: true });

function world(): World {
  let die = () => undefined as void;
  const died = new Promise<void>((r) => (die = r));
  return {
    log: [], fail: {}, hangAfter: null, died, die, clock: Date.parse("2026-12-10T02:00:00Z"),
    legacy: {
      units: [unit("aidenhq-kernel.service", "user"), unit("aidenhq-computers.service", "user"), unit("prune-docker.timer", "user"), unit("aidenhq-backup.timer", "user", false, false), unit("aidenhq-ci-runner@1.service", "user"), unit("aidenhq-computer-net.service", "system")],
      extraUnits: [],
      containers: [box("c-board", "aidenhq", "board"), box("c-pc", "aidenhq", "paperclip"), box("c-slack", "aidenhq", "slack-live"), box("c-intake", "aidenhq", "intake-intake"), box("c-gate", "aidenhq", "gate"), box("c-wh", "app-warehouse", "postgres"), box("c-old", "aidenhq", "notion-sync", false)],
      frozen: false, locked: false, warehouseRO: false, warehouseOthers: 3, claimed: 0, waiting: 0, paperclipRO: false, vault: new Map([["slack_bot_token", "xoxb"]]), jobs: [], killed: [],
      ci: { enabled: false, fleetOrg: null, group: "" }, busyRunners: [],
    },
    core: { mark: null, installed: false, running: new Set(), vault: new Map(), live: false, routed: 0, opened: new Set(), adopted: null, started: 0, layouts: 0, discards: 0, apps: [], copied: [] },
    tailSaw: null, verifySaw: null, git: null, local: [], stagedAt: [], instance: null, finalLeft: [],
  };
}

class Died extends Error {}

function hosts(w: World): { legacy: LegacyHost; core: CoreSide } {
  // Logs the call, fails it when asked, and runs its effect; `hangAfter` kills the process after the effect.
  const call = async <T>(name: string, effect: () => T): Promise<T> => {
    w.log.push(name);
    const why = w.fail[name];
    if (why) throw new Error(why);
    const out = effect();
    if (w.hangAfter === name) {
      w.hangAfter = null;
      w.die();
      await new Promise<never>(() => undefined);
    }
    return out;
  };
  const rec = (r: { units: LegacyUnit[]; containers: LegacyContainer[] }) => r;
  const L = w.legacy;
  const byId = (id: string) => L.containers.find((c) => c.id === id);
  const live = () => L.containers.filter((c) => c.present).map(({ present: _p, ...c }) => c);
  const status = () => ({ frozen: L.frozen, running_jobs: L.jobs.filter((j) => j.running).length, running_checks: 0, claimed_records: L.claimed, event_head: 9 });
  const G = () => w.git!;
  const git = {
    dir: "/home/owner/aidenhq-instance",
    head: async () => G().commits.at(-1)?.sha ?? "0".repeat(40),
    commit: (_from: string, files: string[], message: string, attempt: string) => call(`git.commit ${files.join(" ")}`, () => {
      const had = G().commits.find((c) => c.message.includes(`AidenHQ-Cutover: ${attempt}`));
      if (had) return { sha: had.sha, made: true };
      if (!files.length) return { sha: G().commits.at(-1)?.sha ?? "0".repeat(40), made: false };
      const sha = String(G().commits.length + 1).repeat(40).slice(0, 40);
      G().commits.push({ sha, message: `${message}\n\nAidenHQ-Cutover: ${attempt}` });
      return { sha, made: true };
    }),
    revert: (attempt: string, message: string) => call("git.revert", () => {
      if (!G().commits.some((c) => c.message.includes(`AidenHQ-Cutover: ${attempt}`)) || G().commits.some((c) => c.message.includes(`AidenHQ-Cutover-Revert: ${attempt}`))) return false;
      G().commits.push({ sha: "f".repeat(40), message: `${message}\n\nAidenHQ-Cutover-Revert: ${attempt}` });
      return true;
    }),
    push: () => call("git.push", () => (G().pushed.push(G().commits.at(-1)?.sha ?? ""), "pushed")),
  };
  const legacy: LegacyHost = {
    root: ROOT,
    instanceGit: async () => (w.git ? git : null),
    vaultDir: async () => "/home/owner/.config/aidenhq",
    dataElsewhere: async () => null,
    warehouseReadOnly: () => call("legacy.warehouseReadOnly", () => L.warehouseRO),
    unitNames: () => call("legacy.unitNames", () => [...L.units.filter((u) => u.present).map((u) => u.name), ...L.extraUnits, ...KEPT_UNITS]),
    units: () => call("legacy.units", () => L.units.filter((u) => u.present).map(({ present: _p, ...u }) => u)),
    containers: () => call("legacy.containers", live),
    appHost: () => call("legacy.appHost", () => ({ secrets: [], volumes: [] })),
    connectionFacts: () => call("legacy.connectionFacts", () => ({ files: [], endpoints: {} })),
    sizes: () => call("legacy.sizes", () => ({ warehouse: 10e9, paperclip: 1e9, data: 5e9, logs: 2e9, volumes: 0 })),
    mounts: async () => ({ root: ROOT, uid: 1000, gid: 1000, instance: w.instance, logs: null, data: null, notes: null }),
    retireServe: async () => undefined,
    warehouseAccess: async () => ({ network: "app-warehouse", url: "postgres://u:p@wh:5432/d" }),
    dumpAppSchemas: () => call("legacy.dumpAppSchemas", () => undefined),
    archiveWarehouse: () => call("legacy.archiveWarehouse", () => []),
    localRepos: () => call("legacy.localRepos", () => []),
    exposureMode: async () => "tailscale",
    archiveVault: () => call("legacy.archiveVault", () => undefined),
    lockApply: () => call("legacy.lockApply", () => void (L.locked = true)),
    authSecret: () => call("legacy.authSecret", () => SECRET),
    freeze: (on) => call(`legacy.freeze ${on ? "on" : "off"}`, () => ((L.frozen = on), status())),
    status: () => call("legacy.status", status),
    runningJobs: () => call("legacy.runningJobs", () => L.jobs.filter((j) => j.running).map((j) => j.id)),
    claimedWaiting: () => call("legacy.claimedWaiting", () => L.waiting),
    ciFacts: () => call("legacy.ciFacts", () => L.ci),
    // As the real host: up runner units stop unless their container runs a job (or `force`); stopped, never disabled.
    drainRunners: (force) => call(`legacy.drainRunners${force ? " force" : ""}`, () => {
      const up = L.units.filter((u) => u.present && u.active && /^aidenhq-ci-runner@/.test(u.name));
      const busy = up.filter((u) => L.busyRunners.includes(u.name)).map((u) => u.name);
      const stopped = up.filter((u) => force || !busy.includes(u.name));
      for (const u of stopped) u.active = false;
      return { stopped: stopped.map((u) => u.name), busy };
    }),
    stopWriters: () => call("legacy.stopWriters", () => {
      for (const c of L.containers) if (!["slack-live", "paperclip"].includes(c.service) && c.project !== "app-warehouse") c.running = false;
    }),
    quiescePaperclip: () => call("legacy.quiescePaperclip", () => void (L.paperclipRO = true)),
    resetPaperclip: () => call("legacy.resetPaperclip", () => void (L.paperclipRO = false)),
    dumpPaperclip: (r) => call("legacy.dumpPaperclip", () => void (byId(rec(r).containers.find((c) => c.service === "paperclip")!.id)!.running = true)),
    stopPaperclip: () => call("legacy.stopPaperclip", () => void (byId("c-pc")!.running = false)),
    stopAllButWarehouse: () => call("legacy.stopAllButWarehouse", () => {
      for (const u of L.units) (u.active = false), (u.enabled = false);
      for (const c of L.containers) if (c.id !== "c-wh") (c.running = false), (c.restart = "no");
    }),
    killJobs: () => call("legacy.killJobs", () => {
      // Only after the legacy kernel stopped: a live kernel would settle a killed run as failed.
      if (L.units.find((u) => u.name === "aidenhq-kernel.service")?.active) throw new Error("killed a job under a live kernel");
      const ids = L.jobs.filter((j) => j.running).map((j) => j.id);
      L.killed.push(...ids);
      return ids;
    }),
    quiesceWarehouse: () => call("legacy.quiesceWarehouse", () => {
      byId("c-wh")!.running = true;
      L.warehouseRO = true;
      L.warehouseOthers = 0;
    }),
    resetWarehouse: () => call("legacy.resetWarehouse", () => void (L.warehouseRO = false)),
    disable: (r) => call("legacy.disable", () => {
      for (const u of L.units) if (rec(r).units.some((x) => x.name === u.name)) (u.enabled = false), (u.active = false);
      for (const c of L.containers) if (rec(r).containers.some((x) => x.id === c.id)) (c.restart = "no"), (c.running = false);
    }),
    delete: (r) => call("legacy.delete", () => {
      for (const u of L.units) if (rec(r).units.some((x) => x.name === u.name)) u.present = false;
      for (const c of L.containers) if (rec(r).containers.some((x) => x.id === c.id)) c.present = false;
    }),
    restore: (r) => call("legacy.restore", () => {
      for (const x of rec(r).units) {
        const u = L.units.find((u) => u.name === x.name)!;
        if (x.enabled) u.enabled = true;
        if (x.active) u.active = true;
      }
      for (const x of rec(r).containers) {
        byId(x.id)!.restart = x.restart;
        if (x.running) byId(x.id)!.running = true;
      }
    }),
  };
  const C = w.core;
  const core: CoreSide = {
    dumps: "/var/lib/aidenhq/dumps",
    cutoverPaths: cutoverPaths(Paths),
    connections: () => call("core.connections", () => undefined),
    stage: (_r, sha) => call("core.stage", () => void w.stagedAt.push(sha)),
    localPort: (_r, keep) => call(`core.localPort${keep ? " keep" : ""}`, () => ({ dir: keep ? "/var/lib/aidenhq/data/cutover/local-port" : "", modules: w.local })),
    archiveLocal: (m) => call(`core.archiveLocal ${m.module}`, () => `/var/lib/aidenhq/data/legacy-archive/local-modules/${m.module}`),
    legacyVault: () => call("core.legacyVault", () => undefined),
    carryAdapters: () => call("core.carryAdapters", () => []),
    connectionsPlan: () => call("core.connectionsPlan", () => []),
    unstage: () => call("core.unstage", () => undefined),
    exposure: () => call("core.exposure", () => undefined),
    disk: () => call("core.disk", () => ({ free: 500e9, total: 1000e9, dev: 1 })),
    dockerDisk: () => call("core.dockerDisk", () => ({ free: 500e9, total: 1000e9, dev: 1 })),
    installed: () => call("core.installed", () => C.installed),
    vaultRead: (n) => call(`core.vaultRead ${n}`, () => C.vault.get(n) ?? null),
    vaultWrite: (n, t) => call(`core.vaultWrite ${n}`, () => void C.vault.set(n, t)),
    layoutMark: () => call("core.layoutMark", () => C.mark),
    layout: (_m, mark) => call("core.layout", () => {
      C.mark = mark;
      C.installed = true;
      C.layouts += 1;
      C.running.add("postgres");
    }),
    startHeld: () => call("core.startHeld", () => {
      C.started += 1;
      C.running.add("kernel");
    }),
    // Paths and the flags that carry them are left out of the logged name.
    kernel: (args) => call(`kernel ${args.filter((a, i) => !a.startsWith("/") && !args[i + 1]?.startsWith("/") && a !== "--pc-schema" && a !== "cutover_pc").join(" ")}`, () => {
      if (args.includes("tail")) w.tailSaw = { ro: L.warehouseRO, others: L.warehouseOthers, running: byId("c-wh")!.running };
      if (args[0] === "verify") w.verifySaw = { warehouseRunning: byId("c-wh")!.running };
      if (args[0] === "accounts") C.live = true;
      if (args.includes("final")) return JSON.stringify({ ok: true, report: { stage: "final", counts: {}, listed: w.finalLeft.map((ref) => ({ kind: "local_module", ref, why: "it did not load" })) } });
      return "";
    }),
    appsPlan: () => call("core.appsPlan", () => C.apps),
    copyAppVolume: (_r, app) => call(`core.copyAppVolume ${app}`, () => void C.copied.push(app)),
    carryServices: (_r, data) => call(`core.carryServices ${data}`, () => []),
    legacyArchive: () => call("core.legacyArchive", () => []),
    carryLocalRepos: () => call("core.carryLocalRepos", () => []),
    restorePaperclip: () => call("core.restorePaperclip", () => undefined),
    prepared: () => call("core.prepared", () => undefined),
    stop: () => call("core.stop", () => C.running.clear()),
    discard: () => call("core.discard", () => {
      C.discards += 1;
      C.installed = false;
      C.mark = null;
      C.running.clear();
      C.vault.clear();
    }),
    route: () => call("core.route", () => {
      C.routed += 1;
      C.running.add("caddy");
    }),
    open: (r) => call("core.open", () => void C.opened.add(r)),
    ready: () => call("core.ready", () => undefined),
    verifyRoute: () => call("core.verifyRoute", () => ({ ok: true as const })),
    adopt: (m) => call("core.adopt", () => void (C.adopted = m.release)),
  };
  return { legacy, core };
}

function setup(w = world()) {
  const fsLog: string[] = [];
  const fs = memFs(fsLog);
  // Each recorded phase, with whether the new core's accounts were live when it was written.
  const trace: { phase: string; live: boolean }[] = [];
  const store = cutoverStore(DIR, fs);
  const deps = (): CutoverDeps => ({
    ...hosts(w),
    store: { read: store.read, write: async (s) => (trace.push({ phase: s.phase, live: w.core.live }), store.write(s)) },
    alerts: fileStore(DIR, fs),
    now: () => new Date(w.clock),
    // The drain's wait advances the fake clock; a job ends when its time comes.
    sleep: async (ms) => void (w.clock += ms),
  });
  const read = async () => (await cutoverStore(DIR, fs).read())!;
  const alerts = async () => (await fileStore(DIR, fs).alerts()).map((a) => a.id.split(":").at(-1));
  return { w, fs, fsLog, deps, read, alerts, trace, phases: () => trace.map((x) => x.phase) };
}
const opts = { release: TARGET, manifestSha256: h("9"), owner: "owner@example.com" };
// The calls `checked` and the dry run make that only read.
const READS = /^(legacy\.(containers|unitNames|units|ciFacts|sizes|status|warehouseReadOnly|appHost|connectionFacts)|core\.(disk|dockerDisk|installed|layoutMark|appsPlan|connectionsPlan|localPort))$/;
const PHASES_BEFORE = ["installed", "precopied", "frozen", "imported", "ingress_stopped", "verified"] as const;
// The call each phase makes that a test fails to force a rollback from that phase.
const FAIL_IN: Record<(typeof PHASES_BEFORE)[number], string> = {
  installed: "core.startHeld",
  precopied: "kernel import --stage pre --owner owner@example.com",
  frozen: "core.restorePaperclip",
  imported: "kernel import --stage final --owner owner@example.com",
  ingress_stopped: "kernel import --stage tail --owner owner@example.com",
  verified: "core.prepared",
};
/** Legacy runs as `checked` found it. */
function expectLegacyAsBefore(w: World) {
  const L = w.legacy;
  expect(L.units.filter((u) => u.present).map((u) => [u.name, u.enabled, u.active])).toEqual(world().legacy.units.map((u) => [u.name, u.enabled, u.active]));
  expect(L.containers.map((c) => [c.id, c.running, c.restart, c.present])).toEqual(world().legacy.containers.map((c) => [c.id, c.running, "unless-stopped", true]));
  expect(L.frozen).toBe(false);
  expect(L.warehouseRO).toBe(false);
  expect(L.paperclipRO).toBe(false);
  expect([...L.vault]).toEqual([["slack_bot_token", "xoxb"]]);
}
// A call log entry may carry a trailing argument (the vault path): match on its start.
const callIndex = (log: string[], name: string) => log.findIndex((l) => l === name || l.startsWith(`${name} `));

describe("the checkpoint", () => {
  const PAST = manifest({ release: "core-2026.12.27", min_from: TARGET.release });
  const needs = /core-2026\.12\.27 needs core-2026\.12\.20 installed first.*same cutover command.*with --release core-2026\.12\.20$/;

  test("a legacy install cannot cut over straight to a release past the checkpoint: nothing runs, the command to run is named", async () => {
    const t = setup();
    await expect(cutover(t.deps(), ROOT, { ...opts, release: PAST })).rejects.toThrow(needs);
    await expect(cutover(t.deps(), ROOT, { ...opts, release: PAST })).rejects.toBeInstanceOf(Refused);
    expect(t.w.log).toEqual([]);
    expect(t.fsLog.filter((l) => l.startsWith("write"))).toEqual([]);
  });

  test("the dry run refuses it the same way, before it reads the host", async () => {
    const t = setup();
    await expect(cutoverDryRun({ ...t.deps(), say: () => undefined }, ROOT, PAST)).rejects.toThrow(needs);
    expect(t.w.log).toEqual([]);
  });

  test("the checkpoint release itself (no min_from) is cut over to", async () => {
    const t = setup();
    expect((await cutover(t.deps(), ROOT, opts)).phase).toBe("good");
  });
});

describe("cutover", () => {
  test("a clean cutover runs every phase in order and ends good", async () => {
    const t = setup();
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "good", settled: true, legacy: { units: expect.any(Array) } });
    expect(t.phases()).toEqual(["checked", "installed", "precopied", "frozen", "imported", "ingress_stopped", "verified", "reopening", "good", "good"]);
    const { core, legacy } = t.w;
    expect(core).toMatchObject({ live: true, adopted: TARGET.release, started: 1 });
    expect([...core.opened]).toEqual([TARGET.release]);
    expect(legacy.units.every((u) => !u.present)).toBe(true);
    expect(legacy.containers.every((c) => !c.present)).toBe(true);
    expect(await t.alerts()).toEqual(["good"]);
    // Moved to the new core is news, not a page.
    expect((await fileStore(DIR, t.fs).alerts()).map((x) => x.kind)).toEqual(["info"]);
    expect(callIndex(t.w.log, "legacy.quiescePaperclip")).toBeLessThan(callIndex(t.w.log, "legacy.dumpPaperclip"));
    // The board's exposure is carried only once the core is open and ready (its route check needs /ready).
    expect(callIndex(t.w.log, "core.ready")).toBeLessThan(callIndex(t.w.log, "core.exposure"));
    expect(callIndex(t.w.log, "core.exposure")).toBeLessThan(callIndex(t.w.log, "core.verifyRoute"));
    // The importer runs its own check, then each stage once, with the owner passed through.
    expect(t.w.log.filter((l) => l.startsWith("kernel "))).toEqual([
      "kernel import --check --owner owner@example.com",
      "kernel import --stage pre --owner owner@example.com",
      "kernel import --stage final --owner owner@example.com",
      "kernel import --stage tail --owner owner@example.com",
      "kernel verify",
      "kernel accounts --live",
      "kernel import --report --post",
    ]);
    // The checks that need the placed services run after the caller released the updater lock, not inside the verb's locked drive.
    await afterGood(t.deps(), await t.read());
    expect(t.w.log.at(-1)).toBe("kernel signin-check");
  });

  test("each stage reads a fresh staged copy; the DDL comes before pre, legacy's vault before tail, and good drops the copies", async () => {
    const t = setup();
    await cutover(t.deps(), ROOT, { ...opts, connections: { slack: { source: "slack", account: "T1" } } });
    const steps = t.w.log.filter((l) => /^(core\.(stage|legacyVault|unstage|connections|carryServices|carryLocalRepos|legacyArchive)|legacy\.(dumpAppSchemas|archiveVault|archiveWarehouse)|kernel import)/.test(l));
    expect(steps).toEqual([
      "core.connections", "kernel import --check --owner owner@example.com",
      "core.connections", "legacy.dumpAppSchemas", "core.stage", "kernel import --stage pre --owner owner@example.com",
      "core.connections", "core.stage", "kernel import --stage final --owner owner@example.com",
      // Legacy's own services' data goes over after its vault is unpacked, and what no official module owns is archived, before the tail reads it.
      "core.connections", "core.stage", "legacy.archiveVault", "core.legacyVault", `core.carryServices ${ROOT}/data`, "core.carryLocalRepos", "legacy.archiveWarehouse", "core.legacyArchive", "kernel import --stage tail --owner owner@example.com",
      "core.unstage", "kernel import --report --post",
    ]);
    expect((await t.read()).connections).toEqual({ slack: { source: "slack", account: "T1" } });
  });

  test("the local modules' manifests are one instance commit: staged at it, pushed at good, the ones left off archived", async () => {
    const t = setup();
    t.w.instance = "/home/owner/aidenhq-instance";
    t.w.git = { commits: [{ sha: "a".repeat(40), message: "settings" }], pushed: [] };
    // The final import leaves one more off: its pin did not load.
    t.w.finalLeft = ["notes"];
    t.w.local = [
      { module: "notes", state: "ported", written: true, apps: ["notes"], agents: ["note-taker"], line: "local module notes: ports clean; apps notes" },
      { module: "legacy-bot", state: "needs_agent", written: true, apps: [], agents: ["bot"], line: "local module legacy-bot: needs an agent" },
      { module: "kept-one", state: "kept", written: false, apps: [], agents: [], line: "local module kept-one: already ported, kept" },
    ];
    const said: string[] = [];
    const s = await cutover({ ...t.deps(), say: (l) => void said.push(l) }, ROOT, opts);
    expect(s.phase).toBe("good");
    const [, made] = t.w.git.commits;
    expect(made?.message).toContain(`AidenHQ-Cutover: ${s.attempt}`);
    // One commit; every staging copies the modules as that commit holds them; the push comes only after the commit point.
    expect(t.w.git.commits).toHaveLength(2);
    expect(s.local).toMatchObject({ sha: made!.sha, made: true, left: ["legacy-bot", "notes"] });
    expect(t.w.stagedAt).toEqual([made!.sha, made!.sha, made!.sha]);
    expect(t.w.git.pushed).toEqual([made!.sha]);
    expect(callIndex(t.w.log, "core.adopt")).toBeLessThan(callIndex(t.w.log, "git.push"));
    expect(callIndex(t.w.log, "core.localPort keep")).toBeLessThan(callIndex(t.w.log, "core.stage"));
    expect(t.w.log).toContain("core.archiveLocal legacy-bot");
    expect(t.w.log).toContain("core.archiveLocal notes");
    expect(t.w.log).not.toContain("core.archiveLocal kept-one");
    expect(said).toContain("cutover: local module legacy-bot: needs an agent");
  });

  test("a rollback reverts the local modules' commit, and a resume finds it again instead of committing twice", async () => {
    const t = setup();
    t.w.instance = "/home/owner/aidenhq-instance";
    t.w.git = { commits: [{ sha: "a".repeat(40), message: "settings" }], pushed: [] };
    t.w.local = [{ module: "notes", state: "ported", written: true, apps: [], agents: [], line: "local module notes: ports clean" }];
    t.w.fail[FAIL_IN.frozen] = "boom";
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "rolled_back", settled: true });
    expect(t.w.git.commits.map((c) => c.message.split("\n").at(-1))).toEqual(["settings", `AidenHQ-Cutover: ${s.attempt}`, `AidenHQ-Cutover-Revert: ${s.attempt}`]);
    expect(t.w.git.pushed).toEqual([]);
    // A rollback asked again reverts nothing more.
    await cutover(t.deps(), ROOT, { ...opts, rollback: true });
    expect(t.w.git.commits).toHaveLength(3);
  });

  test("an instance checkout without git commits and pushes nothing, and every local module stays off and is archived", async () => {
    const t = setup();
    t.w.instance = "/home/owner/aidenhq-instance";
    t.w.local = [{ module: "notes", state: "ported", written: true, apps: [], agents: [], line: "local module notes: ports clean" }];
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "good", local: { sha: null, made: false, left: ["notes"] } });
    expect(t.w.stagedAt).toEqual([undefined, undefined, undefined]);
    expect(t.w.log.filter((l) => l.startsWith("git."))).toEqual([]);
    expect(t.w.log).toContain("core.archiveLocal notes");
  });

  test("a cutover that made no commit pushes nothing", async () => {
    const t = setup();
    t.w.instance = "/home/owner/aidenhq-instance";
    t.w.git = { commits: [{ sha: "a".repeat(40), message: "settings" }], pushed: [] };
    t.w.local = [{ module: "done", state: "kept", written: false, apps: [], agents: [], line: "local module done: already ported, kept" }];
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "good", local: { sha: "a".repeat(40), made: false, left: [] } });
    expect(t.w.log).not.toContain("git.push");
  });

  test("without an instance checkout the local modules are not looked at", async () => {
    const t = setup();
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "good", local: null });
    expect(t.w.log).not.toContain("core.localPort keep");
  });

  test("accounts stay not live until legacy ingress is disabled", async () => {
    const t = setup();
    await cutover(t.deps(), ROOT, opts);
    expect(t.trace.filter((x) => x.phase !== "good").every((x) => !x.live)).toBe(true);
    expect(callIndex(t.w.log, "legacy.disable")).toBeLessThan(callIndex(t.w.log, "kernel accounts --live"));
    expect(callIndex(t.w.log, "kernel accounts --live")).toBeLessThan(callIndex(t.w.log, "core.route"));
  });

  for (const phase of PHASES_BEFORE) {
    test(`rollback from ${phase} restarts legacy as it was`, async () => {
      const t = setup();
      t.w.fail[FAIL_IN[phase]] = "boom";
      const s = await cutover(t.deps(), ROOT, opts);
      expect(s).toMatchObject({ phase: "rolled_back", settled: true, last: phase });
      expect(s.why).toContain(`${phase}: boom`);
      expectLegacyAsBefore(t.w);
      // The new core is stopped and its accounts never went live: one consumer per source.
      expect(t.w.core.running.size).toBe(0);
      expect(t.w.core.live).toBe(false);
      expect(t.w.log).not.toContain("legacy.disable");
      expect(t.w.log).not.toContain("legacy.delete");
      const resets = [...(["ingress_stopped", "verified"].includes(phase) ? ["legacy.resetWarehouse"] : []), ...(["frozen", "imported", "ingress_stopped", "verified"].includes(phase) ? ["legacy.resetPaperclip"] : [])];
      expect(t.w.log.slice(-3 - resets.length)).toEqual(["core.stop", ...resets, "legacy.freeze off", "legacy.restore"]);
      expect(await t.alerts()).toEqual(["rolled_back"]);
    });
  }

  test("a failing reset still lifts the freeze and restarts legacy", async () => {
    const t = setup();
    t.w.fail["core.prepared"] = "gate closed";
    t.w.fail["legacy.resetPaperclip"] = "paperclip is slow";
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s.phase).toBe("failed_hard");
    expect(s.why).toContain("resetting Paperclip: paperclip is slow");
    expect(t.w.legacy.frozen).toBe(false);
    expect(t.w.legacy.units.find((u) => u.name === "aidenhq-kernel.service")).toMatchObject({ enabled: true, active: true });
  });

  test("legacy never restarts while the new core may still run", async () => {
    const t = setup();
    t.w.fail["core.prepared"] = "gate closed";
    t.w.fail["core.stop"] = "docker is away";
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s.phase).toBe("failed_hard");
    expect(t.w.log).not.toContain("legacy.restore");
    expect(t.w.log).not.toContain("legacy.freeze off");
  });

  test("a failed discard keeps the earlier attempt's core recognisable", async () => {
    const t = setup();
    t.w.fail["core.prepared"] = "gate closed";
    await cutover(t.deps(), ROOT, opts);
    const first = t.w.core.mark;
    t.w.fail["core.discard"] = "docker is away";
    t.w.clock += 60_000;
    expect((await cutover(t.deps(), ROOT, opts)).phase).toBe("rolled_back");
    delete t.w.fail["core.discard"];
    delete t.w.fail["core.prepared"];
    t.w.clock += 60_000;
    expect(t.w.core.mark).toBe(first);
    expect(await cutover(t.deps(), ROOT, opts)).toMatchObject({ phase: "good", settled: true });
  });

  test("a core laid out by a failed installed step is this cutover's to drop on the next attempt", async () => {
    const t = setup();
    t.w.fail["core.startHeld"] = "no";
    await cutover(t.deps(), ROOT, opts);
    delete t.w.fail["core.startHeld"];
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "good", settled: true });
    expect(t.w.core.discards).toBe(1);
  });

  test("rollback leaves one consumer: no new-core container runs and no account is live", async () => {
    const t = setup();
    t.w.fail["core.prepared"] = "gate closed";
    await cutover(t.deps(), ROOT, opts);
    expect(t.w.core.running.size).toBe(0);
    expect(t.w.core.live).toBe(false);
    expect(t.w.legacy.containers.find((c) => c.service === "slack-live")?.running).toBe(true);
  });

  test("the owner's --rollback mid-cutover restores legacy", async () => {
    const t = setup();
    t.w.hangAfter = "kernel import --stage final --owner owner@example.com";
    void cutover(t.deps(), ROOT, opts);
    await t.w.died;
    expect((await t.read()).phase).toBe("imported");
    const s = await cutover(t.deps(), ROOT, { ...opts, rollback: true });
    expect(s).toMatchObject({ phase: "rolled_back", settled: true, last: "imported" });
    expectLegacyAsBefore(t.w);
  });

  test("the warehouse stays readable and quiet until verify, and stops only at reopen", async () => {
    const t = setup();
    await cutover(t.deps(), ROOT, opts);
    expect(t.w.tailSaw).toEqual({ ro: true, others: 0, running: true });
    expect(t.w.verifySaw).toEqual({ warehouseRunning: true });
    expect(callIndex(t.w.log, "legacy.quiesceWarehouse")).toBeLessThan(callIndex(t.w.log, "kernel import --stage tail"));
    expect(callIndex(t.w.log, "kernel verify")).toBeLessThan(callIndex(t.w.log, "legacy.disable"));
  });

  test("auth secret is seeded before the kernel starts", async () => {
    const t = setup();
    await cutover(t.deps(), ROOT, opts);
    expect(callIndex(t.w.log, "core.vaultWrite auth_secret")).toBeLessThan(callIndex(t.w.log, "core.startHeld"));
    expect(callIndex(t.w.log, "core.layout")).toBeLessThan(callIndex(t.w.log, "core.vaultWrite auth_secret"));
    expect(t.w.core.vault.get("auth_secret")).toBe(SECRET);
  });

  test("an auth_secret equal to legacy's is kept; a different one stops the cutover", async () => {
    // The new vault already holds an auth_secret once the release is laid out.
    const withVault = (t: ReturnType<typeof setup>, v: string): CutoverDeps => {
      const d = t.deps();
      return { ...d, core: { ...d.core, layout: async (m, mark) => (await d.core.layout(m, mark), void t.w.core.vault.set("auth_secret", v)) } };
    };
    const same = setup();
    expect(await cutover(withVault(same, SECRET), ROOT, opts)).toMatchObject({ phase: "good" });
    expect(same.w.log).not.toContain("core.vaultWrite auth_secret");

    const other = setup();
    const s = await cutover(withVault(other, "another secret"), ROOT, opts);
    expect(s).toMatchObject({ phase: "rolled_back", last: "installed" });
    expect(s.why).toContain("different auth_secret");
    expect(other.w.log).not.toContain("core.startHeld");
  });

  test("prepared gates the commit point", async () => {
    const t = setup();
    t.w.fail["core.prepared"] = "a startup check failed";
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "rolled_back", last: "verified" });
    expect(t.phases()).not.toContain("reopening");
    expect(t.w.log).not.toContain("core.route");
  });

  for (const crash of ["legacy.disable", "kernel accounts --live", "core.route", "core.open"]) {
    test(`a crash after ${crash} in reopening repeats every step`, async () => {
      const t = setup();
      t.w.hangAfter = crash;
      void cutover(t.deps(), ROOT, opts);
      await t.w.died;
      expect((await t.read()).phase).toBe("reopening");
      // The owner cannot roll back after the commit point.
      await expect(cutover(t.deps(), ROOT, { ...opts, rollback: true })).rejects.toBeInstanceOf(Refused);
      const before = t.w.log.length;
      const s = await cutover(t.deps(), ROOT, opts);
      expect(s).toMatchObject({ phase: "good", settled: true });
      const again = t.w.log.slice(before);
      const steps = ["legacy.disable", "kernel accounts --live", "core.route", "core.open", "core.ready"].map((n) => again.indexOf(n));
      expect(steps.every((i) => i >= 0)).toBe(true);
      expect([...steps].sort((a, b) => a - b)).toEqual(steps);
      // Exactly once in effect: one release opened, accounts live, legacy disabled then deleted, no legacy restart.
      expect([...t.w.core.opened]).toEqual([TARGET.release]);
      expect(t.w.core.live).toBe(true);
      expect(t.w.log).not.toContain("legacy.restore");
      expect(t.w.legacy.units.every((u) => !u.present && !u.enabled)).toBe(true);
    });
  }

  test("a refused preflight then --rollback stops nothing, not even a core this verb did not make", async () => {
    const t = setup();
    t.w.core.installed = true;
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "failed", last: "checked" });
    expect(s.why).toContain("a new-core install already runs");
    const again = await cutover(t.deps(), ROOT, { ...opts, rollback: true });
    expect(again.phase).toBe("failed");
    expect(t.w.log).not.toContain("core.stop");
    expect(t.w.log).not.toContain("core.discard");
  });

  test("legacy already frozen, or its warehouse already read-only, stops checked", async () => {
    const t = setup();
    t.w.legacy.frozen = true;
    t.w.legacy.warehouseRO = true;
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s.phase).toBe("failed");
    expect(s.why).toContain("already frozen");
    expect(s.why).toContain("already read-only");
  });

  test("a failed reopen is retried forward when the verb runs again", async () => {
    const t = setup();
    t.w.fail["core.ready"] = "not ready yet";
    expect(await cutover(t.deps(), ROOT, opts)).toMatchObject({ phase: "failed_forward" });
    delete t.w.fail["core.ready"];
    expect(await cutover(t.deps(), ROOT, opts)).toMatchObject({ phase: "good", settled: true });
    expect(t.w.core.adopted).toBe(TARGET.release);
    expect(t.w.log).not.toContain("legacy.restore");
  });

  test("unknown legacy unit stops the cutover before anything changes", async () => {
    const t = setup();
    t.w.legacy.extraUnits = ["aidenhq-mystery.service"];
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "failed", last: "checked" });
    expect(s.why).toContain("aidenhq-mystery.service");
    expect(t.w.log.filter((l) => l !== "legacy.lockApply" && !READS.test(l))).toEqual([]);
    expect(await t.alerts()).toEqual(["failed"]);
  });

  test("drain kills only after the bound, once the legacy kernel is stopped", async () => {
    const t = setup();
    t.w.legacy.jobs = [{ id: "job-slow", running: true }, { id: "job-quick", running: true }];
    // job-quick ends in the first minutes; job-slow runs past the bound.
    const started = t.w.clock;
    const d = t.deps();
    const status = d.legacy.status;
    d.legacy = { ...d.legacy, status: async () => ((t.w.clock - started > 60_000 ? (t.w.legacy.jobs[1]!.running = false) : null), status()) };
    const s = await cutover(d, ROOT, opts);
    expect(s.phase).toBe("good");
    expect(t.w.clock - started).toBeGreaterThanOrEqual(DRAIN_MS);
    expect(s.interrupted).toEqual(["job-slow"]);
    expect(t.w.legacy.killed).toEqual(["job-slow"]);
    expect(callIndex(t.w.log, "legacy.stopAllButWarehouse")).toBeLessThan(callIndex(t.w.log, "legacy.killJobs"));
    expect(callIndex(t.w.log, "legacy.killJobs")).toBeLessThan(callIndex(t.w.log, "kernel import --stage tail"));
  });

  test("claimed writes settle while their executors still run", async () => {
    const t = setup();
    t.w.legacy.claimed = 1;
    const started = t.w.clock;
    const d = t.deps();
    const status = d.legacy.status;
    d.legacy = { ...d.legacy, status: async () => ((t.w.clock - started >= 30_000 ? (t.w.legacy.claimed = 0) : null), status()) };
    expect((await cutover(d, ROOT, opts)).phase).toBe("good");
    const stop = callIndex(t.w.log, "legacy.stopWriters");
    expect(t.w.log.slice(callIndex(t.w.log, "legacy.freeze on"), stop).filter((l) => l === "legacy.status").length).toBeGreaterThan(1);
    expect(t.w.clock - started).toBeLessThan(DRAIN_MS);
  });

  test("a write still claimed once no job runs waits legacy's executor bound, not the drain's, and imports as unknown", async () => {
    // An executor that died with the kernel, or a fleet op queued behind the apply lock the verb holds: it never settles.
    const t = setup();
    t.w.legacy.claimed = 1;
    const said: string[] = [];
    const started = t.w.clock;
    const s = await cutover({ ...t.deps(), say: (l) => void said.push(l) }, ROOT, opts);
    expect(s.phase).toBe("good");
    expect(t.w.clock - started).toBeGreaterThanOrEqual(CLAIMED_MS);
    expect(t.w.clock - started).toBeLessThan(CLAIMED_MS + 60_000);
    expect(said.join("\n")).toContain("draining legacy: 0 job(s) running, 1 write(s) claimed");
    expect(said.join("\n")).toContain("1 legacy write(s) still claimed 30 s after the last job ended");

    // One whose executor reports a live wait (a merge waiting on checks) keeps the drain's own bound.
    const u = setup();
    u.w.legacy.claimed = 1;
    u.w.legacy.waiting = 1;
    const from = u.w.clock;
    expect((await cutover(u.deps(), ROOT, opts)).phase).toBe("good");
    expect(u.w.clock - from).toBeGreaterThanOrEqual(DRAIN_MS);

    // A wait that clears after a minute starts the settle window then, not at the last job's end.
    const v = setup();
    v.w.legacy.claimed = 1;
    v.w.legacy.waiting = 1;
    const at = v.w.clock;
    const d = v.deps();
    const waiting = d.legacy.claimedWaiting;
    d.legacy = { ...d.legacy, claimedWaiting: async () => ((v.w.clock - at >= 60_000 ? (v.w.legacy.waiting = 0) : null), waiting()) };
    expect((await cutover(d, ROOT, opts)).phase).toBe("good");
    expect(v.w.clock - at).toBeGreaterThanOrEqual(60_000 + CLAIMED_MS);
    expect(v.w.clock - at).toBeLessThan(DRAIN_MS);
  });

  test("a reboot before resuming at verified re-enters at ingress_stopped", async () => {
    const t = setup();
    t.w.hangAfter = "kernel verify";
    void cutover(t.deps(), ROOT, opts);
    await t.w.died;
    // The reboot: enabled legacy units and containers with a restart policy come back; `ingress_stopped` left only the warehouse so.
    for (const u of t.w.legacy.units) u.active = u.enabled;
    for (const c of t.w.legacy.containers) c.running = c.restart !== "no" && c.id !== "c-old";
    expect(t.w.legacy.units.some((u) => u.active)).toBe(false);
    expect(t.w.legacy.containers.filter((c) => c.running).map((c) => c.id)).toEqual(["c-wh"]);
    const before = t.w.log.length;
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s.phase).toBe("good");
    const again = t.w.log.slice(before);
    expect(again.indexOf("legacy.lockApply")).toBe(0);
    expect(again.indexOf("legacy.stopAllButWarehouse")).toBeLessThan(again.indexOf("kernel verify"));
    expect(again).not.toContain("kernel import --stage final --owner owner@example.com");
  });

  test("a retry after a rollback drops the earlier attempt's core first", async () => {
    const t = setup();
    t.w.fail["core.prepared"] = "gate closed";
    await cutover(t.deps(), ROOT, opts);
    delete t.w.fail["core.prepared"];
    expect(t.w.core.installed).toBe(true);
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "good", settled: true });
    expect(t.w.core.discards).toBe(1);
  });

  test("a core this cutover did not lay out is never discarded", async () => {
    const t = setup();
    t.w.fail["core.prepared"] = "gate closed";
    await cutover(t.deps(), ROOT, opts);
    delete t.w.fail["core.prepared"];
    // After the rollback someone replaced the leftover with an install of their own.
    t.w.core.mark = "someone else";
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s.phase).toBe("failed");
    expect(s.why).toContain("a new-core install already runs");
    expect(t.w.core.discards).toBe(0);
  });

  test("--dry-run reads the host and changes nothing", async () => {
    const t = setup();
    const said: string[] = [];
    const say = (l: string) => void said.push(l);
    expect(await cutoverDryRun({ ...t.deps(), say }, ROOT, TARGET)).toEqual([]);
    expect(t.w.log.every((l) => READS.test(l))).toBe(true);
    expect(t.fsLog.filter((l) => l.startsWith("write"))).toEqual([]);
    expect(said.join("\n")).toContain(`would cut ${ROOT} over to ${TARGET.release}`);
    // Every legacy app is listed with what carries; nothing is copied.
    t.w.core.apps = [{ app: "notes", line: "notes (module notes): carries its volume app-notes_data into the app's /data", copy: { name: "app-notes_data", kind: "volume" } }];
    await cutoverDryRun({ ...t.deps(), say }, ROOT, TARGET);
    expect(said).toContain("dry run: app notes (module notes): carries its volume app-notes_data into the app's /data");
    // Each local module is named with its port's verdict; one that needs an agent never stops the cutover.
    t.w.local = [{ module: "legacy-bot", state: "needs_agent", written: true, apps: ["bot-app"], agents: [], line: "local module legacy-bot: needs an agent (it stays off until its port is finished); apps bot-app: todo calls.as" }];
    expect(await cutoverDryRun({ ...t.deps(), say }, ROOT, TARGET)).toEqual([]);
    expect(said).toContain("dry run: local module legacy-bot: needs an agent (it stays off until its port is finished); apps bot-app: todo calls.as");
    expect(t.w.core.copied).toEqual([]);
    // A blocked preflight is reported as such (the CLI exits non-zero on it).
    t.w.legacy.extraUnits = ["aidenhq-mystery.service"];
    expect(await cutoverDryRun({ ...t.deps(), say }, ROOT, TARGET)).toEqual([expect.stringContaining("aidenhq-mystery.service")]);
  });

  test("--dry-run lists the adapters' sessions and every sign-in, key and address legacy held as carried, none as to reconnect", async () => {
    const t = setup();
    // The release as it ships: the adapters its pins name, on images it pins.
    const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { foreign: Record<string, unknown> };
    const release = { ...TARGET, images: { ...TARGET.images, "telegram-adapter": `ghcr.io/aiden-hq/aidenhq-telegram-adapter@sha256:${h("a")}`, "whatsapp-adapter": `ghcr.io/aiden-hq/aidenhq-whatsapp-adapter@sha256:${h("b")}` }, foreign: pins.foreign };
    // A legacy install that ran Telegram and WhatsApp, a hosted Primer, a ClickHouse and a Jira at addresses of their own.
    const root = mkdtempSync(join(tmpdir(), "legacy-root-"));
    for (const d of ["modules/telegram/telegram-live/tdlib", "modules/whatsapp/whatsapp-live/wa", "modules/primer/db", "modules/primer/blobs"]) mkdirSync(join(root, "data", d), { recursive: true });
    const facts = {
      files: ["grafana_admin_password", "primer_connector_token", "primer_db_password", "telegram_api_hash", "telegram_api_id", "telegram_tdlib_key", "primer_mcp_url", "modules/primer/token.json", "modules/connections/clickhouse/token.json", "modules/connections/jira/token.json"],
      endpoints: {
        "modules/primer/token.json": "https://primer.example.com/mcp",
        "modules/connections/clickhouse/token.json": "https://eu.mcp.clickhouse.cloud/mcp",
        "modules/connections/jira/token.json": "https://mcp.atlassian.com/v1/sse",
      },
    };
    const said: string[] = [];
    const d = t.deps();
    const manifests = bundledManifests(modulesDir({})).manifests;
    const deps = {
      ...d,
      say: (l: string) => void said.push(l),
      legacy: { ...d.legacy, connectionFacts: async () => facts, mounts: async () => ({ root, uid: 1000, gid: 1000, instance: null, logs: null, data: null, notes: null }) },
      core: { ...d.core, connectionsPlan: async () => connectionsPlan(manifests, facts) },
    };
    expect(await cutoverDryRun(deps, root, release)).toEqual([]);
    const text = said.join("\n");
    expect(said).toContain("dry run: telegram (adapter): carries its session (tdlib) into the adapter's volume; key telegram_tdlib_key; secrets telegram_api_id, telegram_api_hash");
    expect(said).toContain("dry run: whatsapp (adapter): carries its session (wa) into the adapter's volume");
    // Legacy's self-hosted Primer: its database and documents into the release's own Primer, with the keys they were made with.
    expect(said).toContain("dry run: primer (services): carries its data (modules/primer/blobs, modules/primer/db) into its volumes; vault files primer_db_password, primer_connector_token");
    expect(said).toContain("dry run: connection primer (module primer): carries its sign-in; its address https://primer.example.com/mcp is saved as setting primer_mcp_url");
    expect(said).toContain("dry run: connection clickhouse (module clickhouse): carries its sign-in; its address https://eu.mcp.clickhouse.cloud/mcp is saved as setting clickhouse_mcp_url");
    expect(said).toContain("dry run: connection jira (module jira): carries its sign-in; its address https://mcp.atlassian.com/v1/sse is saved as setting atlassian_mcp_url");
    expect(said).toContain("dry run: grafana: legacy's database is not carried; once the release has placed monitoring's Grafana, the updater makes a Viewer service-account token through its API with the admin password (carried) as soon as Grafana is up, and stores it in the vault (grafana_service_account_token)");
    expect(text).not.toContain("reconnect");
    expect(text).not.toContain("Not carried");
    expect(said.filter((l) => l.startsWith("dry run: connection ")).join("\n")).not.toContain("not carried");
  });

  test("no secret reaches the state file, the alerts or the call log", async () => {
    const t = setup();
    await cutover(t.deps(), ROOT, opts);
    const text = [...t.fs.files.values(), ...t.w.log].join("\n");
    expect(text).not.toContain("legacy-auth-secret");
    expect(text).not.toContain("xoxb");
  });
});

describe("CI runners", () => {
  const RUNNER_IMAGE = { ...TARGET, images: { ...TARGET.images, "ci-runner": `ghcr.io/aiden-hq/ci-runner@sha256:${h("c")}` } };
  // Legacy with its ci module on: two fleet runners, one for Aiden-HQ waiting out a refused token, and one the owner disabled.
  function withRunners(t: ReturnType<typeof setup>) {
    const L = t.w.legacy;
    L.ci = { enabled: true, fleetOrg: "aidenhq-alpha", group: "ex44" };
    L.units = L.units.filter((u) => !u.name.startsWith("aidenhq-ci-runner@"));
    L.units.push(unit("aidenhq-ci-runner@1.service", "user"), unit("aidenhq-ci-runner@2.service", "user"), unit("aidenhq-ci-runner@Aiden-HQ-1.service", "user"), unit("aidenhq-ci-runner@9.service", "user", false, false));
    return t;
  }
  const runOpts = { ...opts, release: RUNNER_IMAGE };

  test("ciRunnerCounts reads each org's enabled units as legacy ran them", () => {
    const u = (name: string, enabled = true) => ({ name, scope: "user" as const, enabled, active: false });
    const units = [u("aidenhq-ci-runner@1.service"), u("aidenhq-ci-runner@2.service"), u("aidenhq-ci-runner@my-org-x-1.service"), u("aidenhq-ci-runner@My-Org-X-2.service"), u("aidenhq-ci-runner@3.service", false), u("aidenhq-ci-runner@bad_org.service"), u("aidenhq-kernel.service")];
    expect(ciRunnerCounts(units, "Fleet")).toEqual({ counts: [{ org: "Fleet", count: 2 }, { org: "my-org-x", count: 2 }], unnamed: 1 });
    expect(ciRunnersValue(ciRunnerCounts(units, "Fleet").counts)).toBe("Fleet:2 my-org-x:2");
    // No fleet org: legacy's `@<n>` units could not mint a token, so they name no org.
    expect(ciRunnerCounts(units, null)).toEqual({ counts: [{ org: "my-org-x", count: 2 }], unnamed: 3 });
  });

  test("--dry-run lists each org's runners and group, and refuses a release without the runner image", async () => {
    const t = withRunners(setup());
    const said: string[] = [];
    const say = (l: string) => void said.push(l);
    expect(await cutoverDryRun({ ...t.deps(), say }, ROOT, RUNNER_IMAGE)).toEqual([]);
    expect(said).toContain("dry run: ci runners: aidenhq-alpha x2 (Default group)");
    expect(said).toContain("dry run: ci runners: Aiden-HQ x1 (group ex44)");
    expect(t.w.log.every((l) => READS.test(l))).toBe(true);
    expect(await cutoverDryRun({ ...t.deps(), say }, ROOT, TARGET)).toEqual([expect.stringContaining("no ci-runner image")]);
    // Legacy's ci module off: its units are said and not carried; nothing is refused.
    t.w.legacy.ci = { ...t.w.legacy.ci, enabled: false };
    said.length = 0;
    expect(await cutoverDryRun({ ...t.deps(), say }, ROOT, TARGET)).toEqual([]);
    expect(said).toContain("dry run: ci runners: legacy's ci module is off, so its 3 enabled runner units are not carried");
  });

  test("checked refuses before anything is retired when the release has no runner image", async () => {
    const t = withRunners(setup());
    const s = await cutover(t.deps(), ROOT, opts);
    expect(s).toMatchObject({ phase: "failed", last: "checked" });
    expect(s.why).toContain("no ci-runner image");
    expect(t.w.log.filter((l) => l !== "legacy.lockApply" && !READS.test(l))).toEqual([]);
  });

  test("every import stage carries the same per-org counts", async () => {
    const t = withRunners(setup());
    expect((await cutover(t.deps(), ROOT, runOpts)).phase).toBe("good");
    for (const stage of ["pre", "final", "tail"]) expect(t.w.log).toContain(`kernel import --stage ${stage} --owner owner@example.com --ci-runners aidenhq-alpha:2 Aiden-HQ:1`);
  });

  test("the drain stops idle runners at once and waits for a busy one, which a rollback starts again", async () => {
    const t = withRunners(setup());
    t.w.legacy.busyRunners = ["aidenhq-ci-runner@2.service"];
    const started = t.w.clock;
    const d = t.deps();
    const drain = d.legacy.drainRunners;
    // The busy runner's job ends after two minutes.
    d.legacy = { ...d.legacy, drainRunners: async (force) => ((t.w.clock - started > 120_000 ? (t.w.legacy.busyRunners = []) : null), drain(force)) };
    t.w.fail["core.prepared"] = "gate closed";
    const s = await cutover(d, ROOT, runOpts);
    const log = t.w.log;
    const first = log.indexOf("legacy.drainRunners");
    expect(first).toBeLessThan(callIndex(log, "legacy.stopWriters"));
    expect(t.w.clock - started).toBeGreaterThan(120_000);
    expect(t.w.clock - started).toBeLessThan(DRAIN_MS);
    expect(log.indexOf("legacy.drainRunners force")).toBeLessThan(callIndex(log, "legacy.stopWriters"));
    // The rollback: legacy as `checked` found it, runner units included (the one waiting out a token runs again too).
    expect(s.phase).toBe("rolled_back");
    const runners = t.w.legacy.units.filter((u) => u.name.startsWith("aidenhq-ci-runner@"));
    expect(runners.map((u) => [u.name, u.enabled, u.active])).toEqual([
      ["aidenhq-ci-runner@1.service", true, true],
      ["aidenhq-ci-runner@2.service", true, true],
      ["aidenhq-ci-runner@Aiden-HQ-1.service", true, true],
      ["aidenhq-ci-runner@9.service", false, false],
    ]);
  });

  test("a runner still busy at the drain's bound is stopped and named", async () => {
    const t = withRunners(setup());
    t.w.legacy.busyRunners = ["aidenhq-ci-runner@Aiden-HQ-1.service"];
    const said: string[] = [];
    const started = t.w.clock;
    const s = await cutover({ ...t.deps(), say: (l) => void said.push(l) }, ROOT, runOpts);
    expect(s.phase).toBe("good");
    expect(t.w.clock - started).toBeGreaterThanOrEqual(DRAIN_MS);
    expect(said.join("\n")).toContain("CI runners still running a job at the drain's end were stopped (aidenhq-ci-runner@Aiden-HQ-1.service)");
  });
});

describe("cutoverResume", () => {
  const base = (phase: CutoverState["phase"], o: Partial<CutoverState> = {}): CutoverState => ({
    phase, legacyRoot: ROOT, owner: null, connections: {}, to: TARGET, manifestSha256: h("9"), attempt: "a", legacy: { units: [], containers: [] }, local: null, interrupted: [], coreLeft: "a", settled: false, last: null, why: null, at: "", ...o,
  });
  test("before reopen it continues, or rolls back on --rollback", () => {
    expect(cutoverResume(base("precopied"), { rollback: false })).toEqual({ run: base("precopied") });
    expect(cutoverResume(base("imported"), { rollback: false })).toMatchObject({ run: { phase: "frozen" } });
    expect(cutoverResume(base("verified"), { rollback: false })).toMatchObject({ run: { phase: "ingress_stopped" } });
    expect(cutoverResume(base("frozen"), { rollback: true })).toMatchObject({ run: { phase: "rolled_back", last: "frozen" } });
  });
  test("from reopening on it only goes forward", () => {
    expect(cutoverResume(base("reopening"), { rollback: false })).toMatchObject({ run: { phase: "reopening" } });
    // Running the verb again after a failed reopen retries it forward.
    expect(cutoverResume(base("failed_forward"), { rollback: false })).toMatchObject({ run: { phase: "reopening" } });
    expect(cutoverResume(base("good"), { rollback: false })).toMatchObject({ run: { phase: "good" } });
    expect(cutoverResume(base("good", { settled: true }), { rollback: false })).toMatchObject({ done: { phase: "good" } });
    for (const p of ["reopening", "good", "failed_forward"] as const) expect(cutoverResume(base(p), { rollback: true })).toHaveProperty("refused");
  });
  test("nothing rolls back before checked passed", () => {
    expect(cutoverResume(base("failed", { legacy: null, coreLeft: null }), { rollback: true })).toHaveProperty("done");
    expect(cutoverResume(base("checked", { legacy: null, coreLeft: null }), { rollback: true })).toMatchObject({ run: { phase: "failed" } });
  });
  test("a failed rollback runs again on --rollback", () => {
    expect(cutoverResume(base("failed_hard"), { rollback: true })).toMatchObject({ run: { phase: "rolled_back" } });
    expect(cutoverResume(base("failed_hard"), { rollback: false })).toHaveProperty("done");
  });
});

describe("legacy units", () => {
  test("the vault, the updater and the graduation VM are never retired", () => {
    for (const k of KEPT_UNITS) expect(LEGACY_UNITS).not.toContain(k);
    expect(unknownUnits([...KEPT_UNITS, "aidenhq-ci-runner@4.service", "aidenhq-apply-1733.service", "aidenhq-apply-recover.service", "aidenhq-docker-proxy.service", "aidenhq-docker-proxy.socket"])).toEqual([]);
    expect(unknownUnits(["aidenhq-graduation-core.service"])).toEqual(["aidenhq-graduation-core.service"]);
  });

  test("a host's kernel updates are kept: setup installs them, so checked must not refuse them as unknown units", () => {
    // `checked` refuses a host holding an aidenhq* unit neither table names, so a missing entry would block the migration.
    for (const n of ["aidenhq-kernel-updates.service", "aidenhq-kernel-updates.timer"]) {
      expect(KEPT_UNITS).toContain(n);
      expect(LEGACY_UNITS).not.toContain(n);
    }
  });
});

describe("the disk preflight", () => {
  const facts = (docker: { free: number; dev: number }) => ({
    units: [], disk: { free: 500e9, total: 1000e9, dev: 1 }, dockerDisk: { total: 100e9, ...docker }, sizes: { warehouse: 1e9, paperclip: 0, data: 1e9, logs: 0, volumes: 20e9 },
    coreInstalled: false, dataElsewhere: null, frozen: false, warehouseReadOnly: false, clashes: [], containers: [],
  });
  test("app volumes are checked against Docker's own filesystem when it is another one", () => {
    expect(checkedProblems(facts({ free: 10e9, dev: 2 }))).toEqual([expect.stringContaining("not enough disk for the apps' volumes on Docker's filesystem")]);
    expect(checkedProblems(facts({ free: 50e9, dev: 2 }))).toEqual([]);
    // One filesystem: the volumes count with the rest, and Docker's own free space is not asked again.
    expect(checkedProblems(facts({ free: 10e9, dev: 1 }))).toEqual([]);
  });
});

describe("legacy host commands", () => {
  // The real adapter against a recording Exec: which systemctl and docker calls it makes.
  function recorded() {
    const calls: string[][] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv);
      if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
      if (argv[0] === "pgrep") return { code: 1, out: "", err: "" };
      if (argv[0] === "docker" && argv[1] === "inspect") return { code: 0, out: "c-wh\tunless-stopped\n", err: "" };
      if (argv[0] === "docker" && argv[1] === "ps") return { code: 0, out: `c-wh\tapp-warehouse-postgres-1\trunning\tapp-warehouse\tpostgres\t${tmpdir()}/data/apps/warehouse.json\n`, err: "" };
      return { code: 0, out: "", err: "" };
    };
    return { calls, host: legacyHost({ root: tmpdir(), exec, sleep: async () => undefined }) };
  }
  const rec = { units: [unit("aidenhq-kernel.service", "user"), unit("aidenhq-thp.service", "system")], containers: [] };

  test("the public firewall is kept: never recorded, so never stopped, disabled or deleted", () => {
    for (const n of ["aidenhq-public-fw.service", "aidenhq-public-fw.path", "aidenhq-public-fw-reload.service"]) {
      expect(KEPT_UNITS).toContain(n);
      expect(LEGACY_UNITS).not.toContain(n);
    }
  });

  test("the stop survives a reboot: units disabled and restart policies off, the warehouse untouched", async () => {
    const r = recorded();
    await r.host.stopAllButWarehouse(rec);
    expect(r.calls.some((c) => c[0] === "systemctl" && c.includes("disable") && c.includes("aidenhq-thp.service"))).toBe(true);
    expect(r.calls.some((c) => c[1] === "update" && c.includes("--restart=no") && c.includes("c-wh"))).toBe(false);
  });

  test("the notes vault is resolved as legacy's apply does: ~, $HOME and ${HOME} are the legacy user's home, nothing else expands", async () => {
    const home = mkdtempSync(join(tmpdir(), "legacy-home-"));
    const root = mkdtempSync(join(tmpdir(), "legacy-root-"));
    try {
      mkdirSync(join(home, "vault"));
      const exec: Exec = async (argv) => (argv[0] === "id" ? { code: 0, out: "owner\n", err: "" } : argv[0] === "getent" ? { code: 0, out: `owner:x:1000:1000::${home}:/bin/bash\n`, err: "" } : { code: 0, out: "", err: "" });
      const notes = async (line: string) => {
        writeFileSync(join(root, ".env"), `${line}\n`);
        return (await legacyHost({ root, exec, sleep: async () => undefined }).mounts()).notes;
      };
      expect(await notes('VAULT_DIR="$HOME/vault"')).toBe(join(home, "vault"));
      expect(await notes("VAULT_DIR=${HOME}/vault")).toBe(join(home, "vault"));
      expect(await notes("VAULT_DIR=~/vault")).toBe(join(home, "vault"));
      expect(await notes(`VAULT_DIR=${join(home, "vault")}`)).toBe(join(home, "vault"));
      expect(await notes("VAULT_DIR=$OTHER/vault")).toBeNull();
      expect(await notes("VAULT_DIR=$(whoami)")).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an app volume no container mounts is legacy's only when its project is one of this checkout's apps", async () => {
    const root = mkdtempSync(join(tmpdir(), "legacy-root-"));
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config/apps.modules.yaml"), "apps:\n  - name: notes\n");
    const exec: Exec = async (argv) => {
      if (argv[0] === "docker" && argv[1] === "ps") return { code: 0, out: "", err: "" };
      if (argv[0] === "docker" && argv[1] === "volume" && argv[2] === "ls") return { code: 0, out: "app-notes_data\tapp-notes\napp-other_data\tapp-other\napp-warehouse_pg\tapp-warehouse\n", err: "" };
      if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
      if (argv[0] === "getent") return { code: 0, out: "owner:x:1000:1000::/home/owner:/bin/sh\n", err: "" };
      return { code: 1, out: "", err: "" };
    };
    const host = legacyHost({ root, exec, sleep: async () => undefined });
    expect((await host.appHost()).volumes).toEqual([{ app: "notes", name: "app-notes_data", kind: "volume", target: null }]);
  });

  test("the runners' drain stops idle units, never disables them, and leaves a runner with a job until forced", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv);
      if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
      if (argv.includes("list-units")) return { code: 0, out: "aidenhq-ci-runner@1.service loaded active running x\naidenhq-ci-runner@Aiden-HQ-2.service loaded activating start-pre x\naidenhq-ci-runner@3.service loaded inactive dead x\n", err: "" };
      if (argv[0] === "docker" && argv[1] === "top") return { code: 0, out: argv[2] === "aidenhq-ci-runner-1" ? "UID PID CMD\nrunner 1 Runner.Listener\nrunner 2 Runner.Worker spawnclient\n" : "UID PID CMD\nrunner 1 Runner.Listener\n", err: "" };
      return { code: 0, out: "", err: "" };
    };
    const root = mkdtempSync(join(tmpdir(), "ahq-drain-"));
    const host = legacyHost({ root, exec, sleep: async () => undefined });
    expect(await host.drainRunners(false)).toEqual({ stopped: ["aidenhq-ci-runner@Aiden-HQ-2.service"], busy: ["aidenhq-ci-runner@1.service"] });
    // The busy unit's next start waits on its own backoff marker, so it takes no new job after this one; written as the legacy user.
    expect(calls.find((c) => c[0] === "runuser")).toEqual(["runuser", "-u", "owner", "--", "sh", "-c", expect.stringContaining("mv -f"), "sh", join(root, "data", "ci-runner"), "1.backoff"]);
    expect(calls.filter((c) => c[0] === "docker" && c[1] === "top").map((c) => c[2])).toEqual(["aidenhq-ci-runner-1", "aidenhq-ci-runner-Aiden-HQ-2"]);
    expect(calls.some((c) => c.includes("disable"))).toBe(false);
    calls.length = 0;
    expect((await host.drainRunners(true)).stopped).toEqual(["aidenhq-ci-runner@1.service", "aidenhq-ci-runner@Aiden-HQ-2.service"]);
    expect(calls.find((c) => c.includes("stop"))).toEqual(expect.arrayContaining(["stop", "aidenhq-ci-runner@1.service", "aidenhq-ci-runner@Aiden-HQ-2.service"]));
  });

  test("a failed step names the error at the end of its output, not the warnings before it", async () => {
    const warnings = 'level=warning msg="Found orphan containers (' + "aidenhq-x-1, ".repeat(60) + ')"\n';
    const exec: Exec = async (argv) => {
      if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
      if (argv.includes("start")) return { code: 1, out: "", err: `${warnings}dependency failed to start: container aidenhq-postgres-1 exited (0)` };
      return { code: 0, out: "", err: "" };
    };
    const host = legacyHost({ root: mkdtempSync(join(tmpdir(), "ahq-restore-")), exec, sleep: async () => undefined });
    const error = await host.restore({ units: [{ name: "aidenhq-kernel.service", scope: "user", enabled: true, active: true }], containers: [] }).then(() => null, (e: unknown) => e);
    expect(String(error)).toContain("dependency failed to start: container aidenhq-postgres-1 exited (0)");
  });

  test("an early rollback applies legacy's CI firewall again (the new layout rewrote its table)", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv);
      if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
      return { code: 0, out: "", err: "" };
    };
    const host = legacyHost({ root: mkdtempSync(join(tmpdir(), "ahq-restore-")), exec, sleep: async () => undefined });
    await host.restore({ units: [{ name: "aidenhq-ci-net.service", scope: "system", enabled: true, active: true }, { name: "aidenhq-ci-runner@1.service", scope: "user", enabled: true, active: true }], containers: [] });
    expect(calls).toContainEqual(["systemctl", "restart", "aidenhq-ci-net.service"]);
  });

  test("a rollback starts a periodic job's timer, not the job its timer runs", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv);
      if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
      return { code: 0, out: "", err: "" };
    };
    const host = legacyHost({ root: mkdtempSync(join(tmpdir(), "ahq-restore-")), exec, sleep: async () => undefined });
    const unit = (name: string) => ({ name, scope: "user" as const, enabled: true, active: true });
    await host.restore({ units: [unit("aidenhq-kernel.service"), unit("aidenhq-security-sbom.service"), unit("aidenhq-security-sbom.timer")], containers: [] });
    const start = calls.find((c) => c.includes("start") && c.includes("aidenhq-kernel.service"));
    expect(start).toEqual(expect.arrayContaining(["aidenhq-kernel.service", "aidenhq-security-sbom.timer"]));
    expect(calls.some((c) => c.includes("start") && c.includes("aidenhq-security-sbom.service"))).toBe(false);
    // A service started by hand while its timer was stopped: nothing else would resume it, so it is started.
    calls.length = 0;
    await host.restore({ units: [unit("aidenhq-backup.service"), { ...unit("aidenhq-backup.timer"), active: false }], containers: [] });
    expect(calls.find((c) => c.includes("start"))).toEqual(expect.arrayContaining(["aidenhq-backup.service"]));
  });

  test("a runner Docker can't read counts as busy; a vanished one as idle", async () => {
    const exec: Exec = async (argv) => {
      if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
      if (argv.includes("list-units")) return { code: 0, out: "aidenhq-ci-runner@1.service loaded active running x\naidenhq-ci-runner@2.service loaded active running x\n", err: "" };
      if (argv[0] === "docker" && argv[1] === "top") return argv[2] === "aidenhq-ci-runner-1" ? { code: 1, out: "", err: "Error response from daemon: context deadline exceeded" } : { code: 1, out: "", err: "Error: No such container: aidenhq-ci-runner-2" };
      return { code: 0, out: "", err: "" };
    };
    const host = legacyHost({ root: mkdtempSync(join(tmpdir(), "ahq-drain-")), exec, sleep: async () => undefined });
    expect(await host.drainRunners(false)).toEqual({ stopped: ["aidenhq-ci-runner@2.service"], busy: ["aidenhq-ci-runner@1.service"] });
  });

  test("an ephemeral runner container gone mid-stop is expected, and one with no restart policy is never updated", async () => {
    // c-run is a --rm runner (restart no) that removes itself as its job ends; c-board stays. `vanish` says when it goes.
    const files = `${tmpdir()}/docker-compose.yml`;
    const fake = (vanish: "inspect" | "stop") => {
      let gone = false;
      const calls: string[][] = [];
      const exec: Exec = async (argv) => {
        calls.push(argv);
        if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
        if (argv[0] === "pgrep") return { code: 1, out: "", err: "" };
        if (argv[0] === "docker" && argv[1] === "ps") return { code: 0, out: [`c-board\taidenhq-board-1\trunning\taidenhq\tboard\t${files}`, ...(gone ? [] : [`c-run\taidenhq-ci-runner-1\trunning\taidenhq\tci-runner\t${files}`])].join("\n") + "\n", err: "" };
        if (argv[0] === "docker" && argv[1] === "inspect") {
          if (vanish === "inspect") gone = true;
          const missing = gone && argv.includes("c-run");
          const lines = argv.slice(4).flatMap((id) => (id === "c-board" ? ["c-board\tunless-stopped\t0"] : id === "c-run" && !gone ? ["c-run\tno\t0"] : []));
          return { code: missing ? 1 : 0, out: `${lines.join("\n")}\n`, err: missing ? "Error: No such object: c-run" : "" };
        }
        if (argv[0] === "docker" && argv[1] === "stop" && argv.includes("c-run")) {
          if (vanish === "stop") gone = true;
          return { code: 1, out: "", err: "Error response from daemon: No such container: c-run" };
        }
        return { code: 0, out: "", err: "" };
      };
      return { calls, host: legacyHost({ root: tmpdir(), exec, sleep: async () => undefined }) };
    };
    for (const vanish of ["inspect", "stop"] as const) {
      const f = fake(vanish);
      await f.host.stopAllButWarehouse({ units: [], containers: [] });
      expect(f.calls.filter((c) => c[1] === "update").flat()).not.toContain("c-run");
      expect(f.calls.some((c) => c[1] === "update" && c.includes("c-board"))).toBe(true);
      // The last stop is of what is still there.
      expect(f.calls.filter((c) => c[1] === "stop").at(-1)).toEqual(["docker", "stop", "c-board"]);
    }
  });

  test("ciFacts reads legacy's ci module and its instance settings, and says off when they are missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "legacy-root-"));
    const inst = mkdtempSync(join(tmpdir(), "legacy-inst-"));
    const exec: Exec = async () => ({ code: 0, out: "", err: "" });
    try {
      expect(await legacyHost({ root, exec }).ciFacts()).toEqual({ enabled: false, fleetOrg: null, group: "" });
      mkdirSync(join(root, "config"));
      writeFileSync(join(root, "config/modules.json"), JSON.stringify([{ name: "ci", enabled: true }, { name: "github", enabled: true }]));
      writeFileSync(join(root, ".env"), `AIDENHQ_INSTANCE_DIR=${inst}\n`);
      writeFileSync(join(inst, "instance.yaml"), "settings:\n  github_fleet_org: aidenhq-alpha\n  ci_org_runner_group: ex44 # restricted\n");
      expect(await legacyHost({ root, exec }).ciFacts()).toEqual({ enabled: true, fleetOrg: "aidenhq-alpha", group: "ex44" });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(inst, { recursive: true, force: true });
    }
  });

  test("a dry run's read of the warehouse never starts it", async () => {
    const r = recorded();
    await r.host.warehouseReadOnly();
    expect(r.calls.some((c) => c[0] === "docker" && c[1] === "exec")).toBe(true);
    expect(r.calls.some((c) => c[0] === "docker" && c[1] === "start")).toBe(false);
  });
});
