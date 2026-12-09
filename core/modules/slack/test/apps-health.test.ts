import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { AppsHealth } from "../src/agents.ts";

// An agent's own Slack app that worked and keeps failing to prove reaches the fleet's settler as the module's own degraded health.
const world = (lost: { value: string[] }) => {
  const told: unknown[] = [];
  const ctx = {
    db: { query: async () => ({ rows: lost.value.map((agent) => ({ agent })) }) },
    host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : undefined),
  } as unknown as HostApi;
  return { ctx, told };
};
const MIN = 60_000;

test("a worked app that keeps failing for ten minutes is degraded, said again each pass, and one that proves again clears it", async () => {
  const lost = { value: [] as string[] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  expect(told).toEqual([{ state: "ok" }]);
  lost.value = ["ada"];
  await h.report(ctx, 1 * MIN);
  await h.report(ctx, 9 * MIN);
  expect(told).toHaveLength(1);
  await h.report(ctx, 12 * MIN);
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("ada") });
  expect(told).toHaveLength(2);
  // Said again next pass: another listener ending clears the module-wide row, and the live one must put it back.
  await h.report(ctx, 13 * MIN);
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("ada") });
  expect(told).toHaveLength(3);
  lost.value = [];
  await h.report(ctx, 14 * MIN);
  expect(told.at(-1)).toEqual({ state: "ok" });
  await h.report(ctx, 15 * MIN);
  expect(told).toHaveLength(4);
});

test("a blip that proves again within ten minutes is never told", async () => {
  const lost = { value: ["ada"] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  lost.value = [];
  await h.report(ctx, 5 * MIN);
  lost.value = ["ada"];
  await h.report(ctx, 8 * MIN);
  await h.report(ctx, 15 * MIN);
  expect(told).toEqual([{ state: "ok" }]);
});

test("ending the listen clears an outage told earlier, so a switched-off mode leaves none behind", async () => {
  const lost = { value: ["ada"] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  expect(told.at(-1)).toMatchObject({ state: "degraded" });
  await h.clear(ctx);
  expect(told.at(-1)).toEqual({ state: "ok" });
});

test("an app whose socket never opens is reported even though it left no problem row", async () => {
  // A problem row is the card's explanation, never the condition of being lost: the apps table alone says which were proven and
  // are not connected now. `bo` fails to open its socket, so it has no problem row; `ada` has one.
  const told: unknown[] = [];
  const ctx = {
    db: {
      query: async (sql: string) => ({ rows: (sql.includes("agent_app_problems") ? ["ada"] : ["ada", "bo"]).map((agent) => ({ agent })) }),
    },
    host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : undefined),
  } as unknown as HostApi;
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("bo") });
});
