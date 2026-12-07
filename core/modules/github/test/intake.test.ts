// GitHub intake behaviours the legacy feed and client had to fix, held in the new source: each test names the fix it keeps.
import type { HttpRequest, HttpResponse, Page } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { client } from "../src/api.ts";
import { githubSource } from "../src/source.ts";
import { config, fakeGithub, pr, scopeDriver } from "./fake-github.ts";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const HEAD = "b".repeat(40);
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const events = (p: Page) => p.items.flatMap((i) => i.events ?? []);

function setup(repo = "o/r") {
  const gh = fakeGithub();
  const clock = { now: T0 };
  const source = githubSource({ http: gh.http, now: () => clock.now, config: config({ repos: [repo] }) });
  // The default branch's tip has its own check lists.
  const tip = () => gh.head(repo, "a".repeat(40), 0);
  return { gh, clock, scope: scopeDriver(source, `feed:${repo}`), repo, tip };
}

// Legacy abba76126 (#2505): the feed jumped to the newest item and #2490-#2497, listed late, were never triaged.
test("an issue GitHub lists late is announced once", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo);
  s.tip();
  await s.scope.pass();
  s.clock.now += 60_000;
  expect(events(await s.scope.pass())).toEqual([]);
  // Created before the last pass, listed only now.
  s.clock.now += 60_000;
  const issue = { id: 2490, number: 2490, created_at: stamp(T0 + 30_000), user: { login: "rep" }, author_association: "NONE", title: "late", body: "", labels: [], state: "open", html_url: `https://github.com/${s.repo}/issues/2490` };
  s.gh.set(`/repos/${s.repo}/issues?state=all&sort=created&direction=desc`, [issue]);
  s.gh.set(`/repos/${s.repo}/collaborators/rep/permission`, { permission: "read" });
  expect(events(await s.scope.pass()).map((e) => [e.kind, e.data?.["number"]])).toEqual([["issues.opened", 2490]]);
  s.clock.now += 60_000;
  expect(events(await s.scope.pass())).toEqual([]);
});

// feedback-ci-watch-statuscontext, e31c9222f: a check run and a commit status are both news for the PR at that head.
test("a check run and a commit status at a PR head both reach its PR", async () => {
  const s = setup();
  s.gh.quietRepo(s.repo, { pulls: [pr(1, { head: HEAD })] });
  s.gh.head(s.repo, HEAD, 1);
  s.tip();
  await s.scope.pass();
  s.clock.now += 60_000;
  const at = stamp(s.clock.now - 5_000);
  s.gh.head(s.repo, HEAD, 1, {
    runs: [{ id: 5, name: "ci-required", check_suite: { id: 1 }, status: "completed", conclusion: "success", started_at: at, completed_at: at }],
    statuses: [{ id: 6, context: "aidenhq/review", state: "success", created_at: at }],
  });
  const got = events(await s.scope.pass()).filter((e) => e.kind === "check_run.completed" || e.kind === "status");
  expect(got.map((e) => [e.kind, e.data?.["head"], e.data?.["prs"]])).toEqual([
    ["check_run.completed", HEAD, [1]],
    ["status", HEAD, [1]],
  ]);
});

// Legacy 43cd2536a (#2839): one 502 from GitHub's edge cut a whole pass.
test("a read GitHub's edge fails is sent again, a bounded number of times", async () => {
  const answers = (statuses: number[]) => {
    const sent: HttpRequest[] = [];
    const http = async (req: HttpRequest): Promise<HttpResponse> => {
      sent.push(req);
      const status = statuses[Math.min(sent.length - 1, statuses.length - 1)] ?? 200;
      return { status, headers: {}, body: status === 200 ? JSON.stringify({ data: { ok: true } }) : "" };
    };
    return { sent, gh: client({ http, now: () => T0 }) };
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
