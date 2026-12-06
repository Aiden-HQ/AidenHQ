#!/usr/bin/env node
// Fix and rework rate of a git history, for the core rebuild's soak comparison (spec 6, plan phase 8 Task 1). Writes nothing.
//   node scripts/rework-rate.ts --from 2026-11-06 --to 2026-12-06T07:16:28Z [--path core/ --path 'modules/*'] [--repo <dir>] [--ref <rev>]
// Prints one JSON object keyed by path set ("(all)" with no --path; each --path is its own set, a git pathspec):
//   { commits, fixes, features, fix_share, repeat_share }   fix_share = fixes / commits, repeat_share = repeat fixes / fixes.
// --from and --to are instants on the committer date, both inclusive: a bare YYYY-MM-DD is that day's midnight UTC, otherwise a full ISO instant
// with a zone. Anything else is refused. Needs only the git every supported host has (the range is applied here, not by git's date options). The whole log is read once (a few MB for this repo).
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

/** A bound is `YYYY-MM-DD` (midnight UTC) or a full ISO instant with a zone (`Z` or `+hh:mm`); anything else is refused, never read as local time or "now". */
export function instantMs(d: string): number {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00Z` : d;
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(iso) ? Date.parse(iso) : Number.NaN;
  // Date.parse rolls 2026-02-30 over to March 2: the calendar day must survive the round trip.
  const day = iso.slice(0, 10), real = Number.isNaN(ms) ? "" : new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10))).toISOString().slice(0, 10);
  if (Number.isNaN(ms) || real !== day) throw new Error(`not a date or an ISO instant with a zone: ${d}`);
  return ms;
}

/**
 * Commits of `ref` whose committer time lies in [from, to], newest first, optionally limited to a git pathspec. The range is applied here, on the
 * second-precision committer timestamp, not by `git log --since`, which stops walking at the first commit older than the bound (a rebased
 * history has such commits) and fills a bare date with the time of day. NUL starts each field, so a body may hold anything.
 */
export function readCommits(opts: { repo: string; from: string; to: string; ref?: string; path?: string }): Commit[] {
  const from = instantMs(opts.from), to = instantMs(opts.to);
  const args = ["-C", opts.repo, "log", "--format=%x00%ct%x00%s%n%b", opts.ref ?? "HEAD", ...(opts.path ? ["--", opts.path] : [])];
  const parts = execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0");
  const commits: Commit[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const t = Number(parts[i]) * 1000;
    if (t < from || t > to) continue;
    const [subject = "", ...rest] = (parts[i + 1] ?? "").split("\n");
    commits.push({ subject, body: rest.join("\n") });
  }
  return commits;
}

function main(argv: string[]) {
  const opt = (k: string) => { const i = argv.indexOf(k); return i < 0 ? undefined : argv[i + 1]; };
  const from = opt("--from"), to = opt("--to");
  if (!from || !to) { console.error("usage: rework-rate.ts --from <date> --to <date> [--path <pathspec>]... [--repo <dir>] [--ref <rev>]"); process.exit(2); }
  const paths = argv.flatMap((a, i) => (a === "--path" ? [argv[i + 1] ?? ""] : []));
  if (paths.some((p) => p === "")) { console.error("--path needs a git pathspec"); process.exit(2); }
  const repo = opt("--repo") ?? ".", ref = opt("--ref");
  const sets = paths.length ? paths : [undefined];
  try {
    console.log(JSON.stringify(Object.fromEntries(sets.map((path) => [path ?? "(all)", rate(readCommits({ repo, from, to, ref, path }))])), null, 2));
  } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); }
}

if (process.argv[1]?.endsWith("rework-rate.ts")) main(process.argv.slice(2));
