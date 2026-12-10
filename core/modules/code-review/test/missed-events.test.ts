// What legacy's reconcile and thread reads caught that no PR event of its own brings: a PR the feed's snapshot shows but the module
// never saw, a retarget at the same head, a rename's old path, and an answer typed in a finding's own thread.
import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { render } from "../src/post.ts";
import { runId } from "../src/state.ts";
import { checkInputKey } from "../../../src/kinds/index.ts";
import { resultHash, signReceipt } from "../../../src/sandbox/index.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { deliverPr, deliverState, finishCheck, newRuns, postOutcome, setLive, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const [A, B] = ["a", "b"].map((x) => x.repeat(40)) as [string, string];
const REPO = "acme/app";
const T = '"mod_code_review"';
const FILES = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
const SMALL = [
  { filename: "src/a.ts", additions: 3, deletions: 0 },
  { filename: "src/b.ts", additions: 3, deletions: 0 },
  { filename: "src/c.ts", additions: 2, deletions: 0 },
];
const GATE = { engine: "codex", model: "m/gate", effort: "low", mandatory: true };
const PUSH = { engine: "codex", model: "m/push", effort: "low", mandatory: true };
const NONE = { on_open: [], on_push: [], push_rounds: 0 };
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE] } } }] };
/** The rules by author kind: an outsider is sensitive, a member trivial (or the `trivial` config a journey names), all else standard. */
const AUTHOR_TIERS = (trivial: Record<string, unknown>) => ({ repos: [{ repo: REPO, rules: [
  { when: { author: "outsider" }, tier: "sensitive" },
  { when: { author: "member" }, tier: "trivial" },
  { tier: "standard" },
], by_tier: { trivial, standard: NONE, sensitive: { on_open: [GATE], on_push: [PUSH], push_rounds: 1 } } }] });

// Far above the event log's own positions: a handler keeps its deliveries by position, live ones included.
let pos = 13_000_000;
const pr = (number: number, head: string, over: Record<string, unknown> = {}) => ({ number, head, base: "e".repeat(40), base_ref: "main", author: "dev", author_kind: "owner", draft: false, fork: false, ...over });
const event = (kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data, ...extra } });
/** The feed's snapshot of the repo's open PRs (its fingerprint the PRs' own, as the feed's is). */
const snapshot = (prs: ReturnType<typeof pr>[]) => {
  const open = prs.map((p) => ({ number: p.number, head: p.head, base_ref: p.base_ref, draft: p.draft, fork: p.fork, author: p.author, author_kind: p.author_kind, labels: [], reviews: "", checks: { state: "none", failed: [] }, statuses: {} }));
  return { position: String(pos++), kind: "github.pr_state", body: { resource: REPO, data: { v: 1, reason: "change", fingerprint: JSON.stringify(open), at: "2026-12-10T00:00:00Z", default_branch: "main", default_tip: "", prs: open } } };
};
/** GitHub's live state of the PRs, as `pr_facts` reads it: each snapshot's PRs as they are now. */
const gitHubHas = (x: HostWorld, prs: ReturnType<typeof pr>[]) => setLive(x, Object.fromEntries(prs.map((p) => [p.number, { head: p.head, base_ref: p.base_ref, draft: p.draft, fork: p.fork, author: p.author }])));
/** GitHub as the snapshot shows it, then the snapshot: the module's passes until nothing is due now. */
async function shows(x: HostWorld, prs: ReturnType<typeof pr>[]): Promise<unknown[]> {
  await gitHubHas(x, prs);
  const out = await deliverState(x, [snapshot(prs)]);
  await until("no PR due now", async () => {
    out.push(...(await workPass(x)));
    return (await x.db.owner.pool.query(`select 1 from ${T}.due where ready_at <= now()`)).rowCount === 0 || undefined;
  }, 20_000);
  return out;
}
/** A batch of events and the work pass it asks for, then passes until nothing is due now: the live subscription's pass may hold a PR
 *  the test's pass skipped, so the PR's work is waited for, not assumed done. Returns every effect the test's passes filed. */
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<unknown[]> {
  const out = await deliverPr(x, events);
  await until("no PR or comment due now", async () => {
    out.push(...(await workPass(x)));
    return (await x.db.owner.pool.query(`select 1 from ${T}.due where ready_at <= now() union all select 1 from ${T}.inbox where ready_at <= now()`)).rowCount === 0 || undefined;
  }, 20_000);
  return out;
}
/** Saves the owner's code_review setting; its `settings.changed` marks every open PR due on the live subscription. */
async function saveRules(x: HostWorld, value: unknown): Promise<void> {
  const current = (await x.core.settings.read(x.ws, [{ kind: "setting", key: "code_review" }]))[0];
  const saved = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "code_review" }, value, base: current?.rev ?? 0 }], "board");
  if ("code" in saved) throw new Error(`could not save code_review: ${saved.code}`);
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
const gate = async (x: HostWorld, number: number, head: string) => {
  const r = await x.host.workers.invoke("code-review", "review:gate", { repo: REPO, number, head }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { verdict: string; reasons: { code: string }[] };
};

test("a snapshot reviews a PR the module never saw opened and a head it never saw pushed; at a repo's first look every open PR gets its opening review", async () => {
  h = await fresh({ code_review: WATCHED }, FILES, { title: "Add the widget", body: "It does one thing." });
  // First look: two open PRs, none announced. Each gets its opening review once.
  await shows(h, [pr(7, A), pr(8, A)]);
  await newRuns(h);
  expect(await rows(h, `select number, head, moment from ${T}.runs order by number`)).toEqual([{ number: 7, head: A, moment: "open" }, { number: 8, head: A, moment: "open" }]);
  expect(await rows(h, `select number, tier, intent from ${T}.prs order by number`)).toEqual([{ number: 7, tier: "standard", intent: "Add the widget\n\nIt does one thing." }, { number: 8, tier: "standard", intent: "Add the widget\n\nIt does one thing." }]);
  // A later snapshot changes nothing for what matches, and reads nothing from GitHub; it reviews a PR opened while nobody
  // watched, and a head pushed meanwhile.
  const reads = async () => (await rows(h, "select count(*)::int as n from mod_github.reads where tool = 'pr_facts'"))[0]?.n;
  const before = await reads();
  await shows(h, [pr(7, A), pr(8, A)]);
  expect((await newRuns(h)).length).toBe(0);
  expect(await reads()).toBe(before);
  await shows(h, [pr(7, B), pr(8, A), pr(9, A, { author_kind: "outside" })]);
  await newRuns(h);
  expect(await rows(h, `select number, head, moment from ${T}.runs order by number, head`)).toEqual([
    { number: 7, head: A, moment: "open" },
    // A's opening review never posted (the push skipped it), so B owes the PR's opening review: one head gets one review.
    { number: 7, head: B, moment: "open" },
    { number: 8, head: A, moment: "open" },
    { number: 9, head: A, moment: "open" },
  ]);
  expect((await gate(h, 9, A)).reasons.map((r) => r.code)).toEqual(["running"]);
  // A draft marked ready while nobody watched gets its opening review.
  await deliver(h, event("pull_request.opened", pr(10, A, { draft: true })));
  await shows(h, [pr(7, B), pr(8, A), pr(9, A, { author_kind: "outside" }), pr(10, A)]);
  await newRuns(h);
  expect(await rows(h, `select number from ${T}.runs where number = 10`)).toEqual([{ number: 10 }]);
});

test("a retarget at the same head reads the tier again and queues the mandatory opening review the new base's tier owes", async () => {
  const rules = { repos: [{ repo: REPO, rules: [{ when: { base: ["release"] }, tier: "sensitive" }, { tier: "standard" }], by_tier: { standard: { on_open: [], on_push: [], push_rounds: 0 }, sensitive: { on_open: [GATE], push_rounds: 0 } } }] };
  h = await fresh({ code_review: rules }, FILES);
  await deliver(h, event("pull_request.opened", pr(7, A)));
  await newRuns(h);
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "standard" }]);
  expect(await rows(h, `select 1 from ${T}.runs`)).toEqual([]);
  await deliver(h, event("pull_request.edited", { ...pr(7, A, { base_ref: "release" }), changed: "base" }));
  await newRuns(h);
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "sensitive" }]);
  expect(await rows(h, `select head, moment, mandatory from ${T}.runs`)).toEqual([{ head: A, moment: "open", mandatory: true }]);
  expect((await gate(h, 7, A)).reasons.map((r) => r.code)).toEqual(["running"]);
});

test("a rename's old path counts for the tier rules", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: "docs/ci.yml", previous_filename: ".github/workflows/ci.yml", additions: 3, deletions: 1 }]);
  await deliver(h, event("pull_request.opened", pr(7, A)));
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "sensitive" }]);
});

test("an author-kind change at the same head re-reads the row and tier from its edit and from a snapshot", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, SMALL);
  // An outsider's small change is sensitive under the default rules.
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  expect(await rows(h, `select tier, author, association, own, tier_head from ${T}.prs`)).toEqual([{ tier: "sensitive", author: "dev", association: "", own: false, tier_head: A }]);
  const [sensitive] = await rows(h, `select id from ${T}.runs where number = 7`);
  // Re-judged as the install's own App at the same head: the row and tier re-read; the sensitive review stops and the trivial tier's own opening review runs.
  const edited = (await deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "agent" })))) as { tool?: string; args?: { state?: string } }[];
  // The head's old success never stands while the stricter tier is read: the edit's status is pending at once.
  expect(edited.some((e) => e?.tool === "github_commit_status" && e.args?.state === "pending")).toBe(true);
  expect(await rows(h, `select tier, author, association, own, tier_head, tier_config like '%:member' as restamped from ${T}.prs`)).toEqual([{ tier: "trivial", author: "dev", association: "", own: true, tier_head: A, restamped: true }]);
  const live = (number: number) => rows(h, `select id, status <> 'skipped' as live from ${T}.runs where number = ${number} order by created_at, id`);
  const afterTrivial = await live(7);
  expect(afterTrivial).toHaveLength(2);
  expect(afterTrivial.find((r) => r.id === sensitive?.id)).toEqual({ id: sensitive?.id, live: false });
  expect(afterTrivial.filter((r) => r.live)).toHaveLength(1);
  // The same event again changes nothing.
  await deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "agent" })));
  expect(await rows(h, `select tier, author, association, own from ${T}.prs`)).toEqual([{ tier: "trivial", author: "dev", association: "", own: true }]);
  expect(await live(7)).toEqual(afterTrivial);
  // The author kind returning names the sensitive tier again: that same review runs again, and the trivial one stops.
  await deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "outside" })));
  expect((await live(7)).filter((r) => r.live)).toEqual([{ id: sensitive?.id, live: true }]);
  // A snapshot shows the same author change for a PR it brings in: the edit it missed re-reads it too.
  await shows(h, [pr(7, A, { author_kind: "outside" }), pr(8, A, { author_kind: "outside" })]);
  expect(await rows(h, `select tier, author, association, own from ${T}.prs where number = 8`)).toEqual([{ tier: "sensitive", author: "dev", association: "", own: false }]);
  await shows(h, [pr(7, A, { author_kind: "outside" }), pr(8, A, { author_kind: "agent" })]);
  expect(await rows(h, `select tier, author, association, own, tier_head from ${T}.prs where number = 8`)).toEqual([{ tier: "trivial", author: "dev", association: "", own: true, tier_head: A }]);
  expect((await live(8)).filter((r) => r.live)).toHaveLength(1);
  // The same state again marks nothing.
  expect(await shows(h, [pr(7, A, { author_kind: "outside" }), pr(8, A, { author_kind: "agent" })])).toEqual([]);
});

/** The newest started run at a head of PR 7. */
const newestAt = async (x: HostWorld, head: string) => {
  await newRuns(x);
  return until(`a started run at ${head.slice(0, 7)}`, async () => (await rows(x, `select id from ${T}.runs where number = 7 and head = '${head}' and status = 'running' and check_id is not null order by created_at desc limit 1`))[0]?.id as string | undefined, 20_000);
};

test("a failed push review stops gating while a tier change names no push review, and gates again when it does", async () => {
  h = await fresh({ code_review: AUTHOR_TIERS(NONE) }, FILES);
  // An outsider's PR is sensitive: its opening review posts clean, so the head passes on the opening review alone.
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  const opening = await newestAt(h, A);
  await finishCheck(h, opening, { findings: [] });
  await postOutcome(h, opening);
  expect((await gate(h, 7, A)).verdict).toBe("pass");
  // Its one push round runs and fails; the first retry runs at once and fails too, so the next waits out its backoff.
  await deliver(h, event("pull_request.synchronize", pr(7, B, { author_kind: "outside" })));
  const push = await newestAt(h, B);
  await finishCheck(h, push, { findings: [] }, { verdict: "fail" });
  const retry = await until("the first retry to start", async () => { const id = await newestAt(h, B); return id !== push ? id : undefined; }, 20_000);
  await finishCheck(h, retry, { findings: [] }, { verdict: "fail" });
  expect((await gate(h, 7, B)).reasons.map((r) => r.code)).toEqual(["failed"]);
  // The same head is re-judged a member: trivial names no review, so the failures stop gating.
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "agent" })));
  expect((await gate(h, 7, B)).verdict).toBe("pass");
  // Back to the outsider: the push review is owed again, and its failures hold the head rather than the spent round passing it.
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "outside" })));
  expect((await gate(h, 7, B)).reasons.map((r) => r.code)).toEqual(["failed"]);
  // Still in its backoff: no third attempt yet.
  expect(await rows(h, `select status from ${T}.runs where number = 7 and head = '${B}' and moment = 'push' order by created_at`)).toEqual([{ status: "failed" }, { status: "failed" }]);
});

test("a settings change reaches open PRs: a review the tier now names is queued, one it no longer names is stopped", async () => {
  h = await fresh({ code_review: AUTHOR_TIERS(NONE) }, FILES);
  // A member's PR is trivial, which names no review: it passes with none.
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "agent" })));
  expect(await rows(h, `select 1 from ${T}.runs where number = 7`)).toEqual([]);
  expect((await gate(h, 7, A)).verdict).toBe("pass");
  // The owner makes trivial require an opening review: the change marks the PR due, and the live pass queues and starts it.
  await saveRules(h, AUTHOR_TIERS({ on_open: [GATE], on_push: [], push_rounds: 0 }));
  const run = await newestAt(h, A);
  expect(await rows(h, `select moment, model, mandatory from ${T}.runs where id = '${run}'`)).toEqual([{ moment: "open", model: "m/gate", mandatory: true }]);
  expect((await gate(h, 7, A)).reasons.map((r) => r.code)).toEqual(["running"]);
  // And takes it back: the running review stops spending, and the head passes again.
  await saveRules(h, AUTHOR_TIERS(NONE));
  await until("the review to be stopped", async () => (await rows(h, `select 1 from ${T}.runs where id = '${run}' and status = 'skipped'`)).length === 1 || undefined, 20_000);
  expect((await gate(h, 7, A)).verdict).toBe("pass");
});

test("an answer in a finding's own thread closes it, from the PR's author or a member; a lookalike thread or a stranger closes nothing", async () => {
  // The opening review's run id is fixed by its head, moment and combo, so the github stand-in's threads can name it up front.
  const run = runId({ repo: REPO, number: 7, head: A, moment: "open", kind: "auto:main" }, GATE);
  const ours = { comment: 555, finding: "f1", first: `<!-- aidenhq-review-run: ${run} -->\n<!-- aidenhq-finding: f1 -->\nbug` };
  const lookalike = { comment: 556, finding: "f1", first: "<!-- aidenhq-finding: f1 --> quoted" };
  h = await fresh({ code_review: WATCHED }, FILES, {}, { pr: null }, { threads: [ours, lookalike] });
  await deliver(h, event("pull_request.opened", pr(7, A)));
  const [t] = await newRuns(h);
  expect(t?.markers[0]).toBe(`review:${run}`);
  await finishCheck(h, run, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] });
  await postOutcome(h, run);
  expect((await gate(h, 7, A)).reasons.map((r) => r.code)).toEqual(["findings"]);
  const reply = (author: string, kind: string, text: string, root = 555) => event("pull_request_review_comment.created", { number: 7, in_reply_to: root, author_kind: kind }, { author, text });
  // A thread whose first comment names no review of ours, and a stranger's answer in ours, close nothing.
  // A member without write access is no answerer either.
  await deliver(h, reply("dev", "owner", "fixed: moved the check", 556), reply("rando", "outside", "fixed: trust me"), reply("reader", "owner", "fixed: looks fine"));
  expect(await rows(h, `select outcome from ${T}.findings`)).toEqual([{ outcome: null }]);
  // The PR's author answers in the finding's own thread: it closes, and the head's status follows.
  const out = await deliver(h, reply("dev", "outside", "by design: the caller retries it"));
  expect(await rows(h, `select outcome, outcome_reason, outcome_by from ${T}.findings`)).toEqual([{ outcome: "dismissed", outcome_reason: "by design: the caller retries it", outcome_by: "reply:dev" }]);
  expect(out).toContainEqual(expect.objectContaining({ tool: "github_commit_status", args: expect.objectContaining({ sha: A, state: "success" }) }));
  expect((await gate(h, 7, A)).verdict).toBe("pass");
});
// One PR comment may answer several findings, and an answer that names its finding by title (after a sha) still closes it.
test("a PR comment holding several answers closes each, and a title names a finding when the id is no id", async () => {
  h = await fresh({ code_review: WATCHED }, FILES, {}, { pr: null });
  await deliver(h, event("pull_request.opened", pr(7, A)));
  const [t] = await newRuns(h);
  const run = t!.markers[0]!.replace("review:", "");
  const f = (id: string, title: string) => ({ id, severity: "important", path: "src/untouched.ts", line: 9, title, why: "w", evidence: "e" });
  await finishCheck(h, run, { findings: [f("f1", "first body only finding"), f("f2", "second body only finding"), f("f3", "third body only finding")] });
  await postOutcome(h, run);
  const top = (text: string) => event("issue_comment.created", { number: 7, pr: true, author_kind: "outside" }, { author: "dev", text });
  await deliver(h, top("```\nfixed: f1 an example\n```\n\nfixed: 900cb9085 Third body only finding"));
  expect(await rows(h, `select outcome from ${T}.findings where outcome is not null`)).toEqual([]);
  const out = await deliver(h, top("fixed: f1 moved the check.\nFixed in the next commit too.\n\nby design: f2 the caller retries it.\n\nfixed: 900cb9085 Third body only finding: guarded the null."));
  expect(await rows(h, `select id, outcome from ${T}.findings order by id`)).toEqual([{ id: "f1", outcome: "fixed" }, { id: "f2", outcome: "dismissed" }, { id: "f3", outcome: "fixed" }]);
  expect(out).toContainEqual(expect.objectContaining({ tool: "github_commit_status", args: expect.objectContaining({ state: "success" }) }));
});
// A title names a finding only whole and unambiguously: a sentence that starts with it, or a title two open findings share, closes nothing.
test("an answer by title closes nothing when the title only starts a sentence or two open findings share it", async () => {
  h = await fresh({ code_review: WATCHED }, FILES, {}, { pr: null });
  await deliver(h, event("pull_request.opened", pr(7, A)));
  const [t] = await newRuns(h);
  const run = t!.markers[0]!.replace("review:", "");
  const f = (id: string, title: string) => ({ id, severity: "important", path: "src/untouched.ts", line: 9, title, why: "w", evidence: "e" });
  await finishCheck(h, run, { findings: [f("g1", "null check"), f("g2", "twin finding"), f("g3", "twin finding"), f("g4", "retry timeout"), f("g5", "timeout")] });
  await postOutcome(h, run);
  const top = (text: string) => event("issue_comment.created", { number: 7, pr: true, author_kind: "outside" }, { author: "dev", text });
  await deliver(h, top("fixed: 900cb9085 null check was never the problem here\n\nfixed: 900cb9085 twin finding: done"));
  expect(await rows(h, `select outcome from ${T}.findings where outcome is not null`)).toEqual([]);
  await deliver(h, top("fixed: 900cb9085 Null check: guarded."));
  expect(await rows(h, `select id, outcome from ${T}.findings where outcome is not null`)).toEqual([{ id: "g1", outcome: "fixed" }]);
  // The longest title names the finding: a shorter one it starts with is not the fallback once the longer is closed.
  await deliver(h, top("fixed: 900cb9085 Retry timeout—raised the limit."), top("fixed: 900cb9085 Retry timeout: again."));
  expect(await rows(h, `select id from ${T}.findings where outcome is not null order by id`)).toEqual([{ id: "g1" }, { id: "g4" }]);
});
// A finding off the diff sits only in the review's body: it has no thread, so it is answered, and rechecked at the next push, by id.
test("a finding posted only in the review body is answered by a PR comment naming its id, and the next push's recheck carries it", async () => {
  const both = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE], on_push: [GATE] } } }] };
  h = await fresh({ code_review: both }, FILES, {}, { pr: null });
  await deliver(h, event("pull_request.opened", pr(7, A)));
  const [t] = await newRuns(h);
  const run = t!.markers[0]!.replace("review:", "");
  await finishCheck(h, run, { findings: [{ id: "f9", severity: "important", path: "src/untouched.ts", line: 9, title: "body only", why: "w", evidence: "e" }] });
  await postOutcome(h, run);
  // The review body shows the finding's id and the form of its answer.
  const { body } = render({ repo: REPO, number: 7, head: A, run, partial: null, gated: true }, [{ id: "f9", severity: "important", path: "src/untouched.ts", line: 9, title: "body only", why: "w", evidence: "e" }]);
  expect(body).toContain("fixed: f9 what changed");
  const answerTop = (author: string, kind: string, text: string) => event("issue_comment.created", { number: 7, pr: true, author_kind: kind }, { author, text });
  // A comment naming no open finding, a stranger's, and a member's without write access close nothing.
  await deliver(h, answerTop("dev", "owner", "fixed: 900cb9085 it is fine"), answerTop("dev", "owner", "    fixed: f9 an example in a code block"), answerTop("rando", "outside", "fixed: f9 trust me"), answerTop("reader", "owner", "fixed: f9 looks fine"));
  expect(await rows(h, `select outcome from ${T}.findings`)).toEqual([{ outcome: null }]);
  // A push: the recheck's spec carries the body finding, whether or not it ever had a thread.
  await deliver(h, event("pull_request.synchronize", pr(7, B)));
  const [again] = await newRuns(h);
  const check = (await rows(h, `select check_id from ${T}.runs where id = '${again!.markers[0]!.replace("review:", "")}'`))[0]?.check_id;
  const spec = (await h.core.store.pool.query("select spec->'spec'->>'previous' as previous from core.sandboxes where id = $1", [check])).rows[0];
  // The earlier findings travel as one check input file, named by its sha.
  const file = (await h.core.store.pool.query("select bytes from core.staged_files where key = $1", [checkInputKey(String(spec.previous))])).rows[0]?.bytes;
  expect(JSON.parse(Buffer.isBuffer(file) ? file.toString("utf8") : String(file)).findings).toEqual([expect.objectContaining({ id: "f9", gating: true })]);
  // The PR's author answers by id: it closes, and the head's status follows.
  const out = await deliver(h, answerTop("dev", "outside", "by design: f9 the caller retries it"));
  expect(await rows(h, `select outcome, outcome_reason, outcome_by from ${T}.findings`)).toEqual([{ outcome: "dismissed", outcome_reason: "by design: the caller retries it", outcome_by: "reply:dev" }]);
  expect(out).toContainEqual(expect.objectContaining({ tool: "github_commit_status" }));
});

test("a classification held while the author changes never leaves the older author's tier standing", async () => {
  const rules = (outsider: Record<string, unknown>) => ({ repos: [{ repo: REPO, rules: [
    { when: outsider, tier: "sensitive" },
    { when: { author: "member" }, tier: "trivial" },
    { tier: "standard" },
  ], by_tier: { trivial: NONE, standard: NONE, sensitive: NONE } }] });
  h = await fresh({ code_review: rules({ author: "outsider" }) }, SMALL);
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "sensitive" }]);
  const hold = 918_273;
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{hold}', $1::jsonb)", [String(hold)]);
  const lock = await h.db.owner.pool.connect();
  let edit: Promise<unknown[]> | undefined;
  try {
    await lock.query("select pg_advisory_lock($1)", [hold]);
    // New rules leave the stored tier under an older stamp: the settings change has the live pass classify the head again from the outsider row.
    await saveRules(h, rules({ author: "outsider", lines_min: 0 }));
    // Another pass may have read the files already: wait for the file read that is held on the lock itself.
    await until("the pass's classification to hold on the files read", async () => (await h.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'")).rows.length > 0 || undefined, 20_000);
    await h.db.owner.pool.query("update mod_github.answers set f = f - 'hold'");
    // The author changes while that classification is held: its event waits for the held pass's PR row.
    edit = deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "agent" })));
    // Released only once the edit waits on the held pass's lock, so the race is the one this test names.
    await until("the edit to wait on the held PR row", async () => (await h.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query not ilike '%pg_advisory%' and query ilike '%prs%'")).rows.length > 0 || undefined, 20_000);
  } finally {
    await lock.query("select pg_advisory_unlock($1)", [hold]).catch(() => undefined);
    lock.release();
  }
  await edit;
  // The held pass wrote the outsider's tier; the edit marked the PR due again, so the newer author's tier and its stamp stand.
  await until("the member's tier", async () => (await rows(h, `select 1 from ${T}.prs where tier = 'trivial' and tier_config like '%:member'`)).length === 1 || undefined, 20_000);
});

test("a starter whose check is refused after its run was re-queued fails only the attempt it claimed", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const spend = async (value: number) => {
    const subject = { kind: "setting" as const, key: "spend_day_usd" };
    const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
    const saved = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base: rev }], "board");
    expect("code" in saved).toBe(false);
  };
  const hold = await h.core.store.pool.connect();
  try {
    // The day limit refuses this check's envelope, and the starter waits where it would take it.
    await spend(0.005);
    await hold.query("select pg_advisory_lock(hashtext('core.spend.limits'))");
    const delivery = deliver(h, event("pull_request.opened", pr(7, A)));
    await until("the run to be claimed", async () => {
      const r = (await rows(h, `select status, check_id from ${T}.runs where number = 7`))[0];
      return (r?.status === "running" && r.check_id === null) || undefined;
    });
    // A tier change skipped that attempt and a later one re-queued it, and another starter already has the newer attempt and its check.
    await h.db.owner.pool.query(`update ${T}.runs set status = 'running', check_id = 'chk_newer', check_hash = 'newer', created_at = now(), started_at = now() where number = 7`);
    await hold.query("select pg_advisory_unlock(hashtext('core.spend.limits'))");
    await delivery;
    // The refused start touched nothing: the newer attempt is still the one running.
    expect(await rows(h, `select status, check_id from ${T}.runs where number = 7`)).toEqual([{ status: "running", check_id: "chk_newer" }]);
  } finally {
    await hold.query("select pg_advisory_unlock(hashtext('core.spend.limits'))").catch(() => undefined);
    hold.release();
    await spend(50);
  }
});

test("a starter whose link was refused never settles the run from that stale check", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  const spend = await h.core.store.pool.connect();
  const row = await h.db.owner.pool.connect();
  try {
    // The starter is held where it would lay its box, so the run can be claimed by a newer attempt first.
    await spend.query("select pg_advisory_lock(hashtext('core.spend.limits'))");
    const delivery = deliver(h, event("pull_request.opened", pr(7, A)));
    await until("the run to be claimed", async () => {
      const r = (await rows(h, `select status, check_id from ${T}.runs where number = 7`))[0];
      return (r?.status === "running" && r.check_id === null) || undefined;
    });
    // The newer attempt's claim holds the row while the older starter lays and links its check.
    await row.query("begin");
    await row.query(`select 1 from ${T}.runs where number = 7 for update`);
    await spend.query("select pg_advisory_unlock(hashtext('core.spend.limits'))");
    await until("the older attempt's check to be laid", async () => (await rows(h, "select count(*)::int as n from core.sandboxes where kind = 'check'"))[0].n === 1 || undefined);
    const stale = (await rows(h, "select id, spec from core.sandboxes where kind = 'check'"))[0];
    // It finishes clean before the link is tried: the newer attempt's row is the one stored, at a newer claim.
    const review = { findings: [] };
    const result = JSON.stringify(review);
    const receipt = signReceipt("receipt-signer-for-tests", {
      check: stale.id, repo: REPO, head: A, run: "code-review", judge: null, policy: null, hash: stale.spec.recipe.hash,
      verdict: "pass", ran: true, summary: "the code review came out", at: new Date().toISOString(), result: resultHash(result),
    });
    await h.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now(), result = $2, receipt = $3 where id = $1", [stale.id, JSON.stringify({ exitCode: 0, timedOut: false, verdict: null, result, log: "" }), JSON.stringify(receipt)]);
    await row.query(`update ${T}.runs set status = 'running', check_id = $1, check_hash = 'newer', created_at = now(), started_at = now() where number = 7`, [stale.id]);
    await row.query("commit");
    await delivery;
    // The link named the attempt it claimed and was refused: the stale check is stopped, and the newer attempt is still the one running.
    expect(await rows(h, `select status from ${T}.runs where number = 7`)).toEqual([{ status: "running" }]);
    expect(await rows(h, `select count(*)::int as n from ${T}.run_findings`)).toEqual([{ n: 0 }]);
    expect(await rows(h, `select posted from ${T}.runs where number = 7`)).toEqual([{ posted: null }]);
  } finally {
    await spend.query("select pg_advisory_unlock(hashtext('core.spend.limits'))").catch(() => undefined);
    await row.query("rollback").catch(() => undefined);
    spend.release();
    row.release();
  }
});

test("a snapshot only marks drift: an older one delivered after a newer edge rewinds nothing, and a replay marks nothing", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  await deliver(h, event("pull_request.opened", pr(7, A)));
  // The snapshot was taken before the push; its subscription delivers it after the push's edge.
  const old = snapshot([pr(7, A, { author_kind: "agent" })]);
  await deliver(h, event("pull_request.synchronize", pr(7, B)));
  await gitHubHas(h, [pr(7, B)]);
  await deliverState(h, [old]);
  await until("no PR due now", async () => { await workPass(h); return (await rows(h, `select 1 from ${T}.due where ready_at <= now()`)).length === 0 || undefined; }, 20_000);
  // GitHub's head and the newer edge's author kind stand.
  expect(await rows(h, `select head, association, own from ${T}.prs`)).toEqual([{ head: B, association: "MEMBER", own: false }]);
  // The same snapshot again is a replay: nothing is marked.
  await deliverState(h, [old]);
  expect(await rows(h, `select 1 from ${T}.due where drift`)).toEqual([]);
  // A newer snapshot that agrees with the row, then an older edge's other author word arriving late: the snapshot's stands.
  const late = event("pull_request.edited", { ...pr(7, B, { author_kind: "outside" }), changed: "author" });
  await gitHubHas(h, [pr(7, B)]);
  await deliverState(h, [snapshot([pr(7, B)])]);
  await deliver(h, late);
  expect(await rows(h, `select association from ${T}.prs`)).toEqual([{ association: "MEMBER" }]);
});

test("a close, a reopen and a lost status the edges never brought converge from the snapshot and GitHub's live state", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  await deliver(h, event("pull_request.opened", pr(7, A)));
  await deliver(h, event("pull_request.opened", pr(8, B)));
  // PR 8 closed with no edge: the snapshot no longer shows it, and GitHub says it is closed.
  await setLive(h, { 7: { head: A }, 8: { head: B, state: "CLOSED" } });
  await deliverState(h, [snapshot([pr(7, A)])]);
  await until("8 closed", async () => { await workPass(h); return (await rows(h, `select open from ${T}.prs where number = 8`))[0]?.open === false || undefined; }, 20_000);
  expect(await rows(h, `select status from ${T}.runs where number = 8 and status in ('queued', 'running')`)).toEqual([]);
  // Reopened with no edge: the snapshot shows it again, and GitHub says it is open.
  await shows(h, [pr(7, A), pr(8, B)]);
  expect(await rows(h, `select open from ${T}.prs where number = 8`)).toEqual([{ open: true }]);
  // A drift the live read finds already gone (GitHub is back at the row's head) changes nothing, and still fences what came before.
  await h.db.owner.pool.query(`update ${T}.prs set state_pos = null where number = 7`);
  await gitHubHas(h, [pr(7, A), pr(8, B)]);
  await deliverState(h, [snapshot([pr(7, B), pr(8, B)])]);
  await until("7 read live", async () => { await workPass(h); return (await rows(h, `select state_pos from ${T}.prs where number = 7 and state_pos is not null`)).length === 1 || undefined; }, 20_000);
  expect(await rows(h, `select head from ${T}.prs where number = 7`)).toEqual([{ head: A }]);
  // The status this module set at 7's head was lost: the snapshot shows another, and the pass sets it again.
  const [set] = await rows(h, `select head as status_head, state as status_state from ${T}.status_set where number = 7`);
  expect(set?.status_head).toBe(A);
  const again = snapshot([pr(7, A), pr(8, B)]);
  (again.body.data.prs[0] as { statuses: Record<string, string> }).statuses = { "aidenhq/review": set?.status_state === "failure" ? "success" : "failure" };
  // Read from what was filed: the live subscription's pass may be the one that sets it.
  const sets = async () => (await rows(h, `select count(*)::int as n from ${T}.deliveries, jsonb_array_elements(effects) e where e->>'tool' = 'github_commit_status' and e#>>'{args,sha}' = '${A}' and e#>>'{args,state}' = '${String(set?.status_state)}' and e->>'ref' = 'status:${REPO}#7'`))[0]?.n as number;
  const before = await sets();
  await deliverState(h, [again]);
  await until("the status set again", async () => { await workPass(h); return (await sets()) > before || undefined; }, 20_000);
});

test("a live read that fails keeps the drift and tries again", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  await setLive(h, { 7: "fail" });
  await deliverState(h, [snapshot([pr(7, A)])]);
  expect(await rows(h, `select drift, ready_at > now() as later from ${T}.due`)).toEqual([{ drift: true, later: true }]);
  expect(await rows(h, `select 1 from ${T}.prs`)).toEqual([]);
  await setLive(h, { 7: { head: A } });
  await h.db.owner.pool.query(`update ${T}.due set ready_at = now()`);
  await until("7 read and reviewed", async () => { await workPass(h); return (await rows(h, `select head from ${T}.runs where number = 7`)).length === 1 || undefined; }, 20_000);
});

test("a snapshot handled before its own pass's edges: the edges arriving after change nothing, and an older author word never rewinds the snapshot's", async () => {
  h = await fresh({ code_review: WATCHED }, FILES, { title: "Add the widget", body: "It does one thing." });
  await deliver(h, event("pull_request.opened", pr(7, A)));
  await newRuns(h);
  // One feed pass: 7 pushed, 8 opened by the agent (its edges first in the log, the snapshot last); the state subscription is first.
  const push = event("pull_request.synchronize", pr(7, B));
  const opened = event("pull_request.opened", pr(8, A, { author_kind: "outside" }), { text: "Add the widget\n\nIt does one thing." });
  await shows(h, [pr(7, B), pr(8, A, { author_kind: "agent" })]);
  await newRuns(h);
  const reviews = () => rows(h, `select number, head, moment from ${T}.runs order by number, head`);
  const after = await reviews();
  expect(after).toEqual([{ number: 7, head: A, moment: "open" }, { number: 7, head: B, moment: "open" }, { number: 8, head: A, moment: "open" }]);
  // The edges come after: no review is bought twice, and the older edge's author word leaves the snapshot's standing.
  await deliver(h, push, opened);
  await newRuns(h);
  expect(await reviews()).toEqual(after);
  expect(await rows(h, `select own, intent from ${T}.prs where number = 8`)).toEqual([{ own: true, intent: "Add the widget\n\nIt does one thing." }]);
});

test("a command on a PR the module has no row for yet waits for the live read that brings it in", async () => {
  // A fork under `forks: manual` gets no review by itself: only the command reviews it.
  h = await fresh({ code_review: { repos: [{ ...WATCHED.repos[0], forks: "manual" }] } }, FILES);
  await setLive(h, { 7: { head: A, fork: true } });
  await deliverPr(h, [event("issue_comment.created", { pr: true, number: 7, author_kind: "owner" }, { text: "aiden review" })]);
  await until("the row read live", async () => { await workPass(h); return (await rows(h, `select head from ${T}.prs where number = 7`)).length === 1 || undefined; }, 20_000);
  expect(await rows(h, `select 1 from ${T}.inbox`)).toHaveLength(1);
  expect(await rows(h, `select 1 from ${T}.runs`)).toEqual([]);
  // The PR's own events, logged before that live read, arrive late: GitHub's head stands, and the feed's author word is taken.
  // (The live read's pass position, made known: the live subscription's own pass may be the one that read it.)
  await h.db.owner.pool.query(`update ${T}.prs set state_pos = 650000`);
  await deliverPr(h, [{ ...event("pull_request.opened", pr(7, A, { author_kind: "owner", fork: true })), position: "640001" }, { ...event("pull_request.synchronize", pr(7, B, { author_kind: "owner", fork: true })), position: "640002" }]);
  expect(await rows(h, `select head, association, author_pos::int as at from ${T}.prs`)).toEqual([{ head: A, association: "MEMBER", at: 640002 }]);
  await h.db.owner.pool.query(`update ${T}.inbox set ready_at = now()`);
  await until("the command handled", async () => { await workPass(h); return (await rows(h, `select 1 from ${T}.inbox`)).length === 0 || undefined; }, 20_000);
  expect(await rows(h, `select count(*)::int as n from ${T}.runs where number = 7 and head = '${A}' and kind = 'command'`)).toEqual([{ n: 1 }]);
});

test("a PR event logged after the snapshot that marked a drift brings the facts: no live read is owed", async () => {
  h = await fresh({ code_review: WATCHED }, FILES);
  await deliver(h, event("pull_request.opened", pr(7, A)));
  await setLive(h, { 7: "fail" });
  await deliverState(h, [snapshot([pr(7, B)])]);
  expect(await rows(h, `select drift from ${T}.due where number = 7`)).toEqual([{ drift: true }]);
  // GitHub can't be read, but the push's own event, logged after the snapshot, says where the PR is.
  await h.db.owner.pool.query(`update ${T}.due set ready_at = now()`);
  await deliver(h, event("pull_request.synchronize", pr(7, B)));
  expect(await rows(h, `select head from ${T}.prs where number = 7`)).toEqual([{ head: B }]);
  expect(await rows(h, `select 1 from ${T}.runs where number = 7 and head = '${B}'`)).toHaveLength(1);
});
