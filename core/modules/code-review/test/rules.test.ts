import { expect, test } from "bun:test";
import { readConfig, PRESETS } from "../src/config.ts";
import { answerOf, wordOf } from "../src/findings.ts";
import { statusOf, UNCONFIRMED, verdict, type Facts, type Run } from "../src/rubric.ts";
import { causeBody } from "../src/status.ts";

const HEAD = "a".repeat(40);
const entry = readConfig({ repos: [{ repo: "acme/app" }] }).repos[0]!;
const run = (over: Partial<Run> = {}): Run => ({ id: "cr-test", engine: "codex", model: "~deepseek/deepseek-flash-latest", effort: "medium", moment: "open", head: HEAD, status: "done", posted: "posted", why: null, created: 1, ...over });
const facts = (over: Partial<Facts> = {}): Facts => ({ watched: true, seen: HEAD, head: HEAD, tier: { name: "standard", cfg: entry.tiers.standard }, rounds: 0, runs: [run()], open: [], ...over });
const codes = (f: Facts) => verdict(f).reasons.map((r) => r.code);

test("the rubric passes once the mandatory reviewers are done and no important finding is open", () => {
  expect(verdict(facts())).toMatchObject({ verdict: "pass", requires_review: true, tier: "standard" });
  expect(codes(facts({ open: [{ id: "f", title: "bug", path: "a.ts", line: 1 }] }))).toEqual(["findings"]);
});

test("the rubric waits for what cannot pass yet, each with its reason", () => {
  // A repo nobody watches has no review coming: it passes. While the setting has errors it may be a dropped entry: it waits.
  expect(verdict(facts({ watched: false }))).toMatchObject({ verdict: "pass", requires_review: false });
  expect(codes(facts({ watched: false, configErrors: ["repos[0]: repo is owner/name"] }))).toEqual(["config"]);
  expect(codes(facts({ seen: undefined }))).toEqual(["not_started"]);
  expect(codes(facts({ seen: "b".repeat(40) }))).toEqual(["moved"]);
  expect(codes(facts({ tier: undefined }))).toEqual(["not_started"]);
  expect(codes(facts({ runs: [run({ status: "running", posted: null })] }))).toEqual(["running"]);
  expect(codes(facts({ runs: [run({ status: "queued", posted: null, why: "spend cap reached: the install's daily limit" })] }))).toEqual(["spend_limit"]);
  expect(codes(facts({ runs: [run({ posted: "pending" })] }))).toEqual(["running"]);
  expect(codes(facts({ runs: [run({ posted: "refused", why: "GitHub said no" })] }))).toEqual(["not_posted"]);
  expect(codes(facts({ runs: [run({ status: "failed", posted: null, why: "no finder finished" })] }))).toEqual(["failed"]);
  expect(codes(facts({ runs: [run({ status: "skipped", posted: null, why: "too big" })] }))).toEqual(["not_reviewed"]);
  expect(codes(facts({ runs: [] }))).toEqual(["not_started"]);
});

test("a tier no combo gates asks for no review, only what an earlier mandatory run left open", () => {
  const skip = { name: "skip" as const, cfg: entry.tiers.skip };
  expect(verdict(facts({ tier: skip, runs: [] }))).toMatchObject({ verdict: "pass", requires_review: false });
  expect(codes(facts({ tier: skip, runs: [], open: [{ id: "f", title: "bug", path: "a.ts", line: 1 }] }))).toEqual(["findings"]);
});

test("a push review is waited on only once a push queued it, and rounds used up leave the opening review standing", () => {
  const sensitive = { name: "sensitive" as const, cfg: entry.tiers.sensitive };
  const B = "b".repeat(40);
  const opener = run({ engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "medium" });
  // Moved to B with rounds left: B waits on its own review.
  expect(codes(facts({ tier: sensitive, head: B, seen: B, runs: [opener] }))).toEqual(["not_started"]);
  const push = run({ head: B, moment: "push", engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "low", status: "running", posted: null });
  expect(codes(facts({ tier: sensitive, head: B, seen: B, runs: [opener, push] }))).toEqual(["running"]);
  // Rounds used up: the opening review stands for B.
  const spent = facts({ tier: { name: "standard", cfg: { ...entry.tiers.standard, push_rounds: 1 } }, head: B, seen: B, rounds: 1, runs: [run()] });
  expect(verdict(spent).verdict).toBe("pass");
});

test("the settings parser lists every problem and drops the repo that has one", () => {
  const c = readConfig({ repos: [{ repo: "acme/ok", preset: "thorough" }, { repo: "bad", preset: "x" }, { repo: "acme/dup" }, { repo: "acme/dup" }, { repo: "acme/c", by_tier: { skip: { on_open: [] } } }, { repo: "acme/d", by_tier: { standard: { on_push: [{ engine: "codex", model: "m/x", effort: "low", mandatory: true }], on_open: [{ engine: "codex", model: "m/x", effort: "low" }] } } }] });
  expect(c.repos.map((r) => r.repo)).toEqual(["acme/ok"]);
  expect(c.errors).toEqual([
    "repos[1]: repo is owner/name",
    "repos[2]: acme/dup is listed more than once",
    "repos[3]: acme/dup is listed more than once",
    "repos[4]: by_tier.skip runs no review: point the rules at another tier instead",
    "repos[5]: by_tier.standard: a mandatory on_push combo needs a mandatory on_open one",
  ]);
  expect(c.repos[0]?.tiers.sensitive).toEqual(PRESETS.thorough.sensitive);
  expect(readConfig(undefined)).toEqual({ repos: [], errors: [], fleet: "", named: [] });
  expect(readConfig({ repos: "acme/x" }).errors).toEqual(["settings.code_review.repos is a list of { repo: owner/name, … }"]);
});

test("an answer needs a word and a reason that says something", () => {
  expect(answerOf("Fixed: moved the check")).toEqual({ word: "fixed", reason: "moved the check" });
  expect(answerOf("won’t fix - old code path")).toEqual({ word: "won't fix", reason: "old code path" });
  expect(answerOf("by design, the caller retries")).toEqual({ word: "by design", reason: "the caller retries" });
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
  expect(of(facts({ runs: [run({ status: "running", posted: null })] }))).toEqual({ state: "pending", description: "code review is running" });
  // Nothing is known about an unwatched repo, a head the module has not seen, a moved head or a tier still being read.
  expect(of(facts({ watched: false, configErrors: ["x"] }))).toBeUndefined();
  expect(of(facts({ seen: undefined }))).toBeUndefined();
  expect(of(facts({ seen: "b".repeat(40) }))).toBeUndefined();
  expect(of(facts({ tier: undefined }))).toBeUndefined();
});

test("a review of an earlier head still unposted holds the head the PR moved on to", () => {
  const B = "b".repeat(40);
  const C = "c".repeat(40);
  const earlier = run({ head: B, moment: "push", engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "low", status: "done", posted: "pending" });
  const standing = { name: "standard" as const, cfg: { ...entry.tiers.standard, push_rounds: 1 } };
  const waiting = verdict(facts({ tier: standing, head: C, seen: C, rounds: 1, runs: [run(), earlier] }));
  expect(waiting.reasons).toEqual([{ code: "running", text: `the mandatory review of ${B.slice(0, 7)} is being posted to GitHub`, unblock: "it resumes by itself once the post lands" }]);
  expect(verdict(facts({ tier: standing, head: C, seen: C, rounds: 1, runs: [run(), { ...earlier, posted: "posted" }] })).verdict).toBe("pass");
  // A push review whose post may have landed keeps C gated until C has an attempt of its own, so its findings cannot drop.
  const lost = { ...earlier, posted: "refused" as const, why: UNCONFIRMED };
  expect(codes(facts({ tier: standing, head: C, seen: C, rounds: 1, runs: [run(), lost] }))).toEqual(["not_posted"]);
  const atC = run({ head: C, moment: "push", engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "low", status: "queued", posted: null, created: 2 });
  expect(codes(facts({ tier: standing, head: C, seen: C, rounds: 1, runs: [run(), lost, atC] }))).toEqual(["running"]);
  // A combo the tier no longer names cannot hold the head forever: the reviewer that replaced it stands.
  const retired = { ...lost, engine: "codex" as const, model: "m/retired", effort: "medium" };
  expect(verdict(facts({ tier: standing, head: C, seen: C, rounds: 1, runs: [run(), retired] })).verdict).toBe("pass");
});

test("the newest attempt of a reviewer combo at a head decides, not an older opening run", () => {
  const combo = { engine: "codex" as const, model: "~deepseek/deepseek-flash-latest", effort: "medium", mandatory: true };
  const tier = { name: "standard" as const, cfg: { on_open: [combo], on_push: [combo], push_rounds: 1 } };
  const failed = run({ id: "cr-failed", status: "failed", posted: null, why: "no finder finished", created: 1 });
  const clean = run({ id: "cr-clean", moment: "push", status: "done", posted: "posted", created: 2 });
  // Rounds used up: the opening run would stand; the newer posted attempt at the head decides it instead.
  expect(verdict(facts({ tier, rounds: 1, runs: [failed, clean] }))).toMatchObject({ verdict: "pass", open_important: 0 });
  // The newest attempt still running: wait, never the older attempt's failure.
  const running = run({ id: "cr-running", moment: "push", status: "running", posted: null, created: 3 });
  expect(codes(facts({ tier, rounds: 1, runs: [failed, clean, running] }))).toEqual(["running"]);
  // The newest attempt failed: the existing failure reason, and its own cause.
  const newest = run({ id: "cr-newest", moment: "push", status: "failed", posted: null, why: "the provider timed out", created: 4 });
  expect(codes(facts({ tier, rounds: 1, runs: [failed, clean, newest] }))).toEqual(["failed"]);
  expect(verdict(facts({ tier, rounds: 1, runs: [failed, clean, newest] })).causes?.[0]).toMatchObject({ run: "cr-newest", label: "codex · ~deepseek/deepseek-flash-latest · medium" });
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
  expect(verdict(facts({ runs: [run({ id: "cr-skip", status: "skipped", posted: null, why: "draft" })] })).causes).toBeUndefined();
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

test("two attempts of one combo created in the same transaction keep the gate closed", () => {
  const cleanRun = run({ id: "cr-tie-clean", status: "done", posted: "posted", created: 5 });
  const failedRun = run({ id: "cr-tie-failed", status: "failed", posted: null, why: "no finder finished", created: 5 });
  expect(codes(facts({ runs: [cleanRun, failedRun] }))).toContain("failed");
  expect(codes(facts({ runs: [failedRun, cleanRun] }))).toContain("failed");
});

test("a kept opening review still posting holds a head a same-combo push posted clean", () => {
  const combo = { engine: "codex" as const, model: "~deepseek/deepseek-flash-latest", effort: "medium", mandatory: true };
  const tier = { name: "standard" as const, cfg: { on_open: [combo], on_push: [combo], push_rounds: 1 } };
  const opening = run({ id: "cr-open", moment: "open", head: "b".repeat(40), status: "done", posted: "pending", created: 1 });
  const pushed = run({ id: "cr-push", moment: "push", head: "c".repeat(40), status: "done", posted: "posted", created: 2 });
  expect(codes(facts({ tier, head: "c".repeat(40), seen: "c".repeat(40), rounds: 1, runs: [opening, pushed] }))).toEqual(["running"]);
});

test("an opening review refused at an earlier head is missing, never replaced by an older posted one", () => {
  const A = "1".repeat(40), B = "2".repeat(40);
  // Push rounds used up, so the opening review stands for the head: the newest one was never seen.
  const standing = { rounds: 1 };
  expect(codes(facts({ ...standing, runs: [run({ head: A, created: 1 }), run({ head: B, posted: "refused", why: "moved", created: 2 })] }))).toEqual(["not_started"]);
  // Refused at this head, it says so: it runs again by itself.
  expect(codes(facts({ ...standing, runs: [run({ head: A, created: 1 }), run({ posted: "refused", why: "moved", created: 2 })] }))).toEqual(["not_posted"]);
});

test("a failed run of a combo the tier no longer names blocks nothing; a failed run of a named combo still does", () => {
  const retired = run({ engine: "codex-native", model: "openai/gpt-6.2-sol", effort: "medium", status: "failed", posted: null, why: "no finder finished" });
  expect(verdict(facts({ runs: [run(), retired] })).verdict).toBe("pass");
  expect(codes(facts({ runs: [run(), { ...retired, engine: "codex", model: "~deepseek/deepseek-flash-latest", created: 2 }] }))).toEqual(["failed"]);
});

test("a retired model's failed push review keeps the head waiting until a run the tier names replaces it", () => {
  const A = "a".repeat(40), B = "b".repeat(40);
  // The push round is spent, so the opening review at A stands for B: the retired push failure must not pass B unseen.
  const spent = { name: "standard" as const, cfg: { ...entry.tiers.standard, push_rounds: 1 } };
  const opener = run({ head: A });
  const retired = run({ head: B, moment: "push", engine: "codex-native", model: "openai/gpt-6.2-sol", effort: "low", status: "failed", posted: null, why: "no finder finished", created: 2 });
  expect(codes(facts({ tier: spent, head: B, seen: B, rounds: 1, runs: [opener, retired] }))).toEqual(["failed"]);
  // Once a run the tier names tries the same moment at B, the retired failure is history.
  const replacement = run({ head: B, moment: "push", engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "low", status: "running", posted: null, created: 3 });
  expect(codes(facts({ tier: spent, head: B, seen: B, rounds: 1, runs: [opener, retired, replacement] }))).toEqual(["running"]);
  // A tier that no longer takes push reviews has no replacement to queue: the retired failure blocks nothing.
  const openOnly = { name: "standard" as const, cfg: { ...entry.tiers.standard, on_push: [], push_rounds: 0 } };
  expect(codes(facts({ tier: openOnly, head: B, seen: B, rounds: 0, runs: [opener, retired] }))).toEqual([]);
  // A tier with two mandatory push reviewers: the second one's run at B is no replacement for the one that retired.
  const one = run({ head: B, moment: "push", engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "low" });
  const two = { name: "standard" as const, cfg: { ...spent.cfg, on_push: [...spent.cfg.on_push, { ...spent.cfg.on_push[0]!, effort: "high" }] } };
  expect(codes(facts({ tier: two, head: B, seen: B, rounds: 1, runs: [opener, retired, one] }))).toEqual(["failed"]);
  expect(codes(facts({ tier: two, head: B, seen: B, rounds: 1, runs: [opener, retired, one, { ...one, effort: "high", created: 4 }] }))).toEqual([]);
  // A retired combo's newer failed retry never resurrects its older refused attempt once the replacement has run.
  const refused = run({ head: B, moment: "push", engine: "codex-native", model: "openai/gpt-6.2-sol", effort: "low", status: "done", posted: "refused", why: "moved", created: 1 });
  const retried = run({ head: B, moment: "push", engine: "codex-native", model: "openai/gpt-6.2-sol", effort: "low", status: "failed", posted: null, why: "no finder finished", created: 2 });
  const terra = run({ head: B, moment: "push", engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "low" });
  expect(codes(facts({ tier: spent, head: B, seen: B, rounds: 1, runs: [opener, refused, retried, terra] }))).toEqual([]);
  expect(codes(facts({ tier: spent, head: B, seen: B, rounds: 1, runs: [opener, refused, terra] }))).toEqual([]);
});
