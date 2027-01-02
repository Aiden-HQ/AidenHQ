import { HISTORY_ALL_DAYS } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { type AgentId } from "../../src/kinds/index.ts";
import { fleetStatus } from "../../src/work/index.ts";
import { type FakeVendor } from "../fixtures/fake-source.ts";
import type { FetchFrom, FetchResult } from "@aidenhq/core-sdk";
import { until } from "../until.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { MIN, HOUR, DAY, type S, run, account, duePassOf } from "../fixtures/sources-pass.ts";
const three = ["c1", "c2", "c3"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] }));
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

test("a fleet resync_source of a disconnected account is refused when filed, before the reviewer reads it", () => {
  const cards: unknown[] = [];
  return run(
    {
      historyDays: 7,
      review: async (r) => {
        cards.push(r.write.args);
        return { decision: "approve" as const, reason: "checked" };
      },
    },
    async (s) => {
      await s.connect();
      await s.idle("c1");
      const steward = await stewardOf(s);
      await s.api.disconnect(s.w.ws, "test", "acct");
      expect(await fleetOp(s, steward, { op: "resync_source", source: "test", account: "acct", scope: "c1", reason: "the writer fix is live" })).toMatchObject({ kind: "refused", code: "not_live" });
      expect(cards).toEqual([]);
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

test("a fleet resync_source on an absent scope leaves reconcile to decide, explains the bulk state in the card, and re-baselines a declared scope", () => {
  const cards: unknown[] = [];
  return run(
    {
      historyDays: 7,
      scopes: [{ scope: "feed", retire: "keep", requiredBy: ["intake"], historyDays: 0 }],
      coverage: { settings: [{ key: "acct_orgs", title: "Synced organizations" }, { key: "acct_coverage", title: "Warehouse coverage" }] },
      review: async (r) => {
        cards.push(r.write.args);
        return { decision: "approve" as const, reason: "checked" };
      },
    },
    async (s, v) => {
      await s.connect();
      await s.idle("feed");
      const steward = await stewardOf(s);
      const args = { op: "resync_source", source: "test", account: "acct", scope: "org:acme", reason: "the coverage settings were saved" };
      const off = await fleetOp(s, steward, args);
      expect(off).toMatchObject({ kind: "failed", error: expect.stringContaining('"Keep a saved copy"') });
      expect(cards.at(-1)).toMatchObject({ bound: { sentence: expect.stringContaining("the owner's choice, not a fault") } });
      // Keep a saved copy on and the scope now declared: prepare lets it through (no vendor call) and the resync reconciles,
      // creates the scope and walks its history.
      s.needs.bulk = true;
      await s.w.q("update core.connections set bulk_ingest = true where name = 'test'");
      const at = s.now().getTime() - DAY;
      v.add("org:acme", "m-old", at);
      v.scopes.push({ scope: "org:acme", retire: "keep", historyDays: 7 });
      expect(await fleetOp(s, steward, args)).toMatchObject({ kind: "ok" });
      expect(await s.scope("org:acme")).toMatchObject({ state: "history" });
      await s.api.due();
      await until("the new scope's history walk ends", async () => (await s.scope("org:acme"))?.state === "live" && (await s.scope("org:acme")).live_run === null);
      expect(await s.w.q("select ts from src_test.message where channel_id = 'org:acme'")).toEqual([{ ts: "m-old" }]);
      // Bulk off keeps scopes features require: a first required scope still reconciles, even with no stored scope of its stream.
      s.needs.bulk = false;
      await s.w.q("update core.connections set bulk_ingest = false where name = 'test'");
      v.scopes.push({ scope: "first:acme", retire: "keep", requiredBy: ["intake"], historyDays: 0 });
      expect(await fleetOp(s, steward, { ...args, scope: "first:acme" })).toMatchObject({ kind: "ok" });
      expect(await s.scope("first:acme")).toMatchObject({ state: "live" });
    },
  );
}, 30_000);

test("a fleet resync_source on an absent scope checks the settler's authority before reconciling", () =>
  run(
    {
      historyDays: 7,
      scopes: [{ scope: "feed", retire: "keep", requiredBy: ["intake"], historyDays: 0 }],
      review: async () => ({ decision: "approve" as const, reason: "checked" }),
    },
    async (s, v) => {
      // The kernel's first-tick reconcile lists every live account once, at any point; let it run before this account
      // exists so only the fleet resync's own listing is answered below.
      await s.w.core.pass();
      await s.connect();
      await s.api.due();
      await s.idle("feed");
      const steward = await stewardOf(s);
      const list = v.calls.scopes;
      // The grant goes while the vendor answers the listing: the reconciliation that creates the scope must see that.
      v.calls.scopes = async (...args) => {
        await s.w.q("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = 'fleet_operate'", [s.w.ws, steward]);
        return list(...args);
      };
      v.scopes.push({ scope: "org:acme", retire: "keep", historyDays: 7 });
      s.needs.bulk = true;
      await s.w.q("update core.connections set bulk_ingest = true where name = 'test'");
      expect(await fleetOp(s, steward, { op: "resync_source", source: "test", account: "acct", scope: "org:acme", reason: "the coverage settings were saved" })).toMatchObject({
        kind: "failed",
        error: expect.stringContaining("not_granted"),
      });
      expect(await s.scope("org:acme")).toBeUndefined();
    },
  ), 30_000);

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

// The bound is each account's own: with every read held open, two accounts' backlogs fill their own passes and a third account's
// scope, due last of all, still starts.
test("one account's backlog never holds up another's due scope", () =>
  run({ scopes: Array.from({ length: 10 }, (_, i) => ({ scope: `c${i}`, retire: "keep" as const, requiredBy: ["intake"] })) }, async (s, v) => {
    for (const a of ["busy", "second", "quiet"]) await s.api.connect(s.w.ws, "test", a);
    await until("every scope has been read", async () => {
      await s.api.due();
      return (await s.w.q("select count(*)::int as n from core.source_scopes where live_run is null and covered_to is not null"))[0].n === 30 || undefined;
    });
    const fetch = v.calls.fetch;
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    v.calls.fetch = async (...args) => (await gate, fetch(...args));
    const at = (minutes: number) => new Date(s.now().getTime() + minutes * MIN);
    try {
      // Locked in the order a reconcile locks them, which may still hold an account's scopes.
      await s.w.q("with held as materialized (select workspace_id, source, account, scope from core.source_scopes order by account, scope for update) update core.source_scopes s set next_at = case when s.account = 'busy' then $1::timestamptz when s.account = 'second' then $2::timestamptz when s.scope = 'c0' then $3::timestamptz else $4::timestamptz end from held h where (s.workspace_id, s.source, s.account, s.scope) = (h.workspace_id, h.source, h.account, h.scope)", [at(-30), at(-20), at(0), at(24 * 60)]);
      // A due pass skips a scope whose row is locked (the account's reconcile holds them for a moment): a later one starts it.
      const running = async () => (await s.api.due(), (await s.w.q("select account, count(*)::int as n from core.source_scopes where live_run is not null group by 1 order by 1")).map((r) => `${r.account} ${r.n}`).join(", "));
      await until("each account's passes run", async () => (await running()) === "busy 8, quiet 1, second 8" || undefined);
      expect(await running()).toBe("busy 8, quiet 1, second 8");
    } finally {
      release();
    }
  }), 30_000);

test("an account's wait: a backoff per limit in a row, the vendor's Retry-After when it names one, and a pause asked on a good page is not a limit", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    // How long the account stays paused, from now, within the real time a loaded machine spends between the pass and this read.
    const paused = async (wantMs: number) => {
      const wait = new Date((await account(s)).paused_until).getTime() - s.now().getTime();
      expect(wait).toBeGreaterThan(wantMs / 2);
      expect(wait).toBeLessThanOrEqual(wantMs);
    };
    // No Retry-After: 30 seconds, doubling with each limit in a row.
    v.script.push(() => ({ rateLimited: {} }));
    await s.nextPass();
    expect(await account(s)).toMatchObject({ limits: 1 });
    await paused(30_000);
    v.script.push(() => ({ rateLimited: {} }));
    await s.nextPass();
    expect(await account(s)).toMatchObject({ limits: 2 });
    await paused(60_000);
    // The vendor's own wait wins.
    v.script.push(() => ({ rateLimited: { retryAfterMs: 5 * MIN } }));
    await s.nextPass();
    expect(await account(s)).toMatchObject({ limits: 3 });
    await paused(5 * MIN);
    // A pause the vendor asks for on a good page holds the account without counting as a limit.
    v.script.push(() => ({ page: { items: [], done: true, next: { kind: "time", high: s.now().toISOString() }, retryAfterMs: 2 * HOUR } }));
    const runs = Number((await s.scope()).runs);
    s.w.clock.offsetMs += 6 * MIN;
    await s.api.due();
    await until("the good page's pass", async () => Number((await s.scope()).runs) > runs && (await s.scope()).live_run === null);
    await paused(2 * HOUR);
    expect((await account(s)).limits).toBe(3);
  }), 30_000);

// Two passes of one account in flight together each meet the vendor's answer (the 12-09 storm: a burst of answers to one limit).
// Both are asked before either is answered, and the second answer is held until the first one is stored: the order is the test's.
const together = (v: FakeVendor, s: S, first: FetchResult, second: FetchResult, stored: (a: Record<string, unknown>) => boolean) => {
  const both = Promise.withResolvers<void>();
  let asked = 0;
  const ask = async () => {
    if (++asked === 2) both.resolve();
    await both.promise;
  };
  v.script.push(
    async () => (await ask(), first),
    async () => (await ask(), await until("the first answer is stored", async () => stored(await account(s)) || undefined), second),
  );
};
// The account as it was before any limit: both passes may run at once again.
const reopen = (s: S) => s.w.q("update core.source_accounts set limits = 0, max_passes = null, paused_until = null, limited_until = null where source = 'test'");
const togetherPass = async (s: S, ahead = 0) => {
  await Promise.all([s.idle("c1"), s.idle("c2")]);
  const before = Number((await s.scope("c1")).runs) + Number((await s.scope("c2")).runs);
  s.w.clock.offsetMs += ahead + 2 * MIN;
  await s.api.due();
  await until("both passes finished", async () => Number((await s.scope("c1")).runs) + Number((await s.scope("c2")).runs) >= before + 2 && (await s.scope("c1")).live_run === null && (await s.scope("c2")).live_run === null);
};
const two = ["c1", "c2"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] }));
const pausedFor = async (s: S) => new Date((await account(s)).paused_until).getTime() - s.now().getTime();
const longPause = (a: Record<string, unknown>) => a.paused_until !== null && new Date(String(a.paused_until)).getTime() - Date.now() > 2 * MIN;

test("limits met by passes in flight together are one limit: one decrease, the longest wait stands, and a pause from a good page does not hide a real limit", () =>
  run({ scopes: two }, async (s, v) => {
    await s.connect();
    await Promise.all([s.idle("c1"), s.idle("c2")]);
    // Two limits at once: counted once, the bound on passes halved once.
    together(v, s, { rateLimited: {} }, { rateLimited: {} }, (a) => a.limits === 1);
    await togetherPass(s);
    expect(await account(s)).toMatchObject({ limits: 1, max_passes: 1 });
    // A shorter Retry-After met in the same burst never shortens the longer one, whichever answer lands first.
    const long: FetchResult = { rateLimited: { retryAfterMs: 5 * MIN } };
    const short: FetchResult = { rateLimited: { retryAfterMs: 30_000 } };
    for (const [first, second, stored] of [[long, short, longPause], [short, long, (a: Record<string, unknown>) => a.paused_until !== null]] as const) {
      await reopen(s);
      together(v, s, first, second, stored);
      await togetherPass(s, HOUR);
      const wait = await pausedFor(s);
      expect(wait).toBeGreaterThan(2 * MIN);
      expect(wait).toBeLessThanOrEqual(5 * MIN);
    }
    // A good page's long pause beside a real limit, either way round: the limit still counts, and the vendor's longer window stands.
    const polite = (): FetchResult => ({ page: { items: [], done: true, next: { kind: "time", high: s.now().toISOString() }, retryAfterMs: 2 * HOUR } });
    for (const [first, second, stored] of [[polite(), { rateLimited: {} } as FetchResult, (a: Record<string, unknown>) => a.paused_until !== null], [{ rateLimited: {} } as FetchResult, polite(), (a: Record<string, unknown>) => a.limits === 1]] as const) {
      await reopen(s);
      together(v, s, first, second, stored);
      await togetherPass(s, 3 * HOUR);
      expect((await account(s)).limits).toBe(1);
      expect(await pausedFor(s)).toBeGreaterThan(HOUR);
    }
  }), 60_000);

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
    const held = await until("the pass ended with the baseline held back", async () => {
      const sc = await s.scope();
      return sc.live_run === null && sc.state === "history" && sc.history_retry_at !== null && sc;
    });
    // The walk keeps its three-hour retry clock; live keeps its own one-minute cadence.
    expect(new Date(held.history_retry_at).getTime() - s.now().getTime()).toBeGreaterThan(2 * HOUR);
    expect(new Date(held.next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
    const modes = v.log.filter((l) => l.startsWith("fetch:")).map((l) => l.split(":")[2]);
    expect(modes.filter((m) => m === "history")).toHaveLength(1);
    // Live read every page after the baseline yielded, in the same pass.
    expect(modes.lastIndexOf("live")).toBeGreaterThan(modes.indexOf("history"));
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(5);
    // A live pass at its cadence does not retry the baseline walk before its own clock.
    const live = v.log.filter((l) => l.startsWith("fetch:c1:live")).length;
    s.w.clock.offsetMs += 2 * MIN;
    await s.api.due();
    await until("live polled again on its cadence", async () => v.log.filter((l) => l.startsWith("fetch:c1:live")).length > live && (await s.scope()).live_run === null);
    expect(v.log.filter((l) => l.startsWith("fetch:c1:history"))).toHaveLength(1);
    expect((await s.scope()).state).toBe("history");
    // The walk resumes at its own three-hour clock.
    s.w.clock.offsetMs += 3 * HOUR;
    await s.api.due();
    await until("the baseline walk resumed", async () => v.log.filter((l) => l.startsWith("fetch:c1:history")).length > 1 && (await s.scope()).live_run === null);
  }), 30_000);

test("a yielded recovery walk retries at the slot wait, not everyMs or a walkFailed backoff", () =>
  run({ historyDays: 7, scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"], everyMs: DAY }] }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await until("the first walk settled", async () => (await s.scope()).state === "live" && (await s.scope()).resync === null && (await s.scope()).live_run === null);
    const from = new Date(s.now().getTime() - DAY).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    const wait = 5 * MIN;
    // Live is not due at its day cadence, so the recovery walk goes first and yields before it can start a vendor call.
    v.script.push((f, mode) => (mode === "history" ? { page: { items: [], done: false, next: { kind: "time", high: "since" in f ? f.since : new Date(s.now()).toISOString(), page: "1" }, yieldMs: wait } } : undefined));
    await s.api.due();
    const yielded = await until("the recovery walk yielded", async () => {
      const row = await s.scope();
      return row.state === "history" && row.live_run === null && row.resync !== null && row;
    });
    expect(yielded.resync.fails).toBeUndefined();
    const retry = Date.parse(yielded.resync.retryAt);
    expect(retry - s.now().getTime()).toBeGreaterThanOrEqual(wait - 1_000);
    expect(retry - s.now().getTime()).toBeLessThan(wait + MIN);
    const left = new Date(yielded.next_at).getTime() - s.now().getTime();
    expect(left).toBeGreaterThanOrEqual(wait - 1_000);
    expect(left).toBeLessThan(wait + MIN);
    // Nothing runs before the slot, and the walk resumes there rather than after a day.
    const fetched = v.log.filter((l) => l.startsWith("fetch:c1:")).length;
    await s.api.due();
    expect(v.log.filter((l) => l.startsWith("fetch:c1:")).length).toBe(fetched);
    s.w.clock.offsetMs += wait + 1_000;
    await s.api.due();
    await until("the yielded walk resumes", async () => (await s.scope()).state === "live" && (await s.scope()).resync === null && (await s.scope()).live_run === null);
  }), 30_000);

test("a yielded recovery walk keeps live polling on the scope's cadence while its walk waits", () =>
  run({ historyDays: 7, scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"], everyMs: 5 * MIN }] }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await until("the first walk settled", async () => (await s.scope()).state === "live" && (await s.scope()).resync === null && (await s.scope()).live_run === null);
    const from = new Date(s.now().getTime() - DAY).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    const wait = 20 * MIN;
    // Live is not due at its five-minute cadence, so the recovery walk goes first and yields for its slot.
    v.script.push((f, mode) => (mode === "history" ? { page: { items: [], done: false, next: { kind: "time", high: "since" in f ? f.since : new Date(s.now()).toISOString(), page: "1" }, yieldMs: wait } } : undefined));
    await s.api.due();
    const yielded = await until("the recovery walk yielded", async () => {
      const row = await s.scope();
      return row.state === "history" && row.live_run === null && row.resync !== null && row;
    });
    expect(new Date(yielded.next_at).getTime() - s.now().getTime()).toBeLessThan(6 * MIN);
    expect(Date.parse(yielded.resync.retryAt) - s.now().getTime()).toBeGreaterThanOrEqual(wait - 1_000);
    // The live read runs on its 5-minute cadence while the walk stays held until its 20-minute slot.
    const before = v.log.length;
    s.w.clock.offsetMs += 5 * MIN + 1_000;
    await s.api.due();
    await until("the live poll continues", async () => v.log.slice(before).some((l) => l.startsWith("fetch:c1:live")));
    expect(v.log.slice(before).filter((l) => l.startsWith("fetch:c1:history"))).toHaveLength(0);
    expect((await s.scope()).state).toBe("history");
    s.w.clock.offsetMs += wait - 5 * MIN + 1_000;
    await s.api.due();
    await until("the walk resumes at its slot", async () => (await s.scope()).state === "live" && (await s.scope()).resync === null && (await s.scope()).live_run === null);
  }), 30_000);

test("a yielded recovery walk resumes an unfinished live read at the live read's own deadline", () =>
  run({ historyDays: 7, scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"], everyMs: 30 * MIN }] }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await until("the first walk settled", async () => (await s.scope()).state === "live" && (await s.scope()).resync === null && (await s.scope()).live_run === null);
    // Due at its own cadence, live runs before the recovery walk and yields mid-read.
    s.w.clock.offsetMs += 30 * MIN + 1_000;
    const from = new Date(s.now().getTime() - DAY).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    const liveWait = 1_000;
    const walkWait = 20 * MIN;
    // The live read yields for a second; the recovery walk then yields for 20 minutes.
    const held = (wait: number) => (f: { since?: string; until?: string; page?: string }) => ({
      page: { items: [], done: false, next: { kind: "time" as const, high: f.until ?? f.since ?? new Date(s.now()).toISOString(), ...(f.page === undefined ? {} : { page: f.page }) }, yieldMs: wait, unread: true as const },
    });
    v.script.push(held(liveWait), held(walkWait));
    await s.api.due();
    const yielded = await until("the pass ended with both reads held", async () => {
      const row = await s.scope();
      return row.state === "history" && row.live_run === null && row.resync?.retryAt !== undefined && row;
    });
    expect(Date.parse(yielded.resync.retryAt) - s.now().getTime()).toBeGreaterThanOrEqual(walkWait - 1_000);
    expect(new Date(yielded.next_at).getTime() - s.now().getTime()).toBeLessThan(10_000);
    // Live resumes at its own slot while the walk stays held until its 20-minute retry.
    const before = v.log.length;
    s.w.clock.offsetMs += liveWait + 1_000;
    await s.api.due();
    await until("the live poll resumes at its slot", async () => v.log.slice(before).some((l) => l.startsWith("fetch:c1:live")));
    expect(v.log.slice(before).filter((l) => l.startsWith("fetch:c1:history"))).toHaveLength(0);
  }), 30_000);

test("a recovery walk yielding on its short clock does not poll live again before everyMs, and a doorbell wakes live at once", () =>
  run({ historyDays: 7, scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"], everyMs: HOUR }] }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await until("the first walk settled", async () => (await s.scope()).state === "live" && (await s.scope()).resync === null && (await s.scope()).live_run === null);
    const live = () => v.log.filter((l) => l.startsWith("fetch:c1:live")).length;
    const history = () => v.log.filter((l) => l.startsWith("fetch:c1:history")).length;
    const from = new Date(s.now().getTime() - DAY).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    // Every history read yields for 20 s, the short retry a vendor's pacing gives.
    const holding = (f: FetchFrom, mode: "live" | "history") => {
      v.script.unshift(holding);
      return mode === "history" ? { page: { items: [], done: false, next: { kind: "time" as const, high: "until" in f ? f.until : "since" in f ? f.since : new Date(s.now()).toISOString(), page: "1" }, yieldMs: 20_000 } } : undefined;
    };
    v.script.push(holding);
    const [liveBefore, historyBefore] = [live(), history()];
    await s.api.due();
    const yielded = await until("the recovery walk yielded", async () => {
      const row = await s.scope();
      return row.state === "history" && row.live_run === null && row.resync?.retryAt !== undefined && row;
    });
    expect(Date.parse(yielded.resync.retryAt) - s.now().getTime()).toBeGreaterThanOrEqual(19_000);
    expect(new Date(yielded.next_at).getTime() - s.now().getTime()).toBeLessThan(21_000);
    expect(live()).toBe(liveBefore);
    expect(history()).toBe(historyBefore + 1);
    // One short retry later the walk runs again and live still has not.
    s.w.clock.offsetMs += 21_000;
    await s.api.due();
    await until("the walk retried", async () => history() > historyBefore + 1 && (await s.scope()).live_run === null);
    expect(live()).toBe(liveBefore);
    // A doorbell runs live at once, between the walk's retries.
    await s.w.q("update core.source_accounts set lease_holder = $1, lease_until = now() - interval '1 minute' where source = 'test' and account = 'acct'", [s.api.holder]);
    expect(await s.api.wake(s.w.ws, "test", "acct")).toBe(true);
    await until("the doorbell ran live", async () => live() > liveBefore && (await s.scope()).live_run === null);
    expect((await s.scope()).state).toBe("history");
  }), 30_000);

test("fleet_status lists an unfinished history walk and an overdue scope as incomplete coverage with their age", () =>
  run({ historyDays: 7, scopes: ["c1", "c2"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] })) }, async (s) => {
    await s.connect();
    await s.idle("c1");
    await s.idle("c2");
    const now = s.now();
    await s.w.q("update core.source_scopes set state = 'history', history = '{}', live_since = $2, next_at = $3 where workspace_id = $1 and scope = 'c1'", [s.w.ws, new Date(now.getTime() - 3 * HOUR), new Date(now.getTime() + 10 * MIN)]);
    await s.w.q("update core.source_scopes set live_since = $2, next_at = $3 where workspace_id = $1 and scope = 'c2'", [s.w.ws, new Date(now.getTime() - 5 * HOUR), new Date(now.getTime() - 2 * HOUR)]);
    const s0 = await s.w.tx((x) => fleetStatus(x.tx, x.ws, now));
    const walking = s0.incomplete_sources.items.find((r) => r.scope === "acct/c1");
    expect(walking).toMatchObject({ source: "test", account: "acct", state: "history", short: false, overdue_since: null });
    expect(walking?.age_ms).toBeGreaterThanOrEqual(3 * HOUR - 5_000);
    const late = s0.incomplete_sources.items.find((r) => r.scope === "acct/c2");
    expect(late).toMatchObject({ source: "test", account: "acct", state: "live", short: false, overdue_since: new Date(now.getTime() - 2 * HOUR), next_at: new Date(now.getTime() - 2 * HOUR) });
    expect(late?.age_ms).toBeGreaterThanOrEqual(2 * HOUR - 5_000);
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
