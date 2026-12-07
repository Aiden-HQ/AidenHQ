// Behaviours the legacy code review had to fix, held in the new module: each test names the legacy fix it keeps.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { reviewWorld, type ReviewWorld } from "./world.ts";

let h: ReviewWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = "acme/app";
const FILES = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };
const T = '"mod_code-review"';

const AGENT = randomUUID();
async function tool(x: HostWorld, name: string, args: unknown, as: "agent" | "owner" = "agent") {
  const ref = as === "agent" ? { ws: x.ws, agent: AGENT, task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } : undefined;
  const r = await x.host.workers.invoke("code-review", `tool:code_review.${name}`, args, 20_000, { bound: { connection: "code_review", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

let pos = 100;
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({
  position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base_ref: "main", author_kind: "owner", draft: false, fork: false, ...over } },
});
type Effect = { kind: string; markers: string[] };
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<Effect[]> {
  const r = await x.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return (r.value as Effect[]).filter((e) => e.kind === "create_task");
}
const runOf = (t: Effect | undefined) => (t?.markers[0] ?? "").replace("review:", "");
type Verdict = { verdict: string; reasons: { code: string }[]; open_important: number };
const gate = async (x: HostWorld, head: string) => ((await tool(x, "code_review_gate", { repo: REPO, number: 7, head })) as { ok: Verdict }).ok;
const record = (x: HostWorld, run: string, findings: unknown[], fixed: string[] = []) => tool(x, "code_review_record", { run, result: { findings, fixed } });
const posted = (x: HostWorld, run: string) => tool(x, "code_review_posted", { run, state: "posted" });
const imp = (id: string) => ({ id, severity: "important", path: "src/a.ts", line: 3, title: `bug ${id}`, why: "w", evidence: "e" });
async function save(x: HostWorld, value: unknown) {
  const current = (await x.core.settings.read(x.ws, [{ kind: "setting", key: "code_review" }]))[0];
  const saved = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "code_review" }, value, base: current?.rev ?? 0 }], "board");
  if ("code" in saved) throw new Error(`could not save code_review: ${saved.code}`);
}

// Legacy d69ceda68 (#1846): every merge card sat at "classifying" after a rule change, with nothing to re-read the head.
test("a changed rule config reclassifies the head at the gate, not on the next push", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), []);
  await posted(h, runOf(t));
  expect((await gate(h, A)).verdict).toBe("pass");
  await save(h, { repos: [{ repo: REPO, rules: [{ when: { paths: ["docs/**"] }, tier: "trivial" }, { tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] });
  // The merge rule asks through the op (the module's own grant reads the files).
  const r = await h.host.workers.invoke("code-review", "review:gate", { repo: REPO, number: 7, head: A }, 20_000, {});
  expect(r).toMatchObject({ value: { verdict: "pass" } });
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "standard" }]);
});

// Legacy code-review-read.ts `own` was the instance's own login; the footer is text anyone can paste (552eec5b2, owner 2026-11-25).
test("a fork PR carrying the AidenHQ footer is still an outsider's", async () => {
  h = await reviewWorld({ code_review: { repos: [{ repo: REPO, forks: "auto" }] } }, FILES);
  await deliver(h, event("pull_request.opened", A, { fork: true, author_kind: "agent" }));
  expect(await rows(h, `select own, tier from ${T}.prs`)).toEqual([{ own: false, tier: "sensitive" }]);
});

// Legacy 6cfff9387 (#1358): the dismissal changed the verdict but left the old status on GitHub.
test("the owner's dismissal turns the head's status to success", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), [imp("f1")]);
  await posted(h, runOf(t));
  const last = (state: string) => until(`status ${state}`, async () => (await h!.db.owner.pool.query("select args->>'state' as state from core.writes where tool = 'github_commit_status' order by created_at desc limit 1")).rows.find((r) => r.state === state));
  await last("failure");
  expect(await tool(h, "code_review_dismiss", { repo: REPO, number: 7, id: "f1", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "f1" } });
  expect(await last("success")).toEqual({ state: "success" });
});

// Legacy 0bf058e8b, a83628fce: only the mandatory recheck lifts a blocker.
test("an advisory review's fixed list never closes a blocker; the mandatory recheck does", async () => {
  const both = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [{ engine: "codex", model: "m/gate", effort: "low", mandatory: true }, { engine: "codex", model: "m/advice", effort: "low" }] } } }] };
  h = await reviewWorld({ code_review: both }, FILES);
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

// Legacy 529e1e024, eb08f7819 (late outcomes): an answered finding keeps its outcome when a later review names it again.
test("a closed finding stays closed when a later review names it again", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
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

// Legacy fbe1b0cd6 (#1269), bc1364b92: a refused post never passes as reviewed.
test("a refused post holds the head with not_posted and a failing status", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), []);
  expect(await tool(h, "code_review_posted", { run: runOf(t), state: "refused", why: "GitHub refused the review" })).toMatchObject({ ok: { state: "refused" } });
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "not_posted" }] });
  await until("status failure", async () => (await h!.db.owner.pool.query("select 1 from core.writes where tool = 'github_commit_status' and args->>'state' = 'failure'")).rowCount);
});

// Legacy 45378135d (#1361): findings gate once posted.
test("a review's findings gate only once it is posted", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), [imp("f1")]);
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }], open_important: 0 });
  await posted(h, runOf(t));
  expect(await gate(h, A)).toMatchObject({ verdict: "wait", reasons: [{ code: "findings" }], open_important: 1 });
});

// Legacy a115030d3 (#1706), owner 2026-11-25: the tier is read per head, and a higher tier gets its full opening review.
test("a push that raises the tier queues that tier's opening review", async () => {
  const rules = { repos: [{ repo: REPO, rules: [{ when: { base: ["release"] }, tier: "sensitive" }, { tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };
  h = await reviewWorld({ code_review: rules }, FILES);
  await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.synchronize", B, { base_ref: "release" }));
  expect(await rows(h, `select tier, tier_head from ${T}.prs`)).toEqual([{ tier: "sensitive", tier_head: B }]);
  expect(await rows(h, `select head, moment, engine from ${T}.runs where head = '${B}' and moment = 'open'`)).toEqual([{ head: B, moment: "open", engine: "codex-native" }]);
});

// Legacy 4e4af606d: drafts and forks wait until asked.
test("a draft is reviewed only once ready; a fork waits under forks manual", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  expect(await deliver(h, event("pull_request.opened", A, { draft: true }))).toEqual([]);
  expect(await deliver(h, event("pull_request.ready_for_review", A))).toHaveLength(1);
  expect(await deliver(h, event("pull_request.opened", B, { number: 8, fork: true }))).toEqual([]);
});

// Legacy 0b5aee6cb, 45378135d: an edit that changes no code buys no review.
test("an edit queues no review", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  expect(await deliver(h, event("pull_request.opened", A))).toHaveLength(1);
  expect(await deliver(h, event("pull_request.edited", A), event("pull_request.converted_to_draft", A, { draft: true }))).toEqual([]);
});

// Legacy 7c7b977b2, d76dc50b1: one review per head.
test("a reopened PR at a reviewed head queues nothing", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await record(h, runOf(t), []);
  await posted(h, runOf(t));
  await deliver(h, event("pull_request.closed", A));
  expect(await deliver(h, event("pull_request.reopened", A))).toEqual([]);
  expect((await gate(h, A)).verdict).toBe("pass");
});

test("recording a done run again files nothing", async () => {
  h = await reviewWorld({ code_review: WATCHED }, FILES);
  const [t] = await deliver(h, event("pull_request.opened", A));
  expect(await record(h, runOf(t), [imp("f1")])).toMatchObject({ ok: { filed: 1 } });
  expect(await record(h, runOf(t), [imp("f1"), imp("f2")])).toMatchObject({ ok: { filed: 0, fixed: 0 } });
  expect(await rows(h, `select id from ${T}.findings`)).toEqual([{ id: "f1" }]);
});

// Open: ledger CR1, CR3, CR5 (the #3101 lane).
test.todo("CR1: a combo change after the opening review keeps the head's verdict and push rounds");
test.todo("CR3: `aiden review` on a PR re-queues its failed mandatory review");
test.todo("CR5: a push that only merges the base queues no push review");
