import { retryAtOf, type FetchResult, type HostApi, type HttpRequest, type HttpResponse } from "@aidenhq/core-sdk";
import { expect, setSystemTime, test } from "bun:test";
import { client as toolClient, GITHUB } from "../src/client.ts";
import { codehostReads } from "../src/codehost.ts";
import { RateLimited, client as sourceClient } from "../src/api.ts";
import { RateLimitedRead, Rates } from "../src/rate.ts";
import { githubSource } from "../src/source.ts";
import { config, fakeGithub } from "./fake-github.ts";

// In legacy the warehouse backfill spent the owner's budget each hour, and Ship's merge decision waited out the reset
// under its 60 s timeout (about 400 failed passes a day, green PRs unmerged for hours). Here the decision's read is the
// owner's GraphQL `merge_state`, which the velocity walk's documents share.

// The tool client reads the wall clock, so the reset is set from it.
const NOW = Math.floor(Date.now() / 1000) * 1000;
const RESET_S = Math.floor(NOW / 1000) + 1800;
const RESET_AT = new Date(RESET_S * 1000).toISOString().replace(/\./g, "\\.");
const budget = (remaining: number) => ({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(RESET_S), "x-ratelimit-resource": "graphql" });

/** A tool call's host: GitHub answered by `http`, every request counted, the call bound to `deadline`. */
function toolCtx(http: (req: HttpRequest) => Promise<HttpResponse>, deadline: number) {
  const sent: HttpRequest[] = [];
  const ctx = {
    call: { id: "c1", signal: new AbortController().signal, deadline: () => deadline, bound: { connection: "github", account: "owner" } },
    http: { fetch: async (req: HttpRequest) => (sent.push(req), http(req)) },
    host: async () => ({ keys: [] }),
    db: { query: async () => ({ rows: [], rowCount: 0 }) },
  };
  return { sent, ctx: ctx as unknown as HostApi };
}
const decision = (ctx: HostApi, rates: Rates) => codehostReads["pr_state"]!.run({ repo: "acme/api", number: 7 }, { gh: toolClient(ctx, GITHUB, rates), ctx });
const MERGE_STATE = { data: { repository: { defaultBranchRef: { name: "main" }, pullRequest: null } } };

test("a decision whose read meets an exhausted owner budget is refused at once as rate_limited with the reset, never sent", async () => {
  const rates = new Rates();
  rates.note("/graphql", true, { headers: budget(0) });
  const { sent, ctx } = toolCtx(async () => ({ status: 200, headers: budget(0), body: JSON.stringify(MERGE_STATE) }), Date.now() + 50_000);
  const began = Date.now();
  const err = await decision(ctx, rates).catch((e: unknown) => e);
  expect(String(err)).toMatch(new RegExp(`^RetryAt: rate_limited: .*resets at ${RESET_AT}$`));
  expect(Date.now() - began).toBeLessThan(1_000);
  expect(sent).toHaveLength(0);
});

test("GitHub's own rate-limit refusal is the same rate_limited answer, and the next decision isn't sent until the reset", async () => {
  const rates = new Rates();
  const refused = async (): Promise<HttpResponse> => ({ status: 403, headers: budget(0), body: JSON.stringify({ message: "API rate limit exceeded" }) });
  const first = toolCtx(refused, Date.now() + 50_000);
  expect(String(await decision(first.ctx, rates).catch((e: unknown) => e))).toMatch(new RegExp(`rate_limited: GitHub refused the read for its rate limit \\(403\\).*${RESET_AT}`));
  const second = toolCtx(refused, Date.now() + 50_000);
  expect(String(await decision(second.ctx, rates).catch((e: unknown) => e))).toMatch(/rate_limited/);
  expect(second.sent).toHaveLength(0);
});

test("a read is never sent past the call's deadline", async () => {
  const { sent, ctx } = toolCtx(async () => ({ status: 200, headers: {}, body: JSON.stringify(MERGE_STATE) }), Date.now() - 1);
  expect(String(await decision(ctx, new Rates()).catch((e: unknown) => e))).toMatch(/deadline passed before this GitHub read was sent/);
  expect(sent).toHaveLength(0);
});

test("a bulk walk stops at half the budget while Ship's decision still reads", async () => {
  const rates = new Rates();
  const gh = fakeGithub();
  gh.gql("pr_window", () => ({ data: { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }));
  // Every answer says 2,400 of 5,000 points are left: below the walk's half, far above a tool's floor.
  const http = async (req: HttpRequest) => ({ ...(await gh.http(req)), headers: budget(2400) });
  const source = githubSource({ http, now: () => NOW, config: config(), rates });
  const range = { since: "2025-12-07T10:00:00Z", until: "2026-12-07T10:00:00Z" };
  const fetch = async (scope: string) => {
    const r: FetchResult = await source.fetch(scope, range, "history", {});
    if (!("page" in r)) throw new Error(`fetch answered ${JSON.stringify(r)}`);
    return r.page;
  };
  // The first walk reads its page, then pauses its scope to the reset.
  const first = await fetch("velocity:acme/api");
  expect(first.yieldMs).toBe(RESET_S * 1000 - NOW);
  const read = gh.log.length;
  expect(read).toBeGreaterThan(0);
  // Another repo's walk sends nothing: an empty page at the same place, waiting to the reset (no failed pass), marked unread
  // so a scope waiting on an authorization is not taken as recovered by it.
  const second = await fetch("velocity:acme/web");
  expect(second).toEqual({ items: [], next: { kind: "time", high: "2026-12-07T10:00:00Z" }, done: false, yieldMs: RESET_S * 1000 - NOW, unread: true });
  expect(gh.log.length).toBe(read);
  // Ship's decision on the same owner budget is sent and answered.
  const { sent, ctx } = toolCtx(async () => ({ status: 200, headers: budget(2399), body: JSON.stringify(MERGE_STATE) }), Date.now() + 50_000);
  expect(String(await decision(ctx, rates).catch((e: unknown) => e))).toMatch(/not found/);
  expect(sent).toHaveLength(1);
});

test("a repository read is never refused from a budget it may not spend: the kernel picks its credential", async () => {
  const rates = new Rates();
  // The App's installation on acme is spent; another repo's read may go as the owner, so it is sent.
  rates.note("/repos/acme/api/pulls/7/files", false, { app: "1", headers: { ...budget(0), "x-ratelimit-resource": "core" } });
  const { sent, ctx } = toolCtx(async () => ({ status: 200, headers: {}, body: "[]" }), Date.now() + 50_000);
  await toolClient(ctx, GITHUB, rates).get("/repos/acme/web/pulls/1/files");
  expect(sent).toHaveLength(1);
});

test("an exhausted GraphQL or search budget holds that resource only: the owner's REST read still goes, and an exhausted core budget still holds itself", async () => {
  const rates = new Rates();
  rates.note("/graphql", true, { headers: budget(0) });
  rates.note("/search/issues", false, { headers: { ...budget(0), "x-ratelimit-resource": "search" } });
  const { sent, ctx } = toolCtx(async () => ({ status: 200, headers: {}, body: "{}" }), Date.now() + 50_000);
  await toolClient(ctx, GITHUB, rates).get("/user");
  expect(sent).toHaveLength(1);
  // The exhausted resources refuse themselves, unsent.
  const gh = toolClient(ctx, GITHUB, rates);
  expect(String(await gh.get("/search/issues", { q: "x" }).catch((e: unknown) => e))).toMatch(/rate_limited/);
  expect(String(await gh.graphql("query { viewer { login } }", {}).catch((e: unknown) => e))).toMatch(/rate_limited/);
  expect(sent).toHaveLength(1);
  rates.note("/user", false, { headers: { ...budget(0), "x-ratelimit-resource": "core" } });
  expect(String(await gh.get("/user").catch((e: unknown) => e))).toMatch(/rate_limited/);
  expect(sent).toHaveLength(1);
});

test("a GraphQL RATE_LIMITED inside a 200 answer pauses the account to the reset GitHub named, not to the scheduler's minimum", async () => {
  const rates = new Rates();
  const gh = fakeGithub();
  gh.gql("pr_window", () => ({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }));
  const http = async (req: HttpRequest) => ({ ...(await gh.http(req)), headers: budget(0) });
  const source = githubSource({ http, now: () => NOW, config: config(), rates });
  const r = await source.fetch("velocity:acme/api", { since: "2025-12-07T10:00:00Z", until: "2026-12-07T10:00:00Z" }, "history", {});
  expect(r).toMatchObject({ rateLimited: { retryAfterMs: RESET_S * 1000 - NOW } });
});

test("a GraphQL RATE_LIMITED that carries Retry-After waits that long, not for the unrelated primary window", async () => {
  const gh = fakeGithub();
  gh.gql("pr_window", () => ({ errors: [{ type: "RATE_LIMITED", message: "secondary" }] }));
  const http = async (req: HttpRequest) => ({ ...(await gh.http(req)), headers: { ...budget(4000), "retry-after": "30" } });
  const source = githubSource({ http, now: () => NOW, config: config(), rates: new Rates() });
  expect(await source.fetch("velocity:acme/api", { since: "2025-12-07T10:00:00Z", until: "2026-12-07T10:00:00Z" }, "history", {})).toMatchObject({ rateLimited: { retryAfterMs: 30_000 } });
});

// Both faces over one table of GitHub's answers: how each reads a refusal for the rate limit, when it may send again (ms from
// now, to the second), and what it does with every other answer.
test("the tool and source faces read GitHub's answers alike", async () => {
  setSystemTime(new Date(NOW));
  const at = (s: number) => String(NOW / 1000 + s);
  const json = (b: unknown) => JSON.stringify(b);
  const rows: [string, HttpResponse[], boolean][] = [
    ["429", [{ status: 429, headers: {}, body: "" }], false],
    ["429 retry-after", [{ status: 429, headers: { "retry-after": "30" }, body: "" }], false],
    ["429 retry-after 0", [{ status: 429, headers: { "retry-after": "0" }, body: "" }], false],
    ["403 spent", [{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": at(1800) }, body: json({ message: "API rate limit exceeded" }) }], false],
    ["403 retry-after date", [{ status: 403, headers: { "retry-after": new Date(NOW + 90_000).toUTCString() }, body: "{}" }], false],
    ["403 abuse", [{ status: 403, headers: {}, body: json({ message: "You have triggered an abuse detection mechanism." }) }], false],
    ["403 text", [{ status: 403, headers: {}, body: "API rate limit exceeded for 192.0.2.1" }], false],
    ["403 plain", [{ status: 403, headers: {}, body: json({ message: "Resource not accessible by integration" }) }], false],
    ["502 then 200", [{ status: 502, headers: {}, body: "" }, { status: 200, headers: {}, body: json({ ok: 1 }) }], false],
    ["gql 502 spent then 200", [{ status: 502, headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": at(1800), "x-ratelimit-resource": "graphql" }, body: "" }, { status: 200, headers: {}, body: json({ data: {} }) }], true],
    ["gql spent", [{ status: 200, headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": at(1800) }, body: json({ errors: [{ type: "RATE_LIMITED", message: "limit" }] }) }], true],
    ["gql retry-after", [{ status: 200, headers: { "retry-after": "40" }, body: json({ errors: [{ type: "RATE_LIMITED", message: "secondary" }] }) }], true],
    ["gql bare", [{ status: 200, headers: {}, body: json({ errors: [{ type: "RATE_LIMITED", message: "limit" }] }) }], true],
  ];
  const secs = (t: number) => `${t / 1000}s`;
  const outcome = async (run: () => Promise<unknown>) => {
    try {
      await run();
      return "ok";
    } catch (e) {
      if (e instanceof RateLimitedRead) return `rate_limited ${secs(e.resetAt - Date.now())}`;
      if (e instanceof RateLimited) return `rate_limited ${e.retryAfterMs === undefined ? "unnamed" : secs(e.retryAfterMs)}`;
      return `failed: ${String(e).slice(0, 60)}`;
    }
  };
  const seen: Record<string, [string, string]> = {};
  try {
    for (const [name, answers, graphql] of rows) {
      const serve = (queue: HttpResponse[]) => async () => queue.shift() ?? { status: 200, headers: {}, body: "{}" };
      const { ctx } = toolCtx(serve([...answers]), Date.now() + 50_000);
      const tool = toolClient(ctx, GITHUB, new Rates());
      const source = sourceClient({ http: serve([...answers]), now: () => Date.now() }, new Rates(), "call");
      seen[name] = graphql
        ? [await outcome(() => tool.graphql("q", {})), await outcome(() => source.graphql("q", {}))]
        : [await outcome(() => tool.get("/repos/acme/api")), await outcome(() => source.get("/repos/acme/api"))];
    }
  } finally {
    setSystemTime();
  }
  const failed = (s: string) => expect.stringMatching(new RegExp(`^failed: ${s}`));
  expect(seen).toEqual({
    "429": ["rate_limited 60s", "rate_limited unnamed"],
    "429 retry-after": ["rate_limited 30s", "rate_limited 30s"],
    "429 retry-after 0": ["rate_limited 0s", "rate_limited 0s"],
    "403 spent": ["rate_limited 1800s", "rate_limited 1800s"],
    "403 retry-after date": ["rate_limited 90s", "rate_limited 90s"],
    "403 abuse": ["rate_limited 60s", "rate_limited unnamed"],
    "403 text": ["rate_limited 60s", "rate_limited unnamed"],
    "403 plain": [failed("Error: GitHub 403 for GET"), failed("Error: GitHub GET /repos/acme/api: 403 Resource not accessib")],
    "502 then 200": ["ok", "ok"],
    "gql 502 spent then 200": ["rate_limited 1800s", "ok"],
    "gql spent": ["rate_limited 1800s", "rate_limited 1800s"],
    "gql retry-after": ["rate_limited 40s", "rate_limited 40s"],
    "gql bare": ["rate_limited 60s", "rate_limited unnamed"],
  });
});

test("a refused read carries its reset structurally, as the RetryAt a tool answer reports", () => {
  const err = new RateLimitedRead(Date.parse("2030-01-01T00:00:00.000Z"), "used up");
  expect(retryAtOf(err)).toBe(Date.parse("2030-01-01T00:00:00.000Z"));
  expect(err.message).toBe("rate_limited: used up; GitHub's rate limit resets at 2030-01-01T00:00:00.000Z");
});
