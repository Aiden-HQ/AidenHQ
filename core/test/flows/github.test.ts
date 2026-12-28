import { expect, test } from "bun:test";
import type { Seen } from "../fakes/http-vendor.ts";
import { normaliseFingerprint } from "../../modules/github/src/product.ts";
import { WriteId } from "../../src/kinds/index.ts";
import { echoOf } from "../../src/writes/index.ts";
import { sharedGithub, CONN, type GithubWorld } from "../github-world.ts";
import { until } from "../until.ts";

// The github module on the new core, through its real worker code against a fake GitHub: reads use the connection's
// credential, and each write reaches GitHub exactly as signed and checked. Synthetic data only.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const SIGNATURE = "Sent by assistant from [AidenHQ](https://aidenhq.ai)";
const SHA = "a".repeat(40);
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const writes = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET" && !(path(r) === "/graphql" && String(json(r).query).startsWith("query")));

test("every tool is described, every write declares a checked send, and a Maintainer tool refuses a repo nobody listed", async () => {
  g = await pool("bare");
  const rows = await g.h.q("select tool, access, sends from core.tools where connection = $1", [CONN]);
  expect(rows.map((r) => r.tool)).toEqual(expect.arrayContaining(["github_issue_read", "github_wait", "pr_merge"]));
  for (const r of rows) if (r.access !== "read") expect((r.sends as { verify?: unknown }).verify).toBeDefined();
  // Only the irreversible ones are AI-reviewed; the merge and the repair are gated by their own rules, and the rest go with no review.
  const reviewed = await g.h.q("select tool, review from core.tools where connection = $1 and access = 'destructive' and review <> 'none' order by tool", [CONN]);
  expect(reviewed.map((r) => `${String(r.tool)}:${String(r.review)}`)).toEqual(["branch_delete:ai", "github_rerun_failed:ai", expect.stringMatching(/^pr_apply_repair:/), expect.stringMatching(/^pr_merge:/), "pr_rerun:ai", "pr_update_branch:ai", "publish_module:owner"]);
  expect(await g.call("github_repo_file", { repo: "acme/api", path: "README.md" })).toMatchObject({ kind: expect.stringMatching(/failed|refused/) });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 1, action: "add" })).toMatchObject({ kind: "refused", why: expect.stringContaining("maintainer_repos") });
  expect(g.vendor.seen).toHaveLength(0);
}, 60_000);

test("a pull request reads with its checks and a cursor, with the connection's credential", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/issues/7") return { status: 200, body: { number: 7, html_url: "https://github.com/acme/api/pull/7", repository_url: "x", title: "Fix", state: "open", labels: [{ name: "bug" }], created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-02T10:00:00Z", comments: 1, pull_request: {} } };
    if (p === "/repos/acme/api/issues/7/comments") return { status: 200, body: [{ id: 11, html_url: "u", user: { login: "ann" }, created_at: "2026-12-01T11:00:00Z", body: "looks good" }] };
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { head: { ref: "fix", sha: SHA }, base: { ref: "main" } } };
    if (p === "/repos/acme/api/pulls/7/reviews") return { status: 200, body: [] };
    if (p.endsWith("/check-runs")) return { status: 200, body: { check_runs: [{ id: 99, name: "test", status: "completed", conclusion: "failure", details_url: "https://github.com/acme/api/actions/runs/55/job/99" }] } };
    return { status: 200, body: { statuses: [] } };
  };
  const r = await g.call("github_issue_read", { url: "acme/api#7" });
  expect(r).toMatchObject({ kind: "ok", result: { kind: "pull_request", labels: ["bug"], pull_request: { check_runs: [{ name: "test", run_id: 55, job_id: 99 }] }, comments: [{ id: 11, body: "looks good" }], next_since: expect.stringContaining("#11") } });
  expect(g.vendor.seen[0]?.headers.authorization).toBe("Bearer token-gh");
}, 60_000);

test("a failed job's log comes through its download redirect, the failing step's tail", async () => {
  g = await pool("bare");
  const log = "##[group]Setup\nok\n##[group]Run tests\nFAIL one\n##[error]Process completed with exit code 1.\n";
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/actions/jobs/99/logs") return { status: 302, headers: { location: `${w.vendor.url}/blob/log.txt` } };
    if (p === "/blob/log.txt") return r.headers.authorization ? { status: 403 } : r.headers.range === "bytes=0-0" ? { status: 206, body: log.slice(0, 1), headers: { "content-range": `bytes 0-0/${log.length}` } } : { status: 200, body: log };
    return { status: 200, body: { steps: [{ name: "Setup", conclusion: "success" }, { name: "Run tests", conclusion: "failure" }] } };
  };
  expect(await g.call("github_job_log", { repo: "acme/api", job_id: 99 })).toMatchObject({ kind: "ok", result: { failing_step: "Run tests", log: expect.stringContaining("FAIL one") } });
}, 60_000);

test("a new issue opens signed with the repository's own label names, then goes on the project with its status", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/labels") return { status: 200, body: [{ name: "Bug" }, { name: "docs" }] };
    if (p === "/repos/acme/api/issues" && r.method === "POST") return { status: 201, body: { number: 5, node_id: "I_5", html_url: "https://github.com/acme/api/issues/5", labels: [] } };
    if (p === "/graphql") {
      const q = String(json(r).query);
      if (q.includes("projectV2(number")) return { status: 200, body: { data: { organization: { projectV2: { id: "P_1", title: "Roadmap", url: "u", closed: false, field: { id: "F_1", options: [{ id: "O_1", name: "🔍 Triage" }] }, items: { nodes: [{ content: { repository: { nameWithOwner: "acme/api" } } }] } } } } } };
      if (q.includes("addProjectV2ItemById")) return { status: 200, body: { data: { addProjectV2ItemById: { item: { id: "PVTI_9" } } } } };
      return { status: 200, body: { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_9" } } } } };
    }
    return { status: 404 };
  };
  const r = await g.call("github_issue_create", { title: "Docs gap", body: "The setup page skips a step.", labels: ["bug"], project: "https://github.com/orgs/acme/projects/3", status: "triage" });
  expect(r).toMatchObject({ kind: "ok" });
  const [issue, add, status] = writes(g);
  expect(path(issue!)).toBe("/repos/acme/api/issues");
  expect(json(issue)).toEqual({ title: "Docs gap", body: `The setup page skips a step.\n\n${SIGNATURE}`, labels: ["Bug"] });
  expect(json(add).variables).toEqual({ project: "P_1", content: "I_5" });
  expect(json(status).variables).toEqual({ project: "P_1", item: "PVTI_9", field: "F_1", option: "O_1" });
  // GitHub refuses a request with no User-Agent: every read, GraphQL call and write carries one.
  expect(g.vendor.seen.every((s) => typeof s.headers["user-agent"] === "string" && s.headers["user-agent"].length > 0)).toBe(true);
}, 60_000);

test("a review is a comment, signed and pinned to the head commit read before review; a moved head is refused", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => (r.method === "GET" ? { status: 200, body: { state: "open", head: { sha: SHA } } } : { status: 200, body: { id: 1, html_url: "u", state: "COMMENTED" } });
  expect(await g.call("github_pr_review", { url: "acme/api#7", event: "comment", body: "Old view.", commit_id: "b".repeat(40) })).toMatchObject({ kind: "refused", why: expect.stringContaining("moved") });
  expect(await g.call("github_pr_review", { url: "acme/api#7", event: "comment", body: "One nit.", comments: [{ path: "a.ts", line: 3, body: "rename" }, { path: "b.ts", line: 9, end_line: 12, body: "extract this" }] })).toMatchObject({ kind: "ok" });
  const [review] = writes(g);
  expect(path(review!)).toBe("/repos/acme/api/pulls/7/reviews");
  const sent = json(review) as { event: string; commit_id: string; body: string; comments: Record<string, unknown>[] };
  expect([sent.event, sent.commit_id]).toEqual(["COMMENT", SHA]);
  // Every line comment carries the signature, not only the review body, and a range keeps its start.
  expect(sent.body).toBe(`One nit.\n\n${SIGNATURE}`);
  expect(sent.comments).toEqual([
    { path: "a.ts", line: 3, side: "RIGHT", body: `rename\n\n${SIGNATURE}` },
    { path: "b.ts", line: 12, side: "RIGHT", start_line: 9, start_side: "RIGHT", body: `extract this\n\n${SIGNATURE}` },
  ]);
}, 60_000);

test("a review posts on a merged pull request (a backtest) and is refused on one closed unmerged; a merged PR's read gives its base", async () => {
  g = await pool("bare");
  const PARENT = "d".repeat(40);
  const MERGE = "c".repeat(40);
  let state: Record<string, unknown> = { state: "closed", merged: true, head: { sha: SHA } };
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { ...state, merge_commit_sha: MERGE, base: { ref: "main" } } };
    if (p === `/repos/acme/api/commits/${MERGE}`) return { status: 200, body: { sha: MERGE, parents: [{ sha: PARENT }, { sha: "e".repeat(40) }] } };
    if (p === "/repos/acme/api/issues/7") return { status: 200, body: { number: 7, html_url: "https://github.com/acme/api/pull/7", repository_url: "x", title: "Fix", state: "closed", labels: [], created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-02T10:00:00Z", comments: 0, pull_request: {} } };
    if (r.method === "GET") return { status: 200, body: p.endsWith("/check-runs") ? { check_runs: [] } : p.endsWith("/status") ? { statuses: [] } : [] };
    return { status: 200, body: { id: 1, html_url: "u", state: "COMMENTED" } };
  };
  expect(await g.call("github_issue_read", { url: "acme/api#7" })).toMatchObject({ kind: "ok", result: { pull_request: { merged: true, merge_commit_sha: MERGE, merge_parent: PARENT } } });
  expect(await g.call("github_pr_review", { url: "acme/api#7", event: "comment", body: "Backtest.", commit_id: SHA })).toMatchObject({ kind: "ok" });
  expect(path(writes(g)[0]!)).toBe("/repos/acme/api/pulls/7/reviews");
  state = { state: "closed", merged: false, head: { sha: SHA } };
  expect(await g.call("github_pr_review", { url: "acme/api#7", event: "comment", body: "Too late.", commit_id: SHA })).toMatchObject({ kind: "refused", why: expect.stringContaining("isn't open or merged") });
  expect(writes(g)).toHaveLength(1);
}, 60_000);

test("instance details are taken out of a review's text, its line comments and a thread reply before they are signed and sent", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { state: "open", head: { sha: SHA }, url: "https://api.github.com/repos/acme/api/pulls/7" } };
    if (p === "/repos/acme/api/pulls/comments/5") return { status: 200, body: { id: 5, pull_request_url: "https://api.github.com/repos/acme/api/pulls/7", in_reply_to_id: null } };
    return { status: 200, body: { id: 1, html_url: "u", state: "COMMENTED" } };
  };
  expect(await g.call("github_pr_review", { url: "acme/api#7", event: "comment", body: "Seen on box1.tail1234.ts.net at 203.0.113.9.", comments: [{ path: "a.ts", line: 3, body: "see /home/ann/app/x.ts" }] })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_pr_thread_reply", { url: "acme/api#7", comment: 5, body: "fixed; config is in /Users/ann/.config/app" })).toMatchObject({ kind: "ok" });
  const [review, reply] = writes(g);
  expect(json(review)).toEqual({ event: "COMMENT", commit_id: SHA, body: `Seen on [x] at [x].\n\n${SIGNATURE}`, comments: [{ path: "a.ts", line: 3, side: "RIGHT", body: `see [x]\n\n${SIGNATURE}` }] });
  expect(json(reply)).toEqual({ body: `fixed; config is in [x]\n\n${SIGNATURE}` });
  for (const w of writes(g)) expect(w.body.toString("utf8")).not.toMatch(/ts\.net|95\.216|\/home\/|\/Users\//);
}, 60_000);

test("posts that go with no AI review have the instance's details and any credential taken out, on any repository", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/other/lib/issues" && r.method === "POST") return { status: 201, body: { number: 9, node_id: "I_9", html_url: "u", labels: [] } };
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { state: "open", head: { sha: SHA }, url: "https://api.github.com/repos/acme/api/pulls/7" } };
    return { status: 201, body: { id: 1, html_url: "u", state: "COMMENTED" } };
  };
  const token = `ghp_${"A".repeat(36)}`;
  expect(await g.call("github_issue_create", { repo: "other/lib", title: "Crash on box1.tail1234.ts.net", body: `Log from /home/ann/app with key ${token}` })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_comment", { url: "other/lib#9", body: `token was ${token}` })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_pr_review", { url: "acme/api#7", event: "comment", body: `Leaked sk-${"b".repeat(24)} here.`, commit_id: SHA })).toMatchObject({ kind: "ok" });
  const [issue, comment, review] = writes(g);
  expect(json(issue)).toEqual({ title: "Crash on [x]", body: `Log from [x] with key [redacted]\n\n${SIGNATURE}` });
  expect(json(comment)).toEqual({ body: `token was [redacted]\n\n${SIGNATURE}` });
  expect(json(review)).toMatchObject({ body: `Leaked [redacted] here.\n\n${SIGNATURE}` });
  for (const w of writes(g)) expect(w.body.toString("utf8")).not.toMatch(/ghp_|sk-b|ts\.net|\/home\//);
  // A pasted authorization header and the core's own token shape are taken out too; a token GitHub would show whole
  // through a Markdown escape is refused, and nothing is sent.
  expect(await g.call("github_issue_comment", { url: "other/lib#9", body: `curl -H "Authorization: Bearer ${"Z".repeat(30)}" with ahqs_${"q".repeat(20)}` })).toMatchObject({ kind: "ok" });
  expect(json(writes(g)[3])).toEqual({ body: `curl -H "Authorization: [redacted]" with [redacted]\n\n${SIGNATURE}` });
  // Ordinary words that name a scheme are not credentials.
  expect(await g.call("github_issue_comment", { url: "other/lib#9", body: "Basic interoperability checks fail" })).toMatchObject({ kind: "ok" });
  expect(json(writes(g)[4])).toEqual({ body: `Basic interoperability checks fail\n\n${SIGNATURE}` });
  const sent = writes(g).length;
  expect(await g.call("github_issue_comment", { url: "other/lib#9", body: `ghp\\_${"A".repeat(36)}` })).toMatchObject({ kind: "refused" });
  expect(await g.call("github_issue_comment", { url: "other/lib#9", body: `ghp&#95;${"A".repeat(36)}` })).toMatchObject({ kind: "refused" });
  expect(writes(g)).toHaveLength(sent);
  // Any scheme's header value goes whole.
  expect(await g.call("github_issue_comment", { url: "other/lib#9", body: "Authorization: ApiKey secret-value-1" })).toMatchObject({ kind: "ok" });
  expect(json(writes(g)[sent])).toEqual({ body: `Authorization: [redacted]\n\n${SIGNATURE}` });
}, 60_000);

test("an issue's body is replaced only on an AidenHQ issue with its marker; labels and state go in the same write", async () => {
  g = await pool("bare");
  let body = "<!-- digest -->\nold text\n\nby a person";
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/labels") return { status: 200, body: [{ name: "stale" }] };
    if (p === "/user") return { status: 200, body: { login: "aiden-bot" } };
    if (r.method === "GET") return { status: 200, body: { number: 3, html_url: "u", state: "open", body, user: { login: "aiden-bot" }, labels: [] } };
    return { status: 200, body: {} };
  };
  expect(await g.call("github_issue_update", { url: "acme/api#3", body: "<!-- digest -->\nnew text" })).toMatchObject({ kind: "refused" });
  expect(writes(g)).toHaveLength(0);
  body = `<!-- digest -->\nold text\n\n${SIGNATURE}`;
  expect(await g.call("github_issue_update", { url: "acme/api#3", body: "<!-- digest -->\nnew text", state: "closed", add_labels: ["STALE"] })).toMatchObject({ kind: "ok" });
  const [patch, labels] = writes(g);
  expect(json(patch)).toEqual({ body: `<!-- digest -->\nnew text\n\n${SIGNATURE}`, state: "closed", state_reason: "completed" });
  expect(json(labels)).toEqual({ labels: ["stale"] });
}, 60_000);

test("reopening a closed issue replaces its Done status when the actor can choose one", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    if (r.method === "GET" && path(r) === "/repos/acme/api/issues/3") return { status: 200, body: { number: 3, node_id: "I_3", html_url: "u", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: null, labels: [] } };
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true, viewerCanReopen: true } } } } };
    return { status: 200, body: { number: 3, html_url: "u", state: "open", state_reason: "reopened" } };
  };
  expect(await g.call("github_issue_update", { url: "acme/api#3", state: "open" })).toMatchObject({ kind: "ok" });
  const [patch] = writes(g);
  expect(`${patch?.method} ${path(patch!)}`).toBe("PATCH /repos/acme/api/issues/3");
  expect(json(patch)).toEqual({ status: "Backlog" });
}, 60_000);

test("an issue author without triage reopens a Done issue with GitHub's GraphQL reopenIssue", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    if (r.method === "GET" && path(r) === "/repos/acme/api/issues/3") return { status: 200, body: { number: 3, node_id: "MDU6SXNzdWUz", html_url: "u", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: null, labels: [] } };
    if (path(r) === "/graphql" && String(json(r).query).startsWith("mutation")) return { status: 200, body: { data: { reopenIssue: { issue: { id: "MDU6SXNzdWUz", state: "OPEN" } } } } };
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: true } } } } };
    return { status: 200, body: {} };
  };
  expect(await g.call("github_issue_update", { url: "acme/api#3", state: "open" })).toMatchObject({ kind: "ok" });
  const [reopen] = writes(g);
  expect(`${reopen?.method} ${path(reopen!)}`).toBe("POST /graphql");
  expect(json(reopen).variables).toEqual({ issueId: "MDU6SXNzdWUz" });
  expect(String(json(reopen).query)).toContain("reopenIssue(input: { issueId: $issueId })");
}, 60_000);

test("an account that can neither choose a status nor reopen is refused with nothing sent", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    if (r.method === "GET" && path(r) === "/repos/acme/api/issues/3") return { status: 200, body: { number: 3, node_id: "I_3", html_url: "u", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: null, labels: [] } };
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    return { status: 200, body: {} };
  };
  expect(await g.call("github_issue_update", { url: "acme/api#3", state: "open" })).toMatchObject({ kind: "refused", why: expect.stringContaining("cannot reopen #3") });
  expect(writes(g)).toEqual([]);
}, 60_000);

test("labels and assignees before a GraphQL reopen stay one accepted plan", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (r.method === "GET" && p === "/repos/acme/api/issues/3") return { status: 200, body: { number: 3, node_id: "I_3", html_url: "u", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: null, labels: [] } };
    if (p === "/repos/acme/api/labels") return { status: 200, body: [{ name: "bug" }] };
    if (p === "/graphql" && String(json(r).query).startsWith("mutation")) return { status: 200, body: { data: { reopenIssue: { issue: { id: "I_3", state: "OPEN" } } } } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: true } } } } };
    return { status: 200, body: {} };
  };
  expect(await g.call("github_issue_update", { url: "acme/api#3", state: "open", add_labels: ["Bug"], add_assignees: ["ann"] })).toMatchObject({ kind: "ok" });
  const sent = writes(g);
  expect(sent.map((r) => `${r.method} ${path(r)}`)).toEqual([
    "POST /repos/acme/api/issues/3/labels",
    "POST /repos/acme/api/issues/3/assignees",
    "POST /graphql",
  ]);
  expect(json(sent[0])).toEqual({ labels: ["bug"] });
  expect(json(sent[1])).toEqual({ assignees: ["ann"] });
  expect(json(sent[2]).variables).toEqual({ issueId: "I_3" });
}, 60_000);

test("a status-null issue still reopens with the state-only PATCH", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => {
    if (r.method === "GET" && path(r) === "/repos/acme/api/issues/3") return { status: 200, body: { number: 3, node_id: "I_3", html_url: "u", state: "closed", state_reason: "completed", status: null, body: null, labels: [] } };
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    return { status: 200, body: { number: 3, html_url: "u", state: "open", state_reason: "reopened" } };
  };
  expect(await g.call("github_issue_update", { url: "acme/api#3", state: "open" })).toMatchObject({ kind: "ok" });
  const [patch] = writes(g);
  expect(`${patch?.method} ${path(patch!)}`).toBe("PATCH /repos/acme/api/issues/3");
  expect(json(patch)).toEqual({ state: "open", state_reason: "reopened" });
}, 60_000);

test("a product bug report has the instance's home paths taken out of its log and keeps the documentation addresses it reproduces with", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  g.vendor.state.answer = (r) => (path(r) === "/search/issues" ? { status: 200, body: { items: [{ number: 40, html_url: "u", state: "open", body: "x\n\nproduct-bug:route" }] } } : { status: 201, body: { id: 77, html_url: "u" } });
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. route to 203.0.113.9", log: "cannot open /home/ann/app/run.log" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:route", title: "Route", body: "Routing fails.", evidence })).toMatchObject({ kind: "ok" });
  const text = String(json(writes(g)[0]).body);
  expect(text).toContain("cannot open [x]");
  expect(text).toContain("route to 203.0.113.9");
  expect(text).not.toContain("/home/ann");
}, 60_000);

test("a product bug scrubs owner data out of the report, refuses what the rewrite cannot reach, and a known fingerprint becomes a comment on its issue", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  await g.setting("github_owner_terms", ["acme-internal.example"]);
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: [{ number: 40, html_url: "u", state: "open", body: `report\n\n🤖 Generated by aiden with [AidenHQ](https://aidenhq.ai)\n\nproduct-bug:boot-loop` }] } };
    return { status: 201, body: { id: 77, html_url: "u" } };
  };
  // A name, host or address the rewrite reaches is taken out of the report and it files; one it cannot reach still refuses.
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Seen on acme-internal.example after update.", evidence })).toMatchObject({ kind: "ok" });
  expect(String(json(writes(g).at(-1)!).body)).toContain("Seen on [redacted] after update.");
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "The box at fe80::1c2 restarts.", evidence })).toMatchObject({ kind: "ok" });
  expect(String(json(writes(g).at(-1)!).body)).toContain("The box at [redacted] restarts.");
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "A key: -----BEGIN RSA\u200bPRIVATE KEY-----\nMIIE", evidence })).toMatchObject({ kind: "refused", why: expect.stringContaining("private key") });
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:192.168.1.10-unreachable", title: "Boot loop", body: "The kernel restarts in a loop after update.", evidence })).toMatchObject({ kind: "refused", why: expect.stringContaining("IP address") });
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "The kernel restarts in a loop after update.", evidence })).toMatchObject({ kind: "ok" });
  const comment = writes(g).at(-1);
  expect(path(comment!)).toBe("/repos/acme/product/issues/40/comments");
  const text = String(json(comment).body);
  expect(text.startsWith("The kernel restarts in a loop after update.\n\n**Module:** kernel@abc1234")).toBe(true);
  expect(text).toMatch(/Origin: instance=[0-9a-f]{12} agent=[0-9a-f]{12}\n\nproduct-bug:boot-loop\n\nSent by assistant/);
  // A completed closure is reopened after the comment, in one plan the gate accepts.
  const completed = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "report\n\nproduct-bug:boot-loop" };
  g.vendor.state.answer = (r) => {
    if (path(r) === "/search/issues") return { status: 200, body: { items: [completed] } };
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true, viewerCanReopen: true } } } } };
    if (r.method === "GET" && path(r) === "/repos/acme/product/issues/43") return { status: 200, body: completed };
    if (r.method === "POST") return { status: 201, body: { id: 78, html_url: "https://github.com/acme/product/issues/43#issuecomment-78" } };
    return { status: 200, body: { id: 4300, html_url: "https://github.com/acme/product/issues/43" } };
  };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 43, state: "open", reopened: true, url: "https://github.com/acme/product/issues/43" } });
  const [again, open] = writes(g).slice(-2);
  expect(path(again!)).toBe("/repos/acme/product/issues/43/comments");
  expect(`${open?.method} ${path(open!)}`).toBe("PATCH /repos/acme/product/issues/43");
  expect(json(open)).toEqual({ status: "Backlog" });
  // The report as posted carries its fingerprint; a person's issue that only mentions it, then goes on, does not.
  g.vendor.state.answer = (r) =>
    path(r) === "/search/issues"
      ? { status: 200, body: { items: [{ number: 41, html_url: "u41", state: "open", body: text }, { number: 42, html_url: "u42", state: "open", body: "See this:\n\nproduct-bug:boot-loop\n\nIt happens daily." }] } }
      : { status: 200, body: [] };
  expect(await g.call("github_product_issue_status", { fingerprints: ["product-bug:boot-loop"] })).toMatchObject({ kind: "ok", result: { issues: [{ number: 41 }] } });
  // With `upstream`, the status read targets the repository the release came from (live_deploy), not github_product_repo;
  // before a release settles there is no repository to ask.
  expect(await g.call("github_product_issue_status", { fingerprints: ["product-bug:boot-loop"], upstream: true })).toMatchObject({ kind: "failed", error: expect.stringContaining("no release has settled") });
  await g.db.owner.pool.query('insert into "mod_github".live_deploy (repo, release, product) values ($1, $2, $3)', ["upstream-org/product", "core-2026.12.24.1", SHA]);
  const asked: string[] = [];
  g.vendor.state.answer = (r) => {
    if (path(r) === "/search/issues") {
      asked.push(decodeURIComponent(r.path));
      return { status: 200, body: { items: [] } };
    }
    return { status: 200, body: [] };
  };
  expect(await g.call("github_product_issue_status", { fingerprints: ["product-bug:boot-loop"], upstream: true })).toMatchObject({ kind: "ok", result: { issues: [] } });
  expect(asked.at(-1)).toContain("repo:upstream-org/product");
  expect(asked.at(-1)).not.toContain("acme/product");
  expect(await g.call("github_product_issue_status", { fingerprints: ["product-bug:boot-loop"] })).toMatchObject({ kind: "ok", result: { issues: [] } });
  expect(asked.at(-1)).toContain("repo:acme/product");
  expect(asked.at(-1)).not.toContain("upstream-org/product");
  // A long fingerprint is normalized before searching; the result still names the request it answered.
  const long = `product-bug:upgrade-runs-${"a".repeat(40)}-${"b".repeat(40)}`;
  const normalized = normaliseFingerprint(long);
  expect(normalized).not.toBe(long);
  g.vendor.state.answer = (r) =>
    path(r) === "/search/issues"
      ? { status: 200, body: { total_count: 1, items: [{ number: 51, html_url: "u51", state: "open", body: `Earlier.\n\n${normalized}` }] } }
      : { status: 200, body: [] };
  expect(await g.call("github_product_issue_status", { fingerprints: [long] })).toMatchObject({ kind: "ok", result: { issues: [{ fingerprint: normalized, requested: long, number: 51 }] } });
  // A search GitHub could not complete, or whose results were cut off, is unresolved rather than absent.
  g.vendor.state.answer = (r) => (path(r) === "/search/issues" ? { status: 200, body: { incomplete_results: true, total_count: 1, items: [] } } : { status: 200, body: [] });
  expect(await g.call("github_product_issue_status", { fingerprints: ["product-bug:boot-loop"] })).toMatchObject({ kind: "ok", result: { issues: [], unresolved: [{ fingerprint: "product-bug:boot-loop", why: expect.stringContaining("incomplete") }] } });
  g.vendor.state.answer = (r) => (path(r) === "/search/issues" ? { status: 200, body: { incomplete_results: false, total_count: 25, items: [] } } : { status: 200, body: [] });
  expect(await g.call("github_product_issue_status", { fingerprints: ["product-bug:boot-loop"] })).toMatchObject({ kind: "ok", result: { issues: [], unresolved: [{ fingerprint: "product-bug:boot-loop", why: expect.stringContaining("25") }] } });
  // A closed issue whose event read fails still answers with its number and state, without fixed_in.
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { total_count: 1, items: [{ number: 52, html_url: "u52", state: "closed", state_reason: "completed", body: "Earlier.\n\nproduct-bug:boot-loop" }] } };
    if (p === "/repos/acme/product/issues/52/events") return { status: 500, body: {} };
    return { status: 200, body: [] };
  };
  const closed = await g.call("github_product_issue_status", { fingerprints: ["product-bug:boot-loop"] });
  expect(closed).toMatchObject({ kind: "ok", result: { issues: [{ number: 52, state: "closed", state_reason: "completed" }] } });
  expect(JSON.stringify(closed)).not.toContain("fixed_in");
}, 60_000);

test("a product report on a Done issue reopens through GraphQL when the account has no status permission, and opens one linked successor when it cannot reopen", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const issues: { number: number; node_id: string; html_url: string; state: string; state_reason: string | null; status: { name: string; category: string }; body: string }[] = [issue];
  let canReopen = true;
  let patches = 0;
  let comments = 0;
  let created = 0;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: issues.map((i) => ({ number: i.number, html_url: i.html_url, state: i.state, state_reason: i.state_reason ?? null, body: i.body })) } };
    if (p === "/graphql" && String(json(r).query).startsWith("mutation")) return { status: 200, body: { data: { reopenIssue: { issue: { id: "I_43", state: "OPEN" } } } } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: canReopen } } } } };
    const at = p.match(/^\/repos\/acme\/product\/issues\/(\d+)$/);
    if (r.method === "GET" && at) {
      const found = issues.find((i) => i.number === Number(at[1]));
      return found ? { status: 200, body: found } : { status: 404, body: {} };
    }
    if (r.method === "POST" && /^\/repos\/acme\/product\/issues\/\d+\/comments$/.test(p)) return (comments++, { status: 201, body: { id: comments, html_url: `${p.replace("/comments", "")}#issuecomment-${comments}` } });
    if (r.method === "PATCH" && p === "/repos/acme/product/issues/43") return (patches++, { status: 200, body: issue });
    if (r.method === "POST" && p === "/repos/acme/product/issues") {
      const sent = json(r) as { title: string; body: string };
      const number = 50 + created;
      created++;
      const successor = { number, node_id: `I_${number}`, html_url: `https://github.com/acme/product/issues/${number}`, state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body: sent.body };
      issues.push(successor);
      return { status: 201, body: successor };
    }
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 43, state: "open", reopened: true } });
  expect(writes(g).map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /repos/acme/product/issues/43/comments", "POST /graphql"]);
  expect(json(writes(g)[1]).variables).toEqual({ issueId: "I_43" });
  expect(patches).toBe(0);
  expect(created).toBe(0);
  // When the account can neither choose a status nor reopen, one open successor linked to the closed issue carries the report.
  canReopen = false;
  const before = writes(g).length;
  const closed = await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence });
  expect(closed).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 50, state: "open", successor_of: 43 } });
  expect(closed).not.toMatchObject({ result: { reopened: true } });
  const createdWrites = writes(g).slice(before);
  expect(createdWrites.map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /repos/acme/product/issues"]);
  const successorBody = String(json(createdWrites[0]).body);
  expect(successorBody.startsWith("**Recurrence of closed acme/product#43** <!-- aidenhq:recurrence -->\n\nStill restarts.")).toBe(true);
  expect(successorBody).toContain("**Module:** kernel@abc1234");
  expect(successorBody).toContain("boom");
  expect(successorBody).toContain("\n\nproduct-bug:boot-loop\n\nSent by ");
  expect(created).toBe(1);
  expect(issues.filter((i) => i.state === "open")).toHaveLength(1);
  // A later recurrence on the same fingerprint comments on the open successor instead of opening another issue.
  const retryBefore = writes(g).length;
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Restarts again.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 50, state: "open" } });
  expect(writes(g).slice(retryBefore).map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /repos/acme/product/issues/50/comments"]);
  expect(created).toBe(1);
}, 60_000);

test("a successor recorded for a closed issue dedupes a recurrence before GitHub's search indexes it", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const successor = { number: 50, node_id: "I_50", html_url: "https://github.com/acme/product/issues/50", state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body: "" };
  let successorBody = "";
  let created = 0;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    // Search stays on the closed issue: the recorded successor is what makes a retry dedupe.
    if (p === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    const at = p.match(/^\/repos\/acme\/product\/issues\/(\d+)$/);
    if (r.method === "GET" && at) {
      if (Number(at[1]) === 43) return { status: 200, body: issue };
      if (Number(at[1]) === 50) return { status: 200, body: { ...successor, body: successorBody } };
      return { status: 404, body: {} };
    }
    if (r.method === "POST" && p === "/repos/acme/product/issues") {
      successorBody = String(json(r).body);
      created++;
      return { status: 201, body: { ...successor, body: successorBody } };
    }
    if (r.method === "POST" && p === "/repos/acme/product/issues/50/comments") return { status: 201, body: { id: 1, html_url: `${successor.html_url}#issuecomment-1` } };
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 50, state: "open", successor_of: 43 } });
  expect(created).toBe(1);
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts again.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 50, state: "open" } });
  expect(created).toBe(1);
  expect(writes(g).filter((r) => path(r) === "/repos/acme/product/issues")).toHaveLength(1);
}, 60_000);

test("two concurrent recurrences on a closed-completed issue open exactly one successor", async () => {
  g = await pool("bare");
  const w = g;
  await g.setting("github_product_repo", "acme/product");
  const second = await g.h.agent("assistant2");
  await g.h.q("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, $2, connection, tool from core.tools where workspace_id = $1 and connection like 'github%'", [g.h.ws, second]);
  const issue = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const issues: { number: number; node_id: string; html_url: string; state: string; state_reason: string | null; status: { name: string; category: string }; body: string }[] = [issue];
  let created = 0;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: issues.map((i) => ({ number: i.number, html_url: i.html_url, state: i.state, state_reason: i.state_reason, body: i.body })) } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    const at = p.match(/^\/repos\/acme\/product\/issues\/(\d+)$/);
    if (r.method === "GET" && at) {
      const found = issues.find((i) => i.number === Number(at[1]));
      return found ? { status: 200, body: found } : { status: 404, body: {} };
    }
    if (r.method === "POST" && p === "/repos/acme/product/issues") {
      const sent = json(r) as { title: string; body: string };
      const number = 50 + created;
      created++;
      const successor = { number, node_id: `I_${number}`, html_url: `https://github.com/acme/product/issues/${number}`, state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body: sent.body };
      issues.push(successor);
      return { status: 201, body: successor };
    }
    if (r.method === "POST" && p.endsWith("/comments")) return { status: 201, body: { id: 1, html_url: `${p}#issuecomment-1` } };
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  const callAs = async (agent: typeof second, title: string) => {
    let result: Awaited<ReturnType<GithubWorld["call"]>> | undefined;
    w.h.bodies.set(agent, async (a) => ((result = await a.tool("github_product_issue", { connection: CONN, tool: "github_product_issue", args: { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence } })), {}));
    await w.h.task(agent, { title });
    return until(`${title} to answer`, async () => result, 20_000);
  };
  const [one, two] = await Promise.all([callAs(w.agent, "recurrence one"), callAs(second, "recurrence two")]);
  expect(created).toBe(1);
  expect(issues.filter((i) => i.state === "open")).toHaveLength(1);
  expect([one, two].filter((r) => r.kind === "ok").length).toBeGreaterThanOrEqual(1);
  for (const r of [one, two]) if (r.kind === "ok") expect(r).toMatchObject({ result: { number: 50, state: "open" } });
}, 60_000);

test("a successor GitHub refuses is never reported recorded", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  let allow = false;
  let created = 0;
  let createdBody = "";
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    if (r.method === "GET" && p === "/repos/acme/product/issues/43") return { status: 200, body: issue };
    if (r.method === "GET" && p === "/repos/acme/product/issues/50") return { status: 200, body: { number: 50, node_id: "I_50", html_url: "https://github.com/acme/product/issues/50", state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body: createdBody } };
    if (r.method === "POST" && p === "/repos/acme/product/issues") {
      if (!allow) return { status: 403, body: { message: "Resource not accessible by integration" } };
      created++;
      createdBody = String(json(r).body);
      return { status: 201, body: { number: 50, node_id: "I_50", html_url: "https://github.com/acme/product/issues/50", state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body: createdBody } };
    }
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  const result = await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence });
  expect(result).not.toMatchObject({ kind: "ok" });
  expect(result).toMatchObject({ kind: expect.stringMatching(/failed|refused/) });
  expect(await g.h.q("select state from core.writes where tool = 'github_product_issue'")).toEqual([{ state: "failed" }]);
  // A definite refusal released the claim, so a retry files the successor without waiting out the claim lease.
  allow = true;
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 50, state: "open", successor_of: 43 } });
  expect(created).toBe(1);
}, 60_000);

test("a successor whose creation answer is lost keeps its claim until the issue is found or the write fails", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const issues: { number: number; node_id: string; html_url: string; state: string; state_reason: string | null; status: { name: string; category: string }; body: string }[] = [issue];
  let created = 0;
  let indexed = false;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") {
      const shown = indexed ? issues : [issue];
      return { status: 200, body: { items: shown.map((i) => ({ number: i.number, html_url: i.html_url, state: i.state, state_reason: i.state_reason ?? null, body: i.body })) } };
    }
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    const at = p.match(/^\/repos\/acme\/product\/issues\/(\d+)$/);
    if (r.method === "GET" && at) {
      const found = issues.find((i) => i.number === Number(at[1]));
      return found ? { status: 200, body: found } : { status: 404, body: {} };
    }
    if (r.method === "POST" && p === "/repos/acme/product/issues") {
      const sent = json(r) as { title: string; body: string };
      const number = 50 + created;
      created++;
      issues.push({ number, node_id: `I_${number}`, html_url: `https://github.com/acme/product/issues/${number}`, state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body: sent.body });
      // GitHub created the issue and the answer was lost to a 500: the write becomes unknown.
      return { status: 500, body: { message: "Server Error" } };
    }
    if (r.method === "POST" && p === "/repos/acme/product/issues/50/comments") return { status: 201, body: { id: 1, html_url: `${issue.html_url}#issuecomment-1` } };
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toEqual({ kind: "unknown" });
  expect(created).toBe(1);
  expect(await g.h.q("select state from core.writes where tool = 'github_product_issue'")).toEqual([{ state: "unknown" }]);
  expect((await g.db.owner.pool.query("select issue from mod_github.product_successors")).rows).toEqual([{ issue: null }]);
  // Even after the claim lease would have expired, the unknown write's claim is retained: a retry does not create a second issue.
  await g.db.owner.pool.query("update mod_github.product_successors set claimed_at = now() - interval '30 minutes'");
  const retry = await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence });
  expect(retry.kind).not.toBe("ok");
  expect(created).toBe(1);
  expect(writes(g).filter((r) => path(r) === "/repos/acme/product/issues")).toHaveLength(1);
  // Once GitHub search indexes the issue, a recurrence dedupes to it as a comment instead of opening another successor.
  indexed = true;
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 50, state: "open" } });
  expect(created).toBe(1);
  expect(writes(g).filter((r) => path(r) === "/repos/acme/product/issues")).toHaveLength(1);
}, 60_000);

test("a successor prepared before another call filed it comments on that issue instead of refusing to send", async () => {
  g = await pool("bare");
  const w = g;
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const successor = { number: 50, node_id: "I_50", html_url: "https://github.com/acme/product/issues/50", state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  let searches = 0;
  g.vendor.state.answer = async (r) => {
    const p = path(r);
    if (p === "/search/issues") {
      searches++;
      // Between the report's preparation and its plan, another call files the successor and records it.
      if (searches === 2) await w.db.owner.pool.query("insert into mod_github.product_successors (repo, fingerprint, target, issue) values ('acme/product', 'product-bug:boot-loop', 43, 50)");
      return { status: 200, body: { items: [issue] } };
    }
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    if (r.method === "GET" && p === "/repos/acme/product/issues/43") return { status: 200, body: issue };
    if (r.method === "GET" && p === "/repos/acme/product/issues/50") return { status: 200, body: successor };
    if (r.method === "POST" && p === "/repos/acme/product/issues/50/comments") return { status: 201, body: { id: 1, html_url: `${successor.html_url}#issuecomment-1` } };
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  const result = await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence });
  expect(result).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 50, state: "open" } });
  expect(writes(g).filter((r) => path(r) === "/repos/acme/product/issues")).toHaveLength(0);
  expect(writes(g).filter((r) => path(r) === "/repos/acme/product/issues/50/comments")).toHaveLength(1);
}, 60_000);

test("a recurrence whose reopen is refused after the comment is not reported recorded", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, node_id: "I_43", html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  let comments = 0;
  let patches = 0;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true, viewerCanReopen: false } } } } };
    if (r.method === "GET" && p === "/repos/acme/product/issues/43") return { status: 200, body: issue };
    if (r.method === "POST" && p === "/repos/acme/product/issues/43/comments") return (comments++, { status: 201, body: { id: comments, html_url: `${issue.html_url}#issuecomment-${comments}` } });
    if (r.method === "PATCH" && p === "/repos/acme/product/issues/43") return (patches++, { status: 403, body: { message: "Resource not accessible by integration" } });
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toEqual({ kind: "unknown" });
  expect(comments).toBe(1);
  expect(patches).toBe(1);
  expect(await g.h.q("select state from core.writes where tool = 'github_product_issue'")).toEqual([{ state: "unknown" }]);
}, 60_000);

test("a plan whose read GitHub permanently refuses fails as plan_failed, while a transient vendor fault stays plan_unavailable", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  const report = { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence, comments_on: "#6" };
  // A deleted or inaccessible issue is a permanent client refusal: the subscription records it instead of retrying forever.
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/product/issues/6" ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: {} });
  expect(await g.call("github_product_issue", report)).toMatchObject({ kind: "refused", code: "plan_failed", why: expect.stringContaining("404") });
  // A rate limit or server fault stays transient, so the batch is retried rather than disposed.
  for (const status of [429, 503]) {
    g.vendor.state.answer = (r) => (path(r) === "/repos/acme/product/issues/6" ? { status, body: { message: "try later" } } : { status: 200, body: {} });
    expect(await g.call("github_product_issue", report)).toMatchObject({ kind: "refused", code: "plan_unavailable" });
  }
  // A sign-in GitHub refused and would not renew is permanent too (and marks the connection needing reconnection).
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/product/issues/6" ? { status: 401, body: { message: "Bad credentials" } } : { status: 200, body: {} });
  expect(await g.call("github_product_issue", report)).toMatchObject({ kind: "refused", code: "plan_failed", why: expect.stringContaining("401") });
  expect(writes(g)).toHaveLength(0);
}, 60_000);

test("a product report whose reopen GitHub definitely refused recovers the reopen once", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, closed_at: "2026-12-15T12:00:00Z", body: "Earlier.\n\nproduct-bug:boot-loop" };
  const comments: string[] = [];
  const patchBodies: unknown[] = [];
  let applied = 0;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true } } } } };
    if (r.method === "POST" && p === "/repos/acme/product/issues/43/comments") {
      comments.push(String(json(r).body));
      return { status: 201, body: { id: 1, html_url: `${issue.html_url}#issuecomment-1` } };
    }
    if (r.method === "PATCH" && p === "/repos/acme/product/issues/43") {
      patchBodies.push(json(r));
      if (patchBodies.length === 1) return { status: 422, body: { message: "Validation Failed" } };
      issue.state = "open";
      issue.state_reason = "reopened";
      applied++;
      return { status: 200, body: issue };
    }
    if (r.method === "GET" && p === "/repos/acme/product/issues/43") return { status: 200, body: issue };
    if (r.method === "GET" && p === "/repos/acme/product/issues/43/comments") return { status: 200, body: comments.map((body, i) => ({ id: i + 1, body, created_at: "2026-12-16T19:00:00Z" })) };
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toMatchObject({ kind: "ok", result: { deduplicated: true, number: 43, state: "open", reopened: true } });
  expect(comments).toHaveLength(1);
  expect(patchBodies).toEqual([{ status: "Backlog" }, { status: "Backlog" }]);
  expect(applied).toBe(1);
  expect(issue.state).toBe("open");
  expect(await g.h.q("select state from core.writes where tool = 'github_product_issue'")).toEqual([{ state: "delivered" }]);
  // Re-proof of the delivered open issue sends no write.
  const row = (await g.h.q("select effect_key from core.writes where tool = 'github_product_issue'"))[0];
  const before = writes(g).length;
  expect(await g.h.host.executor.status?.({ ws: g.h.ws, connection: CONN, effectKey: String(row?.effect_key) })).toMatchObject({ state: "delivered", result: { number: 43, state: "open", reopened: true } });
  expect(writes(g)).toHaveLength(before);
}, 90_000);

// A lost answer may still be in flight at GitHub: neither the immediate proof nor any later one may send the reopen again.
test("a product report whose reopen answer was lost stays unknown and is never replayed", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, closed_at: "2026-12-15T12:00:00Z", body: "Earlier.\n\nproduct-bug:boot-loop" };
  const comments: string[] = [];
  let patches = 0;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true } } } } };
    if (r.method === "POST" && p === "/repos/acme/product/issues/43/comments") {
      comments.push(String(json(r).body));
      return { status: 201, body: { id: 1, html_url: `${issue.html_url}#issuecomment-1` } };
    }
    if (r.method === "PATCH" && p === "/repos/acme/product/issues/43") return (patches++, { drop: true });
    if (r.method === "GET" && p === "/repos/acme/product/issues/43") return { status: 200, body: issue };
    if (r.method === "GET" && p === "/repos/acme/product/issues/43/comments") return { status: 200, body: comments.map((body, i) => ({ id: i + 1, body, created_at: "2026-12-16T19:00:00Z" })) };
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toEqual({ kind: "unknown" });
  expect(comments).toHaveLength(1);
  expect(patches).toBe(1);
  const row = (await g.h.q("select id, state, outcome from core.writes where tool = 'github_product_issue'"))[0];
  expect(row?.state).toBe("unknown");
  expect(row?.outcome).toMatchObject({ sent: [0, 1] });
  expect(row?.outcome).not.toHaveProperty("notAppliedFrom");
  const id = WriteId.parse(String(row?.id));
  expect(await g.h.core.writes.proveUnknown(g.h.ws, id)).toBe("unknown");
  await g.h.q("update core.writes set updated_at = now() - interval '16 minutes' where id = $1", [row?.id]);
  expect(await g.h.core.writes.proveUnknown(g.h.ws, id)).toBe("unknown");
  expect(patches).toBe(1);
  expect(comments).toHaveLength(1);
  expect(issue.state).toBe("closed");
}, 90_000);

test("a resumed reopen whose answer is lost is not sent again", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  const issue = { number: 43, html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, closed_at: "2026-12-15T12:00:00Z", body: "Earlier.\n\nproduct-bug:boot-loop" };
  const comments: string[] = [];
  let patches = 0;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true } } } } };
    if (r.method === "POST" && p === "/repos/acme/product/issues/43/comments") {
      comments.push(String(json(r).body));
      return { status: 201, body: { id: 1, html_url: `${issue.html_url}#issuecomment-1` } };
    }
    if (r.method === "PATCH" && p === "/repos/acme/product/issues/43") {
      patches++;
      return patches === 1 ? { status: 422, body: { message: "Validation Failed" } } : { drop: true };
    }
    if (r.method === "GET" && p === "/repos/acme/product/issues/43") return { status: 200, body: issue };
    if (r.method === "GET" && p === "/repos/acme/product/issues/43/comments") return { status: 200, body: comments.map((body, i) => ({ id: i + 1, body, created_at: "2026-12-16T19:00:00Z" })) };
    return { status: 404, body: {} };
  };
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toEqual({ kind: "unknown" });
  expect(comments).toHaveLength(1);
  expect(patches).toBe(2);
  const row = (await g.h.q("select id, outcome from core.writes where tool = 'github_product_issue'"))[0];
  expect(row?.outcome).not.toHaveProperty("notAppliedFrom");
  const id = WriteId.parse(String(row?.id));
  await g.h.q("update core.writes set updated_at = now() - interval '16 minutes' where id = $1", [row?.id]);
  expect(await g.h.core.writes.proveUnknown(g.h.ws, id)).toBe("unknown");
  expect(patches).toBe(2);
  expect(comments).toHaveLength(1);
  expect(issue.state).toBe("closed");
}, 90_000);

test("a partial product report with an absent or ambiguous marked comment stays unknown and sends no reopen", async () => {
  for (const mode of ["comment hidden", "closure changed", "reopened then closed"] as const) {
    g = await pool("bare");
    await g.setting("github_product_repo", "acme/product");
    const issue = { number: 43, html_url: "https://github.com/acme/product/issues/43", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, closed_at: mode === "reopened then closed" ? "2026-12-16T19:10:00Z" : "2026-12-15T12:00:00Z", body: "Earlier.\n\nproduct-bug:boot-loop" };
    const comments: string[] = [];
    const commentsVisible = mode !== "comment hidden";
    let patches = 0;
    g.vendor.state.answer = (r) => {
      const p = path(r);
      if (p === "/search/issues") return { status: 200, body: { items: [issue] } };
      if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true } } } } };
      if (r.method === "POST" && p === "/repos/acme/product/issues/43/comments") {
        comments.push(String(json(r).body));
        return { status: 201, body: { id: 1, html_url: `${issue.html_url}#issuecomment-1` } };
      }
      if (r.method === "PATCH" && p === "/repos/acme/product/issues/43") {
        patches++;
        if (mode === "closure changed") issue.state_reason = "not_planned";
        return { drop: true };
      }
      if (r.method === "GET" && p === "/repos/acme/product/issues/43") return { status: 200, body: issue };
      if (r.method === "GET" && p === "/repos/acme/product/issues/43/comments") return { status: 200, body: commentsVisible ? comments.map((body, i) => ({ id: i + 1, body, created_at: "2026-12-16T19:00:00Z" })) : [] };
      return { status: 404, body: {} };
    };
    const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
    expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence })).toEqual({ kind: "unknown" });
    expect(comments).toHaveLength(1);
    expect(patches).toBe(1);
    expect((await g.h.q("select state from core.writes where tool = 'github_product_issue'"))[0]).toEqual({ state: "unknown" });
    // Asking the module's proof again still sends nothing while the proof is inconclusive.
    const row = (await g.h.q("select effect_key from core.writes where tool = 'github_product_issue'"))[0];
    expect(await g.h.host.executor.status?.({ ws: g.h.ws, connection: CONN, effectKey: String(row?.effect_key) })).toBe("unknown");
    expect(patches).toBe(1);
    expect(comments).toHaveLength(1);
    expect(issue.state).toBe("closed");
  }
}, 90_000);

test("a product bug normalises the fingerprint before it is filed and dedupes case and punctuation into one issue", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  await g.setting("github_owner_terms", ["acme-internal.example", "Ada"]);
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it on acme-internal.example", log: "boom" };
  let opened: { title: string; body: string } | undefined;
  let comment = "";
  g.vendor.state.answer = (r) => {
    const p = path(r);
    // Search returns the issue as it was posted, signature and fingerprint included.
    if (p === "/search/issues") return { status: 200, body: { items: opened ? [{ number: 12, html_url: "u12", state: "open", body: opened.body }] : [] } };
    if (p === "/repos/acme/product/issues" && r.method === "POST") {
      opened = json(r) as { title: string; body: string };
      return { status: 201, body: { number: 12, html_url: "u12" } };
    }
    if (p.endsWith("/issues/12/comments")) {
      comment = String(json(r).body);
      return { status: 201, body: { id: 77, html_url: "u12#c77" } };
    }
    return { status: 200, body: [] };
  };
  const first = await g.call("github_product_issue", { fingerprint: "product-bug:Runner Rebase Asks", title: "Boot loop on Ada", body: "Seen on acme-internal.example after update.", evidence });
  expect(first).toMatchObject({ kind: "ok" });
  expect(opened?.title).toBe("Boot loop on [redacted]");
  expect(opened?.body.startsWith("Seen on [redacted] after update.\n\n**Module:** kernel@abc1234")).toBe(true);
  expect(opened?.body).toContain("1. run it on [redacted]");
  // The kernel signs the body after the hook, so the fingerprint is the last paragraph before the signature.
  expect(opened?.body).toContain("\n\nproduct-bug:runner-rebase-asks\n\nSent by ");
  // The fleet's own spelling of it: normalised, so it is a comment on that issue rather than a second one.
  // A write answers with GitHub's own answer, so the dedupe shows as the comment filed on issue 12 and no second issue.
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:runner_rebase asks", title: "Boot loop", body: "The kernel restarts in a loop.", evidence })).toMatchObject({ kind: "ok", result: { html_url: "u12#c77" } });
  expect(writes(g).filter((r) => path(r) === "/repos/acme/product/issues")).toHaveLength(1);
  expect(comment).toContain("\n\nproduct-bug:runner-rebase-asks\n\nSent by ");
}, 60_000);

test("two long fingerprints that normalise close together stay distinct", () => {
  const long = (tail: string) => `product-bug:${"x".repeat(90)}${tail}`;
  expect(normaliseFingerprint(long("a"))).not.toBe(normaliseFingerprint(long("b")));
  expect(normaliseFingerprint("product-bug:Telegram Typing")).toBe("product-bug:telegram-typing");
  expect(normaliseFingerprint("product-bug:telegram-typing-indicator")).not.toBe("product-bug:telegram-typing");
});

test("a thread is resolved by its GraphQL id, found from the comment the agent named; one GitHub already resolved is a successful no-op", async () => {
  g = await pool("bare");
  let resolved = false;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { url: "https://api.github.com/repos/acme/api/pulls/7" } };
    if (p === "/repos/acme/api/pulls/comments/500") return { status: 200, body: { id: 500, pull_request_url: "https://api.github.com/repos/acme/api/pulls/7" } };
    if (String(json(r).query).startsWith("query")) return { status: 200, body: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "PRRT_1", isResolved: resolved, isOutdated: false, path: "a.ts", line: 3, comments: { nodes: [{ fullDatabaseId: "500", url: "u", body: "nit", author: { login: "bo" } }] } }] } } } } } };
    return { status: 200, body: { data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } } };
  };
  for (const already of [false, true]) {
    resolved = already;
    const before = writes(g).length;
    expect(await g.call("github_pr_thread_resolve", { url: "acme/api#7", comment: 500 })).toMatchObject({ kind: "ok" });
    const posts = writes(g).slice(before);
    expect(posts).toHaveLength(1);
    expect(String(json(posts[0]).query)).toContain("resolveReviewThread");
    expect(json(posts[0]).variables).toEqual({ thread: "PRRT_1" });
  }
}, 60_000);

test("the issue link works with GitHub signed out, and a large board reads page by page by its cursor", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  await g.h.q("update core.connections set status = 'needs_connect' where name = 'github'");
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  const link = await g.call("github_issue_link", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Restarts in a loop.", evidence }, "github_report_link");
  expect(link).toMatchObject({ kind: "ok", result: { url: expect.stringContaining("https://github.com/acme/product/issues/new?title=Boot%20loop") } });
  await g.h.q("update core.connections set status = 'connected' where name = 'github'");
  const edge = (i: number) => ({ cursor: `c${i}`, node: { content: { __typename: "Issue", title: `Item ${i} ${"x".repeat(400)}`, url: "u", state: "OPEN", repository: { nameWithOwner: "acme/api" } }, fieldValues: { nodes: [] } } });
  g.vendor.state.answer = () => ({ status: 200, body: { data: { organization: { projectV2: { title: "Roadmap", url: "u", closed: false, fields: { nodes: [] }, items: { totalCount: 100, pageInfo: { hasNextPage: false, endCursor: "c99" }, edges: Array.from({ length: 100 }, (_, i) => edge(i)) } } } } } });
  const r = await g.call("github_project_read", { org: "acme", number: 3 });
  const page = r.kind === "ok" ? (r.result as { items: unknown[]; next_cursor: string | null }) : undefined;
  expect(JSON.stringify(page).length).toBeLessThan(13_000);
  expect(page?.next_cursor).toBe(`c${(page?.items.length ?? 0) - 1}`);
}, 60_000);

test("a product bug whose signature would carry owner data is refused before anything is sent", async () => {
  g = await pool("bare");
  await g.setting("github_product_repo", "acme/product");
  await g.setting("github_owner_terms", ["Signy McOwner"]);
  await g.setting("agent_signature", "Sent by {agent} for Signy McOwner");
  g.vendor.state.answer = () => ({ status: 200, body: { items: [] } });
  const evidence = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
  expect(await g.call("github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Restarts in a loop.", evidence })).toMatchObject({ kind: "refused", why: expect.stringContaining("signature") });
  expect(writes(g)).toHaveLength(0);
}, 60_000);

test("a commit status is one POST to the commit, only for an aidenhq/<name> context", async () => {
  g = await pool("bare");
  g.vendor.state.answer = () => ({ status: 201, body: { id: 1 } });
  const args = { repo: "acme/api", sha: SHA, context: "aidenhq/review", state: "failure", description: "2 important findings open" };
  expect(await g.call("github_commit_status", args)).toMatchObject({ kind: "ok" });
  const [post] = writes(g);
  expect([post?.method, path(post as Seen)]).toEqual(["POST", `/repos/acme/api/statuses/${SHA}`]);
  expect(json(post)).toEqual({ state: "failure", context: "aidenhq/review", description: "2 important findings open" });
  // A context outside aidenhq/ is not this tool's to set, and a bad state or a short sha never reaches GitHub.
  for (const bad of [{ context: "ci/build" }, { state: "done" }, { sha: "abc123" }, { description: " " }]) {
    expect(await g.call("github_commit_status", { ...args, ...bad })).toMatchObject({ kind: expect.stringMatching(/failed|refused/) });
  }
  expect(writes(g)).toHaveLength(1);
}, 60_000);

test("a delivered comment's write receipt names GitHub's node id and the text GitHub got, so the feed can tell the fleet's echo", async () => {
  g = await pool("bare");
  g.vendor.state.answer = (r) => (r.method === "POST" ? { status: 201, body: { id: 501, node_id: "IC_kwDOtest501", title: "PR_kwDOplanted9", html_url: "https://github.com/acme/api/issues/7#issuecomment-501", body: String(json(r).body) } } : { status: 200, body: {} });
  // The text names another node (a PR its author planted its own id in), and so does another top-level field (an issue's
  // title): the answer holds that id, but never as its own.
  expect(await g.call("github_issue_comment", { repo: "acme/api", number: 7, body: "Fixed in abc, see PR_kwDOplanted9 too." })).toMatchObject({ kind: "ok" });
  const got = String(json(writes(g)[0]).body);
  expect(got).toMatch(/^Fixed in abc, see PR_kwDOplanted9 too\.\n\nSent by assistant /);
  // What the host's `writes.echo` answers the feed for the github module's connection.
  const echo = (target: string, text: string) => echoOf(g!.core.store, g!.h.ws, [CONN], target, text);
  expect(await echo("IC_kwDOtest501", got)).toMatchObject({ kind: "own" });
  // The same text at another node, or edited text at this one, is not the fleet's write.
  expect(await echo("IC_kwDOtest502", got)).toEqual({ kind: "none" });
  expect(await echo("IC_kwDOtest501", `${got}\n\nedited`)).toEqual({ kind: "none" });
  // The write's object is the one its answer's own id names, never an id in the text or title it carries.
  expect(await echo("PR_kwDOplanted9", got)).toEqual({ kind: "none" });
}, 60_000);
