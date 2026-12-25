// A final cutover's leftover legacy data, through the updater's own reclaim round: scratch and (once the rollback window has passed)
// the rollback stores go, links are removed and never followed, nothing outside the legacy user's home and checkout or the paths the
// new core keeps is touched, and the sizes are told once.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec as realExec, wire } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

const NOW = Date.parse("2026-12-12T00:00:00.000Z");
const ago = (days: number) => new Date(NOW - days * 24 * 3_600_000).toISOString();

async function scene(cut: { at: string; settled: boolean; phase?: string }) {
  const top = mkdtempSync(join(tmpdir(), "legacy-reclaim-"));
  const home = join(top, "home");
  const root = join(home, "aidenhq");
  const outside = join(top, "elsewhere");
  const file = (p: string, text = "x".repeat(4096)) => (mkdirSync(join(p, ".."), { recursive: true }), writeFileSync(p, text));
  file(join(home, "aidenhq-work", "tasks", "t1", "big"), "x".repeat(200_000));
  file(join(outside, "cache", "keep-me"));
  file(join(outside, "real", "keep-me-too"));
  mkdirSync(join(home, ".cache", "aidenhq"), { recursive: true });
  // The sources setting is a link out of home: the link goes, its target stays. A path through a linked folder is never removed.
  symlinkSync(join(outside, "cache"), join(home, ".cache", "aidenhq", "sources"));
  symlinkSync(join(outside, "real"), join(home, "linked"));
  file(join(root, "data", "kernel", "kernel.db"), "x".repeat(100_000));
  file(join(root, ".env"), "AIDENHQ_DATA_DIR=./data\n");
  // The instance checkout is a link into the work folder: the work folder goes around it.
  file(join(home, "aidenhq-work", "inst", "instance.yaml"), "product: x\n");
  symlinkSync(join(home, "aidenhq-work", "inst"), join(home, "aidenhq-instance"));

  const dir = mkdtempSync(join(tmpdir(), "legacy-state-"));
  writeFileSync(join(dir, "cutover.json"), JSON.stringify({ phase: cut.phase ?? "good", legacyRoot: root, owner: null, connections: {}, to: manifest(), manifestSha256: "0".repeat(64), attempt: "2026-11-01T00:00:00.000Z", local: null, legacy: null, interrupted: [], coreLeft: null, settled: cut.settled, last: null, why: null, at: cut.at }));
  const docker: string[] = [];
  const w = wire({
    dir, now: () => NOW, source: { channel: async () => null, manifest: async () => null, asset: async () => new Uint8Array() }, say: () => {},
    paths: { opt: join(top, "opt"), data: join(top, "var"), secrets: join(top, "sec"), run: join(top, "run"), dumps: join(top, "dumps") },
    exec: async (argv, o) => {
      const ok = (out = "") => ({ code: 0, out, err: "" });
      if (argv[0] === "id") return ok("u\n");
      if (argv[0] === "getent") return ok(`u:x:1000:1000::${home}:/bin/sh\n`);
      if (argv[0] !== "docker") return realExec(argv, o);
      docker.push(argv.join(" "));
      return ok();
    },
  });
  return { w, home, root, outside, told: async () => (await w.store.alerts()).filter((a) => a.id.startsWith("legacy-reclaim:")).map((a) => a.id.split(":").pop()) };
}

test("a final cutover past its rollback window removes legacy's data, never through a link, and tells it once", async () => {
  const { w, home, root, outside, told } = await scene({ at: ago(30), settled: true });
  await w.reclaim("routine");

  expect(existsSync(join(home, "aidenhq-work", "tasks"))).toBe(false);
  expect(existsSync(join(root, "data", "kernel"))).toBe(false);
  expect(() => lstatSync(join(home, ".cache", "aidenhq", "sources"))).toThrow();
  expect(existsSync(join(outside, "cache", "keep-me"))).toBe(true);
  expect(existsSync(join(outside, "real", "keep-me-too"))).toBe(true);
  expect(existsSync(join(home, "aidenhq-instance", "instance.yaml"))).toBe(true);
  expect(existsSync(join(root, ".env"))).toBe(true);
  expect((await told()).sort()).toEqual(["final", "window"]);
  // A second round finds both stages done: nothing more is told.
  await w.reclaim("routine");
  expect(await told()).toHaveLength(2);
});

test("inside the rollback window only the scratch goes: the databases a rollback to legacy needs stay", async () => {
  const { w, home, root, told } = await scene({ at: ago(2), settled: true });
  await w.reclaim("routine");
  expect(existsSync(join(home, "aidenhq-work", "tasks"))).toBe(false);
  expect(existsSync(join(root, "data", "kernel", "kernel.db"))).toBe(true);
  expect(await told()).toEqual(["final"]);
});

test("a cutover that is not settled good removes nothing", async () => {
  for (const cut of [{ at: ago(30), settled: false }, { at: ago(30), settled: true, phase: "failed" }]) {
    const { w, home, root, told } = await scene(cut);
    await w.reclaim("routine");
    expect(existsSync(join(home, "aidenhq-work", "tasks", "t1", "big"))).toBe(true);
    expect(existsSync(join(root, "data", "kernel", "kernel.db"))).toBe(true);
    expect(await told()).not.toContain("final");
  }
});

test("past the window, a local module that was never archived keeps legacy's databases", async () => {
  const { w, home, root, told } = await scene({ at: ago(30), settled: true });
  await w.store.alert("cutover:2026-11-01T00:00:00.000Z:archive:notes", "The notes module's archive failed.");
  await w.reclaim("routine");
  expect(existsSync(join(home, "aidenhq-work", "tasks"))).toBe(false);
  expect(existsSync(join(root, "data", "kernel", "kernel.db"))).toBe(true);
  expect(await told()).not.toContain("window");
});
