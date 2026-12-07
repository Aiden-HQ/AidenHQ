import { z, type HostApi, type Page } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { sourceOp } from "../src/source-op.ts";
import { githubSource } from "../src/source.ts";
import { config, fakeGithub, pr, scopeDriver } from "./fake-github.ts";
import { REPO, STEPS, at } from "./scenario.ts";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const SHA2 = "d".repeat(40);

function setup(repo = "o/r") {
  const gh = fakeGithub();
  const clock = { now: T0 };
  const source = githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: [repo] }) });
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
    expect(got.map(norm)).toEqual((golden[i] ?? []).map(norm));
  }
});

test("a feed read is timed by the kernel's now, not the worker's clock, so a replay names its events as the recording did", async () => {
  const gh = fakeGithub();
  gh.quietRepo("o/r", { pulls: [pr(1)] });
  gh.head("o/r", "b".repeat(40), 1);
  gh.head("o/r", "a".repeat(40), 0);
  const ctx = { http: { fetch: gh.http }, host: async () => ({ github_repos: { value: ["o/r"], rev: 0 } }) } as unknown as HostApi;
  const now = "2026-12-01T12:00:00.000Z";
  const r = z.object({ page: z.object({ items: z.array(z.object({ at: z.string() })), state: z.object({ set: z.object({ feed: z.object({ gen: z.string() }) }) }) }) }).parse(await sourceOp("github.fetch", { account: "a", scope: "feed:o/r", from: { token: "" }, mode: "live", state: {}, now }, ctx));
  expect(r.page.state.set.feed.gen).toBe(Date.parse(now).toString(36));
  expect(r.page.items.map((i) => i.at)).toEqual([now]);
});

test("a review that turns dismissed is announced once, so Ship can fix a PR whose approval ended", async () => {
  const s = setup();
  const sha = "b".repeat(40);
  const review = (state: string) => ({ id: 81, state, commit_id: sha, submitted_at: "2026-12-01T11:00:00Z", user: { login: "lead" }, html_url: "https://github.com/o/r/pull/1#review-81" });
  s.gh.quietRepo(s.repo, { pulls: [pr(1)] });
  s.gh.head(s.repo, sha, 1, { reviews: [review("APPROVED")] });
  s.gh.head(s.repo, "a".repeat(40), 0);
  await s.scope.pass();
  // The same review, same id, now dismissed: its state changed and nothing else did.
  s.clock.now += 600_000;
  s.gh.head(s.repo, sha, 1, { reviews: [review("DISMISSED")] });
  const dismissed = events(await s.scope.pass()).filter((e) => e.kind === "pull_request_review.dismissed");
  expect(dismissed).toEqual([expect.objectContaining({ id: "review_dismissed:81", data: expect.objectContaining({ number: 1, state: "DISMISSED", head: sha }) })]);
  // Read again later, it is not announced again.
  s.clock.now += 600_000;
  expect(kinds(await s.scope.pass())).not.toContain("pull_request_review.dismissed");
});
