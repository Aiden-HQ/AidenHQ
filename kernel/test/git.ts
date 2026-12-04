import { execFileSync } from "node:child_process";

/** git in `dir` as a test author, returning trimmed stdout: `testGit(dir, "commit", "-qm", "x")`. */
export const testGit = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
