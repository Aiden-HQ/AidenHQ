import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { z } from "zod";
import { signedClean } from "../src/product.ts";
import { TaskId, type AgentId } from "../../../src/kinds/index.ts";
import type { CodeHost } from "../../../src/sandbox/index.ts";
import { moduleFacts } from "../../../src/code/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { sharedGithub, githubWorld, CONN, type GithubWorld } from "../../../test/github-world.ts";
import { until } from "../../../test/until.ts";

// The code host's PR writes on the github connection, through the module's real worker against a fake GitHub: a PR opens
// only from the task's own branch and records its task, scoped (security) work never opens one where it may not, a merge
// is decided by the merge rule and bound to its head, and a merge whose answer was lost is proved only by its own mark.
// Synthetic data only.

// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();
let g: GithubWorld | undefined;
// Where this test's events begin: the world keeps the events of the tests before it.
let eventsFrom = 0;
async function world(key: string, o?: Parameters<typeof githubWorld>[0]): Promise<GithubWorld> {
  const w = await pool(key, o);
  eventsFrom = Number((await w.h.q("select coalesce(max(position), 0) as p from events.log"))[0]?.p);
  return w;
}

const HEAD = "a".repeat(40);
const SIGNATURE = "Sent by assistant from [AidenHQ](https://aidenhq.ai)";
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET" && !(path(r) === "/graphql" && String(json(r).query).startsWith("query")));
// The changed files a merge reads when it is filed (none a workflow, so the App may ask contents alone).
const filesAnswer = (r: Seen) => (r.method === "GET" && /^\/repos\/acme\/api\/pulls\/\d+\/files$/.test(path(r)) ? { status: 200, body: [{ filename: "src/index.ts", status: "modified" }] } : undefined);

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
function branchPrs(r: Seen, prs: (branch: string) => { number: number; repo: string; body?: string }[] | null, tip = "e".repeat(40), closedAt = "e".repeat(40)) {
  const ref = z.object({ variables: z.object({ ref: z.string().startsWith("refs/heads/") }) }).parse(json(r)).variables.ref.slice("refs/heads/".length);
  const open = prs(ref);
  return { status: 200, body: { data: { repository: { id: "R_1", ref: open === null ? null : { target: { oid: tip }, closed: { nodes: [{ headRefOid: closedAt, baseRepository: { nameWithOwner: "acme/api" } }] }, associatedPullRequests: { nodes: open.map((p) => ({ number: p.number, url: `https://github.com/${p.repo}/pull/${p.number}`, body: p.body ?? "", baseRepository: { nameWithOwner: p.repo } })) } } } } } };
}
const isBranchQuery = (r: Seen) => path(r) === "/graphql" && String(json(r).query).includes("associatedPullRequests");

// GitHub's merge state for a PR at HEAD: open on main, `ci` and the review status as given, mergeable as given.
function mergeState(o: { checks?: { name: string; conclusion: string | null; required?: boolean }[]; head?: string; merge?: string; fork?: boolean; labels?: string[]; filesCut?: boolean; base?: string; queue?: boolean; queued?: boolean; author?: { login: string; bot?: boolean } } = {}) {
  const nodes = (o.checks ?? [{ name: "ci", conclusion: "SUCCESS" }]).map((c, i) => ({ __typename: "CheckRun", databaseId: 10 + i, name: c.name, status: c.conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion: c.conclusion, startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z", ...(c.required === undefined ? {} : { isRequired: c.required }) }));
  return {
    data: {
      repository: {
        defaultBranchRef: { name: "main" },
        mergeQueue: o.queue ? { id: "MQ_1" } : null,
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        rebaseMergeAllowed: false,
        pullRequest: {
          id: "PR_7",
          number: 7,
          state: "OPEN",
          isDraft: false,
          isCrossRepository: o.fork ?? false,
          headRefName: "fix",
          headRefOid: o.head ?? HEAD,
          baseRefName: o.base ?? "main",
          isInMergeQueue: o.queued ?? false,
          mergeStateStatus: o.merge ?? "CLEAN",
          reviewDecision: null,
          ...(o.author ? { author: { __typename: o.author.bot ? "Bot" : "User", login: o.author.login } } : {}),
          reviewRequests: { totalCount: 0, nodes: [] },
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

// Code review as the merge rule reads it: PR 8 still has open findings, every other PR passes.
const REVIEW = {
  manifest: "provides: [review_gate]\nworker: { entry: src/main.ts }",
  main: `export default { ops: { review: (rest, input) => input.number === 8 ? { verdict: "wait", reasons: [{ code: "open_findings", text: "2 open findings" }] } : input.number === 12 ? { verdict: "wait", reasons: [{ code: "findings", text: "2 important findings open" }], open_important: 2, tier: "sensitive" } : { verdict: "pass", reasons: [] } } };`,
};

// A module that merges from its own code (Ship): the merge is the code host's gated write (`tools.gated`), so a module that
// lists it under its own `calls` makes it with no agent and no review, while the merge rule at the head it names holds.
const merger = (name: string, listed: boolean) => ({
  manifest: `settings:\n  ${name}_paused:\n    title: Paused\n    default: true\n    writers: [owner]\ncalls:\n  as: ${name}\n  paused_by: ${name}_paused\n${listed ? "  github: [pr_merge]\n" : ""}agents:\n  ${name}:\n    name: ${name}\n    connections:\n      github: [pr_merge]\nworker: { entry: src/main.ts }\nsubscribes:\n  core:\n    handler: on_task\n    filter:\n      kind: [task.created]`,
  main: `export default { ops: { subscriber: (_rest, input) => input.events.map((e) => ({ position: e.position, kind: "call", connection: "github", tool: "pr_merge", args: { repo: "acme/api", number: 7, head: ${JSON.stringify(HEAD)}, ask: "test:" + e.position } })) } };`,
  agent: name,
});

async function mergeFrom(o: { listed: boolean; state: () => unknown; paused?: boolean }) {
  let reviews = 0;
  g = await world("main", MAIN);
  const w = g;
  const name = o.listed ? "shipper" : "loner";
  w.hooks.review = async () => void reviews++;
  w.vendor.state.answer = (r) => {
    const files = filesAnswer(r);
    if (files) return files;
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: o.state() };
    if (p === "/repos/acme/api/pulls/7/merge" && r.method === "PUT") return { status: 200, body: { merged: true, sha: "c".repeat(40) } };
    return { status: 404 };
  };
  // Both mergers are paused where the world boots, so no other test's tasks reach them; this one runs its own.
  if (!o.paused) await w.setting(`${name}_paused`, false);
  const at = async () => Number((await w.h.q("select position from core.subscriptions where module = $1", [name]))[0]?.position ?? 0);
  // The merges of the tests before this one stay in the world: `earlier` is how many writes to skip.
  const earlier = Number((await w.h.q("select count(*)::int as n from core.writes where tool = 'pr_merge'"))[0]?.n);
  w.h.bodies.set(w.agent, async () => ({}));
  await w.h.task(w.agent);
  // The subscriber's cursor also passes events its filter drops (the unpause's settings event): wait for it to reach this task's own.
  const created = Number((await w.h.q("select max(position) as p from events.log where kind = 'task.created'"))[0]?.p);
  await until("the subscriber to take the task", async () => ((await at()) >= created ? true : undefined), 30_000);
  const attempts = await w.h.q("select count(*)::int as n from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where g.key = $1", [name]);
  return { w, earlier, reviews, puts: sent(w).filter((r) => path(r) === "/repos/acme/api/pulls/7/merge"), attempts: Number(attempts[0]?.n) };
}

// Which of the module's GraphQL documents a request is, by a phrase only that document has.
const doc = (r: Seen): string => {
  const q = String(json(r).query);
  return q.includes("mergeQueue") ? "merge_state" : q.includes("states: [OPEN, MERGED], first: 20") ? "pr_parent" : q.includes("reviewThreads(last") ? "member_comments" : q.includes("deleteBranchOnMerge") ? "branch_sweep" : "other";
};
const fleetEvents = async (w: GithubWorld) => (await w.h.q("select kind, body from events.log where source = 'github' and kind = 'codehost.pr_changed' and position > $1 order by position", [eventsFrom])) as { kind: string; body: Record<string, unknown> }[];

// The one configuration most tests share: publish settings (the instance repo named), code review's verdict, a security module whose
// work is scoped, and a Ship that vouches for its own PR. Tests that need one of them absent, or another, name their own.
const MAIN = {
  publish: { instanceRepo: "acme/instance" },
  stubs: {
    "code-review": REVIEW,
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
    ship: { manifest: "provides: [publish_facts]\nworker: { entry: src/main.ts }", main: `export default { ops: { codehost: (rest, input) => input.branch === "agent/9/fix" ? { ship: { number: 7, generation: 1, expected: "e", current: 1, filedOn: [input.task] } } : input.branch === "adopted" ? { ship: { number: 4, generation: 2, expected: "e", current: 2, filedOn: ["t1"] } } : input.branch === "taskless" ? { ship: { number: 5, generation: 1, expected: "e", current: 1 } } : {} } };` },
    // Each merger is paused where the world boots; the test that uses one unpauses it.
    shipper: merger("shipper", true),
    loner: merger("loner", false),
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
};
const who = (login: string, association = "MEMBER") => ({ author: { __typename: "User", login }, authorAssociation: association });
const SIGNED = "\n\nSent by engineer from [AidenHQ](https://aidenhq.ai)";

test("a PR opens from the task's own branch, signed, and records its task once; another branch is refused unsent", async () => {
  g = await world("main", MAIN);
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

test("a PR that closes an issue another open PR already closes is refused, naming that PR; a different issue or repo's is not", async () => {
  g = await world("main", MAIN);
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/pulls" && r.method === "POST") return { status: 201, body: { number: 9, html_url: "https://github.com/acme/api/pull/9" } };
    if (p === "/repos/acme/api/pulls") return { status: 200, body: [{ number: 4, title: "fix: a", body: "Closes #12\nand Refs #30", head: { ref: "owner-session", repo: { full_name: "acme/api" } }, base: { ref: "main" } }, { number: 5, title: "fix: b", body: "Fixes other/repo#31", head: { ref: "x", repo: { full_name: "acme/api" } }, base: { ref: "main" } }] };
    if (isBranchQuery(r)) return branchPrs(r, () => []);
    return { status: 404 };
  };
  const open = (body: string) => callIn(g!, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/fix`, title: "Fix", body }));
  expect((await open("fixes #12 in the engine")).result).toMatchObject({ kind: "refused", why: expect.stringContaining("#4 is already open and closes #12") });
  expect((await open("Fixes acme/api#12")).result).toMatchObject({ kind: "refused", why: expect.stringContaining("#4") });
  // Refs is not a closing keyword, and another repository's issue number is not this repo's.
  expect((await open("Refs #30")).result).toMatchObject({ kind: "ok" });
  expect((await open("Fixes other/repo#31")).result).toMatchObject({ kind: "ok" });
  expect((await open("Fixes #13")).result).toMatchObject({ kind: "ok" });
  expect(sent(g).filter((r) => r.method === "POST" && path(r) === "/repos/acme/api/pulls")).toHaveLength(3);
  // A fork's PR and a backport into another branch are no claim on the issue.
  const list = g.vendor.state.answer;
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls" && r.method === "GET" ? { status: 200, body: [{ number: 4, title: "x", body: "Closes #12", head: { ref: "patch", repo: { full_name: "stranger/api" } }, base: { ref: "main" } }, { number: 6, title: "x", body: "Fixes #12", head: { ref: "backport", repo: { full_name: "acme/api" } }, base: { ref: "release-1" } }] } : list(r, 0));
  expect((await open("Fixes #12")).result).toMatchObject({ kind: "ok" });
  // A 422 for a head GitHub can't read created nothing: failed, not unknown.
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls" && r.method === "POST" ? { status: 422, body: { message: "Validation Failed", errors: [{ message: "not all refs are readable" }] } } : list(r, 0));
  expect((await open("Fixes #14")).result).toMatchObject({ kind: "failed" });
}, 90_000);

test("a branch the kernel records for an app's code, then the PR GitHub confirmed, make that PR the install's own, said at once, and no other", async () => {
  g = await world("main", MAIN);
  const state = (o: { fork?: boolean } = {}) => {
    g!.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState(o) } : { status: 404 });
  };
  const record = async (repo: string, branch: string, opened?: { number: number; head?: string }) => {
    const r = await g!.h.host.workers.invoke("github", "codehost:published", { repo, branch, ...opened }, 10_000, { bound: { connection: "github", account: "default" } });
    return "ok" in r ? r.value : r.why;
  };
  const published = async (number: number, repo = "acme/api") => ((await g!.call("pr_state", { repo, number })) as { result: { published: boolean } }).result.published;
  state();
  // Nothing recorded: not published, and no task either.
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { published: false, task: null } });
  // The branch is recorded before the PR exists, and again by a retry: whatever PR is on it is the install's own until one is confirmed.
  expect(await record("ACME/api", "fix")).toEqual({});
  expect(await record("acme/api", "fix")).toEqual({});
  expect((await g.h.db.owner.pool.query("select repo, branch, number from mod_github.pr_publications")).rows).toEqual([{ repo: "acme/api", branch: "fix", number: null }]);
  expect(await published(7)).toBe(true);
  // A fork's PR from a branch of that name is another's, and so is another repository's.
  state({ fork: true });
  expect(await published(7)).toBe(false);
  state();
  expect(await published(7, "acme/web")).toBe(false);
  // Confirmed: PR 7 is the one, said at once as the code host's own change; a later PR from the same branch name is not.
  const head = "a".repeat(40);
  expect(await record("acme/api", "fix", { number: 7, head })).toEqual({});
  expect(await record("acme/api", "fix", { number: 7, head })).toEqual({});
  expect(await published(7)).toBe(true);
  expect(await published(9)).toBe(false);
  const said = await fleetEvents(g);
  expect(said).toHaveLength(1);
  expect(said[0]?.body).toMatchObject({ resource: "acme/api", data: { number: 7, change: "opened", head_ref: "fix", head, parent: null } });
  // A retry that opens a new PR from the branch makes the branch pending again, then that PR the one.
  expect(await record("acme/api", "fix")).toEqual({});
  expect(await published(9)).toBe(true);
  expect(await record("acme/api", "fix", { number: 9 })).toEqual({});
  expect(await published(7)).toBe(false);
  expect(await published(9)).toBe(true);
  // A record is a repository's owner/name and a branch, nothing else.
  expect(String(await record("not a repo", "fix"))).toContain("invalid");
}, 60_000);

test("pr_state reads who opened the PR from the author's GraphQL kind, never its login", async () => {
  g = await world("main", MAIN);
  const state = (author?: { login: string; bot?: boolean }) => {
    g!.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState(author ? { author } : {}) } : { status: 404 });
  };
  const read = async () => ((await g!.call("pr_state", { repo: "acme/api", number: 7 })) as { result: { author: string; author_bot: boolean } }).result;
  // A GitHub App's login carries no `[bot]` suffix in GraphQL: its kind says it is one.
  state({ login: "acme-automation", bot: true });
  expect(await read()).toMatchObject({ author: "acme-automation", author_bot: true });
  state({ login: "maya" });
  expect(await read()).toMatchObject({ author: "maya", author_bot: false });
  // No author (a deleted account) is no bot.
  state();
  expect(await read()).toMatchObject({ author_bot: false });
}, 60_000);

test("an open whose answer was lost is proved by the PR now open from its branch, and recorded as the task's", async () => {
  g = await world("main", MAIN);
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

test("a branch is deleted only at the tip it was decided on, never the default branch nor one an open PR uses", async () => {
  g = await world("main", MAIN);
  const w = g;
  const TIP = "e".repeat(40);
  const b = (r: Seen) => z.object({ variables: z.object({ ref: z.string() }) }).parse(json(r)).variables.ref.slice("refs/heads/".length);
  let stale = false;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/pulls") return { status: 200, body: new URL(`http://x${r.path}`).searchParams.get("base") === "agent/3/base" ? [{ number: 9 }] : [] };
    if (isBranchQuery(r)) return branchPrs(r, (b) => (b === "agent/3/upstream" ? [{ number: 4, repo: "upstream/api" }] : []), TIP, b(r) === "agent/3/unmerged" ? "1".repeat(40) : TIP);
    // GitHub's answer to a compare-and-delete whose branch moved: 200, with errors, and nothing deleted.
    if (p === "/graphql" && stale) return { status: 200, body: '{"data":{"updateRefs":null},"errors":[{"message":"Expected branch to point to beforeOid"}]}' };
    return { status: 200, body: { data: { updateRefs: { clientMutationId: null } } } };
  };
  const del = (branch: string, tip?: string) => w.call("branch_delete", { repo: "acme/api", branch, ...(tip ? { tip } : {}) });
  expect(await del("main")).toMatchObject({ kind: "refused", why: expect.stringContaining("never deleted") });
  expect(await del("agent/3/fix", "f".repeat(40))).toMatchObject({ kind: "refused", why: expect.stringContaining("it moved") });
  expect(await del("agent/3/upstream")).toMatchObject({ kind: "refused", why: expect.stringContaining("#4 (upstream/api) is open from") });
  expect(await del("agent/3/base")).toMatchObject({ kind: "refused", why: expect.stringContaining("based on") });
  expect(await del("agent/3/unmerged")).toMatchObject({ kind: "refused", why: expect.stringContaining("no closed or merged pull request's head") });
  expect(await del("agent/3/fix", TIP)).toMatchObject({ kind: "ok" });
  expect(await del("agent/3/fix#2")).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => json(r).variables)).toEqual([
    { repo: "R_1", ref: "refs/heads/agent/3/fix", before: TIP },
    { repo: "R_1", ref: "refs/heads/agent/3/fix#2", before: TIP },
  ]);
  // A push after the last read: GitHub's compare refuses, and the write fails rather than reading as done.
  stale = true;
  expect(await del("agent/3/fix", TIP)).toMatchObject({ kind: "failed", error: expect.stringContaining("refused") });
}, 90_000);

test("a task updates only a PR it opened", async () => {
  g = await world("main", MAIN);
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

test("a task holds only its own PR: the label goes on, a queued PR leaves the queue first, and a lift takes off only the label this tool put on", async () => {
  g = await world("main", MAIN);
  const w = g;
  let state = mergeState();
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/pulls" && r.method === "POST") return { status: 201, body: { number: 7 } };
    if (isBranchQuery(r)) return branchPrs(r, () => []);
    if (p === "/graphql" && String(json(r).query).startsWith("mutation")) return { status: 200, body: { data: { dequeuePullRequest: { mergeQueueEntry: { state: "UNMERGEABLE" } } } } };
    if (p === "/graphql") return { status: 200, body: state };
    if (p.startsWith("/repos/acme/api/issues/7/labels")) return { status: 200, body: [] };
    return { status: 404 };
  };
  const holds = async () => (await w.h.db.owner.pool.query("select repo, number from mod_github.pr_holds")).rows;
  const out: { step: string; result: ToolResult; holds: unknown[] }[] = [];
  let done = false;
  w.h.bodies.set(w.agent, async (a) => {
    const [t] = await w.h.q("select number from core.tasks where id = $1", [a.task]);
    const call = async (step: string, tool: string, args: Record<string, unknown>) => void out.push({ step, result: await a.tool(step, { connection: CONN, tool, args }), holds: await holds() });
    const mine = { repo: "acme/api", number: 7 };
    await call("open", "pr_open", { repo: "acme/api", head: `agent/${Number(t?.number)}/fix`, title: "Fix", body: "x" });
    await call("hold", "pr_hold", mine);
    state = mergeState({ labels: ["ship:stop"] });
    await call("again", "pr_hold", mine);
    state = mergeState({ labels: ["ship:stop"], queued: true });
    await call("dequeue", "pr_hold", mine);
    state = mergeState({ labels: ["ship:stop"] });
    await call("lift", "pr_hold", { ...mine, hold: false });
    state = mergeState();
    await call("lift again", "pr_hold", { ...mine, hold: false });
    // A person's label stays theirs: it is neither lifted nor recorded as ours, though a queued PR still leaves the queue.
    state = mergeState({ labels: ["ship:stop"] });
    await call("theirs lift", "pr_hold", { ...mine, hold: false });
    state = mergeState({ labels: ["ship:stop"], queued: true });
    await call("theirs dequeue", "pr_hold", mine);
    // Queued with no label: out of the queue first, then the label.
    state = mergeState({ queued: true });
    await call("queued", "pr_hold", mine);
    // The label put on with the dequeue is ours: the lift takes it off.
    state = mergeState({ labels: ["ship:stop"] });
    await call("lift queued", "pr_hold", { ...mine, hold: false });
    done = true;
    return {};
  });
  await w.h.task(w.agent);
  await until("the script", async () => done);
  const by = Object.fromEntries(out.map((o) => [o.step, o]));
  expect(out.map((o) => [o.step, o.result.kind])).toEqual([["open", "ok"], ["hold", "ok"], ["again", "refused"], ["dequeue", "ok"], ["lift", "ok"], ["lift again", "refused"], ["theirs lift", "refused"], ["theirs dequeue", "ok"], ["queued", "ok"], ["lift queued", "ok"]]);
  expect(by["lift queued"]?.holds).toEqual([]);
  expect(by["hold"]?.holds).toEqual([{ repo: "acme/api", number: 7 }]);
  expect(by["again"]?.result).toMatchObject({ why: expect.stringContaining("already held") });
  expect(by["lift"]?.holds).toEqual([]);
  expect(by["lift again"]?.result).toMatchObject({ why: expect.stringContaining("carries no hold of this tool's") });
  expect(by["theirs lift"]?.result).toMatchObject({ why: expect.stringContaining("a person's") });
  expect(by["theirs dequeue"]?.holds).toEqual([]);
  expect(by["queued"]?.holds).toEqual([{ repo: "acme/api", number: 7 }]);
  // What reached GitHub, in order: the label, the dequeue alone, the label's removal, the dequeue alone, then the label before the dequeue, then its removal.
  const writes = sent(w).filter((r) => !(r.method === "POST" && path(r) === "/repos/acme/api/pulls"));
  expect(writes.map((r) => `${r.method} ${path(r)}${path(r) === "/graphql" ? ` ${String(json(r).query).slice(0, 28)} ${JSON.stringify(json(r).variables)}` : ""}`)).toEqual([
    "POST /repos/acme/api/issues/7/labels",
    'POST /graphql mutation($id: ID!) { dequeue {"id":"PR_7"}',
    "DELETE /repos/acme/api/issues/7/labels/ship%3Astop",
    'POST /graphql mutation($id: ID!) { dequeue {"id":"PR_7"}',
    "POST /repos/acme/api/issues/7/labels",
    'POST /graphql mutation($id: ID!) { dequeue {"id":"PR_7"}',
    "DELETE /repos/acme/api/issues/7/labels/ship%3Astop",
  ]);
  expect(json(writes[0]).labels).toEqual(["ship:stop"]);
  // Another task's PR is not this task's to hold.
  const before = sent(w).length;
  expect((await callIn(w, "pr_hold", () => ({ repo: "acme/api", number: 7 }))).result).toMatchObject({ kind: "refused", why: expect.stringContaining("isn't a pull request this task opened") });
  expect(sent(w)).toHaveLength(before);
}, 120_000);

test("a hold reads only the state it needs: a cut check rollup is never paged", async () => {
  g = await world("main", MAIN);
  const w = g;
  const cut = mergeState();
  const pr = cut.data.repository.pullRequest;
  const contexts = { pageInfo: { hasNextPage: true, endCursor: "K1" }, nodes: [{ __typename: "CheckRun", databaseId: 1, name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z" }] };
  cut.data.repository.pullRequest = { ...pr, commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] } };
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/pulls" && r.method === "POST") return { status: 201, body: { number: 7 } };
    if (isBranchQuery(r)) return branchPrs(r, () => []);
    if (p === "/graphql") {
      const { headAfter, baseAfter } = z.object({ variables: z.object({ headAfter: z.string().nullish(), baseAfter: z.string().nullish() }) }).parse(json(r)).variables;
      // A page the rollup would need is refused, as an exhausted GraphQL budget does: the hold must finish from the first read.
      return headAfter || baseAfter ? { status: 502, body: { message: "GraphQL budget spent" } } : { status: 200, body: cut };
    }
    if (p.startsWith("/repos/acme/api/issues/7/labels")) return { status: 200, body: [] };
    return { status: 404 };
  };
  const out: ToolResult[] = [];
  w.h.bodies.set(w.agent, async (a) => {
    const [t] = await w.h.q("select number from core.tasks where id = $1", [a.task]);
    out.push(await a.tool("open", { connection: CONN, tool: "pr_open", args: { repo: "acme/api", head: `agent/${Number(t?.number)}/fix`, title: "Fix", body: "x" } }));
    out.push(await a.tool("hold", { connection: CONN, tool: "pr_hold", args: { repo: "acme/api", number: 7 } }));
    return {};
  });
  await w.h.task(w.agent);
  await until("both calls", async () => out.length === 2);
  expect(out.map((o) => o.kind)).toEqual(["ok", "ok"]);
}, 60_000);

test("a title edit bound to the title it was decided on is sent only while that is still the PR's title", async () => {
  g = await world("main", MAIN);
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" && r.method === "GET" ? { status: 200, body: { title: "fix: the login page, by hand" } } : { status: 200, body: {} });
  expect(await w.call("pr_update", { repo: "acme/api", number: 7, title: "fix: the login page", if_title: "Fix the login page" })).toMatchObject({ kind: "refused", why: expect.stringContaining("title changed") });
  // Still the title it was decided on: the check passes (here the task's own-PR rule decides next).
  expect(await w.call("pr_update", { repo: "acme/api", number: 7, title: "fix: tidy", if_title: "fix: the login page, by hand" })).toMatchObject({ kind: "refused", why: expect.stringContaining("isn't a pull request this task opened") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a branch deletion whose repo left the install's scope while it waited sends nothing", async () => {
  let listed = true;
  g = await world("main", MAIN);
  const w = g;
  w.hooks.listed = () => listed;
  w.hooks.review = async () => void (listed = false);
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api" ? { status: 200, body: { default_branch: "main" } } : path(r) === "/repos/acme/api/pulls" ? { status: 200, body: [] } : isBranchQuery(r) ? branchPrs(r, () => []) : { status: 204, body: "" });
  expect(await w.call("branch_delete", { repo: "acme/api", branch: "agent/3/fix" })).toMatchObject({ kind: "failed", error: expect.stringContaining("not one of this install's repositories") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a branch that moved while its deletion waited is not deleted", async () => {
  let tip = "e".repeat(40);
  g = await world("main", MAIN);
  const w = g;
  w.hooks.review = async () => void (tip = "f".repeat(40));
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api" ? { status: 200, body: { default_branch: "main" } } : path(r) === "/repos/acme/api/pulls" ? { status: 200, body: [] } : isBranchQuery(r) ? branchPrs(r, () => [], tip) : { status: 204, body: "" });
  expect(await w.call("branch_delete", { repo: "acme/api", branch: "agent/3/fix" })).toMatchObject({ kind: "failed", error: expect.stringContaining("it moved") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("merge waits and fails by the merge rule and code review's verdict, then merges once at the bound head with its own mark", async () => {
  g = await world("main", MAIN);
  let state = mergeState({ checks: [{ name: "ci", conclusion: null }] });
  const w = g;
  w.vendor.state.answer = (r) => {
    const files = filesAnswer(r);
    if (files) return files;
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

test("a caller's own stop label holds the merge, and the default one does not", async () => {
  g = await world("main", MAIN);
  const w = g;
  let state = mergeState({ labels: ["halt"] });
  w.vendor.state.answer = (r) => filesAnswer(r) ?? (path(r) === "/graphql" ? { status: 200, body: state } : { status: 200, body: { merged: true, sha: "c".repeat(40) } });
  const merge = () => w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD, stop_label: "halt" });
  expect(await merge()).toMatchObject({ kind: "refused", why: expect.stringContaining("it carries the `halt` label") });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7, stop_label: "halt" })).toMatchObject({ result: { merge: { do: "wait", why: expect.stringContaining("`halt`") } } });
  state = mergeState({ labels: ["ship:stop"] });
  expect(await merge()).toMatchObject({ kind: "ok", result: { merged: true } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("`ship:stop`") });
}, 60_000);

test("a cancelled check from a superseded run is no verdict: the raw-named aggregate and a skip over an older cancel don't hold a green head", async () => {
  g = await world("main", MAIN);
  const w = g;
  let state = mergeState({ checks: [
    // The superseded run's checks, older by databaseId (mergeState numbers them in array order).
    { name: "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", conclusion: "CANCELLED" },
    { name: "nightly-alert", conclusion: "CANCELLED" },
    // The replacement run's: a skip and the real aggregate pass.
    { name: "nightly-alert", conclusion: "SKIPPED" },
    { name: "ci-required", conclusion: "SUCCESS" },
  ] });
  w.vendor.state.answer = (r) => {
    const files = filesAnswer(r);
    if (files) return files;
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: state };
    if (/^\/repos\/acme\/api\/pulls\/\d+\/merge$/.test(p) && r.method === "PUT") return { status: 200, body: { merged: true, sha: "c".repeat(40) } };
    return { status: 404 };
  };
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok", result: { merged: true } });

  // A required name whose only run was cancelled still fails the gate: a job cancelled on this head is red, not a wait.
  state = mergeState({ checks: [{ name: "build", conclusion: "CANCELLED" }, { name: "ci-required", conclusion: "SUCCESS" }] });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("1 check(s) failed") });

  // An unsettled aggregate (its only run cancelled, no replacement) is shown pending in pr_state's checks: Ship's CI facts then see a
  // check still to finish, not a green head, so it takes its pending-check recovery instead of idling on a merge that can't come.
  state = mergeState({ checks: [
    { name: "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", conclusion: "CANCELLED" },
    { name: "build", conclusion: "SUCCESS" },
  ] });
  const shown = await w.call("pr_state", { repo: "acme/api", number: 7 });
  expect(shown).toMatchObject({ kind: "ok", result: { checks: expect.arrayContaining([{ name: "ci-required", status: "PENDING" }]), merge: { do: "wait" } } });
  expect((shown as { result: { checks: { name: string; status: string }[] } }).result.checks).not.toEqual(expect.arrayContaining([{ name: "ci-required", status: "CANCELLED" }]));
}, 90_000);

test("a PR over 100 files whose image scan was skipped merges unless a page of its files changes an image", async () => {
  g = await world("main", MAIN);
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

test("a PR over 100 files reads none of its file pages unless its image scan was skipped and the list can be whole", async () => {
  g = await world("main", MAIN);
  const w = g;
  let pages = 0;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") return { status: 200, body: mergeState({ filesCut: true, checks: [{ name: "ci", conclusion: "SUCCESS" }, { name: "image-scan", conclusion: "SUCCESS" }] }) };
    if (p === "/repos/acme/api/pulls/7/files") {
      pages++;
      return { status: 200, body: [] };
    }
    return { status: 404 };
  };
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "merge" } } });
  expect(pages).toBe(0);
  // Past GitHub's 3,000 files the list stays cut however many pages are read: a skipped scan refuses with no page read.
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") {
      const body = mergeState({ filesCut: true, checks: [{ name: "ci", conclusion: "SUCCESS" }, { name: "image-scan", conclusion: "SKIPPED" }] });
      return { status: 200, body: { data: { repository: { ...body.data.repository, pullRequest: { ...body.data.repository.pullRequest, changedFiles: 3_162 } } } } };
    }
    if (p === "/repos/acme/api/pulls/7/files") {
      pages++;
      return { status: 200, body: [] };
    }
    return { status: 404 };
  };
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "fail" } } });
  expect(pages).toBe(0);
}, 60_000);

test("a merge whose PR changed while it waited is rechecked before sending, and nothing is sent", async () => {
  let state = mergeState();
  g = await world("main", MAIN);
  const w = g;
  w.hooks.review = async () => void (state = mergeState({ labels: ["ship:stop"] }));
  w.vendor.state.answer = (r) => filesAnswer(r) ?? (path(r) === "/graphql" ? { status: 200, body: state } : { status: 200, body: { merged: true, sha: "c".repeat(40) } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("no longer allowed") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a retarget reads a stacked PR's parent without paging its cut check rollup", async () => {
  g = await world("main", MAIN);
  const w = g;
  const BASE_TIP = "9".repeat(40);
  const parent = { number: 5, state: "MERGED", baseRefName: "main", headRefOid: BASE_TIP, baseRepository: { nameWithOwner: "acme/api" } };
  const cut = mergeState({ base: "agent/1/base" });
  const pr = cut.data.repository.pullRequest;
  const contexts = { pageInfo: { hasNextPage: true, endCursor: "K1" }, nodes: [] };
  cut.data.repository.pullRequest = { ...pr, commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] } };
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") {
      if (doc(r) === "pr_parent") return { status: 200, body: { data: { repository: { nameWithOwner: "acme/api", ref: { target: { oid: BASE_TIP }, associatedPullRequests: { nodes: [parent] } } } } } };
      const { headAfter, baseAfter } = z.object({ variables: z.object({ headAfter: z.string().nullish(), baseAfter: z.string().nullish() }) }).parse(json(r)).variables;
      // A page the cut rollup would need is refused, as an exhausted GraphQL budget does: the retarget must finish from the first read.
      return headAfter || baseAfter ? { status: 502, body: { message: "GraphQL budget spent" } } : { status: 200, body: cut };
    }
    if (p === "/repos/acme/api/pulls/7" && r.method === "PATCH") return { status: 200, body: { number: 7 } };
    return { status: 404 };
  };
  expect(await w.call("pr_retarget", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok" });
  expect(sent(w).filter((r) => r.method === "PATCH").map((r) => json(r))).toEqual([{ base: "main" }]);
}, 60_000);

test("a stacked PR waits on its parent, then moves onto the default branch once the parent merged there, and says so at once", async () => {
  g = await world("main", MAIN);
  const w = g;
  const BASE_TIP = "9".repeat(40);
  let parent = { number: 5, state: "OPEN", baseRefName: "main", headRefOid: BASE_TIP, baseRepository: { nameWithOwner: "acme/api" } };
  let base = "agent/1/base";
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") return doc(r) === "pr_parent" ? { status: 200, body: { data: { repository: { nameWithOwner: "acme/api", ref: { target: { oid: BASE_TIP }, associatedPullRequests: { nodes: [parent] } } } } } } : { status: 200, body: mergeState({ base }) };
    if (p === "/repos/acme/api/pulls/7" && r.method === "PATCH") return { status: 200, body: { number: 7 } };
    return { status: 404 };
  };
  const state = () => w.call("pr_state", { repo: "acme/api", number: 7 });
  expect(await state()).toMatchObject({ kind: "ok", result: { merge: { do: "wait", why: expect.stringContaining("stacked on #5") } } });
  expect(await w.call("pr_retarget", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "refused", why: expect.stringContaining("nothing to retarget") });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("stacked on #5") });
  // Merged somewhere other than this repository's default branch, or from an older tip of the branch: it stays where it is.
  for (const p of [{ baseRefName: "release" }, { baseRepository: { nameWithOwner: "fork/api" } }, { headRefOid: "8".repeat(40) }]) {
    parent = { ...parent, state: "MERGED", baseRefName: "main", baseRepository: { nameWithOwner: "acme/api" }, headRefOid: BASE_TIP, ...p };
    expect(await state()).toMatchObject({ kind: "ok", result: { merge: { do: "fail" } } });
  }
  parent = { ...parent, state: "MERGED", baseRefName: "main", baseRepository: { nameWithOwner: "acme/api" }, headRefOid: BASE_TIP };
  expect(await state()).toMatchObject({ kind: "ok", result: { merge: { do: "wait", retarget: "main" } } });
  expect(await w.call("pr_retarget", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => [r.method, path(r), json(r)])).toEqual([["PATCH", "/repos/acme/api/pulls/7", { base: "main" }]]);
  expect(await until("the retarget to be said", async () => (await fleetEvents(w)).length > 0 && fleetEvents(w))).toMatchObject([{ kind: "codehost.pr_changed", body: { resource: "acme/api", data: { number: 7, change: "retargeted", base_ref: "main", subject: "pr:acme/api#7" } } }]);
  base = "main";
  expect(await w.call("pr_retarget", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "refused", why: expect.stringContaining("on the default branch") });
  // Moved onto a branch with a merge queue, the stacked PR is asked into it through enqueuePullRequest at its full head. GitHub
  // refuses that for a PR it counts part of a stack: the merge fails with GitHub's words, which Ship answers by asking again with
  // `stack` (the async merge API, as the owner's sign-in, at the same head).
  const answer = w.vendor.state.answer;
  const STACK = { message: "This pull request is part of a stack and must be enqueued using the asynchronous merge REST API." };
  // GitHub puts `data` before `errors`: a refused queue entry with a null payload is just as much a change of nothing.
  let refusal: unknown = { errors: [STACK] };
  w.vendor.state.answer = (r, n) => {
    const p = path(r);
    if (p === "/graphql" && String(json(r).query).startsWith("mutation")) return { status: 200, body: refusal };
    if (p === "/graphql" && doc(r) !== "pr_parent") return { status: 200, body: mergeState({ base, queue: true, merge: "BLOCKED" }) };
    if (p === "/repos/acme/api/pulls/7/merge-async" && r.method === "PUT") return { status: 202, body: { status: "pending", details: { uuid: "u-1" } } };
    return answer(r, n);
  };
  // A head bound short, or in capitals, is refused as it is asked: heads are compared full against full.
  for (const head of [HEAD.slice(0, 12), HEAD.toUpperCase()]) {
    const r = await w.call("pr_merge", { repo: "acme/api", number: 7, head });
    expect(r.kind).toBe("refused");
    expect(JSON.stringify(r)).not.toContain("moved");
  }
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("part of a stack") });
  expect(sent(w).slice(1).map((r) => [r.method, path(r), (json(r).variables as Record<string, unknown>).head])).toEqual([["POST", "/graphql", HEAD]]);
  expect(w.vendor.seen.filter((r) => path(r).includes("merge-async"))).toEqual([]);
  // The second ask: the async merge API at the same head, queue action only, no bypass; a 202 is accepted, and the PR's own state
  // says when it is in the queue.
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD, stack: "merge_queue" })).toMatchObject({ kind: "ok" });
  const [queued] = w.vendor.seen.filter((r) => path(r).includes("merge-async"));
  expect([queued?.method, path(queued!), json(queued)]).toEqual(["PUT", "/repos/acme/api/pulls/7/merge-async", { sha: HEAD, merge_action: "merge_queue" }]);
  // GitHub refusing the async request (a required check went red after the last look) is a definite no, in its words.
  const stackAnswer = w.vendor.state.answer;
  w.vendor.state.answer = (r, n) => (path(r).endsWith("/merge-async") ? { status: 409, body: { message: "Pull request is not mergeable: required status check is failing" } } : stackAnswer(r, n));
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD, stack: "merge_queue" })).toMatchObject({ kind: "failed", error: expect.stringContaining("required status check is failing") });
  w.vendor.state.answer = stackAnswer;
  refusal = { data: { enqueuePullRequest: null }, errors: [STACK] };
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "failed", error: expect.stringContaining("part of a stack") });
  // Only where the merge rule says to queue: a head that moved, or a PR not ready, sends nothing.
  const before = w.vendor.seen.length;
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: "b".repeat(40), stack: "merge_queue" })).toMatchObject({ kind: "refused" });
  expect(w.vendor.seen.slice(before).filter((r) => r.method !== "GET" && path(r) !== "/graphql")).toEqual([]);
}, 90_000);

test("a PR everything passes on that the branch rules still need a review for says it needs an approval, and merges once GitHub counts one", async () => {
  g = await world("main", MAIN);
  const w = g;
  const needs = mergeState({ merge: "BLOCKED" });
  Object.assign(needs.data.repository.pullRequest, { reviewDecision: "REVIEW_REQUIRED" });
  w.vendor.state.answer = () => ({ status: 200, body: needs });
  // The review rule is the reason, whatever merge state GitHub reads (BLOCKED here, UNKNOWN below while it recomputes).
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", approval: true, why: expect.stringContaining("approving review") } } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused" });
  expect(sent(w)).toHaveLength(0);
  w.vendor.state.answer = () => ({ status: 200, body: mergeState() });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "merge" } } });
}, 60_000);

test("a code-owner review rule with no approving-review count says it needs an approval, never that GitHub is settling", async () => {
  g = await world("main", MAIN);
  const w = g;
  // GitHub leaves reviewDecision null when only a code owner's review is requested, so the request itself is the signal.
  const needs = mergeState({ merge: "BLOCKED" });
  Object.assign(needs.data.repository.pullRequest, { reviewRequests: { totalCount: 1, nodes: [{ asCodeOwner: true }] } });
  w.vendor.state.answer = () => ({ status: 200, body: needs });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", approval: true, why: expect.stringContaining("code owner's approving review") } } });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).not.toMatchObject({ result: { merge: { settling: true } } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused" });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("a merge-queue branch with a code-owner review request still enters the queue, since its BLOCKED state is the queue's", async () => {
  g = await world("main", MAIN);
  const w = g;
  const queued = mergeState({ merge: "BLOCKED", queue: true });
  Object.assign(queued.data.repository.pullRequest, { reviewRequests: { totalCount: 1, nodes: [{ asCodeOwner: true }] } });
  w.vendor.state.answer = () => ({ status: 200, body: queued });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "merge", via: "queue" } } });
}, 60_000);

test("a code-owner request on a state GitHub has not worked out waits for an approval, never settling", async () => {
  g = await world("main", MAIN);
  const w = g;
  // A stale UNKNOWN read still names the pending code-owner review: a person's approval or review dismissal ends the wait, not a machine bound.
  const stale = mergeState({ merge: "UNKNOWN" });
  Object.assign(stale.data.repository.pullRequest, { reviewRequests: { totalCount: 1, nodes: [{ asCodeOwner: true }] } });
  w.vendor.state.answer = () => ({ status: 200, body: stale });
  // The request is not yet a confirmed branch rule, so this wait is a person's: it never authorizes the App's approval on an unworked state.
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", approval: true, appApprove: false, why: expect.stringContaining("code owner's approving review") } } });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).not.toMatchObject({ result: { merge: { settling: true } } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused" });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("GitHub's BLOCKED or UNKNOWN on a head every gate passes is a wait that clears by itself, never a failure, and nothing is sent", async () => {
  g = await world("main", MAIN);
  const w = g;
  // A merge state read stale while GitHub recomputes it after the base moved: `settling`, which Ship reads again on a short backoff.
  // No merge is sent on it: where the App isn't installed the owner's sign-in sends a merge, and an admin may bypass a required check
  // no rollup shows yet.
  for (const merge of ["BLOCKED", "UNKNOWN"]) {
    const before = w.vendor.seen.length;
    w.vendor.state.answer = (r) => filesAnswer(r) ?? (path(r) === "/graphql" ? { status: 200, body: mergeState({ merge }) } : { status: 200, body: { merged: true, sha: "c".repeat(40) } });
    expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", settling: true, why: expect.stringContaining(merge) } } });
    expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("wait:") });
    expect(w.vendor.seen.slice(before).filter((r) => r.method === "PUT")).toEqual([]);
  }
  // Once GitHub reads CLEAN the same head merges, bound to it.
  w.vendor.state.answer = (r) => filesAnswer(r) ?? (path(r) === "/graphql" ? { status: 200, body: mergeState() } : { status: 200, body: { merged: true, sha: "c".repeat(40) } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok", result: { merged: true } });
  // A review rule is never guessed past while GitHub has not worked its state out.
  const needs = mergeState({ merge: "UNKNOWN" });
  Object.assign(needs.data.repository.pullRequest, { reviewDecision: "REVIEW_REQUIRED" });
  w.vendor.state.answer = () => ({ status: 200, body: needs });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", approval: true } } });
  // A conflict GitHub reports is still the repair's, never a merge ask.
  w.vendor.state.answer = () => ({ status: 200, body: mergeState({ merge: "DIRTY" }) });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "fail", why: expect.stringContaining("conflicts") } } });
}, 60_000);

test("an App approval left on an earlier commit holds the merge verdict and pr_merge until it is dismissed", async () => {
  g = await world("main", MAIN);
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState() } : { status: 200, body: { merged: true, sha: "c".repeat(40) } });
  await w.h.db.owner.pool.query("insert into mod_github.app_approvals (repo, number, review_id, head) values ('acme/api', 7, 55, $1)", ["b".repeat(40)]);
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { stale_app_approval: true, app_approved_here: false, merge: { do: "wait", why: expect.stringContaining("earlier commit") } } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("earlier commit") });
  expect(sent(w)).toHaveLength(0);
  // Dismissed (its record gone): the verdict is merge again, and an approval on this head says so.
  await w.h.db.owner.pool.query("update mod_github.app_approvals set head = $1", [HEAD]);
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { stale_app_approval: false, app_approved_here: true, merge: { do: "merge" } } });
}, 60_000);

test("the App's approval on this head counts only while GitHub still holds it as an approval", async () => {
  g = await world("main", MAIN);
  const w = g;
  const needs = mergeState({ merge: "BLOCKED" });
  Object.assign(needs.data.repository.pullRequest, { reviewDecision: "REVIEW_REQUIRED" });
  let review = "APPROVED";
  w.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: needs } : { status: 200, body: { id: 55, state: review } });
  await w.h.db.owner.pool.query("insert into mod_github.app_approvals (repo, number, review_id, head) values ('acme/api', 7, 55, $1)", [HEAD]);
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { app_approved_here: true } });
  // A maintainer dismissed it: it no longer stands, its record goes, and the App may approve this head again.
  review = "DISMISSED";
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { app_approved_here: false } });
  expect((await w.h.db.owner.pool.query("select count(*)::int as n from mod_github.app_approvals")).rows[0]?.n).toBe(0);
  // A lookup GitHub failed is no word on the approval: the state is not read, and the record stays.
  await w.h.db.owner.pool.query("insert into mod_github.app_approvals (repo, number, review_id, head) values ('acme/api', 7, 56, $1)", [HEAD]);
  w.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: needs } : { status: 502, body: { message: "bad gateway" } });
  expect((await w.call("pr_state", { repo: "acme/api", number: 7 })).kind).not.toBe("ok");
  expect((await w.h.db.owner.pool.query("select count(*)::int as n from mod_github.app_approvals")).rows[0]?.n).toBe(1);
}, 60_000);

test("on a merge-queue branch a ready PR enters the queue at its head, then waits while queued; a direct merge is said at once", async () => {
  g = await world("main", MAIN);
  const w = g;
  let state = mergeState({ queue: true, merge: "BLOCKED" });
  w.vendor.state.answer = (r) => {
    const files = filesAnswer(r);
    if (files) return files;
    const p = path(r);
    if (p === "/graphql" && String(json(r).query).startsWith("mutation")) return { status: 200, body: { data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } } };
    if (p === "/graphql") return { status: 200, body: state };
    if (p === "/repos/acme/api/pulls/7/merge" && r.method === "PUT") return { status: 200, body: { merged: true, sha: "c".repeat(40) } };
    return { status: 404 };
  };
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "merge", via: "queue" } } });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  // GraphQL's enqueuePullRequest, bound to the full head; GitHub's async merge API (which refuses an App) is never asked.
  const enqueued = sent(w);
  expect(enqueued.map((r) => [r.method, path(r)])).toEqual([["POST", "/graphql"]]);
  expect(String(json(enqueued[0]).query)).toContain("enqueuePullRequest(input: { pullRequestId: $pr, expectedHeadOid: $head })");
  expect(json(enqueued[0]).variables).toEqual({ pr: "PR_7", head: HEAD });
  expect(w.vendor.seen.filter((r) => path(r).includes("merge-async"))).toEqual([]);
  // Entering the queue is not a merge: nothing is said until GitHub merges it.
  expect(await fleetEvents(w)).toEqual([]);
  // In the queue, the PR's own state says so: it is never asked in again.
  state = mergeState({ queue: true, queued: true, merge: "BLOCKED" });
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("in the merge queue") });
  // Taken out of the queue (its queue run failed and was fixed), it enters again.
  state = mergeState({ queue: true, merge: "BLOCKED" });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "merge", via: "queue" } } });
  // Without a queue the merge is direct, and the closed PR is a feed event at once.
  state = mergeState();
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok", result: { merged: true } });
  expect(await until("the merge to be said", async () => (await fleetEvents(w)).length > 0 && fleetEvents(w))).toMatchObject([{ kind: "codehost.pr_changed", body: { resource: "acme/api", data: { number: 7, change: "merged", head: HEAD, merge_sha: "c".repeat(40), subject: "pr:acme/api#7" } } }]);
}, 90_000);

test("a deleted PR is a permanent refusal, and a read GitHub's edge failed is read again", async () => {
  g = await world("main", MAIN);
  const w = g;
  let fails = 0;
  let gone = false;
  w.vendor.state.answer = (r) => {
    if (path(r) !== "/graphql") return { status: 404 };
    if (gone) return { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest with the number of 7." }] } };
    if (fails > 0) {
      fails--;
      return { status: 502, body: "bad gateway" };
    }
    return { status: 200, body: mergeState() };
  };
  fails = 2;
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { state: "OPEN" } });
  gone = true;
  expect(await w.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("not found on GitHub") });
  expect(sent(w)).toHaveLength(0);
}, 60_000);

test("delegated security work opens no PR where security fixes may not go, and nothing reaches GitHub", async () => {
  g = await world("main", MAIN);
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

test("a Ship fix task edits the text of the PR it fixes, though another task opened it; any other task may not", async () => {
  g = await world("main", MAIN);
  const w = g;
  let branch = "agent/9/fix";
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7" && r.method === "GET") return { status: 200, body: { title: "t", head: { ref: branch } } };
    if (p === "/repos/acme/api/pulls/7" && r.method === "PATCH") return { status: 200, body: { number: 7 } };
    return { status: 404 };
  };
  expect((await callIn(w, "pr_update", () => ({ repo: "acme/api", number: 7, body: "Now says what the PR does." }))).result).toMatchObject({ kind: "ok" });
  expect(sent(w).filter((r) => r.method === "PATCH")).toHaveLength(1);
  // Its base stays the opener's to change.
  expect((await callIn(w, "pr_update", () => ({ repo: "acme/api", number: 7, base: "other" }))).result).toMatchObject({ kind: "refused" });
  branch = "agent/9/elsewhere";
  expect((await callIn(w, "pr_update", () => ({ repo: "acme/api", number: 7, body: "Taken over." }))).result).toMatchObject({ kind: "refused", why: expect.stringContaining("isn't a pull request this task opened") });
  expect(sent(w).filter((r) => r.method === "PATCH")).toHaveLength(1);
}, 60_000);

test("a merge whose answer was lost is proved only by its own mark: an open PR or someone else's merge is unknown", async () => {
  g = await world("main", MAIN);
  const w = g;
  let mark = "";
  let merged: { message: string } | undefined;
  w.vendor.state.answer = (r) => {
    const files = filesAnswer(r);
    if (files) return files;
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
  // Proved, so said at once, as a confirmed merge is.
  expect(await until("the proved merge to be said", async () => (await fleetEvents(w)).length > 0 && fleetEvents(w))).toMatchObject([{ body: { data: { change: "merged", merge_sha: "d".repeat(40) } } }]);
  // The merge itself went out once.
  expect(sent(w).filter((r) => path(r).endsWith("/merge"))).toHaveLength(1);

  // An answer dropped after GitHub merged it with this write's mark is delivered at once, never parked as unknown.
  w.vendor.state.answer = (r) => {
    const files = filesAnswer(r);
    if (files) return files;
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

test("the gated merge is checked again right before sending: a head that moved after intent is not merged", async () => {
  let reads = 0;
  // Green when the write is decided, moved by the time it is sent.
  const r = await mergeFrom({ listed: true, state: () => (++reads === 1 ? mergeState() : mergeState({ head: "b".repeat(40) })) });
  const row = await until("the merge write to settle", async () => (await r.w.h.q(`select state from core.writes where tool = 'pr_merge' and state in ('delivered', 'failed', 'unknown', 'refused', 'cancelled') order by created_at offset ${r.earlier}`))[0], 30_000);
  expect(reads).toBeGreaterThan(1);
  expect(row?.state).not.toBe("delivered");
  expect(sent(r.w).filter((x) => path(x) === "/repos/acme/api/pulls/7/merge")).toHaveLength(0);
}, 90_000);

test("a module listing the gated merge makes it with no agent run and no review, at the head its verdict passed", async () => {
  const r = await mergeFrom({ listed: true, state: () => mergeState() });
  await until("the merge", async () => (sent(r.w).some((x) => path(x) === "/repos/acme/api/pulls/7/merge") ? true : undefined), 20_000);
  const puts = sent(r.w).filter((x) => path(x) === "/repos/acme/api/pulls/7/merge");
  expect(puts).toHaveLength(1);
  expect(json(puts[0])).toMatchObject({ sha: HEAD });
  expect(r.reviews).toBe(0);
  expect(r.attempts).toBe(0);
}, 90_000);

test("the gated merge is refused when the verdict isn't green at that head", async () => {
  const running = await mergeFrom({ listed: true, state: () => mergeState({ checks: [{ name: "ci", conclusion: null }] }) });
  expect(running.puts).toHaveLength(0);
  const moved = await mergeFrom({ listed: true, state: () => mergeState({ head: "b".repeat(40) }) });
  expect(moved.puts).toHaveLength(0);
}, 120_000);

test("a module's own kill switch (calls.paused_by) holds its gated merge", async () => {
  const r = await mergeFrom({ listed: true, paused: true, state: () => mergeState() });
  expect(r.puts).toHaveLength(0);
  expect(await r.w.h.q(`select 1 from core.writes where tool = 'pr_merge' and state = 'delivered' order by created_at offset ${r.earlier}`)).toEqual([]);
}, 90_000);

test("a module that doesn't list the gated merge under its calls can't make it: a destructive write still needs an attempt", async () => {
  const r = await mergeFrom({ listed: false, state: () => mergeState() });
  expect(r.puts).toHaveLength(0);
  expect(r.reviews).toBe(0);
}, 90_000);

test("publish facts fail closed: an adoption wins, then the task's own PR, else the floor, and an error refuses", async () => {
  g = await world("main", MAIN);
  const w = g;
  const pr = (number: number, repo = "acme/api") => ({ number, repo });
  const open: Record<string, { number: number; repo: string }[]> = { "agent/1/fix": [pr(7)], adopted: [pr(4)], taskless: [pr(5)], "agent/1/other": [pr(9)], "agent/1/upstream": [pr(8, "upstream/api")] };
  const codeHost: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date() }), remote: () => "", openPulls: async (_repo, branch) => open[branch] ?? [] };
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
  // The record gone (renamed, so the world restores): the kernel refuses rather than guess.
  await w.h.db.owner.pool.query("alter table mod_github.pr_tasks rename to pr_tasks_gone");
  try {
    await expect(facts.facts("acme/api", "agent/1/fix", task)).rejects.toThrow(/could not say who owns/);
  } finally {
    await w.h.db.owner.pool.query("alter table mod_github.pr_tasks_gone rename to pr_tasks");
  }
}, 90_000);

test("an official module marks a fork's task untrusted through the kernel", async () => {
  g = await world("main", MAIN);
  const w = g;
  w.h.bodies.set(w.agent, async () => ({}));
  const task = await w.h.task(w.agent);
  const r = await w.h.host.workers.invoke("forks", "tool:forks.mark", { task, why: "a pull request from a fork" }, 10_000, { bound: { connection: "forks", account: "default" } });
  expect(r).toMatchObject({ ok: true, value: { ok: true } });
  expect((await w.h.q("select task_id from core.code_untrusted where task_id = $1", [task])).length).toBe(1);
}, 60_000);

test("a PR's state carries code review's open findings and tier, and members' comments nobody answered", async () => {
  g = await world("main", MAIN);
  const w = g;
  const comments = {
    reviewThreads: {
      pageInfo: { hasPreviousPage: false },
      nodes: [
        // Open: a member's thread with no reply.
        { id: "T1", isResolved: false, path: "a.ts", line: 3, comments: { nodes: [{ fullDatabaseId: "11", body: "rename this", ...who("ana") }] }, last: { nodes: [{ fullDatabaseId: "11", body: "rename this", ...who("ana") }] } },
        // Answered by a signed reply; resolved; an outsider's.
        { id: "T2", isResolved: false, comments: { nodes: [{ fullDatabaseId: "21", body: "x", ...who("ana") }] }, last: { nodes: [{ fullDatabaseId: "21", body: "x", ...who("ana") }, { fullDatabaseId: "22", body: `fixed in abc${SIGNED}`, ...who("bo") }] } },
        { id: "T3", isResolved: true, comments: { nodes: [{ fullDatabaseId: "31", body: "x", ...who("ana") }] }, last: { nodes: [] } },
        { id: "T4", isResolved: false, comments: { nodes: [{ fullDatabaseId: "41", body: "x", ...who("eve", "NONE") }] }, last: { nodes: [] } },
      ],
    },
    comments: {
      pageInfo: { hasPreviousPage: false },
      nodes: [
        { fullDatabaseId: "50", createdAt: "2026-12-01T00:00:00Z", body: "before the hand-off", ...who("ana") },
        { fullDatabaseId: "51", createdAt: "2026-12-07T01:00:00Z", body: "please add a test", ...who("ana") },
        { fullDatabaseId: "52", createdAt: "2026-12-07T01:00:00Z", body: "an ignored reviewer", ...who("lint-person") },
        { fullDatabaseId: "53", createdAt: "2026-12-07T01:00:00Z", body: "/ship", ...who("ana") },
        { fullDatabaseId: "56", createdAt: "2026-12-07T01:00:00Z", body: "aiden review", ...who("ana") },
        { fullDatabaseId: "54", createdAt: "2026-12-07T02:00:00Z", body: "answered below", ...who("bo") },
        { fullDatabaseId: "55", createdAt: "2026-12-07T03:00:00Z", body: `54: done${SIGNED}`, ...who("bo") },
      ],
    },
  };
  let cut = false;
  w.vendor.state.answer = (r) => {
    if (path(r) !== "/graphql") return { status: 404 };
    if (doc(r) !== "member_comments") return { status: 200, body: mergeState() };
    const page = cut ? { ...comments, reviewThreads: { ...comments.reviewThreads, pageInfo: { hasPreviousPage: true, startCursor: "t0" } } } : comments;
    return { status: 200, body: { data: { repository: { pullRequest: page } } } };
  };
  const ask = { repo: "acme/api", number: 12, comments: { since: "2026-12-07T00:00:00Z", ignore: ["lint-person"] } };
  expect(await w.call("pr_state", ask)).toMatchObject({
    kind: "ok",
    result: { open_findings: 2, tier: "sensitive", member_comments: 2, open_comments: [{ id: "thread:T1:11", kind: "thread", author: "ana", path: "a.ts", line: 3 }, { id: "comment:51", kind: "comment", author: "ana" }], merge: { do: "wait" } },
  });
  // Without `comments` nothing is counted; with more comments than can be read, nothing is called clear.
  expect(await w.call("pr_state", { repo: "acme/api", number: 12 })).toMatchObject({ kind: "ok", result: { open_findings: 2 } });
  expect(await w.call("pr_state", { repo: "acme/api", number: 12 })).not.toMatchObject({ result: { member_comments: expect.anything() } });
  cut = true;
  expect(await w.call("pr_state", ask)).toMatchObject({ kind: "failed", error: expect.stringContaining("more comments than can be read") });
}, 60_000);

test("with no code review module on, a green PR is not merged", async () => {
  g = await world("nocr", { publish: {} });
  g.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState() } : { status: 200, body: { merged: true } });
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "refused", why: expect.stringContaining("wait: acme/api#7 code review: no code review module is on") });
  expect(sent(g)).toHaveLength(0);
}, 60_000);

test("a PR's state shows what a merge would do now, and whether it comes from a fork", async () => {
  g = await world("nocr", { publish: {} });
  const state = mergeState({ checks: [{ name: "ci", conclusion: null }], fork: true });
  g.vendor.state.answer = () => ({ status: 200, body: state });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({
    kind: "ok",
    result: { state: "OPEN", head: HEAD, head_ref: "fix", fork: true, draft: false, checks: [{ name: "ci", status: "PENDING" }], merge: { do: "wait", why: "checks are still running on its head" } },
  });
  // A review asked of someone, and a reviewer's changes requested: what the quiet duty reads as whose move it is.
  const asked = mergeState();
  Object.assign(asked.data.repository.pullRequest, { reviewRequests: { totalCount: 1 }, reviewDecision: "CHANGES_REQUESTED" });
  g.vendor.state.answer = () => ({ status: 200, body: asked });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { review_requested: true, changes_requested: true } });
  // With no code review module on, a green PR has no verdict to merge on.
  g.vendor.state.answer = () => ({ status: 200, body: mergeState() });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { review_requested: false, changes_requested: false } });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", why: expect.stringContaining("no code review module is on") } } });
}, 60_000);

test("asking for a review reads its candidates from GraphQL and requests the one with write access", async () => {
  g = await world("nocr", { publish: {} });
  const candidates = { data: { repository: { pullRequest: { state: "OPEN", headRefOid: HEAD, author: { login: "bot-owner" }, reviewRequests: { totalCount: 0 }, commits: { nodes: [] }, suggestedReviewers: [{ reviewer: { login: "maya" } }] }, pullRequests: { nodes: [] } } } };
  g.vendor.state.answer = (r) => {
    if (path(r) === "/graphql") return { status: 200, body: candidates };
    if (path(r) === "/repos/acme/api/collaborators/maya/permission") return { status: 200, body: { permission: "write" } };
    if (path(r) === "/repos/acme/api/pulls/7") return { status: 200, body: { state: "open", head: { sha: HEAD }, requested_reviewers: [], requested_teams: [] } };
    return { status: 200, body: {} };
  };
  expect(await g.call("pr_request_review", { repo: "acme/api", number: 7, head: HEAD })).toMatchObject({ kind: "ok" });
  expect(sent(g).filter((r) => path(r).endsWith("/requested_reviewers")).map((r) => json(r))).toEqual([{ reviewers: ["maya"] }]);
}, 60_000);

test("the sweep lists only merged or closed same-repo branches at their PR's head, unused, where head branches are deleted on merge", async () => {
  g = await world("nocr", { publish: {} });
  const w = g;
  let onMerge = true;
  const ref = (name: string, tip: string, closed: { number: number; headRefOid: string; isCrossRepository: boolean }[]) => ({ name, target: { oid: tip }, associatedPullRequests: { nodes: closed } });
  w.vendor.state.answer = (r) => {
    if (doc(r) !== "branch_sweep") return { status: 404 };
    const after = z.object({ variables: z.object({ after: z.string().nullable() }) }).parse(json(r)).variables.after;
    const refs = after
      ? [ref("agent/4/moved", "b".repeat(40), [{ number: 4, headRefOid: "a".repeat(40), isCrossRepository: false }]), ref("agent/5/fork", "c".repeat(40), [{ number: 5, headRefOid: "c".repeat(40), isCrossRepository: true }])]
      : [ref("main", "d".repeat(40), [{ number: 1, headRefOid: "d".repeat(40), isCrossRepository: false }]), ref("agent/2/done", "e".repeat(40), [{ number: 2, headRefOid: "e".repeat(40), isCrossRepository: false }]), ref("agent/3/base", "f".repeat(40), [{ number: 3, headRefOid: "f".repeat(40), isCrossRepository: false }])];
    return {
      status: 200,
      body: { data: { repository: { deleteBranchOnMerge: onMerge, defaultBranchRef: { name: "main" }, refs: { pageInfo: { hasNextPage: !after, endCursor: "r1" }, nodes: refs }, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: after ? [] : [{ headRefName: "agent/9/child", baseRefName: "agent/3/base", isCrossRepository: false }] } } } },
    };
  };
  expect(await w.call("branch_sweep", { repo: "acme/api" })).toMatchObject({ kind: "ok", result: { branches: [{ branch: "agent/2/done", tip: "e".repeat(40), pr: 2 }] } });
  onMerge = false;
  expect(await w.call("branch_sweep", { repo: "acme/api" })).toMatchObject({ kind: "ok", result: { branches: [] } });
}, 60_000);

test("pr_state says a writer approved even past the first page of opinions, and lists the review threads still open", async () => {
  g = await world("nocr", { publish: {} });
  const page = (o: { after?: boolean }) => {
    const s = mergeState();
    const pr = s.data.repository.pullRequest as Record<string, unknown>;
    // Page one holds only comments from a hundred readers; the approval is on page two.
    pr.latestOpinionatedReviews = o.after
      ? { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ state: "APPROVED", author: { login: "maya" } }] }
      : { pageInfo: { hasNextPage: true, endCursor: "C1" }, nodes: Array.from({ length: 100 }, (_, i) => ({ state: "COMMENTED", author: { login: `r${i}` } })) };
    pr.reviewThreads = {
      pageInfo: { hasNextPage: false },
      nodes: [
        { id: "T1", isResolved: false, viewerCanResolve: true, path: "src/a.ts", comments: { nodes: [{ fullDatabaseId: "9001", author: { login: "maya" } }] } },
        { id: "T2", isResolved: true, viewerCanResolve: true, path: "src/b.ts", comments: { nodes: [{ fullDatabaseId: "9002", author: { login: "maya" } }] } },
        { id: "T3", isResolved: false, viewerCanResolve: false, path: "src/c.ts", comments: { nodes: [{ fullDatabaseId: "9003", author: { login: "zed" } }] } },
      ],
    };
    return s;
  };
  g.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: page({ after: (json(r).variables as { after?: string } | undefined)?.after === "C1" }) } : { status: 404 });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({
    kind: "ok",
    result: { approved: true, open_threads: [{ id: "T1", comment: 9001, path: "src/a.ts", author: "maya", can_resolve: true }, { id: "T3", comment: 9003, path: "src/c.ts", author: "zed", can_resolve: false }] },
  });
  // Without any approval on any page, it is not approved.
  g.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState() } : { status: 404 });
  expect(await g.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ result: { approved: false, open_threads: [] } });
});

test("pr_facts reads a pull request over REST, its draft, fork and author as the feed reads them, and keeps a merged PR's merge parent", async () => {
  g = await world("nocr", { publish: {} });
  const w = g;
  const merge = "c".repeat(40), parent = "b".repeat(40);
  w.vendor.state.answer = (r) => {
    if (path(r) === "/repos/acme/api/pulls/7") return { status: 200, body: { state: "open", merged: false, draft: true, user: { login: "dev" }, head: { sha: HEAD, repo: { full_name: "someone/api" } }, base: { ref: "main", sha: "d".repeat(40) } } };
    if (path(r) === "/repos/acme/api/pulls/8") return { status: 200, body: { state: "closed", merged: true, commits: 2, merge_commit_sha: merge, head: { sha: HEAD }, base: { ref: "main" } } };
    if (path(r) === `/repos/acme/api/commits/${merge}`) return { status: 200, body: { parents: [{ sha: parent }] } };
    return { status: 404 };
  };
  expect(await w.call("pr_facts", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { state: "OPEN", head: HEAD, base_ref: "main", base: "d".repeat(40), draft: true, fork: true, author: "dev", merged: false, merge_parent: null } });
  expect(await w.call("pr_facts", { repo: "acme/api", number: 8 })).toMatchObject({ kind: "ok", result: { state: "CLOSED", merged: true, merge_parent: parent, author: "ghost" } });
});

test("a head's check contexts are read past the first hundred, so a re-run's newest run decides the merge", async () => {
  g = await world("main", MAIN);
  const w = g;
  const run = (name: string, databaseId: number, conclusion: string, required = true) => ({ __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion, startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z", isRequired: required });
  const first = { pageInfo: { hasNextPage: true, endCursor: "K1" }, nodes: [run("ci-required", 1, "FAILURE"), ...Array.from({ length: 99 }, (_, i) => run(`check-${i}`, 100 + i, "SUCCESS"))] };
  // The newer run of a name wins by its id; an informational red one on the same later page does not gate.
  const rest = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [run("ci-required", 500, "SUCCESS"), run("legacy-tree", 501, "FAILURE", false)] };
  const state = (headAfter?: string, moved = false) => {
    const s = mergeState({ checks: [] });
    const pr = s.data.repository.pullRequest;
    return { data: { repository: { ...s.data.repository, pullRequest: { ...pr, commits: { nodes: [{ commit: { oid: headAfter === "K1" && moved ? "b".repeat(40) : HEAD, statusCheckRollup: { contexts: headAfter === "K1" ? rest : first } } }] } } } } };
  };
  let moved = false;
  w.vendor.state.answer = (r) => {
    if (path(r) !== "/graphql") return { status: 404 };
    const { headAfter } = z.object({ variables: z.object({ headAfter: z.string().nullish() }) }).parse(json(r)).variables;
    return { status: 200, body: state(headAfter ?? undefined, moved) };
  };
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "merge", method: "squash", via: "direct" } } });
  // A head that moved between pages leaves the rollup cut, so no other commit's checks judge it.
  moved = true;
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "fail", why: expect.stringContaining("more than 100 checks on its head") } } });
}, 60_000);

test("a base's check contexts are read past the first hundred, so its aggregate gate on a later page is seen coming", async () => {
  g = await world("main", MAIN);
  const w = g;
  const job = (name: string, databaseId: number) => ({ __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z" });
  const first = { pageInfo: { hasNextPage: true, endCursor: "B1" }, nodes: Array.from({ length: 100 }, (_, i) => job(`job-${i}`, 100 + i)) };
  const rest = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [job("ci-required", 300)] };
  const state = (baseAfter?: string) => {
    const s = mergeState({ checks: [{ name: "lint", conclusion: "SUCCESS" }] });
    const pr = s.data.repository.pullRequest;
    return { data: { repository: { ...s.data.repository, pullRequest: { ...pr, baseRef: { target: { oid: "c".repeat(40), statusCheckRollup: { contexts: baseAfter === "B1" ? rest : first } } } } } } };
  };
  w.vendor.state.answer = (r) => {
    if (path(r) !== "/graphql") return { status: 404 };
    const { baseAfter } = z.object({ variables: z.object({ baseAfter: z.string().nullish() }) }).parse(json(r)).variables;
    return { status: 200, body: state(baseAfter ?? undefined) };
  };
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "wait", why: "checks are still running on its head" } } });
}, 60_000);

test("a head that already carries the aggregate gate never pages its base's check contexts", async () => {
  g = await world("main", MAIN);
  const w = g;
  const job = (name: string, databaseId: number) => ({ __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z" });
  const base = { pageInfo: { hasNextPage: true, endCursor: "B1" }, nodes: Array.from({ length: 100 }, (_, i) => job(`job-${i}`, 100 + i)) };
  const state = () => {
    const s = mergeState({ checks: [{ name: "ci-required", conclusion: "SUCCESS" }] });
    const pr = s.data.repository.pullRequest;
    return { data: { repository: { ...s.data.repository, pullRequest: { ...pr, baseRef: { target: { oid: "c".repeat(40), statusCheckRollup: { contexts: base } } } } } } };
  };
  w.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: state() } : { status: 404 });
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "merge", method: "squash", via: "direct" } } });
  // `decide` reads the base only when the head lacks the gate, so its pages are never fetched.
  expect(w.vendor.seen.filter((r) => path(r) === "/graphql" && z.object({ variables: z.object({ baseAfter: z.string().nullish() }) }).parse(json(r)).variables.baseAfter)).toEqual([]);
}, 60_000);

test("pr_state pages a head's checks by name, so a head with hundreds of them still fits a reply", async () => {
  g = await world("main", MAIN);
  const w = g;
  const run = (name: string, databaseId: number) => ({ __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z", isRequired: true });
  const names = (dropped: boolean) => ["ci-required", ...Array.from({ length: 199 }, (_, i) => `job-${String(i).padStart(3, "0")}`)].filter((n) => !(dropped && n === "job-001"));
  const pageOf = (dropped: boolean, from: number, hasNextPage: boolean) => ({ pageInfo: { hasNextPage, endCursor: hasNextPage ? "K1" : null }, nodes: names(dropped).slice(from, from + 100).map((n, i) => run(n, 1000 + i)) });
  let dropped = false;
  const state = (headAfter?: string) => {
    const s = mergeState({ checks: [] });
    const pr = s.data.repository.pullRequest;
    return { data: { repository: { ...s.data.repository, pullRequest: { ...pr, commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: headAfter === "K1" ? pageOf(dropped, 100, false) : pageOf(dropped, 0, true) } } }] } } } } };
  };
  w.vendor.state.answer = (r) => {
    if (path(r) !== "/graphql") return { status: 404 };
    const { headAfter } = z.object({ variables: z.object({ headAfter: z.string().nullish() }) }).parse(json(r)).variables;
    return { status: 200, body: state(headAfter ?? undefined) };
  };
  const page = async (checks_from?: string) => (await w.call("pr_state", { repo: "acme/api", number: 7, ...(checks_from === undefined ? {} : { checks_from }) })) as { kind: string; result: { checks: { name: string }[]; next_checks_from?: string } };
  const one = await page();
  expect(one.kind).toBe("ok");
  expect(one.result.checks.length).toBeLessThan(names(false).length);
  // The cursor is the last name on the page, so a check that drops out of the list between calls moves no boundary:
  // an index would start the next page one name later and skip the one that shifted into its place.
  expect(one.result.next_checks_from).toBe(`run:${one.result.checks.at(-1)?.name}`);
  const cursor = names(false).findIndex((n) => n === one.result.checks.at(-1)?.name);
  dropped = true;
  const two = await page(one.result.next_checks_from);
  expect(two.result.checks[0]?.name).toBe(names(false)[cursor + 1]);
  expect(two.result.checks[0]?.name).not.toBe(names(true)[one.result.checks.length]);
  expect([...one.result.checks, ...two.result.checks].map((c) => c.name)).toEqual(names(false));
  expect(two.result.next_checks_from).toBeUndefined();
}, 60_000);

test("a check page GitHub errors on leaves the rollup cut, so pr_state still answers", async () => {
  g = await world("main", MAIN);
  const w = g;
  const run = (name: string, databaseId: number) => ({ __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z", isRequired: true });
  const first = { pageInfo: { hasNextPage: true, endCursor: "K1" }, nodes: Array.from({ length: 100 }, (_, i) => run(`job-${i}`, 100 + i)) };
  const state = () => {
    const s = mergeState({ checks: [] });
    const pr = s.data.repository.pullRequest;
    return { data: { repository: { ...s.data.repository, pullRequest: { ...pr, commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: first } } }] } } } } };
  };
  w.vendor.state.answer = (r) => {
    if (path(r) !== "/graphql") return { status: 404 };
    const { headAfter } = z.object({ variables: z.object({ headAfter: z.string().nullish() }) }).parse(json(r)).variables;
    // GitHub answers the second page with a GraphQL error (a 502 reads the same after its retries): the read must not fail.
    return headAfter ? { status: 200, body: { errors: [{ message: "the answer was lost" }] } } : { status: 200, body: state() };
  };
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "fail", why: expect.stringContaining("more than 100 checks on its head") } } });
}, 60_000);

test("a cut head's check pages are never joined by the base's pages", async () => {
  g = await world("main", MAIN);
  const w = g;
  const job = (name: string, databaseId: number) => ({ __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z" });
  const head = { pageInfo: { hasNextPage: true, endCursor: "K1" }, nodes: Array.from({ length: 100 }, (_, i) => job(`job-${i}`, 100 + i)) };
  const base = { pageInfo: { hasNextPage: true, endCursor: "B1" }, nodes: Array.from({ length: 100 }, (_, i) => job(`base-${i}`, 300 + i)) };
  const state = () => {
    const s = mergeState({ checks: [] });
    const pr = s.data.repository.pullRequest;
    return { data: { repository: { ...s.data.repository, pullRequest: { ...pr, commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: head } } }] }, baseRef: { target: { oid: "c".repeat(40), statusCheckRollup: { contexts: base } } } } } } };
  };
  w.vendor.state.answer = (r) => {
    if (path(r) !== "/graphql") return { status: 404 };
    const { headAfter } = z.object({ variables: z.object({ headAfter: z.string().nullish() }) }).parse(json(r)).variables;
    // The head's second page is refused: the rollup stays cut, and `decide` refuses it before it ever reads the base.
    return headAfter ? { status: 200, body: { errors: [{ message: "the answer was lost" }] } } : { status: 200, body: state() };
  };
  expect(await w.call("pr_state", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { merge: { do: "fail", why: expect.stringContaining("more than 100 checks on its head") } } });
  expect(w.vendor.seen.filter((r) => path(r) === "/graphql" && z.object({ variables: z.object({ baseAfter: z.string().nullish() }) }).parse(json(r)).variables.baseAfter)).toEqual([]);
}, 60_000);

test("only the checks the base branch requires gate a merge: a red non-required one is informational, and a branch that requires none gates on all", async () => {
  g = await world("nocr", { publish: {} });
  const ask = async (checks: { name: string; conclusion: string | null; required?: boolean }[]) => {
    g!.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState({ checks }) } : { status: 404 });
    return (await g!.call("pr_state", { repo: "acme/api", number: 7 })) as { result: { checks: { name: string; status: string; required?: false }[]; merge: { do: string; why?: string } } };
  };
  // (This world has no code review module, so a merge that passes the checks waits on its verdict, never on a check.)
  const red = await ask([{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "legacy-tree", conclusion: "FAILURE", required: false }]);
  expect(red.result.merge.why).not.toContain("check");
  expect(red.result.checks).toEqual([{ name: "ci-required", status: "SUCCESS" }, { name: "legacy-tree", status: "FAILURE", required: false }]);
  // A required one still red, or still running, holds; a non-required one still running holds nothing.
  expect((await ask([{ name: "ci-required", conclusion: "FAILURE", required: true }, { name: "legacy-tree", conclusion: "SUCCESS", required: false }])).result.merge.do).toBe("fail");
  expect((await ask([{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "docs", conclusion: null, required: false }])).result.merge.why).not.toContain("still running");
  expect((await ask([{ name: "ci-required", conclusion: null, required: true }])).result.merge.why).toContain("still running");
  // No check required here: every one gates.
  expect((await ask([{ name: "ci", conclusion: "SUCCESS", required: false }, { name: "lint", conclusion: "FAILURE", required: false }])).result.merge.do).toBe("fail");
});

test("a failed approval check holds the merge rule like any red check; one still being judged, and the observe twin, do not", async () => {
  g = await world("nocr", { publish: {} });
  const ask = async (checks: { name: string; conclusion: string }[]) => {
    g!.vendor.state.answer = (r) => (path(r) === "/graphql" ? { status: 200, body: mergeState({ checks }) } : { status: 404 });
    return (await g!.call("pr_state", { repo: "acme/api", number: 7 })) as { result: { merge: { do: string; why?: string } } };
  };
  // (This world has no code review module, so a merge that passes the checks waits on its verdict.)
  const checksHold = async (checks: { name: string; conclusion: string }[]) => { const m = (await ask(checks)).result.merge; return m.do === "fail" || /checks are still running/.test(m.why ?? ""); };
  expect((await ask([{ name: "ci", conclusion: "SUCCESS" }, { name: "aidenhq/approval-holds", conclusion: "FAILURE" }])).result.merge.do).toBe("fail");
  // Still being judged, the required one or its observe twin hold nothing (a module turned off mid-judge never finishes them); a failed required one does.
  expect(await checksHold([{ name: "ci", conclusion: "SUCCESS" }, { name: "aidenhq/approval-holds", conclusion: null as unknown as string }])).toBe(false);
  expect(await checksHold([{ name: "ci", conclusion: "SUCCESS" }, { name: "aidenhq/approval-holds (observe)", conclusion: null as unknown as string }])).toBe(false);
  expect(await checksHold([{ name: "ci", conclusion: null as unknown as string }])).toBe(true);
});

test("no `github: write` grant reaches repo_create or repo_settings: only a grant that names one does", () => {
  const manifest = z.object({ connections: z.object({ github: z.object({ tools: z.object({ write: z.array(z.string()), destructive: z.array(z.string()), review: z.record(z.string(), z.string()) }) }) }) }).parse(Bun.YAML.parse(readFileSync(join(import.meta.dir, "../manifest.yaml"), "utf8")));
  const tools = manifest.connections.github.tools;
  for (const t of ["repo_create", "repo_settings"]) {
    expect(tools.write).not.toContain(t);
    expect(tools.destructive).toContain(t);
    expect(tools.review[t]).toBe("none");
  }
});

test("with no publish settings no PR opens", async () => {
  g = await world("bare");
  g.vendor.state.answer = () => ({ status: 200, body: [] });
  const r = await callIn(g, "pr_open", (n) => ({ repo: "acme/api", head: `agent/${n}/fix`, title: "Fix", body: "x" }));
  expect(r.result).toMatchObject({ kind: "refused", why: expect.stringContaining("publish settings") });
  expect(sent(g)).toHaveLength(0);
}, 60_000);

test("pr_head_moved: a head that only merged its base in is a base merge; an own commit, another branch merged in or a vanished commit is not", async () => {
  g = await world("default");
  const [from, to, tip, merge, other, own] = ["1", "2", "3", "4", "5", "6"].map((c) => c.repeat(40)) as [string, string, string, string, string, string];
  // `gained`: the commits from...to; `side`: the merged-in side of the merge commit; `on`: that side's place against the base tip.
  const play = (o: { gained: { sha: string; parents: string[] }[]; side?: string; on?: string; gone?: boolean }) => {
    g!.vendor.state.answer = (r) => {
      const p = path(r);
      if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { base: { ref: "main" } } };
      if (p === "/repos/acme/api/commits/main") return { status: 200, body: { sha: tip } };
      const commits = (list: { sha: string; parents: string[] }[]) => list.map((c) => ({ sha: c.sha, parents: c.parents.map((sha) => ({ sha })) }));
      if (p === `/repos/acme/api/compare/${from}...${to}`) return o.gone ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: { status: "ahead", total_commits: o.gained.length, commits: commits(o.gained) } };
      // The base's commits `from` lacks: its tip.
      if (p === `/repos/acme/api/compare/${from}...${tip}`) return { status: 200, body: { status: "ahead", total_commits: 1, commits: commits([{ sha: tip, parents: [from] }]) } };
      if (o.side && p === `/repos/acme/api/compare/${o.side}...${tip}`) return { status: 200, body: { status: o.on ?? "identical", total_commits: 0, commits: [] } };
      return { status: 404, body: { message: "Not Found" } };
    };
  };
  const moved = async () => ((await g!.call("pr_head_moved", { repo: "acme/api", number: 7, from, to })) as { result: { merges_only: boolean } }).result.merges_only;
  // GitHub's "Update branch": the base's own commit and one merge of it.
  play({ gained: [{ sha: tip, parents: [from] }, { sha: to, parents: [from, tip] }], side: tip });
  expect(await moved()).toBe(true);
  // A person's own commit on top.
  play({ gained: [{ sha: merge, parents: [from, tip] }, { sha: to, parents: [merge] }], side: tip });
  expect(await moved()).toBe(false);
  // Another branch merged in: its side is not on the base.
  play({ gained: [{ sha: other, parents: [from] }, { sha: to, parents: [from, other] }], side: other, on: "diverged" });
  expect(await moved()).toBe(false);
  // A force-push: `from` is gone from GitHub.
  play({ gained: [{ sha: own, parents: [] }], gone: true });
  expect(await moved()).toBe(false);
});
