import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { source } from "../capture.ts";

// The throwaway git index the run's tree is computed in goes, whether the tree is made or the work throws half way.
test("capture's source tree leaves no temporary directory, made or failed", () => {
  const repo = mkdtempSync(join(tmpdir(), "uir-repo-")), scratch = mkdtempSync(join(tmpdir(), "uir-tmp-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "a");
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  const left = () => readdirSync(scratch).filter((n) => n.startsWith("ui-review-tree-")), cwd = process.cwd(), tmp = process.env.TMPDIR;
  mkdirSync(join(repo, "out"));
  process.chdir(repo);
  process.env.TMPDIR = scratch;
  try {
    expect(source(undefined, join(repo, "out")).tree).toMatch(/^[0-9a-f]{40}$/);
    expect(left()).toEqual([]);
    // An output folder that does not exist throws after the index dir is made.
    expect(source(undefined, join(repo, "no", "such", "out"))).toEqual({});
    expect(left()).toEqual([]);
  } finally {
    process.chdir(cwd);
    if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp;
  }
});
