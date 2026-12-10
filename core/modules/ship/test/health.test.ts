import type { HostApi } from "@aidenhq/core-sdk";
import { afterEach, expect, test } from "bun:test";
import type { PoolClient } from "pg";
import { Health, tracked } from "../src/health.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// In legacy Ship's every PR pass timed out for hours and nothing said so. A pass that keeps failing for 15 minutes makes
// Ship report itself degraded (the kernel carries it to the fleet's settler: test/flows/host-api.test.ts). Only an observed
// recovery reports ok: the pass succeeding, or its PR leaving Ship. A restart remembers both what failed and what was told.

const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
let h: ShipWorld;
let client: PoolClient | undefined;
afterEach(() => {
  client?.release();
  client = undefined;
});

const REPO = "acme/api";
const prEvent = (n: number) => ({ position: String(n), kind: "check_run.completed", body: { resource: REPO, data: { prs: [n] } } });

/** A host whose database is Ship's schema, recording what it tells the kernel. */
async function hostOf() {
  h = await fresh();
  client = await h.db.owner.pool.connect();
  await client.query("set search_path to mod_ship");
  const c = client;
  const told: unknown[] = [];
  const ctx = {
    db: { query: (sql: string, args?: unknown[]) => c.query(sql, args) },
    host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : undefined),
  } as unknown as HostApi;
  await c.query("insert into adoptions (repo, number, state, via, head) values ($1, 7, 'active', 'label', 'h1')", [REPO]);
  return { told, ctx, q: (sql: string) => c.query(sql) };
}

test("a PR pass failing for 15 minutes is reported degraded once; a restart repeats nothing; its next success reports ok", async () => {
  const { told, ctx, q } = await hostOf();
  const h1 = new Health();
  // Never told anything and nothing failing: an ok at start would clear nothing, so nothing is said.
  await h1.report(ctx);
  expect(told).toEqual([]);
  await h1.failed(ctx.db, "acme/api#7", new Error("github pr_state: rate_limited: GitHub's budget for this read is used up"));
  await h1.report(ctx);
  expect(told).toEqual([]);
  await q("update health_failing set since = since - interval '16 minutes'");
  await h1.failed(ctx.db, "acme/api#7", new Error("github pr_state: rate_limited: still"));
  await h1.report(ctx);
  await h1.report(ctx);
  expect(told).toEqual([{ state: "degraded", detail: expect.stringMatching(/^1 failing for 15\+ min; acme\/api#7: 2 passes failed since .*the latest: github pr_state: rate_limited: still$/) }]);
  // A restarted worker starts from what is stored: no ok it never observed, no repeat of the degraded state.
  const h2 = new Health();
  await h2.report(ctx);
  expect(told).toHaveLength(1);
  await h2.passed(ctx.db, "acme/api#7");
  await h2.report(ctx);
  expect(told[1]).toEqual({ state: "ok" });
});

test("a failing PR that leaves Ship is an observed recovery: its failures are dropped and ok is reported", async () => {
  const { told, ctx, q } = await hostOf();
  const health = new Health();
  await health.failed(ctx.db, "the round of acme/api#7", "boom");
  await q("update health_failing set since = since - interval '20 minutes'");
  await health.report(ctx);
  expect(told).toEqual([{ state: "degraded", detail: expect.stringContaining("the round of acme/api#7") }]);
  await q("update adoptions set state = 'closed' where number = 7");
  await health.report(ctx);
  expect(told[1]).toEqual({ state: "ok" });
  expect((await q("select key from health_failing")).rows).toEqual([]);
});

test("a subscriber batch counts toward its PRs' passes: a failure is rethrown and recorded, a success clears it", async () => {
  const { ctx, q } = await hostOf();
  const health = new Health();
  const boom = () => Promise.reject(new Error("github pr_state: rate_limited"));
  await expect(tracked("ship.on_github", { events: [prEvent(7)] }, ctx, boom, health)).rejects.toThrow("rate_limited");
  await q("update health_failing set since = since - interval '15 minutes'");
  expect((await health.state(ctx.db)).state).toBe("degraded");
  await tracked("ship.on_github", { events: [prEvent(7)] }, ctx, async () => [], health);
  expect(await health.state(ctx.db)).toEqual({ state: "ok" });
});

test("a pass waiting for a reset the vendor named is not a failing pass, however long it waits", async () => {
  const { ctx, q } = await hostOf();
  const health = new Health();
  const wait = Object.assign(new Error("pr_state failed: rate_limited: used up; resets at 2026-12-09T06:52:25.000Z"), { name: "RetryAt", at: Date.now() + 10 * 60_000 });
  for (let i = 0; i < 5; i++) await tracked("ship.on_github", { events: [prEvent(7)] }, ctx, async () => Promise.reject(wait), health).catch(() => undefined);
  expect((await q("select key from health_failing")).rows).toEqual([]);
});
