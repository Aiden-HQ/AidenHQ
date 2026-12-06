// core/web is the Board web copied once from services/board/web. Every file under core/web/src, core/web/public and
// core/web/index.html whose bytes differ from the base's services/board/web (or that has no counterpart there) must be listed
// in core/web/PORTED.txt, one path per line relative to core/web, and nothing else may be. The repo is squash-only, so this
// compares trees, not commits. Later PRs port more files and update the manifest; the last one deletes both.
// Base: AIDENHQ_BASE, else the CI pull request's first parent, else the merge-base with origin/main. A push to main or a merge
// train has no base here (like scripts/lint/new-code-bans.ts): its pull requests were judged.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const git = (...args: string[]) => {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
};
const blob = (rev: string, path: string) => {
  const r = spawnSync("git", ["show", `${rev}:${path}`], { maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout : null;
};

let base = process.env.AIDENHQ_BASE;
if (!base && process.env.GITHUB_ACTIONS === "true") {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") process.exit(0);
  base = git("rev-parse", "HEAD^1").trim();
}
base ||= git("merge-base", "origin/main", "HEAD").trim();

const listed = (rev: string, dir: string) => git("ls-tree", "-r", "--name-only", rev, "--", dir).split("\n").filter(Boolean);
const inScope = (rel: string) => rel === "index.html" || rel.startsWith("src/") || rel.startsWith("public/");
// The generated type and value snapshots (src/legacy, src/shared) have no counterpart by design: they are the port's own files.
const own = (rel: string) => rel.startsWith("src/legacy/") || rel.startsWith("src/shared/");

const relOf = (paths: string[], prefix: string) => paths.map((p) => p.slice(prefix.length)).filter((rel) => inScope(rel) && !own(rel));
// The union of both trees, so a deleted copied file is caught like an edited or added one.
const rels = new Set([...relOf(listed("HEAD", "core/web"), "core/web/"), ...relOf(listed(base, "services/board/web"), "services/board/web/")]);
const differing: string[] = [];
for (const rel of rels) {
  const path = `core/web/${rel}`;
  const theirs = blob(base, `services/board/web/${rel}`);
  const mine = blob("HEAD", path);
  if (!theirs || !mine || !theirs.equals(mine)) differing.push(rel);
}
const manifest = readFileSync("core/web/PORTED.txt", "utf8").split("\n").filter(Boolean).sort();
differing.sort();
const missing = differing.filter((f) => !manifest.includes(f));
const stale = manifest.filter((f) => !differing.includes(f));
if (missing.length || stale.length) {
  console.error(`core/web/PORTED.txt must list exactly the files that differ from the base's services/board/web.`);
  for (const f of missing) console.error(`  differs, not listed: ${f}`);
  for (const f of stale) console.error(`  listed, identical: ${f}`);
  process.exit(1);
}
console.log(`web copy: ${differing.length} ported files, every other copied file is byte-identical to the base`);
