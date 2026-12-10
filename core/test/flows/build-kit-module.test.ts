import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKit } from "../../src/board/index.ts";
import { KIT_KINDS, kitFiles } from "../../src/modhost/index.ts";
import { instanceModule } from "../../src/runtime/index.ts";
import { gitCache, localCodeHost } from "../../src/sandbox/index.ts";

// `build_kit(module)` hands down a local module's files from the instance repository. The proposal replaces the whole folder, so
// an entry the download leaves out (a symlink, a submodule) must refuse it rather than be silently deleted by the proposal.

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const BOUNDS = { files: 200, file: 400_000, total: 800_000, isText: (s: string) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) };
const hub = join(import.meta.dir, "../../modules/library-hub");
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
});

type Extra = (work: string, git: (...a: string[]) => string) => boolean | void;
// An instance repo at `local/instance` behind the kernel's git cache, holding `modules/mine`. `extra` may add working files
// (they are committed with everything else) or a gitlink only a hand-built tree can hold (then it commits its own and returns true).
async function instance(extra: Extra): Promise<ReturnType<typeof buildKit>> {
  const root = mkdtempSync(join(tmpdir(), "ahq-bk-mod-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  mkdirSync(join(work, "modules/mine"), { recursive: true });
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(work, "modules/mine/manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: mine\ntitle: M\ndescription: D.\n");
  writeFileSync(join(work, "modules/mine/notes.md"), "n\n");
  if (!extra(work, git)) {
    git("add", "-A");
    git("commit", "-q", "-m", "change");
  }
  mkdirSync(join(root, "bare"), { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", work, join(root, "bare/instance.git")], { env });
  const cache = gitCache(join(root, "cache"), localCodeHost(join(root, "bare")));
  return buildKit({
    kit: (kind, name) => {
      const k = KIT_KINDS.find((x) => x === kind);
      return k ? kitFiles(hub, k, name) : { refused: "no kit" };
    },
    kinds: KIT_KINDS,
    bounds: BOUNDS,
    existing: (name) => instanceModule(cache, "local/instance", name),
    propose: async () => ({ commit: "d".repeat(40) }),
    stillOwner: async () => true,
  });
}

const mktree = (work: string, list: string) => execFileSync("git", ["-C", work, "mktree"], { input: list, encoding: "utf8", env }).trim();
const buildKitTool = (k: ReturnType<typeof buildKit>) => {
  const tool = k.tools.find((t) => t.name === "build_kit");
  if (!tool) throw new Error("no build_kit tool");
  return tool;
};
const ctx = { ws: "w", user: "u", origin: "http://127.0.0.1" } as never;

test("build_kit(module) hands down a module's files at its commit, with the base a proposal names", async () => {
  const k = await instance(() => undefined);
  const out = await buildKitTool(k).run(ctx, { module: "mine" });
  expect(out).toMatchObject({ text: expect.any(String), data: { files: 2, base: expect.stringMatching(/^[0-9a-f]{40}$/) } });
});

test("build_kit(module) refuses a module holding a symlink instead of dropping it from the folder", async () => {
  const k = await instance((work) => symlinkSync("/etc/passwd", join(work, "modules/mine/passwd")));
  expect(await buildKitTool(k).run(ctx, { module: "mine" })).toMatchObject({ kind: "refused", code: "not_movable" });
});

test("build_kit(module) refuses a module holding a submodule instead of dropping it from the folder", async () => {
  // `git mktree` reads a list; a gitlink is mode 160000 with the submodule's commit as its object.
  const k = await instance((work, git) => {
    writeFileSync(join(work, ".blob"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: mine\ntitle: M\ndescription: D.\n");
    const manifest = git("hash-object", "-w", ".blob");
    const mine = mktree(work, `100644 blob ${manifest}\tmanifest.yaml\n160000 commit ${"a".repeat(40)}\tvendored\n`);
    const modules = mktree(work, `040000 tree ${mine}\tmine\n`);
    const root = mktree(work, `040000 tree ${modules}\tmodules\n`);
    const commit = git("commit-tree", root, "-m", "submodule");
    git("update-ref", "refs/heads/main", commit);
    return true;
  });
  expect(await buildKitTool(k).run(ctx, { module: "mine" })).toMatchObject({ kind: "refused", code: "not_movable" });
});
