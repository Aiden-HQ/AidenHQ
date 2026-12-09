// Behaviours the legacy code review had to fix, held in the new module.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { finishCheck, newRuns, postOutcome, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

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

let pos = 100;
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({
  position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false, ...over } },
});
type Effect = { kind: string; markers: string[] };
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<Effect[]> {
  const r = await x.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return [...(r.value as Effect[]).filter((e) => e.kind === "create_task"), ...(await newRuns(x))];
}
const runOf = (t: Effect | undefined) => (t?.markers[0] ?? "").replace("review:", "");
type Verdict = { verdict: string; reasons: { code: string }[]; open_important: number };
const gate = async (x: HostWorld, head: string) => ((await tool(x, "code_review_gate", { repo: REPO, number: 7, head })) as { ok: Verdict }).ok;
const record = (x: HostWorld, run: string, findings: unknown[], fixed: string[] = []) => finishCheck(x, run, { findings, fixed });
const posted = (x: HostWorld, run: string) => postOutcome(x, run);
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
  await posted(h, runOf(t));
  const last = (state: string) => until(`status ${state}`, async () => (await h!.db.owner.pool.query("select args->>'state' as state from core.writes where tool = 'github_commit_status' order by created_at desc limit 1")).rows.find((r) => r.state === state));
  await last("failure");
  expect(await tool(h, "code_review_dismiss", { repo: REPO, number: 7, id: "f1", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "f1" } });
  expect(await last("success")).toEqual({ state: "success" });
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
  await postOutcome(h, runOf(t), "refused", "GitHub refused the review");
  expect(await rows(h, `select posted, why from ${T}.runs`)).toEqual([{ posted: "refused", why: "GitHub refused the review" }]);
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "not_posted" }] });
  await until("status failure", async () => (await h!.db.owner.pool.query("select 1 from core.writes where tool = 'github_commit_status' and args->>'state' = 'failure'")).rowCount);
});

// Findings gate once posted, never before.
test("a review's findings gate only once it is posted", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), [imp("f1")]);
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }], open_important: 0 });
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


// An update of the install while a review ran changed the recipe under it: the review's receipt was refused and the mandatory
// review failed for good, for a person or Ship to retrigger.
test("a review whose recipe changed under it starts over on the new recipe, as the same run", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  const run = runOf(t);
  const first = (await rows(h, `select check_id, created_at from ${T}.runs where id = '${run}'`))[0];
  const before = first?.check_id;
  // The recipe the check ran under is no longer the installed one.
  await h.db.owner.pool.query(`update ${T}.runs set check_hash = 'an-older-recipe' where id = '${run}'`);
  await h.core.store.pool.query("update core.sandboxes set spec = jsonb_set(spec, '{recipe,hash}', '\"an-older-recipe\"') where id = $1", [before]);
  await finishCheck(h, run, { findings: [] });
  await until("the run to start again", async () => (await rows(h!, `select 1 from ${T}.runs where id = '${run}' and status = 'running' and check_id is not null and check_id <> '${before}'`)).length === 1 || undefined, 20_000);
  expect(await rows(h, `select status, why from ${T}.runs where id = '${run}'`)).toEqual([{ status: "running", why: null }]);
  // Its place in the PR's order is kept: a newer review still outranks it.
  expect((await rows(h, `select created_at from ${T}.runs where id = '${run}'`))[0]?.created_at).toEqual(first?.created_at);
  await record(h, run, []);
  expect(await rows(h, `select status from ${T}.runs where id = '${run}'`)).toEqual([{ status: "done" }]);
});
