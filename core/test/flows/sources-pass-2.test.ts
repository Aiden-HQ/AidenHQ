import { HISTORY_ALL_DAYS, type ScopeDecl, type SourceDecl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { type AgentId } from "../../src/kinds/index.ts";
import { accountLimit, backoff } from "../../src/sources/index.ts";
import { fleetStatus } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { fakeVendor, type FakeVendor } from "../fixtures/fake-source.ts";
import { memVault, objectOf, testDecl } from "../fixtures/source-world.ts";
import { until } from "../until.ts";
import { boardPart } from "../../src/board/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Opts = { cursor?: "time" | "token"; historyDays?: number; overlapMs?: number; pageSize?: number; scopes?: ScopeDecl[]; bulk?: boolean; decl?: Partial<SourceDecl>; origin?: string; ops?: boolean; review?: ReviewHook };
async function setup(o: Opts = {}) {
  const ref: { w?: World } = {};
  const now = () => new Date(Date.now() + (ref.w?.clock.offsetMs ?? 0));
  const overlapMs = o.overlapMs ?? HOUR;
  const vendor = fakeVendor({ cursor: o.cursor ?? "time", overlapMs, pageSize: o.pageSize ?? 2, now });
  if (o.scopes) vendor.scopes = o.scopes;
  const needs = { bulk: o.bulk ?? false, features: new Set(["intake"]), appSources: [] as string[] };
  const decl = testDecl({ cursor: o.cursor ?? "time", overlapMs, historyDays: o.historyDays ?? 0, ...o.decl });
  const w = await world({
    sources: {
      loaded: [{ module: "test", connection: "test", decl }],
      calls: vendor.calls,
      vault: memVault(),
    },
    sourceNeeds: { bulkIngest: async () => needs.bulk, enabled: async () => ({ features: [...needs.features], appSources: needs.appSources }) },
    ...(o.ops ? { review: async () => ({ decision: "approve" as const, reason: "checked" }) } : {}),
    ...(o.origin ? { parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" }, origin: o.origin } } : {}),
    ...(o.review ? { review: o.review } : {}),
  });
  ref.w = w;
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [w.ws]);
  });
  const api = w.core.sources;
  if (!api) throw new Error("the sources runner is not wired");
  const scope = async (name = "c1") => (await w.q("select * from core.source_scopes where scope = $1", [name]))[0];
  const events = async () => (await w.q("select source_id from events.log where source = 'test' order by position")).map((r) => objectOf(String(r.source_id)));
  const coreEvents = (kind: string) => w.q("select body from events.log where kind = $1", [kind]);
  // Idle after at least one pass: started, not running, and polled once when live.
  const idle = (name = "c1") =>
    until(`scope ${name} is idle`, async () => {
      const s = await scope(name);
      return s && s.live_run === null && s.state !== "starting" && (s.state !== "live" || s.covered_to !== null) && s;
    });
  // Passes until the scope owes nothing: no debt, no recovery walk, no pass running.
  const settled = (name = "c1") =>
    until(`scope ${name} owes nothing`, async () => {
      const sc = await scope(name);
      if (sc && sc.state === "live" && sc.owed_from === null && sc.resync === null && sc.live_run === null) return sc;
      await nextPass(name);
      return undefined;
    });
  // Moves the clock past the scope's next pass and waits for that pass to finish.
  const nextPass = async (name = "c1") => {
    await idle(name);
    const before = Number((await scope(name)).runs);
    w.clock.offsetMs += 2 * MIN;
    await api.due();
    await until(`another pass of ${name}`, async () => {
      const s = await scope(name);
      return Number(s.runs) > before && s.live_run === null;
    });
  };
  return {
    w,
    vendor,
    needs,
    api,
    scope,
    events,
    coreEvents,
    idle,
    nextPass,
    settled,
    now,
    connect: () => api.connect(w.ws, "test", "acct"),
    dispositions: () => w.q("select outcome, why, detail, resolved_at from core.dispositions order by at"),
  };
}
type S = Awaited<ReturnType<typeof setup>>;
async function run(o: Opts, fn: (s: S, v: FakeVendor) => Promise<void>) {
  const s = await setup(o);
  try {
    await fn(s, s.vendor);
  } finally {
    await s.w.close();
  }
}

const three = ["c1", "c2", "c3"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] }));
const account = async (s: S) => (await s.w.q("select paused_until, limits, max_passes from core.source_accounts where source = 'test' and account = 'acct'"))[0];
const fetchesOf = (v: FakeVendor, scope: string) => v.log.filter((l) => l.startsWith(`fetch:${scope}:`)).length;
const stewardOf = async (s: S) => {
  const steward = await s.w.agent("steward", true);
  await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'fleet_operate')", [s.w.ws, steward]);
  return steward;
};
async function fleetOp(s: S, steward: AgentId, args: unknown): Promise<ToolResult> {
  const results: ToolResult[] = [];
  s.w.bodies.set(steward, async (ctx) => (results.push(await ctx.tool("op", { connection: "core", tool: "fleet_operate", args })), {}));
  const t = await s.w.task(steward, { title: "Fleet Ops: source account" });
  await until("the fleet operation's result", async () => results.length > 0);
  await s.w.settled(t);
  return results[0]!;
}

// The live storm (12-09): each limit moved every sibling scope's next_at in one statement, thousands of rows locked in heap
// order, and two passes meeting the limit at once deadlocked on each other's rows; queued runs then woke into the pause and
// ended as empty passes, and when it ended every scope was due at once.
test("a rate limit pauses the account, not its scopes: no sibling is read before the pause ends, and passes resume one at a time", () =>
  run({ scopes: three }, async (s, v) => {
    await s.connect();
    for (const c of ["c1", "c2", "c3"]) await s.idle(c);
    await s.w.q("update core.source_scopes set next_at = now() + interval '30 minutes' where scope in ('c2', 'c3')");
    await s.w.q("update core.source_scopes set next_at = now() where scope = 'c1'");
    const siblingsDue = (await s.w.q("select scope, next_at from core.source_scopes where scope in ('c2', 'c3') order by scope")).map((r) => String(r.next_at));
    // The module says who spent the vendor's budget; the scope's error carries it.
    v.script.push(() => ({ rateLimited: { retryAfterMs: 2 * HOUR, why: "requests this window: c9 812" } }));
    s.w.clock.offsetMs += MIN;
    await until("c1 was limited", async () => (await s.scope("c1")).last_error === "rate limited: requests this window: c9 812");
    const a = await until("the account was paused", async () => (await account(s))?.paused_until && account(s));
    expect(new Date(a.paused_until).getTime() - s.now().getTime()).toBeGreaterThan(2 * HOUR - 2 * MIN);
    expect(a).toMatchObject({ limits: 1, max_passes: 1 });
    // One account write: the siblings' rows were not touched.
    expect((await s.w.q("select scope, next_at from core.source_scopes where scope in ('c2', 'c3') order by scope")).map((r) => String(r.next_at))).toEqual(siblingsDue);
    expect((await s.scope("c2")).last_error).toBeNull();
    // The siblings fall due inside the pause: none is started, and no empty pass is recorded for them.
    const before = { c2: fetchesOf(v, "c2"), c3: fetchesOf(v, "c3"), runs: (await s.w.q("select count(*)::int as n from src_meta.ingest_run where source = 'test'"))[0].n };
    s.w.clock.offsetMs += HOUR;
    await s.api.due();
    await s.api.due();
    expect({ c2: fetchesOf(v, "c2"), c3: fetchesOf(v, "c3") }).toEqual({ c2: before.c2, c3: before.c3 });
    expect((await s.w.q("select count(*)::int as n from src_meta.ingest_run where source = 'test'"))[0].n).toBe(before.runs);
    expect((await s.w.q("select count(*)::int as n from core.source_scopes where live_run is not null"))[0].n).toBe(0);
    // After the pause every scope is read again, and the good pages lift the run of limits and widen the bound.
    s.w.clock.offsetMs += 2 * HOUR;
    await until("the siblings were read after the pause", async () => fetchesOf(v, "c2") > before.c2 && fetchesOf(v, "c3") > before.c3);
    await until("the bound widened", async () => {
      const now = await account(s);
      return now.limits === 0 && (now.max_passes === null || now.max_passes > 1);
    });
  }), 30_000);

test("a fleet pause holds every scope of the account until its expiry; resume lets the next pass run", () =>
  run({ scopes: three, ops: true }, async (s, v) => {
    await s.connect();
    for (const c of ["c1", "c2", "c3"]) await s.idle(c);
    const steward = await stewardOf(s);
    const before = { c1: fetchesOf(v, "c1"), c2: fetchesOf(v, "c2"), c3: fetchesOf(v, "c3") };
    const expiry = new Date(s.now().getTime() + 6 * HOUR).toISOString();
    expect(await fleetOp(s, steward, { op: "pause_source", source: "test", account: "acct", scope: "c1", expiry, reason: "runaway ingest" })).toMatchObject({ kind: "ok" });
    const a = await until("the account was paused", async () => (await account(s))?.paused_until && account(s));
    expect(new Date(a.paused_until).toISOString()).toBe(expiry);
    // What the pause leaves unread is owed from each scope's coverage (less the overlap), read back once it ends.
    for (const sc of await s.w.q("select covered_to, owed_from from core.source_scopes order by scope")) {
      expect(new Date(sc.owed_from).getTime()).toBe(new Date(sc.covered_to).getTime() - HOUR);
    }
    // Every scope falls due inside the pause: none is started, and no empty pass is recorded.
    await s.w.q("update core.source_scopes set next_at = now()");
    s.w.clock.offsetMs += HOUR;
    await s.api.due();
    await s.api.due();
    expect({ c1: fetchesOf(v, "c1"), c2: fetchesOf(v, "c2"), c3: fetchesOf(v, "c3") }).toEqual(before);
    expect((await s.w.q("select count(*)::int as n from core.source_scopes where live_run is not null"))[0].n).toBe(0);
    // Resume clears the pause and every scope is read again at its next_at, well before the expiry.
    expect(await fleetOp(s, steward, { op: "resume_source", source: "test", account: "acct", scope: "c1", reason: "the vendor is healthy again" })).toMatchObject({ kind: "ok" });
    expect((await account(s)).paused_until).toBeNull();
    await until("every scope was read after the resume", async () => {
      await s.api.due();
      return (["c1", "c2", "c3"] as const).every((c) => fetchesOf(v, c) > before[c]);
    });
    for (const c of ["c1", "c2", "c3"]) await s.settled(c);
  }), 30_000);

test("a fleet resync_source re-baselines one scope: the settler's card names it, an empty scope rebuilds with bulk ingest, and a non-settler or a scope with nothing to resync is refused", () => {
  const cards: unknown[] = [];
  return run(
    {
      historyDays: 7,
      review: async (r) => {
        cards.push(r.write.args);
        return { decision: "approve" as const, reason: "checked" };
      },
    },
    async (s, v) => {
      await s.connect();
      await s.idle("c1");
      const steward = await stewardOf(s);
      const other = await s.w.agent("other");
      await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'fleet_operate')", [s.w.ws, other]);
      const args = { op: "resync_source", source: "test", account: "acct", scope: "c1", reason: "the writer fix is live" };
      expect(await fleetOp(s, other, args)).toMatchObject({ kind: "refused", code: "not_the_settler" });
      expect(cards).toEqual([]);
      // The scope holds no rows yet: its rebuild walks history and restores the bulk writes that walk needs.
      const at = s.now().getTime() - DAY;
      v.items.push({ id: "u-old", at, scope: "c1", seq: ++v.seq, item: { at: new Date(at).toISOString(), table: "users", row: { user_id: "u-old", handle: null } } });
      v.items.push({ id: "m-old", at, scope: "c1", seq: ++v.seq, item: { at: new Date(at).toISOString(), table: "message", row: { channel_id: "c1", ts: "m-old", text: null, sent_at: new Date(at).toISOString(), deleted: false } } });
      expect(await fleetOp(s, steward, args)).toMatchObject({ kind: "ok" });
      expect(cards).toContainEqual(expect.objectContaining({ bound: expect.objectContaining({ sentence: expect.stringContaining("test/acct (scope c1)") }) }));
      expect((await s.scope()).state).toBe("history");
      expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
      s.needs.bulk = true;
      await s.api.due();
      await until("the rebuild walk ends", async () => (await s.scope())?.state === "live" && (await s.scope()).live_run === null);
      expect(await s.w.q("select user_id from src_test.users")).toEqual([{ user_id: "u-old" }]);
      // The scope now holds rows and owes nothing: the same op names that as a refusal.
      expect(await fleetOp(s, steward, { ...args, reason: "again" })).toMatchObject({ kind: "failed", error: expect.stringContaining("nothing_to_resync") });
    },
  );
}, 30_000);

test("a fleet resync_source rechecks the settler's authority in the transaction that rebuilds the scope", () =>
  run({ historyDays: 7, review: async () => ({ decision: "approve" as const, reason: "checked" }) }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    const steward = await stewardOf(s);
    const start = v.calls.start;
    // The grant goes while the vendor answers the rebuild's cursor call: the transaction that applies it must see that.
    v.calls.start = async (...args) => {
      await s.w.q("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = 'fleet_operate'", [s.w.ws, steward]);
      return start(...args);
    };
    expect(await fleetOp(s, steward, { op: "resync_source", source: "test", account: "acct", scope: "c1", reason: "the writer fix is live" })).toMatchObject({ kind: "failed", error: expect.stringContaining("not_granted") });
    expect((await s.scope()).state).toBe("live");
  }), 30_000);

// The claim honours the bound: with the vendor holding every read open, no more passes of the account are in flight than its
// `max_passes`, however many of its scopes are due.
test("after a limit the account's passes in flight stay within its bound", () =>
  run({ scopes: ["c1", "c2", "c3", "c4", "c5", "c6"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] })) }, async (s, v) => {
    await s.connect();
    for (const c of ["c1", "c2", "c3", "c4", "c5", "c6"]) await s.idle(c);
    const fetch = v.calls.fetch;
    let open = 0;
    let most = 0;
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    v.calls.fetch = async (...args) => {
      open++;
      most = Math.max(most, open);
      try {
        await gate;
        return await fetch(...args);
      } finally {
        open--;
      }
    };
    await s.w.q("update core.source_accounts set max_passes = 2, limits = 1 where source = 'test' and account = 'acct'");
    s.w.clock.offsetMs += 2 * HOUR;
    await s.api.due();
    await until("two passes read", async () => open === 2 || undefined);
    await s.api.due();
    await s.api.due();
    expect(most).toBe(2);
    expect((await s.w.q("select count(*)::int as n from core.source_scopes where live_run is not null"))[0].n).toBe(2);
    release();
    // Each good page widens the bound by one, so the rest follow.
    await until("every scope was read again", async () => (await s.w.q("select count(*)::int as n from core.source_scopes where live_run is null and covered_to > $1", [new Date(s.now().getTime() - MIN)]))[0].n === 6 || undefined);
    expect((await account(s)).limits).toBe(0);
  }), 30_000);

// A pass meeting the limit holds only its own scope row and then the account's: it never waits on a sibling's row (here held by
// another transaction, as a sibling's pass or a reconcile would), so no two passes can wait on each other.
test("a rate limit never waits on a sibling's scope row", () =>
  run({ scopes: three }, async (s, v) => {
    await s.connect();
    for (const c of ["c1", "c2", "c3"]) await s.idle(c);
    await s.w.q("update core.source_scopes set next_at = now() + interval '30 minutes' where scope in ('c2', 'c3')");
    await s.w.q("update core.source_scopes set next_at = now() where scope = 'c1'");
    v.script.push(() => ({ rateLimited: { retryAfterMs: HOUR } }));
    const held = await s.w.db.owner.pool.connect();
    try {
      await held.query("begin");
      await held.query("select 1 from core.source_scopes where scope in ('c2', 'c3') order by scope for update");
      s.w.clock.offsetMs += MIN;
      await until("c1 was limited while its siblings' rows were held", async () => (await s.scope("c1")).last_error === "rate limited" && (await account(s))?.paused_until !== null);
    } finally {
      await held.query("rollback");
      held.release();
    }
  }), 30_000);

test("an account's wait: the vendor's Retry-After, else a backoff per limit in a row; one decrease per pause", () => {
  const now = new Date("2026-12-09T04:00:00Z");
  const at = (ms: number) => new Date(now.getTime() + ms);
  const first = accountLimit({ pausedUntil: null, limitedUntil: null, limits: 0, maxPasses: null }, { now, retryAfterMs: undefined, slow: true, running: 30 });
  expect(first).toEqual({ pausedUntil: at(30_000), limitedUntil: at(30_000), limits: 1, maxPasses: 15 });
  // Passes already in flight meet the same limit inside the pause: the wait stands, nothing more is halved or counted.
  expect(accountLimit(first, { now: at(1000), retryAfterMs: undefined, slow: true, running: 29 })).toEqual(first);
  // One met inside the pause with a longer Retry-After extends the same window: a later answer inside it is still that limit.
  const longer = accountLimit(first, { now: at(1000), retryAfterMs: 2 * MIN, slow: true, running: 29 });
  expect(longer).toEqual({ pausedUntil: at(121_000), limitedUntil: at(121_000), limits: 1, maxPasses: 15 });
  expect(accountLimit(longer, { now: at(60_000), retryAfterMs: undefined, slow: true, running: 20 })).toEqual(longer);
  // The next limit after the pause doubles the wait and halves again.
  const second = accountLimit(first, { now: at(40_000), retryAfterMs: undefined, slow: true, running: 15 });
  expect(second).toEqual({ pausedUntil: at(100_000), limitedUntil: at(100_000), limits: 2, maxPasses: 7 });
  // The vendor's own wait wins, and a pause asked on a good page neither counts nor narrows, but its end is kept.
  expect(accountLimit(second, { now: at(200_000), retryAfterMs: 5 * MIN, slow: true, running: 7 })).toEqual({ pausedUntil: at(200_000 + 5 * MIN), limitedUntil: at(200_000 + 5 * MIN), limits: 3, maxPasses: 3 });
  const polite = accountLimit({ pausedUntil: null, limitedUntil: null, limits: 0, maxPasses: null }, { now, retryAfterMs: 2 * HOUR, slow: false, running: 4 });
  expect(polite).toEqual({ pausedUntil: at(2 * HOUR), limitedUntil: at(2 * HOUR), limits: 0, maxPasses: null });
  // A real limit inside a pause asked on a good page is still the first limit: it counts and narrows, and the vendor's
  // longer window stands rather than being shortened to this limit's backoff.
  expect(accountLimit(polite, { now: at(1000), retryAfterMs: undefined, slow: true, running: 4 })).toEqual({ pausedUntil: at(2 * HOUR), limitedUntil: at(2 * HOUR), limits: 1, maxPasses: 2 });
  // A vendor answer shorter than the window already running never shortens it.
  expect(accountLimit(polite, { now: at(1000), retryAfterMs: 30_000, slow: false, running: 4 })).toEqual(polite);
});

test("a module holding its own scope back (yieldMs) delays that scope only, never the account's others", () =>
  run({ scopes: ["c1", "c2"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] })) }, async (s, v) => {
    await s.connect();
    for (const c of ["c1", "c2"]) await s.idle(c);
    await s.w.q("update core.source_scopes set next_at = now() + interval '30 minutes' where scope = 'c2'");
    await s.w.q("update core.source_scopes set next_at = now() where scope = 'c1'");
    v.script.push(() => ({ page: { items: [], done: true, unread: true, yieldMs: 2 * HOUR } }));
    s.w.clock.offsetMs += MIN;
    await until("c1 held back", async () => new Date((await s.scope("c1")).next_at).getTime() - s.now().getTime() > 2 * HOUR - 2 * MIN);
    expect(new Date((await s.scope("c2")).next_at).getTime() - s.now().getTime()).toBeLessThan(HOUR);
  }), 30_000);

test("a baseline walk that yields waits on its own clock while the scope's live walk reads on in the same pass", () =>
  run({ historyDays: HISTORY_ALL_DAYS, pageSize: 2 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let i = 0; i < 5; i++) v.add("c1", `m${i}`, t0 - 1000 * (i + 1));
    // Every history read yields (a rate floor); live reads are the vendor's own.
    const hold = (from: { page?: string }, mode: "live" | "history") => {
      v.script.unshift(hold);
      return mode === "history" ? { page: { items: [], done: false, next: { kind: "time" as const, high: new Date(t0).toISOString(), ...(from.page ? { page: from.page } : {}) }, yieldMs: 3 * HOUR, unread: true as const } } : undefined;
    };
    v.script.push(hold);
    await s.connect();
    await until("the pass ended with the baseline held back", async () => {
      const sc = await s.scope();
      return sc.live_run === null && sc.state === "history" && new Date(sc.next_at).getTime() - s.now().getTime() > 2 * HOUR && sc;
    });
    const modes = v.log.filter((l) => l.startsWith("fetch:")).map((l) => l.split(":")[2]);
    expect(modes.filter((m) => m === "history")).toHaveLength(1);
    // Live read every page after the baseline yielded, in the same pass.
    expect(modes.lastIndexOf("live")).toBeGreaterThan(modes.indexOf("history"));
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(5);
  }), 30_000);

test("a pause asked on a good page holds the account's other scopes too, and a sibling's pass does not end it early", () =>
  run({ scopes: ["c1", "c2"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] })) }, async (s, v) => {
    await s.connect();
    for (const c of ["c1", "c2"]) await s.idle(c);
    await s.w.q("update core.source_scopes set next_at = now() + interval '30 minutes' where scope = 'c2'");
    await s.w.q("update core.source_scopes set next_at = now() where scope = 'c1'");
    v.script.push(() => ({ page: { items: [], done: true, unread: true, retryAfterMs: 2 * HOUR } }));
    s.w.clock.offsetMs += MIN;
    await until("c1 paused", async () => new Date((await s.scope("c1")).next_at).getTime() - s.now().getTime() > 2 * HOUR - 2 * MIN);
    const a = await account(s);
    expect(new Date(a.paused_until).getTime() - s.now().getTime()).toBeGreaterThan(2 * HOUR - 2 * MIN);
    // A pause the vendor asked for on a good page is not a limit: it neither counts nor narrows the account.
    expect(a).toMatchObject({ limits: 0, max_passes: null });
    const c2 = fetchesOf(v, "c2");
    s.w.clock.offsetMs += HOUR;
    await s.api.due();
    expect(fetchesOf(v, "c2")).toBe(c2);
  }), 30_000);

test("a faster cadence a reconcile declares holds from then, not after the old wait; a slower one waits its turn", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"], everyMs: DAY }, { scope: "once", retire: "keep", requiredBy: ["intake"], everyMs: 0 }] }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await until("the one-time pass finished", async () => (await s.scope("once"))?.next_at === null && (await s.scope("once")).state === "live");
    const before = new Date((await s.scope("c1")).next_at).getTime();
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"], everyMs: HOUR }, { scope: "once", retire: "keep", requiredBy: ["intake"], everyMs: HOUR }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    for (const name of ["c1", "once"]) expect(new Date((await s.scope(name)).next_at).getTime()).toBeLessThanOrEqual(s.now().getTime() + HOUR);
    expect(before).toBeGreaterThan(s.now().getTime() + HOUR);
    // Slower again: the hour already set stands until the next pass.
    const hour = new Date((await s.scope("c1")).next_at).getTime();
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"], everyMs: DAY }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect(new Date((await s.scope("c1")).next_at).getTime()).toBe(hour);
  }), 30_000);

// The Jira scopes the 12-09 review read as stale were one-time history walks that had finished (`every_ms` 0, no next pass);
// Slack's thousands that really stopped (their connection lost its credential) carried no error and were listed nowhere.
test("a scope due over an hour ago that never ran is listed with why; a finished one-time scope is not", () =>
  run({ historyDays: 2, scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "once", retire: "keep", requiredBy: ["intake"], everyMs: 0 }] }, async (s, v) => {
    v.add("once", "old", s.now().getTime() - DAY);
    await s.connect();
    await s.idle("c1");
    await until("the one-time walk finished", async () => {
      const o = await s.scope("once");
      return o?.state === "live" && o.live_run === null && o.next_at === null;
    });
    await s.w.q("update core.connections set status = 'needs_connect' where name = 'test'");
    s.w.clock.offsetMs += 3 * HOUR;
    await s.api.due();
    const f = await s.w.tx((x) => fleetStatus(x.tx, x.ws, s.now()));
    expect(f.failing_sources.items.map((r) => [r.scope, r.last_error, r.connected, r.overdue_since !== null])).toEqual([["c1", null, false, true]]);
  }), 30_000);

test("consecutive authorization refusals back off into one needs-authorization state; a good pass or a reconnect resumes", () =>
  run({ origin: "https://board.example" }, async (s, v) => {
    await s.connect();
    await s.idle();
    const duePass = () => duePassOf(s);
    // A transient failure and a rate limit never start the authorization backoff: the scope keeps polling at its cadence.
    v.script.push(() => "throw");
    await duePass();
    v.script.push(() => ({ rateLimited: {} }));
    await duePass();
    expect((await s.scope()).state).toBe("live");
    expect((await s.scope()).auth).toBeNull();
    // Two refusals are under the bound: the scope still polls at its normal cadence and shows no waiting state yet.
    const sso = { cause: "sso" as const, message: "Access to the requested organization (agglayer) is blocked by SAML SSO.", url: "https://github.com/orgs/agglayer/sso" };
    v.script.push(() => ({ needsAuthorization: sso }));
    await duePass();
    v.script.push(() => ({ needsAuthorization: { cause: "expired" as const, message: "Bad credentials" } }));
    await duePass();
    expect((await s.scope()).state).toBe("live");
    // The second refusal named no page: the kernel fills the board's Connect dialog for the connection. It is stored so the
    // run can reach the bound, but the scope still polls at its cadence and the fleet read does not surface it yet.
    expect((await s.scope()).auth).toMatchObject({ cause: "expired", message: "Bad credentials", url: "https://board.example/#/connections?connect=test", fails: 2 });
    expect(new Date((await s.scope()).next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
    // The third refusal in a row (no good pass between) stops the normal cadence and exposes one waiting state, carrying
    // GitHub's own words and the page that fixes it.
    v.script.push(() => ({ needsAuthorization: sso }));
    await duePass();
    const waiting = await s.scope();
    expect(waiting.state).toBe("needs_authorization");
    expect(waiting.auth).toMatchObject({ cause: "sso", message: sso.message, url: sso.url, fails: 3 });
    expect(waiting.last_error).toBe(sso.message);
    const backoffMs = new Date(waiting.next_at).getTime() - s.now().getTime();
    expect(backoffMs).toBeGreaterThan(29 * MIN);
    expect(backoffMs).toBeLessThan(31 * MIN);
    // Its next try is on the backoff, not the pass cadence: five minutes later the scheduler spawns nothing.
    const runs = Number(waiting.runs);
    s.w.clock.offsetMs += 5 * MIN;
    await s.api.due();
    expect(Number((await s.scope()).runs)).toBe(runs);
    // The backed-off retry is refused again: the wait doubles.
    v.script.push(() => ({ needsAuthorization: sso }));
    await duePass();
    expect((await s.scope()).state).toBe("needs_authorization");
    const doubled = new Date((await s.scope()).next_at).getTime() - s.now().getTime();
    expect(doubled).toBeGreaterThan(59 * MIN);
    expect(doubled).toBeLessThan(61 * MIN);
    // A page its module read nothing for (the module held its own read back) is no answer: the scope still waits.
    v.script.push(() => ({ page: { items: [], done: true, unread: true, retryAfterMs: 30 * MIN } }));
    await duePass();
    expect((await s.scope()).state).toBe("needs_authorization");
    expect((await s.scope()).auth).toMatchObject({ cause: "sso", fails: 4 });
    // One good pass returns it to its normal cadence and clears the state.
    await duePass();
    const healthy = await s.scope();
    expect(healthy.state).toBe("live");
    expect(healthy.auth).toBeNull();
    expect(new Date(healthy.next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
    // Back to waiting, then an owner's reconnect clears it at once (no pass needed).
    for (let i = 0; i < 3; i++) {
      v.script.push(() => ({ needsAuthorization: sso }));
      await duePass();
    }
    expect((await s.scope()).state).toBe("needs_authorization");
    await s.connect();
    expect((await s.scope()).state).toBe("live");
    expect((await s.scope()).auth).toBeNull();
    expect(new Date((await s.scope()).next_at).getTime()).toBeLessThanOrEqual(s.now().getTime());
    // And an explicit reset does the same.
    for (let i = 0; i < 3; i++) {
      v.script.push(() => ({ needsAuthorization: sso }));
      await duePass();
    }
    expect((await s.scope()).state).toBe("needs_authorization");
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    expect((await s.scope()).state).toBe("live");
    expect((await s.scope()).auth).toBeNull();
    // Each refusal wrote its own failed pass carrying GitHub's own words.
    const refused = await s.w.q("select error from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' and error in ($1, $2)", [sso.message, "Bad credentials"]);
    expect(refused.length).toBe(10);
  }), 60_000);

// Moves the clock to the scope's next due pass and waits for it to finish.
async function duePassOf(s: S) {
  const s0 = await s.scope();
  const due = new Date(s0.next_at).getTime();
  if (due > s.now().getTime()) s.w.clock.offsetMs += due - s.now().getTime() + 1000;
  await s.api.due();
  await until("the due pass runs", async () => {
    const cur = await s.scope();
    return Number(cur.runs) > Number(s0.runs) && cur.live_run === null;
  });
}

test("an authorization refusal at start keeps the scope starting and backed off, and a reconnect starts it at once", () =>
  run({ origin: "https://board.example" }, async (s, v) => {
    const refused = { cause: "expired" as const, message: "no credential for acct" };
    v.startScript.push(() => ({ needsAuthorization: refused }));
    await s.connect();
    await until("the first start refused", async () => (await s.scope())?.auth !== null && (await s.scope()).live_run === null);
    expect(await s.scope()).toMatchObject({ state: "starting", live: null });
    for (let i = 0; i < 2; i++) {
      v.startScript.push(() => ({ needsAuthorization: refused }));
      await duePassOf(s);
    }
    // The third refusal in a row backs the scope off, still starting (it has no cursor to hold).
    const waiting = await s.scope();
    expect(waiting.state).toBe("starting");
    expect(waiting.auth).toMatchObject({ message: refused.message, fails: 3 });
    expect(new Date(waiting.next_at).getTime() - s.now().getTime()).toBeGreaterThan(29 * MIN);
    await s.connect();
    expect(new Date((await s.scope()).next_at).getTime()).toBeLessThanOrEqual(s.now().getTime());
    await duePassOf(s);
    expect(await s.scope()).toMatchObject({ state: "live", auth: null, fails: 0 });
  }), 30_000);
