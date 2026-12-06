#!/usr/bin/env node
// Fix and rework rate of a git history, for the core rebuild's soak comparison (spec 6, plan phase 8 Task 1). Writes nothing.
//   node scripts/rework-rate.ts --from 2026-11-06 --to 2026-12-06T07:16:28Z [--path core/ --path 'modules/*'] [--repo <dir>] [--ref <rev>]
// Prints one JSON object keyed by path set ("(all)" with no --path; each --path is its own set, a git pathspec):
//   { commits, fixes, features, fix_share, repeat_share }   fix_share = fixes / commits, repeat_share = repeat fixes / fixes.
// --from and --to are instants (committer dates): a bare YYYY-MM-DD means that day's midnight UTC, anything else goes to git as given.
//
// Classification (reproduces the phase-0 baseline: 2026-11-06 to 2026-12-06T07:16:28Z on the product repo gives 2418 commits, 1386 fixes, 57 %,
// and 260 repeat fixes, 18.8 %, against the spec's ~18 %):
//   fix      Conventional Commit subject `fix:` or `fix(scope):`, with an optional `!`, or a `Revert "..."` subject (a repeat is always a fix).
//   feature  subject `feat:` or `feat(scope):`.
//   repeat   a fix that says it is a second attempt: `again` in its subject or body, or `still` or `regression` in its subject only, or a
//            revert. In a squash body `still` is ordinary prose ("its grant is still required") and `regression test` names a
//            test, so those two words count in the subject only; with them in bodies the share is 62 %, which no reader would call repeats.
import { execFileSync } from "node:child_process";

export interface Commit { subject: string; body: string }
export interface Rate { commits: number; fixes: number; features: number; fix_share: number; repeat_share: number }

const FIX = /^fix(\([^)]*\))?!?:/;
const FEAT = /^feat(\([^)]*\))?!?:/;
const REVERT = /^Revert "/;
const AGAIN = /\bagain\b/i;
const SUBJECT_ONLY = /\b(still|regression)\b/i;

export const isFix = (c: Commit): boolean => FIX.test(c.subject) || REVERT.test(c.subject);
export const isRepeat = (c: Commit): boolean => isFix(c) && (REVERT.test(c.subject) || AGAIN.test(`${c.subject}\n${c.body}`) || SUBJECT_ONLY.test(c.subject));

export function rate(commits: Commit[]): Rate {
  const fixes = commits.filter(isFix).length;
  const repeats = commits.filter(isRepeat).length;
  const round = (x: number) => Math.round(x * 1e4) / 1e4;
  return {
    commits: commits.length, fixes, features: commits.filter((c) => FEAT.test(c.subject)).length,
    fix_share: commits.length ? round(fixes / commits.length) : 0, repeat_share: fixes ? round(repeats / fixes) : 0,
  };
}

/** A bare date is that day's midnight UTC (git would otherwise fill in the current time of day). */
export const instant = (d: string): string => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00Z` : d);

/** Commits of `ref` in [from, to] (`--since-as-filter`, so a commit with an older date than its parent cannot hide an ancestor), newest first, optionally limited to a git pathspec. NUL starts each commit, so a body may hold anything. */
export function readCommits(opts: { repo: string; from: string; to: string; ref?: string; path?: string }): Commit[] {
  const args = ["-C", opts.repo, "log", `--since-as-filter=${instant(opts.from)}`, `--until=${instant(opts.to)}`, "--format=%x00%s%n%b", opts.ref ?? "HEAD", ...(opts.path ? ["--", opts.path] : [])];
  const out = execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  return out.split("\0").slice(1).map((m) => { const [subject = "", ...rest] = m.split("\n"); return { subject, body: rest.join("\n") }; });
}

function main(argv: string[]) {
  const opt = (k: string) => { const i = argv.indexOf(k); return i < 0 ? undefined : argv[i + 1]; };
  const from = opt("--from"), to = opt("--to");
  if (!from || !to) { console.error("usage: rework-rate.ts --from <date> --to <date> [--path <pathspec>]... [--repo <dir>] [--ref <rev>]"); process.exit(2); }
  const paths = argv.flatMap((a, i) => (a === "--path" ? [argv[i + 1] ?? ""] : []));
  if (paths.some((p) => p === "" || p.startsWith("--"))) { console.error("--path needs a git pathspec"); process.exit(2); }
  const repo = opt("--repo") ?? ".", ref = opt("--ref");
  const sets = paths.length ? paths : [undefined];
  console.log(JSON.stringify(Object.fromEntries(sets.map((path) => [path ?? "(all)", rate(readCommits({ repo, from, to, ref, path }))])), null, 2));
}

if (process.argv[1]?.endsWith("rework-rate.ts")) main(process.argv.slice(2));
