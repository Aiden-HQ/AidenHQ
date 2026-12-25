// The codex engine is Codex's own reviewer, `codex exec review --base <base>`, with no prompt of ours. Run against the pinned Codex
// (0.174.0, the computer image's) and a recording model endpoint. Codex is the PATH's when it is that version, else installed once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PIN, codexDir, endpoint, repoWith, review, selfReview, sent, sh } from "./codex-kit.ts";

test("the change goes to Codex's review mode against the base, and its review maps to ours: P1 important, its path relative", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "a.txt": (v) => `a${v}\n`, "s.txt": (v) => `s${v}\n` });
  const model = await endpoint([], "a.txt");
  try {
    const scratch = mkdtempSync(join(tmpdir(), "native-scratch-"));
    const r = await review(repo, base, model, scratch);
    if (!r) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    assert.equal(r.cause, undefined);
    assert.equal(model.requests.length, 1);
    const text = sent(model.requests[0]!);
    assert.ok(text.includes(base), "Codex's own review prompt names the base it reviews against");
    assert.ok(text.includes(realpathSync(scratch)) || text.includes(scratch), "it works in a copy of the commit, never the live checkout");
    assert.deepEqual(r.findings, [{ severity: "important", path: "a.txt", line: 1, title: "it breaks", why: "Failure scenario: a(1) returns 2" }]);
    assert.equal(r.incomplete, undefined);
  } finally { model.close(); }
});

test("a verdict of incorrect with no finding to show for it is incomplete, not clean", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "s.txt": (v) => `s${v}\n` });
  const model = await endpoint([], undefined, { findings: [], overall_correctness: "patch is incorrect", overall_explanation: "x", overall_confidence_score: 0.9 });
  try {
    const r = await review(repo, base, model);
    if (!r) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    assert.match(String(r.incomplete), /incorrect but gave no finding/);
  } finally { model.close(); }
});

test("codex exiting 0 without a verdict keeps the engine's own error in the cause", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "a.txt": (v) => `a${v}\n` });
  // The first request is refused (codex retries it), the second answers without a review verdict: codex exits 0 with its error event and no verdict.
  const model = await endpoint([1], undefined, undefined, undefined, [], () => false, { failStatus: 403, answer: "I cannot review this." });
  try {
    const r = await review(repo, base, model);
    if (!r) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    assert.match(String(r.cause), /codex review gave no review: .*unexpected status 403 Forbidden: rejected/);
  } finally { model.close(); }
});

test("self-review exits 2 when the review didn't finish, and records the head for publish", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "a.txt": (v) => `a${v}\n` });
  sh(repo, "update-ref", "refs/remotes/origin/main", base);
  const model = await endpoint([1], undefined, undefined, undefined, [], () => false, { failStatus: 403, answer: "I cannot review this." });
  try {
    const branch = sh(repo, "rev-parse", "--abbrev-ref", "HEAD");
    if (codexDir() === null) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    const run = async (...args: string[]) => (await selfReview(repo, args, model))!;
    const r = await run("main", branch);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, new RegExp(`^self-review: branch ${branch} base \\w+ \\(merge base\\) head \\w+: incomplete$`, "m"));
    const rec = JSON.parse(readFileSync(join(repo, ".git", `self-review-${createHash("sha256").update(branch).digest("hex")}.json`), "utf8"));
    assert.equal(rec.head, sh(repo, "rev-parse", "HEAD"), "an incomplete run records the head (what publish asks for)");
    assert.equal(rec.open, -1, "and the next run isn't incremental");
    assert.equal((await run("main", "some-other-branch")).status, 2, "a branch that isn't checked out is not reviewed");
  } finally { model.close(); }
});
