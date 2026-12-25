// New test code adds no fixed sleep and no ungated skip ([R:code.test-determinism], [R:code.test-tiers]). Today's tests are untouched: only
// lines the diff adds count, so there is no baseline file. (The three code rules, any, `as` and suppressions, are judged on the whole tree by
// `bun run lint`.) Base: --staged (the pre-commit hook: the index, each file's staged content), else AIDENHQ_BASE, else the CI pull
// request's first parent, else the merge-base with origin/main. A push to main or a merge train has no base: its pull requests were judged.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { failures, check, root } from "./lib.ts";

const cwd = fileURLToPath(root);
const staged = process.argv.includes("--staged");
const git = (...args: string[]) => {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
};
const source = (f: string) => /\.tsx?$/.test(f) && !/(^|\/)(node_modules|vendor|dist)\//.test(f);

// Fixed prefixes and no external diff or colour: the user's git config must not change the format parsed below.
const DIFF = ["--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-color", "-U0", "--diff-filter=ACMR"];

// file -> the line numbers the diff adds, or "all" for an untracked file
type Added = Map<string, Set<number> | "all">;
function addedLines(): Added | null {
  let diff: string;
  let untracked: string[] = [];
  // A merge commit is judged against the side it merges in, whose lines were judged there; the branch's own were judged as it committed them.
  const merging = staged && spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd }).status === 0;
  if (staged) diff = git("diff", ...DIFF, "--cached", ...(merging ? ["MERGE_HEAD"] : []));
  else {
    const ci = process.env.GITHUB_ACTIONS === "true";
    let base = process.env.AIDENHQ_BASE;
    if (!base && ci) {
      if (process.env.GITHUB_EVENT_NAME !== "pull_request") return null;
      base = git("rev-parse", "HEAD^1").trim();
    }
    base ||= git("merge-base", "origin/main", "HEAD").trim();
    diff = git("diff", ...DIFF, base);
    // CI's checkout is clean, and suites running side by side may leave generated files: only a local run reads untracked ones.
    if (!ci) untracked = git("ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean);
  }
  const out: Added = new Map();
  let lines: Set<number> | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      lines = line.startsWith("+++ b/") ? new Set() : undefined;
      if (lines) out.set(line.slice(6).replace(/\t$/, ""), lines);
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && lines) for (let n = +hunk[1]!; n < +hunk[1]! + (hunk[2] === undefined ? 1 : +hunk[2]); n++) lines.add(n);
  }
  for (const f of untracked) out.set(f, "all");
  return out;
}
const isAdded = (added: Added, f: string, line: number) => { const l = added.get(f); return l === "all" || !!l?.has(line); };

// Added test lines wait on state, not wall time, and gate what CI must run ([R:code.test-determinism], [R:code.test-tiers]). A pause
// that is the behaviour under test (a slow vendor) says so with a `// sleep: <why>` comment on or just above it.
const TEST_BANS: { find: RegExp; fix: string; marker?: string }[] = [
  { find: /\bBun\.sleep\(|new Promise\(\(?\s*(\w+)\s*\)?\s*=>\s*setTimeout\(\s*\1\s*,/, fix: "Wait for the state with `until` (core/test/until.ts), not a fixed sleep. [R:code.test-determinism]", marker: "// sleep:" },
  { find: /\.(skipIf|runIf)\(|\?\s*test\s*:\s*test\.skip\b/, fix: "Gate the test with core/test/gates.ts (linuxTest, dockerTest, pgTest, withBrowser): it fails on CI and skips locally saying why. [R:code.test-tiers]" },
];
const testFile = (f: string) => source(f) && /(\.test\.tsx?$|(^|\/)test\/)/.test(f) && f !== "core/test/gates.ts";

check("new test code adds no fixed sleep and no ungated skip", () => {
  const added = addedLines();
  if (!added) return;
  const found: string[] = [];
  for (const f of [...added.keys()].filter(testFile)) {
    const lines = (staged ? git("show", `:${f}`) : readFileSync(join(cwd, f), "utf8")).split("\n");
    lines.forEach((text, i) => {
      if (!isAdded(added, f, i + 1) || /^\s*(\/\/|\*)/.test(text)) return;
      for (const b of TEST_BANS) if (b.find.test(text) && !(b.marker && (text.includes(b.marker) || lines[i - 1]?.includes(b.marker)))) found.push(`${f}:${i + 1}: ${b.fix}`);
    });
  }
  if (found.length) throw new Error(found.join("\n"));
});

if (staged && failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
