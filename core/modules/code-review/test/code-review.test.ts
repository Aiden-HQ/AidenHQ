import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { numberedRef } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { entryOf, readConfig } from "../src/config.ts";
import { POST_CONFIRM_MS } from "../src/coverage.ts";
import { DECLARED } from "../src/worker.ts";
import { callOutcome, deliverPr, drain, finishCheck, newRuns, postOutcome, postOutcomeLogged, setLive, setMarkers, settle, tick, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";
import { A, B, C, REPO, STANDARD, TRIVIAL, WATCHED, tool, op, T, rows, nextPos, event, deliver, failTwice, callsOf, gate, finish, imp, SMALL, startedTrivial, comment, started } from "./review-helpers.ts";

// Code review's journeys, part 1 of 3 (one file runs its journeys one at a time, so the parts run side by side). One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

test("PR-scoped tools require number unless repo is a pull request address", () => {
  const parse = (schema: unknown) => z.fromJSONSchema(JSON.parse(JSON.stringify(schema)));
  const findings = parse(DECLARED.code_review.code_review_findings.input_schema);
  const gate = parse(DECLARED.code_review.code_review_gate.input_schema);
  const fork = parse(DECLARED.code_review.code_review_review_fork.input_schema);
  const resolve = parse(DECLARED.code_review.code_review_resolve.input_schema);
  const dismiss = parse(DECLARED.code_review.code_review_dismiss.input_schema);
  const pull = `https://github.com/${REPO}/pull/7`;
  // The root stays an object schema for providers that require parameters to be objects.
  for (const declared of [DECLARED.code_review.code_review_findings, DECLARED.code_review.code_review_gate, DECLARED.code_review.code_review_review_fork]) expect(declared.input_schema.type).toBe("object");
  // Findings, the gate and review_fork have no finding id to derive the PR from: a plain repo needs number.
  expect(findings.safeParse({ repo: REPO }).success).toBe(false);
  expect(findings.safeParse({ repo: REPO, number: 7 }).success).toBe(true);
  expect(findings.safeParse({ repo: pull }).success).toBe(true);
  expect(gate.safeParse({ repo: REPO, head: A }).success).toBe(false);
  expect(gate.safeParse({ repo: REPO, number: 7, head: A }).success).toBe(true);
  expect(gate.safeParse({ repo: pull, head: A }).success).toBe(true);
  expect(fork.safeParse({ repo: REPO }).success).toBe(false);
  expect(fork.safeParse({ repo: REPO, number: 7 }).success).toBe(true);
  expect(fork.safeParse({ repo: pull }).success).toBe(true);
  // Every numbered form is accepted; a plain repository address without a PR path is not.
  expect(gate.safeParse({ repo: `${REPO}#7`, head: A }).success).toBe(true);
  expect(gate.safeParse({ repo: `https://github.com/${REPO}/issues/7`, head: A }).success).toBe(true);
  expect(gate.safeParse({ repo: `https://github.com/${REPO}`, head: A }).success).toBe(false);
  // The schema's numbered-address form and the runtime parser agree on accepted and refused forms.
  for (const repo of [
    `${REPO}#7`,
    ` ${REPO}#7 `,
    `https://github.com/${REPO}/pull/7`,
    `  https://github.com/${REPO}/pull/7  `,
    `https://github.com/${REPO}/pull/7/files?diff=split#top`,
    `http://www.github.com/${REPO}/issues/7/`,
    `git@github.com:${REPO}.git/pull/7`,
    `ssh://git@github.com/${REPO}#7`,
    `ssh://git@github.com:${REPO}.git#7`,
  ]) {
    expect(numberedRef(repo), repo).toBeDefined();
    expect(gate.safeParse({ repo, head: A }).success, repo).toBe(true);
  }
  for (const repo of [`${REPO}`, `https://github.com/${REPO}`, `https://github.com/${REPO}/tree/main`, `https://github.com/${REPO}#7`, `https://github.com/./${REPO}/pull/7`, `https://github.com/../${REPO}/pull/7`, `https://github.com/${REPO}/pull/0`, `https://github.com/${REPO}/pull/08`, `https://gitlab.com/${REPO}/pull/7`]) {
    expect(numberedRef(repo), repo).toBeUndefined();
    expect(gate.safeParse({ repo, head: A }).success, repo).toBe(false);
  }
  // Resolve and dismiss can derive the PR from a unique finding id, so their schema keeps number optional.
  expect(resolve.safeParse({ repo: REPO, id: "f1", word: "fixed", reason: "moved the check" }).success).toBe(true);
  expect(dismiss.safeParse({ repo: REPO, id: "f1", reason: "noise" }).success).toBe(true);
});

test("a PR is reviewed once per round and a push round is capped", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const opened = event("pull_request.opened", A);
  const first = await deliver(h, opened);
  // The standard preset's standard tier opens with one mandatory combo: one task, marked by its run.
  expect(first).toHaveLength(1);
  expect(await rows(h, `select status, check_id like 'chk_%' as started from ${T}.runs`)).toEqual([{ status: "running", started: true }]);
  // A replayed delivery starts nothing again.
  expect(await deliver(h, opened)).toEqual([]);
  // A fresh delivery of the same event files nothing twice.
  expect(await deliver(h, event("pull_request.opened", A))).toEqual([]);
  const open = first[0]!.markers[0]!.replace("review:", "");
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }] });
  // The same gate by the pull request's address, with no number, and by a pasted repository address.
  expect(await tool(h, "code_review_gate", { repo: `https://github.com/${REPO}/pull/7/`, head: A })).toEqual(await tool(h, "code_review_gate", { repo: REPO, number: 7, head: A }));
  expect(await tool(h, "code_review_gate", { repo: `https://www.github.com/${REPO}.git`, number: 7, head: A })).toEqual(await tool(h, "code_review_gate", { repo: REPO, number: 7, head: A }));
  expect(await tool(h, "code_review_gate", { repo: "https://gitlab.com/acme/app", number: 7, head: A })).toMatchObject({ error: expect.stringContaining("for example acme/api or https://github.com/acme/api") });
  await finish(h, open, []);
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "pass", requires_review: true });
  // The push gets its one round; the next push is past push_rounds and gets no review of its own.
  const push = await deliver(h, event("pull_request.synchronize", B));
  expect(push).toHaveLength(1);
  // The pushed head waits on its own push review.
  expect((await gate(h, B)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }] });
  await finish(h, push[0]!.markers[0]!.replace("review:", ""), []);
  expect((await gate(h, B)).ok).toMatchObject({ verdict: "pass", requires_review: true });
  expect(await deliver(h, event("pull_request.synchronize", C))).toEqual([]);
  // The opening and push reviews stand for the head the PR moved on to: it passes with no review of its own.
  expect((await gate(h, C)).ok).toMatchObject({ verdict: "pass" });
  // A later push is past the cap too: the one round was reserved when it was queued.
  const D = "d".repeat(40);
  expect(await deliver(h, event("pull_request.synchronize", D))).toEqual([]);

  expect(await rows(h, `select moment, count(*)::int as n from ${T}.runs group by moment order by moment`)).toEqual([{ moment: "open", n: 1 }, { moment: "push", n: 1 }]);
});

test("a disposition closes a finding", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await finish(h, t!.markers[0]!.replace("review:", ""), [imp("f1"), imp("f2"), { ...imp("n1"), severity: "nit" }]);
  // Two important findings gate; the nit never does.
  const wait = (await gate(h, A)).ok;
  expect(wait.verdict).toBe("wait");
  expect(wait.reasons.map((r) => r.code)).toEqual(["findings"]);
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "fixed", reason: "fixed: moved the check before the write" })).toEqual({ ok: { resolved: "f1" } });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "fixed", reason: "again" })).toMatchObject({ error: expect.stringContaining("isn't open") });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f2", word: "by design", reason: "the retry is bounded by the caller" })).toEqual({ ok: { resolved: "f2" } });
  // No claim recheck: the answer closes the finding at once. A reason with no words does not.
  expect((await gate(h, A)).ok.verdict).toBe("pass");
  expect(await rows(h, `select id, outcome, outcome_reason from ${T}.findings order by id`)).toEqual([
    { id: "f1", outcome: "fixed", outcome_reason: "fixed: moved the check before the write" },
    { id: "f2", outcome: "dismissed", outcome_reason: "by design: the retry is bounded by the caller" },
    { id: "n1", outcome: null, outcome_reason: null },
  ]);
  // A repeat of the same normalized answer is an idempotent no-op: the stored outcome and its queued thread stay as they were.
  await h.db.owner.pool.query(`update ${T}.findings set outcome_at = now() - interval '5 minutes' where repo = $1 and number = 7 and id = 'f1'`, [REPO]);
  await h.db.owner.pool.query(`update ${T}.thread_due set queued_at = now() - interval '5 minutes', ready_at = now() - interval '5 minutes'`);
  const kept = await rows(h, `select id, outcome, outcome_at, outcome_reason, outcome_by from ${T}.findings where id = 'f1'`);
  const queued = await rows(h, `select finding, tries, settled, queued_at, ready_at from ${T}.thread_due order by finding`);
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "fixed", reason: "  fixed: fixed: moved the check before the write " })).toEqual({ ok: { resolved: "f1" } });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f2", word: "by design", reason: "by design: the retry is bounded by the caller" })).toEqual({ ok: { resolved: "f2" } });
  expect(await rows(h, `select id, outcome, outcome_at, outcome_reason, outcome_by from ${T}.findings where id = 'f1'`)).toEqual(kept);
  expect(await rows(h, `select finding, tries, settled, queued_at, ready_at from ${T}.thread_due order by finding`)).toEqual(queued);
  // A different word or reason still refuses, as does a finding that does not exist.
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f2", word: "disputed", reason: "the retry is bounded by the caller" })).toMatchObject({ error: expect.stringContaining("isn't open") });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f2", word: "by design", reason: "the retry is bounded by the caller's caller" })).toMatchObject({ error: expect.stringContaining("isn't open") });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "missing", word: "fixed", reason: "moved the check before the write" })).toMatchObject({ error: expect.stringContaining("isn't open") });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "n1", word: "disputed", reason: "--" })).toMatchObject({ error: expect.stringContaining("reason says") });
  // The owner's dismissal closes one too.
  expect(await tool(h, "code_review_dismiss", { repo: REPO, number: 7, id: "n1", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "n1" } });
});

test("a finding id names its pull request when the repo has it on one PR and the number is left out", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t7] = await deliver(h, event("pull_request.opened", A));
  await finish(h, t7!.markers[0]!.replace("review:", ""), [imp("f1"), imp("f2"), { ...imp("n1"), severity: "nit" }]);
  expect(await tool(h, "code_review_findings", { repo: `https://github.com/${REPO}/pull/7` })).toEqual(await tool(h, "code_review_findings", { repo: REPO, number: 7 }));
  // A malformed pull request address is refused, never read as the plain repository and resolved on another PR.
  for (const repo of [`https://github.com/${REPO}/pull/08`, `https://github.com/${REPO}/pull/0`, `https://github.com/${REPO}#7`, `${REPO}#abc`]) {
    expect(await tool(h, "code_review_resolve", { repo, id: "f1", word: "fixed", reason: "moved the check" }), repo).toMatchObject({ error: expect.stringContaining("not a valid pull request address") });
    expect(await tool(h, "code_review_dismiss", { repo, id: "n1", reason: "noise" }, "owner"), repo).toMatchObject({ error: expect.stringContaining("not a valid pull request address") });
  }
  expect(await rows(h, `select count(*)::int as n from ${T}.findings where outcome is not null`)).toEqual([{ n: 0 }]);
  // A plain repository, a pull request's address and a valid numbered reference name its PR for resolve and dismiss.
  expect(await tool(h, "code_review_resolve", { repo: `ssh://git@github.com/${REPO}#7`, id: "f1", word: "fixed", reason: "moved the check before the write" })).toEqual({ ok: { resolved: "f1" } });
  expect(await tool(h, "code_review_resolve", { repo: REPO, id: "f1", word: "fixed", reason: "moved the check before the write" })).toEqual({ ok: { resolved: "f1" } });
  expect(await tool(h, "code_review_resolve", { repo: `https://github.com/${REPO}`, id: "f1", word: "fixed", reason: "moved the check before the write" })).toEqual({ ok: { resolved: "f1" } });
  expect(await tool(h, "code_review_resolve", { repo: `https://github.com/${REPO}/pull/7`, id: "f2", word: "by design", reason: "the retry is bounded by the caller" })).toEqual({ ok: { resolved: "f2" } });
  expect(await tool(h, "code_review_dismiss", { repo: REPO, id: "n1", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "n1" } });
  expect(await tool(h, "code_review_resolve", { repo: REPO, id: "missing", word: "fixed", reason: "moved the check" })).toMatchObject({ error: expect.stringContaining("no matching finding") });
  // A pull request's address beside a number that disagrees is refused, not resolved by either.
  expect(await tool(h, "code_review_resolve", { repo: `https://github.com/${REPO}/pull/7`, number: 8, id: "f1", word: "fixed", reason: "moved the check" })).toMatchObject({ error: expect.stringContaining("repo names #7") });
  // Two PRs in the repo with the same id cannot be told apart without the number: resolve and dismiss refuse it.
  const [t8] = await deliver(h, event("pull_request.opened", B, { number: 8 }));
  await finish(h, t8!.markers[0]!.replace("review:", ""), [imp("f1")]);
  const resolveAmbiguous = await tool(h, "code_review_resolve", { repo: REPO, id: "f1", word: "fixed", reason: "moved the check before the write" });
  const ambiguousError = "error" in resolveAmbiguous ? resolveAmbiguous.error : "";
  expect(ambiguousError).toContain("several");
  expect(ambiguousError).toContain("number");
  expect(await tool(h, "code_review_dismiss", { repo: REPO, id: "f1", reason: "noise" }, "owner")).toMatchObject({ error: expect.stringContaining("several") });
  // An explicit number still resolves the PR it names; the repo-only call still sees the repeated id (closed PR 7 counts).
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 8, id: "f1", word: "fixed", reason: "moved the check before the write" })).toEqual({ ok: { resolved: "f1" } });
  expect(await tool(h, "code_review_resolve", { repo: REPO, id: "f1", word: "fixed", reason: "moved the check before the write" })).toMatchObject({ error: expect.stringContaining("several") });
});

test("a repeated answer compares the full normalized reason and recognizes pre-change reply truncation", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await finish(h, t!.markers[0]!.replace("review:", ""), [imp("f1"), imp("f2"), imp("f3")]);
  const resolve = (id: string, word: string, reason: string) => tool(h, "code_review_resolve", { repo: REPO, number: 7, id, word, reason });
  // The full 1500-character reason is stored, so two reasons sharing the first 1499 characters never compare equal.
  const reason = "the check runs before the write".padEnd(1499, "a") + "x";
  const other = "the check runs before the write".padEnd(1499, "a") + "y";
  expect(await resolve("f1", "fixed", reason)).toEqual({ ok: { resolved: "f1" } });
  expect(await rows(h, `select outcome_reason from ${T}.findings where id = 'f1'`)).toEqual([{ outcome_reason: `fixed: ${reason}` }]);
  expect(await resolve("f1", "fixed", other)).toMatchObject({ error: expect.stringContaining("isn't open") });
  expect(await resolve("f1", "fixed", reason)).toEqual({ ok: { resolved: "f1" } });
  // A finding closed by an old review-thread reply stored its reason capped at 1400 before stripping repeated answer words.
  const long = "the retry is bounded by the caller".padEnd(1499, "a") + "x";
  const oldReply = `by design: ${long.slice(0, 1400)}`;
  await h.db.owner.pool.query(`update ${T}.findings set outcome = 'dismissed', outcome_at = now(), outcome_reason = $1, outcome_by = 'reply:dev' where repo = $2 and number = 7 and id = 'f2'`, [oldReply, REPO]);
  expect(await resolve("f2", "by design", long)).toEqual({ ok: { resolved: "f2" } });
  // A tool resolve that repeats its answer word normalizes to the same reply before that old cap.
  await h.db.owner.pool.query(`update ${T}.findings set outcome = 'dismissed', outcome_at = now(), outcome_reason = $1, outcome_by = 'reply:dev' where repo = $2 and number = 7 and id = 'f3'`, [oldReply, REPO]);
  expect(await resolve("f3", "by design", `by design: ${long}`)).toEqual({ ok: { resolved: "f3" } });
  // A finding closed before commit forms were normalized stored the `in` after the answer word.
  const stored = (id: string, reason: string, outcome: string, by = "reply:dev") => h.db.owner.pool.query(
    `update ${T}.findings set outcome = $1, outcome_at = now(), outcome_reason = $2, outcome_by = $3 where repo = $4 and number = 7 and id = $5`,
    [outcome, reason, by, REPO, id],
  );
  await stored("f2", "fixed: in abc1234: moved the check", "fixed");
  expect(await resolve("f2", "fixed", "abc1234: moved the check")).toEqual({ ok: { resolved: "f2" } });
  // The legacy prefix kept whatever spelling and spacing the reply used.
  await stored("f2", "fixed: IN abc1234: moved the check", "fixed");
  expect(await resolve("f2", "fixed", "abc1234: moved the check")).toEqual({ ok: { resolved: "f2" } });
  await stored("f3", "fixed: in   abc1234: moved the check", "fixed");
  expect(await resolve("f3", "fixed", "abc1234: moved the check")).toEqual({ ok: { resolved: "f3" } });
  await stored("f2", "fixed: IN abc1234: moved the check", "fixed", "agent test");
  expect(await resolve("f2", "fixed", "abc1234: moved the check")).toEqual({ ok: { resolved: "f2" } });
  // A current reply capped its normalized reason at 1500 before adding the word; an older reply capped its raw reason at 1400.
  const commit = `abc1234: ${"moved the check".padEnd(1490, "a")}x`;
  const oldCommit = `in ${commit}`;
  await stored("f2", `fixed: ${oldCommit.slice(0, 1500)}`, "fixed");
  expect(await resolve("f2", "fixed", commit)).toEqual({ ok: { resolved: "f2" } });
  await stored("f3", `fixed: ${oldCommit.slice(0, 1400)}`, "fixed");
  expect(await resolve("f3", "fixed", commit)).toEqual({ ok: { resolved: "f3" } });
  // A capped reply may have kept an uppercase or spaced `in` prefix; the cap still counted it.
  await stored("f2", `fixed: ${`IN ${commit}`.slice(0, 1500)}`, "fixed");
  expect(await resolve("f2", "fixed", commit)).toEqual({ ok: { resolved: "f2" } });
  await stored("f3", `fixed: ${`IN   ${commit}`.slice(0, 1400)}`, "fixed");
  expect(await resolve("f3", "fixed", commit)).toEqual({ ok: { resolved: "f3" } });
  // A complete 1500-character tool claim is a different answer from a longer reason that only matches after truncation.
  const whole = `in abc1234: ${"moved the check".padEnd(1480, "a")}x`;
  await stored("f2", `fixed: ${whole}`, "fixed", "agent test");
  expect(await resolve("f2", "fixed", whole)).toEqual({ ok: { resolved: "f2" } });
  expect(await resolve("f2", "fixed", `${whole.slice(3)}abc`)).toMatchObject({ error: expect.stringContaining("isn't open") });
  // Pre-change tool rows preserve the original commit-prefix case and match the exact same resolve.
  const upper = `IN abc1234: ${"moved the check".padEnd(1487, "a")}x`;
  await stored("f2", `fixed: ${upper}`, "fixed", "agent test");
  expect(await resolve("f2", "fixed", upper)).toEqual({ ok: { resolved: "f2" } });
  expect(await resolve("f2", "fixed", upper.slice(3))).toEqual({ ok: { resolved: "f2" } });
  expect(await resolve("f2", "fixed", `${upper.slice(3)}abc`)).toMatchObject({ error: expect.stringContaining("isn't open") });
  // A full tool reason is a different answer from a longer reason that only matches after a reply's 1500-character cap.
  const full = `in abc1234: ${"moved the check".padEnd(1487, "a")}x`;
  await stored("f2", `fixed: ${full}`, "fixed", "agent test");
  expect(await resolve("f2", "fixed", full)).toEqual({ ok: { resolved: "f2" } });
  expect(await resolve("f2", "fixed", `${full.slice(3)}abc`)).toMatchObject({ error: expect.stringContaining("isn't open") });
});

test("bulk off, review still fed", async () => {
  // Code review reads PRs live (the event and the GitHub module's reader), so it needs no bulk-ingested table: it declares no
  // source, and a review is queued with nothing but the delivered event.
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 2, deletions: 0 }]);
  expect(h.host.registry.modules.get("code-review")?.manifest.sources).toBeUndefined();
  expect(await deliver(h, event("pull_request.opened", A))).toHaveLength(1);
});

test("the review gate is an op the merge rule reads", async () => {
  h = await fresh({ code_review: WATCHED });
  const r = (await op(h, "review:gate", { repo: REPO, number: 7, head: A })) as { verdict: string; reasons: { code: string }[] };
  expect(r.verdict).toBe("wait");
  expect(r.reasons[0]?.code).toBe("not_started");
  // A repo outside the watch list has no review coming: the gate passes it (the merge rule treats a missing verdict as a refusal).
  const other = (await op(h, "review:gate", { repo: "acme/other", number: 1, head: A })) as { verdict: string; requires_review: boolean };
  expect(other).toMatchObject({ verdict: "pass", requires_review: false });
});

test("the head's tier comes from the PR's changed files, and a refused read fails the delivery", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: ".github/workflows/ci.yml", additions: 3, deletions: 1 }]);
  await deliver(h, event("pull_request.opened", A));
  // The default rules make a change to .github/ sensitive: the sensitive tier's opening combo (Codex review, Terra) is queued.
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "sensitive" }]);
  expect(await rows(h, `select engine from ${T}.runs`)).toEqual([{ engine: "codex" }]);
});

test("a same-head author-kind change re-reads the tier and retires the old tier's review", async () => {
  const rules = { repos: [{ repo: REPO, by_tier: { trivial: TRIVIAL, standard: STANDARD } }] };
  const entry = entryOf(readConfig(rules), REPO)!;
  h = await fresh({ code_review: rules }, SMALL);
  // An outsider's small change is sensitive under the default rules: its opening review starts.
  expect(await deliver(h, event("pull_request.opened", A, { author_kind: "outside" }))).toHaveLength(1);
  expect(await rows(h, `select tier, tier_head, tier_config from ${T}.prs`)).toEqual([{ tier: "sensitive", tier_head: A, tier_config: `${entry.hash}:outsider` }]);
  // The install's own App wrote the PR: the same head now reads as a member's small change. The work pass the edit asks for
  // skips the sensitive review (its box stopped), so it neither spends nor holds the gate, and starts the trivial tier's own.
  const edited = await deliver(h, event("pull_request.edited", A, { author_kind: "agent" }));
  expect(edited).toHaveLength(1);
  expect(await rows(h, `select tier, tier_head, tier_config from ${T}.prs`)).toEqual([{ tier: "trivial", tier_head: A, tier_config: `${entry.hash}:member` }]);
  expect(await rows(h, `select head, engine, status, why from ${T}.runs order by created_at`)).toEqual([
    { head: A, engine: "codex", status: "skipped", why: "superseded: the tier changed" },
    { head: A, engine: "codex", status: "running", why: null },
  ]);
  // The gate waits on the trivial opening review, never on the retired sensitive one.
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }] });
  const trivial = await startedTrivial(h);
  await finish(h, trivial, []);
  expect((await gate(h, A)).ok.verdict).toBe("pass");
  // A tier stored under the old rules-only key re-reads at its current head on the PR's next pass.
  await h.db.owner.pool.query(`update ${T}.prs set tier_config = '${entry.hash}' where repo = '${REPO}' and number = 7`);
  await h.db.owner.pool.query(`insert into ${T}.due (repo, number) values ('${REPO}', 7) on conflict (repo, number) do update set ready_at = now()`);
  await settle(h);
  expect(await rows(h, `select tier, tier_head, tier_config from ${T}.prs`)).toEqual([{ tier: "trivial", tier_head: A, tier_config: `${entry.hash}:member` }]);
});

test("a failed run of a tier the head no longer has does not hold the gate", async () => {
  const rules = { repos: [{ repo: REPO, by_tier: { trivial: TRIVIAL, standard: STANDARD } }] };
  h = await fresh({ code_review: rules }, SMALL);
  const [open] = await deliver(h, event("pull_request.opened", A, { author_kind: "outside" }));
  const sensitive = open!.markers[0]!.replace("review:", "");
  // It fails, and so does the retry the pass starts at once: the sensitive review waits its backoff and holds the gate.
  const { retry } = await failTwice(h, sensitive, { summary: "the vendor refused the write: 404" });
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "failed" }] });
  // The same head is the App's now: trivial. The failed sensitive review is not a review this tier requires, so it no longer blocks.
  await deliver(h, event("pull_request.edited", A, { author_kind: "agent" }));
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }] });
  // The record of the failed runs stays, and the pass started the trivial opening review; once it posts clean the head passes.
  expect(await rows(h, `select id, engine, status, why from ${T}.runs where id in ('${sensitive}', '${retry}') order by created_at`)).toEqual([
    { id: sensitive, engine: "codex", status: "failed", why: "the review check failed: the vendor refused the write: 404" },
    { id: retry, engine: "codex", status: "failed", why: "the review check failed: the vendor refused the write: 404" },
  ]);
  const trivial = await startedTrivial(h);
  await finish(h, trivial, []);
  expect((await gate(h, A)).ok.verdict).toBe("pass");
});

test("a pass that reclassifies a stale row never overwrites a push that landed while it read files", async () => {
  const rules = { repos: [{ repo: REPO, by_tier: { trivial: TRIVIAL, standard: STANDARD } }] };
  const entry = entryOf(readConfig(rules), REPO)!;
  h = await fresh({ code_review: rules }, SMALL);
  await deliver(h, event("pull_request.opened", A, { author_kind: "outside" }));
  // A key from before the author-kind stamp makes the PR's next pass re-read this row.
  await h.db.owner.pool.query(`update ${T}.prs set tier_config = $1 where repo = $2 and number = 7`, [entry.hash, REPO]);
  await h.db.owner.pool.query(`insert into ${T}.due (repo, number) values ($1, 7) on conflict (repo, number) do update set ready_at = now()`, [REPO]);
  const c = await h.db.owner.pool.connect();
  try {
    await c.query("begin");
    // Hold the stand-in's file read, so the pass has claimed the PR at head A but not yet written its tier. The tick writes the
    // stale head's pending status first; its continuation pass does the file read.
    await c.query("lock table mod_github.answers in access exclusive mode");
    const running = (async () => { await tick(h); await settle(h); })();
    await until("the pass's file read to wait on the lock", async () => (await c.query(
      "select 1 from pg_locks l join pg_class t on t.oid = l.relation join pg_namespace n on n.oid = t.relnamespace where n.nspname = 'mod_github' and t.relname = 'answers' and not l.granted limit 1",
    )).rowCount === 1 || undefined, 10_000);
    // The push event classifies head B meanwhile: the pass's claim holds the PR's row, so the push waits for it and lands after.
    const push = h.db.owner.pool.query(`update ${T}.prs set head = $1, tier_head = $1, tier_config = $2, tier = 'standard' where repo = $3 and number = 7`, [B, `${entry.hash}:member`, REPO]);
    await c.query("commit");
    await running;
    await push;
  } finally {
    c.release();
  }
  expect(await rows(h, `select head, tier_head, tier_config from ${T}.prs`)).toEqual([{ head: B, tier_head: B, tier_config: `${entry.hash}:member` }]);
});

test("a review that withheld important findings did not finish, and the gate waits on it", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  const run = t!.markers[0]!.replace("review:", "");
  await finishCheck(h, run, { findings: [], withheld: { important: 1, nit: 0, pre_existing: 0 } });
  // The run failed (nothing is posted), so the head waits on the review run again at once, never passing on it.
  expect(await rows(h, `select status from ${T}.runs where id = '${run}'`)).toEqual([{ status: "failed" }]);
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }] });
  expect(await rows(h, `select kind from ${T}.runs where id <> '${run}'`)).toEqual([{ kind: "command" }]);
});

test("a check receipt signed with another key is refused: the run fails, records no finding and never passes the head", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  const run = t!.markers[0]!.replace("review:", "");
  await finishCheck(h, run, { findings: [imp("f1")] }, { forged: true });
  expect(await rows(h, `select status, why, posted from ${T}.runs where id = '${run}'`)).toEqual([{ status: "failed", why: expect.stringContaining("the review's receipt is refused"), posted: null }]);
  expect(await rows(h, `select 1 from ${T}.findings`)).toEqual([]);
  expect((await gate(h, A)).ok.verdict).toBe("wait");
});

test("a review whose recipe was replaced while it ran is still recorded", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  const run = t!.markers[0]!.replace("review:", "");
  const check = (await rows(h, `select check_id from ${T}.runs where id = '${run}'`))[0]?.check_id;
  // The check was launched with a recipe that is no longer the installed one: the receipt binds the one it launched with.
  await h.db.owner.pool.query(`update ${T}.runs set check_hash = 'an-older-recipe' where id = '${run}'`);
  await h.core.store.pool.query("update core.sandboxes set spec = jsonb_set(spec, '{recipe,hash}', '\"an-older-recipe\"') where id = $1", [check]);
  await finishCheck(h, run, { findings: [] });
  expect(await rows(h, `select status from ${T}.runs where id = '${run}'`)).toEqual([{ status: "done" }]);
});

test("a closed finding stays closed when a later review names it again; the owner's dismissal turns the head's status to success", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  const run = t!.markers[0]!.replace("review:", "");
  await finishCheck(h, run, { findings: [imp("f1"), imp("f2")] });
  const posted = [...(await postOutcome(h, run)), ...(await settle(h))] as { tool?: string; args?: { state?: string } }[];
  expect(posted.filter((e) => e.tool === "github_commit_status").at(-1)?.args?.state).toBe("failure");
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "by design", reason: "the caller retries it" })).toEqual({ ok: { resolved: "f1" } });
  const [push] = await deliver(h, event("pull_request.synchronize", B));
  await finish(h, push!.markers[0]!.replace("review:", ""), [imp("f1")]);
  expect(await rows(h, `select id, outcome from ${T}.findings order by id`)).toEqual([{ id: "f1", outcome: "dismissed" }, { id: "f2", outcome: null }]);
  // The owner's dismissal of the last open finding once changed the verdict but left the old status on GitHub.
  expect(await tool(h, "code_review_dismiss", { repo: REPO, number: 7, id: "f2", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "f2" } });
  await drain(h);
  expect(await rows(h, `select args->>'state' as state, state as sent from core.writes where tool = 'github_commit_status' and args->>'sha' = '${B}' and args->>'context' = 'aidenhq/review' order by created_at desc limit 1`)).toEqual([{ state: "success", sent: "delivered" }]);
});

test("a fork PR carrying the AidenHQ footer is still an outsider's, and a refused post the kernel logs fails the head's status", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, forks: "auto" }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  // Own means the instance's own login; the footer is text anyone can paste.
  await deliver(h, event("pull_request.opened", A, { fork: true, author_kind: "agent" }));
  expect(await rows(h, `select own, tier from ${T}.prs`)).toEqual([{ own: false, tier: "sensitive" }]);
  const [run] = await rows(h, `select id from ${T}.runs`);
  await finishCheck(h, run.id, { findings: [] });
  // GitHub's refusal reaches the module the kernel's way, and the status the pass then files is written by the kernel.
  await postOutcomeLogged(h, run.id, "refused", "GitHub refused the review");
  expect(await rows(h, `select posted, why from ${T}.runs where id = '${run.id}'`)).toEqual([{ posted: "refused", why: "GitHub refused the review" }]);
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "not_posted" }] });
  expect(await rows(h, `select args->>'state' as state, state as sent from core.writes where tool = 'github_commit_status' and args->>'sha' = '${A}' and args->>'context' = 'aidenhq/review' order by created_at desc limit 1`)).toEqual([{ state: "failure", sent: "delivered" }]);
});

test("a review that left part of the change unread passes the head, said as partial coverage", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  const run = t!.markers[0]!.replace("review:", "");
  await finishCheck(h, run, { findings: [], coverage: { reviewed: [], excluded: [], incomplete: "src/a.ts was not read" } });
  // The pass after the post sets the head's status.
  const filed = [...(await postOutcome(h, run)), ...(await settle(h))] as { tool?: string; args?: { state?: string; description?: string } }[];
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "pass" });
  const status = filed.filter((e) => e.tool === "github_commit_status").at(-1)?.args;
  expect(status?.state).toBe("success");
  expect(status?.description).toContain("partial");
});

test("each review's post carries the findings it reported, even ones a later review filed again", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const opened = (await deliver(h, event("pull_request.opened", A))).map((e) => e.markers[0]!.replace("review:", ""));
  await finish(h, opened[0]!, [imp("f1")]);
  const pushed = (await deliver(h, event("pull_request.synchronize", B))).map((e) => e.markers[0]!.replace("review:", ""));
  await finishCheck(h, pushed[0]!, { findings: [imp("f1"), imp("f2")] });
  const ids = async (run: string) => ((await tool(h!, "code_review_findings", { repo: REPO, number: 7, run })) as { ok: { findings: { id: string }[] } }).ok.findings.map((f) => f.id);
  expect(await ids(opened[0]!)).toEqual(["f1"]);
  expect(await ids(pushed[0]!)).toEqual(["f1", "f2"]);
});

test("a review diffs against the PR's base branch as it stands when the check is laid, never a base an old event carried", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliver(h, event("pull_request.opened", A));
  // The check names the base branch: the kernel reads its tip from the code host when it lays the check (merge_base).
  expect((await h.core.store.pool.query("select spec->'spec'->>'base' as base from core.sandboxes where kind = 'check'")).rows).toEqual([{ base: "main" }]);
});

test("a line comment GitHub can't place falls into a follow-up comment; the review and the run's post stand", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5, patch: "@@ -1,3 +1,4 @@\n a\n+b\n c\n d" }]);
  const run = (await deliver(h, event("pull_request.opened", A)))[0]!.markers[0]!.replace("review:", "");
  const filed = (await finishCheck(h, run, { findings: [imp("f1", { place: "line" }), imp("f2", { line: 99 })] })) as { tool?: string; ref?: string; args: Record<string, unknown> }[];
  // The review is the body alone; each finding the run placed on the diff is its own line comment call.
  const review = filed.find((e) => e.tool === "github_pr_review")!;
  expect(review.args.comments).toBeUndefined();
  expect(review.args.body).toContain("bug f2");
  const lines = filed.filter((e) => e.tool === "github_pr_line_comment");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ ref: `${run}:line:f1`, args: { repo: REPO, number: 7, commit_id: A, path: "src/a.ts", line: 3 } });
  const outcome = async (ref: string, tool: string, o: string, why?: string) => callsOf((await op(h!, "subscriber:code-review.on_post_outcome", { events: [{ position: String(nextPos()), kind: "call.outcome", body: { ref, connection: "github", tool, outcome: o, ...(why ? { why } : {}) } }] })) as { kind?: string; tool?: string; ref?: string; args?: { body: string } }[]);
  const unplaced = 'the vendor refused the write: 422 {"message":"Validation Failed","errors":[{"resource":"PullRequestReviewComment","field":"line"}]}';
  // The review's own outcome (its ref names the send) settles the run, whatever happens to its line comments.
  expect(review).toMatchObject({ ref: `${run}@1` });
  expect((await outcome(`${run}@1`, "github_pr_review", "delivered")).filter((e) => e.tool !== "github_commit_status")).toEqual([]);
  expect(await rows(h, `select posted from ${T}.runs where id = '${run}'`)).toEqual([{ posted: "posted" }]);
  const late = (await outcome(`${run}:line:f1`, "github_pr_line_comment", "failed", unplaced)).filter((e) => e.tool === "github_issue_comment");
  expect(late).toHaveLength(1);
  expect(late[0]).toMatchObject({ ref: `${run}:late:f1`, args: { repo: REPO, number: 7 } });
  expect(late[0]!.args!.body).toContain("bug f1");
  expect(await rows(h, `select posted from ${T}.runs where id = '${run}'`)).toEqual([{ posted: "posted" }]);
  // A comment that was delivered, or whose delivery is unknown (it may be on the PR), is never repeated; the follow-up's own outcome is not a post.
  expect(await outcome(`${run}:line:f1`, "github_pr_line_comment", "delivered")).toEqual([]);
  expect(await outcome(`${run}:line:f1`, "github_pr_line_comment", "unknown")).toEqual([]);
  expect(await outcome(`${run}:late:f1`, "github_issue_comment", "failed", "403")).toEqual([]);
});

test("a run's detail carries its review, findings with outcomes and the open PR's gate", async () => {
  h = await fresh({ code_review: WATCHED });
  const [queued] = (await deliver(h, event("pull_request.opened", A))).filter((e) => "run" in e) as unknown as { run: string }[];
  const run = queued?.run ?? (await rows(h, `select id from ${T}.runs`))[0]?.id;
  await finish(h, run, [imp("f1"), { ...imp("f2"), severity: "nit" }]);
  await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "disputed", reason: "src/a.ts:3 reads it as a number" });
  const d = (await tool(h, "code_review_run_detail", { id: run })) as { ok: { run: { id: string; status: string; posted: string }; findings: { id: string; severity: string; outcome: string | null }[]; gate: { verdict: string; head: string; open: unknown[] } | null } };
  expect(d.ok.run).toMatchObject({ id: run, status: "done", posted: "posted" });
  expect(d.ok.findings.map((f) => [f.id, f.severity, f.outcome])).toEqual([["f1", "important", "dismissed"], ["f2", "nit", null]]);
  expect(d.ok.gate).toMatchObject({ head: A, open: [] });
  expect(await tool(h, "code_review_run_detail", { id: "cr-000000000000" })).toMatchObject({ error: expect.stringContaining("no review") });
  expect(await tool(h, "code_review_run_detail", { id: "nope" })).toMatchObject({ error: expect.stringContaining("run id") });
});

test("a run stores its review whole: run detail returns it with its cost and coverage", async () => {
  h = await fresh({ code_review: WATCHED });
  const [queued] = (await deliver(h, event("pull_request.opened", A))).filter((e) => "run" in e) as unknown as { run: string }[];
  const run = queued?.run ?? (await rows(h, `select id from ${T}.runs`))[0]?.id;
  await finishCheck(h, run, { findings: [imp("f1")], coverage: { reviewed: ["src/a.ts"], excluded: ["bun.lock (lockfile)"], incomplete: null }, cost_usd: 0.42, withheld: { important: 0, nit: 0, pre_existing: 0 }, stale_guidance: [] });
  await postOutcome(h, run);
  // The default reply carries a summary (cost, coverage gaps, withheld), the findings and the gate; the stored review itself reads a page at a time.
  const d = (await tool(h, "code_review_run_detail", { id: run })) as { ok: { run: { review?: unknown }; review: { cost_usd: number; coverage: { incomplete: string | null; excluded: string[] }; stored_chars: number }; findings: unknown[] } };
  // Its cost is the kernel ledger's (none here), never the figure the box wrote.
  expect(d.ok.review).toMatchObject({ cost_usd: 0, coverage: { incomplete: null, excluded: ["bun.lock (lockfile)"] } });
  expect(d.ok.run.review).toBeUndefined();
  expect(d.ok.findings).toHaveLength(1);
  const paged = (await tool(h, "code_review_run_detail", { id: run, review_from: 0 })) as { ok: { review: { text: string; total: number; next_from: number | null } } };
  expect(JSON.parse(paged.ok.review.text)).toMatchObject({ cost_usd: 0, coverage: { reviewed: ["src/a.ts"] } });
  expect(paged.ok.review.next_from).toBeNull();
});

test("a review's cost is what its check's model calls cost in the kernel's ledger", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [first] = await deliver(h, event("pull_request.opened", A));
  const run = first!.markers[0]!.replace("review:", "");
  const check = (await rows(h, `select check_id from ${T}.runs where id = '${run}'`))[0]?.check_id;
  const box = (await h.core.store.pool.query("select workspace_id, envelope from core.sandboxes where id = $1", [check])).rows[0];
  await h.core.store.pool.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, parent_id) values ($1, 'call-1', 'model', 'settled', 0.42, $2)", [box.workspace_id, box.envelope]);
  await finish(h, run, []);
  const d = (await tool(h, "code_review_run_detail", { id: run })) as { ok: { run: { cost_usd?: number } } };
  expect(d.ok.run.cost_usd).toBe(0.42);
});
