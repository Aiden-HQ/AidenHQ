import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCache, localCodeHost } from "../../src/sandbox/index.ts";

// A session's pushed state is held in the cache under refs/aidenhq/push/<id> while a decision is made and dropped after. A
// kernel that died in between leaves one behind: the first fetch of a repo after a start removes it, and never one this
// process still holds.

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, env, encoding: "utf8" }).trim();

test("the first fetch after a start prunes push refs nobody holds, and keeps the ones it holds", async () => {
  const root = mkdtempSync(join(tmpdir(), "push-refs-"));
  const origin = join(root, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "a"), "1\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "one");
  const repos = join(root, "repos");
  mkdirSync(repos);
  git(root, "clone", "-q", "--bare", origin, join(repos, "demo.git"));
  const data = join(root, "data");
  const first = gitCache(data, localCodeHost(repos));
  await first.fetch("local/demo");
  const cacheDir = execFileSync("find", [data, "-name", "*.git", "-maxdepth", "3"], { encoding: "utf8" }).trim().split("\n")[0] ?? "";
  const sha = git(cacheDir, "rev-parse", "HEAD");
  git(cacheDir, "update-ref", "refs/aidenhq/push/orphan", sha);
  const bundle = join(root, "state.bundle");
  git(origin, "bundle", "create", bundle, "HEAD");
  // A restarted kernel's cache: the orphan is gone after its first fetch.
  const second = gitCache(data, localCodeHost(repos));
  await second.fetch("local/demo");
  expect(git(cacheDir, "for-each-ref", "refs/aidenhq/push/")).toBe("");
  // A ref this process holds survives later fetches until it is dropped.
  expect(await second.importBundle("local/demo", bundle, "held")).toBe(sha);
  await second.fetch("local/demo");
  expect(git(cacheDir, "for-each-ref", "--format=%(refname)", "refs/aidenhq/push/")).toBe("refs/aidenhq/push/held");
  await second.dropRef("local/demo", "held");
  expect(git(cacheDir, "for-each-ref", "refs/aidenhq/push/")).toBe("");
}, 30_000);
