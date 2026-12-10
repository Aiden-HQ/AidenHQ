import { z, type HostApi, type Page } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { sourceOp } from "../src/source-op.ts";
import { githubSource } from "../src/source.ts";
import { config, fakeGithub, pr, scopeDriver } from "./fake-github.ts";
import { REPO, STEPS, at } from "./scenario.ts";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const SHA2 = "d".repeat(40);

function setup(repo = "o/r", queued: string[] = []) {
  const gh = fakeGithub();
  const clock = { now: T0 };
  const source = githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: [repo], queued }) });
  const scope = scopeDriver(source, `feed:${repo}`);
  return { gh, clock, source, scope, repo };
}
const events = (p: Page) => p.items.flatMap((i) => i.events ?? []);
const kinds = (p: Page) => events(p).map((e) => e.kind);

test("the first read of a repo is a baseline: snapshots and a resync, nothing announced", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  const p = await s.scope.pass();
  expect(kinds(p)).toEqual(["github.resync"]);
  s.clock.now += 60_000;
  // A new PR the second read finds is announced.
  s.gh.quietRepo(s.repo, { pulls: [pr(1), pr(2, { head: SHA2 })] });
  s.gh.head(s.repo, SHA2, 2);
  expect(kinds(await s.scope.pass())).toEqual(["pull_request.opened"]);
});

test("a 304 replays the cached page with the cursor kept", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  const kept = s.scope.cursor();
  s.clock.now += 60_000;
  s.gh.conditional.length = 0;
  const again = await s.scope.pass();
  expect(again.items).toEqual([]);
  // The list was asked for conditionally, answered 304, and its cached items still stand in the state.
  expect(s.gh.conditional).toContain(`/repos/${s.repo}/pulls?state=open`);
  expect(s.scope.cursor()).toEqual(kept);
  const cached = JSON.stringify(s.scope.state()["feed"]);
  expect(cached).toContain('"n":1');
  // The cached page is what the next real change is diffed against: the PR moves to a new head.
  s.clock.now += 60_000;
  s.gh.quietRepo(s.repo, { pulls: [pr(1, { head: SHA2 })] });
  s.gh.head(s.repo, SHA2, 1);
  const moved = events(await s.scope.pass());
  expect(moved.map((e) => e.kind)).toEqual(["pull_request.synchronize"]);
  expect(moved[0]?.data).toMatchObject({ before: "b".repeat(40), head: SHA2 });
});

test("an idle pass leaves the saved feed state as it was; its clocks move once every five minutes", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  // Past the heads' young age, the pass that settles them is the last one to change the state.
  s.clock.now += 11 * 60_000;
  await s.scope.pass();
  const settled = JSON.stringify(s.scope.state()["feed"]);
  for (let i = 0; i < 9; i++) {
    s.clock.now += 30_000;
    expect(events(await s.scope.pass())).toEqual([]);
    expect(JSON.stringify(s.scope.state()["feed"])).toBe(settled);
  }
  s.clock.now += 60_000;
  await s.scope.pass();
  expect(JSON.stringify(s.scope.state()["feed"])).not.toBe(settled);
});

test("a transition across a 304 is detected once", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  // The PR is merged, but the open list still answers 304 (its ETag stale): the issue events and the PR endpoint say so.
  s.clock.now += 60_000;
  const closedAt = new Date(s.clock.now - 5_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  s.gh.set(`/repos/${s.repo}/issues/events`, [{ id: 9, event: "closed", created_at: closedAt, actor: { login: "dev" }, issue: { number: 1, pull_request: {}, html_url: "https://github.com/o/r/pull/1" } }]);
  s.gh.set(`/repos/${s.repo}/pulls/1`, { ...pr(1), state: "closed", merged_at: closedAt, closed_at: closedAt, merge_commit_sha: "e".repeat(40), created_at: "2026-12-01T00:00:00Z" });
  s.gh.conditional.length = 0;
  const second = events(await s.scope.pass());
  expect(s.gh.conditional).toContain(`/repos/${s.repo}/pulls?state=open`);
  expect(second.filter((e) => e.kind === "pull_request.closed")).toEqual([expect.objectContaining({ id: `${s.repo}#1:merged:${"e".repeat(40)}`, data: expect.objectContaining({ merged: true }) })]);
  // The list now shows the PR gone: the diff finds the close it already announced.
  s.clock.now += 60_000;
  s.gh.set(`/repos/${s.repo}/pulls?state=open`, []);
  expect(kinds(await s.scope.pass())).toEqual([]);
  s.clock.now += 60_000;
  expect(kinds(await s.scope.pass())).toEqual([]);
});

test("one close stamped twice is one event", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  s.clock.now += 60_000;
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  // GitHub stamps the PR's closed_at, then the issue event a second later: within the five seconds' slack, one close.
  const prClosed = stamp(s.clock.now - 10_000);
  const eventAt = stamp(s.clock.now - 9_000);
  s.gh.quietRepo(s.repo, { pulls: [] });
  s.gh.set(`/repos/${s.repo}/pulls/1`, { ...pr(1), state: "closed", merged_at: null, closed_at: prClosed });
  s.gh.set(`/repos/${s.repo}/issues/events`, [{ id: 7, event: "closed", created_at: eventAt, actor: { login: "dev" }, issue: { number: 1, pull_request: {}, html_url: "https://github.com/o/r/pull/1" } }]);
  const closes = events(await s.scope.pass()).filter((e) => e.kind === "pull_request.closed");
  expect(closes).toHaveLength(1);
  expect(closes[0]?.id).toBe(`${s.repo}#1:closed:${prClosed}`);
});

test("the feed's events match the legacy feed's on three reads of one repo", async () => {
  const s = setup(REPO);
  const golden: { id: string }[][] = JSON.parse(readFileSync(new URL("./tapes/feed.legacy.json", import.meta.url), "utf8"));
  // The id of an inferred transition names its counter's generation, which differs per state: only its counter is compared.
  const norm = (e: object) => JSON.parse(JSON.stringify(e).replace(/:[0-9a-z]{6,8}\.(\d+)"/g, ':GEN.$1"'));
  for (const [i, step] of STEPS.entries()) {
    s.clock.now = at(i);
    step(s.gh);
    const got = events(await s.scope.pass()).map((e) => ({ ...e }));
    // Beyond legacy, the first read's resync names the PRs open at the baseline (none of them announced as opened).
    const resync = got.find((e) => e.kind === "github.resync");
    if (resync) {
      expect(resync.data).toEqual({ open: expect.arrayContaining([expect.objectContaining({ number: expect.any(Number), author: expect.any(String), draft: expect.any(Boolean) })]) });
      delete resync.data;
    }
    // Beyond legacy, an edit says what changed (title or base).
    for (const e of got) if (e.kind === "pull_request.edited" && e.data) delete e.data.changed, delete e.data.base_ref_before;
    // Beyond legacy, a push lists the commits the branch's move brought (a commit wait ends on any of them).
    const push = got.find((e) => e.kind === "push");
    if (push?.data) {
      expect(push.data.commits).toEqual(["c".repeat(40), "e".repeat(40)]);
      delete push.data.commits;
    }
    expect(got.map(norm)).toEqual((golden[i] ?? []).map(norm));
  }
});

test("a feed read is timed by the kernel's now, not the worker's clock, so a replay names its events as the recording did", async () => {
  const gh = fakeGithub();
  gh.quietRepo("o/r", { pulls: [pr(1)] });
  gh.head("o/r", "b".repeat(40), 1);
  gh.head("o/r", "a".repeat(40), 0);
  const ctx = { http: { fetch: gh.http }, host: async (op: string) => (op === "app.identity" ? null : { github_repos: { value: ["o/r"], rev: 0 } }) } as unknown as HostApi;
  const now = "2026-12-01T12:00:00.000Z";
  const r = z.object({ page: z.object({ items: z.array(z.object({ at: z.string() })), state: z.object({ set: z.object({ feed: z.object({ gen: z.string() }) }) }) }) }).parse(await sourceOp("github.fetch", { account: "a", scope: "feed:o/r", from: { token: "" }, mode: "live", state: {}, now }, ctx));
  expect(r.page.state.set.feed.gen).toBe(Date.parse(now).toString(36));
  expect(r.page.items.map((i) => i.at)).toEqual([now]);
});

// Approval carry-forward's feed events: a review dismissal, a retarget, and the merge queue's group commits.
const review = (id: number, state: string, commit: string, who = "maya") => ({ id, state, commit_id: commit, submitted_at: "2026-12-01T12:00:30Z", user: { login: who }, html_url: `https://github.com/o/r/pull/1#pullrequestreview-${id}` });

test("a review dismissed with a push is announced once, and a retarget is its own event beside a retitle", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1, { reviews: [review(5, "APPROVED", "b".repeat(40))] });
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  // The review is dismissed in the same pass that sees a new head: the head's own reviews are dropped, the repo's record is not.
  s.clock.now += 60_000;
  s.gh.quietRepo(s.repo, { pulls: [pr(1, { head: SHA2 })] });
  s.gh.head(s.repo, SHA2, 1, { reviews: [review(5, "DISMISSED", "b".repeat(40))] });
  const first = events(await s.scope.pass());
  expect(first.filter((e) => e.kind === "pull_request_review.dismissed")).toEqual([expect.objectContaining({ id: "review_dismissed:5", data: { number: 1, review_id: 5, reviewer: "maya", head: SHA2 } })]);
  s.clock.now += 60_000;
  expect(kinds(await s.scope.pass())).toEqual([]);
  // Retargeted and retitled together: two events, the base change naming where it came from.
  s.clock.now += 60_000;
  const moved = { ...pr(1, { head: SHA2, title: "new title" }), base: { sha: "c".repeat(40), ref: "release" } };
  s.gh.quietRepo(s.repo, { pulls: [moved] });
  const edits = events(await s.scope.pass()).filter((e) => e.kind === "pull_request.edited");
  expect(edits.map((e) => e.data)).toEqual([expect.objectContaining({ changed: "title" }), expect.objectContaining({ changed: "base", base_ref_before: "main", base_ref: "release" })]);
});

test("merge queue: a group commit is announced once with every entry up to it, a rebuild closes the old one, and a long queue is read whole", async () => {
  const s = setup("o/r", ["o/r"]);
  s.gh.quietRepo(s.repo, { pulls: [] });
  s.gh.head(s.repo, "a".repeat(40), 0);
  const entry = (i: number) => ({ position: i, headCommit: { oid: i.toString(16).padStart(40, "0") }, pullRequest: { number: 100 + i, headRefOid: (i + 1000).toString(16).padStart(40, "0") } });
  let entries = Array.from({ length: 130 }, (_, i) => entry(i + 1));
  s.gh.gql("merge_queue", (v) => {
    const from = v.after ? Number(v.after) : 0;
    const nodes = entries.slice(from, from + 100);
    return { data: { repository: { mergeQueue: { entries: { pageInfo: { hasNextPage: from + 100 < entries.length, endCursor: String(from + 100) }, nodes } } } } };
  });
  const baseline = events(await s.scope.pass()).filter((e) => e.kind.startsWith("merge_group"));
  expect(baseline).toHaveLength(130);
  expect(baseline[129]).toMatchObject({ id: `merge_group:${"82".padStart(40, "0")}`, data: { base_ref: "main" } });
  expect((baseline[129]?.data as { prs: unknown[] }).prs).toHaveLength(130);
  // Nothing new: nothing said. A rebuild (new commits for the same PRs) closes the old commits and announces the new.
  s.clock.now += 30_000;
  expect(events(await s.scope.pass()).filter((e) => e.kind.startsWith("merge_group"))).toEqual([]);
  entries = [{ ...entry(1), headCommit: { oid: "f".repeat(40) } }];
  s.clock.now += 30_000;
  const rebuilt = events(await s.scope.pass()).filter((e) => e.kind.startsWith("merge_group"));
  expect(rebuilt.filter((e) => e.kind === "merge_group.checks_requested").map((e) => e.id)).toEqual([`merge_group:${"f".repeat(40)}`]);
  expect(rebuilt.filter((e) => e.kind === "merge_group.closed")).toHaveLength(130);
});

test("the feed also reads the repos approval-carry enabled, so the module receives their events", async () => {
  const settings: Record<string, unknown> = { github_repos: ["o/r"], approval_carry: { repos: { "o/enabled": { enabled: true, mode: "observe" }, "o/off": { enabled: false } } } };
  const ctx = { http: { fetch: fakeGithub().http }, host: async (fn: string, a: { keys: string[] }) => (fn === "codehost.deploy_branches" ? [] : Object.fromEntries(a.keys.map((k) => [k, { value: settings[k] ?? [], rev: 0 }]))) } as unknown as HostApi;
  const scopes = z.array(z.object({ scope: z.string(), requiredBy: z.array(z.string()).optional() })).parse(await sourceOp("github.scopes", { account: "a" }, ctx));
  expect(scopes.map((s) => s.scope).sort()).toEqual(["feed:o/enabled", "feed:o/r"]);
  expect(scopes.every((s) => s.requiredBy?.includes("approval-carry"))).toBe(true);
  // The chief of staff's github_wait ends on the feed, so the feed runs while it is on.
  expect(scopes.every((s) => s.requiredBy?.includes("chief-of-staff"))).toBe(true);
});

test("with no github_repos, the feed reads the repos code review, Ship and the Maintainer list and the product repo, as legacy watched them", async () => {
  // A migrated install: its features carry their repo lists, github_repos is unset. A setting whose module is not installed is
  // refused to the github module and reads as nothing.
  const settings: Record<string, unknown> = {
    github_product_repo: "Acme/Product",
    maintainer_repos: { repos: ["acme/maintained", { repo: "Acme/Product", triage: "new" }] },
    code_review: { repos: [{ repo: "Acme/Reviewed", by_tier: {} }] },
    ship: { defaults: "full", repos: { "Acme/Shipped": { preset: "full" } } },
  };
  const ctx = {
    http: { fetch: fakeGithub().http },
    host: async (fn: string, a: { keys: string[] }) => {
      if (fn === "codehost.deploy_branches") return [];
      if (a.keys.includes("approval_carry")) throw new Error("module github reads only its own settings, not approval_carry");
      return Object.fromEntries(a.keys.map((k) => [k, { value: settings[k] ?? (k.startsWith("github_") ? [] : undefined), rev: 0 }]));
    },
  } as unknown as HostApi;
  const scopes = z.array(z.object({ scope: z.string() })).parse(await sourceOp("github.scopes", { account: "a" }, ctx));
  expect(scopes.map((s) => s.scope).sort()).toEqual(["feed:acme/maintained", "feed:acme/product", "feed:acme/reviewed", "feed:acme/shipped"]);
});

test("a change of approval-carry's settings for a repo is announced as a resync, once, so the module judges its open PRs again", async () => {
  const gh = fakeGithub();
  const clock = { now: T0 };
  let key: string | null = null;
  const source = githubSource({ http: gh.http, now: () => clock.now, config: { ...config({ repos: ["o/r"] }), queued: async () => (key === null ? {} : { "o/r": key }) } });
  const scope = scopeDriver(source, "feed:o/r");
  gh.quietRepo("o/r", { pulls: [pr(1)] });
  gh.head("o/r", "b".repeat(40), 1);
  gh.head("o/r", "a".repeat(40), 0);
  gh.gql("merge_queue", () => ({ data: { repository: { mergeQueue: null } } }));
  await scope.pass();
  const resyncs = async () => kinds(await scope.pass()).filter((k) => k === "github.resync");
  clock.now += 30_000;
  expect(await resyncs()).toEqual([]);
  // Switched on in observe, then to enforce: each is one resync; unchanged, none; switched off, none.
  key = "observe:m";
  clock.now += 30_000;
  expect(await resyncs()).toEqual(["github.resync"]);
  clock.now += 30_000;
  expect(await resyncs()).toEqual([]);
  key = "enforce:m";
  clock.now += 30_000;
  expect(await resyncs()).toEqual(["github.resync"]);
  key = null;
  clock.now += 30_000;
  expect(await resyncs()).toEqual([]);
});

test("a push lists every commit the move brought, page by page", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { branchSha: "a".repeat(40) });
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  s.clock.now += 60_000;
  s.gh.quietRepo(s.repo, { branchSha: "b".repeat(40) });
  s.gh.head(s.repo, "b".repeat(40), 0);
  const all = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(40, "0"));
  s.gh.serve(`/repos/${s.repo}/compare/${"a".repeat(40)}...${"b".repeat(40)}`, (u) => {
    const page = Number(u.searchParams.get("page") ?? 1);
    return { total_commits: all.length, commits: all.slice((page - 1) * 100, page * 100).map((sha) => ({ sha })) };
  });
  const push = events(await s.scope.pass()).find((e) => e.kind === "push");
  expect(push?.data?.commits).toEqual(all);
});

test("a PR opened by the install's own App is the agent's (never an outsider), by the App's identity and not its name", async () => {
  const app = { ...pr(1, { user: "acme-fleet[bot]" }), author_association: "NONE" };
  const other = { ...pr(2, { user: "other-app[bot]", head: SHA2 }), author_association: "NONE" };
  const kindsOf = async (appLogin?: () => Promise<string | undefined>) => {
    const gh = fakeGithub();
    const clock = { now: T0 };
    const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: ["o/r"] }), ...(appLogin ? { appLogin } : {}) }), "feed:o/r");
    gh.quietRepo("o/r");
    gh.head("o/r", "a".repeat(40), 0);
    await scope.pass();
    clock.now += 60_000;
    gh.quietRepo("o/r", { pulls: [app, other] });
    gh.head("o/r", app.head.sha, 1);
    gh.head("o/r", SHA2, 2);
    // Neither bot has a role on the repo: only the own App is told apart, by its identity.
    for (const bot of ["acme-fleet%5Bbot%5D", "other-app%5Bbot%5D"]) gh.set(`/repos/o/r/collaborators/${bot}/permission`, { permission: "none" });
    return Object.fromEntries(events(await scope.pass()).filter((e) => e.kind === "pull_request.opened").map((e) => [(e.data as { number: number }).number, (e.data as { author_kind: string }).author_kind]));
  };
  expect(await kindsOf(async () => "Acme-Fleet[bot]")).toEqual({ 1: "agent", 2: "outside" });
  expect(await kindsOf(async () => undefined)).toEqual({ 1: "outside", 2: "outside" });
  // An identity that can't be read is no reason to refuse a PR: its bot reads as an outsider until the next pass.
  const human = { ...pr(3, { user: "acme-fleet[bot]" }), author_association: "NONE" };
  const gh = fakeGithub();
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => T0, config: config({ repos: ["o/r"] }), appLogin: () => Promise.reject(new Error("GitHub 500")) }), "feed:o/r");
  gh.quietRepo("o/r", { pulls: [human] });
  gh.set("/repos/o/r/collaborators/acme-fleet%5Bbot%5D/permission", { permission: "none" });
  gh.head("o/r", human.head.sha, 3);
  gh.head("o/r", "a".repeat(40), 0);
  expect((await scope.pass()).items.length).toBe(1);
});

test("a comment carries the App bot's mark only on the install's own login", async () => {
  const gh = fakeGithub();
  const clock = { now: T0 };
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: ["o/r"] }), appLogin: async () => "Acme-Fleet[bot]" }), "feed:o/r");
  gh.quietRepo("o/r");
  gh.head("o/r", "a".repeat(40), 0);
  await scope.pass();
  clock.now += 60_000;
  const created_at = new Date(clock.now).toISOString();
  const said = (id: number, login: string) => ({ id, user: { login }, author_association: "NONE", body: "aiden review", created_at, html_url: `https://github.com/o/r/pull/1#issuecomment-${id}`, issue_url: "https://api.github.com/repos/o/r/issues/1" });
  gh.set("/repos/o/r/issues/comments?sort=created&direction=desc", [said(30, "acme-fleet[bot]"), said(31, "other-app[bot]")]);
  gh.set("/repos/o/r/pulls/comments?sort=created&direction=desc", [{ ...said(32, "acme-fleet[bot]"), pull_request_url: "https://api.github.com/repos/o/r/pulls/1", in_reply_to_id: 30 }]);
  // Neither bot has a role on the repo: only the App's own login is the fleet's, by its identity and not its name.
  for (const bot of ["acme-fleet%5Bbot%5D", "other-app%5Bbot%5D"]) gh.set(`/repos/o/r/collaborators/${bot}/permission`, { permission: "none" });
  const got = events(await scope.pass());
  const marks = got.filter((e) => e.kind === "issue_comment.created").map((e) => [e.author, (e.data as { app_bot?: boolean }).app_bot === true]);
  expect(Object.fromEntries(marks)).toEqual({ "acme-fleet[bot]": true, "other-app[bot]": false });
  expect((got.find((e) => e.kind === "pull_request_review_comment.created")?.data as { app_bot?: boolean }).app_bot).toBe(true);
});

test("a bot's comment waits for a pass that can read the App's identity", async () => {
  const gh = fakeGithub();
  const clock = { now: T0 };
  let login: () => Promise<string | undefined> = () => Promise.reject(new Error("GitHub 500"));
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: ["o/r"] }), appLogin: () => login() }), "feed:o/r");
  gh.quietRepo("o/r");
  gh.head("o/r", "a".repeat(40), 0);
  await scope.pass();
  clock.now += 60_000;
  gh.set("/repos/o/r/issues/comments?sort=created&direction=desc", [{ id: 40, user: { login: "acme-fleet[bot]" }, author_association: "NONE", body: "aiden review", created_at: new Date(clock.now).toISOString(), html_url: "https://github.com/o/r/pull/1#issuecomment-40", issue_url: "https://api.github.com/repos/o/r/issues/1" }]);
  gh.set("/repos/o/r/collaborators/acme-fleet%5Bbot%5D/permission", { permission: "none" });
  // GitHub won't say which login the App is: the comment is not sent, unmarked, to be read again rather than lost.
  expect(events(await scope.pass()).filter((e) => e.kind === "issue_comment.created")).toEqual([]);
  login = async () => "Acme-Fleet[bot]";
  clock.now += 60_000;
  const said = events(await scope.pass()).filter((e) => e.kind === "issue_comment.created");
  expect(said.map((e) => e.data)).toEqual([expect.objectContaining({ app_bot: true })]);
  // Once it is sent, a later pass says nothing again.
  clock.now += 60_000;
  expect(events(await scope.pass()).filter((e) => e.kind === "issue_comment.created")).toEqual([]);
});

test("a bot's comment stays in the window through a long identity outage", async () => {
  const gh = fakeGithub();
  const clock = { now: T0 };
  let login: () => Promise<string | undefined> = () => Promise.reject(new Error("GitHub 500"));
  let comments: { created_at: string }[] = [];
  gh.serve("/repos/o/r/issues/comments", (u) => {
    const page = Number(u.searchParams.get("page") ?? 1);
    return comments.slice((page - 1) * 100, page * 100);
  });
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: ["o/r"] }), appLogin: () => login() }), "feed:o/r");
  gh.quietRepo("o/r");
  gh.head("o/r", "a".repeat(40), 0);
  await scope.pass();
  const said = (id: number, when: number, who: string) => ({ id, user: { login: who }, author_association: "MEMBER", body: "aiden review", created_at: new Date(when).toISOString(), html_url: `https://github.com/o/r/pull/1#issuecomment-${id}`, issue_url: "https://api.github.com/repos/o/r/issues/1" });
  const bots = async () => events(await scope.pass()).filter((e) => e.kind === "issue_comment.created" && e.author === "acme-fleet[bot]");
  gh.set("/repos/o/r/collaborators/acme-fleet%5Bbot%5D/permission", { permission: "none" });
  // Two bot comments arrive before a pass: the older one must stay the pass's deferred floor, not be replaced by the newer.
  comments = [said(60, T0 + 60_000, "acme-fleet[bot]"), said(61, T0 + 60_500, "acme-fleet[bot]")];
  clock.now = T0 + 61_000;
  expect(await bots()).toEqual([]);
  // Two hours on, 100 newer comments fill page one while GitHub still won't name the App.
  clock.now = T0 + 3 * 3600_000;
  comments = [said(60, T0 + 60_000, "acme-fleet[bot]"), said(61, T0 + 60_500, "acme-fleet[bot]"), ...Array.from({ length: 100 }, (_, i) => said(100 + i, T0 + 61_000 + i * 1_000, "dev"))].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  expect(await bots()).toEqual([]);
  // The App is readable again: the list is read back to the oldest unjudged comment on page two, and both are sent.
  login = async () => "Acme-Fleet[bot]";
  clock.now += 60_000;
  expect((await bots()).map((e) => e.data)).toEqual([expect.objectContaining({ app_bot: true }), expect.objectContaining({ app_bot: true })]);
});

test("an App PR re-judged from outside to agent at the same head is announced once as an author edit", async () => {
  const app = { ...pr(1, { user: "acme-fleet[bot]" }), author_association: "NONE" };
  const gh = fakeGithub();
  const clock = { now: T0 };
  let login: string | undefined;
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: ["o/r"] }), appLogin: async () => login }), "feed:o/r");
  gh.quietRepo("o/r");
  gh.head("o/r", "a".repeat(40), 0);
  await scope.pass();
  // The PR opens with no App identity read yet: it stores as an outsider.
  clock.now += 60_000;
  gh.quietRepo("o/r", { pulls: [app] });
  gh.head("o/r", app.head.sha, 1);
  gh.set("/repos/o/r/collaborators/acme-fleet%5Bbot%5D/permission", { permission: "none" });
  const opened = events(await scope.pass()).find((e) => e.kind === "pull_request.opened");
  expect(opened?.data).toMatchObject({ author_kind: "outside" });
  // The App's identity arrives with the head unchanged: the re-judgement is its own edit, naming what it was.
  clock.now += 60_000;
  login = "Acme-Fleet[bot]";
  const edits = events(await scope.pass()).filter((e) => e.kind === "pull_request.edited");
  expect(edits).toHaveLength(1);
  expect(edits[0]?.data).toMatchObject({ changed: "author", author_kind: "agent", author_kind_before: "outside" });
  // The same identity next pass has nothing new to say.
  clock.now += 60_000;
  expect(events(await scope.pass()).filter((e) => e.kind === "pull_request.edited")).toEqual([]);
});
