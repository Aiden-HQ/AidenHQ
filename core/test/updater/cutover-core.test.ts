// The new core's real cutover adapter (cutover-core.ts) and the real host setup, driven through a whole cutover with a recording
// Exec and file roots in a temp dir: before the commit point it never touches what legacy owns (its units, its vault's paths,
// Docker's daemon.json, its containers and compose services), and the warehouse password never reaches an argv.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { cutover, cutoverCore, cutoverStore, dockerHost, exec as realExec, fileStore, hostSetup, isLegacyUnit, legacyHost, seedFiles, type CutoverState, type Exec, type LegacyHost, type Paths } from "../../src/updater/index.ts";
import { provisionInstanceRepo } from "../../src/runtime/index.ts";
import { TARGET, h } from "./world.ts";

// The release's own adapters, as `release-pins.json` names them, on images this test pins.
const PINS = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { foreign: Record<string, unknown> };
const WITH_ADAPTERS = { ...TARGET, images: { ...TARGET.images, "telegram-adapter": `ghcr.io/aiden-hq/aidenhq-telegram-adapter@sha256:${h("a")}`, "whatsapp-adapter": `ghcr.io/aiden-hq/aidenhq-whatsapp-adapter@sha256:${h("b")}` }, foreign: PINS.foreign };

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
    instanceGit: async () => null,
    vaultDir: async () => "/home/owner/.config/aidenhq",
    dataElsewhere: async () => null,
    warehouseReadOnly: async () => false,
    unitNames: async () => ["aidenhq-kernel.service", "aidenhq-vault.service"],
    units: async () => [{ name: "aidenhq-kernel.service", scope: "user", enabled: true, active: true }],
    containers: async () => [{ id: "c-wh", name: "app-warehouse-postgres-1", project: "app-warehouse", service: "postgres", running: true, restart: "unless-stopped" }],
    appHost: async () => ({ secrets: [], volumes: [] }),
    connectionFacts: async () => ({ files: [], endpoints: {} }),
    sizes: async () => ({ warehouse: 1, paperclip: 1, data: 1, logs: 1, volumes: 1 }),
    mounts: async () => ({ root: "/home/owner/aidenhq", uid: 1000, gid: 1000, instance: "/home/owner/aidenhq-instance", logs: "/home/owner/.local/state/aidenhq-runner/logs", data: "/mnt/storage/aidenhq-data", notes: "/home/owner/notes" }),
    retireServe: nothing,
    warehouseAccess: async () => ({ network: "app-warehouse", url: `postgres://postgres:${PASSWORD}@app-warehouse-postgres-1:5432/warehouse` }),
    dumpAppSchemas: nothing,
    archiveWarehouse: async () => [{ name: "odd", file: "odd.dump", size: 2048 }],
    localRepos: async () => [],
    exposureMode: async () => "tailscale",
    archiveVault: nothing,
    lockApply: nothing,
    authSecret: async () => "legacy-secret",
    freeze: status,
    status,
    runningJobs: async () => [],
    ciFacts: async () => ({ enabled: false, fleetOrg: null, group: "" }),
    drainRunners: async () => ({ stopped: [], busy: [] }),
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

function setup(o: { fetch?: typeof fetch; fail?: (line: string) => { code: number; out: string; err: string } | undefined; hold?: (line: string) => Promise<void> | undefined } = {}) {
  const { fail, hold } = o;
  const tmp = mkdtempSync(join(tmpdir(), "cutover-core-"));
  const paths: Paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const roots = { etc: join(tmp, "etc"), home: join(tmp, "root"), run: join(tmp, "tmpfs") };
  mkdirSync(roots.home);
  const stateDir = join(tmp, "updater");
  mkdirSync(stateDir, { recursive: true });
  // Each call with the phase recorded when it ran, and the env it was given.
  let phase = "";
  // The Docker volumes that exist, by name, with the cutover label's value.
  const volumes = new Map<string, string>();
  const calls: { argv: string[]; phase: string; env?: Record<string, string> }[] = [];
  const exec: Exec = async (argv, o = {}) => {
    calls.push({ argv, phase, ...(o.env ? { env: o.env } : {}) });
    const line = argv.join(" ");
    await hold?.(line);
    const failed = fail?.(line);
    if (failed) return failed;
    if (line.startsWith("systemd-creds has-tpm2")) return { code: 0, out: "no\n", err: "" };
    if (line.startsWith("systemd-creds encrypt")) return (writeFileSync(argv.at(-1) ?? "", "sealed"), { code: 0, out: "", err: "" });
    if (argv[0] === "gocryptfs" && argv[1] === "-init") return (mkdirSync(join(paths.data, "vault.enc"), { recursive: true }), writeFileSync(join(paths.data, "vault.enc", "gocryptfs.conf"), "{}"), { code: 0, out: "", err: "" });
    if (argv[0] === "gocryptfs-xray") return { code: 0, out: `${h("e")}\n`, err: "" };
    if (argv[0] === "apparmor_parser") return { code: 1, out: "", err: "" };
    if (line.startsWith("sh -c command -v runsc")) return { code: 0, out: "/usr/bin/runsc\n", err: "" };
    if (line.startsWith("docker info")) return { code: 0, out: `${tmp}\n`, err: "" };
    if (argv.includes("--archive")) return { code: 0, out: `${JSON.stringify({ archived: [{ path: "data/modules/relay/relay.sqlite", from: "data/modules/relay/relay.sqlite", size: 4096, module: "relay" }] })}\n`, err: "" };
    if (argv.includes("--local-modules")) return { code: 0, out: `${JSON.stringify({ modules: [{ module: "notes", state: "ported", written: true, apps: [], agents: ["note-taker"], line: "local module notes: ports clean" }] })}\n`, err: "" };
    if (argv.includes("--apps")) return { code: 0, out: `${JSON.stringify({ apps: [{ app: "notes", line: "notes: carries its volume", copy: { name: "app-notes_data", kind: "volume" } }, { app: "gone", line: "gone: not declared", copy: null }] })}\n`, err: "" };
    if (line.startsWith("docker volume inspect")) {
      const have = volumes.get(argv.at(-1) ?? "");
      return have === undefined ? { code: 1, out: "", err: "Error: No such volume" } : { code: 0, out: `${have}\n`, err: "" };
    }
    return { code: 0, out: "", err: "" };
  };
  const setupHost = hostSetup({ run: exec, paths, log: () => undefined, roots });
  const host = dockerHost({
    paths, exec, apparmorDir: join(tmp, "apparmor"), computerNet: join(tmp, "computer-net.sh"), daemonFile: join(roots.etc, "docker", "daemon.json"),
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }),
    verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined,
  });
  let updaters = 0;
  let exposures = 0;
  // The capacity check reads this host's disks; the adapter here only needs it to pass.
  const disk = async () => ({ free: 1e15, total: 2e15, dev: 1 });
  const core = { ...cutoverCore({
    paths, exec, host,
    // The real setup, except the chown to the kernel's uid that needs root.
    setup: { ...setupHost, dirs: () => void [paths.opt, paths.data, paths.dumps, join(paths.data, "postgres"), join(paths.data, "kernel"), join(paths.run, "updater")].forEach((d) => mkdirSync(d, { recursive: true })) },
    seed: (skip) => seedFiles(paths, undefined, { skip }),
    legacy: legacyFake(),
    store: fileStore(stateDir),
    stateDir,
    verifyRoute: async () => ({ ok: true }),
    bin: join(tmp, "bin/aidenhq-updater"),
    updater: async () => void (updaters += 1),
    exposure: async () => void (exposures += 1),
    sleep: async () => undefined,
    ...(o.fetch ? { fetch: o.fetch } : {}),
  }), disk, dockerDisk: disk };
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
  return { run, core, volumes, calls, paths, roots, commit: () => atCommit, counts: () => ({ updaters, exposures }) };
}

const BEFORE = new Set(["checked", "installed", "precopied", "frozen", "imported", "ingress_stopped", "verified"]);

describe("the new core's cutover adapter", () => {
  test("the held kernel is prepared before the first stage asks its control socket", async () => {
    // The first readiness probe stays pending until released: no import stage may start meanwhile.
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    const t = setup({ hold: (line) => (!held && line.includes("kernel aidenhq prepared") ? ((held = true), gate) : undefined) });
    const line = (c: { argv: string[] }) => c.argv.join(" ");
    const isPre = (c: { argv: string[] }) => c.argv.includes("--stage") && c.argv.includes("pre");
    const done = t.run();
    for (let i = 0; i < 500 && !held; i++) await new Promise((r) => setTimeout(r, 10));
    expect(held).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(t.calls.some(isPre)).toBe(false);
    release();
    expect((await done).phase).toBe("good");
    const up = t.calls.findIndex((c) => line(c).includes("up -d kernel"));
    const prepared = t.calls.findIndex((c, i) => i > up && line(c).includes("kernel aidenhq prepared"));
    expect(up).toBeGreaterThan(-1);
    expect(prepared).toBeGreaterThan(up);
    expect(t.calls.findIndex(isPre)).toBeGreaterThan(prepared);
  });

  test("legacy's app volume is copied read-only into the new app's own, before the tail and with the host's facts", async () => {
    const t = setup();
    expect((await t.run()).phase).toBe("good");
    // The held kernel's own apps decide what is copied; the vault copy is unpacked only after the copies.
    const plan = t.calls.find((c) => c.argv.includes("--apps"))!;
    expect(plan.phase).toBe("ingress_stopped");
    expect(plan.argv).toEqual(expect.arrayContaining(["exec", "-e", "AIDENHQ_LEGACY_APP_HOST", "kernel", "--held"]));
    expect(t.calls.findIndex((c) => c.argv[0] === "tar")).toBeGreaterThan(t.calls.indexOf(plan));
    expect(JSON.parse(plan.env?.AIDENHQ_LEGACY_APP_HOST ?? "")).toEqual({ secrets: [], volumes: [] });
    const made = t.calls.findIndex((c) => c.argv.join(" ").startsWith("docker volume create"));
    expect(t.calls[made]!.argv).toEqual(["docker", "volume", "create", "--label", "aidenhq.app=app-notes", "--label", "aidenhq.cutover=1", "aidenhq-app-notes-data"]);
    const copy = t.calls[made + 1]!.argv;
    expect(copy).toEqual(expect.arrayContaining(["--network", "none", "-v", "app-notes_data:/from:ro", "-v", "aidenhq-app-notes-data:/to", "-a", "/from/.", "/to/"]));
    // Only the one app with a volume to carry is copied.
    expect(t.calls.filter((c) => c.argv.join(" ").startsWith("docker volume create"))).toHaveLength(1);
    const tail = t.calls.findIndex((c) => c.argv.includes("tail"));
    expect(tail).toBeGreaterThan(made);
    expect(t.calls[tail]!.argv).toContain("AIDENHQ_LEGACY_APP_HOST");
  });


  test("before the commit point it changes nothing legacy owns", async () => {
    const t = setup();
    const end = await t.run();
    if (end.phase !== "good") console.log(end.why);
    expect(end.phase).toBe("good");
    const before = t.calls.filter((c) => BEFORE.has(c.phase));
    expect(before.length).toBeGreaterThan(10);

    // Files: only the new core's own vault unit, sealed password and needrestart exclusion under /etc, its recovery key under /root;
    // no Docker drop-in and no daemon.json until reopen.
    const at = t.commit();
    expect(at).toEqual({ etc: ["credstore.encrypted/aidenhq-core-vault", "needrestart/conf.d/50-aidenhq-core.conf", "systemd/system/aidenhq-core-vault.service"], home: ["aidenhq-core-vault-recovery.txt"] });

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
    // An unattended library upgrade never restarts the vault Docker requires, nor a user's systemd manager.
    expect(readFileSync(join(t.roots.etc, "needrestart/conf.d/50-aidenhq-core.conf"), "utf8")).toBe("$nrconf{override_rc}{qr(^aidenhq-core-vault)} = 0;\n$nrconf{override_rc}{qr(^user@)} = 0;\n");
    expect(t.calls.some((c) => c.phase === "reopening" && c.argv.includes("--remove-orphans"))).toBe(true);
    // The release's own updater is installed at adopt and the owner's exposure carried, once each.
    expect(t.counts()).toEqual({ updaters: 1, exposures: 1 });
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
    // A symlinked data dir's target is mounted at its own path, so the link resolves inside the container.
    expect(copy).toContain("/mnt/storage/aidenhq-data:/mnt/storage/aidenhq-data:ro");
    // The notes vault is read for the owner's hand edits, only by the copy.
    expect(copy).toContain("/home/owner/notes:/home/owner/notes:ro");
    expect(copy[copy.indexOf("--notes-from") + 1]).toBe("/home/owner/notes");
    expect(t.calls.find((c) => c.argv.includes("--check"))!.argv.join(" ")).not.toContain("/home/owner/notes");
    // Reopen's account step runs in a one-off container from the kernel's definition: it works with the kernel container down.
    const live = t.calls.find((c) => c.argv.includes("accounts"))!.argv;
    expect(live.slice(live.indexOf("run"), live.indexOf("run") + 4)).toEqual(["run", "--rm", "-T", "kernel"]);
    const check = t.calls.find((c) => c.argv.includes("--check"))!.argv;
    expect(check[check.indexOf("--network") + 1]).toBe("app-warehouse");
    const held = t.calls.find((c) => c.argv.includes("up") && c.argv.includes("kernel"))!.argv;
    expect(held).toContain(join(t.paths.opt, "compose.cutover.yaml"));
    // The override is gone after reopen; what it held is checked where startHeld writes it.
    expect(existsSync(join(t.paths.opt, "compose.cutover.yaml"))).toBe(false);
    // The staged copy is the kernel's to read, and gone once the cutover is good.
    expect(t.calls.some((c) => c.argv[0] === "chown" && c.argv.includes("-h") && c.argv.includes("10001:10001"))).toBe(true);
    expect(existsSync(join(t.paths.data, "cutover"))).toBe(false);
    // The cutover dir stays root's: only the copies in it are handed to the kernel; the override holds the database password (0600)
    // and names the core's database by container name.
    for (const c of t.calls.filter((c) => c.argv[0] === "chown")) expect(c.argv.at(-1)).not.toBe(join(t.paths.data, "cutover"));
  });
});

describe("the legacy archive", () => {
  test("what no official module owns is copied by a root one-shot with no network into the core's archive, and the tail reports it", async () => {
    const t = setup();
    await t.run();
    const archive = t.calls.find((c) => c.argv.includes("--archive"))!;
    expect(archive.phase).toBe("ingress_stopped");
    const to = join(t.paths.data, "legacy-archive");
    expect(archive.argv.slice(0, 5)).toEqual(["docker", "run", "--rm", "--user", "0:0"]);
    expect(archive.argv[archive.argv.indexOf("--network") + 1]).toBe("none");
    expect(archive.argv).toContain("/home/owner/aidenhq:/home/owner/aidenhq:ro");
    expect(archive.argv).toContain(`${to}:${to}`);
    expect(archive.argv.slice(-6)).toEqual(["import", "--archive", "--from", "/home/owner/aidenhq", "--to", to]);
    // The archive folder is root's alone, and stays after the cutover is good.
    expect(statSync(to).mode & 0o777).toBe(0o700);
    expect(existsSync(to)).toBe(true);
    // The tail is handed the list (in the cutover folder the held kernel reads), after the archive is made.
    const tail = t.calls.findIndex((c) => c.argv.includes("tail"));
    expect(tail).toBeGreaterThan(t.calls.indexOf(archive));
    const argv = t.calls[tail]!.argv;
    expect(argv[argv.indexOf("--archived") + 1]).toBe(t.core.cutoverPaths.archived);
  });

  test("the warehouse's dumps join the list the tail reports", async () => {
    const t = setup();
    await t.core.legacyArchive(TARGET, [{ name: "odd", file: "odd.dump", size: 2048 }]);
    expect(JSON.parse(readFileSync(t.core.cutoverPaths.archived, "utf8")).archived).toEqual([
      { path: "data/modules/relay/relay.sqlite", from: "data/modules/relay/relay.sqlite", size: 4096, module: "relay" },
      { path: "warehouse/odd.dump", from: "warehouse:odd", size: 2048, module: null },
    ]);
  });
});

describe("the local code host's repositories", () => {
  // A bare repository with `n` commits, as legacy's local code host kept it.
  async function bareWith(dir: string, n: number): Promise<string[]> {
    const git = async (args: string[]) => {
      const r = await realExec(["git", ...args], { env: { GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@x", GIT_CONFIG_NOSYSTEM: "1" } });
      if (r.code !== 0) throw new Error(r.err);
      return r.out.trim();
    };
    const work = mkdtempSync(join(tmpdir(), "work-"));
    await git(["init", "-q", "-b", "main", work]);
    for (let i = 0; i < n; i++) {
      writeFileSync(join(work, "f"), String(i));
      await git(["-C", work, "add", "f"]);
      await git(["-C", work, "commit", "-q", "-m", `c${i}`]);
    }
    await git(["-C", work, "branch", "side"]);
    await git(["clone", "-q", "--bare", work, dir]);
    return (await git(["--git-dir", dir, "log", "--all", "--format=%H"])).split("\n");
  }
  const log = async (dir: string) => (await realExec(["git", "--git-dir", dir, "log", "--all", "--format=%H"])).out.trim().split("\n");

  test("each bare repository, the local instance repository kept elsewhere included, is carried whole over what the held kernel provisioned", async () => {
    const t = setup();
    // Real paths: legacy-host resolves its data folder (macOS's /var is a link).
    const root = realpathSync(mkdtempSync(join(tmpdir(), "legacy-root-")));
    const org = join(root, "data/codehost/local");
    mkdirSync(org, { recursive: true });
    const tools = await bareWith(join(org, "tools.git"), 3);
    const site = await bareWith(join(org, "site.git"), 2);
    // Legacy's setup kept the instance repository outside the org folder.
    const remote = join(mkdtempSync(join(tmpdir(), "instance-remote-")), "aidenhq-instance.git");
    const instance = await bareWith(remote, 4);
    writeFileSync(join(root, ".env"), `AIDENHQ_INSTANCE_REPO=local/aidenhq-instance\nAIDENHQ_INSTANCE_REMOTE=${remote}\n`);
    // A link in the org folder is no repository of legacy's.
    symlinkSync(join(org, "tools.git"), join(org, "linked.git"));
    const repos = await legacyHost({ root, exec: realExec, sleep: async () => undefined }).localRepos();
    expect(repos).toEqual([{ name: "aidenhq-instance", dir: remote }, { name: "site", dir: join(org, "site.git") }, { name: "tools", dir: join(org, "tools.git") }]);
    // The held kernel's first start made an empty local instance repository: the carry replaces it.
    const local = join(t.paths.data, "kernel", "codehost-local");
    await provisionInstanceRepo(local, "local/aidenhq-instance");
    expect((await log(join(local, "aidenhq-instance.git"))).length).toBe(1);
    expect(await t.core.carryLocalRepos(repos)).toHaveLength(3);
    expect(await log(join(local, "tools.git"))).toEqual(tools);
    expect(await log(join(local, "site.git"))).toEqual(site);
    expect(await log(join(local, "aidenhq-instance.git"))).toEqual(instance);
    expect(tools).toHaveLength(3);
    // Handed to the kernel's uid; a repeat converges.
    expect(t.calls.some((c) => c.argv[0] === "chown" && c.argv.at(-1) === local && c.argv.includes("10001:10001"))).toBe(true);
    await t.core.carryLocalRepos(repos);
    expect(await log(join(local, "tools.git"))).toEqual(tools);
  }, 60_000);
});

describe("the adapters' sessions", () => {
  // A legacy data directory holding Telegram's TDLib database and WhatsApp's session, and legacy's vault unpacked where the tail reads it.
  function legacyWith(t: ReturnType<typeof setup>, o: { vault: Record<string, string>; session?: boolean }) {
    const data = mkdtempSync(join(tmpdir(), "legacy-data-"));
    if (o.session !== false) {
      mkdirSync(join(data, "modules/telegram/telegram-live/tdlib"), { recursive: true });
      writeFileSync(join(data, "modules/telegram/telegram-live/tdlib/td.binlog"), "x");
      mkdirSync(join(data, "modules/whatsapp/whatsapp-live/wa"), { recursive: true });
      writeFileSync(join(data, "modules/whatsapp/whatsapp-live/wa/session.db"), "x");
    }
    const vault = t.core.cutoverPaths.vault;
    mkdirSync(vault, { recursive: true });
    for (const [n, v] of Object.entries(o.vault)) writeFileSync(join(vault, n), v);
    mkdirSync(t.paths.secrets, { recursive: true });
    return data;
  }
  const ARGV = (t: ReturnType<typeof setup>) => t.calls.map((c) => c.argv.join(" "));

  test("each session folder goes into the adapter's volume under compose's name, owned by the adapter's user, and the TDLib key into the vault", async () => {
    const t = setup();
    const data = legacyWith(t, { vault: { telegram_tdlib_key: "KEY-1", telegram_api_id: "12345", telegram_api_hash: "h" } });
    const lines = await t.core.carryAdapters(WITH_ADAPTERS, data);
    expect(lines).toEqual([
      "telegram (adapter): carries its session (tdlib) into the adapter's volume; key telegram_tdlib_key; secrets telegram_api_id, telegram_api_hash",
      "whatsapp (adapter): carries its session (wa) into the adapter's volume",
    ]);
    // The key sits where `provision` finds it (and so never makes a fresh one a copied database cannot open).
    expect(readFileSync(join(t.paths.secrets, "telegram_tdlib_key"), "utf8")).toBe("KEY-1");
    const argv = ARGV(t);
    expect(argv).toContain("docker volume create --label com.docker.compose.project=aidenhq --label com.docker.compose.volume=telegram-data --label aidenhq.cutover=1 aidenhq_telegram-data");
    expect(argv).toContain("docker volume create --label com.docker.compose.project=aidenhq --label com.docker.compose.volume=whatsapp-data --label aidenhq.cutover=1 aidenhq_whatsapp-data");
    const copy = t.calls.find((c) => c.argv.includes(`${data}/modules/telegram/telegram-live:/from:ro`))!.argv;
    expect(copy).toEqual(expect.arrayContaining(["--network", "none", "--user", "0:0", "--entrypoint", "sh", "-e", "OWNER=10001:10001", "-v", "aidenhq_telegram-data:/to", "sh", "tdlib"]));
    expect(t.calls.find((c) => c.argv.includes(`${data}/modules/whatsapp/whatsapp-live:/from:ro`))!.argv).toEqual(expect.arrayContaining(["-v", "aidenhq_whatsapp-data:/to", "sh", "wa"]));
    // The folder is read, never written: legacy's is mounted read-only and nothing is mounted writable but the new volume.
    for (const c of t.calls.filter((c) => c.argv[0] === "docker" && c.argv[1] === "run")) expect(c.argv.filter((a) => a.endsWith(":/from")).length).toBe(0);
  });

  test("a session no key opens is not copied: it would only look paired", async () => {
    const t = setup();
    const data = legacyWith(t, { vault: {} });
    const lines = await t.core.carryAdapters(WITH_ADAPTERS, data);
    expect(lines[0]).toBe("telegram (adapter): carries nothing. Not carried: its session: legacy's telegram_tdlib_key is missing, so the session cannot be opened; pair it again on the board; telegram_api_id: legacy kept no value; paste it on the board; telegram_api_hash: legacy kept no value; paste it on the board");
    expect(ARGV(t).filter((l) => l.includes("aidenhq_telegram-data"))).toEqual([]);
    expect(ARGV(t).some((l) => l.includes("aidenhq_whatsapp-data"))).toBe(true);
    expect(existsSync(join(t.paths.secrets, "telegram_tdlib_key"))).toBe(false);
  });

  test("an install that never ran an adapter has nothing to carry, and a linked folder is no session", async () => {
    const t = setup();
    expect(await t.core.carryAdapters(WITH_ADAPTERS, legacyWith(t, { vault: {}, session: false }))).toEqual([]);
    const data = mkdtempSync(join(tmpdir(), "legacy-data-"));
    mkdirSync(join(data, "modules/whatsapp/whatsapp-live"), { recursive: true });
    symlinkSync("/etc", join(data, "modules/whatsapp/whatsapp-live/wa"));
    const lines = await t.core.carryAdapters(WITH_ADAPTERS, data);
    expect(lines).toEqual([]);
    expect(ARGV(t).filter((l) => l.startsWith("docker volume create"))).toEqual([]);
  });

  test("a volume of that name nobody's cutover made is never replaced, and one a cutover made is made again whole", async () => {
    const t = setup();
    const data = legacyWith(t, { vault: { telegram_tdlib_key: "K" } });
    t.volumes.set("aidenhq_telegram-data", "");
    await expect(t.core.carryAdapters(WITH_ADAPTERS, data)).rejects.toThrow("aidenhq_telegram-data already exists and no cutover made it");
    expect(ARGV(t).filter((l) => l.startsWith("docker volume rm"))).toEqual([]);
    t.volumes.set("aidenhq_telegram-data", "1");
    await t.core.carryAdapters(WITH_ADAPTERS, data);
    expect(ARGV(t)).toContain("docker volume rm aidenhq_telegram-data");
  });
});

describe("Grafana's Viewer token", () => {
  // A Grafana that answers the three calls the mint makes, recording what it was asked.
  function grafana(o: { existing?: boolean; goodToken?: string } = {}) {
    const asked: string[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname;
      const h = (init.headers ?? {}) as Record<string, string>;
      asked.push(`${init.method ?? "GET"} ${path} ${h.authorization?.startsWith("Basic ") ? "admin" : h.authorization ? "bearer" : "anon"}`);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (path === "/api/health") return json(200, {});
      if (path === "/api/user") return json(h.authorization === `Bearer ${o.goodToken}` ? 200 : 401, {});
      if (path === "/api/serviceaccounts" && init.method === "POST") return o.existing ? json(400, {}) : json(201, { id: 7 });
      if (path === "/api/serviceaccounts/search") return json(200, { serviceAccounts: [{ id: 7, name: "aidenhq-viewer" }] });
      if (path === "/api/serviceaccounts/7/tokens") return json(200, { key: "glsa_NEW" });
      return json(404, {});
    }) as unknown as typeof fetch;
    return { f, asked };
  }
  const put = (t: ReturnType<typeof setup>, name: string, v: string) => (mkdirSync(t.paths.secrets, { recursive: true }), writeFileSync(join(t.paths.secrets, name), v));

  test("a Viewer service account and its token are made with the admin password and stored in the vault", async () => {
    const g = grafana();
    const t = setup({ fetch: g.f });
    put(t, "grafana_admin_password", "pw");
    expect(await t.core.mintGrafanaToken()).toContain("minted a Viewer service-account token");
    expect(readFileSync(join(t.paths.secrets, "grafana_service_account_token"), "utf8")).toBe("glsa_NEW");
    expect(g.asked).toEqual(["GET /api/health anon", "POST /api/serviceaccounts admin", "POST /api/serviceaccounts/7/tokens admin"]);
  });

  test("legacy's Grafana admin password is carried into the new vault, and one already there stays", async () => {
    const t = setup();
    const data = mkdtempSync(join(tmpdir(), "legacy-data-"));
    mkdirSync(t.core.cutoverPaths.vault, { recursive: true });
    writeFileSync(join(t.core.cutoverPaths.vault, "grafana_admin_password"), "legacy-pw");
    mkdirSync(t.paths.secrets, { recursive: true });
    await t.core.carryAdapters(WITH_ADAPTERS, data);
    expect(readFileSync(join(t.paths.secrets, "grafana_admin_password"), "utf8")).toBe("legacy-pw");
    writeFileSync(join(t.core.cutoverPaths.vault, "grafana_admin_password"), "other");
    await t.core.carryAdapters(WITH_ADAPTERS, data);
    expect(readFileSync(join(t.paths.secrets, "grafana_admin_password"), "utf8")).toBe("legacy-pw");
  });

  test("an existing account is found, a token Grafana accepts is left alone, and no admin password means no local Grafana", async () => {
    const g = grafana({ existing: true });
    const t = setup({ fetch: g.f });
    expect(await t.core.mintGrafanaToken()).toContain("no admin password");
    put(t, "grafana_admin_password", "pw");
    await t.core.mintGrafanaToken();
    expect(g.asked).toContain("GET /api/serviceaccounts/search admin");
    const again = grafana({ goodToken: "glsa_NEW" });
    const t2 = setup({ fetch: again.f });
    put(t2, "grafana_admin_password", "pw");
    put(t2, "grafana_service_account_token", "glsa_NEW");
    expect(await t2.core.mintGrafanaToken()).toContain("already in place");
    expect(again.asked.some((a) => a.startsWith("POST"))).toBe(false);
  });
});

describe("the held kernel's override", () => {
  test("names the core's database by container name, mounts the staged copies read-only and is 0600", async () => {
    const t = setup();
    // Stop at the commit point, so the override is still there to read.
    const d = await import("node:fs");
    let seen: { text: string; mode: number } | null = null;
    const file = join(t.paths.opt, "compose.cutover.yaml");
    const orig = t.calls.push.bind(t.calls);
    t.calls.push = (...items) => {
      if (!seen && items.some((c) => c.phase === "reopening") && d.existsSync(file)) seen = { text: d.readFileSync(file, "utf8"), mode: d.statSync(file).mode & 0o777 };
      return orig(...items);
    };
    await t.run();
    expect(seen).not.toBeNull();
    const doc = JSON.parse(seen!.text.slice(seen!.text.indexOf("{")));
    expect(seen!.mode).toBe(0o600);
    expect(doc.services.kernel.environment.DATABASE_URL).toContain("@aidenhq-postgres-1:5432/");
    expect(doc.services.kernel.volumes).toEqual([`${join(t.paths.data, "cutover")}:${join(t.paths.data, "cutover")}:ro`]);
    expect(doc.networks.legacy_warehouse).toEqual({ external: true, name: "app-warehouse" });
  });
});

describe("a failed step's reason", () => {
  test("names compose's error, not the warnings it printed first", async () => {
    const warnings = Array.from({ length: 40 }, (_, i) => `time="2026-12-08T11:02:11Z" level=warning msg="Found orphan containers (aidenhq-legacy-${i}-1)"`).join("\n");
    const t = setup({ fail: (line) => (line.includes("up -d kernel") ? { code: 1, out: "", err: `${warnings}\ndependency failed to start: container aidenhq-postgres-1 exited (0)` } : undefined) });
    const s = await t.run();
    expect(s.phase).not.toBe("good");
    expect(String(s.why)).toContain("dependency failed to start: container aidenhq-postgres-1 exited (0)");
    expect(String(s.why)).not.toContain("orphan");
  });
});
