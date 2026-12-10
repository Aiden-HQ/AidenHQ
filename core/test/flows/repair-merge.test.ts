import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitCache, localCodeHost, type KeptEntry } from "../../src/sandbox/index.ts";

// The kernel's side of Ship's conflict repair (`GitCache.repairMerge`, legacy github `repairPr`): git's merge of a PR's head and
// its base with a repair check's kept files laid over it. The check ran the PR's own generators and a model resolved its text
// conflicts, so its files are taken only on generated paths and on paths git couldn't merge (a lockfile only there), as files or symlinks the merge already has, never under .github/ unless
// they are the base's own, and every conflict must end on such a path. A real local repo; synthetic data only.

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function repo() {
  const root = mkdtempSync(join(tmpdir(), "ahq-repair-merge-"));
  const origin = join(root, "origin");
  const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env }).trim();
  const put = (p: string, text: string) => {
    mkdirSync(dirname(join(origin, p)), { recursive: true });
    writeFileSync(join(origin, p), text);
  };
  const commit = (files: Record<string, string>, msg: string) => {
    for (const [p, t] of Object.entries(files)) put(p, t);
    git("add", "-A");
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  execFileSync("git", ["init", "-q", "-b", "main", origin], { env });
  commit({ "gen.txt": "0\n", "src/a.ts": "a\n", "src/m.ts": "1\n2\n3\n4\n5\n", "package-lock.json": "{}\n", "bun.lock": "{ \"v\": 0 }\n" }, "init");
  git("checkout", "-qb", "feature");
  const head = commit({ "gen.txt": "head\n", "bun.lock": "{ \"v\": \"head\" }\n", "src/b.ts": "b\n", "src/m.ts": "1h\n2\n3\n4\n5\n" }, "head");
  git("checkout", "-qb", "clean", "main");
  const clean = commit({ "src/c.ts": "c\n" }, "clean");
  git("checkout", "-q", "main");
  const base = commit({ "gen.txt": "base\n", "bun.lock": "{ \"v\": \"base\" }\n", "src/a.ts": "a2\n", "src/m.ts": "1\n2\n3\n4\n5b\n" }, "base");
  const repos = join(root, "repos");
  mkdirSync(repos);
  execFileSync("git", ["clone", "-q", "--bare", origin, join(repos, "demo.git")], { env });
  const cache = gitCache(join(root, "data"), localCodeHost(repos));
  const file = (path: string, text: string, mode = "100644"): KeptEntry => ({ path, mode, sha: execFileSync("git", ["hash-object", "--stdin"], { input: text, encoding: "utf8" }).trim(), content: Buffer.from(text).toString("base64") });
  const ask = (entries: KeptEntry[], o: { head?: string; base?: string; baseRef?: string; globs?: string[] } = {}) =>
    cache.repairMerge("local/demo", o.baseRef ?? "main", { head: o.head ?? head, base: o.base ?? base, entries, globs: o.globs ?? ["gen.txt", ".github/**"], ciRegenerates: false });
  return { git, ask, file, head, base, clean, origin };
}

test("the merge with the regenerated file and the rewritten lockfile is the tree the repair lands, as changes over the base's", async () => {
  const r = repo();
  const got = await r.ask([r.file("gen.txt", "base+head\n"), r.file("bun.lock", "{ \"v\": \"both\" }\n")]);
  if (got.kind !== "ok") throw new Error(JSON.stringify(got));
  // The same merge made by hand: git's merge, the two conflicted paths as the check kept them.
  r.git("checkout", "-q", "-b", "check", r.head);
  try {
    r.git("merge", "-q", "--no-commit", r.base);
  } catch {
    // ignore: gen.txt and bun.lock conflict, as the PR does
  }
  writeFileSync(join(r.origin, "gen.txt"), "base+head\n");
  writeFileSync(join(r.origin, "bun.lock"), "{ \"v\": \"both\" }\n");
  r.git("add", "-A");
  expect(got.tree).toBe(r.git("write-tree"));
  expect(got.baseTree).toBe(r.git("rev-parse", `${r.base}^{tree}`));
  expect(got.changes.map((c) => c.path).sort()).toEqual(["bun.lock", "gen.txt", "src/b.ts", "src/m.ts"]);
  // The blobs neither side holds go up with their bytes (what the check made, and git's own merge of src/m.ts); the PR's own
  // file GitHub already has.
  const up = Object.fromEntries(got.upload.map((u) => [u.sha, Buffer.from(u.content, "base64").toString()]));
  expect(Object.values(up).sort()).toEqual(["1h\n2\n3\n4\n5b\n", "base+head\n", "{ \"v\": \"both\" }\n"]);
});

test("the check's files go only on generated paths and conflicted paths: never a workflow, a gitlink, an unconflicted source file, an untouched lockfile or a new symlink", async () => {
  const r = repo();
  const gen = r.file("gen.txt", "base+head\n"), lock = r.file("bun.lock", "{}\n");
  const tries: [KeptEntry[], RegExp][] = [
    [[gen, lock, r.file(".github/workflows/evil.yml", "on: push\n")], /under \.github\//],
    [[gen, lock, r.file("src/evil.ts", "steal()\n")], /neither a generated path nor one git couldn't merge/],
    [[gen, lock, r.file("src/a.ts", "steal()\n")], /neither a generated path nor one git couldn't merge/],
    [[gen, lock, r.file("package-lock.json", "{ \"x\": 1 }\n")], /neither a generated path nor one git couldn't merge/],
    [[r.file("gen.txt", "/etc/passwd", "120000"), lock], /as a symlink where the merge has none/],
    [[{ path: "gen.txt", mode: "160000", sha: "e".repeat(40) }, lock], /only files and symlinks/],
    [[gen, lock, r.file("../escape", "x")], /isn't a plain repo path/],
    [[{ ...gen, sha: "0".repeat(40) }, lock], /whose content isn't/],
    [[gen], /left conflicts on paths it may not write \(1\)/],
  ];
  for (const [entries, why] of tries) {
    const got = await r.ask(entries);
    expect(got.kind).toBe("refused");
    expect("why" in got ? got.why : "").toMatch(why);
  }
});

test("a head that merges cleanly is no repair, and a base no longer on its branch is never merged in", async () => {
  const r = repo();
  expect((await r.ask([], { head: r.clean })).kind).toBe("noop");
  // `main` force-pushed back to before the base the check merged: that base is gone from the branch.
  const bare = join(r.origin, "..", "repos", "demo.git");
  execFileSync("git", ["--git-dir", bare, "update-ref", "refs/heads/main", `${r.base}~1`], { env });
  const got = await r.ask([r.file("gen.txt", "x\n"), r.file("bun.lock", "{}\n")]);
  expect(got).toEqual({ kind: "refused", why: `${r.base.slice(0, 12)} is no longer on \`main\`: nothing was changed` });
});

test("an exclusion keeps a hand-kept file out of the generated paths, and a conflict under .github/ resolves only to the base's own", async () => {
  const r = repo();
  const lock = r.file("bun.lock", "{}\n");
  // Not generated, but git couldn't merge it: the check's resolution is taken, and named as one.
  const out = await r.ask([r.file("gen.txt", "x\n"), lock], { globs: ["gen.txt", "!gen.txt"] });
  expect(out.kind === "ok" ? out.resolved : out).toEqual(["gen.txt"]);
  // The workflow conflicts; the box returns the PR's own side, which git's provisional merge may hold too.
  r.git("checkout", "-q", "feature");
  const head = (() => { writeFileSync(join(r.origin, "w.txt"), ""); mkdirSync(join(r.origin, ".github/workflows"), { recursive: true }); writeFileSync(join(r.origin, ".github/workflows/ci.yml"), "pr\n"); r.git("add", "-A"); r.git("commit", "-qm", "wf"); return r.git("rev-parse", "HEAD"); })();
  r.git("checkout", "-q", "main");
  mkdirSync(join(r.origin, ".github/workflows"), { recursive: true });
  writeFileSync(join(r.origin, ".github/workflows/ci.yml"), "base\n");
  r.git("add", "-A");
  r.git("commit", "-qm", "wf base");
  const base = r.git("rev-parse", "HEAD");
  execFileSync("git", ["-C", r.origin, "push", "-q", join(r.origin, "..", "repos", "demo.git"), "main", "feature"], { env });
  const gen = r.file("gen.txt", "base+head\n");
  const prSide = await r.ask([gen, lock, r.file(".github/workflows/ci.yml", "pr\n")], { head, base });
  expect("why" in prSide ? prSide.why : "").toMatch(/under \.github\//);
  const baseSide = await r.ask([gen, lock, r.file(".github/workflows/ci.yml", "base\n")], { head, base });
  expect(baseSide.kind).toBe("ok");
});

test("a source file git couldn't merge takes the check's resolution, named as resolved; left out, the conflict refuses the repair", async () => {
  const r = repo();
  r.git("checkout", "-q", "feature");
  writeFileSync(join(r.origin, "src/a.ts"), "a from the PR\n");
  r.git("commit", "-qam", "a");
  const head = r.git("rev-parse", "HEAD");
  r.git("checkout", "-q", "main");
  execFileSync("git", ["-C", r.origin, "push", "-q", join(r.origin, "..", "repos", "demo.git"), "main", "feature"], { env });
  const gen = r.file("gen.txt", "base+head\n"), lock = r.file("bun.lock", "{}\n");
  const got = await r.ask([gen, lock, r.file("src/a.ts", "a2 and the PR's\n")], { head });
  if (got.kind !== "ok") throw new Error(JSON.stringify(got));
  expect(got.resolved).toEqual(["src/a.ts"]);
  expect(got.upload.map((u) => Buffer.from(u.content, "base64").toString())).toContain("a2 and the PR's\n");
  expect(await r.ask([gen, lock], { head })).toMatchObject({ kind: "refused", why: expect.stringMatching(/left conflicts on paths it may not write \(1\)/) });
  // A resolution keeps the path's kind: the box sees a symlink as a file, so a changed mode is refused.
  expect(await r.ask([gen, lock, r.file("src/a.ts", "a2 and the PR's\n", "100755")], { head })).toMatchObject({ kind: "refused", why: expect.stringMatching(/kept `src\/a.ts` as mode 100755 where the merge has 100644/) });
});
