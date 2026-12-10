// What legacy's reconcile and thread reads caught that no PR event of its own brings: a PR the feed's resync names but the module
// never saw, a retarget at the same head, a rename's old path, and an answer typed in a finding's own thread.
import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { render } from "../src/post.ts";
import { runId } from "../src/state.ts";
import { resultHash, signReceipt } from "../../../src/sandbox/index.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { deliverPr, finishCheck, newRuns, postOutcome, tick, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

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
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<unknown[]> {
  return deliverPr(x, events);
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
const gate = async (x: HostWorld, number: number, head: string) => {
  const r = await x.host.workers.invoke("code-review", "review:gate", { repo: REPO, number, head }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { verdict: string; reasons: { code: string }[] };
};

test("a resync reviews a PR the module never saw opened and a head it never saw pushed; at a repo's first look every open PR gets its opening review", async () => {
  h = await fresh({ code_review: WATCHED }, FILES, { title: "Add the widget", body: "It does one thing." });
  // First look: two open PRs, none announced. Each gets its opening review once.
  await deliver(h, event("github.resync", { open: [pr(7, A), pr(8, A)] }));
  await newRuns(h);
  expect(await rows(h, `select number, head, moment from ${T}.runs order by number`)).toEqual([{ number: 7, head: A, moment: "open" }, { number: 8, head: A, moment: "open" }]);
  expect(await rows(h, `select number, tier, intent from ${T}.prs order by number`)).toEqual([{ number: 7, tier: "standard", intent: "Add the widget\n\nIt does one thing." }, { number: 8, tier: "standard", intent: "Add the widget\n\nIt does one thing." }]);
  // A later resync changes nothing for what matches, reviews a PR opened while nobody watched, and a head pushed meanwhile.
  await deliver(h, event("github.resync", { open: [pr(7, A), pr(8, A)] }));
  expect((await newRuns(h)).length).toBe(0);
  await deliver(h, event("github.resync", { open: [pr(7, B), pr(8, A), pr(9, A, { author_kind: "outside" })] }));
  await newRuns(h);
  expect(await rows(h, `select number, head, moment from ${T}.runs order by number, head`)).toEqual([
    { number: 7, head: A, moment: "open" },
    { number: 7, head: B, moment: "push" },
    { number: 8, head: A, moment: "open" },
    { number: 9, head: A, moment: "open" },
  ]);
  expect((await gate(h, 9, A)).reasons.map((r) => r.code)).toEqual(["running"]);
  // A draft marked ready while nobody watched gets its opening review.
  await deliver(h, event("pull_request.opened", pr(10, A, { draft: true })));
  await deliver(h, event("github.resync", { open: [pr(7, B), pr(8, A), pr(9, A, { author_kind: "outside" }), pr(10, A)] }));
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

test("an author-kind change at the same head re-reads the row and tier from its edit and from a resync", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, SMALL);
  // An outsider's small change is sensitive under the default rules.
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  expect(await rows(h, `select tier, author, association, own, tier_head from ${T}.prs`)).toEqual([{ tier: "sensitive", author: "dev", association: "", own: false, tier_head: A }]);
  const sensitive = (await rows(h, `select count(*)::int as n from ${T}.runs where number = 7`))[0].n;
  // Re-judged as the install's own App at the same head: the row and tier re-read, and the edit queues no review.
  const edited = (await deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "agent" })))) as { tool?: string; args?: { state?: string } }[];
  // The head's old success never stands while the stricter tier is read: the edit's status is pending at once.
  expect(edited.some((e) => e?.tool === "github_commit_status" && e.args?.state === "pending")).toBe(true);
  expect(await rows(h, `select tier, author, association, own, tier_head, tier_config like '%:member' as restamped from ${T}.prs`)).toEqual([{ tier: "trivial", author: "dev", association: "", own: true, tier_head: A, restamped: true }]);
  expect((await rows(h, `select count(*)::int as n from ${T}.runs where number = 7`))[0].n).toBe(sensitive);
  expect(await rows(h, `select status, mandatory from ${T}.runs where number = 7`)).toEqual([{ status: "skipped", mandatory: false }]);
  // The same event again changes nothing.
  await deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "agent" })));
  expect(await rows(h, `select tier, author, association, own from ${T}.prs`)).toEqual([{ tier: "trivial", author: "dev", association: "", own: true }]);
  expect((await rows(h, `select count(*)::int as n from ${T}.runs where number = 7`))[0].n).toBe(sensitive);
  // The author kind returning names the sensitive tier again: the tick revives that same review as a required one.
  await deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "outside" })));
  await tick(h);
  expect(await rows(h, `select status <> 'skipped' as live, mandatory from ${T}.runs where number = 7`)).toEqual([{ live: true, mandatory: true }]);
  // A resync names the same author change for a PR it opens: the synthesized edit re-reads it too.
  await deliver(h, event("github.resync", { open: [pr(8, A, { author_kind: "outside" })] }));
  expect(await rows(h, `select tier, author, association, own from ${T}.prs where number = 8`)).toEqual([{ tier: "sensitive", author: "dev", association: "", own: false }]);
  await deliver(h, event("github.resync", { open: [pr(8, A, { author_kind: "agent" })] }));
  expect(await rows(h, `select tier, author, association, own, tier_head from ${T}.prs where number = 8`)).toEqual([{ tier: "trivial", author: "dev", association: "", own: true, tier_head: A }]);
  expect((await rows(h, `select count(*)::int as n from ${T}.runs where number = 8`))[0].n).toBe(1);
  // The same resync again synthesizes nothing.
  expect(await deliver(h, event("github.resync", { open: [pr(8, A, { author_kind: "agent" })] }))).toEqual([]);
});

test("a push review retired by a tier change comes back with it, and its failure gates again", async () => {
  const rules = AUTHOR_TIERS({ on_open: [], on_push: [], push_rounds: 0 });
  h = await fresh({ code_review: rules }, FILES);
  // An outsider's PR is sensitive: its opening review posts clean, so the head passes on the opening review alone.
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  const [opened] = await newRuns(h);
  const opening = opened!.markers[0]!.replace("review:", "");
  await finishCheck(h, opening, { findings: [] });
  await postOutcome(h, opening);
  expect((await gate(h, 7, A)).verdict).toBe("pass");
  // Its one push round runs and fails.
  await deliver(h, event("pull_request.synchronize", pr(7, B, { author_kind: "outside" })));
  const [pushed] = await newRuns(h);
  const push = pushed!.markers[0]!.replace("review:", "");
  await finishCheck(h, push, { findings: [] }, { verdict: "fail" });
  expect((await gate(h, 7, B)).reasons.map((r) => r.code)).toEqual(["failed"]);
  // The same head is re-judged a member: trivial names no push review, so the failed run stops gating.
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "agent" })));
  expect(await rows(h, `select mandatory from ${T}.runs where moment = 'push'`)).toEqual([{ mandatory: false }]);
  // Back to the outsider: the push review is required again, and its failure holds the head rather than the spent round passing it.
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "outside" })));
  expect(await rows(h, `select mandatory from ${T}.runs where moment = 'push'`)).toEqual([{ mandatory: true }]);
  expect((await gate(h, 7, B)).reasons.map((r) => r.code)).toEqual(["failed"]);
});

test("a by_tier edit that names a retired push review again restores it on the tick", async () => {
  h = await fresh({ code_review: AUTHOR_TIERS({ on_open: [], on_push: [], push_rounds: 0 }) }, FILES);
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  const [opened] = await newRuns(h);
  const opening = opened!.markers[0]!.replace("review:", "");
  await finishCheck(h, opening, { findings: [] });
  await postOutcome(h, opening);
  expect((await gate(h, 7, A)).verdict).toBe("pass");
  await deliver(h, event("pull_request.synchronize", pr(7, B, { author_kind: "outside" })));
  const [pushed] = await newRuns(h);
  await finishCheck(h, pushed!.markers[0]!.replace("review:", ""), { findings: [] }, { verdict: "fail" });
  // A second attempt from `aiden review` fails too, so the gate's retry is in backoff when the tier returns.
  await deliver(h, event("issue_comment.created", { number: 7, pr: true, author_kind: "owner" }, { author: "dev", text: "aiden review" }));
  const [commanded] = await newRuns(h);
  await finishCheck(h, commanded!.markers[0]!.replace("review:", ""), { findings: [] }, { verdict: "fail" });
  // A member at the same head: trivial names no push review, so its failure retires.
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "agent" })));
  expect(await rows(h, `select 1 from ${T}.runs where moment = 'push' and mandatory limit 1`)).toEqual([]);
  // The owner makes trivial require that push review; `by_tier` is not in the tier's stamp, so only the tick's owed pass restores it.
  const current = (await h.core.settings.read(h.ws, [{ kind: "setting", key: "code_review" }]))[0];
  const saved = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "setting", key: "code_review" }, value: AUTHOR_TIERS({ on_open: [GATE], on_push: [PUSH], push_rounds: 1 }), base: current?.rev ?? 0 }], "board");
  if ("code" in saved) throw new Error(`could not save code_review: ${saved.code}`);
  const out = (await tick(h)) as { tool?: string; args?: { state?: string } }[];
  expect(await rows(h, `select 1 from ${T}.runs where moment = 'push' and not mandatory limit 1`)).toEqual([]);
  // The restored failure is published at once, without waiting for a retry out of backoff.
  expect(out.find((e) => e.tool === "github_commit_status")?.args?.state).toBe("failure");
  expect((await gate(h, 7, B)).verdict).toBe("wait");
});

test("an answer in a finding's own thread closes it, from the PR's author or a member; a lookalike thread or a stranger closes nothing", async () => {
  // The opening review's run id is fixed by its head, moment and combo, so the github stand-in's threads can name it up front.
  const run = runId({ repo: REPO, number: 7, head: A, moment: "open", kind: "auto" }, GATE);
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
  const { body } = render({ repo: REPO, number: 7, head: A, run, partial: null, gated: true }, [{ id: "f9", severity: "important", path: "src/untouched.ts", line: 9, title: "body only", why: "w", evidence: "e" }], new Map());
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
  expect(JSON.parse(spec.previous).findings).toEqual([expect.objectContaining({ id: "f9", gating: true })]);
  // The PR's author answers by id: it closes, and the head's status follows.
  const out = await deliver(h, answerTop("dev", "outside", "by design: f9 the caller retries it"));
  expect(await rows(h, `select outcome, outcome_reason, outcome_by from ${T}.findings`)).toEqual([{ outcome: "dismissed", outcome_reason: "by design: the caller retries it", outcome_by: "reply:dev" }]);
  expect(out).toContainEqual(expect.objectContaining({ tool: "github_commit_status" }));
});

test("a classification computed from an older author kind never overwrites the newer tier at the same head", async () => {
  const rules = (outsider: Record<string, unknown>) => ({ repos: [{ repo: REPO, rules: [
    { when: outsider, tier: "sensitive" },
    { when: { author: "member" }, tier: "trivial" },
    { tier: "standard" },
  ], by_tier: { trivial: NONE, standard: NONE, sensitive: NONE } }] });
  h = await fresh({ code_review: rules({ author: "outsider" }) }, SMALL);
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "sensitive" }]);
  // New rules leave the stored tier under an older stamp, so the tick starts classifying the head again from the outsider row.
  const rev = (await h.core.settings.read(h.ws, [{ kind: "setting", key: "code_review" }]))[0]?.rev ?? 0;
  const saved = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "setting", key: "code_review" }, value: rules({ author: "outsider", lines_min: 0 }), base: rev }], "board");
  expect("code" in saved).toBe(false);
  const hold = 918_273;
  const before = (await rows(h, "select count(*)::int as n from mod_github.reads where tool = 'github_pr_files'"))[0].n;
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{hold}', $1::jsonb)", [String(hold)]);
  const lock = await h.db.owner.pool.connect();
  let stale: unknown;
  try {
    await lock.query("select pg_advisory_lock($1)", [hold]);
    stale = tick(h);
    // The tick's classification read the files and is held before its write.
    await until("the tick's classification to read the files", async () => ((await rows(h, "select count(*)::int as n from mod_github.reads where tool = 'github_pr_files'"))[0].n > before || undefined));
    await h.db.owner.pool.query("update mod_github.answers set f = f - 'hold'");
    // The later-starting classification carries the new author kind and finishes while the older one is still held.
    await deliver(h, event("pull_request.edited", pr(7, A, { author_kind: "agent" })));
    expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "trivial" }]);
  } finally {
    await lock.query("select pg_advisory_unlock($1)", [hold]).catch(() => undefined);
    lock.release();
  }
  await stale;
  // The stale write found the state it read gone: the newer tier and its stamp stand.
  expect(await rows(h, `select tier, tier_config like '%:member' as stamped from ${T}.prs`)).toEqual([{ tier: "trivial", stamped: true }]);
});

test("a push review a tier change retired comes back as the same required run, and its failure gates again", async () => {
  h = await fresh({ code_review: AUTHOR_TIERS(NONE) }, FILES);
  // An outsider's PR is sensitive: its opening review posts clean, so the head passes on it alone.
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  const [opened] = await newRuns(h);
  const opening = opened!.markers[0]!.replace("review:", "");
  await finishCheck(h, opening, { findings: [] });
  await postOutcome(h, opening);
  expect((await gate(h, 7, A)).verdict).toBe("pass");
  // Its one push round runs and fails.
  await deliver(h, event("pull_request.synchronize", pr(7, B, { author_kind: "outside" })));
  const [pushed] = await newRuns(h);
  const push = pushed!.markers[0]!.replace("review:", "");
  await finishCheck(h, push, { findings: [] }, { verdict: "fail" });
  expect((await gate(h, 7, B)).reasons.map((r) => r.code)).toEqual(["failed"]);
  // The same head is re-judged a member: trivial names no push review, so the failed run stops gating.
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "agent" })));
  expect(await rows(h, `select id, mandatory from ${T}.runs where moment = 'push'`)).toEqual([{ id: push, mandatory: false }]);
  // Back to the outsider: the exact attempt is required again, and its failure holds the head rather than the spent round passing it.
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "outside" })));
  expect(await rows(h, `select id, mandatory from ${T}.runs where moment = 'push'`)).toEqual([{ id: push, mandatory: true }]);
  expect((await gate(h, 7, B)).reasons.map((r) => r.code)).toEqual(["failed"]);
  expect(await rows(h, `select 1 from ${T}.runs where number = 7 and not mandatory and status <> 'skipped' limit 1`)).toEqual([]);
});

test("a failed push review retired while its PR was a draft gates again when the draft is marked ready", async () => {
  h = await fresh({ code_review: AUTHOR_TIERS(NONE) }, FILES);
  // An outsider's PR: its opening review posts clean, so the head would pass on it alone.
  await deliver(h, event("pull_request.opened", pr(7, A, { author_kind: "outside" })));
  const [opened] = await newRuns(h);
  const opening = opened!.markers[0]!.replace("review:", "");
  await finishCheck(h, opening, { findings: [] });
  await postOutcome(h, opening);
  // Its one push round runs and fails.
  await deliver(h, event("pull_request.synchronize", pr(7, B, { author_kind: "outside" })));
  const [pushed] = await newRuns(h);
  const push = pushed!.markers[0]!.replace("review:", "");
  await finishCheck(h, push, { findings: [] }, { verdict: "fail" });
  // A draft whose tier is re-judged a member's and back: the failed push review stays retired while the head is ineligible.
  await deliver(h, event("pull_request.converted_to_draft", pr(7, B, { author_kind: "outside", draft: true })));
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "agent", draft: true })));
  expect(await rows(h, `select mandatory from ${T}.runs where moment = 'push'`)).toEqual([{ mandatory: false }]);
  await deliver(h, event("pull_request.edited", pr(7, B, { author_kind: "outside", draft: true })));
  expect(await rows(h, `select mandatory from ${T}.runs where moment = 'push'`)).toEqual([{ mandatory: false }]);
  // The head's classification is cached at this stamp, so becoming ready must reconcile what the tier names without a re-read.
  await deliver(h, event("pull_request.ready_for_review", pr(7, B, { author_kind: "outside" })));
  expect(await rows(h, `select mandatory from ${T}.runs where moment = 'push'`)).toEqual([{ mandatory: true }]);
  expect((await gate(h, 7, B)).reasons.map((r) => r.code)).toEqual(["failed"]);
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
