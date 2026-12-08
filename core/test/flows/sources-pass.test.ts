import type { ScopeDecl, SourceDecl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { backoff } from "../../src/sources/index.ts";
import { fleetStatus } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { fakeVendor, type FakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../sources-fixture.ts";
import { until } from "../until.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Opts = { cursor?: "time" | "token"; historyDays?: number; overlapMs?: number; pageSize?: number; scopes?: ScopeDecl[]; bulk?: boolean; decl?: Partial<SourceDecl>; origin?: string };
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
    ...(o.origin ? { board: { listen: { port: 0, hostname: "127.0.0.1" }, origin: o.origin } } : {}),
  });
  ref.w = w;
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [w.ws]);
  });
  const api = w.core.sources;
  if (!api) throw new Error("the sources runner is not wired");
  const scope = async (name = "c1") => (await w.q("select * from core.source_scopes where scope = $1", [name]))[0];
  const events = async () => (await w.q("select source_id from events.log where source = 'test' order by position")).map((r) => String(r.source_id));
  const coreEvents = (kind: string) => w.q("select body from events.log where kind = $1", [kind]);
  // Idle after at least one pass: started, not running, and polled once when live.
  const idle = (name = "c1") =>
    until(`scope ${name} is idle`, async () => {
      const s = await scope(name);
      return s && s.live_run === null && s.state !== "starting" && (s.state !== "live" || s.polled_at !== null) && s;
    });
  // Moves the clock past the scope's next pass and waits for that pass to finish.
  const nextPass = async (name = "c1") => {
    await idle(name);
    const before = Number((await scope(name)).runs);
    w.clock.offsetMs += 2 * MIN;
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

test("first connect takes the live cursor before history", () =>
  run({ historyDays: 7 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let d = 1; d <= 5; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    // An item that arrives while the history walk runs is news, once.
    const arrive = (_: unknown, mode: "live" | "history") => {
      if (mode === "history") v.add("c1", "fresh", s.now().getTime());
      else v.script.unshift(arrive);
      return undefined;
    };
    v.script.push(arrive);
    await s.connect();
    await until("the history walk ends", async () => (await s.scope())?.state === "live" && (await s.scope()).live_run === null);
    const starts = v.log.filter((l) => l.startsWith("start:"));
    expect(starts[0]).toBe("start:c1:now");
    const firstHistory = v.log.findIndex((l) => l.includes(":history:"));
    expect(v.log.findIndex((l) => l.startsWith("start:c1:2"))).toBeLessThan(firstHistory);
    await s.nextPass();
    expect(await s.events()).toEqual(["acct/message:c1/fresh"]);
    expect(Number((await s.w.q("select count(*) as n from src_test.message where baseline"))[0].n)).toBe(5);
  }), 30_000);

test("dead time cursor re-reads with overlap", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t = s.now().getTime();
    for (const id of ["a", "b", "c", "d"]) v.add("c1", id, t + 1000);
    v.script.push(() => undefined, () => undefined, () => ({ cursorInvalid: true }));
    await s.nextPass();
    await until("all four are read", async () => (await s.events()).length === 4 || (await s.nextPass(), false));
    expect((await s.events()).sort()).toEqual(["acct/message:c1/a", "acct/message:c1/b", "acct/message:c1/c", "acct/message:c1/d"]);
    const d = await s.dispositions();
    expect(d.map((x) => x.outcome)).toEqual(["repaired"]);
    const repairStart = v.log.filter((l) => l.startsWith("start:c1:") && !l.endsWith(":now"));
    expect(repairStart.length).toBe(1);
    expect(Number((await s.w.q("select count(*) as n from src_meta.ingest_run where status = 'gap'"))[0].n)).toBe(1);
  }), 30_000);

test("dead token cursor repairs by listing since", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).polled_at).getTime();
    v.add("c1", "m1", T - MIN);
    v.add("c1", "m5", T + 5 * MIN);
    v.add("c1", "m20", T + 20 * MIN);
    s.w.clock.offsetMs += 30 * MIN;
    let added = false;
    v.script.push(() => ({ cursorInvalid: true }));
    for (let i = 0; i < 2; i++) v.script.push(() => undefined);
    v.script.push((from) => {
      if ("repair" in from && !added) {
        added = true;
        v.add("c1", "during", T + 25 * MIN);
      }
      return undefined;
    });
    await s.nextPass();
    await until("the listing and the new token are read", async () => (await s.events()).length >= 4 || (await s.nextPass(), false), 20_000);
    expect((await s.events()).sort()).toEqual(["acct/message:c1/during", "acct/message:c1/m1", "acct/message:c1/m20", "acct/message:c1/m5"]);
    const repairStart = v.log.find((l) => l.startsWith("start:c1:2"));
    expect(repairStart).toBe(`start:c1:${new Date(T - 10 * MIN).toISOString()}`);
    // The replacement token was taken before the listing ran, so the listing pages each carry it.
    const listing = v.log.filter((l) => l.includes('"repair"'));
    expect(listing.length).toBeGreaterThanOrEqual(3);
    expect((await s.scope()).live.repair).toBeUndefined();
  }), 30_000);

test("a crash mid-repair resumes the listing, never from now", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).polled_at).getTime();
    for (const [id, dt] of [["r1", MIN], ["r2", 2 * MIN], ["r3", 3 * MIN]] as const) v.add("c1", id, T + dt);
    s.w.clock.offsetMs += 30 * MIN;
    v.script.push(() => ({ cursorInvalid: true }), () => undefined, () => undefined, () => "throw");
    await s.nextPass();
    const cursor = (await s.scope()).live;
    expect(cursor.repair.page).toBe("2");
    s.w.clock.offsetMs += 2 * HOUR;
    await until("the listing resumes", async () => (await s.events()).length === 3 || (await s.nextPass(), false));
    expect((await s.events()).sort()).toEqual(["acct/message:c1/r1", "acct/message:c1/r2", "acct/message:c1/r3"]);
    const resumed = v.log.filter((l) => l.includes('"repair"')).at(-1);
    expect(resumed).toContain('"page":"2"');
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(1);
  }), 30_000);

test("only the unlistable range is exposed", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    const live = new Date((await s.scope()).live_since).getTime();
    const lost = { from: new Date(live - 3 * HOUR).toISOString(), to: new Date(live - HOUR).toISOString() };
    v.script.push(() => ({ page: { items: [], done: true, lost } }));
    await s.nextPass();
    const d = await s.dispositions();
    expect(d.map((x) => [x.outcome, x.detail])).toEqual([["window_expired", lost]]);
    expect((await s.coreEvents("source.resync_needed")).length).toBe(1);
    expect((await s.scope()).state).toBe("live");
    v.add("c1", "gap1", live - 2 * HOUR);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    await until("the range walk ends", async () => (await s.scope()).state === "live" && (await s.scope()).live_run === null);
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked.every((l) => l.includes(`"since":"${lost.from}","until":"${lost.to}"`))).toBe(true);
    expect(await s.events()).toEqual([]);
    expect((await s.dispositions()).find((x) => x.outcome === "window_expired")?.resolved_at).not.toBeNull();
  }), 30_000);

test("range resync keeps its bounds and stays silent", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const live = new Date((await s.scope()).live_since).getTime();
    // The live cursor moves well past the range before the vendor reports it lost, so only the resync can read it.
    s.w.clock.offsetMs += 3 * HOUR;
    await s.nextPass();
    const lost = { from: new Date(live + MIN).toISOString(), to: new Date(live + 10 * MIN).toISOString() };
    for (const [id, dt] of [["x1", 2 * MIN], ["x2", 3 * MIN], ["x3", 4 * MIN]] as const) v.add("c1", id, live + dt);
    v.script.push(() => ({ page: { items: [], done: true, lost } }));
    await s.nextPass();
    // Armed before the resync: the range walk's second page fetch crashes, whenever the scheduler claims the pass.
    let historyFetches = 0;
    const crash = (_: unknown, mode: "live" | "history") => {
      if (mode === "history" && ++historyFetches === 2) return "throw" as const;
      v.script.unshift(crash);
      return undefined;
    };
    v.script.push(crash);
    await s.api.resync(s.w.ws, "test", "acct", "c1");
    await until("the walk stops mid-range", async () => (await s.scope()).fails === 1 && (await s.scope()).live_run === null);
    expect((await s.scope()).resync).toEqual(lost);
    expect((await s.scope()).state).toBe("history");
    v.script.length = 0;
    s.w.clock.offsetMs += 2 * HOUR;
    await until("the walk resumes and ends", async () => (await s.scope()).state === "live" || (await s.nextPass(), false));
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked.length).toBeGreaterThan(2);
    expect(walked.every((l) => l.includes(`"since":"${lost.from}","until":"${lost.to}"`))).toBe(true);
    expect(await s.events()).toEqual([]);
    expect(Number((await s.w.q("select count(*) as n from src_test.message where baseline"))[0].n)).toBe(3);
    expect((await s.coreEvents("source.resynced")).length).toBe(1);
  }), 30_000);

test("expired window shows resync, not silence", () =>
  run({ historyDays: 7 }, async (s, v) => {
    v.earliest = Date.now() - DAY;
    v.add("c1", "old", Date.now() - 2 * HOUR);
    await s.connect();
    await until("the scope needs a resync", async () => (await s.scope())?.state === "needs_resync");
    const d = await s.dispositions();
    expect(d.map((x) => x.outcome)).toEqual(["window_expired"]);
    expect((await s.coreEvents("source.resync_needed")).length).toBe(1);
    const runs = Number((await s.scope()).runs);
    const calls = v.log.length;
    s.w.clock.offsetMs += HOUR;
    await s.api.due();
    expect(Number((await s.scope()).runs)).toBe(runs);
    expect(v.log.length).toBe(calls);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    await until("the resync walk ends", async () => (await s.scope()).state === "live" && (await s.scope()).live_run === null);
    expect(await s.events()).toEqual([]);
    expect((await s.coreEvents("source.resynced")).length).toBe(1);
    expect((await s.w.q("select baseline from src_test.message where ts = 'old'"))[0].baseline).toBe(true);
  }), 30_000);

test("connect, disconnect and reconnect run through the scheduler", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "c2", retire: "keep", requiredBy: ["intake"] }] }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await s.idle("c2");
    expect((await s.scope("c2")).state).toBe("live");
    v.add("c2", "one", s.now().getTime() + 1000);
    await s.nextPass("c2");
    expect(await s.events()).toEqual(["acct/message:c2/one"]);
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("c2")).state).toBe("retired");
    const retiredRuns = Number((await s.scope("c2")).runs);
    s.w.clock.offsetMs += 5 * MIN;
    await s.api.due();
    expect(Number((await s.scope("c2")).runs)).toBe(retiredRuns);
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "c2", retire: "keep", requiredBy: ["intake"] }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    await until("c2 restarts", async () => (await s.scope("c2")).state === "live" && Number((await s.scope("c2")).runs) > retiredRuns && (await s.scope("c2")).live_run === null);
    await s.api.disconnect(s.w.ws, "test", "acct");
    expect((await s.w.q("select state from core.source_scopes")).map((r) => r.state)).toEqual(["retired", "retired"]);
    // The hourly reconcile never restarts a disconnected account.
    expect(await s.api.reconcile(s.w.ws, "test", "acct")).toMatchObject({ kind: "refused" });
    expect((await s.w.q("select state from core.source_scopes")).map((r) => r.state)).toEqual(["retired", "retired"]);
    const gone = s.now().getTime();
    v.add("c1", "while-away", gone + 1000);
    s.w.clock.offsetMs += 10 * MIN;
    await s.connect();
    await s.idle("c1");
    v.add("c1", "after", s.now().getTime() + 1000);
    await s.nextPass("c1");
    expect(await s.events()).toEqual(["acct/message:c2/one", "acct/message:c1/after"]);
    expect((await s.w.q("select baseline from src_test.message where ts = 'while-away'"))[0].baseline).toBe(true);
    expect((await s.w.q("select live from core.source_accounts"))[0].live).toBe(true);
    // An account imported with live = false gets no pass after a reconnect.
    await s.w.db.owner.pool.query("update core.source_accounts set live = false");
    await s.connect();
    s.w.clock.offsetMs += HOUR;
    const runs = Number((await s.scope("c1")).runs);
    const fetches = v.log.filter((l) => l.startsWith("fetch:")).length;
    await s.api.due();
    expect(Number((await s.scope("c1")).runs)).toBe(runs);
    expect(v.log.filter((l) => l.startsWith("fetch:")).length).toBe(fetches);
  }), 30_000);

test("rate limit honours Retry-After, errors back off to 1 h", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    v.script.push(() => ({ rateLimited: { retryAfterMs: 2 * HOUR } }));
    await s.nextPass();
    const sc = await s.scope();
    const wait = new Date(sc.next_at).getTime() - s.now().getTime();
    expect(wait).toBeGreaterThan(2 * HOUR - MIN);
    expect(sc.fails).toBe(1);
    // The failed pass records the retry deadline it scheduled, so a fleet read does not call a vendor's wait a stall.
    const retry = (await s.w.q("select next_at < $1 as early from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' and error is not null order by finished_at desc limit 1", [s.now()]))[0];
    expect(retry.early).toBe(false);
    expect(backoff(30, 60_000)).toBe(HOUR);
    expect(backoff(1, 60_000)).toBe(60_000);
    expect(backoff(3, 60_000, 1000)).toBe(240_000);
  }), 30_000);

test("a paced backfill shares one account budget, resumes to completion, and fleet_status names the gap", () =>
  run(
    {
      historyDays: 1,
      scopes: ["c1", "c2", "c3", "c4"].map((scope): ScopeDecl => ({ scope, retire: "keep", requiredBy: ["intake"] })),
      decl: { rateLimit: { everyMs: 20 * MIN } },
    },
    async (s, v) => {
      v.script.push(() => ({ rateLimited: { retryAfterMs: 20 * MIN } }));
      await s.connect();
      // A message that lands while a later scope waits its turn is still news, not history: the boundary is the declaration.
      v.add("c2", "queued", s.now().getTime() + 1000);
      await until("the first paced rate limit is recorded", async () => (await s.w.q("select 1 from src_meta.ingest_run where source = 'test' and error = 'rate limited'")).length > 0);
      // One scope reached the vendor; the other three waited on the account's budget instead of stampeding it.
      expect(v.log.filter((l) => l.startsWith("fetch:")).length).toBe(1);
      await s.api.due();
      expect(v.log.filter((l) => l.startsWith("fetch:")).length).toBe(1);
      // A rate limit is not a scope failure: the shared slot carries the wait, and the first pass is still visible as incomplete.
      const first = (await s.w.q("select state, fails from core.source_scopes where scope = 'c1'"))[0];
      expect(first).toMatchObject({ state: "history" });
      expect(Number(first.fails)).toBe(0);
      const gap = (await s.w.tx((x) => fleetStatus(x.tx, x.ws, s.now()))).incomplete_sources.items.find((r) => r.scope === "acct/c1");
      expect(gap).toMatchObject({ short: false, latest_error: "rate limited", latest_finished: false, last_finished_at: null });
      // While the account waits out its shared budget, the scopes queued behind it are not the scheduler going silent.
      const waiting = new Date(s.now().getTime() + 11 * MIN);
      expect((await s.w.tx((x) => fleetStatus(x.tx, x.ws, waiting))).all_sources_silent.items).toEqual([]);

      const names = ["c1", "c2", "c3", "c4"];
      const covered = async () =>
        s.w.q("select distinct scope from src_meta.ingest_run where source = 'test' and error is null and finished is true and scope = any($1)", [names.map((n) => `acct/${n}`)]);
      await until(
        "the backfill covers every scope",
        async () => {
          if ((await covered()).length === names.length) return true;
          // Let the run in flight end before moving the clock: a jump past the pass budget would end its walk unfinished.
          const live = await s.w.q("select 1 from core.source_scopes where live_run is not null");
          if (live.length) return false;
          const held = (await s.w.q("select rate_next_at from core.source_accounts where source = 'test'"))[0];
          const slot = held?.rate_next_at instanceof Date ? held.rate_next_at.getTime() : s.now().getTime();
          if (slot > s.now().getTime()) s.w.clock.offsetMs += slot - s.now().getTime() + 1000;
          await s.api.due();
          return false;
        },
        60_000,
      );
      const scopes = await s.w.q("select scope, state, fails from core.source_scopes order by scope");
      expect(scopes.map((r) => r.state)).toEqual(names.map(() => "live"));
      expect(scopes.every((r) => Number(r.fails) === 0)).toBe(true);
      expect((await s.w.tx((x) => fleetStatus(x.tx, x.ws, s.now()))).incomplete_sources.items).toEqual([]);
      expect(await s.events()).toContain("acct/message:c2/queued");
      // Every read followed the shared pace, rather than a burst of per-scope retries.
      const starts = (await s.w.q("select started_at from src_meta.ingest_run where source = 'test' order by started_at")).map((r) => new Date(r.started_at).getTime());
      for (let i = 1; i < starts.length; i++) {
        const prev = starts[i - 1];
        const cur = starts[i];
        if (prev === undefined || cur === undefined) continue;
        expect(cur - prev).toBeGreaterThanOrEqual(20 * MIN - 1000);
      }
    },
  ), 60_000);

test("a pass that ends on the account budget records the rows it already committed", () =>
  run({ historyDays: 7, decl: { rateLimit: { everyMs: 20 * MIN } } }, async (s, v) => {
    v.add("c1", "m1", s.now().getTime() - 1000);
    await s.connect();
    await until("the budget-cut pass", async () => (await s.w.q("select 1 from src_meta.ingest_run where source = 'test' and detail = 'the account read budget is spent'")).length > 0);
    const row = (await s.w.q("select rows from src_meta.ingest_run where source = 'test' and detail = 'the account read budget is spent' order by finished_at desc limit 1"))[0];
    expect(Number(row.rows)).toBeGreaterThan(0);
  }), 60_000);

test("a history read that keeps failing does not stop the live walk from resuming", () =>
  run({ historyDays: 7 }, async (s, v) => {
    const fetch = v.calls.fetch.bind(v.calls);
    let historyFails = 2;
    v.calls.fetch = async (src, account, scope, from, mode, state, deadlineMs, now) => {
      if (mode === "history" && historyFails > 0) {
        historyFails--;
        throw new Error("the history endpoint answered 503");
      }
      return fetch(src, account, scope, from, mode, state, deadlineMs, now);
    };
    const liveReads = () => v.log.filter((l) => /^fetch:.*:live:/.test(l)).length;
    await s.connect();
    await until("the first history refusal", async () => Number((await s.scope()).fails) >= 1);
    const before = liveReads();
    await s.nextPass();
    // The pass took the live cursor first even though the history walk still failed, so new events keep arriving.
    expect(liveReads()).toBeGreaterThan(before);
    // Once the history read answers, the backfill finishes and the scope returns to its normal live cadence.
    await s.nextPass();
    await until("the scope is live", async () => (await s.scope()).state === "live");
  }), 60_000);

test("consecutive authorization refusals back off into one needs-authorization state; a good pass or a reconnect resumes", () =>
  run({ origin: "https://board.example" }, async (s, v) => {
    await s.connect();
    await s.idle();
    // Move the clock to the scope's next due pass and wait for it: the pass cadence while healthy, the backoff while waiting.
    const duePass = async () => {
      const s0 = await s.scope();
      const due = new Date(s0.next_at).getTime();
      if (due > s.now().getTime()) s.w.clock.offsetMs += due - s.now().getTime() + 1000;
      const before = Number(s0.runs);
      await until("the due pass runs", async () => {
        const cur = await s.scope();
        return Number(cur.runs) > before && cur.live_run === null;
      });
    };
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
    expect((await s.scope()).auth).toMatchObject({ cause: "expired", message: "Bad credentials", url: "https://board.example/#/settings/connections?connect=test", fails: 2 });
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

test("a history refusal's streak survives the live page that commits before it", () =>
  run({ historyDays: 7, pageSize: 1 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let d = 1; d <= 4; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    const sso = { cause: "sso" as const, message: "Access to the requested organization (o) is blocked by SAML SSO.", url: "https://github.com/orgs/o/sso" };
    // Every history page is refused. The live page read before it commits each pass; the test clears `polled_at` so the
    // resumed history walk still takes that boundary read first. Its success must not clear the history refusal's run, so
    // the third history refusal trips the bound.
    for (let i = 0; i < 3; i++) v.script.push(() => undefined, () => ({ needsAuthorization: sso }));
    await s.connect();
    await s.idle();
    const duePass = async () => {
      await s.w.q("update core.source_scopes set polled_at = null where scope = 'c1'");
      const s0 = await s.scope();
      const due = new Date(s0.next_at).getTime();
      if (due > s.now().getTime()) s.w.clock.offsetMs += due - s.now().getTime() + 1000;
      const before = Number(s0.runs);
      await until("the due pass runs", async () => {
        const cur = await s.scope();
        return Number(cur.runs) > before && cur.live_run === null;
      });
    };
    // The connect pass reads the live page (it commits) and is refused on the history page: one refusal, still at cadence.
    expect((await s.scope()).auth).toMatchObject({ cause: "sso", fails: 1, walk: "history" });
    expect(new Date((await s.scope()).next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
    // Two refusals are under the bound: the walk keeps its place and the scope keeps polling at its cadence.
    await duePass();
    expect((await s.scope()).auth).toMatchObject({ fails: 2, walk: "history" });
    expect(new Date((await s.scope()).next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
    // The third in a row (no successful history page between) stops the normal cadence.
    await duePass();
    const waiting = await s.scope();
    expect(waiting.state).toBe("history");
    expect(waiting.auth).toMatchObject({ cause: "sso", message: sso.message, url: sso.url, fails: 3, walk: "history" });
    const backoffMs = new Date(waiting.next_at).getTime() - s.now().getTime();
    expect(backoffMs).toBeGreaterThan(29 * MIN);
    expect(backoffMs).toBeLessThan(31 * MIN);
  }), 60_000);

test("a resync after an authorization wait replaces the cursor, never reads the wait as a reconnect", () =>
  run({ historyDays: 7 }, async (s, v) => {
    v.earliest = s.now().getTime() - DAY;
    v.add("c1", "old", s.now().getTime() - 2 * HOUR);
    await s.connect();
    await until("the scope needs a resync", async () => (await s.scope())?.state === "needs_resync");
    // A refusal lands while the scope waits on its resync: the authorization streak sits on a scope whose cursor is dead.
    await s.w.q(
      `update core.source_scopes set auth = '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/settings/connections?connect=test","fails":3,"walk":"live"}', fails = 3 where scope = 'c1'`,
    );
    // The owner's Resync replaces the cursor and schedules the walk: it does not merely clear the wait and stay put.
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    await until("the resync walks the gap", async () => (await s.scope())?.state === "live" && (await s.scope()).live_run === null);
    const after = await s.scope();
    expect(after.auth).toBeNull();
    expect(after.live).not.toBeNull();
    expect((await s.dispositions()).map((d) => d.outcome)).toContain("resynced");
  }), 60_000);

test("a resync clears a run of refusals still under the bound, so the next refusal is not the third", () =>
  run({ historyDays: 7 }, async (s, v) => {
    v.earliest = s.now().getTime() - DAY;
    v.add("c1", "old", s.now().getTime() - 2 * HOUR);
    await s.connect();
    await s.idle("c1");
    // Two SSO refusals sit on a live scope, under the bound: state still `live`, auth.fails 2, at its normal cadence.
    await s.w.q(
      `update core.source_scopes set state = 'live', auth = '{"cause":"sso","message":"Access blocked by SAML SSO","url":"https://github.com/orgs/o/sso","fails":2,"walk":"live"}', fails = 2 where scope = 'c1'`,
    );
    // The owner fixes the SSO and clicks Resync: the run is cleared, so a later refusal starts the count over. The resync
    // makes the scope due at once, so its next vendor answer (one refusal) is scripted first and that pass is the one awaited.
    const sso = { cause: "sso" as const, message: "Access blocked by SAML SSO", url: "https://github.com/orgs/o/sso" };
    v.script.push(() => ({ needsAuthorization: sso }));
    const before = Number((await s.scope()).runs);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    // One refusal after the owner's fix is the first, not the third: the scope keeps its cadence, no 30-minute backoff.
    const after = await until("the pass after the resync", async () => {
      const r = await s.scope();
      return Number(r.runs) > before && r.live_run === null && r;
    });
    expect(after.auth).toMatchObject({ fails: 1 });
    expect(after.state).not.toBe("needs_authorization");
    expect(new Date(after.next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
  }), 60_000);

test("removed scope with retire: purge deletes its rows; keep keeps them", () =>
  run({ scopes: [{ scope: "c1", retire: "purge" }, { scope: "c2", retire: "keep" }], bulk: true }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await s.idle("c2");
    const t = s.now().getTime() + 1000;
    v.add("c1", "p", t);
    v.add("c2", "k", t);
    await s.nextPass("c1");
    await s.nextPass("c2");
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(2);
    v.scopes = [];
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.w.q("select ts from src_test.message")).map((r) => r.ts)).toEqual(["k"]);
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").length).toBe(2);
  }), 30_000);

test("one pass per scope", () =>
  run({}, async (s) => {
    await s.connect();
    await Promise.all([s.api.due(), s.api.due(), s.api.due()]);
    await s.idle();
    const runs = await s.w.q("select count(*) as n from absurd.t_runs where task_name = 'source'");
    expect(Number(runs[0].n)).toBe(1);
  }), 30_000);

test("bulk ingest toggle", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "opt", retire: "purge", historyDays: 3 }] }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("opt", "u-old", t0 - DAY, "old");
    await s.connect();
    await s.idle("c1");
    expect(await s.scope("opt")).toBeUndefined();
    v.add("c1", "m", s.now().getTime() + 1000);
    await s.nextPass("c1");
    expect(await s.events()).toEqual(["acct/message:c1/m"]);
    expect(await s.w.q("select * from src_test.users")).toEqual([]);
    s.needs.bulk = true;
    await s.api.reconcile(s.w.ws, "test", "acct");
    await until("the optional scope is walked", async () => (await s.scope("opt"))?.state === "live" && (await s.scope("opt")).live_run === null);
    expect((await s.w.q("select user_id, baseline from src_test.users"))).toEqual([{ user_id: "u-old", baseline: true }]);
    expect(await s.events()).toEqual(["acct/message:c1/m"]);
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.w.q("select count(*) as n from src_test.users"))[0].n).toBe("1");
    s.needs.features.delete("intake");
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("c1")).state).toBe("retired");
  }), 30_000);

test("two accounts on one scope keep their own cursors and uncovered ranges", () =>
  run({}, async (s, v) => {
    v.add("c1", "m1", s.now().getTime() + 1000);
    for (const account of ["a/b", "a"]) expect(await s.api.connect(s.w.ws, "test", account)).toBeUndefined();
    const status = () => s.w.q("select account, scope, state, cursor, polled_at from src_meta.scopes where source = 'test' order by account");
    await until("both accounts polled", async () => (await status()).filter((r) => r.state === "live" && r.polled_at !== null).length === 2);
    // One row per account: neither overwrote the other's cursor.
    expect((await status()).map((r) => [r.account, r.scope, r.cursor?.kind])).toEqual([["a", "c1", "time"], ["a/b", "c1", "time"]]);
    // Account `a/b` scope `c1` and account `a` scope `b/c1` share the text `test/a/b/c1`: an uncovered range recorded for
    // the first is never the second's to resync.
    await s.w.db.owner.pool.query(
      `insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail, source, account, scope)
       values ($1, 'source', 'test/a/b/c1', 'window_expired', 'test', '{"from":"2026-01-01T00:00:00Z","to":"2026-01-02T00:00:00Z"}', 'test', 'a/b', 'c1')`,
      [s.w.ws],
    );
    await s.w.db.owner.pool.query(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history_days, every_ms)
       values ($1, 'test', 'a', 'b/c1', 'needs_resync', 'keep', now(), '{"kind":"time","high":"2026-01-01T00:00:00Z"}', 0, 60000)`,
      [s.w.ws],
    );
    expect(await s.api.resync(s.w.ws, "test", "a", "b/c1")).toMatchObject({ code: "nothing_to_resync" });
    expect(await s.api.resync(s.w.ws, "test", "a/b", "c1")).toBeUndefined();
  }), 30_000);
