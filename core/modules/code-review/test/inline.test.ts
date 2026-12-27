// Findings on the pull request's diff: each is posted where the review run placed it (its line, its file, or the body),
// whatever the size of the PR, and answering one, in any form, resolves its thread.
import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { callOutcome, deliverPr, finishCheck, newRuns, postOutcome, setMarkers, settle, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const A = "a".repeat(40);
const REPO = "acme/inline";
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };
const T = '"mod_code_review"';
const rows = async (x: HostWorld, sql: string, args: unknown[] = []) => (await x.db.owner.pool.query(sql, args)).rows;

let pos = 30_000_000;
const event = (kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 9, ...data }, ...extra } });
const opened = event("pull_request.opened", { head: A, base: "e".repeat(40), base_ref: "main", author: "dev", author_kind: "owner", draft: false, fork: false });
/** The effects every pass stored for refs starting with `prefix`. */
const storedCalls = async (x: HostWorld, prefix: string) =>
  (await rows(x, `select e from ${T}.deliveries, jsonb_array_elements(effects) e where e->>'ref' like $1`, [`${prefix}%`])).map((r) => r.e as { tool: string; ref: string; args: Record<string, unknown> });
const imp = (id: string, path: string, line: number, place?: "line" | "file") => ({ id, severity: "important", path, line, title: `bug ${id}`, why: "Failure scenario: it breaks.", evidence: "e", ...(place ? { place } : {}) });
/** Opens PR 9 and returns its opening review once started. */
async function started(x: HostWorld): Promise<string> {
  await deliverPr(x, [opened]);
  expect(await rows(x, `select 1 from ${T}.runs where repo = $1 and check_id is not null`, [REPO])).toHaveLength(1);
  await newRuns(x);
  return String((await rows(x, `select id from ${T}.runs where repo = $1`, [REPO]))[0]?.id);
}
/** Opens PR 9 and finishes its opening review with `findings`, the review posted. */
async function reviewed(x: HostWorld, findings: object[]): Promise<string> {
  const run = await started(x);
  await finishCheck(x, run, { findings });
  await postOutcome(x, run);
  return run;
}

test("on a PR of 45 large files every finding the run placed gets its comment, on its line or its file, with no read of the file list", async () => {
  // Each file's patch is far past what the agent-facing file read carries whole: the post never depends on it.
  const files = Array.from({ length: 45 }, (_, i) => ({ filename: `src/f${i}.ts`, additions: 900, deletions: 100, patch: `@@ -1,1 +1,900 @@\n${"+x\n".repeat(900)}`, patch_clipped: true }));
  h = await fresh({ code_review: WATCHED }, files);
  const findings = [...Array.from({ length: 8 }, (_, i) => imp(`l${i}`, `src/f${i * 5}.ts`, 40 + i, "line")), imp("w1", "src/f44.ts", 2000, "file"), imp("b1", "src/elsewhere.ts", 3)];
  const run = await started(h);
  // The head's classification read the file list; the post reads it no more.
  const before = (await rows(h, "select count(*)::int as n from mod_github.reads where tool = 'github_pr_files'"))[0]?.n;
  await finishCheck(h, run, { findings });
  await postOutcome(h, run);
  const comments = await storedCalls(h, `${run}:line:`);
  expect(comments).toHaveLength(9);
  expect(comments.filter((c) => c.args.line !== undefined).map((c) => c.args.path).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `src/f${i * 5}.ts`).sort());
  const file = comments.find((c) => c.ref === `${run}:line:w1`)?.args;
  expect(file?.path).toBe("src/f44.ts");
  // A file comment names the line it is about, and says how to answer.
  expect(String(file?.body)).toContain("`src/f44.ts:2000`");
  expect(String(file?.body)).toContain("Reply here to answer");
  expect(comments.find((c) => c.ref === `${run}:line:w1`)?.args.line).toBeUndefined();
  // Only the finding in no file the PR changes is explained in the body.
  const body = String((await storedCalls(h, `${run}@`))[0]?.args.body);
  expect(body).toContain("fixed: b1 what changed");
  expect(body).not.toContain("fixed: l0 what changed");
  expect((await rows(h, "select count(*)::int as n from mod_github.reads where tool = 'github_pr_files'"))[0]?.n).toBe(before);
});

test("a no-line important finding is stored and posted in the review body, fails the merge gate until answered or dismissed, and creates no comment", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5, patch: "@@ -1,1 +1,21 @@\n a\n+b\n c\n d" }]);
  const run = await started(h);
  const noPath = { ...imp("n1", "", 0), title: "Nowhere bug", why: "Failure scenario: the call fails." };
  const pathOnly = { ...imp("n2", "src/a.ts", 0), title: "Missing line bug", why: "Failure scenario: the line is unknown." };
  await finishCheck(h, run, { findings: [noPath, pathOnly] });
  expect(await rows(h, `select id, severity, path, line, place from ${T}.run_findings order by id`)).toEqual([
    { id: "n1", severity: "important", path: "", line: 0, place: null },
    { id: "n2", severity: "important", path: "src/a.ts", line: 0, place: null },
  ]);
  const posted = [...(await postOutcome(h, run)), ...(await settle(h))] as { tool?: string; args?: { state?: string; body?: string; comments?: unknown[] } }[];
  expect(posted.filter((e) => e.tool === "github_commit_status").at(-1)?.args?.state).toBe("failure");
  expect(await storedCalls(h, `${run}:line:`)).toEqual([]);
  const review = (await storedCalls(h, `${run}@`))[0]!;
  expect(review.args.comments).toBeUndefined();
  const body = String(review.args.body);
  expect(body).toContain("2 important");
  expect(body).toContain("Nowhere bug");
  expect(body).toContain("Missing line bug");
  expect(body).toContain("| 🔴 | Nowhere bug | `no line` |");
  expect(body).toContain("| 🔴 | Missing line bug | `a.ts (no line)` |");
  expect(body).toContain("fixed: n1 what changed");
  expect(body).toContain("fixed: n2 what changed");
  expect(body).not.toContain("a.ts:0");
  expect(body).not.toContain("src/a.ts:0");
  expect(body).not.toContain("files#diff-");
  const gate = async () => h.host.workers.invoke("code-review", "tool:code_review.code_review_gate", { repo: REPO, number: 9, head: A }, 20_000, { bound: { connection: "code_review", account: "default" } });
  expect(await gate()).toMatchObject({ ok: true, value: expect.objectContaining({ verdict: "wait", open_important: 2 }) });
  // A top-level answer in the documented PR-comment form closes one no-line finding.
  await deliverPr(h, [event("issue_comment.created", { pr: true, author_kind: "outside" }, { author: "dev", text: "fixed: n1 guarded the call" })]);
  expect(await rows(h, `select id, outcome from ${T}.findings order by id`)).toEqual([{ id: "n1", outcome: "fixed" }, { id: "n2", outcome: null }]);
  expect(await gate()).toMatchObject({ ok: true, value: expect.objectContaining({ verdict: "wait", open_important: 1 }) });
  // The owner's dismissal releases the last one and the head's status turns green.
  const dismissed = await h.host.workers.invoke("code-review", "tool:code_review.code_review_dismiss", { repo: REPO, number: 9, id: "n2", reason: "noise" }, 20_000, { bound: { connection: "code_review", account: "default" } });
  expect(dismissed).toMatchObject({ ok: true, value: { dismissed: "n2" } });
  const after = (await settle(h)) as { tool?: string; args?: { state?: string } }[];
  expect(after.filter((e) => e.tool === "github_commit_status").at(-1)?.args?.state).toBe("success");
  expect(await gate()).toMatchObject({ ok: true, value: expect.objectContaining({ verdict: "pass", open_important: 0 }) });
});

test("an answer resolves its finding's thread, whether given in the thread, in a PR comment or through code_review_resolve", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = await started(h);
  // The PR's threads as GitHub has them: each finding's comment, this install's own, the thread's first.
  const first = (f: string) => `<!-- aidenhq-review-run: ${run} -->\n<!-- aidenhq-finding: ${f} -->\nbug`;
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{threads}', $1::jsonb)", [JSON.stringify({ threads: [{ comment: 501, finding: "f1", first: first("f1") }] })]);
  await setMarkers(h, { comments: [{ run, finding: "f1", comment: 501 }, { run, finding: "f2", comment: 502 }, { run, finding: "f3", comment: 503 }] });
  await finishCheck(h, run, { findings: [imp("f1", "src/a.ts", 3, "line"), imp("f2", "src/a.ts", 4, "line"), imp("f3", "src/a.ts", 5, "line")] });
  await postOutcome(h, run);
  // In the thread, from the PR's author; in a PR comment, naming the id; through the tool, as an agent.
  await deliverPr(h, [event("pull_request_review_comment.created", { in_reply_to: 501, author_kind: "outside" }, { author: "dev", text: "fixed: guarded the null" })]);
  await deliverPr(h, [event("issue_comment.created", { pr: true, author_kind: "outside" }, { author: "dev", text: "by design: f2 the caller retries it" })]);
  const tool = await h.host.workers.invoke("code-review", "tool:code_review.code_review_resolve", { repo: REPO, number: 9, id: "f3", word: "fixed", reason: "added the bound in the next commit" }, 20_000, { bound: { connection: "code_review", account: "default" } });
  expect(tool).toMatchObject({ ok: true, value: { resolved: "f3" } });
  expect(await rows(h, `select id, outcome from ${T}.findings order by id`)).toEqual([{ id: "f1", outcome: "fixed" }, { id: "f2", outcome: "dismissed" }, { id: "f3", outcome: "fixed" }]);
  await workPass(h);
  const resolves = await storedCalls(h, `thread:${REPO}#9:`);
  expect(resolves.map((c) => ({ tool: c.tool, comment: c.args.comment })).sort((p, q) => Number(p.comment) - Number(q.comment))).toEqual([501, 502, 503].map((comment) => ({ tool: "github_pr_thread_resolve", comment })));
  // A resolve that failed is queued again after its backoff; one GitHub refused (already resolved) is done.
  const outcome = (ref: string, o: "failed" | "refused", why: string) => callOutcome(h, { ref, connection: "github", tool: "github_pr_thread_resolve", outcome: o, why });
  await outcome(`thread:${REPO}#9:f1:501`, "failed", "GitHub 502");
  await outcome(`thread:${REPO}#9:f2:502`, "refused", "the thread of comment 502 is already resolved");
  // A resolve stays queued until GitHub's word on it: the failed one backs off with its try counted, the refused one settles
  // its own thread (the finding is not done until every thread it started is), and the one still unheard waits to be re-sent.
  expect(await rows(h, `select finding, tries, settled, ready_at > now() as later from ${T}.thread_due order by finding`)).toEqual([
    { finding: "f1", tries: 1, settled: [], later: true },
    { finding: "f2", tries: 0, settled: [502], later: true },
    { finding: "f3", tries: 0, settled: [], later: true },
  ]);
});

test("review-thread answers then the same code_review_resolve are idempotent no-ops, keeping the thread resolve and verdict", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = await started(h);
  const first = (f: string) => `<!-- aidenhq-review-run: ${run} -->\n<!-- aidenhq-finding: ${f} -->\nbug`;
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{threads}', $1::jsonb)", [JSON.stringify({ threads: [{ comment: 501, finding: "f1", first: first("f1") }, { comment: 502, finding: "f2", first: first("f2") }] })]);
  await setMarkers(h, { comments: [{ run, finding: "f1", comment: 501 }, { run, finding: "f2", comment: 502 }] });
  await finishCheck(h, run, { findings: [imp("f1", "src/a.ts", 3, "line"), imp("f2", "src/a.ts", 4, "line")] });
  await postOutcome(h, run);
  // The review-thread replies close the findings and queue their thread resolves and the head's success verdict.
  await deliverPr(h, [event("pull_request_review_comment.created", { in_reply_to: 501, author_kind: "outside" }, { author: "dev", text: "by design: the retry is bounded by the caller" })]);
  await deliverPr(h, [event("pull_request_review_comment.created", { in_reply_to: 502, author_kind: "outside" }, { author: "dev", text: "fixed in abc1234: moved the check" })]);
  const findings = () => rows(h, `select id, outcome, outcome_at, outcome_reason, outcome_by from ${T}.findings order by id`);
  const thread = () => rows(h, `select finding, tries, settled, queued_at, ready_at from ${T}.thread_due order by finding`);
  const verdicts = async () => (await rows(h, `select e from ${T}.deliveries, jsonb_array_elements(effects) e where e->>'tool' = 'github_commit_status' and e->>'ref' = $1`, [`status:${REPO}#9`])).map((r) => r.e);
  const rest = async () => ({
    status: await rows(h, `select head, state from ${T}.status_set where repo = $1 and number = 9`, [REPO]),
    due: await rows(h, `select 1 from ${T}.due where repo = $1 and number = 9`, [REPO]),
    owed: await rows(h, `select 1 from ${T}.owed_status where repo = $1 and number = 9`, [REPO]),
    events: await rows(h, "select 1 from events.log where kind = 'code_review.head_changed'"),
  });
  expect(await findings()).toMatchObject([
    { id: "f1", outcome: "dismissed", outcome_reason: "by design: the retry is bounded by the caller", outcome_by: "reply:dev" },
    { id: "f2", outcome: "fixed", outcome_reason: "fixed: abc1234: moved the check", outcome_by: "reply:dev" },
  ]);
  expect(await rows(h, `select finding from ${T}.thread_due order by finding`)).toEqual([{ finding: "f1" }, { finding: "f2" }]);
  expect(await rows(h, `select head, state from ${T}.status_set where repo = $1 and number = 9`, [REPO])).toEqual([{ head: A, state: "success" }]);
  expect(await verdicts()).toContainEqual(expect.objectContaining({ args: expect.objectContaining({ state: "success" }) }));
  const before = { findings: await findings(), thread: await thread(), verdicts: await verdicts(), ...(await rest()) };
  // The tool records the same normalized answer: it succeeds without touching the finding, its thread queue, or the verdict.
  const invoke = (args: unknown) => h.host.workers.invoke("code-review", "tool:code_review.code_review_resolve", args, 20_000, { bound: { connection: "code_review", account: "default" } });
  expect(await invoke({ repo: REPO, number: 9, id: "f1", word: "by design", reason: "by design: the retry is bounded by the caller" })).toMatchObject({ ok: true, value: { resolved: "f1" } });
  expect(await invoke({ repo: REPO, number: 9, id: "f2", word: "fixed", reason: "abc1234: moved the check" })).toMatchObject({ ok: true, value: { resolved: "f2" } });
  expect({ findings: await findings(), thread: await thread(), verdicts: await verdicts(), ...(await rest()) }).toEqual(before);
  // A genuinely different outcome, or a different reason, still refuses.
  expect(await invoke({ repo: REPO, number: 9, id: "f1", word: "fixed", reason: "the retry is bounded by the caller" })).toMatchObject({ error: "refused", why: expect.stringContaining("isn't open") });
  expect(await invoke({ repo: REPO, number: 9, id: "f1", word: "by design", reason: "the caller bounds the retry" })).toMatchObject({ error: "refused", why: expect.stringContaining("isn't open") });
  expect(await invoke({ repo: REPO, number: 9, id: "f2", word: "disputed", reason: "abc1234: moved the check" })).toMatchObject({ error: "refused", why: expect.stringContaining("isn't open") });
  expect(await invoke({ repo: REPO, number: 9, id: "f2", word: "fixed", reason: "abc1234: something else" })).toMatchObject({ error: "refused", why: expect.stringContaining("isn't open") });
  expect(await findings()).toEqual(before.findings);
});

test("a long review-thread answer and the same code_review_resolve normalize alike", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = await started(h);
  const reason = "the retry is bounded by the caller".padEnd(1499, "a") + "x";
  const first = `<!-- aidenhq-review-run: ${run} -->\n<!-- aidenhq-finding: f1 -->\nbug`;
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{threads}', $1::jsonb)", [JSON.stringify({ threads: [{ comment: 501, finding: "f1", first }] })]);
  await setMarkers(h, { comments: [{ run, finding: "f1", comment: 501 }] });
  await finishCheck(h, run, { findings: [imp("f1", "src/a.ts", 3, "line")] });
  await postOutcome(h, run);
  await deliverPr(h, [event("pull_request_review_comment.created", { in_reply_to: 501, author_kind: "outside" }, { author: "dev", text: `by design: ${reason}` })]);
  expect(await rows(h, `select outcome, outcome_reason from ${T}.findings where id = 'f1'`)).toEqual([{ outcome: "dismissed", outcome_reason: `by design: ${reason}` }]);
  const same = await h.host.workers.invoke("code-review", "tool:code_review.code_review_resolve", { repo: REPO, number: 9, id: "f1", word: "by design", reason }, 20_000, { bound: { connection: "code_review", account: "default" } });
  expect(same).toMatchObject({ ok: true, value: { resolved: "f1" } });
});

test("a long review-thread answer with repeated answer prefixes normalizes before its cap and matches the tool", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = await started(h);
  const reason = "the retry is bounded by the caller".padEnd(1499, "a") + "x";
  const first = `<!-- aidenhq-review-run: ${run} -->\n<!-- aidenhq-finding: f1 -->\nbug`;
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{threads}', $1::jsonb)", [JSON.stringify({ threads: [{ comment: 501, finding: "f1", first }] })]);
  await setMarkers(h, { comments: [{ run, finding: "f1", comment: 501 }] });
  await finishCheck(h, run, { findings: [imp("f1", "src/a.ts", 3, "line")] });
  await postOutcome(h, run);
  await deliverPr(h, [event("pull_request_review_comment.created", { in_reply_to: 501, author_kind: "outside" }, { author: "dev", text: `fixed: by design: ${reason}` })]);
  // The inner prefix is normalized before the cap, so the stored claim is the same as the tool answer's full one.
  expect(await rows(h, `select outcome, outcome_reason from ${T}.findings where id = 'f1'`)).toEqual([{ outcome: "fixed", outcome_reason: `fixed: ${reason}` }]);
  const same = await h.host.workers.invoke("code-review", "tool:code_review.code_review_resolve", { repo: REPO, number: 9, id: "f1", word: "fixed", reason: `by design: ${reason}` }, 20_000, { bound: { connection: "code_review", account: "default" } });
  expect(same).toMatchObject({ ok: true, value: { resolved: "f1" } });
});

test("a failed resolve on one thread survives another thread's success, and only it is sent again", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = await reviewed(h, [imp("f1", "src/a.ts", 3, "line")]);
  // Two reviews posted the same finding, so it started two threads.
  await setMarkers(h, { comments: [{ run, finding: "f1", comment: 601 }, { run, finding: "f1", comment: 602 }] });
  await deliverPr(h, [event("issue_comment.created", { pr: true, author_kind: "outside" }, { author: "dev", text: "fixed: f1 guarded the null" })]);
  await workPass(h);
  const first = await storedCalls(h, `thread:${REPO}#9:f1:`);
  expect(first.map((c) => Number(c.args.comment)).sort((a, b) => a - b)).toEqual([601, 602]);
  const outcome = (comment: number, o: "delivered" | "failed", why: string) => callOutcome(h, { ref: `thread:${REPO}#9:f1:${comment}`, connection: "github", tool: "github_pr_thread_resolve", outcome: o, why });
  // One thread is answered and the other is not: the success must not drop the failure's queue entry.
  await outcome(601, "delivered", "");
  await outcome(602, "failed", "GitHub 502");
  expect(await rows(h, `select tries, settled from ${T}.thread_due`)).toEqual([{ tries: 1, settled: [601] }]);
  // The next pass retries only the thread GitHub failed to resolve.
  await h.db.owner.pool.query(`update ${T}.thread_due set ready_at = now()`);
  await workPass(h);
  expect((await storedCalls(h, `thread:${REPO}#9:f1:`)).map((c) => Number(c.args.comment)).sort((a, b) => a - b)).toEqual([601, 602, 602]);
});

test("a finding whose first thread is resolved stays queued for a second pending review's thread", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = await reviewed(h, [imp("f1", "src/a.ts", 3, "line")]);
  // The first of two reviews posting the same finding has landed its comment; the second is still being posted (the review's
  // claim is recent, which is what `owed` reads).
  await setMarkers(h, { comments: [{ run, finding: "f1", comment: 701 }] });
  await deliverPr(h, [event("issue_comment.created", { pr: true, author_kind: "outside" }, { author: "dev", text: "fixed: f1 guarded the null" })]);
  await workPass(h);
  const outcome = (comment: number, o: "delivered") => callOutcome(h, { ref: `thread:${REPO}#9:f1:${comment}`, connection: "github", tool: "github_pr_thread_resolve", outcome: o, why: "" });
  await outcome(701, "delivered");
  // Its own thread is settled, but the pending review may still add a copy: the finding stays queued.
  await h.db.owner.pool.query(`update ${T}.thread_due set ready_at = now()`);
  await workPass(h);
  expect(await rows(h, `select 1 from ${T}.thread_due`)).toHaveLength(1);
  expect((await storedCalls(h, `thread:${REPO}#9:f1:`)).length).toBe(1);
  // The second review's thread lands: the queued finding now resolves it too.
  await setMarkers(h, { comments: [{ run, finding: "f1", comment: 701 }, { run, finding: "f1", comment: 702 }] });
  await h.db.owner.pool.query(`update ${T}.runs set posted = 'posted', post_claimed_at = now() - interval '1 hour' where repo = $1`, [REPO]);
  await h.db.owner.pool.query(`update ${T}.thread_due set ready_at = now()`);
  await workPass(h);
  expect((await storedCalls(h, `thread:${REPO}#9:f1:`)).map((c) => Number(c.args.comment)).sort((a, b) => a - b)).toEqual([701, 702]);
  // Both threads settled and no review still posting: the entry leaves the queue.
  await outcome(702, "delivered");
  await h.db.owner.pool.query(`update ${T}.thread_due set ready_at = now()`);
  await workPass(h);
  expect(await rows(h, `select 1 from ${T}.thread_due`)).toEqual([]);
});

test("an answer that comes before its comment landed waits for the thread while its review is being posted and a while after, then leaves the queue", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await setMarkers(h, { comments: [] });
  await reviewed(h, [imp("f1", "src/a.ts", 3, "line")]);
  await deliverPr(h, [event("issue_comment.created", { pr: true, author_kind: "outside" }, { author: "dev", text: "fixed: f1 guarded the null" })]);
  await workPass(h);
  expect(await rows(h, `select 1 from ${T}.thread_due where ready_at > now()`)).toHaveLength(1);
  // While a review carrying the finding on the diff is still being posted, its comment may yet land: the answer waits on.
  await h.db.owner.pool.query(`update ${T}.runs set posted = 'pending' where repo = $1`, [REPO]);
  await h.db.owner.pool.query(`update ${T}.thread_due set queued_at = now() - interval '11 minutes', ready_at = now()`);
  await workPass(h);
  expect(await rows(h, `select 1 from ${T}.thread_due where ready_at > now()`)).toHaveLength(1);
  await h.db.owner.pool.query(`update ${T}.runs set posted = 'posted', post_claimed_at = now() - interval '1 hour' where repo = $1`, [REPO]);
  await h.db.owner.pool.query(`update ${T}.thread_due set ready_at = now()`);
  await workPass(h);
  expect(await rows(h, `select 1 from ${T}.thread_due`)).toEqual([]);
  expect(await storedCalls(h, `thread:${REPO}#9:`)).toEqual([]);
});

test("a SQL error while closing a finding surfaces instead of reading as an answer that closed nothing", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await reviewed(h, [imp("f1", "src/a.ts", 3, "line")]);
  await h.db.owner.pool.query(`alter table ${T}.thread_due rename to thread_due_gone`);
  try {
    await expect(deliverPr(h, [event("issue_comment.created", { pr: true, author_kind: "outside" }, { author: "dev", text: "fixed: f1 guarded the null" })])).rejects.toThrow(/thread_due/);
  } finally {
    await h.db.owner.pool.query(`alter table ${T}.thread_due_gone rename to thread_due`);
  }
  expect(await rows(h, `select outcome from ${T}.findings`)).toEqual([{ outcome: null }]);
});
