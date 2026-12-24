import { expect, test } from "bun:test";
import { canonicalSetting, readConfig, PRESETS, type Combo } from "../src/config.ts";
import { need } from "../src/coverage.ts";
import { answerOf, wordOf } from "../src/findings.ts";
import { statusOf, verdict, type Facts, type Run } from "../src/rubric.ts";
import { causeBody } from "../src/status.ts";

const HEAD = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
// These tests are about the rubric, not the default preset: they pin the standard tier to explicit reviewers (the `run` and `terra` fixtures below).
const STANDARD = {
  on_open: [{ engine: "codex", model: "~deepseek/deepseek-flash-latest", effort: "medium", mandatory: true }],
  on_push: [{ engine: "claude-code", model: "~openai/gpt-terra-latest", effort: "low", mandatory: true }],
  push_rounds: 1,
};
const entry = readConfig({ repos: [{ repo: "acme/app", by_tier: { standard: STANDARD } }] }).repos[0]!;
const run = (over: Partial<Run> = {}): Run => ({ id: "cr-test", kind: "auto", engine: "codex", model: "~deepseek/deepseek-flash-latest", effort: "medium", moment: "open", head: HEAD, status: "done", posted: "posted", why: null, created: 1, ended: 1, ...over });
const terra = (over: Partial<Run> = {}): Run => run({ engine: "claude-code", model: "~openai/gpt-terra-latest", effort: "low", moment: "push", ...over });
const facts = (over: Partial<Facts> = {}): Facts => ({ watched: true, seen: HEAD, head: HEAD, tier: { name: "standard", cfg: entry.tiers.standard }, runs: [run()], open: [], ...over });
const codes = (f: Facts) => verdict(f).reasons.map((r) => r.code);
const at = (h: string, over: Partial<Facts> = {}) => facts({ head: h, seen: h, ...over });

test("the rubric passes once the mandatory reviewers are done and no important finding is open", () => {
  expect(verdict(facts())).toMatchObject({ verdict: "pass", requires_review: true, tier: "standard" });
  expect(codes(facts({ open: [{ id: "f", title: "bug", path: "a.ts", line: 1 }] }))).toEqual(["findings"]);
});

test("the rubric waits for what cannot pass yet, each with its reason", () => {
  // A repo nobody watches has no review coming: it passes. While the setting has errors it may be a dropped entry: it waits.
  expect(verdict(facts({ watched: false }))).toMatchObject({ verdict: "pass", requires_review: false });
  expect(codes(facts({ watched: false, configErrors: ["repos[0]: repo is owner/name, for example acme/api"] }))).toEqual(["config"]);
  expect(codes(facts({ seen: undefined }))).toEqual(["not_started"]);
  expect(codes(facts({ seen: B }))).toEqual(["moved"]);
  expect(codes(facts({ tier: undefined }))).toEqual(["not_started"]);
  expect(codes(facts({ runs: [run({ status: "running", posted: null })] }))).toEqual(["running"]);
  expect(codes(facts({ runs: [run({ status: "queued", posted: null, why: "spend cap reached: the install's daily limit" })] }))).toEqual(["spend_limit"]);
  expect(codes(facts({ runs: [run({ posted: "pending" })] }))).toEqual(["posting"]);
  expect(codes(facts({ runs: [run({ posted: "refused", why: "GitHub said no" })] }))).toEqual(["not_posted"]);
  expect(codes(facts({ runs: [run({ status: "failed", posted: null, why: "no finder finished" })] }))).toEqual(["failed"]);
  // A skipped attempt is no attempt: the review is owed again.
  expect(codes(facts({ runs: [run({ status: "skipped", posted: null, why: "the PR was closed" })] }))).toEqual(["not_started"]);
  expect(codes(facts({ runs: [] }))).toEqual(["not_started"]);
});

test("a draft and a manual fork say what they wait for, never that a review is running", () => {
  expect(statusOf(verdict(facts({ runs: [], waits: "draft" })))).toEqual({ state: "pending", description: "a draft: code review starts when it's marked ready" });
  expect(verdict(facts({ runs: [], waits: "fork" })).reasons[0]).toMatchObject({ code: "fork", unblock: expect.stringContaining("aiden review") });
  // Asked for, a fork's review is waited on like any other.
  expect(codes(facts({ runs: [run({ kind: "command", status: "running", posted: null })], waits: "fork" }))).toEqual(["running"]);
});

test("a tier no combo gates asks for no review, only what an earlier mandatory run left open", () => {
  const skip = { name: "skip" as const, cfg: entry.tiers.skip };
  expect(verdict(facts({ tier: skip, runs: [] }))).toMatchObject({ verdict: "pass", requires_review: false });
  expect(codes(facts({ tier: skip, runs: [], open: [{ id: "f", title: "bug", path: "a.ts", line: 1 }] }))).toEqual(["findings"]);
});

test("a pushed head owes its push review until its rounds are used up, and then says the earlier reviews stand", () => {
  // standard: 1 push round. B is the first push: it owes the push review.
  expect(codes(at(B, { runs: [run()] }))).toEqual(["not_started"]);
  expect(codes(at(B, { runs: [run(), terra({ head: B, status: "running", posted: null })] }))).toEqual(["running"]);
  // The round is used once B's push review posted: C stands on the earlier reviews, and its status says so.
  const v = verdict(at(C, { runs: [run(), terra({ head: B, created: 2 })] }));
  expect(v).toMatchObject({ verdict: "pass", standing: { rounds: 1, of: 1 }, reviewed_head: B });
  // What was last reviewed is what the merge rule holds a later change against: never an advisory, unposted or other-base run.
  const D = "d".repeat(40);
  const unseen = [terra({ head: D, mandatory: false, created: 3 }), terra({ head: D, posted: "refused", why: "moved", created: 3 }), terra({ head: `${D}@main`, otherBase: true, created: 3 })];
  expect(verdict(at(C, { runs: [run(), terra({ head: B, created: 2 }), ...unseen] })).reviewed_head).toBe(B);
  expect(verdict(at(B, { runs: [run(), terra({ head: B, created: 2 })] })).reviewed_head).toBe(B);
  expect(statusOf(v)?.description).toBe("code review passed: push reviews used (1 of 1), earlier reviews stand");
  // A push review that never posted spent no round (its findings were never shown).
  expect(codes(at(C, { runs: [run(), terra({ head: B, posted: "refused", why: "moved", created: 2 })] }))).toEqual(["not_started"]);
});

test("a push round is spent by a batch that ended posted, under whatever setting it ran", () => {
  const sol = (over: Partial<Run> = {}) => terra({ engine: "claude-code", model: "~openai/gpt-sol-latest", ...over });
  // A batch a newer head cut short spends no round, even with one of its reviewers posted.
  const two = { ...entry.tiers.standard, on_push: [...entry.tiers.standard.on_push, { ...entry.tiers.standard.on_push[0]!, model: "~openai/gpt-sol-latest" }] };
  const cut = [run(), terra({ head: B, created: 2 }), sol({ head: B, status: "skipped", posted: null, why: "superseded: a newer head is being reviewed", created: 2 })];
  expect(need(two, cut, C, true).rounds).toBe(0);
  // A reviewer the tier no longer names still spent the round it posted: a settings change never gives rounds back.
  expect(need(entry.tiers.standard, [run(), sol({ head: B, created: 2 })], C, true).rounds).toBe(1);
  // A skipped run of a reviewer the tier no longer names is not part of its batch.
  expect(need(entry.tiers.standard, [run(), terra({ head: B, created: 2 }), sol({ head: B, status: "skipped", posted: null, why: "superseded: a newer push", created: 2 })], C, true).rounds).toBe(1);
});

test("an advisory opening review never stands for a combo the tier now makes mandatory", () => {
  // The standard tier's opening combo is mandatory; an advisory run of it at an earlier head leaves the PR owing it.
  expect(need(entry.tiers.standard, [run({ head: B, mandatory: false })], HEAD, true)).toMatchObject({ moment: "open", slots: [{ state: "missing" }] });
  expect(need(entry.tiers.standard, [run({ head: B })], HEAD, true).moment).toBe("push");
});

test("one head gets one review: a PR lacking its opening review gets it at the new head, not a push review", () => {
  const n = need(entry.tiers.standard, [run({ status: "failed", posted: null })], B, true);
  expect(n).toMatchObject({ moment: "open", slots: [{ moment: "open", state: "missing" }] });
  // An opening review queued at the head keeps the head at its opening, whatever state it reaches.
  const queued = need(entry.tiers.standard, [run({ head: B, status: "queued", posted: null })], B, true);
  expect(queued).toMatchObject({ moment: "open", slots: [{ state: "running" }] });
  expect(need(entry.tiers.standard, [run({ head: B, status: "failed", posted: null })], B, true)).toMatchObject({ moment: "open", slots: [{ state: "failed", failures: 1 }] });
});

test("an older head's sent post holds the new head until it settles; a refused or unsent one holds nothing", () => {
  const sent = terra({ head: B, posted: "pending", claimed: true, created: 2 });
  expect(codes(at(C, { runs: [run(), terra({ head: B, created: 2 }), { ...sent, id: "x", head: "d".repeat(40) }] }))).toEqual(["posting"]);
  expect(codes(at(C, { runs: [run(), terra({ head: B, created: 2 }), { ...sent, id: "x", head: "d".repeat(40), claimed: false }] }))).toEqual([]);
  expect(codes(at(C, { runs: [run(), terra({ head: B, created: 2 }), { ...sent, id: "x", head: "d".repeat(40), posted: "refused" }] }))).toEqual([]);
});

test("the newest attempt of a reviewer at the head decides; failures since the last good one count for the backoff", () => {
  const failed = run({ id: "cr-failed", status: "failed", posted: null, why: "no finder finished", created: 1 });
  const clean = run({ id: "cr-clean", created: 2 });
  expect(verdict(facts({ runs: [failed, clean] }))).toMatchObject({ verdict: "pass", open_important: 0 });
  const running = run({ id: "cr-running", status: "running", posted: null, created: 3 });
  expect(codes(facts({ runs: [failed, clean, running] }))).toEqual(["running"]);
  const newest = run({ id: "cr-newest", status: "failed", posted: null, why: "the provider timed out", created: 4 });
  expect(verdict(facts({ runs: [failed, clean, newest] })).causes?.[0]).toMatchObject({ run: "cr-newest", label: "codex · ~deepseek/deepseek-flash-latest · medium" });
  expect(need(entry.tiers.standard, [failed, clean, newest, { ...newest, id: "n2", created: 5 }], HEAD, true).slots[0]?.failures).toBe(2);
});

test("a reviewer the tier no longer names holds nothing; the one it names is owed instead", () => {
  const retired = terra({ head: B, model: "openai/gpt-6.2-sol", status: "failed", posted: null, why: "no finder finished", created: 2 });
  // B has a push attempt of its own, so it owes the push review the tier names now.
  expect(codes(at(B, { runs: [run(), retired] }))).toEqual(["not_started"]);
  expect(verdict(at(B, { runs: [run(), retired, terra({ head: B, created: 3 })] })).verdict).toBe("pass");
  // A tier that no longer takes push reviews: the opening review stands.
  const openOnly = { name: "standard" as const, cfg: { ...entry.tiers.standard, on_push: [], push_rounds: 0 } };
  expect(codes(at(B, { tier: openOnly, runs: [run(), retired] }))).toEqual([]);
});

test("a repo with no preset reviews with Luna or Terra on open and Haiku on pushes, all mandatory", () => {
  const tiers = readConfig({ repos: [{ repo: "acme/plain" }] }).repos[0]!.tiers;
  const luna: Combo = { engine: "codex", model: "~openai/gpt-luna-latest", effort: "medium", mandatory: true };
  const terraOpen: Combo = { engine: "codex", model: "~openai/gpt-terra-latest", effort: "medium", mandatory: true };
  const haiku: Combo = { engine: "claude-code", model: "anthropic/claude-haiku-5.5", effort: "low", mandatory: true };
  expect(tiers.trivial).toEqual({ on_open: [luna], on_push: [], push_rounds: 0 });
  expect(tiers.standard).toEqual({ on_open: [terraOpen], on_push: [haiku], push_rounds: 1 });
  expect(tiers.sensitive).toEqual({ on_open: [terraOpen], on_push: [haiku], push_rounds: 2 });
});

test("the settings parser lists every problem and drops the repo that has one", () => {
  const c = readConfig({ repos: [{ repo: "acme/ok", preset: "thorough" }, { repo: "bad", preset: "x" }, { repo: "acme/dup" }, { repo: "acme/dup" }, { repo: "acme/c", by_tier: { skip: { on_open: [] } } }, { repo: "acme/d", by_tier: { standard: { on_push: [{ engine: "codex", model: "m/x", effort: "low", mandatory: true }], on_open: [{ engine: "codex", model: "m/x", effort: "low" }] } } }] });
  expect(c.repos.map((r) => r.repo)).toEqual(["acme/ok"]);
  expect(c.errors).toEqual([
    "repos[1]: repo is owner/name, for example acme/api",
    "repos[2]: acme/dup is listed more than once",
    "repos[3]: acme/dup is listed more than once",
    "repos[4]: by_tier.skip runs no review: point the rules at another tier instead",
    "repos[5]: by_tier.standard: a mandatory on_push combo needs a mandatory on_open one",
  ]);
  expect(c.repos[0]?.tiers.sensitive).toEqual(PRESETS.thorough.sensitive);
  expect(readConfig(undefined)).toEqual({ repos: [], errors: [], fleet: "", named: [], notices: [] });
  expect(readConfig({ repos: "acme/x" }).errors).toEqual(["settings.code_review.repos is a list of { repo: owner/name, … }"]);
});

test("an answer needs a word and a reason that says something", () => {
  expect(answerOf("Fixed: moved the check")).toEqual({ word: "fixed", reason: "moved the check" });
  expect(answerOf("won’t fix - old code path")).toEqual({ word: "won't fix", reason: "old code path" });
  expect(answerOf("by design: the caller retries")).toEqual({ word: "by design", reason: "the caller retries" });
  expect(answerOf("fixed — moved the check")).toEqual({ word: "fixed", reason: "moved the check" });
  expect(answerOf("fixed in abc1234: moved the check")).toEqual({ word: "fixed", reason: "in abc1234: moved the check" });
  // Prose that only opens with the word is no answer: the word needs its colon, a spaced dash or the commit form.
  expect(answerOf("by design, the caller retries")).toBeUndefined();
  expect(answerOf("Fixed-width fields are still truncated.")).toBeUndefined();
  expect(answerOf("Fixed. The fields are still truncated")).toBeUndefined();
  expect(answerOf("fixed in the next PR: maybe")).toBeUndefined();
  expect(answerOf("fixed in abc1234:")).toBeUndefined();
  expect(answerOf("fixed in abc1234: --")).toBeUndefined();
  expect(answerOf("fixed")).toBeUndefined();
  expect(answerOf("fixed: --")).toBeUndefined();
  expect(answerOf("looks fixed to me")).toBeUndefined();
  expect(answerOf("<!-- aidenhq-review --> fixed: our own post")).toBeUndefined();
  expect(wordOf("WONT FIX")).toBe("won't fix");
});

test("the commit status says pass, what is open, what cannot run, or that a review is to come", () => {
  const of = (f: Facts) => statusOf(verdict(f));
  expect(of(facts())).toEqual({ state: "success", description: "code review passed" });
  expect(of(facts({ tier: { name: "skip", cfg: entry.tiers.skip }, runs: [] }))).toEqual({ state: "success", description: "code review not required for this change" });
  expect(of(facts({ open: [{ id: "f", title: "bug", path: "a.ts", line: 1 }, { id: "g", title: "bug", path: "a.ts", line: 2 }] }))).toEqual({ state: "failure", description: "2 important findings open" });
  expect(of(facts({ runs: [run({ status: "failed", posted: null, why: "no finder finished" })] }))).toMatchObject({ state: "failure", description: expect.stringContaining("failed (no finder finished)") });
  expect(of(facts({ runs: [run({ status: "running", posted: null })] }))).toEqual({ state: "pending", description: `the opening review by codex · ~deepseek/deepseek-flash-latest of ${HEAD.slice(0, 7)} is running` });
  // Nothing is known about an unwatched repo, a head the module has not seen, a moved head or a tier still being read.
  expect(of(facts({ watched: false, configErrors: ["x"] }))).toBeUndefined();
  expect(of(facts({ seen: undefined }))).toBeUndefined();
  expect(of(facts({ seen: "b".repeat(40) }))).toBeUndefined();
  expect(of(facts({ tier: undefined }))).toBeUndefined();
});

test("a failed run's whole cause is readable in the PR output, past the 140-char status", () => {
  const why = "the review check failed: code-review failed (exit 1): no finder finished; the provider timed out after three attempts, then the diff could not be read because the base commit was missing";
  const f = facts({ runs: [run({ id: "cr-long", status: "failed", posted: null, why })] });
  const cause = verdict(f).causes?.[0];
  expect(cause).toEqual({ run: "cr-long", label: "codex · ~deepseek/deepseek-flash-latest · medium", head: HEAD, why });
  const body = causeBody(cause!);
  expect(body).toContain(why);
  expect(body.length).toBeGreaterThan(140);
  expect(body).toContain("cr-long");
  // The status keeps its short description.
  expect(statusOf(verdict(f))!.description.length).toBeLessThanOrEqual(140);
});

test("only a failed run posts a whole-cause comment, not a skipped, refused or spend-limited one", () => {
  expect(verdict(facts({ runs: [run({ id: "cr-refused", status: "done", posted: "refused", why: "GitHub refused the review" })] })).causes).toBeUndefined();
  expect(verdict(facts({ runs: [run({ id: "cr-cap", status: "running", posted: null, why: "install spend limit reached" })] })).causes).toBeUndefined();
  expect(verdict(facts({ runs: [run({ id: "cr-failed", status: "failed", posted: null, why: "no finder finished" })] })).causes).toHaveLength(1);
});

test("a failed run's cause is posted whole past 500 characters", () => {
  const action = "the actionable reason: the provider key expired, so every finder was refused";
  const why = `the review check failed: ${"the diff could not be read; ".repeat(30)}${action}`;
  expect(why.length).toBeGreaterThan(500);
  const cause = verdict(facts({ runs: [run({ id: "cr-past-500", status: "failed", posted: null, why })] })).causes?.[0];
  const body = causeBody(cause!);
  expect(body).toContain(action);
  expect(body).toContain("this is its whole cause");
});


test("a file naming the renamed engine codex-native reads as codex, with one notice, and the tier still reviews", () => {
  const old = { engine: "codex-native", model: "m/x", effort: "medium", mandatory: true };
  const c = readConfig({ repos: [{ repo: "acme/old", by_tier: { standard: { on_open: [old], on_push: [old] } } }] });
  expect(c.errors).toEqual([]);
  expect(c.repos[0]!.tiers.standard.on_open[0]!.engine).toBe("codex");
  expect(c.repos[0]!.tiers.standard.on_push[0]!.engine).toBe("codex");
  expect(c.notices).toHaveLength(1);
  expect(readConfig({ repos: [{ repo: "acme/new" }] }).notices).toEqual([]);
});

test("canonicalSetting renames the old engine in by_tier combos only, so a save and the editor see codex", () => {
  const old = { engine: "codex-native", model: "m/x", effort: "low" };
  const doc = { repos: [{ repo: "acme/a", by_tier: { trivial: { on_open: [old] } } }], metadata: { engine: "codex-native" } };
  const r = canonicalSetting(doc);
  expect(r.renamed).toBe(true);
  expect(r.value).toEqual({ ...doc, repos: [{ repo: "acme/a", by_tier: { trivial: { on_open: [{ ...old, engine: "codex" }] } } }] });
  expect(readConfig({ repos: [{ repo: "acme/a" }], metadata: { engine: "codex-native" } }).notices).toEqual([]);
});
