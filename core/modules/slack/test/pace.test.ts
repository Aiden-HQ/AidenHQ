import { afterEach, expect, jest, setSystemTime, test } from "bun:test";
import { forgetAll, remember } from "../src/cache.ts";
import { FETCH_WAIT_MS, forgetPace, hold, perFetch, slot } from "../src/pace.ts";
import { envFor, type Host } from "../src/live.ts";
import { fetchScope, RateLimited } from "../src/source.ts";

afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
  forgetPace();
  forgetAll();
});

const waits = (n: number, lane = "a|user", method = "conversations.history") => Array.from({ length: n }, () => slot(lane, method, 1000)).map((s) => s.waitMs);

test("calls of a limited method are spaced to its budget, so a burst waits instead of being refused", () => {
  // A burst of 16 goes at once; after it, 45 a minute is one slot every 1.33 s, and a wait is whole milliseconds (a retry delay the kernel accepts).
  const got = perFetch(() => waits(20));
  expect(got.slice(0, 16)).toEqual(Array(16).fill(0));
  expect(got.slice(16)).toEqual([1334, 2667, 4000, 5334]);
  // A quiet minute later the budget is whole again.
  expect(slot("a|user", "conversations.history", 61_000)).toEqual({ waitMs: 0, refused: false, yielded: false });
});

test("each method, credential and account has its own budget; an unlisted method waits for nothing", () => {
  expect(slot("a|user", "conversations.history", 0).waitMs).toBe(0);
  for (const [lane, method] of [["a|user", "conversations.replies"], ["b|user", "conversations.history"], ["a|bot", "conversations.history"]] as const) expect(slot(lane, method, 0).waitMs).toBe(0);
  for (let i = 0; i < 5; i++) expect(slot("a|user", "chat.postMessage", 0).waitMs).toBe(0);
});

test("a fetch waits for slots only so long in all; past that it yields without spending budget or reserving slots, and a call outside a fetch never waits", () => {
  perFetch(() => {
    const got = Array.from({ length: 30 }, () => slot("a|user", "conversations.history", 1000));
    // After the burst, waits of 1.3, 2.7, 4 and 5.3 s add to 13.3 s; the 6.7 s after that cannot start within the 6.7 s left, so it yields.
    expect(got.every((g) => !g.refused)).toBe(true);
    expect(got.slice(16, 20).map((g) => g.waitMs)).toEqual([1334, 2667, 4000, 5334]);
    expect(got[20]).toEqual({ waitMs: 6667, refused: false, yielded: true });
    expect(got.slice(21)).toEqual(Array(9).fill({ waitMs: 6667, refused: false, yielded: true }));
  });
  // The yielded calls left no debt: a fetch a little later paces its own burst.
  const later = perFetch(() => Array.from({ length: 18 }, () => slot("a|user", "conversations.history", 1000 + 25_000).waitMs));
  expect(later.slice(0, 8).every((w) => w === 0)).toBe(true);
  expect(Math.max(...later)).toBeLessThan(FETCH_WAIT_MS / 2);
  forgetPace();
  expect(Array.from({ length: 40 }, () => slot("a|user", "conversations.history", 0).waitMs).every((w) => w === 0)).toBe(true);
});

test("Retry-After closes the method to every caller until it passes", () => {
  hold("a|user", "conversations.history", 10_000, 0);
  expect(perFetch(() => slot("a|user", "conversations.history", 2000))).toEqual({ waitMs: 8000, refused: false, yielded: false });
  forgetPace();
  hold("a|user", "conversations.history", 40_000, 0);
  expect(perFetch(() => slot("a|user", "conversations.history", 0))).toEqual({ waitMs: 40_000, refused: true, yielded: false });
  // Outside a fetch a refusal Slack sent still refuses; nothing else does.
  expect(slot("a|user", "conversations.history", 0)).toEqual({ waitMs: 40_000, refused: true, yielded: false });
});

const limited = (calls: { n: number }): Host => ({
  http: { fetch: async () => (calls.n++, { status: 429, headers: { "retry-after": "40" }, body: "" }) },
  db: { query: async () => ({ rows: [], rowCount: 0 }) },
  host: async () => ({}),
});

test("a 429 holds its method and names it; the next caller is refused at once rather than racing Slack", async () => {
  const calls = { n: 0 };
  const env = envFor(limited(calls), "acct");
  const err = await env.api("conversations.history", {}).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RateLimited);
  expect((err as RateLimited).retryAfterMs).toBe(40_000);
  expect((err as Error).message).toContain("conversations.history");
  expect(await env.api("conversations.history", {}).catch((e: unknown) => e)).toBeInstanceOf(RateLimited);
  expect(calls.n).toBe(1);
});

test("a fetch that is rate limited says which method, with Slack's wait", async () => {
  const env = envFor(limited({ n: 0 }), "acct");
  const got = await fetchScope(env, "C1", { since: "2026-01-01T00:00:00.000Z" }, {});
  expect(got).toEqual({ rateLimited: { retryAfterMs: 40_000, why: "slack rate limited auth.test" } });
});

test("a paced-out fetch sends no Slack call and returns a resumable page with the slot wait", async () => {
  forgetAll();
  remember("home", { team: "T1", user: "UBOT" }, Number.POSITIVE_INFINITY);
  remember("identity:acct", { team: "T1", domain: "acme.slack.com", user: "U1" }, Number.POSITIVE_INFINITY);
  let calls = 0;
  const host: Host = {
    http: {
      fetch: async () => {
        calls++;
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, messages: [], response_metadata: { next_cursor: "" } }) };
      },
    },
    db: { query: async () => ({ rows: [], rowCount: 0 }) },
    host: async () => ({}),
  };
  // The account's history budget is already committed well past this fetch's 20 s wait budget.
  perFetch(() => slot("acct|user", "conversations.history", Date.now() + 60_000));
  const got = await perFetch(() => fetchScope(envFor(host, "acct"), "C1", { since: "2025-12-31T00:00:00.000Z", until: "2026-01-01T00:00:00.000Z", page: "p2" }, { type: ["public"] }));
  if (!("page" in got)) throw new Error("the paced fetch was not a page");
  expect(calls).toBe(0);
  expect(got.page).toMatchObject({ items: [], done: false, next: { kind: "time", page: "p2" }, unread: true });
  expect(got.page.yieldMs).toBeGreaterThan(FETCH_WAIT_MS);
});

test("16 concurrent history passes drain at the Slack pace without sending a 429", async () => {
  forgetAll();
  forgetPace();
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  remember("home", { team: "T1", user: "UBOT" }, Number.POSITIVE_INFINITY);
  remember("identity:acct", { team: "T1", domain: "acme.slack.com", user: "U1" }, Number.POSITIVE_INFINITY);
  const starts: number[] = [];
  let throttled = 0;
  const host: Host = {
    http: {
      fetch: async () => {
        const at = Date.now();
        // Slack allows the burst of 16; after it, the configured 45 a minute spaces calls by 1.33 s. A call that races that window is a 429.
        if (starts.length >= 16 && at - starts[starts.length - 1]! < 1_300) {
          throttled++;
          return { status: 429, headers: { "retry-after": "1" }, body: "" };
        }
        starts.push(at);
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, messages: [], response_metadata: { next_cursor: "" } }) };
      },
    },
    db: { query: async () => ({ rows: [], rowCount: 0 }) },
    host: async () => ({}),
  };
  const env = envFor(host, "acct");
  const state = { type: ["public"] };
  const from = { since: "2025-12-31T00:00:00.000Z", until: "2026-01-01T00:00:00.000Z" };
  const fetchPage = async (scope: string) => {
    for (;;) {
      const got = await perFetch(() => fetchScope(env, scope, from, state));
      if (!("page" in got)) throw new Error(`the fetch did not return a page: ${JSON.stringify(got)}`);
      if (got.page.done) return;
      expect(got.page.yieldMs).toBeGreaterThan(0);
      // sleep: the fake timer advances to the paced slot before the next pass
      await new Promise<void>((resolve) => setTimeout(resolve, got.page.yieldMs));
    }
  };
  let settled = false;
  const work = Promise.all(Array.from({ length: 16 }, async (_, lane) => {
    for (let page = 0; page < 10; page++) await fetchPage(`C${lane}-${page}`);
  }));
  work.then(() => (settled = true), () => (settled = true));
  for (let turns = 0; !settled; turns++) {
    if (turns > 20_000) throw new Error("the paced fetches did not settle");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    if (jest.getTimerCount() > 0) jest.advanceTimersToNextTimer();
  }
  await work;
  expect(starts).toHaveLength(160);
  expect(throttled).toBe(0);
  expect(starts.slice(16).every((at, i) => at - starts[15 + i]! >= 1_300)).toBe(true);
});
