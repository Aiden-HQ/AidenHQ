import type { FetchResult, HostApi, HttpRequest, HttpResponse } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { client as toolClient, GITHUB } from "../src/client.ts";
import { codehostReads } from "../src/codehost.ts";
import { client } from "../src/api.ts";
import { Rates } from "../src/rate.ts";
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
  expect(String(err)).toMatch(new RegExp(`^Error: rate_limited: .*resets at ${RESET_AT}$`));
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
  expect(first.retryAfterMs).toBe(RESET_S * 1000 - NOW);
  const read = gh.log.length;
  expect(read).toBeGreaterThan(0);
  // Another repo's walk sends nothing: an empty page at the same place, waiting to the reset (no failed pass), marked unread
  // so a scope waiting on an authorization is not taken as recovered by it.
  const second = await fetch("velocity:acme/web");
  expect(second).toEqual({ items: [], next: { kind: "time", high: "2026-12-07T10:00:00Z" }, done: false, retryAfterMs: RESET_S * 1000 - NOW, unread: true });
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

test("a retried read sees the budget the failed attempt reported, never the count from before it", async () => {
  const rates = new Rates();
  const NOW = Date.parse("2026-12-07T10:00:00Z");
  const RESET_S = NOW / 1000 + 60;
  // The first attempt fails at GitHub's edge but its answer already spent the window down to the bulk floor.
  let calls = 0;
  const http = async () =>
    ++calls === 1
      ? { status: 502, headers: { "x-ratelimit-limit": "30", "x-ratelimit-remaining": "15", "x-ratelimit-reset": String(RESET_S), "x-ratelimit-resource": "search" }, body: "{}" }
      : { status: 200, headers: { "x-ratelimit-remaining": "14", "x-ratelimit-limit": "30", "x-ratelimit-reset": String(RESET_S), "x-ratelimit-resource": "search" }, body: JSON.stringify({ items: [] }) };
  const gh = client({ http, now: () => NOW }, rates, "bulk");
  let searched = 0;
  const before = () => {
    // 15 of 30 is the bulk floor: the retry must not be sent.
    if (!gh.free("/search/commits")) throw new Error("no budget");
    searched += 1;
  };
  expect(String(await gh.read("/search/commits", undefined, before).catch((e: unknown) => e))).toMatch(/no budget/);
  expect(calls).toBe(1);
  expect(searched).toBe(1);
});
