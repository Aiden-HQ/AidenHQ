import type { HostApi } from "@aidenhq/core-sdk";
import { afterEach, expect, test } from "bun:test";
import type { PoolClient } from "pg";
import { Health, tracked } from "../src/health.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// In legacy Ship's every PR pass timed out for hours and nothing said so. A pass that keeps failing for 15 minutes makes
// Ship report itself degraded (the kernel carries it to the fleet's settler: test/flows/module-api.test.ts). Only an observed
// recovery reports ok, carrying it as evidence: the pass succeeding, or its PR closing. A restart remembers what failed and what
// was told, so it never sends an ok it did not observe.

const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
let h: ShipWorld;
let client: PoolClient | undefined;
afterEach(() => {
  client?.release();
  client = undefined;
});

const REPO = "acme/api";
// Ship works acme/api: what `settings.read` answers.
const SETTINGS = { ship: { value: { defaults: "cautious", repos: { [REPO]: "cautious" } } } };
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
    host: async (fn: string, args: unknown) => (fn === "module.health" ? void told.push(args) : fn === "settings.read" ? SETTINGS : fn === "incident.open" ? { open: [] } : undefined),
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
  expect(told[1]).toEqual({ state: "ok", evidence: expect.stringMatching(/^acme\/api#7 passed at /) });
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
  expect(told[1]).toEqual({ state: "ok", evidence: "the round of acme/api#7: its pull request closed, so Ship no longer works it" });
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

test("a pass that recovers before Ship said it was degraded gives no evidence for a later degraded report", async () => {
  const { told, ctx, q } = await hostOf();
  const health = new Health();
  await health.failed(ctx.db, "acme/api#7", "boom");
  await health.passed(ctx.db, "acme/api#7");
  await health.failed(ctx.db, "acme/api#8", "boom");
  await q("update health_failing set since = since - interval '20 minutes'");
  await q("insert into adoptions (repo, number, state, via, head) values ('acme/api', 8, 'active', 'label', 'h1')");
  await health.report(ctx);
  await health.report(ctx);
  expect(told).toEqual([{ state: "degraded", detail: expect.stringContaining("acme/api#8") }]);
});

test("refused merges are degraded while any is left; their end is told as ok with what was observed", async () => {
  const { told, ctx } = await hostOf();
  const health = new Health();
  const refused = (words: string) => ({ state: "degraded" as const, what: words, detail: `1 PR merge refused by GitHub (asked again hourly); acme/api#7: ${words}` });
  await health.report(ctx, refused("403 no workflows permission"));
  await health.report(ctx, refused("403 no workflows permission"));
  await health.report(ctx, refused("405 a branch rule"));
  expect(told).toEqual([
    { state: "degraded", detail: expect.stringContaining("403 no workflows permission") },
    { state: "degraded", detail: expect.stringContaining("405 a branch rule") },
  ]);
  await health.report(ctx);
  expect(told[2]).toEqual({ state: "ok", evidence: expect.stringContaining("no merge GitHub refused is left") });
  await health.report(ctx);
  expect(told).toHaveLength(3);
});

test("a kernel that refuses Ship's health report never breaks the round it follows: the batch's effects come back, said once", async () => {
  const { ctx, q } = await hostOf();
  // Today's kernel: a degraded report is taken, an ok carrying evidence is refused.
  const asked: unknown[] = [];
  const refusing = {
    ...ctx,
    host: async (fn: string, args: { state?: string }) => {
      if (fn === "settings.read") return SETTINGS;
      if (fn === "incident.open") return { open: [] };
      if (fn !== "module.health") return undefined;
      asked.push(args);
      if (args.state === "ok") throw new Error('bad arguments for module.health: Unrecognized key: "evidence"');
    },
  } as unknown as HostApi;
  const health = new Health();
  const said: string[] = [];
  const log = console.error;
  console.error = (m: string) => void said.push(m);
  try {
    // A failing pass reported degraded, then its success reported ok: both refused, neither escapes the batch.
    await expect(tracked("ship.on_github", { events: [prEvent(7)] }, refusing, () => Promise.reject(new Error("boom")), health)).rejects.toThrow("boom");
    await q("update health_failing set since = since - interval '16 minutes'");
    const merge = [{ kind: "call", tool: "pr_merge", args: { repo: REPO, number: 7, head: "h1" } }];
    expect(await tracked("ship.on_github", { events: [prEvent(8)] }, refusing, async () => merge, health)).toEqual(merge);
    expect(await tracked("ship.on_github", { events: [prEvent(7)] }, refusing, async () => merge, health)).toEqual(merge);
    expect(await tracked("ship.on_github", { events: [prEvent(7)] }, refusing, async () => merge, health)).toEqual(merge);
  } finally {
    console.error = log;
  }
  // The recovery was told (and refused) on each batch after it, said once; the batches went on.
  expect(asked).toEqual([{ state: "degraded", detail: expect.stringContaining("acme/api#7") }, { state: "ok", evidence: expect.stringMatching(/^acme\/api#7 passed at /) }, { state: "ok", evidence: expect.stringMatching(/^acme\/api#7 passed at /) }]);
  expect(said.filter((m) => m.includes("could not be reported"))).toHaveLength(1);
});

test("after an upgrade, what the release before told is unknown: the first pass that succeeds clears it, with that evidence", async () => {
  const { told, ctx } = await hostOf();
  const health = new Health();
  await health.report(ctx);
  expect(told).toEqual([]);
  await health.passed(ctx.db, "acme/api#7");
  await health.report(ctx);
  expect(told).toEqual([{ state: "ok", evidence: expect.stringMatching(/^acme\/api#7 passed at /) }]);
});

test("a failing PR with no row yet stays failing; one on a repo Ship is now off for is retired with that evidence", async () => {
  const { told, ctx, q } = await hostOf();
  const health = new Health();
  await health.failed(ctx.db, "acme/api#41", "boom");
  await q("update health_failing set since = since - interval '16 minutes'");
  await health.report(ctx);
  expect(told).toEqual([{ state: "degraded", detail: expect.stringContaining("acme/api#41") }]);
  await health.report(ctx, undefined, (repo) => repo !== "acme/api");
  expect(told[1]).toEqual({ state: "ok", evidence: "acme/api#41: Ship no longer works acme/api" });
});

test("while whether GitHub refuses a merge is unknown, no ok is claimed, whatever was reported last", async () => {
  const { told, ctx, q } = await hostOf();
  const health = new Health();
  await health.failed(ctx.db, "acme/api#7", "boom");
  await q("update health_failing set since = since - interval '16 minutes'");
  await health.report(ctx);
  await health.passed(ctx.db, "acme/api#7");
  await health.report(ctx, "unknown");
  expect(told).toHaveLength(1);
  await health.report(ctx);
  expect(told[1]).toEqual({ state: "ok", evidence: expect.stringMatching(/^acme\/api#7 passed at /) });
});

test("paused, whether GitHub still refuses a merge is unknown: no ok is claimed for the refusals until Ship works again", async () => {
  const { told, ctx, q } = await hostOf();
  const health = new Health();
  await q("update adoptions set refused = '403 no workflows permission', refused_at = now() where number = 7");
  const paused = { ...ctx, host: async (fn: string, args: unknown) => (fn === "settings.read" ? { ...SETTINGS, ship_paused: { value: true } } : ctx.host(fn, args)) } as unknown as HostApi;
  await tracked("ship.on_github", { events: [prEvent(7)] }, ctx, async () => [], health);
  expect(told).toEqual([{ state: "degraded", detail: expect.stringContaining("403 no workflows permission") }]);
  await tracked("ship.on_github", { events: [prEvent(7)] }, paused, async () => [], health);
  expect(told).toHaveLength(1);
});

test("a PR's pass that succeeds by any path ends every failing pass of that PR", async () => {
  const { told, ctx, q } = await hostOf();
  const health = new Health();
  await health.failed(ctx.db, "the round of acme/api#7", "boom");
  await health.failed(ctx.db, "quiet PR acme/api#7", "boom");
  await health.failed(ctx.db, "the round of acme/api#8", "boom");
  await q("update health_failing set since = since - interval '16 minutes'");
  await health.report(ctx);
  await health.passed(ctx.db, "acme/api#7");
  expect((await q("select key from health_failing order by key")).rows).toEqual([{ key: "the round of acme/api#8" }]);
  expect(told).toHaveLength(1);
});
