import { beforeEach, expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { AppsHealth } from "../src/agents.ts";
import { resetHealth } from "../src/health.ts";

beforeEach(resetHealth);

// An agent's own Slack app that worked and keeps failing to prove reaches the fleet's settler as the module's own degraded health.
const world = (lost: { value: string[]; connected?: string[]; details?: Record<string, string> }) => {
  const told: unknown[] = [];
  const row = (agent: string, state: string) => ({ agent, state, ...(lost.details?.[agent] ? { detail: lost.details[agent] } : {}) });
  const ctx = {
    db: { query: async () => ({ rows: [...lost.value.map((agent) => row(agent, "disconnected")), ...(lost.connected ?? []).map((agent) => row(agent, "connected"))] }) },
    host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : undefined),
  } as unknown as HostApi;
  return { ctx, told };
};
const MIN = 60_000;

test("a worked app that keeps failing for ten minutes is degraded, said again each pass, and one that proves again clears it", async () => {
  const lost: { value: string[]; connected?: string[] } = { value: [] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  // A fresh start saw no outage of its own: the apps connected clear the row, and prove no recovery an earlier process owed.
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
  lost.connected = ["ada"];
  await h.report(ctx, 14 * MIN);
  expect(told.at(-1)).toEqual({ state: "ok", evidence: "every Slack app and delivery that failed works again" });
  await h.report(ctx, 15 * MIN);
  expect(told).toHaveLength(4);
});

test("a blip that proves again within ten minutes is never told", async () => {
  const lost = { value: ["ada"] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  // A fresh start's bare ok: it clears an earlier process's row and proves nothing.
  expect(told).toEqual([{ state: "ok" }]);
  lost.value = [];
  await h.report(ctx, 5 * MIN);
  lost.value = ["ada"];
  await h.report(ctx, 8 * MIN);
  await h.report(ctx, 15 * MIN);
  expect(told).toEqual([{ state: "ok" }]);
});

test("ending the listen clears the row with a bare ok, and a later listen that sees the app back proves the recovery", async () => {
  const lost = { value: ["ada"] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  expect(told.at(-1)).toMatchObject({ state: "degraded" });
  await h.clear(ctx);
  expect(told.at(-1)).toEqual({ state: "ok" });
  // A claim handoff in the same worker: the next listen sees the owed app connected, which is the recovery.
  const again = new AppsHealth();
  await again.report({ ...ctx, db: { query: async () => ({ rows: [{ agent: "ada", state: "connected" }] }) } } as unknown as HostApi, 12 * MIN);
  expect(told.at(-1)).toEqual({ state: "ok", evidence: "every Slack app and delivery that failed works again" });
});

test("an app whose socket never opens is reported even though it left no problem row", async () => {
  // A problem row is the card's explanation, never the condition of being lost: the apps table alone says which were proven and
  // are not connected now. `bo` fails to open its socket, so it has no problem row; `ada` has one.
  const { ctx, told } = world({ value: ["ada", "bo"], details: { ada: "slack: apps.connections.open: internal_error" } });
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("bo") });
  expect(told.at(-1)).not.toHaveProperty("owner_action");
});

test("a stuck app carries its recorded problem and only an owner-fixable problem names an action", async () => {
  for (const [problem, action] of [
    ["Slack didn't accept the bot token (invalid_auth)", "reconnect"],
    ["can't tell whether the two tokens are one app: update and reinstall your Slack app (Update my app on the Slack setup page adds the bot scope users:read)", "reinstall"],
  ] as const) {
    resetHealth();
    const { ctx, told } = world({ value: ["ada"], details: { ada: problem } });
    const h = new AppsHealth();
    await h.report(ctx, 0);
    await h.report(ctx, 11 * MIN);
    expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining(problem), owner_action: { connection: "slack_app", action } });
  }
  resetHealth();
  const { ctx, told } = world({ value: ["ada"], details: { ada: "slack: apps.connections.open: internal_error" } });
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  expect(told.at(-1)).toMatchObject({ state: "degraded", detail: expect.stringContaining("internal_error") });
  expect(told.at(-1)).not.toHaveProperty("owner_action");
});

test("an app the owner removed is no reconnection: a bare ok clears the row, and the incident stays", async () => {
  const lost: { value: string[]; connected?: string[] } = { value: ["ada", "bo"] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  // bo removed; ada still lost and reported, then reconnects: bo never did, so this is no recovery.
  lost.value = ["ada"];
  await h.report(ctx, 12 * MIN);
  lost.value = [];
  lost.connected = ["ada"];
  await h.report(ctx, 13 * MIN);
  expect(told.at(-1)).toEqual({ state: "ok" });
});

test("each reconnection counts when it is seen, even if that app is removed before the last one comes back", async () => {
  const lost: { value: string[]; connected?: string[] } = { value: ["ada", "bo"] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  lost.value = ["bo"];
  lost.connected = ["ada"];
  await h.report(ctx, 12 * MIN);
  // ada removed after it was seen back; bo then reconnects: both recovered.
  lost.value = [];
  lost.connected = ["bo"];
  await h.report(ctx, 13 * MIN);
  expect(told.at(-1)).toEqual({ state: "ok", evidence: "every Slack app and delivery that failed works again" });
});

test("an app removed while owed, then back and reconnected, lets the evidence-bearing ok follow the bare one", async () => {
  const lost: { value: string[]; connected?: string[] } = { value: ["ada"] };
  const { ctx, told } = world(lost);
  const h = new AppsHealth();
  await h.report(ctx, 0);
  await h.report(ctx, 11 * MIN);
  lost.value = [];
  await h.report(ctx, 12 * MIN);
  expect(told.at(-1)).toEqual({ state: "ok" });
  lost.connected = ["ada"];
  await h.report(ctx, 13 * MIN);
  expect(told.at(-1)).toEqual({ state: "ok", evidence: "every Slack app and delivery that failed works again" });
});
