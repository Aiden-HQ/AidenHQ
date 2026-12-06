import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

// Two open PRs can each add the next free number and pass on their own; once both merge, the runner refuses to start.
// This check fails the second PR's CI as soon as it merges main in, naming both files.
test("no two migrations share a number", () => {
  const files = readdirSync(new URL("../../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql"));
  const byNumber = new Map<string, string[]>();
  for (const f of files) {
    expect(f).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    const n = f.slice(0, 4);
    byNumber.set(n, [...(byNumber.get(n) ?? []), f]);
  }
  expect([...byNumber.values()].filter((fs) => fs.length > 1)).toEqual([]);
});

// The migrator refuses a migration numbered below the newest one applied, and lanes merge in parallel: a PR that adds a
// number at or below main's newest passes its own CI and then fails every install. CI's checkout is the PR's merge commit
// (its first parent is main's tip), a merge train's is origin/main; locally the base is the merge base with origin/main.
test("a new migration is numbered above every migration on main", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: new URL("../../", import.meta.url), encoding: "utf8" }).trim();
  const train = (process.env.GITHUB_REF ?? "").startsWith("refs/heads/merge-train/");
  const base = train ? "origin/main" : process.env.GITHUB_ACTIONS ? "HEAD^1" : git("merge-base", "origin/main", "HEAD");
  const onMain = git("ls-tree", "--name-only", base, "--", "migrations/").split("\n").map((f) => f.replace("migrations/", "")).filter((f) => f.endsWith(".sql"));
  const added = readdirSync(new URL("../../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql") && !onMain.includes(f));
  const newest = Math.max(...onMain.map((f) => Number(f.slice(0, 4))));
  expect(added.filter((f) => Number(f.slice(0, 4)) <= newest).map((f) => `${f} is not above main's newest, ${newest}`)).toEqual([]);
});
