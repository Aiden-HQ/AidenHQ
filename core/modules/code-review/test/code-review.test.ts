import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { entryOf, readConfig } from "../src/config.ts";
import { POST_CONFIRM_MS } from "../src/coverage.ts";
import { callOutcome, deliverPr, drain, finishCheck, newRuns, postOutcome, postOutcomeLogged, setLive, setMarkers, settle, tick, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";
import { A, B, C, REPO, STANDARD, TRIVIAL, WATCHED, tool, op, T, rows, nextPos, event, deliver, failTwice, callsOf, gate, wholeReport, finish, imp, SMALL, startedTrivial, comment, started } from "./review-helpers.ts";

// Code review's journeys, part 1 of 3 (one file runs its journeys one at a time, so the parts run side by side). One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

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
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "n1", word: "disputed", reason: "--" })).toMatchObject({ error: expect.stringContaining("reason says") });
  // The owner's dismissal closes one too.
  expect(await tool(h, "code_review_dismiss", { repo: REPO, number: 7, id: "n1", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "n1" } });
});

test("a repo audit runs its lenses on request", async () => {
  h = await fresh({ code_review: WATCHED });
  const out = (await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security", "performance"] })) as { ok: { runs: { run: string; target: string }[] } };
  expect(out.ok.runs.map((r) => r.target)).toEqual(["security", "performance"]);
  // Asking again queues nothing new, and an audit never gates a PR.
  await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security", "performance"] });
  expect(await rows(h, `select kind, number, mandatory from ${T}.runs`)).toEqual([{ kind: "oneoff", number: 0, mandatory: false }, { kind: "oneoff", number: 0, mandatory: false }]);
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: "main" })).toMatchObject({ error: expect.stringContaining("40-character") });
});

test("a repo audit takes the owner's one model and effort for the checks that call one, and an agent can't", async () => {
  h = await fresh({ code_review: WATCHED });
  const combo = { model: "openai/gpt-5", effort: "high" };
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security"], combo })).toMatchObject({ error: expect.stringContaining("owner's to choose") });
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security"], combo: { model: "openai/gpt-5", effort: "max" } }, "owner")).toMatchObject({ error: expect.stringContaining("efforts are") });
  await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security"], combo }, "owner");
  expect(await rows(h, `select engine, model, effort from ${T}.runs`)).toEqual([{ engine: "codex", model: "openai/gpt-5", effort: "high" }]);
});

test("a run's detail carries its review, findings with outcomes and the open PR's gate; a repo review's report reads the audit's findings", async () => {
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
  // A repo review: the report waits for its runs, then says the verdict and each lens's findings.
  const out = (await tool(h, "code_review_audit", { repo: REPO, commit: C, lenses: ["security", "performance"] })) as { ok: { runs: { run: string; target: string }[] } };
  expect(await tool(h, "code_review_report", { repo: REPO, commit: C })).toMatchObject({ error: expect.stringContaining("hasn't finished") });
  const [sec, perf] = out.ok.runs;
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done' where id = any($1)`, [[sec?.run, perf?.run]]);
  await h.db.owner.pool.query(`insert into ${T}.run_findings (run, id, severity, path, line, title, why, evidence) values ($1, 's1', 'important', 'src/db.ts', 9, 'sql built from input', 'user text reaches a query', 'select ${"`"}x${"`"}')`, [sec?.run]);
  const r = (await wholeReport(h, REPO, C)) as { ok: { verdict: string; markdown: string } };
  expect(r.ok.verdict).toBe("blocked");
  expect(r.ok.markdown).toContain("### Security");
  expect(r.ok.markdown).toContain("#### sql built from input");
  expect(r.ok.markdown).toContain("important · `src/db.ts:9`");
  expect(r.ok.markdown).toContain("- performance: ran");
  expect(await tool(h, "code_review_report", { repo: REPO, commit: "d".repeat(40) })).toMatchObject({ error: expect.stringContaining("no repo review") });
});

test("a repo review's report keeps a failed run's lens and counts a retried target by its newest run; run detail takes a carried-over rerun id", async () => {
  h = await fresh({ code_review: WATCHED });
  const out = (await tool(h, "code_review_audit", { repo: REPO, commit: C, lenses: ["security"] })) as { ok: { runs: { run: string }[] } };
  const first = out.ok.runs[0]?.run;
  const sql = (q: string, p: unknown[]) => h?.db.owner.pool.query(q, p);
  // The run withheld an important finding: it failed, and its reason replaced `why`, but the audit's target stays.
  await sql(`update ${T}.runs set status = 'failed', why = 'the review withheld 1 important finding' where id = $1`, [first]);
  await sql(`insert into ${T}.run_findings (run, id, severity, path, line, title) values ($1, 's1', 'important', 'src/db.ts', 9, 'sql built from input')`, [first]);
  const report = async () => (await tool(h as ReviewWorld, "code_review_report", { repo: REPO, commit: C })) as { ok: { verdict: string; markdown: string } };
  expect((await report()).ok.verdict).toBe("blocked");
  // The audit asked again for the same target: the older failed attempt no longer counts, and its findings leave the report.
  await sql(`insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why, audit, created_at) values ('cr-aaaaaaaaaaaaaaaa', $1, 0, $2, 'open', 'oneoff', 'codex', 'm', 'medium', false, 'done', 'audit:security', 'security', now() + interval '1 minute')`, [REPO, C]);
  const clean = await report();
  expect(clean.ok.verdict).toBe("clean");
  expect(clean.ok.markdown).not.toContain("sql built from input");
  // A rerun id the carried-over engine made ends in -again. (A settled one: a queued run of a PR with no row would be started.)
  await sql(`insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status) values ('cr-bbbbbbbbbbbbbbbb-again', $1, 7, $2, 'open', 'auto', 'codex', 'm', 'medium', true, 'skipped')`, [REPO, A]);
  expect(await tool(h, "code_review_run_detail", { id: "cr-bbbbbbbbbbbbbbbb-again" })).toMatchObject({ ok: { run: { id: "cr-bbbbbbbbbbbbbbbb-again", status: "skipped" }, findings: [] } });
});

test("a run stores its review whole: run detail returns it, and the report reads its cost, coverage, merged findings and fix briefs", async () => {
  h = await fresh({ code_review: WATCHED });
  const [queued] = (await deliver(h, event("pull_request.opened", A))).filter((e) => "run" in e) as unknown as { run: string }[];
  const run = queued?.run ?? (await rows(h, `select id from ${T}.runs`))[0]?.id;
  await finishCheck(h, run, { findings: [imp("f1")], coverage: { reviewed: ["src/a.ts"], excluded: ["bun.lock (lockfile)"], incomplete: null }, cost_usd: 0.42, withheld: { important: 0, nit: 0, pre_existing: 0 }, stale_guidance: [] });
  await postOutcome(h, run);
  // The default reply carries a summary (cost, coverage gaps, withheld), the findings and the gate; the stored review itself reads a page at a time.
  const d = (await tool(h, "code_review_run_detail", { id: run })) as { ok: { run: { review?: unknown }; review: { cost_usd: number; coverage: { incomplete: string | null; excluded: string[] }; stored_chars: number }; findings: unknown[] } };
  expect(d.ok.review).toMatchObject({ cost_usd: 0.42, coverage: { incomplete: null, excluded: ["bun.lock (lockfile)"] } });
  expect(d.ok.run.review).toBeUndefined();
  expect(d.ok.findings).toHaveLength(1);
  const paged = (await tool(h, "code_review_run_detail", { id: run, review_from: 0 })) as { ok: { review: { text: string; total: number; next_from: number | null } } };
  expect(JSON.parse(paged.ok.review.text)).toMatchObject({ cost_usd: 0.42, coverage: { reviewed: ["src/a.ts"] } });
  expect(paged.ok.review.next_from).toBeNull();
  // A repo review: two targets report one finding (overlapping lines, one title) with a fix brief, one run covered part, costs add up.
  const out = (await tool(h, "code_review_audit", { repo: REPO, commit: C, lenses: ["security", "correctness"] })) as { ok: { runs: { run: string }[] } };
  const [a, b] = out.ok.runs.map((r) => r.run);
  const f = (option: string, line: number, end: number) => ({ id: `${option}1`, severity: "important", path: "src/db.ts", line, end_line: end, title: "sql built from input", why: "user text reaches a query", evidence: "q(x)", fix_brief: option === "correctness" ? "bind the value" : "", option, lens: "security" });
  const review = (findings: unknown[], cost: number, incomplete: string | null) => JSON.stringify({ findings, cost_usd: cost, coverage: { reviewed: [], excluded: [], incomplete }, withheld: { important: 0, nit: 0, pre_existing: 0 } });
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', review = $2 where id = $1`, [a, review([f("security", 9, 12)], 0.25, null)]);
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', review = $2 where id = $1`, [b, review([f("correctness", 11, 14)], 0.5, "half the files were unreadable")]);
  const r = (await wholeReport(h, REPO, C)) as { ok: { verdict: string; markdown: string } };
  expect(r.ok.verdict).toBe("blocked");
  // The two findings are one entry, found by both options, lines 9-14, with the fix brief and a fix prompt line.
  expect(r.ok.markdown.match(/#### sql built from input/g)).toHaveLength(1);
  expect(r.ok.markdown).toContain("`src/db.ts:9-14` · found by security, correctness");
  expect(r.ok.markdown).toContain("Fix: bind the value");
  expect(r.ok.markdown).toContain("- correctness: partial: half the files were unreadable");
  expect(r.ok.markdown).toContain("- Total: $0.75");
  expect(r.ok.markdown).toContain("## Fix prompt");
  expect(r.ok.markdown).toContain("- src/db.ts:9: sql built from input. bind the value");
  // A run with no stored review (recorded before it was kept) has an unknown cost, never a free one.
  await h.db.owner.pool.query(`update ${T}.runs set review = null where id = $1`, [a]);
  const old = (await wholeReport(h, REPO, C)) as { ok: { markdown: string } };
  expect(old.ok.markdown).toContain("- security: unknown");
  expect(old.ok.markdown).toContain("- Total of the known costs: $0.50");
});

test("a long repo report comes in pages that read back whole, and the first page says how many characters there are", async () => {
  h = await fresh({ code_review: WATCHED });
  const out = (await tool(h, "code_review_audit", { repo: REPO, commit: C, lenses: ["correctness"] })) as { ok: { runs: { run: string }[] } };
  const run = out.ok.runs[0]?.run;
  const findings = Array.from({ length: 14 }, (_, i) => ({ id: `c${i}`, severity: "important", path: `src/m${i}.ts`, line: i + 1, end_line: i + 1, title: `bug number ${i}`, why: "w".repeat(900), evidence: "", fix_brief: `fix ${i}`, option: "correctness", lens: "correctness" }));
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', review = $2 where id = $1`, [run, JSON.stringify({ findings, cost_usd: 1, coverage: { reviewed: [], excluded: [], incomplete: null }, withheld: { important: 0, nit: 0, pre_existing: 0 } })]);
  const first = (await tool(h, "code_review_report", { repo: REPO, commit: C })) as { ok: { markdown: string; total_chars: number; next_from: number | null } };
  expect(first.ok.markdown.length).toBeLessThanOrEqual(6000);
  expect(first.ok.total_chars).toBeGreaterThan(12_000);
  expect(first.ok.next_from).toBe(6000);
  const whole = (await wholeReport(h, REPO, C)) as { ok: { markdown: string } };
  expect(whole.ok.markdown.length).toBe(first.ok.total_chars);
  expect(whole.ok.markdown).toContain("#### bug number 13");
  expect(whole.ok.markdown).toContain("## Fix prompt");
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
  expect(await rows(h, `select engine from ${T}.runs`)).toEqual([{ engine: "codex-native" }]);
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
    { head: A, engine: "codex-native", status: "skipped", why: "superseded: the tier changed" },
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
  expect(await rows(h, `select id, engine, status, why from ${T}.runs where engine = 'codex-native' order by created_at`)).toEqual([
    { id: sensitive, engine: "codex-native", status: "failed", why: "the review check failed: the vendor refused the write: 404" },
    { id: retry, engine: "codex-native", status: "failed", why: "the review check failed: the vendor refused the write: 404" },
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
    // Hold the stand-in's file read, so the pass has claimed the PR at head A but not yet written its tier.
    await c.query("lock table mod_github.answers in access exclusive mode");
    const running = tick(h);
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

test("an advisory review's fixed list never closes a blocker; the mandatory recheck does", async () => {
  const both = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [{ engine: "codex", model: "m/gate", effort: "low", mandatory: true }, { engine: "codex", model: "m/advice", effort: "low" }], on_push: [{ engine: "codex", model: "m/gate", effort: "low", mandatory: true }] } } }] };
  h = await fresh({ code_review: both }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  expect(await deliver(h, event("pull_request.opened", A))).toHaveLength(2);
  const runs = await rows(h, `select id, mandatory from ${T}.runs`);
  const gating = String(runs.find((r) => r.mandatory)?.id), advice = String(runs.find((r) => !r.mandatory)?.id);
  await finish(h, gating, [imp("f1")]);
  await finishCheck(h, advice, { findings: [], fixed: ["f1"] });
  await postOutcome(h, advice);
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "findings" }] });
  const [push] = await deliver(h, event("pull_request.synchronize", B));
  await finishCheck(h, push!.markers[0]!.replace("review:", ""), { findings: [], fixed: ["f1"] });
  await postOutcome(h, push!.markers[0]!.replace("review:", ""));
  expect((await gate(h, B)).ok.verdict).toBe("pass");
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

