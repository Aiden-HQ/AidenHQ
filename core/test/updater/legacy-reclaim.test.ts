// A final cutover's leftover legacy data: scratch goes at once, the rollback stores after the window, each stage once, with one
// notice carrying the sizes; links are removed, never followed; nothing outside the legacy user's home and checkout or the
// paths the new core keeps is touched; an unsettled cutover is refused.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROLLBACK_WINDOW_MS, decideLegacyReclaim, exec as realExec, legacyHost, reclaimLegacy, type CutoverState, type Exec, type LegacyReclaim, type Leftovers } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

const SETTLED = "2026-12-08T19:45:28.538Z";
const at = (ms: number) => new Date(Date.parse(SETTLED) + ms);
const HOUR = 60 * 60_000;

const cutover = (o: Partial<CutoverState> = {}): CutoverState => ({
  phase: "good", legacyRoot: "/home/u/aidenhq", owner: null, connections: {},
  to: manifest(),
  manifestSha256: "0".repeat(64), attempt: "2026-12-08T19:01:04.658Z", local: null, legacy: null, interrupted: [], coreLeft: null,
  settled: true, last: null, why: null, at: SETTLED, ...o,
});
const record = (done: LegacyReclaim["done"]): LegacyReclaim => ({ attempt: cutover().attempt, items: [], kept: [], done });

test("the decision across time: refused until settled good, scratch at once, rollback data only after the window, each once", () => {
  expect(decideLegacyReclaim(null, null, at(0))).toEqual({ kind: "none" });
  expect(decideLegacyReclaim(cutover({ phase: "rolled_back" }), null, at(0)).kind).toBe("refused");
  expect(decideLegacyReclaim(cutover({ settled: false }), null, at(0)).kind).toBe("refused");
  expect(decideLegacyReclaim(cutover(), null, at(HOUR))).toEqual({ kind: "resolve" });
  // Another attempt's record is not this cutover's.
  expect(decideLegacyReclaim(cutover(), { ...record({ final: "x", window: "x" }), attempt: "older" }, at(HOUR))).toEqual({ kind: "resolve" });
  const fresh = record({ final: null, window: null });
  expect(decideLegacyReclaim(cutover(), fresh, at(HOUR))).toEqual({ kind: "run", stages: ["final"] });
  const scratched = record({ final: at(HOUR).toISOString(), window: null });
  expect(decideLegacyReclaim(cutover(), scratched, at(ROLLBACK_WINDOW_MS - 1))).toEqual({ kind: "wait", until: at(ROLLBACK_WINDOW_MS) });
  expect(decideLegacyReclaim(cutover(), scratched, at(ROLLBACK_WINDOW_MS))).toEqual({ kind: "run", stages: ["window"] });
  // A host whose window passed before this ran does both at once.
  expect(decideLegacyReclaim(cutover(), fresh, at(ROLLBACK_WINDOW_MS + HOUR))).toEqual({ kind: "run", stages: ["final", "window"] });
  expect(decideLegacyReclaim(cutover(), record({ final: "x", window: "y" }), at(30 * 24 * HOUR))).toEqual({ kind: "none" });
});

function world() {
  const top = mkdtempSync(join(tmpdir(), "legacy-reclaim-"));
  const home = join(top, "home");
  const root = join(home, "aidenhq");
  const outside = join(top, "elsewhere");
  const file = (p: string, text = "x".repeat(4096)) => (mkdirSync(join(p, ".."), { recursive: true }), writeFileSync(p, text));
  file(join(home, "aidenhq-work", "tasks", "t1", "big"), "x".repeat(200_000));
  file(join(home, ".local", "state", "aidenhq-runner", "logs", "run.log"));
  file(join(outside, "cache", "keep-me"));
  file(join(outside, "real", "keep-me-too"));
  mkdirSync(join(home, ".cache", "aidenhq"), { recursive: true });
  // The sources setting is a link out of home: the link goes, its target stays.
  symlinkSync(join(outside, "cache"), join(home, ".cache", "aidenhq", "sources"));
  // A path reached through a linked folder is never removed.
  symlinkSync(join(outside, "real"), join(home, "linked"));
  file(join(root, "data", "kernel", "kernel.db"), "x".repeat(100_000));
  file(join(root, ".env"), "AIDENHQ_DATA_DIR=./data\n");
  // The instance checkout is a link into the work folder: the work folder goes around it.
  file(join(home, "aidenhq-work", "inst", "instance.yaml"), "product: x\n");
  symlinkSync(join(home, "aidenhq-work", "inst"), join(home, "aidenhq-instance"));
  // Scratch that holds a rollback store waits for the window.
  file(join(home, "ws", "gen-1", "module.tar"));
  const left: Leftovers = {
    home, root,
    scratch: [join(home, "aidenhq-work"), join(home, ".local", "state", "aidenhq-runner"), join(home, ".cache", "aidenhq", "sources"), join(home, "linked", "keep-me-too"), join(home, ".aidenhq", "bin", "disk-guard.sh"), join(home, "aidenhq-instance"), "/srv/aidenhq-work", "$WORK/x", join(home, "ws")],
    rollback: [join(root, "data"), root, join(home, "ws", "gen-1")],
    volumes: ["app-warehouse_pgdata"],
    images: ["aidenhq/computer:current", "aidenhq/computer:2109e5f86dcb"],
    protect: [join(home, "aidenhq-instance")],
  };
  const docker: string[][] = [];
  let failRm: string | null = null;
  const run: Exec = async (argv, o) => {
    if (argv[0] === "rm" && argv.at(-1) === failRm) return { code: 1, out: "", err: "rm: Operation not permitted" };
    if (argv[0] !== "docker") return realExec(argv, o);
    docker.push(argv);
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[1] === "volume" && argv[2] === "inspect") return ok(join(root, "data"));
    if (argv[1] === "image" && argv[2] === "inspect") return ok("sha256:abc 9100000000\n");
    return ok();
  };
  const alerts: { id: string; text: string; kind?: string }[] = [];
  let text: string | null = null;
  let cut: CutoverState | null = cutover({ legacyRoot: root });
  let unarchived: string[] = [];
  const deps = (now: Date) => ({
    unarchived: async () => unarchived,
    run, now: () => now, protect: ["/var/lib/aidenhq"],
    cutover: async () => cut,
    read: () => text,
    write: (t: string) => void (text = t),
    leftovers: async () => left,
    alert: async (id: string, t: string, kind?: "alert" | "info") => void (alerts.some((a) => a.id === id) || alerts.push({ id, text: t, ...(kind ? { kind } : {}) })),
  });
  return { home, root, outside, alerts, docker, deps, record: () => JSON.parse(text ?? "null") as LegacyReclaim, failRm: (p: string | null) => void (failRm = p), setCut: (c: CutoverState | null) => void (cut = c), left, setUnarchived: (m: string[]) => void (unarchived = m) };
}

test("a final cutover removes legacy's scratch at once and its databases after the window, telling each with sizes, never through a link", async () => {
  const w = world();
  // An unsettled cutover is refused loudly and nothing goes.
  w.setCut(cutover({ legacyRoot: w.root, phase: "reopening", settled: false }));
  await expect(reclaimLegacy(w.deps(at(HOUR)))).rejects.toThrow(/not removed/);
  expect(existsSync(join(w.home, "aidenhq-work"))).toBe(true);
  w.setCut(cutover({ legacyRoot: w.root }));

  // A removal that fails leaves the stage open and is told; the sizes measured before it stay recorded.
  w.failRm(join(w.home, ".local", "state", "aidenhq-runner"));
  await reclaimLegacy(w.deps(at(HOUR)));
  expect(w.record().done.final).toBeNull();
  expect(existsSync(join(w.home, "aidenhq-work", "tasks"))).toBe(false);
  expect(w.alerts.map((a) => a.id)).toEqual([`legacy-reclaim:${cutover().attempt}:final:failed`]);

  w.failRm(null);
  await reclaimLegacy(w.deps(at(2 * HOUR)));
  expect(existsSync(join(w.home, ".local", "state", "aidenhq-runner"))).toBe(false);
  expect(() => lstatSync(join(w.home, ".cache", "aidenhq", "sources"))).toThrow();
  expect(existsSync(join(w.outside, "cache", "keep-me"))).toBe(true);
  expect(existsSync(join(w.outside, "real", "keep-me-too"))).toBe(true);
  expect(existsSync(join(w.home, "aidenhq-instance", "instance.yaml"))).toBe(true);
  expect(existsSync(join(w.home, "ws", "gen-1"))).toBe(true);
  expect(existsSync(join(w.root, "data", "kernel", "kernel.db"))).toBe(true);
  expect(new Set(w.docker.filter((c) => c[2] === "rm").map((c) => c.join(" ")))).toEqual(new Set(["docker image rm aidenhq/computer:current", "docker image rm aidenhq/computer:2109e5f86dcb"]));
  const final = w.alerts.find((a) => a.id === `legacy-reclaim:${cutover().attempt}:final`);
  expect(final?.kind).toBe("info");
  // The work folder removed in the failed round is still told with the size measured before it went; one image counted once.
  expect(final?.text).toContain(`${join(w.home, "aidenhq-work", "tasks")} (`);
  expect(final?.text).toContain("aidenhq/computer:current (9.1 GB)");
  expect(final?.text).not.toContain("aidenhq/computer:2109e5f86dcb");
  expect(final?.text).toContain("stay until 2026-12-15");
  for (const why of ["is reached through a link", "data the new core keeps", "outside the legacy user's home", "not a plain absolute path"]) expect(final?.text).toContain(why);

  // Inside the window nothing more happens; after it the databases and the warehouse volume go, told once.
  await reclaimLegacy(w.deps(at(ROLLBACK_WINDOW_MS - HOUR)));
  expect(existsSync(join(w.root, "data"))).toBe(true);
  await reclaimLegacy(w.deps(at(ROLLBACK_WINDOW_MS + HOUR)));
  expect(existsSync(join(w.root, "data"))).toBe(false);
  expect(existsSync(join(w.home, "ws"))).toBe(false);
  expect(existsSync(join(w.home, "aidenhq-instance", "instance.yaml"))).toBe(true);
  expect(existsSync(join(w.root, ".env"))).toBe(true);
  expect(w.docker.some((c) => c.join(" ") === "docker volume rm app-warehouse_pgdata")).toBe(true);
  const window = w.alerts.find((a) => a.id.endsWith(":window"))?.text;
  expect(window).toContain(`${join(w.root, "data")} (`);
  expect(window).toContain("holds the legacy checkout");
  const count = w.alerts.length;
  await reclaimLegacy(w.deps(at(ROLLBACK_WINDOW_MS + 9 * HOUR)));
  expect(w.alerts.length).toBe(count);
});

test("legacy's data stays while a protected setting is unresolved or a local module was never archived, and a linked data store waits for the window", async () => {
  const w = world();
  w.left.protect.push("$WORK/instance");
  await expect(reclaimLegacy(w.deps(at(HOUR)))).rejects.toThrow(/could not be resolved/);
  expect(existsSync(join(w.home, "aidenhq-work", "tasks"))).toBe(true);
  w.left.protect.pop();
  // The data folder named in rollback is a link into the scratch work folder: its target waits for the window.
  mkdirSync(join(w.home, "aidenhq-work", "data"), { recursive: true });
  writeFileSync(join(w.home, "aidenhq-work", "data", "paperclip.db"), "db");
  symlinkSync(join(w.home, "aidenhq-work", "data"), join(w.root, "linked-data"));
  w.left.rollback.push(join(w.root, "linked-data"));
  w.setUnarchived(["roadmap-keeper"]);
  await reclaimLegacy(w.deps(at(ROLLBACK_WINDOW_MS + HOUR)));
  expect(existsSync(join(w.home, "aidenhq-work", "tasks"))).toBe(false);
  expect(existsSync(join(w.home, "aidenhq-work", "data", "paperclip.db"))).toBe(true);
  expect(existsSync(join(w.root, "data", "kernel", "kernel.db"))).toBe(true);
  expect(w.alerts.find((a) => a.id.endsWith(":window:held"))?.text).toContain("roadmap-keeper");
  expect(w.record().done.window).toBeNull();
});

test("legacy's own settings place the leftovers: runner dirs, .env dirs with ~ and $HOME, only gen-<n> checkpoints, legacy image tags", async () => {
  const top = mkdtempSync(join(tmpdir(), "legacy-left-"));
  const home = join(top, "home");
  const root = join(home, "co");
  mkdirSync(join(root, "cfg"), { recursive: true });
  mkdirSync(join(home, "ck", "gen-12"), { recursive: true });
  mkdirSync(join(home, "ck", "drill"), { recursive: true });
  // A null key is its default, as the runner reads it; runner.yaml is in AIDENHQ_CONFIG_DIR.
  writeFileSync(join(root, "cfg", "runner.yaml"), "work_dir: null\nstate_dir: /srv/runner\n");
  writeFileSync(join(root, ".env"), "AIDENHQ_CONFIG_DIR=cfg\nAIDENHQ_STATE_DIR=$HOME/st\nAIDENHQ_CHECKPOINT_DIR=~/ck\nAIDENHQ_INSTANCE_DIR=/srv/inst\n");
  const exec: Exec = async (argv) => {
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[0] === "id") return ok("u\n");
    if (argv[0] === "getent") return ok(`u:x:1000:1000::${home}:/bin/sh\n`);
    if (argv.join(" ").startsWith("docker image ls")) return ok("aidenhq/computer:current\naidenhq-local/app:abc\naidenhq/computer:<none>\nghcr.io/aiden-hq/aidenhq:<none>\naidenhq-app/velocity:ab-1\n");
    if (argv.join(" ").startsWith("docker volume ls")) return ok("app-warehouse_backups\n");
    return argv[2] === "inspect" ? ok("app-warehouse_pgdata") : ok();
  };
  const left = await legacyHost({ root, exec, sleep: async () => undefined }).leftovers();
  expect(left.scratch.slice(0, 2)).toEqual([join(home, "aidenhq-work"), "/srv/runner"]);
  expect(left.rollback).toEqual([join(root, "data"), join(home, "st"), join(home, "ck", "gen-12")]);
  expect(left.images).toEqual(["aidenhq/computer:current", "aidenhq-local/app:abc"]);
  expect(left.volumes).toEqual(["app-warehouse_backups", "app-warehouse_pgdata"]);
  expect(left.protect).toContain("/srv/inst");
  expect(left.protect).toContain(join(root, "data", "apps", ".volumes"));
  expect(readFileSync(join(root, ".env"), "utf8")).toContain("AIDENHQ_STATE_DIR");
});
