import type { HostApi } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { Health, tracked } from "../src/health.ts";

// In legacy Ship's every PR pass timed out for hours and nothing said so. A pass that keeps failing for 15 minutes makes
// Ship report itself degraded (the kernel carries it to the fleet's settler: test/flows/host-api.test.ts); a success clears it.

const MIN = 60_000;
const hostOf = () => {
  const told: unknown[] = [];
  const ctx = { host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : undefined) } as unknown as HostApi;
  return { told, ctx };
};
const prEvent = (n: number) => ({ position: String(n), kind: "check_run.completed", body: { resource: "acme/api", data: { prs: [n] } } });

test("a PR pass failing for 15 minutes is reported degraded once, and its next success reports ok", async () => {
  const h = new Health();
  const { told, ctx } = hostOf();
  const t0 = Date.now();
  await h.report(ctx, t0);
  expect(told).toEqual([{ state: "ok" }]);
  h.failed("acme/api#7", new Error("github pr_state: rate_limited: GitHub's budget for this read is used up"), t0);
  h.failed("acme/api#7", new Error("github pr_state: rate_limited: again"), t0 + 10 * MIN);
  await h.report(ctx, t0 + 10 * MIN);
  expect(told).toHaveLength(1);
  h.failed("acme/api#7", new Error("github pr_state: rate_limited: still"), t0 + 15 * MIN);
  await h.report(ctx, t0 + 15 * MIN);
  await h.report(ctx, t0 + 16 * MIN);
  expect(told).toHaveLength(2);
  expect(told[1]).toEqual({ state: "degraded", detail: expect.stringMatching(/^1 failing for 15\+ min; acme\/api#7: 3 passes failed since .*the latest: github pr_state: rate_limited: still$/) });
  h.passed("acme/api#7");
  await h.report(ctx, t0 + 17 * MIN);
  expect(told[2]).toEqual({ state: "ok" });
});

test("a subscriber batch counts toward its PRs' passes: a failure is rethrown and recorded, a success clears it", async () => {
  const h = new Health();
  const { ctx } = hostOf();
  const boom = () => Promise.reject(new Error("github pr_state: rate_limited"));
  await expect(tracked("ship.on_github", { events: [prEvent(7)] }, ctx, boom, h)).rejects.toThrow("rate_limited");
  // The same PR still failing 15 minutes on is degraded; a pass that works clears it.
  h.failed("acme/api#7", new Error("github pr_state: rate_limited"), Date.now() + 15 * MIN);
  expect(h.state(Date.now() + 15 * MIN).state).toBe("degraded");
  await tracked("ship.on_github", { events: [prEvent(7)] }, ctx, async () => [], h);
  expect(h.state(Date.now() + 15 * MIN)).toEqual({ state: "ok" });
});

test("a key no longer tried for an hour is dropped, so a closed PR's old failures never hold Ship degraded", () => {
  const h = new Health();
  const t0 = Date.now();
  h.failed("acme/api#9", "boom", t0);
  h.failed("acme/api#9", "boom", t0 + 20 * MIN);
  expect(h.state(t0 + 21 * MIN).state).toBe("degraded");
  expect(h.state(t0 + 90 * MIN)).toEqual({ state: "ok" });
});

test("a pass waiting for a reset the vendor named is not a failing pass, however long it waits", async () => {
  const h = new Health();
  const { ctx } = hostOf();
  const wait = Object.assign(new Error("pr_state failed: rate_limited: used up; resets at 2026-12-09T06:52:25.000Z"), { name: "RetryAt", at: Date.now() + 10 * MIN });
  for (let i = 0; i < 5; i++) await tracked("ship.on_github", { events: [prEvent(7)] }, ctx, async () => Promise.reject(wait), h).catch(() => undefined);
  expect(h.state(Date.now() + 40 * MIN)).toEqual({ state: "ok" });
});
