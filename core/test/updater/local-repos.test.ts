import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_REPOS_FILE, RESTORE_SH, SNAPSHOT_SH } from "../../src/updater/index.ts";

// The two scripts run here as they run in the kernel image: sh, git and tar, on temp folders.
// No developer or system git config (a signing key, hooks): the same environment for every process here.
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const sh = (script: string, ...args: string[]) => Bun.spawnSync(["sh", "-c", script, "sh", ...args], { stderr: "pipe", stdout: "pipe", env });
const git = (dir: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...a], { stderr: "pipe", stdout: "pipe", env });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const refs = (dir: string) => git(dir, "for-each-ref", "--format=%(refname) %(objectname)");

// The restore chowns to the kernel's user, which only root may do here: the test hands it its own uid.
const uid = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
const restoreSh = (tar: string, repos: string) => sh(RESTORE_SH, tar, repos, uid);

function seed(repos: string, name: string, commits: number) {
  const bare = join(repos, `${name}.git`);
  git(repos, "init", "-q", "--bare", "-b", "main", bare);
  const work = mkdtempSync(join(tmpdir(), "work-"));
  git(work, "init", "-q", "-b", "main");
  for (let i = 0; i < commits; i++) {
    writeFileSync(join(work, "f"), String(i));
    git(work, "add", "f");
    git(work, "commit", "-q", "-m", `c${i}`);
  }
  git(work, "push", "-q", bare, "main");
  rmSync(work, { recursive: true });
  return bare;
}

test("a backup taken while a repository takes pushes restores whole, every ref with its objects", async () => {
  const root = mkdtempSync(join(tmpdir(), "repos-"));
  const repos = join(root, "repos");
  const out = join(root, "out");
  mkdirSync(repos);
  mkdirSync(out);
  const bare = seed(repos, ".instance", 3);
  const work = mkdtempSync(join(tmpdir(), "pusher-"));
  git(work, "clone", "-q", bare, ".");
  const pusher = Bun.spawn(["sh", "-c", `cd ${work} && for i in $(seq 1 15); do echo $i > g; git add g; git -c user.name=t -c user.email=t@t commit -qm p$i; git push -q origin main; done`], { stdout: "ignore", stderr: "ignore", env });
  const made = sh(SNAPSHOT_SH, repos, out);
  expect(made.stderr.toString()).toBe("");
  expect(made.exitCode).toBe(0);
  expect(await pusher.exited).toBe(0);

  const fresh = join(root, "fresh");
  mkdirSync(fresh);
  const back = restoreSh(join(out, LOCAL_REPOS_FILE), fresh);
  expect(back.stderr.toString()).toBe("");
  expect(back.exitCode).toBe(0);
  const restored = join(fresh, ".instance.git");
  git(restored, "fsck", "--connectivity-only", "--no-dangling");
  // The captured tip is a commit the source really had, with its whole history.
  const tip = git(restored, "rev-parse", "main");
  expect(git(bare, "merge-base", "--is-ancestor", tip, "main")).toBe("");
  expect(git(restored, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  rmSync(root, { recursive: true });
}, 30_000);

test("a restore replaces a same-named repository and an empty one comes back empty", () => {
  const root = mkdtempSync(join(tmpdir(), "repos-"));
  const [repos, out, fresh] = ["repos", "out", "fresh"].map((n) => join(root, n)) as [string, string, string];
  for (const d of [repos, out, fresh]) mkdirSync(d);
  const full = seed(repos, "app", 2);
  git(repos, "init", "-q", "--bare", "-b", "main", join(repos, "empty.git"));
  expect(sh(SNAPSHOT_SH, repos, out).exitCode).toBe(0);
  // The new host's own empty replacement is gone, its folder is kept.
  git(fresh, "init", "-q", "--bare", "-b", "main", join(fresh, "app.git"));
  expect(restoreSh(join(out, LOCAL_REPOS_FILE), fresh).exitCode).toBe(0);
  expect(refs(join(fresh, "app.git"))).toBe(refs(full));
  expect(git(join(fresh, "empty.git"), "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  rmSync(root, { recursive: true });
}, 30_000);

test("a damaged archive restores nothing and leaves the repositories already there", () => {
  const root = mkdtempSync(join(tmpdir(), "repos-"));
  const [repos, out, fresh] = ["repos", "out", "fresh"].map((n) => join(root, n)) as [string, string, string];
  for (const d of [repos, out, fresh]) mkdirSync(d);
  const src = seed(repos, "app", 2);
  const mine = seed(fresh, "app", 1);
  const before = refs(mine);
  expect(sh(SNAPSHOT_SH, repos, out).exitCode).toBe(0);
  // Break the archived copy: a ref naming an object that is not there.
  const unpacked = join(root, "unpacked");
  mkdirSync(unpacked);
  Bun.spawnSync(["tar", "-xf", join(out, LOCAL_REPOS_FILE), "-C", unpacked]);
  writeFileSync(join(unpacked, "app.git", "refs", "heads", "main"), `${"0".repeat(39)}1\n`);
  Bun.spawnSync(["rm", "-f", join(unpacked, "app.git", "packed-refs")]);
  Bun.spawnSync(["tar", "-cf", join(out, "bad.tar"), "-C", unpacked, "."]);
  const r = restoreSh(join(out, "bad.tar"), fresh);
  expect(r.exitCode).not.toBe(0);
  expect(refs(mine)).toBe(before);
  expect(refs(src)).not.toBe("");
  rmSync(root, { recursive: true });
}, 30_000);

test("a backup reads repositories another user owns (the kernel's, as root runs it)", () => {
  const root = mkdtempSync(join(tmpdir(), "repos-"));
  const [repos, out, fresh] = ["repos", "out", "fresh"].map((n) => join(root, n)) as [string, string, string];
  for (const d of [repos, out, fresh]) mkdirSync(d);
  const src = seed(repos, ".instance", 2);
  // Git's own switch for "these files belong to someone else", reaching every git process the script starts.
  const foreign = { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  const made = Bun.spawnSync(["sh", "-c", SNAPSHOT_SH, "sh", repos, out], { stderr: "pipe", stdout: "pipe", env: foreign });
  expect(made.stderr.toString()).toBe("");
  expect(made.exitCode).toBe(0);
  expect(restoreSh(join(out, LOCAL_REPOS_FILE), fresh).exitCode).toBe(0);
  expect(refs(join(fresh, ".instance.git"))).toBe(refs(src));
  rmSync(root, { recursive: true });
}, 30_000);
