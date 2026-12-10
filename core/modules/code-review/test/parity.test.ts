// Behaviours the legacy code review had to fix, held in the new module.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { deliverPr, drain, finishCheck, newRuns, postOutcome, postOutcomeLogged, settle, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = "acme/app";
const FILES = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };
const T = '"mod_code_review"';

const AGENT = randomUUID();
async function tool(x: HostWorld, name: string, args: unknown, as: "agent" | "owner" = "agent") {
  const ref = as === "agent" ? { ws: x.ws, agent: AGENT, task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } : undefined;
  const r = await x.host.workers.invoke("code-review", `tool:code_review.${name}`, args, 20_000, { bound: { connection: "code_review", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

// Far above the event log's own positions: a handler keeps its deliveries by position.
let pos = 12_000_000;
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({
  position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false, ...over } },
});
type Effect = { kind: string; markers: string[] };
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<Effect[]> {
  const tasks = ((await deliverPr(x, events)) as Effect[]).filter((e) => e.kind === "create_task");
  return [...tasks, ...(await newRuns(x))];
}
const runOf = (t: Effect | undefined) => (t?.markers[0] ?? "").replace("review:", "");
type Verdict = { verdict: string; reasons: { code: string }[]; open_important: number };
const gate = async (x: HostWorld, head: string) => ((await tool(x, "code_review_gate", { repo: REPO, number: 7, head })) as { ok: Verdict }).ok;
const record = (x: HostWorld, run: string, findings: unknown[], fixed: string[] = []) => finishCheck(x, run, { findings, fixed });
const posted = (x: HostWorld, run: string) => postOutcome(x, run);
/** The newest status the kernel wrote to GitHub at A, and whether it was delivered. */
const lastStatus = (x: HostWorld) => rows(x, `select args->>'state' as state, state as sent from core.writes where tool = 'github_commit_status' and args->>'sha' = '${A}' and args->>'context' = 'aidenhq/review' order by created_at desc limit 1`);
/** The states of the head statuses among what passes filed, in order. */
const statuses = (filed: unknown[]) => (filed as { tool?: string; args?: { state?: string } }[]).filter((e) => e.tool === "github_commit_status").map((e) => e.args?.state);
const imp = (id: string) => ({ id, severity: "important", path: "src/a.ts", line: 3, title: `bug ${id}`, why: "w", evidence: "e" });

// Own means the instance's own login; the footer is text anyone can paste.
test("a fork PR carrying the AidenHQ footer is still an outsider's", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, forks: "auto" }] } }, FILES);
  await deliver(h, event("pull_request.opened", A, { fork: true, author_kind: "agent" }));
  expect(await rows(h, `select own, tier from ${T}.prs`)).toEqual([{ own: false, tier: "sensitive" }]);
});

// A dismissal once changed the verdict but left the old status on GitHub.
test("the owner's dismissal turns the head's status to success", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), [imp("f1")]);
  // The pass after the post sets the head's status: the finding fails it.
  expect(statuses([...(await posted(h, runOf(t))), ...(await settle(h))]).at(-1)).toBe("failure");
  expect(await tool(h, "code_review_dismiss", { repo: REPO, number: 7, id: "f1", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "f1" } });
  // The dismissal's own event reaches the module through the kernel, which writes the status it files to GitHub.
  await drain(h);
  expect(await lastStatus(h)).toEqual([{ state: "success", sent: "delivered" }]);
});

// Only the mandatory recheck lifts a blocker.
test("an advisory review's fixed list never closes a blocker; the mandatory recheck does", async () => {
  const both = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [{ engine: "codex", model: "m/gate", effort: "low", mandatory: true }, { engine: "codex", model: "m/advice", effort: "low" }] } } }] };
  h = await fresh({ code_review: both }, FILES);
  const opening = await deliver(h, event("pull_request.opened", A));
  expect(opening).toHaveLength(2);
  const runs = await rows(h, `select id, mandatory from ${T}.runs`);
  const gating = String(runs.find((r) => r.mandatory)?.id);
  const advice = String(runs.find((r) => !r.mandatory)?.id);
  await record(h, gating, [imp("f1")]);
  await posted(h, gating);
  await record(h, advice, [], ["f1"]);
  await posted(h, advice);
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "findings" }] });
  const [push] = await deliver(h, event("pull_request.synchronize", B));
  await record(h, runOf(push), [], ["f1"]);
  await posted(h, runOf(push));
  expect((await gate(h, B)).verdict).toBe("pass");
});

// An answered finding keeps its outcome when a later review names it again.
test("a closed finding stays closed when a later review names it again", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), [imp("f1")]);
  await posted(h, runOf(t));
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "by design", reason: "the caller retries it" })).toEqual({ ok: { resolved: "f1" } });
  const [push] = await deliver(h, event("pull_request.synchronize", B));
  await record(h, runOf(push), [imp("f1")]);
  await posted(h, runOf(push));
  expect(await rows(h, `select id, outcome from ${T}.findings`)).toEqual([{ id: "f1", outcome: "dismissed" }]);
  expect((await gate(h, B)).verdict).toBe("pass");
});

// A refused post never passes as reviewed.
test("a refused post holds the head with not_posted and a failing status", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), []);
  // GitHub's refusal reaches the module the kernel's way, and the status the pass then files is written by the kernel.
  await postOutcomeLogged(h, runOf(t), "refused", "GitHub refused the review");
  expect(await rows(h, `select posted, why from ${T}.runs`)).toEqual([{ posted: "refused", why: "GitHub refused the review" }]);
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "not_posted" }] });
  expect(await lastStatus(h)).toEqual([{ state: "failure", sent: "delivered" }]);
});

// Findings gate once posted, never before.
test("a review's findings gate only once it is posted", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), [imp("f1")]);
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "posting" }], open_important: 0 });
  await posted(h, runOf(t));
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "findings" }], open_important: 1 });
});

// The tier is read per head, and a higher tier gets its full opening review.
test("a push that raises the tier queues that tier's opening review", async () => {
  const rules = { repos: [{ repo: REPO, rules: [{ when: { base: ["release"] }, tier: "sensitive" }, { tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };
  h = await fresh({ code_review: rules }, FILES);
  await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.synchronize", B, { base_ref: "release" }));
  expect(await rows(h, `select tier, tier_head from ${T}.prs`)).toEqual([{ tier: "sensitive", tier_head: B }]);
  expect(await rows(h, `select head, moment, engine from ${T}.runs where head = '${B}' and moment = 'open'`)).toEqual([{ head: B, moment: "open", engine: "codex-native" }]);
});

// Drafts and forks wait until asked.
test("a draft is reviewed only once ready; a fork waits under forks manual", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  expect(await deliver(h, event("pull_request.opened", A, { draft: true }))).toEqual([]);
  expect(await deliver(h, event("pull_request.ready_for_review", A))).toHaveLength(1);
  expect(await deliver(h, event("pull_request.opened", B, { number: 8, fork: true }))).toEqual([]);
});

// An edit that changes no code buys no review.
test("an edit queues no review", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  expect(await deliver(h, event("pull_request.opened", A))).toHaveLength(1);
  expect(await deliver(h, event("pull_request.edited", A), event("pull_request.converted_to_draft", A, { draft: true }))).toEqual([]);
});

// One review per head.
test("a reopened PR at a reviewed head queues nothing", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), []);
  await posted(h, runOf(t));
  await deliver(h, event("pull_request.closed", A));
  expect(await deliver(h, event("pull_request.reopened", A))).toEqual([]);
  expect((await gate(h, A)).verdict).toBe("pass");
});

test("recording a done run again files nothing", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), [imp("f1")]);
  // The same check's end delivered again (with another result) records nothing more.
  await record(h, runOf(t), [imp("f1"), imp("f2")]);
  expect(await rows(h, `select id from ${T}.findings`)).toEqual([{ id: "f1" }]);
});


// An update of the install landing while a review ran changed the installed recipe under it: the receipt was refused and the
// mandatory review failed for good. The receipt binds the recipe the kernel launched the check with.
test("a review whose recipe was replaced while it ran is still recorded", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  const run = runOf(t);
  const check = (await rows(h, `select check_id from ${T}.runs where id = '${run}'`))[0]?.check_id;
  // The check was launched with a recipe that is no longer the installed one.
  await h.db.owner.pool.query(`update ${T}.runs set check_hash = 'an-older-recipe' where id = '${run}'`);
  await h.core.store.pool.query("update core.sandboxes set spec = jsonb_set(spec, '{recipe,hash}', '\"an-older-recipe\"') where id = $1", [check]);
  await record(h, run, []);
  expect(await rows(h, `select status from ${T}.runs where id = '${run}'`)).toEqual([{ status: "done" }]);
});
