import { z, type HostApi, type HttpRequest, type HttpResponse, type Page } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { reposAt } from "../../../src/settings/index.ts";
import { client } from "../src/api.ts";
import { Rates } from "../src/rate.ts";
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
// The edges of a page (what each test below pins); the level snapshot each pass may end with is pinned on its own.
const all = (p: Page) => p.items.flatMap((i) => i.events ?? []);
const events = (p: Page) => all(p).filter((e) => e.kind !== "github.pr_state");
const levels = (p: Page) => all(p).filter((e) => e.kind === "github.pr_state");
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

test("a pull request's reopen is no issue event: only an issue's is `issues.reopened`", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  s.clock.now += 60_000;
  const at = new Date(s.clock.now - 5_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  s.gh.set(`/repos/${s.repo}/issues/events`, [
    { id: 20, event: "reopened", created_at: at, actor: { login: "dev" }, issue: { number: 1, pull_request: {}, html_url: "https://github.com/o/r/pull/1" } },
    { id: 21, event: "reopened", created_at: at, actor: { login: "dev" }, issue: { number: 2, html_url: "https://github.com/o/r/issues/2" } },
  ]);
  const reopened = events(await s.scope.pass()).filter((e) => e.kind === "issues.reopened");
  expect(reopened).toEqual([expect.objectContaining({ data: expect.objectContaining({ number: 2 }) })]);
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

test("a pull request closed and reopened between polls says both, in order, and a close a few seconds before a later merge is its own close", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  s.clock.now += 60_000;
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const issue = { number: 1, pull_request: {}, html_url: "https://github.com/o/r/pull/1" };
  const [c1, r1] = [stamp(s.clock.now - 30_000), stamp(s.clock.now - 20_000)];
  // The PR is open in the list again: only the issue events (newest first) know it closed and reopened.
  s.gh.set(`/repos/${s.repo}/pulls/1`, { ...pr(1), state: "open" });
  s.gh.set(`/repos/${s.repo}/issues/events`, [
    { id: 32, event: "reopened", created_at: r1, actor: { login: "dev" }, issue },
    { id: 31, event: "closed", created_at: c1, actor: { login: "dev" }, issue },
  ]);
  const both = events(await s.scope.pass()).filter((e) => e.kind.startsWith("pull_request.c") || e.kind === "pull_request.reopened");
  expect(both.map((e) => e.kind)).toEqual(["pull_request.closed", "pull_request.reopened"]);
  // A reopen the diff announced itself (the list showed the PR gone, then back) is not announced again by its event.
  s.clock.now += 60_000;
  expect(events(await s.scope.pass()).filter((e) => e.kind === "pull_request.reopened")).toEqual([]);
  // Closed, reopened, then merged 4 seconds after the first close: two closes, the earlier one never the merge; the reopen is not announced for a PR that has left that state.
  s.clock.now += 60_000;
  const base = s.clock.now;
  const [a, b, c] = [stamp(base - 40_000), stamp(base - 38_000), stamp(base - 36_000)];
  s.gh.quietRepo(s.repo, { pulls: [] });
  s.gh.set(`/repos/${s.repo}/pulls/1`, { ...pr(1), state: "closed", merged_at: c, merge_commit_sha: "f".repeat(40), closed_at: c });
  s.gh.set(`/repos/${s.repo}/issues/events`, [
    { id: 35, event: "closed", created_at: c, actor: { login: "dev" }, issue },
    { id: 34, event: "reopened", created_at: b, actor: { login: "dev" }, issue },
    { id: 33, event: "closed", created_at: a, actor: { login: "dev" }, issue },
  ]);
  const later = events(await s.scope.pass()).filter((e) => e.kind.startsWith("pull_request.c") || e.kind === "pull_request.reopened");
  // In order: the earlier close, then the merge as the PR's last word.
  expect(later.map((e) => e.id)).toEqual([`${s.repo}#1:closed:${a}`, `${s.repo}#1:merged:${"f".repeat(40)}`]);
  expect(later.find((e) => e.id.includes(":closed:"))?.data).toMatchObject({ merged: false });
});

test("a close the open list showed and a reopen the events show after it are said in that order, and the PR ends open", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  s.clock.now += 60_000;
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const issue = { number: 1, pull_request: {}, html_url: "https://github.com/o/r/pull/1" };
  // The list is read without the PR; the PR is open again by the time its events are read.
  s.gh.quietRepo(s.repo, { pulls: [] });
  let reads = 0;
  s.gh.serve(`/repos/${s.repo}/pulls/1`, () => ({ ...pr(1), state: ++reads === 1 ? "closed" : "open", merged_at: null, closed_at: stamp(s.clock.now - 20_000) }));
  s.gh.set(`/repos/${s.repo}/issues/events`, [{ id: 42, event: "reopened", created_at: stamp(s.clock.now - 10_000), actor: { login: "dev" }, issue }]);
  const said = events(await s.scope.pass()).filter((e) => e.kind.startsWith("pull_request.c") || e.kind === "pull_request.reopened").map((e) => e.kind);
  expect(said).toEqual(["pull_request.closed", "pull_request.reopened"]);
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
    // Not in the golden events: the first read's resync names the PRs open at the baseline (none of them announced as opened).
    const resync = got.find((e) => e.kind === "github.resync");
    if (resync) {
      expect(resync.data).toEqual({ open: expect.arrayContaining([expect.objectContaining({ number: expect.any(Number), author: expect.any(String), draft: expect.any(Boolean) })]) });
      delete resync.data;
    }
    // Not in the golden events: an edit says what changed (title or base).
    for (const e of got) if (e.kind === "pull_request.edited" && e.data) delete e.data.changed, delete e.data.base_ref_before;
    // Not in the golden events: a push lists the commits the branch's move brought (a commit wait ends on any of them).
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

// The feeds a connection's settings name, through the module's own source op (what to watch comes from settings.read; a setting
// whose module is not installed is refused to this one and reads as nothing).
type Scope = { scope: string; requiredBy?: string[] | undefined };
const FEED_REPOS = { github_product_repo: "", maintainer_repos: "/repos", code_review: "/repos", ship: "/repos" };
async function scopesOf(settings: Record<string, unknown>, o: { refuse?: string; gh?: ReturnType<typeof fakeGithub> } = {}): Promise<Scope[]> {
  const ctx = {
    http: { fetch: (o.gh ?? fakeGithub()).http },
    host: async (fn: string, a: { keys: string[] }) => {
      if (fn === "codehost.deploy_branches") return [];
      // What the host answers: the repos each consumer's setting lists, where its manifest's `feed_repos` points.
      if (fn === "settings.feed_repos") return [...new Set(Object.entries(FEED_REPOS).flatMap(([key, at]) => reposAt(settings[key], at)))];
      if (o.refuse && a.keys.includes(o.refuse)) throw new Error(`module github reads only its own settings, not ${o.refuse}`);
      return Object.fromEntries(a.keys.map((k) => [k, { value: settings[k] ?? (k === "github_fleet_org" ? "" : k.startsWith("github_") || k === "ship_fleet" ? [] : undefined), rev: 0 }]));
    },
  } as unknown as HostApi;
  return z.array(z.object({ scope: z.string(), requiredBy: z.array(z.string()).optional() })).parse(await sourceOp("github.scopes", { account: "a" }, ctx));
}
const feeds = (scopes: Scope[]) => scopes.map((s) => s.scope).filter((s) => s.startsWith("feed:")).sort();

test("the feed also reads the repos approval-carry enabled, so the module receives their events", async () => {
  const scopes = await scopesOf({ github_repos: ["o/r"], approval_carry: { repos: { "o/enabled": { enabled: true, mode: "observe" }, "o/off": { enabled: false } } } });
  expect(feeds(scopes)).toEqual(["feed:o/enabled", "feed:o/r"]);
  // Any consumer's `feeds` runs the feed: no module is named.
  expect(scopes.every((s) => s.requiredBy?.join() === "@feeds")).toBe(true);
});

test("with no github_repos, the feed reads the repos the consumers list and the product repo, as legacy watched them", async () => {
  // A migrated install: its features carry their repo lists, github_repos is unset.
  const scopes = await scopesOf(
    {
      github_product_repo: "Acme/Product",
      maintainer_repos: { repos: ["acme/maintained", { repo: "Acme/Product", triage: "new" }] },
      code_review: { repos: [{ repo: "Acme/Reviewed", by_tier: {} }] },
      ship: { defaults: "full", repos: { "Acme/Shipped": { preset: "full" } } },
    },
    { refuse: "approval_carry" },
  );
  expect(feeds(scopes)).toEqual(["feed:acme/maintained", "feed:acme/product", "feed:acme/reviewed", "feed:acme/shipped"]);
});

test("Ship's fleet entries are watched: an exact repo, and every live repo of an `org/*`; a `*/…` entry names nobody", async () => {
  const gh = fakeGithub();
  gh.set("/users/fleet", { type: "Organization" });
  gh.set("/orgs/fleet/repos?type=all", [{ full_name: "fleet/one" }, { full_name: "fleet/fork", fork: true }]);
  const settings = { github_repos: ["o/r"], ship_fleet: ["Acme/Exact", "fleet/*", "*/anything"] };
  expect(feeds(await scopesOf(settings, { gh }))).toEqual(["feed:acme/exact", "feed:fleet/one", "feed:o/r"]);
  // A refused read (a Ship install older than its `read_by`) is exactly what `one()` expects: the other feeds stay.
  expect(feeds(await scopesOf(settings, { gh, refuse: "ship_fleet" }))).toEqual(["feed:o/r"]);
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

test("a bot whose App identity can't be read is never the owner's, however much it may write: its PR and issue wait for a pass that can tell", async () => {
  const gh = fakeGithub();
  const clock = { now: T0 };
  const login = { fail: true };
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: ["o/r"] }), appLogin: async () => (login.fail ? Promise.reject(new Error("GitHub 500")) : "Acme-Fleet[bot]") }), "feed:o/r");
  gh.quietRepo("o/r");
  gh.head("o/r", "a".repeat(40), 0);
  await scope.pass();
  // The App can write to the repo, so membership alone would call its text the owner's.
  const bots = { ...pr(1, { user: "acme-fleet[bot]" }), author_association: "MEMBER" };
  gh.set("/repos/o/r/collaborators/acme-fleet%5Bbot%5D/permission", { permission: "write" });
  clock.now += 60_000;
  gh.quietRepo("o/r", { pulls: [bots] });
  gh.head("o/r", bots.head.sha, 1);
  gh.set("/repos/o/r/issues?state=all&sort=created&direction=desc", [{ id: 99, node_id: "I_kw20", number: 20, title: "Bug", body: "It broke.", user: { login: "acme-fleet[bot]" }, author_association: "MEMBER", created_at: "2026-12-01T12:00:30Z", html_url: "https://github.com/o/r/issues/20", labels: [], state: "open" }]);
  const page = await scope.pass();
  expect(events(page)).toEqual([]);
  // Still tracked meanwhile: its head's checks name it, and the level snapshot lists it.
  expect((levels(page)[0]?.data?.prs as { number: number }[]).map((x) => x.number)).toEqual([1]);
  login.fail = false;
  clock.now += 60_000;
  expect(events(await scope.pass()).map((e) => [e.kind, e.data?.author_kind])).toEqual([["pull_request.opened", "agent"], ["issues.opened", "agent"]]);
});

test("a PR open at the baseline whose App identity can't be read is in the resync, and its author is corrected by an edit, never a new opening", async () => {
  const gh = fakeGithub();
  const clock = { now: T0 };
  const login = { fail: true };
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: ["o/r"] }), appLogin: async () => (login.fail ? Promise.reject(new Error("GitHub 500")) : "Acme-Fleet[bot]") }), "feed:o/r");
  const bots = { ...pr(1, { user: "acme-fleet[bot]" }), author_association: "MEMBER" };
  gh.set("/repos/o/r/collaborators/acme-fleet%5Bbot%5D/permission", { permission: "write" });
  gh.quietRepo("o/r", { pulls: [bots] });
  gh.head("o/r", bots.head.sha, 1);
  gh.head("o/r", "a".repeat(40), 0);
  const resync = all(await scope.pass()).find((e) => e.kind === "github.resync");
  expect((resync?.data?.open as { number: number; author_kind: string }[]).map((x) => [x.number, x.author_kind])).toEqual([[1, "outside"]]);
  login.fail = false;
  clock.now += 60_000;
  expect(events(await scope.pass()).map((e) => [e.kind, e.data?.author_kind])).toEqual([["pull_request.edited", "agent"]]);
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

// The level snapshot (`github.pr_state`, the factory contract): every open PR as the pass read it, last in its pass.
test("a snapshot ends the baseline, each pass whose open PRs changed and, at least, every 15 minutes; a pending check never re-emits", async () => {
  const s = setup();
  const H1 = "b".repeat(40);
  s.gh.quietRepo(s.repo, { pulls: [{ ...pr(1), labels: [{ name: "ship" }, { name: "area:core" }] }] });
  s.gh.head(s.repo, H1, 1, { runs: [{ id: 1, name: "ci", status: "in_progress", conclusion: null, check_suite: { id: 1 } }], statuses: [{ id: 1, context: "aidenhq/review", state: "pending", created_at: "2026-12-01T11:00:00Z" }], reviews: [{ id: 9, state: "APPROVED", commit_id: H1, submitted_at: "2026-12-01T11:00:00Z", user: { login: "maya" } }] });
  s.gh.head(s.repo, "a".repeat(40), 0);
  const base = await s.scope.pass();
  expect(all(base).map((e) => e.kind)).toEqual(["github.resync", "github.pr_state"]);
  const [first] = levels(base);
  expect(first?.data).toMatchObject({ v: 1, reason: "baseline", default_branch: "main", default_tip: "a".repeat(40), prs: [{ number: 1, head: H1, base_ref: "main", draft: false, fork: false, author: "dev", author_kind: "owner", labels: ["area:core", "ship"], reviews: expect.stringMatching(/^[0-9a-f]{16}$/), checks: { state: "pending", failed: [] }, statuses: { "aidenhq/review": "pending" } }] });
  // Nothing changed (the check still runs): nothing again within 15 minutes.
  s.clock.now += 60_000;
  expect(levels(await s.scope.pass())).toEqual([]);
  // The check fails: the snapshot changed, after the pass's own edge.
  s.clock.now += 60_000;
  s.gh.head(s.repo, H1, 1, { runs: [{ id: 1, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 1 } }], statuses: [{ id: 1, context: "aidenhq/review", state: "pending", created_at: "2026-12-01T11:00:00Z" }], reviews: [{ id: 9, state: "APPROVED", commit_id: H1, submitted_at: "2026-12-01T11:00:00Z", user: { login: "maya" } }] });
  const failed = await s.scope.pass();
  expect(all(failed).map((e) => e.kind)).toEqual(["check_run.completed", "github.pr_state"]);
  expect(levels(failed)[0]?.data).toMatchObject({ reason: "change", prs: [{ checks: { state: "failure", failed: ["ci"] } }] });
  // Idle: only the heartbeat, with the same fingerprint, at the first five-minute clock tick at least 15 minutes after the
  // last one (an idle pass between ticks writes nothing).
  s.clock.now += 14 * 60_000;
  expect(levels(await s.scope.pass())).toEqual([]);
  s.clock.now += 60_000;
  expect(levels(await s.scope.pass())).toEqual([]);
  s.clock.now += 5 * 60_000;
  const beat = levels(await s.scope.pass());
  expect(beat.map((e) => e.data?.reason)).toEqual(["heartbeat"]);
  expect(beat[0]?.data?.fingerprint).toBe(levels(failed)[0]?.data?.fingerprint);
  // A closed PR leaves it (absent = not open).
  s.clock.now += 60_000;
  s.gh.quietRepo(s.repo, { pulls: [] });
  s.gh.set(`/repos/${s.repo}/pulls/1`, { state: "closed", closed_at: "2026-12-01T12:20:00Z", head: { sha: H1 } });
  const gone = await s.scope.pass();
  expect(all(gone).map((e) => e.kind)).toEqual(["pull_request.closed", "github.pr_state"]);
  expect(levels(gone)[0]?.data?.prs).toEqual([]);
});

test("a loss (a burst past the scan's pages) asks every reader to judge the repo again, once per episode", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  // Every page full of fresh issue events (the fake serves the same 100 on each page): the scan stops at its 10 pages.
  const burst = (from: number) => s.gh.set(`/repos/${s.repo}/issues/events`, Array.from({ length: 100 }, (_, i) => ({ id: from + i, event: "subscribed", created_at: new Date(s.clock.now).toISOString(), actor: { login: "x" }, issue: { number: 1 } })));
  s.clock.now += 60_000;
  burst(1000);
  const lost = await s.scope.pass();
  expect(all(lost).map((e) => e.kind)).toEqual(["github.resync", "github.pr_state"]);
  expect(levels(lost)[0]?.data?.reason).toBe("loss");
  expect(lost.lost).toBeDefined();
  // The same burst on the next pass is the same episode: nothing more.
  s.clock.now += 30_000;
  burst(2000);
  const again = await s.scope.pass();
  expect(kinds(again)).toEqual([]);
  expect(again.lost).toBeUndefined();
  // A clean pass ends it; the next burst is a new loss.
  s.clock.now += 3 * 3600_000;
  s.gh.set(`/repos/${s.repo}/issues/events`, []);
  await s.scope.pass();
  s.clock.now += 30_000;
  burst(3000);
  expect(kinds(await s.scope.pass())).toEqual(["github.resync"]);
});

test("an author judged outside on a failed permission read is judged again, not kept for the PR's life", async () => {
  const s = setup();
  const ext = { ...pr(1, { user: "newdev" }), author_association: "NONE" };
  s.gh.quietRepo(s.repo, { pulls: [] });
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  let down = true;
  s.gh.failures.push((req) => (down && req.url.includes("/collaborators/newdev/permission") ? { status: 502, headers: {}, body: "{}" } : undefined));
  s.gh.set(`/repos/${s.repo}/collaborators/newdev/permission`, { permission: "write" });
  s.gh.quietRepo(s.repo, { pulls: [ext] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.clock.now += 60_000;
  const opened = events(await s.scope.pass());
  expect(opened.map((e) => [e.kind, e.data?.author_kind])).toEqual([["pull_request.opened", "outside"]]);
  // GitHub answers again; the failed read is asked again after 5 minutes, and the change is announced.
  down = false;
  s.clock.now += 60_000;
  expect(kinds(await s.scope.pass())).toEqual([]);
  s.clock.now += 5 * 60_000;
  const rejudged = await s.scope.pass();
  expect(events(rejudged).map((e) => [e.kind, e.data?.changed, e.data?.author_kind])).toEqual([["pull_request.edited", "author", "owner"]]);
  expect(levels(rejudged)[0]?.data?.prs).toEqual([expect.objectContaining({ number: 1, author_kind: "owner" })]);
  // Judged on a good answer, it is kept.
  s.clock.now += 60_000;
  expect(kinds(await s.scope.pass())).toEqual([]);
});

test("a 403 or 404 on a permission read is asked again hourly (the sign-in may later see collaborators), an outage after 5 minutes", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [] });
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  let reads = 0;
  let refused = true;
  s.gh.failures.push((req) => (req.url.includes("/collaborators/drive-by/permission") ? (reads++, refused ? { status: 403, headers: {}, body: "{}" } : undefined) : undefined));
  s.gh.set(`/repos/${s.repo}/collaborators/drive-by/permission`, { permission: "write" });
  s.gh.quietRepo(s.repo, { pulls: [{ ...pr(1, { user: "drive-by" }), author_association: "NONE" }] });
  s.gh.head(s.repo, "b".repeat(40), 1);
  s.clock.now += 60_000;
  expect(events(await s.scope.pass()).map((e) => e.data?.author_kind)).toEqual(["outside"]);
  for (let i = 0; i < 4; i++) {
    s.clock.now += 6 * 60_000;
    await s.scope.pass();
  }
  expect(reads).toBe(1);
  // Access restored: within the hour after it, the author is judged again.
  refused = false;
  s.clock.now += 40 * 60_000;
  expect(events(await s.scope.pass()).map((e) => [e.data?.changed, e.data?.author_kind])).toEqual([["author", "owner"]]);
});

// Authorship (owner, 2026-12-11): only the install's App is the agent; text anyone else wrote that carries an AidenHQ signature
// is outside, never the owner's, since nothing tells the fleet posting through the owner's sign-in from a copied signature.
const KERNEL_SIG = "\n\nSent by engineer from [AidenHQ](https://aidenhq.ai)";
const LEGACY_SIG = "\n\n🤖 Generated by Engineer with [AidenHQ](https://aidenhq.ai)";
// `receipts`: the kernel's write receipts as `writes.echo` reads them: a delivered write's target and text, and the texts still being sent.
function authorship(signature = "— {agent}, via AidenHQ") {
  const gh = fakeGithub();
  const clock = { now: T0 };
  const settings = { signature };
  const receipts = { delivered: new Map<string, string>(), sending: new Set<string>(), asked: 0 };
  const echo = async (target: string, text: string) => {
    receipts.asked++;
    return receipts.delivered.get(target) === text ? ("own" as const) : receipts.sending.has(text) ? ("pending" as const) : ("none" as const);
  };
  const scope = scopeDriver(githubSource({ http: gh.http, now: () => clock.now, config: { ...config({ repos: ["o/r"] }), signature: async () => settings.signature }, appLogin: async () => "Acme-Fleet[bot]", echo }), "feed:o/r");
  gh.set("/user", { login: "owner" });
  gh.set("/repos/o/r/collaborators/acme-fleet%5Bbot%5D/permission", { permission: "none" });
  return { gh, clock, scope, settings, receipts };
}
const kindsByNumber = (p: Page, kind: string) => Object.fromEntries(events(p).filter((e) => e.kind === kind).map((e) => [(e.data as { number: number }).number, (e.data as { author_kind: string }).author_kind]));

test("authorship: the App is agent, signed text by anyone else is outside, the owner's unsigned text is owner", async () => {
  const s = authorship();
  s.gh.quietRepo("o/r");
  s.gh.head("o/r", "a".repeat(40), 0);
  await s.scope.pass();
  const mine = (n: number, body: string) => ({ ...pr(n, { user: "owner", head: String(n).repeat(40) }), author_association: "OWNER", body });
  const pulls = [
    { ...pr(1, { user: "acme-fleet[bot]", head: "1".repeat(40) }), author_association: "NONE", body: `Fix.${KERNEL_SIG}` },
    mine(2, `Adds the export.${LEGACY_SIG}`),
    mine(3, `Adds the export.${KERNEL_SIG}`),
    mine(4, "Adds the export."),
    mine(5, `${"x".repeat(3000)}${KERNEL_SIG}`),
    mine(6, "Adds the export.\n\n— Engineer, via AidenHQ"),
    mine(7, `Adds the export.${KERNEL_SIG}\n\n<!-- marker -->`),
    mine(8, `Quoting it:\n\n> Sent by engineer from [AidenHQ](https://aidenhq.ai)\n\nmy own words`),
  ];
  s.clock.now += 60_000;
  s.gh.quietRepo("o/r", { pulls });
  for (const p of pulls) s.gh.head("o/r", p.head.sha, p.number);
  const comment = (id: number, user: string, association: string, body: string) => ({ id, issue_url: "https://api.github.com/repos/o/r/issues/4", html_url: `https://github.com/o/r/pull/4#issuecomment-${id}`, user: { login: user }, author_association: association, body, created_at: "2026-12-01T12:00:30Z" });
  s.gh.set("/repos/o/r/issues/comments?sort=created&direction=desc", [
    comment(10, "acme-fleet[bot]", "NONE", `Done.${KERNEL_SIG}`),
    // An echo of the fleet's own write through the owner's sign-in, with no receipt to match it to.
    comment(11, "owner", "OWNER", `Done.${KERNEL_SIG}`),
    comment(12, "owner", "OWNER", "/ship"),
    comment(13, "other-app[bot]", "NONE", `Done.${KERNEL_SIG}`),
  ]);
  s.gh.set("/repos/o/r/collaborators/other-app%5Bbot%5D/permission", { permission: "write" });
  s.gh.set("/repos/o/r/issues?state=all&sort=created&direction=desc", [{ id: 99, number: 20, title: "Bug", body: `It broke.${LEGACY_SIG}`, user: { login: "owner" }, author_association: "OWNER", created_at: "2026-12-01T12:00:30Z", html_url: "https://github.com/o/r/issues/20", labels: [], state: "open" }]);
  const p = await s.scope.pass();
  expect(kindsByNumber(p, "pull_request.opened")).toEqual({ 1: "agent", 2: "outside", 3: "outside", 4: "owner", 5: "outside", 6: "outside", 7: "outside", 8: "owner" });
  expect(Object.fromEntries(events(p).filter((e) => e.kind === "issue_comment.created").map((e) => [e.id, e.data?.author_kind]))).toEqual({ "comment:10": "agent", "comment:11": "outside", "comment:12": "owner", "comment:13": "outside" });
  expect(kindsByNumber(p, "issues.opened")).toEqual({ 20: "outside" });

  // Edits are judged again on the full body: a signature added to the owner's PR makes it outside; agent text someone edited
  // keeps its signature and stays outside; a signature taken out leaves the owner's text.
  s.clock.now += 60_000;
  s.gh.set("/repos/o/r/pulls?state=open", pulls.map((x) => (x.number === 4 ? { ...x, body: `Adds the export.${KERNEL_SIG}` } : x.number === 3 ? { ...x, body: `Adds the export, edited.${KERNEL_SIG}` } : x.number === 2 ? { ...x, body: "Adds the export." } : x)));
  const edits = events(await s.scope.pass()).filter((e) => e.kind === "pull_request.edited");
  expect(edits.map((e) => [e.data?.number, e.data?.changed, e.data?.author_kind, e.data?.author_kind_before])).toEqual([[2, "author", "owner", "outside"], [4, "author", "outside", "owner"]]);
});

test("authorship: a verdict stored before the rule (signed owner text judged owner) is judged again once after deploy", async () => {
  const s = authorship();
  const signed = { ...pr(1, { user: "owner" }), author_association: "OWNER", body: `${"x".repeat(3000)}${KERNEL_SIG}` };
  s.gh.quietRepo("o/r", { pulls: [signed] });
  s.gh.head("o/r", signed.head.sha, 1);
  s.gh.head("o/r", "a".repeat(40), 0);
  await s.scope.pass();
  // The state as the old rule left it: judged owner for sure, and nothing kept of the signature (the cached page included,
  // which GitHub answers 304).
  const feed = s.scope.state()["feed"] as { sigs?: string[]; prs: Record<string, Record<string, unknown>>; pages: Record<string, { items: Record<string, unknown>[] }> };
  delete feed.sigs;
  Object.assign(feed.prs["1"]!, { author_kind: "owner", kind_sure: true });
  delete feed.prs["1"]!["signed"];
  for (const [url, page] of Object.entries(feed.pages)) if (url.startsWith("/repos/o/r/pulls?state=open")) for (const item of page.items) delete item["signed"];
  s.clock.now += 60_000;
  const edits = events(await s.scope.pass()).filter((e) => e.kind === "pull_request.edited");
  expect(edits.map((e) => [e.data?.changed, e.data?.author_kind, e.data?.author_kind_before])).toEqual([["author", "outside", "owner"]]);
  s.clock.now += 60_000;
  expect(events(await s.scope.pass())).toEqual([]);
});

test("authorship: signed text is the agent's when a write receipt names its node with the same text, else outside", async () => {
  const s = authorship();
  s.gh.quietRepo("o/r");
  s.gh.head("o/r", "a".repeat(40), 0);
  await s.scope.pass();
  const fleet = (n: number, body: string) => ({ ...pr(n, { user: "owner", head: String(n).repeat(40) }), node_id: `PR_kw${n}`, author_association: "OWNER", body });
  const sent = `Adds the export.${KERNEL_SIG}`;
  const pulls = [fleet(1, sent), fleet(2, `Adds the export, edited.${KERNEL_SIG}`), fleet(3, sent), { ...fleet(4, sent), node_id: "MDExOlB1bGxSZXF1ZXN0NA==" }, fleet(5, `Adds the import.${KERNEL_SIG}`), fleet(6, "Adds the export."), { ...fleet(7, sent), user: { login: "dev" }, author_association: "MEMBER" }];
  // PR 1 is the fleet's write as sent; PR 2's was edited since; PR 3 carries text the fleet sent to another PR; PR 4's old-style
  // node id matches no write; PR 5's write is still being sent; PR 6 is the owner's own, unsigned; PR 7 was opened by someone
  // else and its text written by the fleet (a fix task's description): the receipt is about the text, not who opened it.
  for (const n of [1, 2, 4, 7]) s.receipts.delivered.set(n === 4 ? "MDExOlB1bGxSZXF1ZXN0NA==" : `PR_kw${n}`, sent);
  s.receipts.delivered.set("PR_kw9", sent);
  s.receipts.sending.add(`Adds the import.${KERNEL_SIG}`);
  const comment = (id: number, body: string) => ({ id, node_id: `IC_kw${id}`, issue_url: "https://api.github.com/repos/o/r/issues/6", html_url: `https://github.com/o/r/pull/6#issuecomment-${id}`, user: { login: "owner" }, author_association: "OWNER", body, created_at: "2026-12-01T12:00:30Z" });
  const reply = `Done.${KERNEL_SIG}`;
  s.receipts.delivered.set("IC_kw10", reply);
  s.receipts.sending.add(`On it.${KERNEL_SIG}`);
  const issue = { id: 99, node_id: "I_kw20", number: 20, title: "Bug", body: `It broke.${KERNEL_SIG}`, user: { login: "owner" }, author_association: "OWNER", created_at: "2026-12-01T12:00:30Z", html_url: "https://github.com/o/r/issues/20", labels: [], state: "open" };
  s.receipts.sending.add(issue.body);
  s.clock.now += 60_000;
  s.gh.quietRepo("o/r", { pulls });
  for (const p of pulls) s.gh.head("o/r", p.head.sha, p.number);
  // Comment 12 carries the text of comment 10's write, at another node.
  s.gh.set("/repos/o/r/issues/comments?sort=created&direction=desc", [comment(10, reply), comment(11, `On it.${KERNEL_SIG}`), comment(12, reply)]);
  s.gh.set("/repos/o/r/issues?state=all&sort=created&direction=desc", [issue]);
  const p = await s.scope.pass();
  // PR 5 is not announced until its receipt settles.
  expect(kindsByNumber(p, "pull_request.opened")).toEqual({ 1: "agent", 2: "outside", 3: "outside", 4: "outside", 6: "owner", 7: "outside" });
  // A comment or issue whose write is still being sent waits for a pass that can tell.
  expect(Object.fromEntries(events(p).filter((e) => e.kind === "issue_comment.created").map((e) => [e.id, e.data?.author_kind]))).toEqual({ "comment:10": "agent", "comment:12": "outside" });
  expect(kindsByNumber(p, "issues.opened")).toEqual({});

  // The writes still being sent are delivered: the PR, the comment and the issue are announced (GitHub's lists unchanged).
  for (const [target, text] of [["PR_kw5", `Adds the import.${KERNEL_SIG}`], ["IC_kw11", `On it.${KERNEL_SIG}`], ["I_kw20", issue.body]] as const) s.receipts.delivered.set(target, text);
  s.receipts.sending.clear();
  s.clock.now += 60_000;
  const q = await s.scope.pass();
  expect(events(q).map((e) => [e.kind, e.id.startsWith("o/r#") ? e.data?.number : e.id, e.data?.author_kind])).toEqual([
    ["pull_request.opened", 5, "agent"],
    ["issues.opened", 20, "agent"],
    ["issue_comment.created", "comment:11", "agent"],
  ]);

  // A settled receipt is not asked again while the text holds; an edit that keeps the signature is judged again on the new text.
  s.receipts.asked = 0;
  s.clock.now += 60_000;
  expect(events(await s.scope.pass())).toEqual([]);
  expect(s.receipts.asked).toBe(0);
  s.clock.now += 60_000;
  s.gh.set("/repos/o/r/pulls?state=open", pulls.map((x) => (x.number === 1 ? { ...x, body: `Adds the export, and more.${KERNEL_SIG}` } : x)));
  const edits = events(await s.scope.pass()).filter((e) => e.kind === "pull_request.edited");
  expect(edits.map((e) => [e.data?.number, e.data?.author_kind, e.data?.author_kind_before])).toEqual([[1, "outside", "agent"]]);
});

test("authorship: the sign-in's unsigned text is the agent's when a write receipt matches it (a repo listed in github_human_repos), else the owner's", async () => {
  const s = authorship();
  s.gh.quietRepo("o/r");
  s.gh.head("o/r", "a".repeat(40), 0);
  await s.scope.pass();
  const mine = (n: number, body: string) => ({ ...pr(n, { user: "owner", head: String(n).repeat(40) }), node_id: `PR_kw${n}`, author_association: "OWNER", body });
  const pulls = [mine(1, "Adds the export."), mine(2, "Adds the export."), mine(3, "Adds the import.")];
  // PR 1 is the fleet's write as sent through the owner's sign-in, unsigned; PR 2 the owner's own words; PR 3's write is still being sent.
  s.receipts.delivered.set("PR_kw1", "Adds the export.");
  s.receipts.sending.add("Adds the import.");
  s.clock.now += 60_000;
  s.gh.quietRepo("o/r", { pulls });
  for (const p of pulls) s.gh.head("o/r", p.head.sha, p.number);
  expect(kindsByNumber(await s.scope.pass(), "pull_request.opened")).toEqual({ 1: "agent", 2: "owner" });
});

test("authorship: a PR opened and closed unseen while its write is still being sent is announced once the receipt settles", async () => {
  const s = authorship();
  s.gh.quietRepo("o/r");
  s.gh.head("o/r", "a".repeat(40), 0);
  await s.scope.pass();
  const body = `Adds the export.${KERNEL_SIG}`;
  const gone = { ...pr(9, { user: "owner", created: "2026-12-01T12:00:20Z" }), node_id: "PR_kw9", author_association: "OWNER", body, state: "closed", closed_at: "2026-12-01T12:00:40Z", merged_at: null };
  s.gh.set("/repos/o/r/pulls/9", gone);
  s.gh.set("/repos/o/r/issues/events", [{ id: 77, event: "closed", created_at: "2026-12-01T12:00:40Z", actor: { login: "owner" }, issue: { number: 9, pull_request: {}, html_url: "https://github.com/o/r/pull/9" } }]);
  s.receipts.sending.add(body);
  s.clock.now += 60_000;
  expect(events(await s.scope.pass())).toEqual([]);
  s.receipts.sending.clear();
  s.receipts.delivered.set("PR_kw9", body);
  s.clock.now += 60_000;
  expect(events(await s.scope.pass()).map((e) => [e.kind, e.data?.author_kind])).toEqual([["pull_request.opened", "agent"], ["pull_request.closed", "agent"]]);
});

test("authorship: PRs kept before receipts were read are judged again once, so the fleet's open PRs read as its own", async () => {
  const s = authorship();
  const body = `Adds the export.${KERNEL_SIG}`;
  const mine = { ...pr(1, { user: "owner" }), node_id: "PR_kw1", author_association: "OWNER", body };
  s.gh.quietRepo("o/r", { pulls: [mine] });
  s.gh.head("o/r", mine.head.sha, 1);
  s.gh.head("o/r", "a".repeat(40), 0);
  await s.scope.pass();
  s.receipts.delivered.set("PR_kw1", body);
  // The state as the previous rule left it: judged outside for sure, nothing kept of the body's hash (the cached page included).
  const feed = s.scope.state()["feed"] as { prs: Record<string, Record<string, unknown>>; pages: Record<string, { items: Record<string, unknown>[] }> };
  Object.assign(feed.prs["1"]!, { author_kind: "outside", kind_sure: true });
  delete feed.prs["1"]!["sum"];
  delete feed.prs["1"]!["receipt"];
  for (const [url, page] of Object.entries(feed.pages)) if (url.startsWith("/repos/o/r/pulls?state=open")) for (const item of page.items) delete item["sum"];
  s.clock.now += 60_000;
  const edits = events(await s.scope.pass()).filter((e) => e.kind === "pull_request.edited");
  expect(edits.map((e) => [e.data?.changed, e.data?.author_kind, e.data?.author_kind_before])).toEqual([["author", "agent", "outside"]]);
  s.clock.now += 60_000;
  expect(events(await s.scope.pass())).toEqual([]);
});

test("authorship: a new signature template judges cached PRs again, quoted or over several lines", async () => {
  const s = authorship("> {agent}\n> via AidenHQ");
  const body = "Adds the export.\n\n— Engineer, for the owner";
  const quoted = { ...pr(2, { user: "owner", head: "2".repeat(40) }), author_association: "OWNER", body: "Fix.\n\n> Engineer\n> via AidenHQ" };
  const mine = { ...pr(1, { user: "owner" }), author_association: "OWNER", body };
  s.gh.quietRepo("o/r", { pulls: [mine, quoted] });
  s.gh.head("o/r", mine.head.sha, 1);
  s.gh.head("o/r", quoted.head.sha, 2);
  s.gh.head("o/r", "a".repeat(40), 0);
  const base = levels(await s.scope.pass())[0]?.data?.prs as { number: number; author_kind: string }[];
  expect(base.map((p) => [p.number, p.author_kind])).toEqual([[1, "owner"], [2, "outside"]]);
  // The owner sets a signature this PR's text already carries; GitHub answers 304 for the unchanged list.
  s.settings.signature = "— {agent}, for the owner";
  s.clock.now += 60_000;
  const edits = events(await s.scope.pass()).filter((e) => e.kind === "pull_request.edited");
  // PR 2's text, signed under the earlier template, stays signed.
  expect(edits.map((e) => [e.data?.number, e.data?.author_kind, e.data?.author_kind_before])).toEqual([[1, "outside", "owner"]]);
});

test("authorship: a template that is only the agent's name leaves no text the owner's", async () => {
  const s = authorship("{agent}");
  const mine = { ...pr(1, { user: "owner" }), author_association: "OWNER", body: "Adds the export.\n\nEngineer" };
  s.gh.quietRepo("o/r", { pulls: [mine] });
  s.gh.head("o/r", mine.head.sha, 1);
  s.gh.head("o/r", "a".repeat(40), 0);
  expect((levels(await s.scope.pass())[0]?.data?.prs as { author_kind: string }[])[0]?.author_kind).toBe("outside");
});

test("authorship: a template opening with the name skips quoted copies; CRLF bodies match a template over several lines", async () => {
  for (const [signature, body, kind] of [
    ["{agent} — AidenHQ", "Thanks!\n\n> Engineer — AidenHQ\n\nmy words", "owner"],
    ["{agent} — AidenHQ", "Done.\n\nEngineer — AidenHQ", "outside"],
    ["--\n{agent}, via AidenHQ", "Done.\r\n\r\n--\r\nEngineer, via AidenHQ\r\n", "outside"],
  ] as const) {
    const s = authorship(signature);
    const mine = { ...pr(1, { user: "owner" }), author_association: "OWNER", body };
    s.gh.quietRepo("o/r", { pulls: [mine] });
    s.gh.head("o/r", mine.head.sha, 1);
    s.gh.head("o/r", "a".repeat(40), 0);
    expect((levels(await s.scope.pass())[0]?.data?.prs as { author_kind: string }[])[0]?.author_kind).toBe(kind);
  }
});

test("text Postgres can't store (a NUL, half an emoji from a clip) is made storable, so the pass's other events commit with it", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [] });
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  const emoji = "😀";
  s.gh.set(`/repos/${s.repo}/issues/comments?sort=created&direction=desc`, [{ id: 7, user: { login: "dev" }, author_association: "MEMBER", body: `${"x".repeat(1999)}${emoji}\u0000tail`, created_at: new Date(s.clock.now).toISOString(), html_url: "https://github.com/o/r/issues/1#issuecomment-7", issue_url: "https://api.github.com/repos/o/r/issues/1" }]);
  s.clock.now += 60_000;
  const [said] = events(await s.scope.pass());
  expect(said?.kind).toBe("issue_comment.created");
  expect(said?.text?.endsWith("�")).toBe(true);
  expect(said?.text?.includes("\u0000")).toBe(false);
});

test("whether the feed watches one repo fails loudly when its org can't be listed (a wait never reads an outage as 'not watched')", async () => {
  const gh = fakeGithub();
  gh.failures.push((req) => (req.url.includes("/users/fleet") ? { status: 502, headers: {}, body: "{}" } : undefined));
  const cfg = { ...config({ repos: ["o/r"], fleet: "fleet" }) };
  const source = githubSource({ http: gh.http, now: () => T0, config: cfg });
  // The scopes pass carries on without the org's repos; the one-repo question throws.
  expect((await source.scopes("a")).map((x) => x.scope)).toEqual(["feed:o/r"]);
  const { watchedRepos } = await import("../src/source.ts");
  const { client } = await import("../src/api.ts");
  const { Rates } = await import("../src/rate.ts");
  const c = client({ http: gh.http, now: () => T0 }, new Rates(), "call");
  expect(await watchedRepos(c, cfg, undefined, "o/r")).toEqual(["o/r"]);
  await expect(watchedRepos(c, cfg, undefined, "fleet/x")).rejects.toThrow();
});

// Behaviours the feed and client must hold.
const HEAD = "b".repeat(40);
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
// The default branch's tip has its own check lists.
const tip = (s: ReturnType<typeof setup>) => s.gh.head(s.repo, "a".repeat(40), 0);

// A feed that jumps to the newest item never triages issues GitHub lists late.
test("an issue GitHub lists late is announced once", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo);
  tip(s);
  await s.scope.pass();
  s.clock.now += 60_000;
  expect(all(await s.scope.pass())).toEqual([]);
  // Created before the last pass, listed only now.
  s.clock.now += 60_000;
  const issue = { id: 90, number: 90, created_at: stamp(T0 + 30_000), user: { login: "rep" }, author_association: "NONE", title: "late", body: "", labels: [], state: "open", html_url: `https://github.com/${s.repo}/issues/90` };
  s.gh.set(`/repos/${s.repo}/issues?state=all&sort=created&direction=desc`, [issue]);
  s.gh.set(`/repos/${s.repo}/collaborators/rep/permission`, { permission: "read" });
  expect(all(await s.scope.pass()).map((e) => [e.kind, e.data?.["number"]])).toEqual([["issues.opened", 90]]);
  s.clock.now += 60_000;
  expect(all(await s.scope.pass())).toEqual([]);
});

// A check run and a commit status are both news for the PR at that head.
test("a check run and a commit status at a PR head both reach its PR", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1, { head: HEAD })] });
  s.gh.head(s.repo, HEAD, 1);
  tip(s);
  await s.scope.pass();
  s.clock.now += 60_000;
  const at = stamp(s.clock.now - 5_000);
  s.gh.head(s.repo, HEAD, 1, {
    runs: [{ id: 5, name: "ci-required", check_suite: { id: 1 }, status: "completed", conclusion: "success", started_at: at, completed_at: at }],
    statuses: [{ id: 6, context: "aidenhq/review", state: "success", created_at: at }],
  });
  const got = all(await s.scope.pass()).filter((e) => e.kind === "check_run.completed" || e.kind === "status");
  expect(got.map((e) => [e.kind, e.data?.["head"], e.data?.["prs"]])).toEqual([
    ["check_run.completed", HEAD, [1]],
    ["status", HEAD, [1]],
  ]);
});

// One 502 from GitHub's edge once cut a whole pass.
test("a read GitHub's edge fails is sent again, a bounded number of times", async () => {
  const answers = (statuses: number[]) => {
    const sent: HttpRequest[] = [];
    const http = async (req: HttpRequest): Promise<HttpResponse> => {
      sent.push(req);
      const status = statuses[Math.min(sent.length - 1, statuses.length - 1)] ?? 200;
      return { status, headers: {}, body: status === 200 ? JSON.stringify({ data: { ok: true } }) : "" };
    };
    return { sent, gh: client({ http, now: () => T0 }, new Rates(), "bulk") };
  };
  const once = answers([502, 504, 200]);
  expect(await once.gh.graphql("q", {})).toEqual({ data: { ok: true }, errors: [] });
  expect(once.sent).toHaveLength(3);
  const down = answers([502]);
  await expect(down.gh.graphql("q", {})).rejects.toThrow("502");
  expect(down.sent).toHaveLength(3);
  // A refusal is an answer, never sent again.
  const refused = answers([404]);
  expect((await refused.gh.read("/repos/o/r")).status).toBe(404);
  expect(refused.sent).toHaveLength(1);
});
