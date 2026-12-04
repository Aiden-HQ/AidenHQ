// Advisory checks that never fail (`bun run lint:advisory`): the comment-to-code ratio of the most commented source files, and
// the `node:test` imports a change adds (new tests use `bun:test`; local only: CI's checkout has no base to diff against). Duplicate blocks come from jscpd (`lint:advisory` runs both).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const root = git("rev-parse", "--show-toplevel").trim();
process.chdir(root);

const sources = git("ls-files", "--", "*.ts", "*.tsx", "*.mjs").split("\n")
  .filter((f) => f && existsSync(f) && !/(^|\/)(test|fixtures|vendor)\//.test(f) && !/\.test\.tsx?$/.test(f) && !f.startsWith("docs/"));
const rows = sources.flatMap((f) => {
  let comment = 0;
  let code = 0;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (/^(\/\/|\/\*|\*)/.test(t)) comment++; else code++;
  }
  return code + comment >= 100 ? [{ f, ratio: comment / (code + comment) }] : [];
});
console.log("most commented source files (comment lines / non-blank lines, files of 100+ lines):");
for (const r of rows.sort((a, b) => b.ratio - a.ratio).slice(0, 10)) console.log(`  ${(r.ratio * 100).toFixed(0)}%  ${r.f}`);

let base = "";
try { base = git("merge-base", "origin/main", "HEAD").trim(); } catch { /* ignore: no origin/main here (a shallow CI checkout): nothing to compare */ }
if (base) {
  const added = git("diff", base, "--unified=0", "--", "*.ts", "*.tsx").split("\n").filter((l) => /^\+\s*(import\b[^;]*|\})\s*from\s+["']node:test["']/.test(l));
  for (const l of added) console.log(`::warning::new node:test import (tests use bun:test): ${l.slice(1).trim()}`);
}
