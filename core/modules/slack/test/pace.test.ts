import { afterEach, expect, test } from "bun:test";
import { FETCH_WAIT_MS, forgetPace, hold, perFetch, slot } from "../src/pace.ts";
import { envFor, type Host } from "../src/live.ts";
import { fetchScope, RateLimited } from "../src/source.ts";

afterEach(forgetPace);

const waits = (n: number, lane = "a|user", method = "conversations.history") => Array.from({ length: n }, () => slot(lane, method, 1000)).map((s) => s.waitMs);

test("calls of a limited method are spaced to its budget, so a burst waits instead of being refused", () => {
  // A burst of 16 goes at once; after it, 45 a minute is one slot every 1.33 s, and a wait is whole milliseconds (a retry delay the kernel accepts).
  const got = perFetch(() => waits(20));
  expect(got.slice(0, 16)).toEqual(Array(16).fill(0));
  expect(got.slice(16)).toEqual([1334, 2667, 4000, 5334]);
  // A quiet minute later the budget is whole again.
  expect(slot("a|user", "conversations.history", 61_000)).toEqual({ waitMs: 0, refused: false });
});

test("each method, credential and account has its own budget; an unlisted method waits for nothing", () => {
  expect(slot("a|user", "conversations.history", 0).waitMs).toBe(0);
  for (const [lane, method] of [["a|user", "conversations.replies"], ["b|user", "conversations.history"], ["a|bot", "conversations.history"]] as const) expect(slot(lane, method, 0).waitMs).toBe(0);
  for (let i = 0; i < 5; i++) expect(slot("a|user", "chat.postMessage", 0).waitMs).toBe(0);
});

test("a fetch waits for slots only so long in all; past that its calls go as they did before pacing, and a call outside a fetch never waits", () => {
  perFetch(() => {
    const got = Array.from({ length: 30 }, () => slot("a|user", "conversations.history", 1000));
    // After the burst, waits of 1.3, 2.7, 4 and 5.3 s add to 13.3 s; the 6.7 s after that is cut to the 6.7 s left, and then nothing is left.
    expect(got.every((g) => !g.refused)).toBe(true);
    expect(got.slice(16, 20).map((g) => g.waitMs)).toEqual([1334, 2667, 4000, 5334]);
    expect(got[20]?.waitMs).toBe(FETCH_WAIT_MS - 13_335);
    expect(got.slice(21).map((g) => g.waitMs)).toEqual(Array(9).fill(0));
  });
  // The calls that went unpaced left no debt: a fetch a little later paces its own burst.
  const later = perFetch(() => Array.from({ length: 18 }, () => slot("a|user", "conversations.history", 1000 + 25_000).waitMs));
  expect(later.slice(0, 8).every((w) => w === 0)).toBe(true);
  expect(Math.max(...later)).toBeLessThan(FETCH_WAIT_MS / 2);
  forgetPace();
  expect(Array.from({ length: 40 }, () => slot("a|user", "conversations.history", 0).waitMs).every((w) => w === 0)).toBe(true);
});

test("Retry-After closes the method to every caller until it passes", () => {
  hold("a|user", "conversations.history", 10_000, 0);
  expect(perFetch(() => slot("a|user", "conversations.history", 2000))).toEqual({ waitMs: 8000, refused: false });
  forgetPace();
  hold("a|user", "conversations.history", 40_000, 0);
  expect(perFetch(() => slot("a|user", "conversations.history", 0))).toEqual({ waitMs: 40_000, refused: true });
  // Outside a fetch a refusal Slack sent still refuses; nothing else does.
  expect(slot("a|user", "conversations.history", 0)).toEqual({ waitMs: 40_000, refused: true });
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
