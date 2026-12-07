// The new core's real cutover adapter (cutover-core.ts) and the real host setup, driven through a whole cutover with a recording
// Exec and file roots in a temp dir: before the commit point it never touches what legacy owns (its units, its vault's paths,
// Docker's daemon.json, its containers and compose services), and the warehouse password never reaches an argv.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { cutover, cutoverCore, cutoverStore, dockerHost, fileStore, hostSetup, isLegacyUnit, seedFiles, type CutoverState, type Exec, type LegacyHost, type Paths } from "../../src/updater/index.ts";
import { TARGET, h } from "./world.ts";

const PASSWORD = "wh-s3cret-pw";
const LEGACY_IDS = ["c-board", "c-pc", "c-slack", "c-gate", "c-wh"];
const LEGACY_SERVICES = ["board", "paperclip", "slack-live", "gate", "notion-sync"];

// Every file under `dir`, relative to it.
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

function legacyFake(): LegacyHost {
  const nothing = async () => undefined;
  const status = async () => ({ frozen: false, running_jobs: 0, running_checks: 0, claimed_records: 0, event_head: 1 });
  return {
    root: "/home/owner/aidenhq",
    vaultDir: async () => "/home/owner/.config/aidenhq",
    dataElsewhere: async () => null,
    warehouseReadOnly: async () => false,
    unitNames: async () => ["aidenhq-kernel.service", "aidenhq-vault.service"],
    units: async () => [{ name: "aidenhq-kernel.service", scope: "user", enabled: true, active: true }],
    containers: async () => [{ id: "c-wh", name: "app-warehouse-postgres-1", project: "app-warehouse", service: "postgres", running: true, restart: "unless-stopped" }],
    sizes: async () => ({ warehouse: 1, paperclip: 1, data: 1, logs: 1 }),
    mounts: async () => ({ root: "/home/owner/aidenhq", uid: 1000, gid: 1000, instance: "/home/owner/aidenhq-instance", logs: "/home/owner/.local/state/aidenhq-runner/logs" }),
    warehouseAccess: async () => ({ network: "app-warehouse", url: `postgres://postgres:${PASSWORD}@app-warehouse-postgres-1:5432/warehouse` }),
    dumpAppSchemas: nothing,
    lockApply: nothing,
    authSecret: async () => "legacy-secret",
    freeze: status,
    status,
    runningJobs: async () => [],
    stopWriters: nothing,
    quiescePaperclip: nothing,
    resetPaperclip: nothing,
    dumpPaperclip: nothing,
    stopPaperclip: nothing,
    stopAllButWarehouse: nothing,
    killJobs: async () => [],
    quiesceWarehouse: nothing,
    resetWarehouse: nothing,
    disable: nothing,
    delete: nothing,
    restore: nothing,
  };
}

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "cutover-core-"));
  const paths: Paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const roots = { etc: join(tmp, "etc"), home: join(tmp, "root"), run: join(tmp, "tmpfs") };
  mkdirSync(roots.home);
  const stateDir = join(tmp, "updater");
  mkdirSync(stateDir, { recursive: true });
  // Each call with the phase recorded when it ran, and the env it was given.
  let phase = "";
  const calls: { argv: string[]; phase: string; env?: Record<string, string> }[] = [];
  const exec: Exec = async (argv, o = {}) => {
    calls.push({ argv, phase, ...(o.env ? { env: o.env } : {}) });
    const line = argv.join(" ");
    if (line.startsWith("systemd-creds has-tpm2")) return { code: 0, out: "no\n", err: "" };
    if (line.startsWith("systemd-creds encrypt")) return (writeFileSync(argv.at(-1) ?? "", "sealed"), { code: 0, out: "", err: "" });
    if (argv[0] === "gocryptfs" && argv[1] === "-init") return (mkdirSync(join(paths.data, "vault.enc"), { recursive: true }), writeFileSync(join(paths.data, "vault.enc", "gocryptfs.conf"), "{}"), { code: 0, out: "", err: "" });
    if (argv[0] === "gocryptfs-xray") return { code: 0, out: `${h("e")}\n`, err: "" };
    if (argv[0] === "apparmor_parser") return { code: 1, out: "", err: "" };
    if (line.startsWith("sh -c command -v runsc")) return { code: 0, out: "/usr/bin/runsc\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  const setupHost = hostSetup({ run: exec, paths, log: () => undefined, roots });
  const host = dockerHost({
    paths, exec, apparmorDir: join(tmp, "apparmor"), computerNet: join(tmp, "computer-net.sh"), daemonFile: join(roots.etc, "docker", "daemon.json"),
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }),
    verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined,
  });
  const self = join(tmp, "self-bin");
  writeFileSync(self, "binary");
  const core = cutoverCore({
    paths, exec, host,
    // The real setup, except the chown to the kernel's uid that needs root.
    setup: { ...setupHost, dirs: () => void [paths.opt, paths.data, paths.dumps, join(paths.data, "postgres"), join(paths.data, "kernel"), join(paths.run, "updater")].forEach((d) => mkdirSync(d, { recursive: true })) },
    seed: (skip) => seedFiles(paths, undefined, { skip }),
    legacy: legacyFake(),
    store: fileStore(stateDir),
    stateDir,
    verifyRoute: async () => ({ ok: true }),
    bin: join(tmp, "bin/aidenhq-updater"),
    self,
    sleep: async () => undefined,
  });
  const store = cutoverStore(stateDir);
  // At the commit point: what /etc and /root held then.
  let atCommit: { etc: string[]; home: string[] } | null = null;
  const tracked = {
    read: store.read,
    write: async (s: CutoverState) => {
      phase = s.phase;
      if (s.phase === "reopening" && !atCommit) atCommit = { etc: tree(roots.etc), home: tree(roots.home) };
      await store.write(s);
    },
  };
  const run = () =>
    cutover({ legacy: legacyFake(), core, store: tracked, alerts: fileStore(stateDir), sleep: async () => undefined }, "/home/owner/aidenhq", {
      release: TARGET, manifestSha256: h("9"), owner: "owner@example.com", connections: { slack: { source: "slack", account: "T1" } },
    });
  return { run, calls, paths, roots, commit: () => atCommit };
}

const BEFORE = new Set(["checked", "installed", "precopied", "frozen", "imported", "ingress_stopped", "verified"]);

describe("the new core's cutover adapter", () => {
  test("before the commit point it changes nothing legacy owns", async () => {
    const t = setup();
    const end = await t.run();
    if (end.phase !== "good") console.log(end.why);
    expect(end.phase).toBe("good");
    const before = t.calls.filter((c) => BEFORE.has(c.phase));
    expect(before.length).toBeGreaterThan(10);

    // Files: only the new core's own vault unit and sealed password under /etc, its recovery key under /root; no Docker drop-in
    // and no daemon.json until reopen.
    const at = t.commit();
    expect(at).toEqual({ etc: ["credstore.encrypted/aidenhq-core-vault", "systemd/system/aidenhq-core-vault.service"], home: ["aidenhq-core-vault-recovery.txt"] });

    // systemd: only the new vault (and reloads), never a legacy unit or legacy's vault.
    for (const c of before.filter((c) => c.argv[0] === "systemctl")) {
      const units = c.argv.slice(1).filter((a) => a.endsWith(".service") || a.endsWith(".timer") || a.endsWith(".path"));
      expect(units.every((u) => u === "aidenhq-core-vault.service")).toBe(true);
      expect(units.some((u) => isLegacyUnit(u) || u === "aidenhq-vault.service")).toBe(false);
    }

    // Compose: every verb names postgres or kernel; never bare, never down, never --remove-orphans.
    for (const c of before.filter((c) => c.argv[0] === "docker" && c.argv[1] === "compose")) {
      expect(c.argv).not.toContain("--remove-orphans");
      expect(c.argv).not.toContain("down");
      const verb = c.argv.findIndex((a) => ["up", "stop", "rm", "restart", "start", "kill"].includes(a));
      if (verb >= 0) {
        const services = c.argv.slice(verb + 1).filter((a) => !a.startsWith("-"));
        expect(services.length).toBeGreaterThan(0);
        expect(services.every((s) => s === "postgres" || s === "kernel")).toBe(true);
      }
    }

    // No Docker call names a legacy container or compose service.
    for (const c of before.filter((c) => c.argv[0] === "docker")) {
      for (const id of LEGACY_IDS) expect(c.argv).not.toContain(id);
      for (const s of LEGACY_SERVICES) expect(c.argv.slice(c.argv.indexOf("compose") + 1)).not.toContain(s);
    }

    // After reopen, Docker requires the new vault and the release comes up whole.
    expect(existsSync(join(t.roots.etc, "systemd/system/docker.service.d/aidenhq-core-vault.conf"))).toBe(true);
    expect(t.calls.some((c) => c.phase === "reopening" && c.argv.includes("--remove-orphans"))).toBe(true);
  });

  test("the warehouse password reaches the importer by env only, never an argv", async () => {
    const t = setup();
    await t.run();
    expect(t.calls.some((c) => c.argv.join(" ").includes(PASSWORD))).toBe(false);
    const passed = t.calls.filter((c) => c.env?.AIDENHQ_LEGACY_WAREHOUSE_URL?.includes(PASSWORD));
    // The check, the three stages and verify.
    expect(passed.length).toBe(5);
    for (const c of passed) expect(c.argv).toContain("AIDENHQ_LEGACY_WAREHOUSE_URL");
  });

  test("the one-shots run as the checkout's owner with legacy read-only; the held kernel joins legacy's warehouse network", async () => {
    const t = setup();
    await t.run();
    const copy = t.calls.find((c) => c.argv.includes("--stage-copy"))!.argv;
    expect(copy.slice(0, 5)).toEqual(["docker", "run", "--rm", "--user", "1000:1000"]);
    expect(copy).toContain("/home/owner/aidenhq:/home/owner/aidenhq:ro");
    expect(copy[copy.indexOf("--network") + 1]).toBe("none");
    const check = t.calls.find((c) => c.argv.includes("--check"))!.argv;
    expect(check[check.indexOf("--network") + 1]).toBe("app-warehouse");
    const held = t.calls.find((c) => c.argv.includes("up") && c.argv.includes("kernel"))!.argv;
    expect(held).toContain(join(t.paths.opt, "compose.cutover.yaml"));
    // The staged copy is the kernel's to read, and gone once the cutover is good.
    expect(t.calls.some((c) => c.argv[0] === "chown" && c.argv[2] === "10001:10001")).toBe(true);
    expect(existsSync(join(t.paths.data, "kernel/cutover"))).toBe(false);
  });
});
