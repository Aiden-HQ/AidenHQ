import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { deliveryFailed, deliveryStored, forgetDeliveries, setApps } from "../src/health.ts";

// A Slack delivery that was not stored is the module's degraded health, per link, until a delivery of that link commits.
const world = () => {
  const told: unknown[] = [];
  return { ctx: { host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : undefined) } as unknown as HostApi, told };
};

test("a delivery that was not stored degrades the module until that link's next delivery commits", async () => {
  forgetDeliveries();
  setApps([]);
  const { ctx, told } = world();
  await deliveryFailed(ctx, "instance", "slack: team T1 has no signed-in account to take its events");
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("team T1 has no signed-in account") });
  // The same failure again says nothing new; another link's commit clears nothing of this one.
  await deliveryFailed(ctx, "instance", "slack: team T1 has no signed-in account to take its events");
  await deliveryStored(ctx, "app:A1");
  expect(told).toHaveLength(1);
  await deliveryStored(ctx, "instance");
  expect(told.at(-1)).toEqual({ state: "ok" });
});

test("a broken agent app stays visible beside a delivery failure and after it clears", async () => {
  forgetDeliveries();
  const { ctx, told } = world();
  setApps(["ada"]);
  await deliveryFailed(ctx, "instance", "refused");
  expect(told.at(-1)).toMatchObject({ detail: expect.stringMatching(/ada.*refused/) });
  await deliveryStored(ctx, "instance");
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("ada") });
  setApps([]);
});
