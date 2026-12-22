import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { deliveryFailed, deliveryRetired, deliveryStored, resetHealth, setApps } from "../src/health.ts";

// A Slack delivery that was not stored is the module's degraded health, per link, until a delivery of that link commits.
const world = () => {
  const told: unknown[] = [];
  return { ctx: { host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : undefined) } as unknown as HostApi, told };
};

test("a delivery that was not stored degrades the module until that link's next delivery commits", async () => {
  resetHealth();
  const { ctx, told } = world();
  await deliveryFailed(ctx, "instance", "slack: team T1 has no signed-in account to take its events");
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("team T1 has no signed-in account") });
  // The same failure again says nothing new; another link's commit clears nothing of this one.
  await deliveryFailed(ctx, "instance", "slack: team T1 has no signed-in account to take its events");
  await deliveryStored(ctx, "app:A1");
  expect(told).toHaveLength(1);
  await deliveryStored(ctx, "instance");
  // This process saw the failure and the link commit again: the ok carries the evidence that closes the incident.
  expect(told.at(-1)).toEqual({ state: "ok", evidence: "every Slack app and delivery that failed works again" });
});

test("a failed link that is retired before it commits clears the row with a bare ok: it proved no recovery", async () => {
  resetHealth();
  const { ctx, told } = world();
  await deliveryFailed(ctx, "app:A1", "refused");
  await deliveryRetired(ctx, "app:A1");
  expect(told.at(-1)).toEqual({ state: "ok" });
  // The next outage starts afresh: its own recovery is evidence again.
  await deliveryFailed(ctx, "instance", "refused");
  await deliveryStored(ctx, "instance");
  expect(told.at(-1)).toMatchObject({ state: "ok", evidence: expect.any(String) });
});

test("a broken agent app stays visible beside a delivery failure and after it clears", async () => {
  resetHealth();
  const { ctx, told } = world();
  setApps(["ada"]);
  await deliveryFailed(ctx, "instance", "refused");
  expect(told.at(-1)).toMatchObject({ detail: expect.stringMatching(/ada.*refused/) });
  await deliveryStored(ctx, "instance");
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("ada") });
});

test("only a recorded credential loss or missing scope asks the owner for a specific action", async () => {
  for (const [problem, action] of [
    ["Slack didn't accept the bot token (token_revoked)", "reconnect"],
    ["can't tell whether the two tokens are one app: update and reinstall your Slack app (Update my app on the Slack setup page adds the bot scope users:read)", "reinstall"],
  ] as const) {
    resetHealth();
    const { ctx, told } = world();
    setApps(["ada"], new Map([["ada", problem]]));
    await deliveryFailed(ctx, "instance", "refused");
    expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining(problem), owner_action: { connection: "slack_app", action } });
  }
  resetHealth();
  const { ctx, told } = world();
  setApps(["ada"], new Map([["ada", "slack: apps.connections.open: internal_error"]]));
  await deliveryFailed(ctx, "instance", "refused");
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("internal_error") });
  expect(told.at(-1)).not.toHaveProperty("owner_action");
});
