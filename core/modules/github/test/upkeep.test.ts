import { expect, test } from "bun:test";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";

// A PR's upkeep writes through the module's real worker against a fake GitHub: each gated one is bound to the head it was
// decided at and checked again right before sending (the review hook runs in between, so a test moves GitHub there), and
// the note is one comment found by its marker and edited in place. Synthetic data only.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const HEAD = "a".repeat(40);
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");
const pull = (o: { head?: string; state?: string; fork?: boolean; canModify?: boolean } = {}) => ({ state: o.state ?? "open", user: { login: "zed" }, maintainer_can_modify: o.canModify ?? false, head: { sha: o.head ?? HEAD, repo: { full_name: o.fork ? "zed/api" : "acme/api" } } });

test("a branch update is sent bound to its head, never after the PR moved, and never onto a fork that refuses maintainers", async () => {
  let head = HEAD;
  g = await pool("publish", { publish: {} });
  const w = g;
  w.hooks.review = async () => void (head = "b".repeat(40));
  let fork = false;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull({ head, fork }) } : { status: 202, body: { message: "Updating pull request branch." } });
  expect(await w.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("moved") });
  expect(sent(w)).toHaveLength(0);
  g = await pool("publish", { publish: {} });
  const v = g;
  v.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull({ fork }) } : { status: 202, body: {} });
  expect(await v.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(v).map((r) => [r.method, path(r), json(r)])).toEqual([["PUT", "/repos/acme/api/pulls/7/update-branch", { expected_head_sha: HEAD }]]);
  fork = true;
  expect(await v.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("fork") });
  expect(sent(v)).toHaveLength(1);
  // A fork that lets maintainers push gets the merge commit itself: its repository must be in the publish scope too.
  g = await pool("publish", { publish: {} });
  const u = g;
  u.hooks.listed = (repo) => repo.toLowerCase() === "acme/api";
  u.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull({ fork: true, canModify: true }) } : { status: 202, body: {} });
  expect(await u.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused" });
  expect(sent(u)).toHaveLength(0);
}, 120_000);

test("a re-run asks only the newest red run of each workflow at the head (never one that could not start), and nothing once those runs changed", async () => {
  const pr = { event: "pull_request", pull_requests: [] };
  let runs = [
    { id: 11, workflow_id: 1, ...pr, status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    { id: 12, workflow_id: 1, ...pr, status: "completed", conclusion: "failure", created_at: "2026-12-07T10:05:00Z", head_sha: HEAD },
    { id: 21, workflow_id: 2, ...pr, status: "completed", conclusion: "success", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    // A run whose jobs never started has nothing GitHub will re-run (403 "This workflow run cannot be retried").
    { id: 31, workflow_id: 3, ...pr, status: "completed", conclusion: "startup_failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    // The PR's own run of a workflow that also runs on push: a newer green push run of its branch does not hide it.
    { id: 41, workflow_id: 4, ...pr, status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    { id: 42, workflow_id: 4, event: "push", pull_requests: [{ number: 7 }], status: "completed", conclusion: "success", created_at: "2026-12-07T10:06:00Z", head_sha: HEAD },
    // A push of another branch at the same commit (a deploy of main) is not this PR's.
    { id: 51, workflow_id: 5, event: "push", pull_requests: [], status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    // Another PR at the same commit: its red run is not this PR's.
    { id: 61, workflow_id: 6, event: "pull_request", pull_requests: [{ number: 8 }], status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
  ];
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull() } : path(r) === "/repos/acme/api/actions/runs" ? { status: 200, body: { workflow_runs: runs } } : path(r).endsWith("/check-runs") ? { status: 200, body: { check_runs: [] } } : path(r).endsWith("/jobs") ? { status: 200, body: { jobs: [] } } : { status: 201, body: {} });
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/runs/12/rerun-failed-jobs", "/repos/acme/api/actions/runs/41/rerun-failed-jobs"]);
  const answer = w.vendor.state.answer;
  g = await pool("publish", { publish: {} });
  const v = g;
  v.hooks.review = async () => void (runs = runs.map((r) => (r.id === 12 ? { ...r, status: "in_progress", conclusion: "" } : r)));
  v.vendor.state.answer = answer;
  expect(await v.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("changed") });
  expect(sent(v)).toHaveLength(0);
  // A token short of the Actions permission refuses in the words of the identity that lacks it, never as "no red run".
  g = await pool("publish", { publish: {} });
  const x = g;
  x.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull() } : path(r) === "/repos/acme/api/actions/runs" ? { status: 403, body: { message: "Resource not accessible by integration" } } : { status: 200, body: { check_runs: [] } });
  expect(await x.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("Actions permission") });
  expect(sent(x)).toHaveLength(0);
}, 90_000);

test("a note is a new comment every time, opening with its marker and signed, never an edit; an assignment names its login", async () => {
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = () => ({ status: 201, body: { id: 9 } });
  expect(await w.call("pr_note", { repo: "acme/api", number: 7, marker: "aidenhq-ship", body: "Ship is working on it." })).toMatchObject({ kind: "ok" });
  expect(await w.call("pr_note", { repo: "acme/api", number: 7, marker: "aidenhq-ship", body: "Ship asked to merge it." })).toMatchObject({ kind: "ok" });
  const writes = sent(w);
  expect(writes.map((r) => [r.method, path(r)])).toEqual([["POST", "/repos/acme/api/issues/7/comments"], ["POST", "/repos/acme/api/issues/7/comments"]]);
  expect(String(json(writes[0]).body)).toMatch(/^<!-- aidenhq-ship -->\nShip is working on it\.[\s\S]*aidenhq\.ai/);
  expect(await w.call("pr_assign", { repo: "acme/api", number: 7, login: "zed" })).toMatchObject({ kind: "ok" });
  expect(json(sent(w).at(-1))).toEqual({ assignees: ["zed"] });
}, 90_000);

test("a put note rewrites the one comment of ours that carries its marker, or a carried comment of ours on that PR, else posts one", async () => {
  type Comment = { id: number; body: string; issue_url: string; user: { login: string } };
  const at = (n: number) => `https://api.github.com/repos/acme/api/issues/${n}`;
  const comments: Comment[] = [
    { id: 1, body: "<!-- aidenhq-preview-dash -->\nforged", issue_url: at(7), user: { login: "zed" } },
    { id: 2, body: "<!-- aidenhq-preview-dash -->\nours", issue_url: at(7), user: { login: "owner" } },
    { id: 3, body: "**Preview** of legacy's", issue_url: at(7), user: { login: "owner" } },
    { id: 4, body: "another PR's", issue_url: at(8), user: { login: "owner" } },
  ];
  let list = comments.filter((c) => c.id <= 2);
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/user") return { status: 200, body: { login: "owner" } };
    if (p === "/repos/acme/api/issues/7/comments" && r.method === "GET") return { status: 200, body: list };
    const one = /^\/repos\/acme\/api\/issues\/comments\/(\d+)$/.exec(p);
    if (one && r.method === "GET") return comments.find((c) => c.id === Number(one[1])) ? { status: 200, body: comments.find((c) => c.id === Number(one[1])) } : { status: 404, body: { message: "Not Found" } };
    return { status: r.method === "POST" ? 201 : 200, body: { id: 9 } };
  };
  const put = (more: Record<string, unknown> = {}) => w.call("pr_note_put", { repo: "acme/api", number: 7, marker: "aidenhq-preview-dash", body: "**Preview** of `abc`", ...more });
  // Ours, found by its marker: rewritten, signed; one someone else wrote with the marker is never touched.
  expect(await put()).toMatchObject({ kind: "ok" });
  // A carried comment of ours on this PR is rewritten; one on another PR, or gone, is not, and the marker finds ours instead.
  expect(await put({ comment: 3, starts: "**Preview** of " })).toMatchObject({ kind: "ok" });
  // One that is no note (it neither carries the marker nor opens as the caller said) is never rewritten.
  expect(await put({ comment: 3 })).toMatchObject({ kind: "ok" });
  expect(await put({ comment: 4, starts: "another PR" })).toMatchObject({ kind: "ok" });
  expect(await put({ comment: 99 })).toMatchObject({ kind: "ok" });
  // None of ours: a new comment.
  list = comments.filter((c) => c.id === 1);
  expect(await put()).toMatchObject({ kind: "ok" });
  const writes = sent(w);
  expect(writes.map((r) => [r.method, path(r)])).toEqual([
    ["PATCH", "/repos/acme/api/issues/comments/2"],
    ["PATCH", "/repos/acme/api/issues/comments/3"],
    ["PATCH", "/repos/acme/api/issues/comments/2"],
    ["PATCH", "/repos/acme/api/issues/comments/2"],
    ["PATCH", "/repos/acme/api/issues/comments/2"],
    ["POST", "/repos/acme/api/issues/7/comments"],
  ]);
  expect(String(json(writes[0]).body)).toMatch(/^<!-- aidenhq-preview-dash -->\n\*\*Preview\*\* of `abc`[\s\S]*aidenhq\.ai/);
}, 90_000);

test("a quiet close is sent only while the PR is at its head, its reminder is on it in time and its author stayed quiet", async () => {
  const reminder = { id: 3, user: { login: "owner" }, body: "<!-- aidenhq-ship-quiet -->\nquiet", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" };
  const comments: { user: { login: string }; created_at: string; updated_at: string; id: number; body: string }[] = [reminder];
  // The author writes after the close's intent was checked (two reads of the conversation) and before it is sent.
  let reads: number | undefined;
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/user") return { status: 200, body: { login: "owner" } };
    if (p === "/repos/acme/api/pulls/7" && r.method === "GET") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/issues/7/comments") {
      if (reads !== undefined && ++reads === 3) comments.push({ user: { login: "zed" }, created_at: "2026-12-07T12:00:00Z", updated_at: "2026-12-07T12:00:00Z", id: 4, body: "on it" });
      return { status: 200, body: comments };
    }
    if (p === "/repos/acme/api/pulls/7/comments") return { status: 200, body: [] };
    return { status: 200, body: {} };
  };
  const close = (by: string, since = "2026-11-20T00:00:00Z") => w.call("pr_close", { repo: "acme/api", number: 7, head: HEAD, quiet_since: since, reminded: { marker: "aidenhq-ship-quiet", by } });
  // A reminder posted after the time the close counts from, or before the author's last activity, leaves the PR open.
  expect(await close("2026-12-01T01:00:00Z", "2026-12-02T00:00:00Z")).toMatchObject({ kind: "refused", why: expect.stringContaining("no reminder") });
  expect(await close("2026-11-30T00:00:00Z")).toMatchObject({ kind: "refused", why: expect.stringContaining("no reminder") });
  // In time, but the author wrote between the intent and the send: the recheck right before sending stops it.
  reads = 0;
  expect(await close("2026-12-01T01:00:00Z")).toMatchObject({ kind: "failed", error: expect.stringContaining("author wrote") });
  expect(sent(w)).toHaveLength(0);
  // Their comment stands: a new close is refused as it is asked.
  reads = undefined;
  expect(await close("2026-12-01T01:00:00Z")).toMatchObject({ kind: "refused", why: expect.stringContaining("author wrote") });
  // Quiet since that comment, with a reminder after it, the close is sent.
  comments.push({ ...reminder, id: 5, created_at: "2026-12-08T00:00:00Z", updated_at: "2026-12-08T00:00:00Z" });
  expect(await close("2026-12-08T01:00:00Z", "2026-12-07T12:00:00Z")).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => [r.method, path(r), json(r)])).toEqual([["PATCH", "/repos/acme/api/pulls/7", { state: "closed" }]]);
}, 60_000);

test("a head bound short or in capitals is refused as asked, never read as moved", async () => {
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull() } : { status: 200, body: {} });
  for (const head of [HEAD.slice(0, 12), HEAD.toUpperCase()])
    for (const [tool, args] of [["pr_update_branch", {}], ["pr_rerun", {}], ["pr_close", { quiet_since: "2026-11-20T00:00:00Z", reminded: { marker: "aidenhq-ship-quiet", by: "2026-12-01T00:00:00Z" } }]] as const) {
      const r = await w.call(tool, { repo: "acme/api", number: 7, head, ...args });
      expect(r.kind).toBe("refused");
      expect(JSON.stringify(r)).not.toContain("moved");
    }
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a job that finished while its check still reads as running is re-run once, by job; a job still going or another head's is not", async () => {
  const done = new Date(Date.now() - 10 * 60_000).toISOString();
  const checks = [
    { id: 501, status: "in_progress", details_url: "https://github.com/acme/api/actions/runs/9/job/601" },
    { id: 502, status: "in_progress", details_url: "https://github.com/acme/api/actions/runs/9/job/602" },
    { id: 503, status: "completed", details_url: "https://github.com/acme/api/actions/runs/9/job/603" },
  ];
  const jobs: Record<string, unknown> = {
    "601": { id: 601, status: "completed", head_sha: HEAD, completed_at: done, check_run_url: "https://api.github.com/repos/acme/api/check-runs/501" },
    "602": { id: 602, status: "in_progress", head_sha: HEAD, completed_at: null, check_run_url: "https://api.github.com/repos/acme/api/check-runs/502" },
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: [] } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: checks } };
    const job = /^\/repos\/acme\/api\/actions\/jobs\/(\d+)$/.exec(p);
    if (job && r.method === "GET") return { status: 200, body: jobs[job[1] ?? ""] };
    return { status: 201, body: {} };
  };
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/jobs/601/rerun"]);
}, 60_000);

test("a PR run whose job stayed queued past five minutes is cancelled and re-run whole at the same head; a recent queue, a push run and another PR's run are not", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const now = new Date().toISOString();
  const runs = [
    { id: 71, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, created_at: long, head_sha: HEAD },
    // A run that already completed is never probed, whatever its trigger.
    { id: 72, workflow_id: 1, event: "push", pull_requests: [{ number: 7 }], status: "completed", conclusion: "success", created_at: long, head_sha: HEAD },
    // A queued job younger than the threshold is a runner still picking it up.
    { id: 73, workflow_id: 2, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, created_at: now, head_sha: HEAD },
    // Another PR at the same head is not this PR's.
    { id: 74, workflow_id: 3, event: "pull_request", pull_requests: [{ number: 8 }], status: "in_progress", conclusion: null, created_at: long, head_sha: HEAD },
    // A job waiting on an environment's approval is a person's decision, not a runner queue.
    { id: 75, workflow_id: 4, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, created_at: long, head_sha: HEAD },
    // A run held by its concurrency group (`pending`) is GitHub's own queue, not a stuck job.
    { id: 76, workflow_id: 5, event: "pull_request", pull_requests: [{ number: 7 }], status: "pending", conclusion: null, created_at: long, head_sha: HEAD },
    // A push run at the same head (naming the PR) is another trigger's: cancelling it would not clear the PR's check.
    { id: 77, workflow_id: 6, event: "push", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, created_at: long, head_sha: HEAD },
    // A healthy job in progress is work a whole-run cancel would destroy.
    { id: 78, workflow_id: 7, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, created_at: long, head_sha: HEAD },
    // A fork's run naming no PR is ambiguous: it is never cancelled on behalf of one PR that might not be its.
    { id: 79, workflow_id: 8, event: "pull_request", pull_requests: [], status: "in_progress", conclusion: null, created_at: long, head_sha: HEAD },
  ];
  const jobs: Record<string, unknown> = {
    "71": [{ id: 801, status: "queued", created_at: long, head_sha: HEAD }, { id: 802, status: "completed", created_at: long, head_sha: HEAD }],
    "73": [{ id: 803, status: "queued", created_at: now, head_sha: HEAD }],
    "74": [{ id: 804, status: "queued", created_at: long, head_sha: HEAD }],
    "75": [{ id: 805, status: "waiting", created_at: long, head_sha: HEAD }, { id: 808, status: "queued", created_at: long, head_sha: HEAD }],
    "76": [{ id: 806, status: "queued", created_at: long, head_sha: HEAD }],
    "77": [{ id: 807, status: "queued", created_at: long, head_sha: HEAD }],
    "78": [{ id: 809, status: "queued", created_at: long, head_sha: HEAD }, { id: 810, status: "in_progress", created_at: long, head_sha: HEAD }],
    "79": [{ id: 811, status: "queued", created_at: long, head_sha: HEAD }],
  };
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: runs } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    const run = /^\/repos\/acme\/api\/actions\/runs\/(\d+)\/jobs$/.exec(p);
    if (run && r.method === "GET") return { status: 200, body: { jobs: jobs[run[1] ?? ""] ?? [] } };
    return { status: 201, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  // The cancel lands at once; the re-run waits for the module's tick, once GitHub finished cancelling the run.
  expect(sent(w).map((r) => [r.method, path(r)])).toEqual([["POST", "/repos/acme/api/actions/runs/71/cancel"]]);
  expect((await w.h.db.owner.pool.query('select repo, number, head, run, attempt from "mod_github".rerun_queue')).rows).toEqual([{ repo: "acme/api", number: 7, head: HEAD, run: "71", attempt: 1 }]);
  // GitHub changed the queue between the decision and the send: nothing is sent.
  g = await pool("publish", { publish: {} });
  const v = g;
  v.hooks.review = async () => void (jobs["71"] = [{ id: 801, status: "completed", created_at: long, head_sha: HEAD }]);
  v.vendor.state.answer = answer;
  expect(await v.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("changed") });
  expect(sent(v)).toHaveLength(0);
  // Nothing was cancelled, so nothing is queued for the tick.
  expect((await v.h.db.owner.pool.query('select run from "mod_github".rerun_queue')).rows).toEqual([]);
}, 90_000);

test("the tick re-runs a cancelled run only after GitHub finished cancelling it, and drops the row once the attempt is the later one", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const run = { id: 71, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null as string | null, run_attempt: 1, created_at: long, head_sha: HEAD };
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: [run] } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    if (p === "/repos/acme/api/actions/runs/71/jobs") return { status: 200, body: { jobs: [{ id: 801, status: "queued", created_at: long, head_sha: HEAD }] } };
    if (p === "/repos/acme/api/actions/runs/71") return { status: 200, body: run };
    return { status: 201, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  const due = () => w.h.db.owner.pool.query('update "mod_github".rerun_queue set retry_at = now()');
  const rows = async () => (await w.h.db.owner.pool.query('select run from "mod_github".rerun_queue')).rows;
  const tick = async (position: string) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position, kind: "github.tick", body: { name: "churn", slot: position } }] }, 20_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
    return r.value as { position: string; kind: string; connection?: string; tool?: string; args?: Record<string, unknown> }[]; // as: the subscriber's effects are calls
  };
  // Still running: the cancel has not finished, so nothing is re-run and the row waits a minute.
  await due();
  expect(await tick("1")).toEqual([]);
  expect(await rows()).toHaveLength(1);
  // Cancelled at the head: the module's own call re-runs that run.
  run.status = "completed";
  run.conclusion = "cancelled";
  await due();
  expect(await tick("2")).toEqual([{ position: "2", kind: "call", connection: "github", tool: "github_rerun_run", args: { repo: "acme/api", number: 7, head: HEAD, run: 71, attempt: 1 } }]);
  expect(await w.call("github_rerun_run", { repo: "acme/api", number: 7, head: HEAD, run: 71, attempt: 1 })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toContain("/repos/acme/api/actions/runs/71/rerun");
  // A re-run keeps the run id and adds an attempt: the next tick sees it landed and drops the row without another call.
  run.status = "in_progress";
  run.conclusion = null;
  run.run_attempt = 2;
  await due();
  expect(await tick("3")).toEqual([]);
  expect(await rows()).toEqual([]);
}, 90_000);

test("a run with more active runs than one probe reaches the later ones on the next call, and a run with no queued job leaves nothing to re-run", async () => {
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const now = new Date().toISOString();
  // Eleven active PR runs; only the eleventh has a job that stayed queued, past the ten-run probe window.
  const runs = Array.from({ length: 11 }, (_, i) => ({ id: 100 + i, workflow_id: 9, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, created_at: old, head_sha: HEAD }));
  const jobs: Record<string, unknown> = Object.fromEntries(runs.map((r, i) => [String(r.id), [{ id: 900 + i, status: "queued", created_at: i === 10 ? old : now, head_sha: HEAD }]]));
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: runs } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    const run = /^\/repos\/acme\/api\/actions\/runs\/(\d+)\/jobs$/.exec(p);
    if (run && r.method === "GET") return { status: 200, body: { jobs: jobs[run[1] ?? ""] ?? [] } };
    return { status: 201, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  // The first ten active runs have nothing stuck: no write, but the window has advanced.
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("no red Actions run") });
  expect(sent(w)).toHaveLength(0);
  // The next call's window starts one run later, so it reaches the eleventh.
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/runs/110/cancel"]);
  expect((await w.h.db.owner.pool.query('select repo, head, next from "mod_github".rerun_probe')).rows).toEqual([{ repo: "acme/api", head: HEAD, next: 2 }]);
}, 90_000);

test("the tick re-runs only the PR run at the attempt it cancelled: a release run and a later attempt are refused", async () => {
  const run = { id: 71, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "cancelled", run_attempt: 2, created_at: "2026-12-07T10:00:00Z", head_sha: HEAD };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull() } : path(r) === "/repos/acme/api/actions/runs/71" ? { status: 200, body: run } : { status: 201, body: {} });
  // A release run at the head is not the PR's check, even when cancelled.
  run.event = "release";
  run.pull_requests = [];
  run.run_attempt = 1;
  expect(await w.call("github_rerun_run", { repo: "acme/api", number: 7, head: HEAD, run: 71, attempt: 1 })).toMatchObject({ kind: "refused", why: expect.stringContaining("not this pull request's own run") });
  // The run was already re-run to attempt 2: the attempt the cancel saw is no longer the one to re-run.
  run.event = "pull_request";
  run.pull_requests = [{ number: 7 }];
  run.run_attempt = 2;
  expect(await w.call("github_rerun_run", { repo: "acme/api", number: 7, head: HEAD, run: 71, attempt: 1 })).toMatchObject({ kind: "refused", why: expect.stringContaining("attempt 2") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a lost answer reconciles each cancellation GitHub shows finished at its attempt, and only those", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const run = { id: 71, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "cancelled", run_attempt: 1, created_at: long, head_sha: HEAD };
  const later = { ...run, id: 72, run_attempt: 2 };
  const worker = (r: Seen) => (path(r) === "/repos/acme/api/actions/runs/71" ? { status: 200, body: run } : path(r) === "/repos/acme/api/actions/runs/72" ? { status: 200, body: later } : { status: 201, body: {} });
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = worker;
  // A plan whose answer was lost: the run it cancelled is queued, but one that already moved past the cancelled attempt is not.
  const r = await w.h.host.workers.invoke("github", "hook:status", { connection: "github", tool: "pr_rerun", args: { repo: "acme/api", number: 7, head: HEAD, cancel: [{ run: 71, attempt: 1 }, { run: 72, attempt: 1 }] } }, 20_000, { bound: { connection: "github", account: "default" } });
  if (!("ok" in r)) throw new Error(`hook:status: ${r.why}`);
  expect((await w.h.db.owner.pool.query('select run, attempt from "mod_github".rerun_queue')).rows).toEqual([{ run: "71", attempt: 1 }]);
}, 60_000);

test("a job on a later page is inspected before a whole run is cancelled", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const run = { id: 61, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, created_at: long, head_sha: HEAD };
  // The first page holds an old queued job and 99 finished ones; a healthy job in progress is on the second page.
  const page1 = Array.from({ length: 100 }, (_, i) => ({ id: 700 + i, status: i === 0 ? "queued" : "completed", created_at: long, head_sha: HEAD }));
  const page2 = [{ id: 999, status: "in_progress", created_at: long, head_sha: HEAD }];
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: [run] } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    if (p === "/repos/acme/api/actions/runs/61/jobs") return { status: 200, body: { jobs: r.path.includes("page=2") ? page2 : page1 } };
    return { status: 201, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("no red Actions run") });
  expect(sent(w)).toHaveLength(0);
}, 90_000);

test("a runs listing GitHub answers 404 names the missing access, never a bare not-found", async () => {
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 404, body: { message: "Not Found" } };
    return { status: 200, body: { check_runs: [] } };
  };
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("no access") });
  expect(sent(w)).toHaveLength(0);
}, 90_000);

test("a head with more runs than the page cap refuses instead of silently cutting the list", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "success", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD }));
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    // Every page is full: the cap is reached with runs still past it.
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: rows } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    return { status: 201, body: {} };
  };
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("cannot all be read") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a probe window that leaves candidates unexamined asks the tick to look again", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  // Eleven active runs; only the first and the eleventh have a job queued past the threshold, so one cancel is found.
  const runs = Array.from({ length: 11 }, (_, i) => ({ id: 200 + i, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null as string | null, run_attempt: 1, created_at: long, head_sha: HEAD }));
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: runs } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    const jobs = /^\/repos\/acme\/api\/actions\/runs\/(\d+)\/jobs$/.exec(p);
    if (jobs && r.method === "GET") {
      const id = Number(jobs[1]);
      return { status: 200, body: { jobs: [{ id: 900 + id, status: id === 200 || id === 210 ? "queued" : "completed", created_at: long, head_sha: HEAD }] } };
    }
    return { status: 202, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/runs/200/cancel"]);
  // What was not examined is still owed a look, even though only one run was cancelled.
  expect((await w.h.db.owner.pool.query('select distinct more from "mod_github".rerun_queue')).rows).toEqual([{ more: true }]);
}, 90_000);

test("one cancellation a plan, and the tick asks pr_rerun to look at the stalled runs beyond it once its row drained", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const runs = Array.from({ length: 6 }, (_, i) => ({ id: 100 + i, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null as string | null, run_attempt: 1, created_at: long, head_sha: HEAD }));
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: runs } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    const jobs = /^\/repos\/acme\/api\/actions\/runs\/(\d+)\/jobs$/.exec(p);
    if (jobs && r.method === "GET") return { status: 200, body: { jobs: [{ id: 900, status: "queued", created_at: long, head_sha: HEAD }] } };
    const one = /^\/repos\/acme\/api\/actions\/runs\/(\d+)$/.exec(p);
    if (one && r.method === "GET") return { status: 200, body: runs.find((x) => String(x.id) === one[1]) ?? {} };
    return { status: 201, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  // One cancel a plan, so no earlier cancel can be left behind a later one that failed; the delivered write says more remain.
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/runs/100/cancel"]);
  expect((await w.h.db.owner.pool.query('select distinct more from "mod_github".rerun_queue')).rows).toEqual([{ more: true }]);
  const tick = async (position: string) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position, kind: "github.tick", body: { name: "churn", slot: position } }] }, 20_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
    return r.value as { position?: string; kind?: string; connection?: string; tool?: string; args?: Record<string, unknown> }[]; // as: the subscriber's effects are calls
  };
  // The re-run landed (the later attempt is visible) and the row drains: the tick asks pr_rerun to look at the rest.
  runs[0]!.status = "completed";
  runs[0]!.conclusion = "cancelled";
  runs[0]!.run_attempt = 2;
  expect(await tick("2")).toEqual([{ position: "2", kind: "call", connection: "github", tool: "pr_rerun", args: { repo: "acme/api", number: 7, head: HEAD } }]);
  expect((await w.h.db.owner.pool.query('select run from "mod_github".rerun_queue')).rows).toEqual([]);
}, 90_000);

test("one run's unreadable jobs never stop a red run's re-run", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const runs = [
    { id: 81, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, run_attempt: 1, created_at: long, head_sha: HEAD },
    { id: 82, workflow_id: 2, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "failure", run_attempt: 1, created_at: long, head_sha: HEAD },
  ];
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: runs } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    // The active run went between the listing and its jobs read; the red run must still be re-run.
    if (p === "/repos/acme/api/actions/runs/81/jobs") return { status: 404, body: { message: "Not Found" } };
    return { status: 202, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/runs/82/rerun-failed-jobs"]);
}, 90_000);

test("a run already re-run twice is not cancelled and re-run a third time", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const runs = [{ id: 91, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, run_attempt: 3, created_at: long, head_sha: HEAD }];
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: runs } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    if (p === "/repos/acme/api/actions/runs/91/jobs") return { status: 200, body: { jobs: [{ id: 902, status: "queued", created_at: long, head_sha: HEAD }] } };
    return { status: 202, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("re-run twice") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a red run's refused re-run stops the plan before a queued run is cancelled", async () => {
  const long = new Date(Date.now() - 10 * 60_000).toISOString();
  const runs = [
    { id: 81, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "in_progress", conclusion: null, run_attempt: 1, created_at: long, head_sha: HEAD },
    { id: 82, workflow_id: 2, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "failure", run_attempt: 1, created_at: long, head_sha: HEAD },
  ];
  const answer = (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: runs } };
    if (p === `/repos/acme/api/commits/${HEAD}/check-runs`) return { status: 200, body: { check_runs: [] } };
    if (p === "/repos/acme/api/actions/runs/81/jobs") return { status: 200, body: { jobs: [{ id: 901, status: "queued", created_at: long, head_sha: HEAD }] } };
    if (p === "/repos/acme/api/actions/runs/82/rerun-failed-jobs") return { status: 422, body: { message: "This workflow is already running" } };
    return { status: 202, body: {} };
  };
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = answer;
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/runs/82/rerun-failed-jobs"]);
  expect((await w.h.db.owner.pool.query('select run from "mod_github".rerun_queue')).rows).toEqual([]);
}, 90_000);


test("a short pass cuts the rerun queue cleanly, commits what it reached, keeps the rest and continues via github.due", async () => {
  const runs = new Map(
    Array.from({ length: 7 }, (_, i) => {
      const id = 100 + i;
      return [id, { id, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "cancelled", run_attempt: 1, created_at: new Date(Date.now() - 10 * 60_000).toISOString(), head_sha: HEAD }] as const;
    }),
  );
  g = await pool("publish", { publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const one = /^\/repos\/acme\/api\/actions\/runs\/(\d+)$/.exec(path(r));
    if (one && r.method === "GET") return { status: 200, body: runs.get(Number(one[1])) ?? {} };
    return { status: 201, body: {} };
  };
  for (const id of runs.keys()) await w.h.db.owner.pool.query('insert into "mod_github".rerun_queue (repo, number, head, run, attempt) values ($1, $2, $3, $4, $5)', ["acme/api", 7, HEAD, id, 1]);
  const invoke = async (position: string, kind: string, deadlineMs: number) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position, kind, body: {} }] }, deadlineMs, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
    return r.value as { position: string; kind: string; event?: string; tool?: string; args?: Record<string, unknown> }[];
  };
  const calls = (effects: { kind: string; tool?: string; args?: Record<string, unknown> }[]) => effects.filter((e) => e.kind === "call" && e.tool === "github_rerun_run");
  const due = (effects: { kind: string; event?: string }[]) => effects.filter((e) => e.kind === "emit" && e.event === "github.due");
  const dueRows = async () => Number((await w.h.db.owner.pool.query('select count(*)::int as n from "mod_github".rerun_queue where retry_at <= now()')).rows[0]?.n);
  const started = Date.now();
  const first = await invoke("r1", "github.tick", 8_000);
  expect(Date.now() - started).toBeLessThan(8_000);
  expect(calls(first)).toHaveLength(5);
  expect(due(first)).toHaveLength(1);
  expect(new Set(calls(first).map((e) => Number(e.args?.run)))).toEqual(new Set([100, 101, 102, 103, 104]));
  // Five rows committed their backoff and call; the remaining two wait for the continuation.
  expect(await dueRows()).toBe(2);
  const backedOff = (await w.h.db.owner.pool.query('select run from "mod_github".rerun_queue where retry_at > now() order by run')).rows.map((r) => Number(r.run));
  expect(backedOff).toEqual([100, 101, 102, 103, 104]);
  // The same tick delivered again returns its stored answer and does not work the rows again.
  const again = await invoke("r1", "github.tick", 8_000);
  expect(calls(again)).toHaveLength(5);
  expect(due(again)).toHaveLength(1);
  expect(await dueRows()).toBe(2);
  // The continuation drains the rest, with no further due.
  const rest = await invoke("r2", "github.due", 30_000);
  expect(new Set(calls(rest).map((e) => Number(e.args?.run)))).toEqual(new Set([105, 106]));
  expect(due(rest)).toHaveLength(0);
  expect(await dueRows()).toBe(0);
}, 90_000);

test("a work pass without room leaves the rerun queue untouched and asks for the next pass", async () => {
  g = await pool("publish", { publish: {} });
  const w = g;
  await w.h.db.owner.pool.query('insert into "mod_github".rerun_queue (repo, number, head, run, attempt) values ($1, $2, $3, $4, $5)', ["acme/api", 7, HEAD, 71, 1]);
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "n1", kind: "github.tick", body: {} }] }, 7_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  const effects = r.value as { kind: string; event?: string }[];
  expect(effects.filter((e) => e.kind === "emit" && e.event === "github.due")).toHaveLength(1);
  expect(effects.filter((e) => e.kind === "call")).toHaveLength(0);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".rerun_queue where repo = $1 and run = 71 and retry_at <= now()', ["acme/api"])).rowCount).toBe(1);
  expect(sent(w)).toHaveLength(0);
}, 60_000);


test("a slow rerun read stops at its share, defers the row and leaves churn its turn", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  g = await pool("publish", { publish: {} });
  const w = g;
  const run = { id: 500, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "cancelled", run_attempt: 1, created_at: new Date(Date.now() - 10 * 60_000).toISOString(), head_sha: HEAD };
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/actions/runs/500" ? held.then(() => ({ status: 200, body: run })) : { status: 201, body: {} });
  await w.h.db.owner.pool.query('insert into "mod_github".rerun_queue (repo, number, head, run, attempt) values ($1, $2, $3, $4, $5)', ["acme/api", 7, HEAD, 500, 1]);
  // A 10 s call keeps the 5 s pass reserve plus the 2 s answer reserve: the rerun share is about 1.5 s, far less than a local 8 s read timeout would wait.
  const started = Date.now();
  let r: Awaited<ReturnType<typeof w.h.host.workers.invoke>>;
  try {
    r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "s1", kind: "github.tick", body: {} }] }, 10_000, {});
  } finally {
    release();
  }
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  const effects = r.value as { kind: string; event?: string }[];
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(effects.filter((e) => e.kind === "emit" && e.event === "github.due")).toHaveLength(1);
  expect(effects.filter((e) => e.kind === "call")).toHaveLength(0);
  expect((await w.h.db.owner.pool.query('select tries, retry_at > now() + interval \'30 seconds\' as deferred from "mod_github".rerun_queue where repo = $1 and run = 500', ["acme/api"])).rows).toEqual([{ tries: 1, deferred: true }]);
}, 60_000);

test("a rediscovery obligation passes to the remaining rows for the same head", async () => {
  g = await pool("publish", { publish: {} });
  const w = g;
  const runs = new Map([
    [201, { id: 201, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "cancelled", run_attempt: 2, created_at: new Date(Date.now() - 10 * 60_000).toISOString(), head_sha: HEAD }],
    [202, { id: 202, workflow_id: 1, event: "pull_request", pull_requests: [{ number: 7 }], status: "completed", conclusion: "cancelled", run_attempt: 2, created_at: new Date(Date.now() - 10 * 60_000).toISOString(), head_sha: HEAD }],
  ]);
  w.vendor.state.answer = (r) => {
    const one = /^\/repos\/acme\/api\/actions\/runs\/(\d+)$/.exec(path(r));
    return one && runs.has(Number(one[1])) ? { status: 200, body: runs.get(Number(one[1])) } : { status: 201, body: {} };
  };
  // The row that carries the obligation drains before another row for the same head that does not.
  await w.h.db.owner.pool.query('insert into "mod_github".rerun_queue (repo, number, head, run, attempt, more, queued_at, retry_at) values ($1, $2, $3, $4, $5, true, now() - interval \'2 minutes\', now() - interval \'2 minutes\'), ($1, $2, $3, $6, $5, false, now() - interval \'1 minute\', now() - interval \'1 minute\')', ["acme/api", 7, HEAD, 201, 1, 202]);
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "m1", kind: "github.tick", body: {} }] }, 20_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  const effects = r.value as { kind: string; tool?: string; args?: Record<string, unknown> }[];
  expect(effects.filter((e) => e.kind === "call" && e.tool === "pr_rerun")).toHaveLength(1);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".rerun_queue where repo = $1 and head = $2', ["acme/api", HEAD])).rowCount).toBe(0);
}, 60_000);
