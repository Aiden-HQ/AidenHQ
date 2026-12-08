import { afterEach, expect, test } from "bun:test";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import type { AppMint } from "../../../src/modhost/index.ts";
import { githubWorld, type GithubWorld } from "../../../test/github-world.ts";

// A PR's upkeep writes through the module's real worker against a fake GitHub: each gated one is bound to the head it was
// decided at and checked again right before sending (the review hook runs in between, so a test moves GitHub there), and
// the note is one comment found by its marker and edited in place. Synthetic data only.

let g: GithubWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

const HEAD = "a".repeat(40);
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");
const pull = (o: { head?: string; state?: string; fork?: boolean; canModify?: boolean } = {}) => ({ state: o.state ?? "open", user: { login: "zed" }, maintainer_can_modify: o.canModify ?? false, head: { sha: o.head ?? HEAD, repo: { full_name: o.fork ? "zed/api" : "acme/api" } } });

test("a branch update is sent bound to its head, never after the PR moved, and never onto a fork that refuses maintainers", async () => {
  let head = HEAD;
  g = await githubWorld({ publish: {}, review: async () => void (head = "b".repeat(40)) });
  const w = g;
  let fork = false;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull({ head, fork }) } : { status: 202, body: { message: "Updating pull request branch." } });
  expect(await w.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("moved") });
  expect(sent(w)).toHaveLength(0);
  await g.close();
  g = await githubWorld({ publish: {} });
  const v = g;
  v.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull({ fork }) } : { status: 202, body: {} });
  expect(await v.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(v).map((r) => [r.method, path(r), json(r)])).toEqual([["PUT", "/repos/acme/api/pulls/7/update-branch", { expected_head_sha: HEAD }]]);
  fork = true;
  expect(await v.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("fork") });
  expect(sent(v)).toHaveLength(1);
  await g.close();
  // A fork that lets maintainers push gets the merge commit itself: its repository must be in the publish scope too.
  g = await githubWorld({ publish: { listed: (repo) => repo.toLowerCase() === "acme/api" } });
  const u = g;
  u.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull({ fork: true, canModify: true }) } : { status: 202, body: {} });
  expect(await u.call("pr_update_branch", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused" });
  expect(sent(u)).toHaveLength(0);
}, 120_000);

test("a re-run asks only the newest red run of each workflow at the head, and nothing once those runs changed", async () => {
  const pr = { event: "pull_request", pull_requests: [] };
  let runs = [
    { id: 11, workflow_id: 1, ...pr, status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    { id: 12, workflow_id: 1, ...pr, status: "completed", conclusion: "failure", created_at: "2026-12-07T10:05:00Z", head_sha: HEAD },
    { id: 21, workflow_id: 2, ...pr, status: "completed", conclusion: "success", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    { id: 31, workflow_id: 3, ...pr, status: "completed", conclusion: "startup_failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    // The PR's own run of a workflow that also runs on push: a newer green push run of its branch does not hide it.
    { id: 41, workflow_id: 4, ...pr, status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    { id: 42, workflow_id: 4, event: "push", pull_requests: [{ number: 7 }], status: "completed", conclusion: "success", created_at: "2026-12-07T10:06:00Z", head_sha: HEAD },
    // A push of another branch at the same commit (a deploy of main) is not this PR's.
    { id: 51, workflow_id: 5, event: "push", pull_requests: [], status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
    // Another PR at the same commit: its red run is not this PR's.
    { id: 61, workflow_id: 6, event: "pull_request", pull_requests: [{ number: 8 }], status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD },
  ];
  g = await githubWorld({ publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull() } : path(r) === "/repos/acme/api/actions/runs" ? { status: 200, body: { workflow_runs: runs } } : path(r).endsWith("/check-runs") ? { status: 200, body: { check_runs: [] } } : { status: 201, body: {} });
  expect(await w.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => path(r))).toEqual(["/repos/acme/api/actions/runs/12/rerun-failed-jobs", "/repos/acme/api/actions/runs/31/rerun-failed-jobs", "/repos/acme/api/actions/runs/41/rerun-failed-jobs"]);
  await g.close();
  g = await githubWorld({ publish: {}, review: async () => void (runs = runs.map((r) => (r.id === 12 ? { ...r, status: "in_progress", conclusion: "" } : r))) });
  const v = g;
  v.vendor.state.answer = w.vendor.state.answer;
  expect(await v.call("pr_rerun", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("changed") });
  expect(sent(v)).toHaveLength(0);
}, 90_000);

test("a note is a new comment every time, opening with its marker and signed, never an edit; an assignment names its login", async () => {
  g = await githubWorld({ publish: {} });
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
  g = await githubWorld({ publish: {} });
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
  g = await githubWorld({ publish: {} });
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
  g = await githubWorld({ publish: {} });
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
  g = await githubWorld({ publish: {} });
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

// The App's approving review (legacy `github.approve`): only as the App, bound to the head, its id recorded, its earlier ones on other heads dismissed.
const appMint = (installed: boolean): ((api: string) => AppMint) => () => ({ token: async () => (installed ? { token: "app-token", app: "12345" } : undefined), forget() {} });
test("an approval is the App's review at the head, dismissing its own earlier ones on other heads, recorded once GitHub confirmed it; never the owner's", async () => {
  g = await githubWorld({ publish: {}, app: appMint(true) });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: pull() };
    if (p === "/repos/acme/api/pulls/7/reviews/55") return { status: 200, body: { id: 55, state: "APPROVED" } };
    if (p === "/repos/acme/api/pulls/7/reviews/56") return { status: 200, body: { id: 56, state: "DISMISSED" } };
    if (p === "/repos/acme/api/pulls/7/reviews") return { status: 200, body: { id: 99, state: "APPROVED" } };
    return { status: 200, body: {} };
  };
  await w.h.db.owner.pool.query("insert into mod_github.app_approvals (repo, number, review_id, head) values ('acme/api', 7, 55, $1), ('acme/api', 7, 56, $1)", ["c".repeat(40)]);
  expect(await w.call("pr_approve", { repo: "acme/api", number: 7, head: HEAD, ask: "ship:1" })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => [r.method, path(r), json(r)])).toEqual([
    ["PUT", "/repos/acme/api/pulls/7/reviews/55/dismissals", { message: expect.stringContaining("another commit") }],
    ["POST", "/repos/acme/api/pulls/7/reviews", { event: "APPROVE", commit_id: HEAD }],
  ]);
  expect(sent(w).every((r) => r.headers.authorization === "Bearer app-token")).toBe(true);
  expect((await w.h.db.owner.pool.query("select review_id::text as id, head from mod_github.app_approvals order by review_id")).rows.map((r) => [r.id, r.head])).toEqual([["99", HEAD]]);
  // A PR that moved on is never approved at the old head.
  expect(await w.call("pr_approve", { repo: "acme/api", number: 7, head: "d".repeat(40), ask: "ship:2" })).toMatchObject({ kind: "refused", why: expect.stringContaining("moved") });
  expect(sent(w)).toHaveLength(2);
  await g.close();
  // Where the App isn't installed the write would go as the owner's sign-in, which counts as a person's: it needs a person instead.
  g = await githubWorld({ publish: {}, app: appMint(false) });
  const v = g;
  v.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 200, body: pull() } : { status: 200, body: { id: 1 } });
  expect(await v.call("pr_approve", { repo: "acme/api", number: 7, head: HEAD, ask: "ship:3" })).toMatchObject({ kind: "refused", why: expect.stringContaining("needs a person") });
  expect(sent(v)).toHaveLength(0);
}, 90_000);
