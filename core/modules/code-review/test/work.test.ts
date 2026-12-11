// The module's work pass and its tick: reviews superseded by a newer head, a crash between a check and its record, waits past
// their bound (src/stuck.ts), and the pass's call budget (a read that would cross the reserve stops the item and keeps its pages).
import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, deliverPr, dueNow, finishCheck, newRuns, postOutcome, reads, resetReviewWorld, setLive, setPages, setSetupSlow, setSlow, setThreadPages, setThreadSlow, settle, tick, workPass, type ReviewWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
const E = "e".repeat(40);
const F = "f".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';
const FILES = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
const GATE = { engine: "codex", model: "m/gate", effort: "low", mandatory: true };
const watched = (standard: Record<string, unknown>) => ({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard } }] } });
const STUCK = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE] } } }] };

// Far above the event log's own positions: a handler keeps its deliveries by position, live ones included.
let pos = 14_000_000;
const pr = (number: number, head: string, over: Record<string, unknown> = {}) => ({ number, head, base: E, base_ref: "main", author: "dev", author_kind: "owner", draft: false, fork: false, ...over });
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data: pr(7, head, over) } });
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<string[]> {
  await deliverPr(x, events);
  return (await newRuns(x)).map((e) => e.markers[0]!.replace("review:", ""));
}
const runs = async (x: HostWorld) => (await x.db.owner.pool.query(`select head, moment, status, why from ${T}.runs order by created_at, id`)).rows;
const gate = async (x: HostWorld, head: string) => {
  const r = await x.host.workers.invoke("code-review", "review:gate", { repo: REPO, number: 7, head }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { verdict: string; reasons: { code: string }[] };
};
const isEmit = (v: unknown, kind: string) => typeof v === "object" && v !== null && "kind" in v && v.kind === "emit" && "event" in v && v.event === kind;

// --- A new head supersedes the reviews of older heads (legacy), and one head gets one review.
test("a push supersedes the review of the head it replaced: it posts nothing, and the newest head gets the push round", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  const [open] = await deliver(h, event("pull_request.opened", A));
  await finishCheck(h, open!, { findings: [] });
  await postOutcome(h, open!);
  await deliver(h, event("pull_request.synchronize", B));
  // B's push review is started and linked to its box before C arrives.
  const linked = async (head: string) => String((await h.db.owner.pool.query(`select id from ${T}.runs where head = $1 and check_id is not null`, [head])).rows[0]?.id);
  const atB = await linked(B);
  // C comes in its own delivery while B's push review runs: B's is superseded and C gets the one push round.
  await deliver(h, event("pull_request.synchronize", C));
  const atC = await linked(C);
  expect(await runs(h)).toEqual([
    { head: A, moment: "open", status: "done", why: null },
    { head: B, moment: "push", status: "skipped", why: "superseded: a newer head is being reviewed" },
    { head: C, moment: "push", status: "running", why: null },
  ]);
  // Its box is stopped, to save the spend; the head's own review keeps running.
  const stops = async () => (await h!.db.owner.pool.query("select r.head, s.stop_reason from core.sandboxes s join \"mod_code_review\".runs r on r.check_id = s.id order by r.created_at, r.id")).rows;
  expect(await stops()).toEqual([{ head: A, stop_reason: null }, { head: B, stop_reason: "superseded" }, { head: C, stop_reason: null }]);
  // B's check still ends: its result is never recorded or posted.
  const late = (await finishCheck(h, atB, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] })) as { tool?: string }[];
  expect(late.filter((e) => e.tool === "github_pr_review")).toEqual([]);
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.findings`)).rows).toEqual([{ n: 0 }]);
  expect((await gate(h, C)).reasons.map((r) => r.code)).toEqual(["running"]);
  await finishCheck(h, atC, { findings: [] });
  await postOutcome(h, atC);
  expect((await gate(h, C)).verdict).toBe("pass");
});

test("a push supersedes an opening review still running: it never posts, and the new head gets its own opening review", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  // GitHub takes a review only at the PR's current head, so A's opening review can never post: it is skipped, its box stopped,
  // and B owes the PR's opening review (none was posted), not a push round.
  await deliver(h, event("pull_request.synchronize", B));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "skipped", why: "superseded: a newer head is being reviewed" }, { head: B, moment: "open", status: "running", why: null }]);
  expect((await h.core.store.pool.query("select stop_reason from core.sandboxes where kind = 'check' order by created_at")).rows).toEqual([{ stop_reason: "superseded" }, { stop_reason: null }]);
  expect((await gate(h, B)).reasons.map((r) => r.code)).toEqual(["running"]);
  // A force-push back to A reviews A again: its superseded run is queued afresh, and its old check no longer names it.
  await deliver(h, event("pull_request.synchronize", A));
  expect(await runs(h)).toEqual([{ head: B, moment: "open", status: "skipped", why: "superseded: a newer head is being reviewed" }, { head: A, moment: "open", status: "running", why: null }]);
});

test("a draft marked ready with a new push gets one review on that head, whichever event comes first", async () => {
  for (const order of [["pull_request.synchronize", "pull_request.ready_for_review"], ["pull_request.ready_for_review", "pull_request.synchronize"]]) {
    h = await fresh(watched({ push_rounds: 1 }), FILES);
    expect(await deliver(h, event("pull_request.opened", A, { draft: true }))).toEqual([]);
    expect(await deliver(h, ...order.map((k) => event(k, B)))).toHaveLength(1);
    expect(await runs(h)).toEqual([{ head: B, moment: "open", status: "running", why: null }]);
  }
});

test("a PR closed or merged while its review runs stops it and drops its result; a queued review of a closed PR never starts", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  const [open] = await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.closed", A, { merged: true }));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "skipped", why: "the PR was merged" }]);
  expect((await h.db.owner.pool.query("select stop_reason from core.sandboxes where kind = 'check'")).rows).toEqual([{ stop_reason: "superseded" }]);
  // Its check still ends: the result is neither recorded nor posted.
  const late = (await finishCheck(h, open!, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] })) as { tool?: string }[];
  expect(late.filter((e) => e.tool === "github_pr_review")).toEqual([]);
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.findings`)).rows).toEqual([{ n: 0 }]);
  // A review queued before the close and not yet started is skipped when the starter next runs, and starts no box.
  await h.db.owner.pool.query(`insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status) values ('queued-1', $1, 7, $2, 'push', 'auto', 'codex', 'm', 'low', true, 'queued')`, [REPO, B]);
  // Another PR's event runs the starter (that PR gets its own review).
  await deliver(h, event("pull_request.edited", A, { number: 8 }));
  expect((await h.db.owner.pool.query(`select status, why, check_id from ${T}.runs where id = 'queued-1'`)).rows).toEqual([{ status: "skipped", why: "the PR was closed", check_id: null }]);
});

test("a PR reopened at the head its close cut short gets that review again", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.closed", A));
  expect((await runs(h)).map((r) => r.status)).toEqual(["skipped"]);
  await deliver(h, event("pull_request.reopened", A));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "running", why: null }]);
});

// --- A crash between the kernel starting a run's check and the run recording it must not start a second paid check on reclaim.
test("a reclaim after a crash between checks.run and the record update finds the first check", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  const checks = async () => (await h.core.store.pool.query("select id from core.sandboxes where kind = 'check' order by id")).rows.map((r) => String(r.id));
  const first = await checks();
  expect(first).toHaveLength(1);
  // The crash: the check exists, but the run never recorded it and its claim has gone stale.
  await h.db.owner.pool.query(`update ${T}.runs set check_id = null, check_hash = null, status = 'running', started_at = now() - interval '20 minutes'`);
  await deliver(h, event("pull_request.opened", A));
  expect(await checks()).toEqual(first);
  expect((await h.db.owner.pool.query(`select check_id from ${T}.runs`)).rows.map((r) => r.check_id)).toEqual(first);
});

// --- Code review's waits past their bound: each its own incident for the fleet's settler, raised once a tick, never again for the same episode, and resolved only on observed progress.
/** This module's incidents of PR 7, as the kernel keeps them: one task per cause. */
const incidents = async () => (await h.core.store.pool.query("select substr(m.marker, length('incident:code-review|') + 1) as cause, t.status from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker like 'incident:code-review|pr:acme/app/7:%' order by m.marker")).rows as { cause: string; status: string }[];
const open = async () => (await incidents()).filter((i) => i.status === "open").map((i) => i.cause);

test("a review waiting past its bound raises one incident, a replay raises nothing, and progress resolves it", async () => {
  h = await fresh({ code_review: STUCK }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await newRuns(h);
  const run = String((await h.db.owner.pool.query(`select id from ${T}.runs where status = 'running' and check_id is not null`)).rows[0]?.id);
  // Running, but within its bound: nothing is raised.
  await tick(h);
  expect(await incidents()).toEqual([]);
  // Running far past anything the check takes: one incident, never critical, and the next tick raises no other.
  await h.db.owner.pool.query(`update ${T}.runs set started_at = now() - interval '5 hours', created_at = now() - interval '5 hours'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  await tick(h);
  expect(await incidents()).toHaveLength(1);
  // The review ends but its post is not confirmed yet: still the same owed review, the same incident, nothing resolved.
  await finishCheck(h, run, { findings: [] });
  await workPass(h);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  // Its post lands: the review is no longer owed, and the incident is resolved.
  await postOutcome(h, run);
  await settle(h);
  expect((await h.db.owner.pool.query(`select 1 from ${T}.runs where posted = 'posted'`)).rowCount).toBe(1);
  await tick(h);
  expect(await open()).toEqual([]);
  expect(await incidents()).toEqual([{ cause: "pr:acme/app/7:review-open", status: "done" }]);
});

test("a stuck review's incident is resolved when the PR's head moves on", async () => {
  h = await fresh({ code_review: STUCK }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await newRuns(h);
  await h.db.owner.pool.query(`update ${T}.runs set started_at = now() - interval '5 hours', created_at = now() - interval '5 hours'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  await deliverPr(h, [event("pull_request.synchronize", B)]);
  await workPass(h);
  await tick(h);
  expect(await open()).toEqual([]);
});

test("a review one reviewer posted does not hide the wait of another mandatory reviewer", async () => {
  const two = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE, { ...GATE, model: "m/second" }] } } }] };
  h = await fresh({ code_review: two }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await newRuns(h);
  await h.db.owner.pool.query(`update ${T}.runs set created_at = now() - interval '5 hours'`);
  // The first reviewer's review posted (later than the second's attempt); the second is still owed.
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', posted = 'posted', created_at = now() - interval '4 hours' where model = 'm/gate'`);
  await h.db.owner.pool.query(`update ${T}.runs set status = 'running', started_at = now() - interval '5 hours' where model = 'm/second'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
});

test("the incident stays open while another mandatory review is still owed after the oldest one posts", async () => {
  const two = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE, { ...GATE, model: "m/second" }] } } }] };
  h = await fresh({ code_review: two }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await newRuns(h);
  await h.db.owner.pool.query(`update ${T}.runs set status = 'running', started_at = now() - interval '6 hours', created_at = now() - interval '5 hours'`);
  await h.db.owner.pool.query(`update ${T}.runs set created_at = now() - interval '6 hours' where model = 'm/gate'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  // The older review posts; the other is still owed from a later start: the same stuck PR, the incident stays.
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', posted = 'posted' where model = 'm/gate'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
});

// --- A resumed classification reads cached diff pages only for the base GitHub is diffing now.
test("a base branch that moved after a pass cached its pages is read again from the new base", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: "src/a.ts", additions: 1, deletions: 0 }]);
  await h.db.owner.pool.query(
    `insert into ${T}.prs (repo, number, head, base_ref, author, association, intent, author_pos) values ($1, 7, $2, 'main', 'dev', 'MEMBER', 'Add the widget', 0)`,
    [REPO, A],
  );
  await h.db.owner.pool.query(`insert into ${T}.due (repo, number, drift) values ($1, 7, true)`, [REPO]);
  await setLive(h, { 7: { head: A, base: E, base_ref: "main", draft: false, fork: false, author: "dev" } });
  await setPages(h, [
    { files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/b.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/c.ts", additions: 1, deletions: 0 }] },
  ]);
  // Each diff read takes 4 s: two fit a 25 s call's 10 s of room, a third does not.
  await setSlow(h, 4_000);
  await tick(h, 25_000);
  expect((await h.db.owner.pool.query(`select distinct base from ${T}.diff_cache`)).rows).toEqual([{ base: E }]);
  // The base advances (its tip moves) while the cached pages stay: the continuation must not mix them with the new diff.
  await setLive(h, { 7: { head: A, base: F, base_ref: "main", draft: false, fork: false, author: "dev" } });
  await tick(h, 25_000);
  expect((await h.db.owner.pool.query(`select distinct base from ${T}.diff_cache order by base`)).rows).toEqual([{ base: E }, { base: F }]);
  // With its pages read against the live base, the head finishes from the cache.
  await setSlow(h, 0);
  await tick(h);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: A }]);
  expect(await dueNow(h, REPO, 7)).toBe(false);
}, 60_000);

// --- The work pass's delivery budget: a read that would cross the call's reserve stops the item, and the pages it already read stay for the continuation.
test("a pass stops inside an item at the reserve, keeps the pages read and resumes without reading them again", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: "src/a.ts", additions: 1, deletions: 0 }]);
  // A drifted PR whose row agrees with GitHub's live facts; its head's diff is three pages.
  await h.db.owner.pool.query(
    `insert into ${T}.prs (repo, number, head, base_ref, author, association, intent, author_pos) values ($1, 7, $2, 'main', 'dev', 'MEMBER', 'Add the widget', 0)`,
    [REPO, A],
  );
  await h.db.owner.pool.query(`insert into ${T}.due (repo, number, drift) values ($1, 7, true)`, [REPO]);
  await setLive(h, { 7: { head: A, base_ref: "main", draft: false, fork: false, author: "dev" } });
  await setPages(h, [
    { files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/b.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/c.ts", additions: 1, deletions: 0 }] },
  ]);
  // Each diff read takes 4 s: two fit a 25 s call's 10 s of room, a third does not.
  await setSlow(h, 4_000);
  // The live read is the drift item: it settles the row and asks for the next item, which reads its first two pages.
  const first: unknown = await tick(h, 25_000);
  expect(Array.isArray(first) && first.some((e) => isEmit(e, "code-review.due"))).toBe(true);
  expect(await dueNow(h, REPO, 7)).toBe(true);
  expect((await h.db.owner.pool.query(`select state_pos is not null as read, tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ read: true, tier_head: null }]);
  expect((await h.db.owner.pool.query(`select kind, page from ${T}.diff_cache where repo = $1 and number = 7 order by kind, page`, [REPO])).rows).toEqual([
    { kind: "files", page: 0 },
    { kind: "files", page: 1 },
  ]);
  expect([await reads(h, "pr_facts"), await reads(h, "github_pr_files")]).toEqual([1, 3]);
  // The continuation reads the last page and the patch, and finishes the head without reading its first pages again.
  await tick(h, 25_000);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: A }]);
  expect(await dueNow(h, REPO, 7)).toBe(false);
  expect([await reads(h, "pr_facts"), await reads(h, "github_pr_files")]).toEqual([2, 5]);
}, 60_000);

// --- Progress a stopped pass made before its reads is kept: a queued run's setup files and a reply's thread pages carry over.
test("a setup read that runs past the reserve is not cached as an empty setup", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [], {}, { pr: { number: 9, files: { ".deepsec/deepsec.config.ts": "export default {};\n" } } });
  await h.db.owner.pool.query(
    `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why)
     values ('cr-audit-slow', $1, 0, $2, 'open', 'oneoff', 'deepsec', 'deepsec', 'medium', true, 'queued', 'audit:sec.deepsec')`,
    [REPO, A],
  );
  // The read takes 16 s against a 30 s call's 15 s of room: it stops the start instead of caching an empty setup.
  await setSetupSlow(h, 16_000);
  await tick(h, 30_000);
  expect((await h.db.owner.pool.query(`select status, check_id from ${T}.runs where id = 'cr-audit-slow'`)).rows).toEqual([{ status: "queued", check_id: null }]);
  expect((await h.db.owner.pool.query(`select 1 from ${T}.spec_cache where run = 'cr-audit-slow' and piece = 'setup'`)).rowCount).toBe(0);
  expect(await reads(h, "setup_pending")).toBe(1);
  // The continuation reads the setup PR again, with room, and hands its files to the run.
  await setSetupSlow(h, 0);
  await tick(h, 30_000);
  const started = (await h.db.owner.pool.query(`select check_id from ${T}.runs where id = 'cr-audit-slow'`)).rows[0];
  expect(typeof started?.check_id).toBe("string");
  const spec = (await h.core.store.pool.query("select spec from core.sandboxes where id = $1", [started.check_id])).rows[0]?.spec as { spec: Record<string, string> } | undefined;
  expect(JSON.parse(spec?.spec.setup_files ?? "{}")).toEqual({ ".deepsec/deepsec.config.ts": "export default {};\n" });
  expect(await reads(h, "setup_pending")).toBe(2);
}, 60_000);

test("a deepsec run starts from the setup files its setup PR was filed with, without a live read", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } });
  // A setup PR already filed its small files: the start hands them in from its own row.
  await h.db.owner.pool.query(`insert into ${T}.setups (repo, answer, files) values ($1, 'delivered', $2::jsonb)`, [
    REPO,
    JSON.stringify({ ".deepsec/deepsec.config.ts": "export default {};\n", ".deepsec/package.json": "{}\n" }),
  ]);
  await h.db.owner.pool.query(
    `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why)
     values ('cr-audit', $1, 0, $2, 'open', 'oneoff', 'deepsec', 'deepsec', 'medium', true, 'queued', 'audit:sec.deepsec')`,
    [REPO, A],
  );
  // A setup PR read that takes 20 s would leave the start no room; the stored files mean it is never asked.
  await setSetupSlow(h, 20_000);
  await tick(h, 30_000);
  const run = (await h.db.owner.pool.query(`select check_id from ${T}.runs where id = 'cr-audit'`)).rows[0];
  expect(typeof run?.check_id).toBe("string");
  const spec = (await h.core.store.pool.query("select spec from core.sandboxes where id = $1", [run.check_id])).rows[0]?.spec as { spec: Record<string, string> } | undefined;
  // Only the files a check spec may carry; the setup PR's package.json stays in the PR.
  expect(JSON.parse(spec?.spec.setup_files ?? "{}")).toEqual({ ".deepsec/deepsec.config.ts": "export default {};\n" });
  expect(await reads(h, "setup_pending")).toBe(0);
}, 30_000);

test("a finding reply on a later thread page is found across passes instead of restarting the lookup", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [], {}, { pr: null });
  const root = 4_242;
  await h.db.owner.pool.query(`insert into ${T}.prs (repo, number, head, base_ref, author, open) values ($1, 7, $2, 'main', 'dev', true)`, [REPO, A]);
  await h.db.owner.pool.query(
    `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, posted)
     values ('cr-thread', $1, 7, $2, 'open', 'auto', 'codex', 'm', 'medium', true, 'done', 'posted')`,
    [REPO, A],
  );
  await h.db.owner.pool.query(
    `insert into ${T}.findings (repo, number, id, run, severity, path, line, title) values ($1, 7, 'f1', 'cr-thread', 'important', 'src/a.ts', 1, 'The check runs after the write')`,
    [REPO],
  );
  const page = (comment: number, finding: string, first = "") => ({ threads: [{ comment, finding, first, at: "src/a.ts:1", author: "aidenhq-alpha", last: {} }], more: String(comment + 1) });
  await setThreadPages(h, [page(1, ""), page(2, ""), { threads: [{ comment: root, finding: "f1", first: "<!-- aidenhq-review-run: cr-thread -->", at: "src/a.ts:1", author: "aidenhq-alpha", last: {} }] }]);
  // Each thread page takes 4 s: two fit a 25 s call's 10 s of room, a third does not.
  await setThreadSlow(h, 4_000);
  const event = {
    position: "910001",
    kind: "pull_request_review_comment.created",
    body: { resource: REPO, author: "dev", url: "https://github.com/acme/app/pull/7#discussion_r1", text: "fixed: moved the check before the write", data: { number: 7, in_reply_to: root, author_kind: "owner" } },
  };
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events: [event] }, 30_000, {});
  if (!("ok" in res)) throw new Error(res.why);
  expect((await h.db.owner.pool.query(`select position, ready_at <= now() as ready from ${T}.inbox`)).rows).toEqual([{ position: "910001", ready: true }]);
  // The first pass reads two pages, stops at the reserve and keeps them; the reply is not found yet.
  await workPass(h, 25_000);
  expect((await h.db.owner.pool.query(`select outcome from ${T}.findings where id = 'f1'`)).rows).toEqual([{ outcome: null }]);
  expect(Number((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.thread_cache where root = $1`, [root])).rows[0]?.n)).toBe(2);
  // The continuation reads the third page from the start of the first two, not from offset zero.
  await setThreadSlow(h, 0);
  const before = await reads(h, "github_pr_threads");
  await workPass(h, 25_000);
  expect(await reads(h, "github_pr_threads")).toBe(before + 1);
  expect((await h.db.owner.pool.query(`select outcome from ${T}.findings where id = 'f1'`)).rows).toEqual([{ outcome: "fixed" }]);
}, 60_000);
