import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { entryOf, readConfig } from "../src/config.ts";
import { POST_CONFIRM_MS } from "../src/coverage.ts";
import { callOutcome, deliverPr, drain, finishCheck, newRuns, postOutcome, postOutcomeLogged, setLive, setMarkers, settle, tick, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";
import { A, B, C, REPO, WATCHED, tool, op, T, rows, nextPos, event, deliver, checked, failTwice, gate, finish, imp, headChanged, passAt, storedAt, comment, started, idsOf, ageClaim, TWO_OPENING, SETUP_FILES, deepsecRun, setupCalls, specOf } from "./review-helpers.ts";

// Code review's journeys, part 2 of 3 (one file runs its journeys one at a time, so the parts run side by side). One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

test("a review GitHub refuses is refused, and not sent again before its backoff; a stale send's outcome settles nothing", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = (await deliver(h, event("pull_request.opened", A)))[0]!.markers[0]!.replace("review:", "");
  await finishCheck(h, run, { findings: [imp("f1")] });
  const said = (ref: string, outcome: string) => op(h!, "subscriber:code-review.on_post_outcome", { events: [{ position: String(nextPos()), kind: "call.outcome", body: { ref, connection: "github", tool: "github_pr_review", outcome, why: "the vendor refused the write: 403 Resource not accessible" } }] }) as Promise<{ tool?: string }[]>;
  // An outcome naming another send of the post is not this one's.
  await said(`${run}@7`, "failed");
  expect(await rows(h, `select posted from ${T}.runs where id = '${run}'`)).toEqual([{ posted: "pending" }]);
  const out = await said(`${run}@1`, "failed");
  expect(out.filter((e) => e.tool === "github_pr_review")).toEqual([]);
  expect(await rows(h, `select posted, why from ${T}.runs where id = '${run}'`)).toEqual([{ posted: "refused", why: "the vendor refused the write: 403 Resource not accessible" }]);
  // The next pass sends nothing yet (the post waits its backoff) and reviews nothing again.
  await settle(h);
  expect(await rows(h, `select id, posted, post_tries from ${T}.runs`)).toEqual([{ id: run, posted: "refused", post_tries: 1 }]);
  expect((await gate(h, A)).ok.reasons.map((r) => r.code)).toEqual(["not_posted"]);
});

/** A head-changed event delivered: the handler files nothing (database work only), and the work pass it wakes files the head's status. Returns what the pass filed. */
test("a failed review's whole cause is posted once, replays whole, and is filed again when GitHub refuses it", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const first = (await deliver(h, event("pull_request.opened", A)))[0]!.markers[0]!.replace("review:", "");
  // The first failure runs again at once (nothing to say); the second waits its backoff, and its pass posts the whole cause.
  const { retry: run, filed } = await failTwice(h, first);
  const causes = filed.filter((e) => e.tool === "github_issue_comment");
  expect(causes).toHaveLength(1);
  expect(causes[0]!.args!.body).toContain("no finder finished");
  expect(causes[0]!.args!.body).toContain(run);
  // The same position delivered again replays what it stored: the whole cause, never recomputed under a spent claim.
  const replay = await passAt(h, await storedAt(h, `cause:${run}`));
  expect(replay.filter((e) => e.tool === "github_issue_comment")).toHaveLength(1);
  expect(replay.find((e) => e.tool === "github_issue_comment")?.args?.body).toContain("no finder finished");
  // Another status write at the same head names the same failed run: its cause stays one comment.
  const later = await headChanged(h, String(nextPos()));
  expect(later.filter((e) => e.tool === "github_issue_comment")).toEqual([]);
  expect(later.find((e) => e.tool === "github_commit_status")?.args?.state).toBe("failure");
  // A refused cause comment loses its claim, so the next status write files it again.
  const cause = causes[0]!;
  expect(cause.ref).toBe(`cause:${run}`);
  const claimed = String((await rows(h, `select cause_position from ${T}.runs where id = '${run}'`))[0]?.cause_position);
  expect(claimed).toBe(String(cause.position));
  await op(h, "subscriber:code-review.on_post_outcome", { events: [{ position: "out:cause", kind: "call.outcome", body: { position: claimed, ref: cause.ref, connection: "github", tool: "github_issue_comment", outcome: "refused", why: "403" } }] });
  expect(await rows(h, `select cause_position from ${T}.runs where id = '${run}'`)).toEqual([{ cause_position: null }]);
  expect((await headChanged(h, "head:retry")).filter((e) => e.tool === "github_issue_comment")).toHaveLength(1);
});

test("a work pass replay keeps a failed run's cause ahead of the review post it filed", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const run = (await deliver(h, event("pull_request.opened", A)))[0]!.markers[0]!.replace("review:", "");
  // Two later attempts of the head's reviewer failed (it waits its backoff): the pass that posts this review also says why.
  for (const id of ["cr-other1", "cr-other2"]) await rows(h, `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why, ended_at) values ('${id}', '${REPO}', 7, '${A}', 'open', 'command', 'codex', '~deepseek/deepseek-flash-latest', 'medium', true, 'failed', 'no finder finished', now())`);
  const first = (await finishCheck(h, run, { findings: [] })) as { tool?: string }[];
  const causeAt = first.findIndex((e) => e.tool === "github_issue_comment");
  const postAt = first.findIndex((e) => e.tool === "github_pr_review");
  expect(causeAt).toBeGreaterThanOrEqual(0);
  expect(postAt).toBeGreaterThan(causeAt);
  // The replay returns what the pass stored, in order: the cause keeps its ordinal and write key, and no second post is sent.
  await rows(h, `update ${T}.runs set posted = 'posted' where id = '${run}'`);
  const replay = await passAt(h, await storedAt(h, `${run}@1`));
  expect(replay.findIndex((e) => e.tool === "github_issue_comment")).toBe(causeAt);
  expect(replay.filter((e) => e.tool === "github_pr_review")).toHaveLength(1);
});

test("the reviewer reads the PR's title and description as data", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const e = event("pull_request.opened", A);
  await deliver(h, { ...e, body: { ...e.body, text: "Fix the gate\r\n\r\nIt now waits." } });
  const spec = (await h.core.store.pool.query("select spec->'spec'->>'intent' as intent from core.sandboxes where kind = 'check'")).rows;
  expect(spec).toEqual([{ intent: "Fix the gate\n\nIt now waits." }]);
});

test("self-review asks which reviews gate its change, and the status is no agent's to write", async () => {
  h = await fresh({ code_review: WATCHED });
  const got = await tool(h, "code_review_combos", { repo: REPO, base: "main", files: [{ path: "src/a.ts", additions: 4, deletions: 1 }] });
  expect(got).toMatchObject({ ok: { tier: "standard", ignore: [], on_open: [{ engine: "codex" }], on_push: [{ engine: "codex-native" }] } });
  // The PR reviewer reads untrusted text, so it holds no grant on the commit status: only the module's subscriber writes it.
  const grants = h.host.registry.modules.get("code-review")?.manifest.agents?.["reviewer-manager"]?.connections?.github;
  expect(grants).not.toContain("github_commit_status");
});

test("an Engineer's box may call the models the gate's reviews run: every watched tier's mandatory combos and the default entry's", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, by_tier: { standard: { on_open: [{ engine: "codex", model: "acme/special-model", effort: "low", mandatory: true }, { engine: "codex", model: "acme/optional", effort: "low", mandatory: false }], on_push: [] } } }] } });
  const got = (await op(h, "review:models", {})) as string[];
  expect(got).toContain("acme/special-model");
  expect(got).toContain("~openai/gpt-terra-latest");
  expect(got).not.toContain("acme/optional");
  // The canary probes every combo on its engine's route, mandatory or not.
  const targets = await op(h, "review:targets", {});
  expect(targets).toContainEqual({ engine: "codex", model: "acme/special-model" });
  expect(targets).toContainEqual({ engine: "codex", model: "acme/optional" });
});

test("aiden review from someone with write access runs the head's mandatory reviews again", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [first] = await deliver(h, event("pull_request.opened", A));
  // It fails, and so does the retry the pass starts at once: the review waits its backoff.
  const { retry } = await failTwice(h, first!.markers[0]!.replace("review:", ""));
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "failed" }] });
  // A stranger's comment, or any other text, asks for nothing.
  expect(await deliver(h, comment("aiden review", { author_kind: "outside" }))).toEqual([]);
  expect(await deliver(h, comment("please look again"))).toEqual([]);
  expect(await deliver(h, comment("aiden review", { pr: false }))).toEqual([]);
  // The maintainer's command queues the review that failed again, once for this comment.
  const asked = comment("Aiden review please");
  // Prose, an indented example and a longer command ask for nothing.
  for (const text of ["could you aiden review this?", "    aiden review", "aiden review stop", "aiden reviewer"]) expect(await deliver(h, comment(text))).toEqual([]);
  const again = await deliver(h, asked);
  expect(again).toHaveLength(1);
  expect(await deliver(h, asked)).toEqual([]);
  // The new run replaces the failed ones in the gate, without waiting for the backoff.
  const run = again.find((e) => e.markers[0] !== first!.markers[0] && e.markers[0] !== `review:${retry}`)!.markers[0]!.replace("review:", "");
  await finish(h, run, []);
  expect((await gate(h, A)).ok.reasons.map((r) => r.code)).not.toContain("failed");
});

test("the fleet's App bot can say aiden review, and only that exact command", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [first] = await deliver(h, event("pull_request.opened", A));
  const { retry } = await failTwice(h, first!.markers[0]!.replace("review:", ""));
  const bot = (text: string, over: Record<string, unknown> = {}) => comment(text, { author: "aidenhq-alpha[bot]", author_kind: "agent", app_bot: true, ...over });
  // A bot's chatter, a longer command and a question ask for nothing.
  expect(await deliver(h, bot("please look again"))).toEqual([]);
  expect(await deliver(h, bot("aiden review stop"))).toEqual([]);
  expect(await deliver(h, bot("aiden why is this wrong?"))).toEqual([]);
  // Only the install's App bot is trusted: another bot's same words are not.
  expect(await deliver(h, bot("aiden review", { author: "other-app[bot]", app_bot: false }))).toEqual([]);
  // The App bot's command queues the failed head's review again.
  const again = await deliver(h, bot("aiden review"));
  expect(again).toHaveLength(1);
  const run = again.find((e) => e.markers[0] !== first!.markers[0] && e.markers[0] !== `review:${retry}`)!.markers[0]!.replace("review:", "");
  await finish(h, run, []);
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "pass" });
});

test("a push while the opening review runs skips it, and the new head gets the opening review by itself, whose findings gate", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 2 } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [open] = idsOf(await deliver(h, event("pull_request.opened", A)));
  // GitHub takes a review only at the PR's current head: A's review is stopped, and B owes the opening review nobody saw.
  const atB = idsOf(await deliver(h, event("pull_request.synchronize", B)));
  expect(atB).toHaveLength(1);
  expect(await rows(h, `select status, why from ${T}.runs where id = '${open}'`)).toEqual([{ status: "skipped", why: "superseded: a newer head is being reviewed" }]);
  expect(await rows(h, `select moment, head from ${T}.runs where id = '${atB[0]}'`)).toEqual([{ moment: "open", head: B }]);
  // A tick queues nothing more.
  await tick(h);
  expect(await started(h)).toEqual([]);
  // The review of B finds the bugs: they are posted and gate the merge.
  await finish(h, atB[0]!, [imp("f1"), imp("f2"), imp("f3")]);
  expect((await gate(h, B)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "findings" }] });
});

test("a member's ask a newer head skipped never holds the head when the PR returns to it", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_push: [] } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [open] = idsOf(await deliver(h, event("pull_request.opened", A)));
  await finish(h, open!, []);
  // B owes no push review: it stands on the opening review.
  expect(await deliver(h, event("pull_request.synchronize", B))).toEqual([]);
  expect((await gate(h, B)).ok.verdict).toBe("pass");
  // `aiden review` at B asks for a fresh opening review there, and the head waits on it; a push to C skips it.
  const [asked] = idsOf(await deliver(h, comment("aiden review")));
  expect(await rows(h, `select moment, head, kind from ${T}.runs where id = '${asked}'`)).toEqual([{ moment: "open", head: B, kind: "command" }]);
  expect((await gate(h, B)).ok.reasons.map((r) => r.code)).toEqual(["running"]);
  await deliver(h, event("pull_request.synchronize", C));
  expect(await rows(h, `select status, why from ${T}.runs where id = '${asked}'`)).toEqual([{ status: "skipped", why: "superseded: a newer head is being reviewed" }]);
  // Back at B the skipped ask holds nothing: B stands again, and no comment is needed.
  expect(await deliver(h, event("pull_request.synchronize", B))).toEqual([]);
  expect((await gate(h, B)).ok.verdict).toBe("pass");
  await tick(h);
  expect(await started(h)).toEqual([]);
});

test("a failed opening review's retry a newer head skipped: the new head gets its opening review by itself", async () => {
  const openOnly = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 0 } } }] };
  h = await fresh({ code_review: openOnly }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [opened] = idsOf(await deliver(h, event("pull_request.opened", A)));
  // The opening review at A does not finish; its retry starts there at once.
  await finishCheck(h, opened!, {}, { verdict: "fail", summary: "the engine stopped (exit 1): unexpected status 404 Not Found" });
  await settle(h);
  const [retry] = await started(h);
  expect(await rows(h, `select moment, head, kind from ${T}.runs where id = '${retry}'`)).toEqual([{ moment: "open", head: A, kind: "command" }]);
  // A newer head B supersedes the running retry and gets the tier's opening review of its own, once.
  const atB = idsOf(await deliver(h, event("pull_request.synchronize", B)));
  expect(await rows(h, `select status, why from ${T}.runs where id = '${retry}'`)).toEqual([{ status: "skipped", why: "superseded: a newer head is being reviewed" }]);
  expect(atB).toHaveLength(1);
  expect(await rows(h, `select moment, head from ${T}.runs where id = '${atB[0]}'`)).toEqual([{ moment: "open", head: B }]);
  expect((await gate(h, B)).ok.reasons.map((r) => r.code)).toEqual(["running"]);
  await tick(h);
  expect(await started(h)).toEqual([]);
  expect((await rows(h, `select count(*)::int as n from ${T}.runs where head = '${B}' and moment = 'open'`))[0]).toEqual({ n: 1 });
});

test("a post sent before a push whose marker is found at its head is posted, and its findings gate the new head", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 0 } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [open] = idsOf(await deliver(h, event("pull_request.opened", A)));
  await finishCheck(h, open!, { findings: [imp("f1")] });
  await deliver(h, event("pull_request.synchronize", B));
  await setMarkers(h, { reviews: [{ run: open!, commit: A }] });
  await ageClaim(h, open!);
  await tick(h);
  expect(await rows(h, `select posted, post_tries from ${T}.runs where id = '${open}'`)).toEqual([{ posted: "posted", post_tries: 1 }]);
  expect((await gate(h, B)).ok.reasons.map((r) => r.code)).toContain("findings");
});



test("a post with no outcome past the bound is sent again when its marker is absent; only the newest send's outcome settles it", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [open] = idsOf(await deliver(h, event("pull_request.opened", A)));
  await finishCheck(h, open!, { findings: [] });
  await ageClaim(h, open!);
  await tick(h);
  expect(await rows(h, `select posted, post_tries from ${T}.runs where id = '${open}'`)).toEqual([{ posted: "pending", post_tries: 2 }]);
  expect((await gate(h, A)).ok.reasons.map((r) => r.code)).toEqual(["posting"]);
  // The first send's late word settles nothing; the second's does.
  await op(h, "subscriber:code-review.on_post_outcome", { events: [{ position: String(nextPos()), kind: "call.outcome", body: { ref: `${open}@1`, connection: "github", tool: "github_pr_review", outcome: "delivered" } }] });
  expect(await rows(h, `select posted from ${T}.runs where id = '${open}'`)).toEqual([{ posted: "pending" }]);
  await postOutcome(h, open!, "delivered");
  expect((await gate(h, A)).ok.verdict).toBe("pass");
});

test("a lost post is sent again, never reviewed again, while a different mandatory reviewer that failed is retried", async () => {
  h = await fresh({ code_review: TWO_OPENING }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliver(h, event("pull_request.opened", A));
  const runs = async () => (await rows(h, `select id, engine, status from ${T}.runs order by engine`)) as { id: string; engine: string; status: string }[];
  const codex = (await runs()).find((r) => r.engine === "codex")!;
  const native = (await runs()).find((r) => r.engine === "codex-native")!;
  // One reviewer failed (its retry starts at once); the other's post is lost past the bound.
  await finishCheck(h, codex.id, {}, { verdict: "fail" });
  await finishCheck(h, native.id, { findings: [] });
  await settle(h);
  await ageClaim(h, native.id);
  await tick(h);
  expect(await rows(h, `select posted, post_tries from ${T}.runs where id = '${native.id}'`)).toEqual([{ posted: "pending", post_tries: 2 }]);
  expect(await rows(h, `select engine, kind, status from ${T}.runs where id <> '${codex.id}' and id <> '${native.id}'`)).toEqual([{ engine: "codex", kind: "command", status: "running" }]);
});

test("a push queues every opening reviewer it skipped at the new head, and no second time", async () => {
  h = await fresh({ code_review: TWO_OPENING }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  expect(await deliver(h, event("pull_request.opened", A))).toHaveLength(2);
  const opened = (await rows(h, `select id from ${T}.runs where head = '${A}'`)).map((r) => String(r.id));
  for (const id of opened) await finishCheck(h, id, {}, { verdict: "fail" });
  // Both failed openings are retried at A at once; B then supersedes both retries, so neither review stands for B.
  await settle(h);
  expect(await rows(h, `select 1 from ${T}.runs where head = '${A}' and kind = 'command' and status = 'running' and check_id is not null`)).toHaveLength(2);
  await started(h);
  expect(await deliver(h, event("pull_request.synchronize", B))).toHaveLength(2);
  expect((await rows(h, `select count(*)::int as n from ${T}.runs where head = '${A}' and kind = 'command' and status = 'skipped'`))[0]).toEqual({ n: 2 });
  const atB = async () => (await rows(h, `select engine, status from ${T}.runs where head = '${B}' order by engine`)) as { engine: string; status: string }[];
  expect(await atB()).toEqual([{ engine: "codex", status: "running" }, { engine: "codex-native", status: "running" }]);
  expect((await gate(h, B)).ok.reasons.map((r) => r.code)).toEqual(["running", "running"]);
  await tick(h);
  expect(await atB()).toHaveLength(2);
});

test("a push queues only the opening reviewer the PR lacks, never one whose review was posted", async () => {
  h = await fresh({ code_review: TWO_OPENING }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliver(h, event("pull_request.opened", A));
  const runs = async () => (await rows(h, `select id, engine, status from ${T}.runs order by engine`)) as { id: string; engine: string; status: string }[];
  const native = (await runs()).find((r) => r.engine === "codex-native")!;
  const codex = (await runs()).find((r) => r.engine === "codex")!;
  // The codex-native opening review posts at A and stands; the codex one fails and its retry is superseded by B.
  await finish(h, native.id, []);
  await finishCheck(h, codex.id, {}, { verdict: "fail" });
  await settle(h);
  await started(h);
  expect(await deliver(h, event("pull_request.synchronize", B))).toHaveLength(1);
  // Only the codex reviewer is owed at B: the codex-native review of A still stands.
  expect(await rows(h, `select engine, model, moment from ${T}.runs where head = '${B}'`)).toEqual([{ engine: "codex", model: "m/one", moment: "open" }]);
  expect((await gate(h, B)).ok.reasons.map((r) => r.code)).toEqual(["running"]);
  await tick(h);
  expect((await rows(h, `select count(*)::int as n from ${T}.runs where head = '${B}'`))[0]).toEqual({ n: 1 });
});

test("a push review that failed and passed on its retry spends the round, so later heads stand on the opening review", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [open] = idsOf(await deliver(h, event("pull_request.opened", A)));
  await finish(h, open!, []);
  const [push] = idsOf(await deliver(h, event("pull_request.synchronize", B)));
  await finishCheck(h, push!, {}, { verdict: "fail" });
  await settle(h);
  const [retry] = await started(h);
  await finish(h, retry!, []);
  expect((await gate(h, B)).ok).toMatchObject({ verdict: "pass" });
  // The one push round is spent: C gets no review of its own and stands on the opening review.
  expect(await deliver(h, event("pull_request.synchronize", C))).toEqual([]);
  expect((await gate(h, C)).ok).toMatchObject({ verdict: "pass" });
});

test("a failed run stores the engine's whole error, its request id and route included", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [first] = await deliver(h, event("pull_request.opened", A));
  const run = first!.markers[0]!.replace("review:", "");
  const requestId = "req_0123456789abcdef";
  const error = JSON.stringify({ error: { message: `No endpoint supports deferred tools for this model. ${"route detail ".repeat(40)}`, code: 400, metadata: { request_id: requestId, route: "/api/v1/responses" } } });
  const summary = `code-review failed (exit 1): code-review: no review: no finder finished: part 1 of 1 (src/a.ts): the engine stopped (exit 1): ${error}`;
  expect(summary.length).toBeGreaterThan(500);
  await finishCheck(h, run, {}, { verdict: "fail", summary });
  const d = (await tool(h, "code_review_run_detail", { id: run })) as { ok: { run: { status: string; why: string } } };
  expect(d.ok.run.status).toBe("failed");
  expect(d.ok.run.why).toBe(`the review check failed: ${summary}`);
  expect(d.ok.run.why).toContain(requestId);
  expect(d.ok.run.why).toContain("/api/v1/responses");
  expect(d.ok.run.why.length).toBeGreaterThan(500);
  // The list shows the reason's head; the run's detail keeps the whole one.
  const list = (await tool(h, "code_review_runs", { repo: REPO, number: 7, days: 30, limit: 10 })) as { ok: { runs: { id: string; why: string | null }[] } };
  expect(list.ok.runs.find((r) => r.id === run)?.why?.length ?? 0).toBeLessThanOrEqual(500);
  // The PR's address names the PR: the same list, and a number that disagrees is refused.
  expect(await tool(h, "code_review_runs", { repo: `https://github.com/${REPO}/pull/7/`, days: 30, limit: 10 })).toEqual(await tool(h, "code_review_runs", { repo: REPO, number: 7, days: 30, limit: 10 }));
  expect(await tool(h, "code_review_runs", { repo: `https://github.com/${REPO}/pull/7`, number: 8 })).toMatchObject({ error: expect.stringContaining("#7") });
});

test("a failed run's whole error survives the receipt summary limit, from its result", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [first] = await deliver(h, event("pull_request.opened", A));
  const run = first!.markers[0]!.replace("review:", "");
  const requestId = "req_0123456789abcdef";
  const failure = `code-review: no review: [code 400, request_id ${requestId}] ${"detail ".repeat(2_000)}`;
  expect(failure.length).toBeGreaterThan(12_000);
  await finishCheck(h, run, { failure }, { verdict: "fail", summary: "the review check failed: cut at the receipt's limit" });
  const d = (await tool(h, "code_review_run_detail", { id: run })) as { ok: { run: { status: string; why: string } } };
  expect(d.ok.run.status).toBe("failed");
  expect(d.ok.run.why).toBe(`the review check failed: ${failure}`);
  expect(d.ok.run.why).toContain(requestId);
});

test("the catalog lists the ready-made reviewers, says which fit a repo, and an audit can run one", async () => {
  h = await fresh({ code_review: WATCHED });
  const all = (await tool(h, "code_review_catalog", {})) as { ok: { options: { id: string; name: string }[] } };
  expect(all.ok.options.length).toBeGreaterThan(20);
  expect(all.ok.options.find((o) => o.id === "sec.govulncheck")).toMatchObject({ name: "Go vulnerabilities (govulncheck)" });
  // A Go repo fits govulncheck; a Python-less repo gets Python tools declined with what they need.
  const fit = (await tool(h, "code_review_available", { paths: ["go.mod", "main.go"], mode: "one_off" })) as { ok: { recommended: string[]; unavailable: { id: string; why: string }[] } };
  expect(fit.ok.recommended).toContain("sec.govulncheck");
  expect(fit.ok.unavailable).toContainEqual({ id: "maint.vulture", why: "Needs Python files" });
  expect(await tool(h, "code_review_available", {})).toMatchObject({ error: expect.stringContaining("paths") });
  // An audit of one option queues one run; an option the repo cannot run, or an unknown one, queues nothing.
  const run = await tool(h, "code_review_audit", { repo: REPO, commit: A, options: ["cor.codex-native"], paths: ["go.mod"] });
  expect(run).toMatchObject({ ok: { runs: [{ target: "cor.codex-native" }] } });
  // A tool or a skill needs its own recipe, not wired yet: it queues nothing.
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: A, options: ["sec.govulncheck"], paths: ["go.mod"] })).toMatchObject({ error: expect.stringContaining("can't run yet") });
  // deepsec runs as an audit (its own engine, with the catalog's spend cap); another engine the check can't serve yet is refused.
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: A, options: ["sec.deepsec"], paths: ["go.mod"] })).toMatchObject({ ok: { runs: [{ target: "sec.deepsec" }] } });
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: A, options: ["maint.vulture"], paths: ["go.mod"] })).toMatchObject({ error: expect.stringContaining("Needs Python files") });
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: A, options: ["nope.x"] })).toMatchObject({ error: expect.stringContaining("no review option") });
  expect((await rows(h, `select why, engine from ${T}.runs order by why`)).map((r) => [r.why, r.engine])).toEqual([["audit:cor.codex-native", "codex-native"], ["audit:sec.deepsec", "deepsec"]]);
});

test("a deepsec run's set-up files are filed once as a setup PR, only the allowed paths, and a refusal waits", async () => {
  h = await fresh({ code_review: WATCHED });
  // GitHub refuses the setup PR: its word, whenever it lands, never says delivered, so no later run races it.
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{refuse_setup}', 'true')");
  const run = await deepsecRun(h);
  // deepsec runs with the catalog option's spend cap and, with no setup PR open, no files of its own.
  const spec = (await specOf(h, run)).spec;
  expect(JSON.parse(spec.combo ?? "{}")).toMatchObject({ engine: "deepsec", max_cost_usd: 150 });
  expect(spec.setup_files).toBe("{}");
  await finishCheck(h, run, { findings: [], setup: SETUP_FILES });
  // The pass that filed it stored it: delivered again, it returns it.
  expect(await rows(h, `select 1 from ${T}.deliveries where effects @> '[{"ref": "setup:${REPO}"}]'::jsonb`)).toHaveLength(1);
  const filed = setupCalls(await passAt(h, await storedAt(h, `setup:${REPO}`)));
  expect(filed).toHaveLength(1);
  const [call] = filed;
  expect(call).toMatchObject({ kind: "call", connection: "github", tool: "pr_setup", ref: `setup:${REPO}`, args: { repo: REPO, files: { ".deepsec/deepsec.config.ts": "export default {};\n", ".deepsec/package.json": "{}\n" } } });
  expect(Object.keys(call.args.files)).not.toContain("src/evil.ts");
  // A second deepsec run finishing while the first request is out asks for no second PR.
  const again = await deepsecRun(h, B);
  expect(setupCalls(await finishCheck(h, again, { findings: [], setup: SETUP_FILES }))).toEqual([]);
  // The pass that filed it, delivered again, returns the same effect (the same write, never a second request).
  const first = await storedAt(h, `setup:${REPO}`);
  expect(setupCalls(await passAt(h, first))).toHaveLength(1);
  // The code host refused it: kept, so the next ask waits a day rather than asking at once.
  await callOutcome(h, { ref: `setup:${REPO}`, connection: "github", tool: "pr_setup", outcome: "refused", why: "nothing to add" });
  expect((await rows(h, "select answer from " + T + ".setups"))[0]?.answer).toStartWith("refused");
  const third = await deepsecRun(h, C);
  expect(setupCalls(await finishCheck(h, third, { findings: [], setup: SETUP_FILES }))).toEqual([]);
  await h.db.owner.pool.query(`update ${T}.setups set asked_at = now() - interval '2 days'`);
  // The same audit asked again at the same commit is a new run once the first has settled (never a second beside one still going).
  expect(await rows(h, `select count(*)::int as n from ${T}.runs where why = 'audit:sec.deepsec' and head = '${A}'`)).toEqual([{ n: 1 }]);
  const same = (await tool(h, "code_review_audit", { repo: REPO, commit: A, options: ["sec.deepsec"], paths: ["go.mod"] }, "owner")) as { ok: { runs: { run: string }[] } };
  expect(same.ok.runs[0]!.run).not.toBe(run);
  await checked(h, same.ok.runs[0]!.run);
  expect(((await tool(h, "code_review_audit", { repo: REPO, commit: A, options: ["sec.deepsec"], paths: ["go.mod"] }, "owner")) as typeof same).ok.runs[0]!.run).toBe(same.ok.runs[0]!.run);
  expect(setupCalls(await finishCheck(h, same.ok.runs[0]!.run, { findings: [], setup: SETUP_FILES }))).toHaveLength(1);
  // A run that failed (its `why` is now the failure's words) is not the answer to a new ask either.
  const failing = (await tool(h, "code_review_audit", { repo: REPO, commit: "f".repeat(40), options: ["sec.deepsec"], paths: ["go.mod"] }, "owner")) as typeof same;
  await checked(h, failing.ok.runs[0]!.run);
  await finishCheck(h, failing.ok.runs[0]!.run, { findings: [] }, { verdict: "fail" });
  const second = (await tool(h, "code_review_audit", { repo: REPO, commit: "f".repeat(40), options: ["sec.deepsec"], paths: ["go.mod"] }, "owner")) as typeof same;
  expect(second.ok.runs[0]!.run).not.toBe(failing.ok.runs[0]!.run);
});

test("only a deepsec run's set-up files are filed: another engine's result carrying them asks for nothing", async () => {
  h = await fresh({ code_review: WATCHED });
  const out = (await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security"] }, "owner")) as { ok: { runs: { run: string }[] } };
  await checked(h, out.ok.runs[0]!.run);
  expect(setupCalls(await finishCheck(h, out.ok.runs[0]!.run, { findings: [], setup: SETUP_FILES }))).toEqual([]);
  expect(await rows(h, `select 1 from ${T}.setups`)).toEqual([]);
});

test("an open setup PR blocks a second request and its small files go to the next deepsec run", async () => {
  const pending = { pr: { number: 9, files: { ".deepsec/deepsec.config.ts": "export default {};\n", ".deepsec/package.json": "{}\n", ".deepsec/data/api/INFO.md": "# api\n" } } };
  h = await fresh({ code_review: WATCHED }, [], {}, pending);
  const run = await deepsecRun(h);
  // Only deepsec's own config, matchers and summary ride the spec: its package and lockfile stay in the PR.
  expect(JSON.parse((await specOf(h, run)).spec.setup_files ?? "{}")).toEqual({ ".deepsec/deepsec.config.ts": "export default {};\n", ".deepsec/data/api/INFO.md": "# api\n" });
  expect(setupCalls(await finishCheck(h, run, { findings: [], setup: SETUP_FILES }))).toEqual([]);
  expect(await rows(h, `select 1 from ${T}.setups`)).toEqual([]);
});

test("the page shows each watched repo's open pull requests with the gate's verdict and their open findings", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A, { author_kind: "owner" }));
  await finish(h, t!.markers[0]!.replace("review:", ""), [imp("f1")]);
  const o = (await tool(h, "code_review_overview", {}, "owner")) as { ok: { repos: { repo: string; prs: { number: number; verdict: string; tier: string; findings: { id: string }[] }[] }[]; errors: string[] } };
  expect(o.ok.errors).toEqual([]);
  expect(o.ok.repos).toMatchObject([{ repo: REPO, prs: [{ number: 7, verdict: "wait", tier: "standard", findings: [{ id: "f1" }] }] }]);
  // The page is the module's own view, served as an MCP Apps resource with the kit's markers for the frame to fill.
  const page = (await op(h, "page:code-review", {})) as { contents: { uri: string; mimeType: string; text: string }[] };
  expect(page.contents[0]).toMatchObject({ uri: "ui://code-review/page", mimeType: "text/html;profile=mcp-app" });
  expect(page.contents[0]?.text).toContain("/*kit:css*/");
  expect(page.contents[0]?.text).toContain("/*kit:js*/");
});

