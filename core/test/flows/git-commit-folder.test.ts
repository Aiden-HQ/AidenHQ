import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeHostFor, gitCache, localCodeHost } from "../../src/sandbox/index.ts";

// commitFolder replaces a folder as one commit and keeps the executable bit a path already had, as commitEdits does.
const dir = mkdtempSync(join(tmpdir(), "folder-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a folder replaced by commitFolder keeps the executables it had and adds others as plain files", async () => {
  const bare = join(dir, "git", "local", "demo.git");
  const cache = gitCache(dir, codeHostFor({ local: localCodeHost(join(dir, "local")) }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_INDEX_FILE: join(dir, "base-index") };
  const git = (...args: string[]) => execFileSync("git", ["--git-dir", bare, ...args], { encoding: "utf8", env }).trim();
  execFileSync("git", ["init", "--bare", "-q", bare]);
  const blob = (text: string) => {
    writeFileSync(join(dir, "b"), text);
    return git("hash-object", "-w", join(dir, "b"));
  };
  git("update-index", "--add", "--cacheinfo", `100755,${blob("#!/bin/sh\n")},mod/run.sh`);
  git("update-index", "--add", "--cacheinfo", `100644,${blob("x")},mod/old.txt`);
  git("update-index", "--add", "--cacheinfo", `100755,${blob("#!/bin/sh\n")},other/keep.sh`);
  const base = git("commit-tree", "-m", "base", git("write-tree"));
  const next = await cache.commitFolder("local/demo", base, "mod", { "run.sh": "#!/bin/sh\necho new\n", "new.txt": "n" }, "replace", { name: "t", email: "t@t" });
  const modes = git("ls-tree", "-r", next).split("\n").map((l) => `${l.slice(0, 6)} ${l.split("\t")[1]}`);
  expect(modes).toEqual(["100644 mod/new.txt", "100755 mod/run.sh", "100755 other/keep.sh"]);
});
