import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { signedClean } from "../src/product.ts";
import { TaskId, type AgentId } from "../../../src/kinds/index.ts";
import type { CodeHost } from "../../../src/sandbox/index.ts";
import { moduleFacts } from "../../../src/runtime/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { CONN, githubWorld, type GithubWorld } from "../../../test/github-world.ts";
import { until } from "../../../test/until.ts";

// The code host's PR writes on the github connection, through the module's real worker against a fake GitHub: a PR opens
// only from the task's own branch and records its task, scoped (security) work never opens one where it may not, a merge
// is decided by the merge rule and bound to its head, and a merge whose answer was lost is proved only by its own mark.
// Synthetic data only.

let g: GithubWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

const HEAD = "a".repeat(40);
const SIGNATURE = "Sent by assistant from [AidenHQ](https://aidenhq.ai)";
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET" && !(path(r) === "/graphql" && String(json(r).query).startsWith("query")));

// A tool call from a fresh task of the agent, whose arguments may name the task's number (its branch namespace).
async function callIn(w: GithubWorld, tool: string, args: (n: number) => unknown, o: { agent?: AgentId; parent?: TaskId } = {}): Promise<{ result: ToolResult; task: TaskId }> {
  const agent = o.agent ?? w.agent;
  let result: ToolResult | undefined;
  w.h.bodies.set(agent, async (a) => {
    const [t] = await w.h.q("select number from core.tasks where id = $1", [a.task]);
    result = await a.tool(tool, { connection: CONN, tool, args: args(Number(t?.number)) });
    return {};
  });
  const task = await w.h.task(agent, o.parent ? { parent: o.parent } : {});
  return { result: await until(`${tool} to answer`, async () => result, 20_000), task };
}

// GitHub's answer for a branch's tip and open PRs (graphql/branch_prs.graphql); `null` for no such branch.
function branchPrs(r: Seen, prs: (branch: string) => { number: number; repo: string; body?: string }[] | null, tip = "e".repeat(40)) {
  const ref = z.object({ variables: z.object({ ref: z.string().startsWith("refs/heads/") }) }).parse(json(r)).variables.ref.slice("refs/heads/".length);
  const open = prs(ref);
  return { status: 200, body: { data: { repository: { ref: open === null ? null : { target: { oid: tip }, associatedPullRequests: { nodes: open.map((p) => ({ number: p.number, url: `https://github.com/${p.repo}/pull/${p.number}`, body: p.body ?? "", baseRepository: { nameWithOwner: p.repo } })) } } } } } };
}
const isBranchQuery = (r: Seen) => path(r) === "/graphql" && String(json(r).query).includes("associatedPullRequests");

// GitHub's merge state for a PR at HEAD: open on main, `ci` and the review status as given, mergeable as given.
function mergeState(o: { checks?: { name: string; conclusion: string | null }[]; head?: string; merge?: string; fork?: boolean; labels?: string[]; filesCut?: boolean } = {}) {
  const nodes = (o.checks ?? [{ name: "ci", conclusion: "SUCCESS" }]).map((c, i) => ({ __typename: "CheckRun", databaseId: 10 + i, name: c.name, status: c.conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion: c.conclusion, startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z" }));
  return {
    data: {
      repository: {
        defaultBranchRef: { name: "main" },
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        rebaseMergeAllowed: false,
        pullRequest: {
          number: 7,
          state: "OPEN",
          isDraft: false,
          isCrossRepository: o.fork ?? false,
          headRefName: "fix",
          headRefOid: o.head ?? HEAD,
          baseRefName: "main",
          mergeStateStatus: o.merge ?? "CLEAN",
          reviewDecision: null,
          labels: { nodes: (o.labels ?? []).map((name) => ({ name })) },
          latestOpinionatedReviews: { nodes: [] },
          files: { pageInfo: { hasNextPage: o.filesCut ?? false }, nodes: [{ path: "src/a.ts", changeType: "MODIFIED" }] },
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } } } }] },
          baseRef: { target: { statusCheckRollup: { contexts: { nodes: [] } } } },
        },
      },
    },
  };
}

test("a PR opens from the task's own branch, signed, and records its task once; another branch is refused unsent", async () => {
  g = await githubWorld({ publish: { instanceRepo: "acme/instance" } });
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/pulls" && r.method === "POST") return { status: 201, body: { number: 7, html_url: "https://github.com/acme/api/pull/7" } };
    if (isBranchQuery(r)) return branchPrs(r, (b) => (b.endsWith("already") ? [{ number: 5, repo: "upstream/api" }] : []));
    return { status: 404 };
  };
  const first = await callIn(g, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/fix`, title: "Fix", body: "Fixes the thing." }));
  expect(first.result).toMatchObject({ kind: "ok", result: { number: 7 } });
  const [open] = sent(g);
  expect(path(open!)).toBe("/repos/acme/api/pulls");
  expect(json(open)).toMatchObject({ title: "Fix", base: "main", body: expect.stringMatching(new RegExp(`^Fixes the thing\\.\\n\\n<!-- AidenHQ-Open: [0-9a-f]{32} -->\\n\\n${SIGNATURE.replace(/[[\]().]/g, "\\$&")}$`)) });
  // Recorded once GitHub confirmed it, with its number.
  const rows = await until("the PR to be recorded", async () => (await g!.h.db.owner.pool.query("select repo, number, branch, task_id from mod_github.pr_tasks")).rows[0] && (await g!.h.db.owner.pool.query("select repo, number, branch, task_id from mod_github.pr_tasks")));
  expect(rows.rows).toEqual([{ repo: "acme/api", number: 7, branch: expect.stringMatching(/^agent\/\d+\/fix$/), task_id: first.task }]);
  // Who owns that branch, as the push gate asks: this task, while every open PR on it is this task's.
  const facts = async (task: string, open: number[]) => {
    const r = await g!.h.host.workers.invoke("github", "codehost:facts", { repo: "ACME/api", branch: rows.rows[0]?.branch, task, open: open.map((number) => ({ number, repo: "acme/api" })) }, 10_000);
    return "ok" in r ? r.value : r.why;
  };
  expect(await facts(first.task, [7])).toEqual({ adopted: true });
  expect(await facts(first.task, [7, 9])).toEqual({});
  expect(await facts(first.task, [])).toEqual({});
  expect(await facts("00000000-0000-4000-8000-000000000000", [7])).toEqual({});
  // The PR's state names the task that opened it (the trusted record), and none for a PR no task opened.
  const opened = g.vendor.state.answer;
  g.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState() } : { status: 404 });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { task: first.task } });
  expect(await g.call("pr_state", { repo: "acme/api", number: 9 })).toMatchObject({ kind: "ok", result: { task: null } });
  g.vendor.state.answer = opened;

  const foreign = await callIn(g, "pr_open", () => ({ repo: "acme/api", head: "someone-else", title: "Fix", body: "x" }));
  expect(foreign.result).toMatchObject({ kind: "refused", why: expect.stringContaining("isn't this task's branch") });
  // A branch someone already opened a PR from, and the instance repo, are refused too, and none of them is recorded.
  const taken = await callIn(g, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/already`, title: "Fix", body: "x" }));
  expect(taken.result).toMatchObject({ kind: "refused", why: expect.stringContaining("#5 (upstream/api) is already open") });
  const instance = await callIn(g, "pr_open", (n) => ({ repo: "acme/instance", head: `agent/${n}/fix`, title: "Fix", body: "x" }));
  expect(instance.result).toMatchObject({ kind: "refused", why: expect.stringContaining("changes only through apply") });
  expect(sent(g)).toHaveLength(1);
  expect((await g.h.db.owner.pool.query("select 1 from mod_github.pr_tasks")).rowCount).toBe(1);
}, 90_000);

test("an open whose answer was lost is proved by the PR now open from its branch, and recorded as the task's", async () => {
  g = await githubWorld({ publish: {} });
  // The PR GitHub made from this write carries its mark, which proves it.
  let created: string | undefined;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/pulls" && r.method === "POST") {
      created = String(json(r).body);
      return { drop: true };
    }
    if (isBranchQuery(r)) return branchPrs(r, () => (created === undefined ? [] : [{ number: 9, repo: "acme/api", body: created }]));
    return { status: 404 };
  };
  const opened = await callIn(g, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/fix`, title: "Fix", body: "x" }));
  expect(opened.result).toMatchObject({ kind: "ok", result: { number: 9, html_url: "https://github.com/acme/api/pull/9" } });
  expect(sent(g).filter((r) => path(r) === "/repos/acme/api/pulls")).toHaveLength(1);
  const rows = await until("the PR to be recorded", async () => (await g!.h.db.owner.pool.query("select number, task_id from mod_github.pr_tasks")).rows[0]);
  expect(rows).toEqual({ number: 9, task_id: opened.task });
  // The mark passes the product repo's owner-data check, so an open there is sent too.
  expect(() => signedClean(created ?? "", [], "pull request")).not.toThrow();
}, 60_000);

test("with no publish settings no PR opens", async () => {
  g = await githubWorld();
  g.vendor.state.answer = () => ({ status: 200, body: [] });
  const r = await callIn(g, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/fix`, title: "Fix", body: "x" }));
  expect(r.result).toMatchObject({ kind: "refused", why: expect.stringContaining("publish settings") });
  expect(sent(g)).toHaveLength(0);
}, 60_000);

test("delegated security work opens no PR where security fixes may not go, and nothing reaches GitHub", async () => {
  g = await githubWorld({
    publish: {},
    stubs: {
      security: {
        manifest: `connections:
  security:
    transport: { kind: worker }
    tools: { read: [], write: [finding_verdict] }
    sends: { finding_verdict: { none: "records a verdict" } }
publish_scope:
  holder_tool: security.finding_verdict
worker: { entry: src/main.ts }`,
        main: `export default { tools: { security: { finding_verdict: () => ({}) } } };`,
      },
    },
  });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api" ? { status: 200, body: { default_branch: "main" } } : isBranchQuery(r) ? branchPrs(r, () => []) : { status: 201, body: { number: 8 } });
  const sec = await w.h.agent("security-watch");
  await w.h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'security', 'finding_verdict')", [w.h.ws, sec]);
  w.h.bodies.set(sec, async () => ({}));
  const parent = await w.h.task(sec);
  const child = await callIn(w, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/fix`, title: "Fix", body: "x" }), { parent });
  expect(child.result).toMatchObject({ kind: "refused", why: expect.stringContaining("Security fix PRs are off for acme/api") });
  // Other work by the same agent is not scoped.
  const plain = await callIn(w, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/fix`, title: "Fix", body: "x" }));
  expect(plain.result).toMatchObject({ kind: "ok" });
  expect(sent(w)).toHaveLength(1);
}, 90_000);

// Code review as the merge rule reads it: PR 8 still has open findings, every other PR passes.
const REVIEW = {
  manifest: "provides: [review_gate]\nworker: { entry: src/main.ts }",
  main: `export default { ops: { review: (rest, input) => input.number === 8 ? { verdict: "wait", reasons: [{ code: "open_findings", text: "2 open findings" }] } : { verdict: "pass", reasons: [] } } };`,
};

test("merge waits and fails by the merge rule and code review's verdict, then merges once at the bound head with its own mark", async () => {
  g = await githubWorld({ publish: {}, stubs: { "code-review": REVIEW } });
  let state = mergeState({ checks: [{ name: "ci", conclusion: null }] });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: state };
    if (/^\/repos\/acme\/api\/pulls\/\d+\/merge$/.test(p) && r.method === "PUT") return { status: 200, body: { merged: true, sha: "c".repeat(40) } };
    return { status: 404 };
  };
  const merge = (number = 7) => w.call("pr_merge", { repo: "acme/api", number, head: HEAD });
  expect(await merge()).toMatchObject({ kind: "refused", why: expect.stringContaining("wait: acme/api#7 checks are still running") });
  state = mergeState();
  expect(await merge(8)).toMatchObject({ kind: "refused", why: expect.stringContaining("wait: acme/api#8 code review: 2 open findings") });
  state = mergeState({ checks: [{ name: "ci", conclusion: "FAILURE" }] });
  expect(await merge()).toMatchObject({ kind: "refused", why: expect.stringContaining("1 check(s) failed") });
  state = mergeState({ head: "b".repeat(40) });
  expect(await merge()).toMatchObject({ kind: "refused", why: expect.stringContaining("its head moved") });
  state = mergeState({ checks: [] });
  expect(await merge()).toMatchObject({ kind: "refused", why: expect.stringContaining("no checks on its head yet") });
  expect(sent(w)).toHaveLength(0);

  state = mergeState();
  expect(await merge()).toMatchObject({ kind: "ok", result: { merged: true } });
  const puts = sent(w);
  expect(puts).toHaveLength(1);
  expect(json(puts[0])).toEqual({ sha: HEAD, merge_method: "squash", commit_message: expect.stringMatching(/^AidenHQ-Merge: [0-9a-f-]{36}$/) });
}, 90_000);

test("a PR over 100 files whose image scan was skipped merges unless a page of its files changes an image", async () => {
  g = await githubWorld({ publish: {}, stubs: { "code-review": REVIEW } });
  const w = g;
  let last = "src/z.ts";
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: mergeState({ filesCut: true, checks: [{ name: "ci", conclusion: "SUCCESS" }, { name: "image-scan", conclusion: "SKIPPED" }] }) };
    if (p === "/repos/acme/api/pulls/7/files") {
      const page = Number(new URL(`http://x${r.path}`).searchParams.get("page"));
      return { status: 200, body: page === 1 ? Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${i}.ts`, status: "modified" })) : [{ filename: last, status: "added" }, { filename: "old/Dockerfile", status: "removed" }] };
    }
    if (p === "/repos/acme/api/pulls/7/merge" && r.method === "PUT") return { status: 200, body: { merged: true, sha: "c".repeat(40) } };
    return { status: 404 };
  };
  last = "deploy/Dockerfile";
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("image-scan check was skipped") });
  // A deleted Dockerfile is not an image change.
  last = "src/z.ts";
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok", result: { merged: true } });
}, 90_000);

test("a merge whose answer was lost is proved only by its own mark: an open PR or someone else's merge is unknown", async () => {
  g = await githubWorld({ publish: {}, stubs: { "code-review": REVIEW } });
  const w = g;
  let mark = "";
  let merged: { message: string } | undefined;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: mergeState() };
    if (p === "/repos/acme/api/pulls/7/merge") {
      mark = String(json(r).commit_message);
      return { drop: true };
    }
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: merged ? { state: "closed", merged: true, merge_commit_sha: "d".repeat(40), head: { sha: HEAD } } : { state: "open", merged: false, merge_commit_sha: null, head: { sha: HEAD } } };
    if (p === `/repos/acme/api/commits/${"d".repeat(40)}`) return { status: 200, body: { sha: "d".repeat(40), commit: { message: merged?.message ?? "" } } };
    return { status: 404 };
  };
  // An unknown delivery holds the task on it, so the call never answers: the write's own record says what happened.
  void w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD }).catch(() => undefined);
  const row = await until("the merge to be lost", async () => (await w.h.q("select effect_key, state from core.writes where tool = 'pr_merge' and state = 'unknown'"))[0]);
  const status = () => w.h.host.executor.status?.({ ws: w.h.ws, connection: CONN, effectKey: String(row?.effect_key) });
  expect(await status()).toBe("unknown");
  merged = { message: "Fix (#7)\n\nAidenHQ-Merge: 00000000-0000-4000-8000-000000000000" };
  expect(await status()).toBe("unknown");
  merged = { message: `Fix (#7)\n\n${mark}` };
  expect(await status()).toMatchObject({ state: "delivered", result: { merged: true, sha: "d".repeat(40) } });
  // The merge itself went out once.
  expect(sent(w).filter((r) => path(r).endsWith("/merge"))).toHaveLength(1);

  // An answer dropped after GitHub merged it with this write's mark is delivered at once, never parked as unknown.
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: mergeState() };
    if (p === "/repos/acme/api/pulls/7/merge") {
      merged = { message: `Fix (#7)\n\n${String(json(r).commit_message)}` };
      return { drop: true };
    }
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { state: "closed", merged: true, merge_commit_sha: "d".repeat(40), head: { sha: HEAD } } };
    if (p === `/repos/acme/api/commits/${"d".repeat(40)}`) return { status: 200, body: { sha: "d".repeat(40), commit: { message: merged?.message ?? "" } } };
    return { status: 404 };
  };
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok", result: { merged: true, sha: "d".repeat(40) } });
}, 90_000);

test("the default branch is never deleted, and a branch name is sent as path data", async () => {
  g = await githubWorld({ publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (isBranchQuery(r)) return branchPrs(r, () => []);
    return { status: 204, body: "" };
  };
  expect(await w.call("branch_delete", { repo: "acme/api", branch: "main" })).toMatchObject({ kind: "refused", why: expect.stringContaining("never deleted") });
  expect(await w.call("branch_delete", { repo: "acme/api", branch: "agent/3/fix" })).toMatchObject({ kind: "ok" });
  expect(await w.call("branch_delete", { repo: "acme/api", branch: "agent/3/fix#2" })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => `${r.method} ${r.path}`)).toEqual(["DELETE /repos/acme/api/git/refs/heads/agent/3/fix", "DELETE /repos/acme/api/git/refs/heads/agent/3/fix%232"]);
}, 90_000);

test("publish facts fail closed: an adoption wins, then the task's own PR, else the floor, and an error refuses", async () => {
  g = await githubWorld({
    stubs: {
      ship: {
        manifest: "provides: [publish_facts]\nworker: { entry: src/main.ts }",
        main: `export default { ops: { codehost: (rest, input) => input.branch === "adopted" ? { ship: { number: 4, generation: 2, expected: "e", current: 2, filedOn: ["t1"] } } : input.branch === "taskless" ? { ship: { number: 5, generation: 1, expected: "e", current: 1 } } : {} } };`,
      },
    },
  });
  const w = g;
  const pr = (number: number, repo = "acme/api") => ({ number, repo });
  const open: Record<string, { number: number; repo: string }[]> = { "agent/1/fix": [pr(7)], adopted: [pr(4)], taskless: [pr(5)], "agent/1/other": [pr(9)], "agent/1/upstream": [pr(8, "upstream/api")] };
  const codeHost: CodeHost = { reach: async () => true, defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date() }), remote: () => "", openPulls: async (_repo, branch) => open[branch] ?? [] };
  const facts = moduleFacts(w.h.host, codeHost);
  const task = TaskId.parse("00000000-0000-4000-8000-000000000001");
  await w.h.db.owner.pool.query("insert into mod_github.pr_tasks (repo, number, branch, task_id) values ('acme/api', 7, 'agent/1/fix', $1), ('acme/api', 8, 'agent/1/upstream', $1)", [task]);
  expect(await facts.facts("acme/api", "agent/1/fix", task)).toEqual({ adopted: true });
  // The write's task is the kernel's; an adoption naming no task it was filed on refuses.
  expect(await facts.facts("acme/api", "adopted", task)).toEqual({ ship: { number: 4, generation: 2, expected: "e", current: 2, filedOn: ["t1"], task } });
  await expect(facts.facts("acme/api", "taskless", task)).rejects.toThrow(/names no task/);
  // The same number on a PR into another repository of the network is not this task's.
  expect(await facts.facts("acme/api", "agent/1/upstream", task)).toMatchObject({ ship: { number: 8 } });
  // The floor: an open PR nobody vouches for.
  expect(await facts.facts("acme/api", "agent/1/other", task)).toMatchObject({ ship: { number: 9 } });
  await w.h.db.owner.pool.query("drop table mod_github.pr_tasks");
  await expect(facts.facts("acme/api", "agent/1/fix", task)).rejects.toThrow(/could not say who owns/);
}, 90_000);

test("a PR's state shows what a merge would do now, and whether it comes from a fork", async () => {
  g = await githubWorld();
  const state = mergeState({ checks: [{ name: "ci", conclusion: null }], fork: true });
  g.vendor.state.answer = () => ({ status: 200, body: state });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({
    kind: "ok",
    result: { state: "OPEN", head: HEAD, head_ref: "fix", fork: true, draft: false, checks: [{ name: "ci", status: "PENDING" }], merge: { do: "wait", why: "checks are still running on its head" } },
  });
  // With no code review module on, a green PR has no verdict to merge on.
  g.vendor.state.answer = () => ({ status: 200, body: mergeState() });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", why: expect.stringContaining("no code review module is on") } } });
}, 60_000);

test("with no code review module on, a green PR is not merged", async () => {
  g = await githubWorld({ publish: {} });
  g.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState() } : { status: 200, body: { merged: true } });
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("wait: acme/api#7 code review: no code review module is on") });
  expect(sent(g)).toHaveLength(0);
}, 60_000);

test("an official module marks a fork's task untrusted through the kernel", async () => {
  g = await githubWorld({
    stubs: {
      forks: {
        manifest: `connections:
  forks:
    transport: { kind: worker }
    tools: { read: [mark] }
provides: [publish_facts]
worker: { entry: src/main.ts }`,
        main: `export default { tools: { forks: { mark: (input, ctx) => ctx.host("sandbox.mark_untrusted", input) } }, ops: { codehost: () => ({}) } };`,
      },
    },
  });
  const w = g;
  w.h.bodies.set(w.agent, async () => ({}));
  const task = await w.h.task(w.agent);
  const r = await w.h.host.workers.invoke("forks", "tool:forks.mark", { task, why: "a pull request from a fork" }, 10_000, { bound: { connection: "forks", account: "default" } });
  expect(r).toMatchObject({ ok: true, value: { ok: true } });
  expect((await w.h.q("select task_id from core.code_untrusted where task_id = $1", [task])).length).toBe(1);
}, 60_000);

test("a merge whose PR changed while it waited is rechecked before sending, and nothing is sent", async () => {
  let state = mergeState();
  g = await githubWorld({ publish: {}, stubs: { "code-review": REVIEW }, review: async () => void (state = mergeState({ labels: ["ship:stop"] })) });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: state } : { status: 200, body: { merged: true, sha: "c".repeat(40) } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("no longer allowed") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a task updates only a PR it opened", async () => {
  g = await githubWorld({ publish: {} });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/pulls" && r.method === "POST") return { status: 201, body: { number: 7 } };
    if (isBranchQuery(r)) return branchPrs(r, () => []);
    if (p === "/repos/acme/api/pulls/7" && r.method === "PATCH") return { status: 200, body: { number: 7 } };
    return { status: 404 };
  };
  const results: ToolResult[] = [];
  w.h.bodies.set(w.agent, async (a) => {
    const [t] = await w.h.q("select number from core.tasks where id = $1", [a.task]);
    results.push(await a.tool("pr_open", { connection: CONN, tool: "pr_open", args: { repo: "acme/api", head: `agent/${Number(t?.number)}/fix`, title: "Fix", body: "x" } }));
    results.push(await a.tool("pr_update", { connection: CONN, tool: "pr_update", args: { repo: "acme/api", number: 7, title: "Fix it" } }));
    return {};
  });
  await w.h.task(w.agent);
  await until("both writes to answer", async () => results.length === 2);
  expect(results).toMatchObject([{ kind: "ok" }, { kind: "ok" }]);
  const other = await callIn(w, "pr_update", () => ({ repo: "acme/api", number: 7, title: "Taken over" }));
  expect(other.result).toMatchObject({ kind: "refused", why: expect.stringContaining("isn't a pull request this task opened") });
  expect(sent(w).filter((r) => r.method === "PATCH")).toHaveLength(1);
}, 60_000);

test("a branch deletion whose repo left the install's scope while it waited sends nothing", async () => {
  let listed = true;
  g = await githubWorld({ publish: { listed: () => listed }, review: async () => void (listed = false) });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api" ? { status: 200, body: { default_branch: "main" } } : isBranchQuery(r) ? branchPrs(r, () => []) : { status: 204, body: "" });
  expect(await w.call("branch_delete", { repo: "acme/api", branch: "agent/3/fix" })).toMatchObject({ kind: "failed", error: expect.stringContaining("not one of this install's repositories") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a branch that moved while its deletion waited is not deleted", async () => {
  let tip = "e".repeat(40);
  g = await githubWorld({ publish: {}, review: async () => void (tip = "f".repeat(40)) });
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api" ? { status: 200, body: { default_branch: "main" } } : isBranchQuery(r) ? branchPrs(r, () => [], tip) : { status: 204, body: "" });
  expect(await w.call("branch_delete", { repo: "acme/api", branch: "agent/3/fix" })).toMatchObject({ kind: "failed", error: expect.stringContaining("moved to") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

// A module that merges from its own code (Ship): the merge is the code host's gated write (`tools.gated`), so a module that
// lists it under its own `calls` makes it with no agent and no review, while the merge rule at the head it names holds.
const merger = (name: string, listed: boolean) => ({
  manifest: `settings:\n  ${name}_paused:\n    title: Paused\n    default: false\n    writers: [owner]\ncalls:\n  as: ${name}\n  paused_by: ${name}_paused\n${listed ? "  github: [pr_merge]\n" : ""}agents:\n  ${name}:\n    name: ${name}\n    connections:\n      github: [pr_merge]\nworker: { entry: src/main.ts }\nsubscribes:\n  core:\n    handler: on_task\n    filter:\n      kind: [task.created]`,
  main: `export default { ops: { subscriber: (_rest, input) => input.events.map((e) => ({ position: e.position, kind: "call", connection: "github", tool: "pr_merge", args: { repo: "acme/api", number: 7, head: ${JSON.stringify(HEAD)}, ask: "test:" + e.position } })) } };`,
  agent: name,
});

async function mergeFrom(o: { listed: boolean; state: () => unknown; paused?: boolean }) {
  let reviews = 0;
  g = await githubWorld({ publish: {}, stubs: { "code-review": REVIEW, shipper: merger("shipper", o.listed) }, review: async () => void reviews++ });
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: o.state() };
    if (p === "/repos/acme/api/pulls/7/merge" && r.method === "PUT") return { status: 200, body: { merged: true, sha: "c".repeat(40) } };
    return { status: 404 };
  };
  if (o.paused) await w.setting("shipper_paused", true);
  const at = async () => Number((await w.h.q("select position from core.subscriptions where module = 'shipper'"))[0]?.position ?? 0);
  const before = await at();
  w.h.bodies.set(w.agent, async () => ({}));
  await w.h.task(w.agent);
  await until("the subscriber to take the task", async () => ((await at()) > before ? true : undefined), 30_000);
  const attempts = await w.h.q("select count(*)::int as n from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where g.key = 'shipper'");
  return { w, reviews, puts: sent(w).filter((r) => path(r) === "/repos/acme/api/pulls/7/merge"), attempts: Number(attempts[0]?.n) };
}

test("a module listing the gated merge makes it with no agent run and no review, at the head its verdict passed", async () => {
  const r = await mergeFrom({ listed: true, state: () => mergeState() });
  await until("the merge", async () => (sent(r.w).some((x) => path(x) === "/repos/acme/api/pulls/7/merge") ? true : undefined), 20_000);
  const puts = sent(r.w).filter((x) => path(x) === "/repos/acme/api/pulls/7/merge");
  expect(puts).toHaveLength(1);
  expect(json(puts[0])).toMatchObject({ sha: HEAD });
  expect(r.reviews).toBe(0);
  expect(r.attempts).toBe(0);
}, 90_000);

test("the gated merge is checked again right before sending: a head that moved after intent is not merged", async () => {
  let reads = 0;
  // Green when the write is decided, moved by the time it is sent.
  const r = await mergeFrom({ listed: true, state: () => (++reads === 1 ? mergeState() : mergeState({ head: "b".repeat(40) })) });
  const row = await until("the merge write to settle", async () => (await r.w.h.q("select state from core.writes where tool = 'pr_merge' and state <> 'sending'"))[0], 30_000);
  expect(reads).toBeGreaterThan(1);
  expect(row?.state).not.toBe("delivered");
  expect(sent(r.w).filter((x) => path(x) === "/repos/acme/api/pulls/7/merge")).toHaveLength(0);
}, 90_000);

test("the gated merge is refused when the verdict isn't green at that head", async () => {
  const running = await mergeFrom({ listed: true, state: () => mergeState({ checks: [{ name: "ci", conclusion: null }] }) });
  expect(running.puts).toHaveLength(0);
  await running.w.close();
  g = undefined;
  const moved = await mergeFrom({ listed: true, state: () => mergeState({ head: "b".repeat(40) }) });
  expect(moved.puts).toHaveLength(0);
}, 120_000);

test("a module's own kill switch (calls.paused_by) holds its gated merge", async () => {
  const r = await mergeFrom({ listed: true, paused: true, state: () => mergeState() });
  expect(r.puts).toHaveLength(0);
  expect(await r.w.h.q("select 1 from core.writes where tool = 'pr_merge' and state = 'delivered'")).toEqual([]);
}, 90_000);

test("a module that doesn't list the gated merge under its calls can't make it: a destructive write still needs an attempt", async () => {
  const r = await mergeFrom({ listed: false, state: () => mergeState() });
  expect(r.puts).toHaveLength(0);
  expect(r.reviews).toBe(0);
}, 90_000);
