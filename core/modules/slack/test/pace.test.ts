import { afterEach, expect, test } from "bun:test";
import { FETCH_WAIT_MS, forgetPace, hold, OTHER_WAIT_MS, perFetch, slot } from "../src/pace.ts";
import { envFor, type Host } from "../src/live.ts";
import { fetchScope, RateLimited } from "../src/source.ts";

afterEach(forgetPace);

const waits = (n: number, lane = "a|user", method = "conversations.history") => Array.from({ length: n }, () => slot(lane, method, 1000)).map((s) => s.waitMs);

test("calls of a limited method are spaced to its budget, so a burst waits instead of being refused", () => {
  // 45 a minute is one slot every 1.33 s; a wait is whole milliseconds (a retry delay the kernel accepts).
  expect(perFetch(() => waits(4))).toEqual([0, 1334, 2667, 4000]);
  // A quiet minute later the budget is whole again.
  expect(slot("a|user", "conversations.history", 61_000)).toEqual({ waitMs: 0, refused: false });
});

test("each method, credential and account has its own budget; an unlisted method waits for nothing", () => {
  expect(slot("a|user", "conversations.history", 0).waitMs).toBe(0);
  for (const [lane, method] of [["a|user", "conversations.replies"], ["b|user", "conversations.history"], ["a|bot", "conversations.history"]] as const) expect(slot(lane, method, 0).waitMs).toBe(0);
  for (let i = 0; i < 5; i++) expect(slot("a|user", "chat.postMessage", 0).waitMs).toBe(0);
});

test("a fetch may wait only so long in all; past it the call is refused without taking a slot, and a call outside a fetch waits less still", () => {
  perFetch(() => {
    const got = Array.from({ length: 8 }, () => slot("a|user", "conversations.history", 1000));
    // Waits of 0, 1.3, 2.7 and 4 s add to 8 s; the next 5.3 s would pass the 10 s the fetch may spend.
    expect(got.map((g) => g.refused)).toEqual([false, false, false, false, true, true, true, true]);
    expect(got[4]?.waitMs).toBe(5334);
    // A refused call reserved nothing: asking again gives the same answer, not a longer one.
    expect(slot("a|user", "conversations.history", 1000)).toEqual(got[4]!);
  });
  expect(FETCH_WAIT_MS).toBe(10_000);
  forgetPace();
  const outside = Array.from({ length: 3 }, () => slot("a|user", "conversations.history", 0)).map((s) => s.refused);
  expect(outside).toEqual([false, false, true]);
  expect(slot("a|user", "conversations.history", 0).waitMs).toBeGreaterThan(OTHER_WAIT_MS);
});

test("Retry-After closes the method to every caller until it passes", () => {
  hold("a|user", "conversations.history", 10_000, 0);
  expect(perFetch(() => slot("a|user", "conversations.history", 2000))).toEqual({ waitMs: 8000, refused: false });
  forgetPace();
  hold("a|user", "conversations.history", 40_000, 0);
  expect(perFetch(() => slot("a|user", "conversations.history", 0))).toEqual({ waitMs: 40_000, refused: true });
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
