// The fix and rework rate: the classification on synthetic commits, the path filter on a scratch repo, and the baseline window on the real history.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { instantMs, isFix, isRepeat, rate, readCommits } from "../rework-rate.ts";

const c = (subject: string, body = "") => ({ subject, body });

test("classifies fixes, features and repeats", () => {
  const r = rate([
    c("fix(kernel): x (#1)"), c("fix: y"), c("fix(a)!: z"), c("feat(core): w"), c("docs: d"),
    c("fix(a): retry again (#2)"), c("fix(b): s", "a regression the last PR introduced? no: it happened again"), c("fix(c): still broken"), c("fix(d): fix a regression"),
    c("fix(e): s", "its grant is still required; adds a regression test"), c('Revert "feat(x): y"'), c("feature: not conventional"),
  ]);
  assert.equal(r.commits, 12);
  assert.equal(r.fixes, 9);
  assert.equal(r.features, 1);
  // repeats: again (subject), again (body), still (subject), regression (subject), the revert; not the body-only still and regression.
  assert.equal(r.repeat_share, 0.5556);
  assert.equal(r.fix_share, 0.75);
});

test("body-only still and regression are not repeats; a non-fix saying again is not a repeat", () => {
  assert.equal(isRepeat(c("fix(a): s", "still required")), false);
  assert.equal(isRepeat(c("fix(a): s", "adds a regression test")), false);
  assert.equal(isRepeat(c("feat(a): do it again")), false);
  assert.equal(isRepeat(c('Revert "fix(a): s"')), true);
});

test("a revert is a fix and a repeat, so repeat_share never passes 1", () => {
  assert.equal(isFix(c('Revert "feat(x): y"')), true);
  assert.deepEqual(rate([c('Revert "a"'), c('Revert "b"'), c("fix: z")]).repeat_share, 0.6667);
  assert.equal(rate([c('Revert "a"')]).repeat_share, 1);
});

test("bounds: a bare date is midnight UTC; a bad or zoneless value is refused", () => {
  assert.equal(instantMs("2026-11-06"), Date.UTC(2026, 10, 6));
  assert.equal(instantMs("2026-12-06T07:16:28Z"), Date.UTC(2026, 11, 6, 7, 16, 28));
  assert.equal(instantMs("2026-12-06T11:16:28+04:00"), Date.UTC(2026, 11, 6, 7, 16, 28));
  for (const bad of ["not-a-date", "", "2026-12-06T07:16:28", "yesterday", "2026-13-45", "2026-02-30", "2026-02-30T01:00:00Z", "2026-01-03T00:00:00.0001Z"]) assert.throws(() => instantMs(bad), /not a date/);
});

test("an empty range gives zeros", () => {
  assert.deepEqual(rate([]), { commits: 0, fixes: 0, features: 0, fix_share: 0, repeat_share: 0 });
});

test("reads a repo's log with a date range and a path filter, bodies kept whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "rework-"));
  try {
    const git = (date: string, ...a: string[]) => execFileSync("git", ["-C", dir, ...a], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    git("2026-01-01T00:00:00Z", "init", "-q");
    git("2026-01-01T00:00:00Z", "config", "user.email", "t@example.com");
    git("2026-01-01T00:00:00Z", "config", "user.name", "t");
    mkdirSync(join(dir, "core")); mkdirSync(join(dir, "other"));
    const commit = (date: string, file: string, msg: string) => { writeFileSync(join(dir, file), date + msg); git(date, "add", "-A"); git(date, "commit", "-q", "-m", msg); };
    commit("2026-01-02T00:00:00Z", "core/a.ts", "feat(core): a");
    commit("2026-01-03T00:00:00Z", "core/b.ts", "fix(core): b\n\nfailed again, and the body\n\nhas two paragraphs");
    commit("2026-01-04T00:00:00Z", "other/c.ts", "fix(other): c");
    commit("2026-01-09T00:00:00Z", "core/d.ts", "fix(core): d, outside the range");
    const range = { repo: dir, from: "2026-01-01", to: "2026-01-05T00:00:00Z" };
    assert.deepEqual(rate(readCommits(range)), { commits: 3, fixes: 2, features: 1, fix_share: 0.6667, repeat_share: 0.5 });
    assert.deepEqual(rate(readCommits({ ...range, path: "core/" })), { commits: 2, fixes: 1, features: 1, fix_share: 0.5, repeat_share: 1 });
    // A bound inside a second never widens: a commit at 00:00:00 precedes a start of 00:00:00.850, and one at 23:59:59 follows an end of 23:59:59.100.
    assert.equal(readCommits({ repo: dir, from: "2026-01-03T00:00:00.850Z", to: "2026-01-05T00:00:00Z" }).length, 1);
    assert.equal(readCommits({ repo: dir, from: "2026-01-03T00:00:00Z", to: "2026-01-03T23:59:59.100Z" }).length, 1);
    assert.match(readCommits(range).find((x) => x.subject.startsWith("fix(core): b"))!.body, /two paragraphs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The product repo's own history reproduces the spec's baseline. A shallow clone (CI's default) or a recreated clean history cannot, so it skips.
const here = join(import.meta.dirname, "..", "..");
const history = (() => { try { return execFileSync("git", ["-C", here, "rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim() === "false" ? readCommits({ repo: here, from: "2026-11-06", to: "2026-12-06T07:16:28Z" }) : []; } catch { return []; } })();

test("reproduces the baseline window", { skip: history.length < 2000 ? "needs the full product history of 2026-11-06 to 2026-12-06" : false }, () => {
  const r = rate(history);
  assert.ok(Math.abs(r.fixes - 1386) <= 14, `fixes ${r.fixes}`);
  assert.ok(Math.abs(r.commits - 2418) <= 24, `commits ${r.commits}`);
  assert.ok(r.repeat_share >= 0.16 && r.repeat_share <= 0.2, `repeat_share ${r.repeat_share}`);
});
