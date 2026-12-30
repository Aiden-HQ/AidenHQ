import { afterEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AttemptId } from "../../src/kinds/index.ts";
import { codeHostFor, type CodeHost } from "../../src/sandbox/index.ts";

import { createTask } from "../../src/work/index.ts";
import { grant } from "../grant.ts";
import { boxRig, closeLive, engineer, git, pushed, run, runCleanup, said, tip, type Box } from "./code-push-kit.ts";

// The code connection's writes through the write record, on real Postgres and real git, the remotes local bare repos (the
// local arm needs no token). A publish is an Engineer's run's `code.publish`: its computer uploaded the branch (a bundle the
// kernel stages per run and branch) and its box calls the tool while its attempt waits on it. A proposal is an agent's call.

afterEach(async () => {
  await closeLive();
  await runCleanup();
});


// The refusal names which it is: the repo's setting says no, or the repo is in no Maintainer entry at all.
for (const [off, listed, refused] of [[false, false, "security_prs_off"], [true, false, "security_prs_off"], [false, undefined, "repo_not_maintained"]] as const)
test(`security work publishes only where security fixes open PRs${off ? ", also while the module that declared the rule is off" : ""}${listed === undefined ? ", and an unlisted repo is told apart" : ""}`, async () => {
  const r = await boxRig({ securityPrs: (repo) => (repo === "local/instance" ? true : listed), ...(off ? { holders: [] } : {}) });
  const sec = await r.x.agent("security-watch");
  // The rule as the security module declared it when it last loaded; off, no loaded module names it and its grant is retracted.
  if (off) await r.x.db.owner.pool.query("insert into core.publish_scopes (workspace_id, module, holder_tool) values ($1, 'security', 'security.finding_verdict')", [r.x.ws]);
  await r.x.tx((x) => grant(x, sec, "security", "finding_verdict"));
  if (off) await r.x.db.owner.pool.query("delete from core.grants where workspace_id = $1 and agent_id = $2", [r.x.ws, sec]);
  const p = await engineer(r);
  // A child of a task the security agent created: security work, whoever does it.
  const parent = await r.x.tx((x) => createTask(x, { title: "finding", assignee: { agent: p.agent }, by: { kind: "agent", agent: sec, attempt: AttemptId.parse("a-1") }, authority: "owner" }));
  await r.x.db.owner.tx((t) => t.query("update core.tasks set parent_id = $1 where id = $2", [parent, p.task]));
  await p.upload({ branch: `agent/${p.number}/fix` });
  await p.push({ name: "p1", branch: `agent/${p.number}/fix` });
  expect(said(p.got.get("p1"))).toBe(refused);
  expect(p.got.get("p1")?.text).toContain(listed === undefined ? "not one of the Maintainer's repositories" : "\"Security fixes open PRs\" is off");
  expect(p.got.get("p1")?.text).toContain("Report the verified finding to the owner privately instead, with no branch or PR");
  expect(p.got.get("p1")?.text).not.toContain("github_product_issue");
  expect(await tip(r, `agent/${p.number}/fix`)).toBeNull();
}, 60_000);

// The local code host serves only local/*: point the product repo at a bare repo here so the push reaches the security rule.
const aliasRepo = (local: CodeHost, from: string, to: string): CodeHost => {
  const at = (repo: string) => (repo.toLowerCase() === from.toLowerCase() ? to : repo);
  return {
    ...local,
    defaultBranch: (repo) => local.defaultBranch(at(repo)),
    token: (repo, access) => local.token(at(repo), access),
    remote: (repo) => local.remote(at(repo)),
    as: (repo, access, o) => local.as(at(repo), access, o),
    reachable: (repo, o) => local.reachable(at(repo), o),
    openPulls: (repo, branch) => local.openPulls(at(repo), branch),
    visibility: (repo) => local.visibility(at(repo)),
  };
};

test("security work on the product repo names the upstream route, keeping branches and PRs refused", async () => {
  const product = "Aiden-HQ/AidenHQ";
  // maintainer_repos empty: the product repo is unlisted and its org is not an agents org; the agents org is local.
  const r = await boxRig({
    productRepo: product,
    agentsOrgs: ["local"],
    codeHost: (local) => {
      const alias = aliasRepo(local, product, "local/demo");
      return codeHostFor({ local: alias, github: alias });
    },
  });
  const sec = await r.x.agent("security-watch");
  await r.x.tx((x) => grant(x, sec, "security", "finding_verdict"));
  const p = await engineer(r);
  const parent = await r.x.tx((x) => createTask(x, { title: "finding", assignee: { agent: p.agent }, by: { kind: "agent", agent: sec, attempt: AttemptId.parse("a-1") }, authority: "owner" }));
  await r.x.db.owner.tx((t) => t.query("update core.tasks set parent_id = $1 where id = $2", [parent, p.task]));
  const branch = `agent/${p.number}/fix`;
  await p.upload({ repo: product, branch });
  await p.push({ name: "p1", repo: product, branch });
  expect(said(p.got.get("p1"))).toBe("repo_not_maintained");
  const text = p.got.get("p1")?.text ?? "";
  expect(text).toContain(`Security fix PRs are off for ${product}`);
  expect(text).toContain("not one of the Maintainer's repositories");
  expect(text).toContain("Hand a published advisory upstream instead, with no branch or PR");
  expect(text).toContain("github_product_issue");
  expect(text).toContain("github_issue_comment");
  expect(text).toContain("report an unpatched vulnerability in the product's own code, or a non-public or exploit-sensitive detail, privately to the owner (SECURITY.md)");
  expect(text).toContain("without github_product_issue or github_issue_comment, leave `assignee` out of `task_create` so one task goes to the owner's board to hand the finding upstream");
  expect(text).not.toContain("owner privately");
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

// What the reviewer is shown and what the push does when the branch's history involves the default branch. `history` builds the
// remote's state before the upload: files on `main`, a branch on the remote (`remote`, from the base or from `main`), and the
// head that merged `main` into that branch and dropped files (`merged`).
type Files = Record<string, string>;
async function history(r: Box, h: { main?: Files; remote?: { ref: string; files: Files; fromMain?: true }; merged?: { drop: string[] }; after?: Files }) {
  const repo = join(r.remotes, "demo.git");
  const commit = async (files: Files, msg: string) => {
    for (const [f, text] of Object.entries(files)) {
      await mkdir(dirname(join(r.work, f)), { recursive: true });
      await Bun.write(join(r.work, f), text);
    }
    await git(r.work, "add", "-A");
    await git(r.work, "commit", "-q", "-m", msg);
  };
  if (h.main) {
    await git(r.work, "checkout", "-q", "-B", "main", r.base);
    await commit(h.main, "main");
    await git(r.work, "push", "-q", repo, "main:refs/heads/main");
  }
  let from = r.base;
  if (h.remote) {
    await git(r.work, "checkout", "-q", "-B", "topic", h.remote.fromMain ? "main" : r.base);
    await commit(h.remote.files, "remote branch");
    from = await git(r.work, "rev-parse", "HEAD");
    await git(r.work, "push", "-q", repo, `${from}:refs/heads/${h.remote.ref}`);
  }
  if (h.merged) {
    await git(r.work, "checkout", "-q", "-B", "topic", from);
    await git(r.work, "merge", "-q", "--no-ff", "main", "-m", "merge main");
    if (h.merged.drop.length) {
      await git(r.work, "rm", "-q", ...h.merged.drop);
      await git(r.work, "commit", "-q", "-m", "drop");
    }
    from = await git(r.work, "rev-parse", "HEAD");
    // The upload's base is reachable from a remote ref, as a computer's clone fetched it.
    await git(r.work, "push", "-q", repo, "HEAD:refs/heads/merge-tmp");
  }
  if (h.after) {
    await git(r.work, "checkout", "-q", "main");
    await commit(h.after, "main advances");
    await git(r.work, "push", "-q", repo, "main:refs/heads/main");
  }
  return from;
}

const CI = ".github/workflows/ci.yml";
const NEW_CI = ".github/workflows/lint.yml";
const DEPENDABOT = ".github/dependabot.yml";
const BIG = "x".repeat(160_000) + "\n";
const reviewDiffs: { title: string; review: "approve" | "reject"; main?: Files; remote?: { ref: "branch" | "topic"; files: Files; fromMain?: true }; merged?: string[]; after?: Files; mergeMain?: true; upload: Files; calls: { name: string; tool: string }[]; first: string; reviews?: string[]; tip: "head" | "from" | "set" | null; contains: string[]; excludes?: string[] }[] = [
  // A topic branch on the remote already changes a workflow; the upload starts there and adds an unrelated file.
  { title: "a push is classified and reviewed against the default branch, with its diff", review: "reject", remote: { ref: "topic", files: { [CI]: "on: push\n" } }, upload: { NOTES: "x\n" }, calls: [{ name: "a", tool: "publish" }, { name: "b", tool: "publish_reviewed" }], first: "needs_review", reviews: ["publish_reviewed"], tip: null, contains: [CI] },
  // The PR branch changes a workflow (tier 1) and is on the remote; the default branch then gains a file far past the review's size.
  { title: "merging a large default branch into a small PR branch publishes: only what the push adds counts", review: "approve", main: { BIG: "x".repeat(400_000) + "\n" }, remote: { ref: "branch", files: { [CI]: "on: push\n" } }, mergeMain: true, upload: { NOTES: "x\n", [NEW_CI]: "on: push\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "set", contains: ["NOTES", NEW_CI], excludes: ["BIG", CI] },
  // The remote branch already changes a workflow; the upload puts it back as the default branch has it.
  { title: "a change to the branch's own tip is reviewed even when it matches the default branch", review: "approve", main: { [CI]: "on: push\n" }, remote: { ref: "branch", files: { [CI]: "on: [push, pull_request]\n" }, fromMain: true }, upload: { [CI]: "on: push\n" }, calls: [{ name: "a", tool: "publish" }, { name: "b", tool: "publish_reviewed" }], first: "needs_review", reviews: ["publish_reviewed"], tip: "head", contains: [CI] },
  // A pre-existing branch diff past DIFF_MAX does not block a small reviewed fix on top.
  { title: "a pre-existing branch diff over the review cap does not block a small reviewed fix", review: "approve", remote: { ref: "branch", files: { "go.sum": BIG } }, upload: { NOTES: "x\n", [NEW_CI]: "on: push\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: ["NOTES", NEW_CI], excludes: ["go.sum"] },
  // The review cap still applies to what the push itself adds.
  { title: "a reviewed push whose own change is over the review cap is refused", review: "approve", remote: { ref: "branch", files: { "go.sum": "old\n" } }, upload: { [NEW_CI]: "on: push\n", "big.patch": BIG }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "too_large_to_review", tip: "from", contains: [] },
  // NUL-separated paths keep leading whitespace through the path filters.
  { title: "a changed path with leading whitespace stays in the reviewed diff", review: "approve", remote: { ref: "branch", files: { "shifted.txt": "x\n" } }, upload: { [NEW_CI]: "on: push\n", " lead.txt": "x\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: [NEW_CI, " lead.txt"], excludes: ["shifted.txt"] },
  // Pre-existing workflow changes on the branch do not route a push that adds only code through review.
  { title: "a pre-existing workflow change on the branch does not review a push that adds only code", review: "reject", remote: { ref: "branch", files: { "go.sum": BIG, [CI]: "on: push\n" } }, upload: { NOTES: "x\n" }, calls: [{ name: "a", tool: "publish" }], first: "ok", reviews: [], tip: "head", contains: [] },
  // A merge that brings only the default branch's workflow change adds no path this push changed on its own.
  { title: "a push that only merges a workflow change from the default branch adds nothing to review", review: "reject", main: { [NEW_CI]: "on: push\n" }, remote: { ref: "branch", files: { [CI]: "on: push\n" } }, mergeMain: true, upload: {}, calls: [{ name: "a", tool: "publish" }], first: "ok", reviews: [], tip: "head", contains: [] },
  // A stale branch that adds a workflow matching the default branch without merging it still needs review.
  { title: "a stale branch adding a workflow that matches the default branch is still reviewed", review: "approve", main: { [NEW_CI]: "on: push\n" }, remote: { ref: "branch", files: { "go.sum": "old\n" } }, upload: { [NEW_CI]: "on: push\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: [NEW_CI], excludes: ["go.sum"] },
  // The default branch advances after the commit the push merged: only the merged default's own change is upstream.
  { title: "a default branch that advances after a merge does not carry upstream paths into review", review: "reject", main: { [NEW_CI]: "on: push\n" }, remote: { ref: "branch", files: { "go.sum": "old\n" } }, merged: [], after: { [NEW_CI]: "on: [push, pull_request]\n" }, upload: { NOTES: "x\n" }, calls: [{ name: "a", tool: "publish" }], first: "ok", reviews: [], tip: "head", contains: [] },
  // A push that merged an older default and itself makes the same change as a later default tip keeps it reviewed.
  { title: "a push's own change matching a later default tip after a merge stays reviewed", review: "approve", main: { [NEW_CI]: "on: push\n" }, remote: { ref: "branch", files: { "go.sum": "old\n" } }, merged: [], after: { [NEW_CI]: "on: [push, pull_request]\n" }, upload: { [NEW_CI]: "on: [push, pull_request]\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: [NEW_CI], excludes: ["go.sum"] },
  // The branch's own tip has a .github file the default branch does not: deleting it is this push's change to review, however far the
  // default branch has advanced (more than a reviewed diff may carry).
  { title: "a reviewed push that merged a far-advanced default branch keeps its own changes", review: "approve", main: Object.fromEntries(Array.from({ length: 220 }, (_, i) => [`docs/upstream-${i}.txt`, `${"x".repeat(1024)}\n`])), remote: { ref: "branch", files: { [DEPENDABOT]: "version: 2\n" } }, merged: [DEPENDABOT], upload: { [CI]: "on: push\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: ["dependabot.yml", CI], excludes: ["upstream-0.txt"] },
  // The branch's own tip has a workflow the default branch does not, and a file it later loses.
  { title: "a branch path the push drops is still reviewed when it merged the default branch", review: "approve", main: { UPSTREAM: "x\n" }, remote: { ref: "branch", files: { [CI]: "on: workflow_dispatch\n", [DEPENDABOT]: "version: 2\n" } }, merged: [DEPENDABOT], upload: { VERSION: "v1\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: ["dependabot.yml", "VERSION"], excludes: ["UPSTREAM", CI] },
];
test.each(reviewDiffs)("$title", async (row) => {
  const r = await boxRig({ review: row.review });
  const p = await engineer(r);
  const branch = `agent/${p.number}/diffs`;
  const from = await history(r, { ...(row.main ? { main: row.main } : {}), ...(row.remote ? { remote: { ...row.remote, ref: row.remote.ref === "topic" ? "topic" : branch } } : {}), ...(row.merged ? { merged: { drop: row.merged } } : {}), ...(row.after ? { after: row.after } : {}) });
  const head = await p.upload({ branch, from, ...(row.mergeMain ? { merge: "main" } : {}), files: row.upload });
  await p.push(...row.calls.map((c) => ({ name: c.name, tool: c.tool, branch })));
  expect(said(p.got.get("a"))).toBe(row.first);
  if (row.reviews) expect(r.reviews).toEqual(row.reviews);
  if (row.contains.length) {
    const seen = r.reviewed[0] as { reviewed: boolean; diff: string };
    expect(seen.reviewed).toBe(true);
    for (const f of row.contains) expect(seen.diff).toContain(f);
    for (const f of row.excludes ?? []) expect(seen.diff).not.toContain(f);
  }
  const tipped = await tip(r, branch);
  if (row.tip === null) expect(tipped).toBeNull();
  else if (row.tip === "set") expect(tipped).not.toBeNull();
  else expect(tipped).toBe(row.tip === "head" ? head : from);
}, 60_000);

test("a push that changes a path which is not valid UTF-8 is refused", async () => {
  const r = await boxRig({ review: "approve" });
  const p = await engineer(r);
  const branch = `agent/${p.number}/bad-path`;
  const from = await history(r, { remote: { ref: branch, files: { "go.sum": "old\n" } } });
  const name = Buffer.concat([Buffer.from("bad-"), Buffer.from([0xff]), Buffer.from(".yml")]);
  await p.upload({ branch, from, files: {}, raw: [{ dir: ".github/workflows", name, text: "on: push\n" }] });
  await p.push({ name: "a", tool: "publish_reviewed", branch });
  expect(said(p.got.get("a"))).toBe("push_unavailable");
  expect(p.got.get("a")?.text).toContain("not valid UTF-8");
  expect(await tip(r, branch)).toBe(from);
}, 60_000);

test("a repo taken out of scope is never pushed", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const branch = `agent/${p.number}/gone`;
  await p.upload({ branch });
  r.unlisted.add("local/demo");
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("repo_out_of_scope");
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

test("a PR opened while the push waits in the queue stops it", async () => {
  // Prepare and execute see no PR; the last look inside the push queue sees one opened meanwhile.
  let n = 0;
  const r = await boxRig({ facts: { facts: async () => (++n >= 3 ? { ship: { number: 9, generation: 0, expected: "", branch: "x" } } : {}) } });
  const p = await engineer(r);
  const branch = `agent/${p.number}/late-pr`;
  await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(p.got.get("p1")?.text).toContain("no longer allowed");
  expect(n).toBe(3);
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

test("a reviewed push with a binary file is refused, and an unreviewed one lands it", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  await p.upload({ branch: `agent/${p.number}/bin-ci`, files: { ".github/workflows/ci.yml": "on: push\n", "logo.png": "\u0000\u0001png" } });
  const head = await p.upload({ branch: `agent/${p.number}/bin`, files: { "logo.png": "\u0000\u0001png" } });
  await p.push({ name: "a", tool: "publish_reviewed", branch: `agent/${p.number}/bin-ci` }, { name: "b", branch: `agent/${p.number}/bin` });
  expect(said(p.got.get("a"))).toBe("binary_in_review");
  expect(said(p.got.get("b"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/bin`)).toBe(head);
}, 60_000);
