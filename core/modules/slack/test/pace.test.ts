import { afterEach, expect, test } from "bun:test";
import { forgetPace, hold, MAX_WAIT_MS, slot } from "../src/pace.ts";
import { envFor, type Host } from "../src/live.ts";
import { RateLimited } from "../src/source.ts";

afterEach(forgetPace);

test("calls of a limited method are spaced to its budget, so a burst waits instead of being refused", () => {
  const waits = Array.from({ length: 4 }, () => slot("a|user", "conversations.history", 1000));
  // 45 a minute is one slot every 1.33 s.
  expect(waits.map((w) => Math.round(w))).toEqual([0, 1333, 2667, 4000]);
  // A quiet minute later the budget is whole again.
  expect(slot("a|user", "conversations.history", 1000 + 60_000)).toBe(0);
});

test("each method, credential and account has its own budget; an unlisted method waits for nothing", () => {
  expect(slot("a|user", "conversations.history", 0)).toBe(0);
  expect(slot("a|user", "conversations.replies", 0)).toBe(0);
  expect(slot("b|user", "conversations.history", 0)).toBe(0);
  expect(slot("a|bot", "conversations.history", 0)).toBe(0);
  for (let i = 0; i < 5; i++) expect(slot("a|user", "chat.postMessage", 0)).toBe(0);
});

test("Retry-After closes the method to every caller until it passes; a queue past the cap is the pass's rate limit and takes no slot", () => {
  hold("a|user", "conversations.history", 10_000, 0);
  expect(slot("a|user", "conversations.history", 2000)).toBe(8000);
  forgetPace();
  for (let i = 0; i < 40; i++) slot("a|user", "conversations.history", 0);
  const over = slot("a|user", "conversations.history", 0);
  expect(over).toBeGreaterThan(MAX_WAIT_MS);
  // The refused call reserved nothing: the same answer again, not a longer one.
  expect(slot("a|user", "conversations.history", 0)).toBe(over);
});

test("a 429 holds its method and names it; the next caller is refused at once rather than racing Slack", async () => {
  let calls = 0;
  const ctx: Host = {
    http: { fetch: async () => (calls++, { status: 429, headers: { "retry-after": "40" }, body: "" }) },
    db: { query: async () => ({ rows: [], rowCount: 0 }) },
    host: async () => ({}),
  };
  const env = envFor(ctx, "acct");
  const err = await env.api("conversations.history", {}).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RateLimited);
  expect((err as RateLimited).retryAfterMs).toBe(40_000);
  expect((err as Error).message).toContain("conversations.history");
  const again = await env.api("conversations.history", {}).catch((e: unknown) => e);
  expect(again).toBeInstanceOf(RateLimited);
  expect(calls).toBe(1);
});
