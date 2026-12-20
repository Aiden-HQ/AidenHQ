import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { z } from "zod";
import { sharedGithub, githubWorld, type GithubWorld } from "../../../test/github-world.ts";
import { HEAD, callIn, doc, json, path, sent } from "./codehost-kit.ts";
import { mergeState } from "./merge-state.ts";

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

test("pr_changes reports the merge-base, head and prior names, and compares base and head changes from their merge bases", async () => {
  g = await world("nocr", { publish: {} });
  const w = g;
  const baseTip = "c".repeat(40), mergeBase = "d".repeat(40), head = "e".repeat(40), sinceHead = "1".repeat(40);
  let headCompare: "renamed" | "rebased" | "gone" = "renamed";
  let baseCompare: "small" | "capped" = "small";
  let baseAncestry: "ok" | "rewritten" | "gone" = "ok";
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: { base: { ref: "main" }, head: { sha: head } } };
    if (p === "/repos/acme/api/commits/main") return { status: 200, body: { sha: baseTip } };
    if (p === `/repos/acme/api/compare/${baseTip}...${head}`) return { status: 200, body: { status: "diverged", merge_base_commit: { sha: mergeBase } } };
    if (p === "/repos/acme/api/pulls/7/files") return { status: 200, body: [
      { filename: "src/index.ts", status: "modified" },
      { filename: "migrations/029_people_excluded.sql", status: "renamed", previous_filename: "migrations/028_people_excluded.sql" },
    ] };
    if (p === `/repos/acme/api/compare/${mergeBase}...${baseTip}`) {
      if (baseAncestry === "gone") return { status: 404, body: { message: "Not Found" } };
      return { status: 200, body: {
        merge_base_commit: { sha: baseAncestry === "rewritten" ? "9".repeat(40) : mergeBase },
        files: baseCompare === "small" ? [
          { filename: "src/pages/setup.test.tsx", status: "modified" },
          { filename: "migrations/028_ask_auto_resolved.sql", status: "renamed", previous_filename: "migrations/028_old.sql" },
        ] : Array.from({ length: 300 }, (_, i) => ({ filename: `src/file-${i}.ts`, status: "modified" })),
      } };
    }
    if (p === `/repos/acme/api/compare/${sinceHead}...${head}`) {
      if (headCompare === "gone") return { status: 404, body: { message: "Not Found" } };
      return headCompare === "renamed"
        ? { status: 200, body: { status: "ahead", merge_base_commit: { sha: sinceHead }, files: [
            { filename: "migrations/029_people_excluded.sql", status: "renamed", previous_filename: "migrations/028_people_excluded.sql" },
            { filename: "src/other.ts", status: "modified" },
          ] } }
        : { status: 200, body: { status: "diverged", merge_base_commit: { sha: mergeBase }, files: [] } };
    }
    return { status: 404, body: { message: "Not Found" } };
  };
  const plain = z.object({ kind: z.literal("ok"), result: z.record(z.string(), z.unknown()) }).parse(await w.call("pr_changes", { repo: "acme/api", number: 7 })).result;
  expect(plain).toMatchObject({
    base: baseTip, head, merge_base: mergeBase, cut: false,
    files: [
      { path: "src/index.ts", status: "modified" },
      { path: "migrations/029_people_excluded.sql", status: "renamed", previous_filename: "migrations/028_people_excluded.sql" },
    ],
  });
  expect(plain).not.toHaveProperty("base_changed");
  expect(plain).not.toHaveProperty("head_renamed");
  expect(await w.call("pr_changes", { repo: "acme/api", number: 7, since_base: mergeBase, since_head: sinceHead })).toMatchObject({
    kind: "ok",
    result: {
      base_changed: ["src/pages/setup.test.tsx", "migrations/028_ask_auto_resolved.sql", "migrations/028_old.sql"],
      base_removed: ["migrations/028_old.sql"],
      head_renamed: [{ from: "migrations/028_people_excluded.sql", to: "migrations/029_people_excluded.sql" }],
    },
  });
  // A base already at its tip, and a head already at the captured head, have nothing to report.
  expect(await w.call("pr_changes", { repo: "acme/api", number: 7, since_base: baseTip, since_head: head })).toMatchObject({ kind: "ok", result: { base_changed: [], base_removed: [], head_renamed: [] } });
  // A head rebased or amended since the capture cannot be compared directly: renames are unknown, never assumed absent.
  headCompare = "rebased";
  expect(await w.call("pr_changes", { repo: "acme/api", number: 7, since_head: sinceHead })).toMatchObject({ kind: "ok", result: { head_renamed: null } });
  headCompare = "gone";
  expect(await w.call("pr_changes", { repo: "acme/api", number: 7, since_head: sinceHead })).toMatchObject({ kind: "ok", result: { head_renamed: null } });
  // A base force-pushed or retargeted since the capture is no direct changes-since comparison: its paths are not trusted.
  baseAncestry = "rewritten";
  expect(await w.call("pr_changes", { repo: "acme/api", number: 7, since_base: mergeBase })).toMatchObject({ kind: "ok", result: { base_unverified: true, base_changed: [], base_removed: [] } });
  baseAncestry = "gone";
  expect(await w.call("pr_changes", { repo: "acme/api", number: 7, since_base: mergeBase })).toMatchObject({ kind: "ok", result: { base_unverified: true, base_changed: [], base_removed: [] } });
  baseAncestry = "ok";
  // A base comparison that reaches GitHub's 300-file cap is marked incomplete rather than read as complete.
  baseCompare = "capped";
  const capped = z.object({ kind: z.literal("ok"), result: z.object({ base_cut: z.boolean(), base_changed: z.array(z.string()), cut: z.boolean() }).loose() }).parse(await w.call("pr_changes", { repo: "acme/api", number: 7, since_base: mergeBase }));
  expect(capped.result).toMatchObject({ base_cut: true, cut: false });
  expect(capped.result.base_changed).toHaveLength(300);
}, 60_000);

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
}, 60_000);
