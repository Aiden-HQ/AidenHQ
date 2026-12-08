import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CheckpointManifest } from "../../launcher/protocol.ts";
import { git, run } from "./proc.ts";

const INDEX = "refs/aidenhq/ckpt/index";
const WORKTREE = "refs/aidenhq/ckpt/worktree";
const KEEP = 2;

type Snap = { head: string; index: string; worktree: string; dirtyHash: string };

type Checkpointer = {
  // At most one checkpoint per call: when HEAD or the dirty hash changed since the last one and `minMs` has passed, or when
  // `maxMs` has passed without one. `final` always takes one: the harness's own state (its conversation) moves with no change to the repo, and a continuation resumes from it.
  tick(o: { final: boolean }): Promise<void>;
  latest(): number;
  // Whether the latest saved checkpoint holds the repo's current head and dirty hash.
  holdsCurrent(): Promise<boolean>;
};

export function checkpointer(o: { repo: string; out: string; stateDir: string; base: string; start: number; minMs: number; maxMs: number }): Checkpointer {
  const tmpIndex = join(o.out, ".ckpt.index");
  let n = o.start;
  let last: Snap | null = null;
  let lastAt = Date.now();

  // The worktree tree is built from a temporary index seeded from the real one, then `git add -A`: modified, deleted and untracked
  // files (.gitignore honoured), and tracked files even when they are ignored.
  async function snapshot(): Promise<Snap> {
    const head = await git(o.repo, ["rev-parse", "HEAD"]);
    const worktreeFirst = await git(o.repo, ["write-tree"]).catch(() => null);
    const env = { GIT_INDEX_FILE: tmpIndex };
    const real = await git(o.repo, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    if (existsSync(real)) {
      // Keep the index's own mtime: git's racy-clean check compares entries against it, so a fresh mtime would make a
      // same-size edit within the same second look unchanged. Bytes and mtime come from one descriptor, never two versions.
      const fd = openSync(real, "r");
      try {
        const st = fstatSync(fd);
        writeFileSync(tmpIndex, readFileSync(fd));
        utimesSync(tmpIndex, st.atime, st.mtime);
      } finally {
        closeSync(fd);
      }
    } else rmSync(tmpIndex, { force: true });
    await git(o.repo, ["add", "-A"], env);
    const worktree = await git(o.repo, ["write-tree"], env);
    // An unmerged index (a conflict being resolved) has no tree: keep the working files, with the index taken as the worktree.
    const index = worktreeFirst ?? worktree;
    return { head, index, worktree, dirtyHash: createHash("sha1").update(`${index}:${worktree}`).digest("hex") };
  }

  async function write(s: Snap) {
    const next = n + 1;
    const dir = join(o.out, "checkpoint");
    const tmp = join(dir, `${next}.tmp`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    // Both commits have HEAD as parent, so the bundle is never empty, even before the first commit.
    for (const [ref, tree] of [[INDEX, s.index], [WORKTREE, s.worktree]] as const) {
      await git(o.repo, ["update-ref", ref, await git(o.repo, ["commit-tree", tree, "-p", s.head, "-m", "aidenhq checkpoint"])]);
    }
    await git(o.repo, ["bundle", "create", join(tmp, "state.bundle"), "HEAD", INDEX, WORKTREE, `^${o.base}`]);
    const tar = await run(["tar", "-cf", join(tmp, "harness.tar"), "--exclude=./skills", "-C", o.stateDir, "."]);
    if (tar.code !== 0) throw new Error(`harness state tar failed: ${tar.out.slice(-300)}`);
    const manifest: CheckpointManifest = { n: next, at: new Date().toISOString(), head: s.head, base: o.base, dirtyHash: s.dirtyHash };
    writeFileSync(join(tmp, "manifest.json"), JSON.stringify(manifest));
    renameSync(tmp, join(dir, String(next)));
    n = next;
    last = s;
    lastAt = Date.now();
    for (const name of readdirSync(dir)) {
      if (/^\d+$/.test(name) && Number(name) <= n - KEEP) rmSync(join(dir, name), { recursive: true, force: true });
    }
  }

  return {
    latest: () => n,
    async holdsCurrent() {
      const s = await snapshot();
      return last !== null && s.head === last.head && s.dirtyHash === last.dirtyHash;
    },
    async tick({ final }) {
      const s = await snapshot();
      const changed = last === null || s.head !== last.head || s.dirtyHash !== last.dirtyHash;
      const age = Date.now() - lastAt;
      if (final || (changed && age >= o.minMs) || age >= o.maxMs) await write(s);
    },
  };
}

// The repo is on the session branch at `base`. Brings HEAD, the index and the working tree back as they were: modified, deleted
// and untracked files, and what was staged.
export async function restore(o: { repo: string; from: string; stateDir: string }) {
  const bundle = join(o.from, "state.bundle");
  const manifest = CheckpointManifest.parse(JSON.parse(readFileSync(join(o.from, "manifest.json"), "utf8")));
  // HEAD itself is not fetched: a bundle leaves out a tip its prerequisite already covers (HEAD still at base). Both commits below have it as parent.
  await git(o.repo, ["fetch", "-q", bundle, `+${INDEX}:${INDEX}`, `+${WORKTREE}:${WORKTREE}`]);
  await git(o.repo, ["reset", "-q", "--hard", manifest.head]);
  // Not `read-tree -u`: it leaves a tracked file that .gitignore covers as it is. First remove what the worktree tree no
  // longer has (NUL-delimited, untruncated, so any path name survives), then check that tree out file by file.
  // Raw bytes: git may track names that are not UTF-8.
  const gone = spawnSync("git", ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=D", manifest.head, WORKTREE], { cwd: o.repo, maxBuffer: 1 << 30 });
  if (gone.status !== 0) throw new Error(`git diff-tree failed: ${gone.stderr.toString().slice(-300)}`);
  const root = Buffer.from(`${o.repo}/`);
  for (let at = 0; at < gone.stdout.length; ) {
    const end = gone.stdout.indexOf(0, at);
    const name = gone.stdout.subarray(at, end < 0 ? gone.stdout.length : end);
    if (name.length) rmSync(Buffer.concat([root, name]), { force: true, recursive: true });
    at = end < 0 ? gone.stdout.length : end + 1;
  }
  await git(o.repo, ["read-tree", "--reset", WORKTREE]);
  await git(o.repo, ["checkout-index", "-a", "-f"]);
  await git(o.repo, ["read-tree", INDEX]);
  const tar = join(o.from, "harness.tar");
  if (existsSync(tar)) {
    mkdirSync(o.stateDir, { recursive: true });
    const r = await run(["tar", "-xf", tar, "-C", o.stateDir]);
    if (r.code !== 0) throw new Error(`harness state untar failed: ${r.out.slice(-300)}`);
  }
}
