// New code may not add `any`, an unmarked `as`, a ts-comment directive or a lint suppression (docs/conventions-code.md:
// [R:code.no-any], [R:code.as-at-boundaries], [R:code.no-suppressions]). Today's tree is untouched: only diagnostics on lines the
// diff adds count, so there is no baseline file. `core/` is judged whole by `bun run lint` itself (.oxlintrc.json).
// Base: --staged (the pre-commit hook: the index, each file's staged content), else AIDENHQ_BASE, else the CI pull request's first
// parent, else the merge-base with origin/main. A push to main or a merge train has no base: its pull requests were judged.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, failures, root } from "./lib.ts";

const cwd = fileURLToPath(root);
const staged = process.argv.includes("--staged");
const git = (...args: string[]) => {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
};
// oxlint's own rules carry no id in their text.
const RULE_OF: Record<string, string> = { "typescript(no-explicit-any)": "code.no-any", "typescript(ban-ts-comment)": "code.no-suppressions" };
const source = (f: string) => /\.tsx?$/.test(f) && !/(^|\/)(node_modules|vendor|dist)\//.test(f);
const judged = (f: string) => source(f) && !/(\.test\.tsx?$|(^|\/)(test|fixtures)\/)/.test(f);

// file -> the line numbers the diff adds, or "all" for an untracked file
type Added = Map<string, Set<number> | "all">;
function addedLines(): Added | null {
  let diff: string;
  let untracked: string[] = [];
  if (staged) diff = git("diff", "--cached", "-U0", "--diff-filter=ACMR");
  else {
    const ci = process.env.GITHUB_ACTIONS === "true";
    let base = process.env.AIDENHQ_BASE;
    if (!base && ci) {
      if (process.env.GITHUB_EVENT_NAME !== "pull_request") return null;
      base = git("rev-parse", "HEAD^1").trim();
    }
    base ||= git("merge-base", "origin/main", "HEAD").trim();
    diff = git("diff", "-U0", "--diff-filter=ACMR", base);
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
    if (hunk && lines) for (let n = +hunk[1]; n < +hunk[1] + (hunk[2] === undefined ? 1 : +hunk[2]); n++) lines.add(n);
  }
  for (const f of untracked) out.set(f, "all");
  return out;
}
const isAdded = (added: Added, f: string, line: number) => { const l = added.get(f); return l === "all" || !!l?.has(line); };

check("new code adds no any, unmarked as, ts directive or lint suppression", () => {
  const added = addedLines();
  if (!added) return;
  const sources = [...added.keys()].filter(source);
  const files = sources.filter(judged);
  if (!sources.length) return;
  const tmp = staged ? mkdtempSync(join(tmpdir(), "bans-")) : "";
  try {
    const content = (f: string) => (staged ? git("show", `:${f}`) : readFileSync(join(cwd, f), "utf8"));
    const copies = new Map<string, string>();
    for (const f of files) {
      if (!staged) { copies.set(join(cwd, f), f); continue; }
      const copy = join(tmp, f);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, content(f));
      copies.set(copy, f);
    }
    const found: string[] = [];
    if (copies.size) {
      const run = spawnSync(join(cwd, "node_modules/.bin/oxlint"), ["--disable-nested-config", "-c", join(cwd, "lint/new-code.oxlintrc.json"), "-f", "json", ...copies.keys()], { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
      if (!run.stdout) throw new Error(`oxlint did not run (${run.stderr.trim() || run.error?.message}): run bun install at the repo root`);
      for (const d of JSON.parse(run.stdout).diagnostics) {
        const f = copies.get(d.filename.startsWith("/") ? d.filename : join(cwd, d.filename));
        const line = d.labels[0].span.line;
        if (f && isAdded(added, f, line)) found.push(`${f}:${line}: ${d.message}${RULE_OF[d.code] ? ` [R:${RULE_OF[d.code]}]` : ""}`);
      }
    }
    // A file-level disable directive silences the rules above, so the directive itself is read from the comments of the added lines.
    for (const f of sources) {
      const text = content(f);
      for (const c of text.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g)) {
        const hit = /(oxlint|eslint)-(disable|enable)/.exec(c[0]);
        if (!hit) continue;
        const line = text.slice(0, c.index + hit.index).split("\n").length;
        if (isAdded(added, f, line)) found.push(`${f}:${line}: Fix the code the rule flags instead of switching the rule off: the message names the fix. [R:code.no-suppressions]`);
      }
    }
    if (found.length) throw new Error(found.join("\n"));
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
});

if (staged && failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
