import { HISTORY_ALL_DAYS, type ScopeDecl, type SourceDecl } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { refuse, type AgentId } from "../../src/kinds/index.ts";
import { accountLimit, backoff, sourcesRetention } from "../../src/sources/index.ts";
import { pruneKeys } from "../../src/events/index.ts";
import { fleetStatus } from "../../src/work/index.ts";
import { scopesEmpty } from "../../src/store/index.ts";
import { world, type World } from "../fixture.ts";
import { fakeVendor, type FakeVendor } from "../fixtures/fake-source.ts";
import { memVault, objectOf, testDecl } from "../fixtures/source-world.ts";
import { until } from "../until.ts";
import { boardPart, boardRoutes, connectionRoutes, isRaw, type Route } from "../../src/board/index.ts";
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

test("first connect takes the live cursor, then reads its history window back announcing it as Day 0", () =>
  run({ historyDays: 7 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let d = 1; d <= 5; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    v.add("c1", "too-old", t0 - 9 * DAY);
    // An item that arrives while the Day 0 walk runs is news, once.
    const arrive = (_: unknown, mode: "live" | "history") => {
      if (mode === "history") v.add("c1", "fresh", s.now().getTime());
      else v.script.unshift(arrive);
      return undefined;
    };
    v.script.push(arrive);
    await s.connect();
    await s.settled();
    const starts = v.log.filter((l) => l.startsWith("start:"));
    // Only a cursor from now: the window before activation is a recovery walk, not a silent baseline.
    expect(starts).toEqual(["start:c1:now"]);
    // The window is the account's activation less its history days.
    const activation = (await s.w.q("select live_since from core.source_accounts where source = 'test' and account = 'acct'"))[0].live_since;
    const floor = new Date(new Date(activation).getTime() - 7 * DAY).toISOString();
    expect(v.log.find((l) => l.includes(":history:"))).toContain(`"since":"${floor}"`);
    expect(new Date((await s.scope()).baseline_from).toISOString()).toBe(floor);
    await s.nextPass();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/fresh", ...[1, 2, 3, 4, 5].map((d) => `acct/message:c1/old${d}`)].sort());
    const bodies = await s.w.q("select body->>'id' as id, body->>'day0' as day0, body->>'recovered' as recovered from events.log where source = 'test' order by position");
    expect(bodies.filter((r) => r.id.includes("old")).every((r) => r.day0 === "true" && r.recovered === "true")).toBe(true);
    expect(bodies.find((r) => r.id.includes("fresh"))?.day0).toBeNull();
  }), 30_000);

test("an all-history scope reads from 1970 as a silent baseline and records where it started", () =>
  run({ historyDays: HISTORY_ALL_DAYS }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("c1", "ancient", t0 - 400 * DAY);
    v.add("c1", "recent", t0 - DAY);
    await s.connect();
    await s.settled();
    const scope = await s.scope();
    expect(Number(scope.history_days)).toBe(-1);
    expect(new Date(scope.baseline_from).toISOString()).toBe("1970-01-01T00:00:00.000Z");
    expect(v.log.filter((l) => l.startsWith("start:c1:"))).toContain("start:c1:1970-01-01T00:00:00.000Z");
    expect(v.log.find((l) => l.includes(":history:"))).toContain('"since":"1970-01-01T00:00:00.000Z"');
    const rows = await s.w.q("select ts, baseline from src_test.message order by ts");
    expect(rows.map((r) => [String(r.ts), r.baseline])).toEqual([["ancient", true], ["recent", true]]);
    expect(await s.events()).toEqual([]);
  }), 30_000);

test("an all-history baseline a disconnect interrupted resumes where it stopped", () =>
  run({ historyDays: HISTORY_ALL_DAYS, pageSize: 2 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let i = 0; i < 5; i++) v.add("c1", `old${i}`, t0 - (400 - i) * DAY);
    // The second baseline page fails, leaving the walk partway through with its cursor kept.
    v.script.push(() => undefined, () => undefined, () => "throw");
    await s.connect();
    await until("the baseline stops partway", async () => {
      const sc = await s.scope();
      return sc.live_run === null && Number(sc.fails) > 0 && sc.state === "history";
    });
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(2);
    await s.api.disconnect(s.w.ws, "test", "acct");
    expect((await s.scope()).state).toBe("retired");
    await s.connect();
    await s.settled();
    const rows = await s.w.q("select ts, baseline from src_test.message order by ts");
    expect(rows.map((r) => [String(r.ts), r.baseline])).toEqual([["old0", true], ["old1", true], ["old2", true], ["old3", true], ["old4", true]]);
    expect(await s.events()).toEqual([]);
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
    // The dead cursor restarts from now and owes the gap since its coverage; the recovery walk reads it back.
    await s.settled();
    expect((await s.dispositions()).map((x) => x.outcome)).toEqual(["repaired", "resynced"]);
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(2);
    expect(Number((await s.w.q("select count(*) as n from src_meta.ingest_run where status = 'gap'"))[0].n)).toBe(1);
  }), 30_000);

test("a dead token cursor restarts from now and owes the gap since its coverage", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).covered_to).getTime();
    v.add("c1", "m1", T - MIN);
    v.add("c1", "m5", T + 5 * MIN);
    v.add("c1", "m20", T + 20 * MIN);
    s.w.clock.offsetMs += 30 * MIN;
    // An item lands inside the owed range while the recovery walk pages: the walk still reads it.
    let added = false;
    const during = (_: unknown, mode: "live" | "history") => {
      if (mode === "history" && !added) {
        added = true;
        v.add("c1", "during", T + 25 * MIN);
      }
      if (!added) v.script.unshift(during);
      return undefined;
    };
    v.script.push(() => ({ cursorInvalid: true }), during);
    await s.nextPass();
    await s.settled();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/during", "acct/message:c1/m1", "acct/message:c1/m20", "acct/message:c1/m5"]);
    // A fresh token from now replaced the dead one; the walk read from the coverage boundary less the overlap.
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(2);
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked[0]).toContain(`"since":"${new Date(T - 10 * MIN).toISOString()}"`);
    expect((await s.scope()).live.repair).toBeUndefined();
  }), 30_000);

test("a crash mid-walk resumes the recovery walk at its page, never from now", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).covered_to).getTime();
    for (const [id, dt] of [["r1", MIN], ["r2", 2 * MIN], ["r3", 3 * MIN]] as const) v.add("c1", id, T + dt);
    s.w.clock.offsetMs += 30 * MIN;
    const engineRuns = async () => Number((await s.w.q("select count(*)::int as n from absurd.t_runs where task_name = 'source'"))[0].n);
    const before = await engineRuns();
    // The dead cursor, then the walk reads two pages and the third fetch crashes. The live poll that met the dead cursor
    // commits its replacement and the debt; the recovery walk is an engine run.
    let history = 0;
    const crash = (_: unknown, mode: "live" | "history") => {
      if (mode === "history" && ++history === 3) return "throw" as const;
      v.script.unshift(crash);
      return undefined;
    };
    v.script.push(() => ({ cursorInvalid: true }), crash);
    await until("the walk stops mid-range", async () => ((await s.scope()).resync?.fails ?? 0) >= 1 || (await s.nextPass(), false));
    // The walk's failure is its own: the live read is not counted as failing.
    expect((await s.scope()).fails).toBe(0);
    expect((await s.scope()).history.page).toBe("2");
    expect(await engineRuns()).toBeGreaterThan(before);
    v.script.length = 0;
    s.w.clock.offsetMs += 2 * HOUR;
    await s.settled();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/r1", "acct/message:c1/r2", "acct/message:c1/r3"]);
    expect(v.log.filter((l) => l.includes(":history:")).at(-1)).toContain('"page":"2"');
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(2);
  }), 30_000);
test("debt that comes while a walk waits out its retry waits with it, and the walk's end claims it", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).covered_to).getTime();
    v.add("c1", "r1", T + MIN);
    s.w.clock.offsetMs += 30 * MIN;
    // The dead cursor owes the gap; every history fetch of its walk fails, so the walk waits out its own retry.
    const refuse = (_: unknown, mode: "live" | "history") => {
      v.script.unshift(refuse);
      return mode === "history" ? ("throw" as const) : undefined;
    };
    v.script.push(() => ({ cursorInvalid: true }), refuse);
    await until("the walk waits out its retry", async () => (await s.scope()).resync?.retryAt !== undefined || (await s.nextPass(), false));
    const retryAt = Date.parse((await s.scope()).resync.retryAt);
    // New debt meanwhile (an agent's replay) is owed beside the walk, not due before it.
    const from = new Date(T - HOUR).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    await s.nextPass();
    const held = await s.scope();
    expect(held.owed_from).not.toBeNull();
    expect(new Date(held.next_at).getTime()).toBeGreaterThan(s.now().getTime());
    expect(new Date(held.next_at).getTime()).toBeLessThanOrEqual(Math.max(retryAt, s.now().getTime() + 60_000));
    // The vendor recovers: the walk ends, its end claims the new debt, and everything owed is read once.
    v.script.length = 0;
    s.w.clock.offsetMs += 2 * HOUR;
    await s.settled();
    expect((await s.scope()).owed_from).toBeNull();
    expect((await s.scope()).resync).toBeNull();
    expect(await s.events()).toEqual(["acct/message:c1/r1"]);
  }), 30_000);
test("a live scope gets no Day 0 from a later history-days change: the owe is first-connect only", () =>
  run({}, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("c1", "old", t0 - 3 * DAY);
    await s.connect();
    await s.settled();
    v.scopes = [{ scope: "c1", retire: "keep", historyDays: 7, requiredBy: ["intake"] }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    await s.nextPass();
    const row = await s.scope();
    expect([Number(row.history_days), row.owed_from, row.resync]).toEqual([7, null, null]);
    expect(await s.events()).toEqual([]);
  }), 30_000);
test("a scope the vendor created after activation owes from its creation, announced as news, never Day 0", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    const activation = new Date((await s.scope()).live_since).getTime();
    s.w.clock.offsetMs += 2 * HOUR;
    // A channel created an hour after activation, with a message in it before the kernel learns of it.
    const created = activation + HOUR;
    v.add("c2", "early", created + MIN);
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "c2", retire: "keep", requiredBy: ["intake"], created: new Date(created).toISOString() }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect(new Date((await s.scope("c2")).owed_from).getTime()).toBe(created);
    await until("c2's walk read its debt", async () => ((await s.scope("c2")).state === "live" && (await s.scope("c2")).owed_from === null && (await s.scope("c2")).resync === null) || (await s.nextPass(), false));
    const [early] = await s.w.q("select body->>'recovered' as recovered, body->>'day0' as day0 from events.log where source = 'test' and body->>'id' like '%early%'");
    expect(early).toEqual({ recovered: "true", day0: null });
  }), 30_000);
test("an all-history scope still owes a scope the vendor created after activation", () =>
  run({ historyDays: HISTORY_ALL_DAYS }, async (s, v) => {
    await s.connect();
    await s.idle();
    const activation = new Date((await s.scope()).live_since).getTime();
    s.w.clock.offsetMs += 2 * HOUR;
    const created = activation + HOUR;
    v.add("c2", "early", created + MIN);
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "c2", retire: "keep", requiredBy: ["intake"], created: new Date(created).toISOString() }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect(new Date((await s.scope("c2")).owed_from).getTime()).toBe(created);
    await until("c2's walk read its debt", async () => ((await s.scope("c2")).state === "live" && (await s.scope("c2")).owed_from === null && (await s.scope("c2")).resync === null) || (await s.nextPass(), false));
    const [early] = await s.w.q("select body->>'recovered' as recovered, body->>'day0' as day0 from events.log where source = 'test' and body->>'id' like '%early%'");
    expect(early).toEqual({ recovered: "true", day0: null });
  }), 30_000);
test("only the unlistable range is exposed", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    const live = new Date((await s.scope()).live_since).getTime();
    const lost = { from: new Date(live - 3 * HOUR).toISOString(), to: new Date(live - HOUR).toISOString() };
    v.script.push(() => ({ page: { items: [], done: true, lost: [lost] } }));
    await s.nextPass();
    const d = await s.dispositions();
    expect(d.map((x) => [x.outcome, x.detail])).toEqual([["window_expired", lost]]);
    expect((await s.coreEvents("source.resync_needed")).length).toBe(1);
    expect((await s.scope()).state).toBe("live");
    v.add("c1", "gap1", live - 2 * HOUR);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(lost.from);
    await s.settled();
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked.length).toBeGreaterThan(0);
    expect(walked.every((l) => l.includes(`"since":"${lost.from}"`))).toBe(true);
    // The owed range is announced as it is read back.
    expect(await s.events()).toEqual(["acct/message:c1/gap1"]);
    expect((await s.dispositions()).find((x) => x.outcome === "window_expired")?.resolved_at).not.toBeNull();
  }), 30_000);

test("a resync owes the lost range, announces it once and survives a crash mid-walk", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const live = new Date((await s.scope()).live_since).getTime();
    // The live cursor moves well past the range before the vendor reports it lost, so only the resync can read it.
    s.w.clock.offsetMs += 3 * HOUR;
    await s.nextPass();
    const lost = { from: new Date(live + MIN).toISOString(), to: new Date(live + 10 * MIN).toISOString() };
    for (const [id, dt] of [["x1", 2 * MIN], ["x2", 3 * MIN], ["x3", 4 * MIN]] as const) v.add("c1", id, live + dt);
    v.script.push(() => ({ page: { items: [], done: true, lost: [lost] } }));
    await s.nextPass();
    // Armed before the resync: the walk's second page fetch crashes, whenever the scheduler claims the pass.
    let historyFetches = 0;
    const crash = (_: unknown, mode: "live" | "history") => {
      if (mode === "history" && ++historyFetches === 2) return "throw" as const;
      v.script.unshift(crash);
      return undefined;
    };
    v.script.push(crash);
    await s.api.resync(s.w.ws, "test", "acct", "c1");
    await until("the walk stops mid-range", async () => ((await s.scope()).resync?.fails ?? 0) >= 1 || (await s.nextPass(), false));
    const held = await s.scope();
    expect(held.resync).toMatchObject({ from: lost.from, owed: true });
    // The failing walk keeps its own clock: live reads go on meanwhile.
    expect(held.state).toBe("history");
    v.script.length = 0;
    s.w.clock.offsetMs += 2 * HOUR;
    await s.settled();
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked.length).toBeGreaterThan(2);
    expect(walked.every((l) => l.includes(`"since":"${lost.from}"`))).toBe(true);
    expect((await s.events()).sort()).toEqual(["acct/message:c1/x1", "acct/message:c1/x2", "acct/message:c1/x3"]);
    expect((await s.coreEvents("source.resynced")).length).toBe(1);
    expect((await s.dispositions()).find((x) => x.outcome === "window_expired")?.resolved_at).not.toBeNull();
  }), 30_000);
test("a resync on an empty live scope starts the history walk", () =>
  run({ historyDays: 7 }, async (s, v) => {
    await s.connect();
    await s.idle();
    expect((await s.scope()).state).toBe("live");
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(0);
    const t0 = s.now().getTime();
    for (let d = 1; d <= 3; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    await s.api.due();
    await until("the rebuild walk ends", async () => (await s.scope())?.state === "live" && (await s.scope()).live_run === null);
    expect(Number((await s.w.q("select count(*) as n from src_test.message where baseline"))[0].n)).toBe(3);
    expect(await s.events()).toEqual([]);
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
    // What arrived while the account was away is owed from its last proven coverage and read back once, announced.
    await s.settled("c1");
    expect((await s.events()).sort()).toEqual(["acct/message:c1/after", "acct/message:c1/while-away", "acct/message:c2/one"]);
    expect((await s.w.q("select baseline from src_test.message where ts = 'while-away'"))[0].baseline).toBe(false);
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
    // A rate limit is the vendor's pacing, not a failure in a row: it is shown, and does not back the scope off.
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBe("rate limited");
    // The failed pass records the retry deadline it scheduled, so a fleet read does not call a vendor's wait a stall.
    const retry = (await s.w.q("select next_at < $1 as early from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' and error is not null order by finished_at desc limit 1", [s.now()]))[0];
    expect(retry.early).toBe(false);
    v.script.push(() => "throw");
    s.w.clock.offsetMs += 2 * HOUR + 2 * MIN;
    await until("a plain failure", async () => (await s.scope()).fails === 1 && (await s.scope()).live_run === null);
    expect(backoff(30, 60_000)).toBe(HOUR);
    expect(backoff(1, 60_000)).toBe(60_000);
    expect(backoff(3, 60_000, 1000)).toBe(240_000);
  }), 30_000);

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
    // Move the clock to the scope's next due pass and wait for it: the pass cadence while healthy, the backoff while waiting.
    const duePass = async () => {
      const s0 = await s.scope();
      const due = new Date(s0.next_at).getTime();
      if (due > s.now().getTime()) s.w.clock.offsetMs += due - s.now().getTime() + 1000;
      await s.api.due();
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

test("a reconnect clears a plain failure backoff and polls at once, but never an account pause", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    for (let i = 0; i < 3; i++) {
      v.script.push(() => "throw");
      await duePassOf(s);
    }
    const failing = await s.scope();
    expect(failing.fails).toBe(3);
    expect(new Date(failing.next_at).getTime()).toBeGreaterThan(s.now().getTime() + 2 * MIN);
    const pausedUntil = new Date(s.now().getTime() + 3 * HOUR);
    await s.w.q("update core.source_accounts set paused_until = $1 where source = 'test' and account = 'acct'", [pausedUntil]);
    await s.connect();
    const cleared = await s.scope();
    expect(cleared).toMatchObject({ fails: 0, last_error: null });
    expect(new Date(cleared.next_at).getTime()).toBeLessThanOrEqual(s.now().getTime());
    // The pause is the account's own: the scope is due but nothing is read until it ends.
    expect(new Date((await account(s)).paused_until).getTime()).toBe(pausedUntil.getTime());
    const runs = Number(cleared.runs);
    await s.api.due();
    expect(Number((await s.scope()).runs)).toBe(runs);
  }), 30_000);

test("a history refusal's streak survives the live page that commits before it", () =>
  run({ historyDays: 7, pageSize: 1 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let d = 1; d <= 4; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    const sso = { cause: "sso" as const, message: "Access to the requested organization (o) is blocked by SAML SSO.", url: "https://github.com/orgs/o/sso" };
    // Every history page is refused; the live page each pass is read first and commits. Its success must not clear the
    // history refusal's run, so the third history refusal trips the bound.
    for (let i = 0; i < 3; i++) v.script.push(() => undefined, () => ({ needsAuthorization: sso }));
    await s.connect();
    await s.idle();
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

test("a replay on a scope in an authorization wait owes the range and clears the wait once the walk reads", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    const from = new Date(s.now().getTime() - 2 * HOUR).toISOString();
    v.add("c1", "old", s.now().getTime() - HOUR);
    await s.w.q(
      `update core.source_scopes set auth = '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/settings/connections?connect=test","fails":3,"walk":"live"}', fails = 3 where scope = 'c1'`,
    );
    // A replay is not the owner's reset of the wait: it owes the range.
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(from);
    await s.settled();
    const after = await s.scope();
    expect(after.auth).toBeNull();
    expect(await s.events()).toEqual(["acct/message:c1/old"]);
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
    // A retirement recorded before the bulk marker: reconcile recovers it from the declaration and the bulk policy.
    await s.w.q("update core.dispositions set detail = detail - 'bulk' where outcome = 'retired'");
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").map((d) => d.detail)).toContainEqual({ purge: false, bulk: true });
  }), 30_000);

test("a resync on a scope retired by bulk restores the connection's bulk intent and re-baselines", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "opt", retire: "purge", historyDays: 3 }] }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("opt", "u-old", t0 - DAY, "old");
    s.needs.bulk = true;
    await s.connect();
    await s.idle("c1");
    await until("the optional scope is walked", async () => (await s.scope("opt"))?.state === "live" && (await s.scope("opt")).live_run === null);
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").map((d) => d.detail)).toContainEqual({ purge: false, bulk: true });
    await s.w.q("delete from src_test.users");
    expect(await s.api.resync(s.w.ws, "test", "acct", "opt")).toBeUndefined();
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
    // The fake source's own bulk answer stands in for the connection's column the rebuild just set.
    s.needs.bulk = true;
    await s.api.due();
    await until("the rebuild walk ends", async () => (await s.scope("opt"))?.state === "live" && (await s.scope("opt")).live_run === null);
    expect(await s.w.q("select user_id, baseline from src_test.users")).toEqual([{ user_id: "u-old", baseline: true }]);
    // Retiring it again keeps the latest record alone: the earlier retirement is not left behind.
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").length).toBe(1);
  }), 30_000);

test("a resync on an empty live scope keeps its news boundary, so an item after the last poll is announced", () =>
  run({ cursor: "time", overlapMs: 0 }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    expect(await s.events()).toEqual([]);
    // The item arrives after the poll but before the owner presses Resync: a fresh cursor from now would pass over it.
    v.add("c1", "m-late", s.now().getTime() + 1000);
    s.w.clock.offsetMs += 2000;
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    await s.api.due();
    await until("the late item's event", async () => (await s.events()).includes("acct/message:c1/m-late"));
  }), 30_000);

test("a resync on an empty live scope restores the writes its rebuild needs", () =>
  run({ historyDays: 7 }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    expect(Number((await s.w.q("select count(*) as n from src_test.users"))[0].n)).toBe(0);
    // `users` is not a table the enabled feature requires, so bulk-off would discard it from the history walk.
    const at = s.now().getTime() - DAY;
    v.items.push({ id: "u-old", at, scope: "c1", seq: ++v.seq, item: { at: new Date(at).toISOString(), table: "users", row: { user_id: "u-old", handle: null } } });
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
    // The fake source's own bulk answer stands in for the connection's column the rebuild just set.
    s.needs.bulk = true;
    await s.api.due();
    await until("the rebuild walk ends", async () => (await s.scope())?.state === "live" && (await s.scope()).live_run === null);
    expect(await s.w.q("select user_id from src_test.users")).toEqual([{ user_id: "u-old" }]);
  }), 30_000);

test("a resync that walks an empty scope's gap restores the writes its history needs", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    const from = new Date(s.now().getTime() - 60_000).toISOString();
    const to = new Date(s.now().getTime()).toISOString();
    await s.w.q(
      `insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail, source, account, scope)
       values ($1, 'source', 'test/acct/c1', 'window_expired', 'gone', $2, 'test', 'acct', 'c1')`,
      [s.w.ws, JSON.stringify({ from, to })],
    );
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    // The gap walk writes the unrequired tables too, so the connection keeps bulk ingest on.
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(from);
  }), 30_000);

// The Board's own routes over this world: the sources listing (with the scope probe the runtime hands it) and the Resync route.
function boardApi(s: S) {
  const { store, settings, writes, engine } = s.w.core;
  const routes = [...boardRoutes({ store, settings, writes, work: { engine, now: s.now, attests: () => false }, ports: { sources: { resync: (ws, source, account, scope) => s.api.resync(ws, source, account, scope) } } }), ...connectionRoutes({ store, settings, connections: { decls: () => [], organisations: () => [] }, providers: [], scopesEmpty: async (tx, ws, source, scopes) => (await scopesEmpty(tx, ws, source, scopes, testDecl({}).tables)).empty })];
  const call = async (method: string, path: string, params: Record<string, string> = {}) => {
    const r = routes.find((x): x is Route => !isRaw(x) && x.method === method && x.path === path);
    if (!r) throw new Error(`no ${method} ${path}`);
    return JSON.parse(JSON.stringify(await r.handle({ ws: s.w.ws, user: s.w.ownerId, via: "board", input: {}, params, req: new Request("http://board.test/") })));
  };
  return {
    listing: async () => (await call("GET", "/api/connections/sources")).sources as { scope: string; resync: boolean }[],
    resync: (scope: string) => call("POST", "/api/sources/:source/:account/:scope/resync", { source: "test", account: "acct", scope }),
  };
}

test("Board Resync rebuilds an emptied scope beside a full sibling (the scope's own rows decide, not the source's)", () =>
  run(
    {
      historyDays: 7,
      scopes: [
        { scope: "c1", retire: "keep", requiredBy: ["intake"] },
        { scope: "c2", retire: "keep", requiredBy: ["intake"] },
      ],
    },
    async (s, v) => {
      const at = s.now().getTime() - DAY;
      v.add("c1", "m-c1", at);
      v.add("c2", "m-c2", at);
      await s.connect();
      await s.idle("c1");
      await s.idle("c2");
      await until("both scopes hold their rows", async () => (await s.w.q("select count(*) as n from src_test.message"))[0].n === "2");
      // A writer fix empties both scopes' tables. The first resync's history walk puts only its own rows back.
      await s.w.q("delete from src_test.message");
      expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
      s.needs.bulk = true;
      await s.api.due();
      await until("c1's rebuild walk ends", async () => (await s.scope("c1"))?.state === "live" && (await s.scope("c1")).live_run === null);
      expect((await s.w.q("select count(*) as n from src_test.message where channel_id = 'c1'"))[0].n).toBe("1");
      // c2 lost its rows too: the rows c1 put back in the same table must not answer emptiness for c2.
      // The Board offers Resync on c2 (its own rows are gone) and not on c1, and its route rebuilds it.
      const b = boardApi(s);
      expect(await b.listing()).toEqual([expect.objectContaining({ scope: "c1", resync: false }), expect.objectContaining({ scope: "c2", resync: true })]);
      expect(await b.resync("c2")).toEqual({ ok: true });
      expect((await s.scope("c2")).state).toBe("history");
      await s.api.due();
      await until("c2's rebuild walk ends", async () => (await s.scope("c2"))?.state === "live" && (await s.scope("c2")).live_run === null);
      expect((await s.w.q("select count(*) as n from src_test.message where channel_id = 'c2'"))[0].n).toBe("1");
    },
  ), 30_000);

test("a scope probe never compares a non-text scope column, and a column that is not keyed by scheduler scopes counts as data", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    // Jira keys its sprint tables by an integer board id while its scheduler scopes are `issues` and `boards`.
    const pool = s.w.db.owner.pool;
    await pool.query("create table src_test.sprint (workspace_id uuid not null, board_id integer not null)");
    const probe = async (scopes: string[], tables: Parameters<typeof scopesEmpty>[4]) => Object.fromEntries((await scopesEmpty(pool, s.w.ws, "test", scopes, tables)).empty);
    const sprint = { name: "sprint", scope: "board_id", cols: { board_id: "integer" } };
    const message = { name: "message", scope: "channel_id", cols: { channel_id: "text" } };
    // No table answers per scope: the whole source is asked, so any row in any data table counts.
    expect(await probe(["c1"], [sprint])).toEqual({ c1: true });
    await pool.query("insert into src_test.sprint (workspace_id, board_id) values ($1, 7)", [s.w.ws]);
    expect(await probe(["c1"], [sprint])).toEqual({ c1: false });
    // Beside a table keyed by scheduler scopes (message.channel_id), the unkeyed rows are not data for a scope: c1 is gone, c2 is not.
    await pool.query("insert into src_test.message (workspace_id, channel_id, ts, sent_at, deleted, baseline) values ($1, 'c2', 'm1', now(), false, false)", [s.w.ws]);
    await pool.query("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history_days, every_ms) values ($1, 'test', 'acct', 'c2', 'live', 'keep', now(), '{}', 0, 60000) on conflict do nothing", [s.w.ws]);
    expect(await probe(["c1", "c2"], [sprint, message])).toEqual({ c1: true, c2: false });
    // Every scope's rows gone while a shared table still holds some: the scoped table is empty, so the scopes are gone.
    await pool.query("delete from src_test.message");
    expect(await probe(["c1", "c2"], [sprint, message])).toEqual({ c1: true, c2: true });
  }), 30_000);

test("a gap resync commits its bulk restore and its debt under one claim check", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    const from = new Date(s.now().getTime() - 60_000).toISOString();
    const to = new Date(s.now().getTime()).toISOString();
    await s.w.q(
      `insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail, source, account, scope)
       values ($1, 'source', 'test/acct/c1', 'window_expired', 'gone', $2, 'test', 'acct', 'c1')`,
      [s.w.ws, JSON.stringify({ from, to })],
    );
    // The grant goes after the restore's own check: the debt and the restore are one transaction, checked once, so a
    // claim that would refuse the second cannot leave the connection's bulk ingest on without the debt.
    let checks = 0;
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1", {
      claim: async () => (++checks > 1 ? refuse("not_granted", "the settler's grant is gone") : undefined),
    })).toBeUndefined();
    expect(checks).toBe(1);
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(from);
  }), 30_000);

test("a resync on a scope with a pass in flight is refused", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    await s.w.q("update core.source_scopes set live_run = 'running' where source = 'test' and scope = 'c1'");
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toMatchObject({ code: "superseded" });
    await s.w.q("update core.source_scopes set live_run = null where source = 'test' and scope = 'c1'");
  }), 30_000);

test("a resync on a retired scope the source no longer declares leaves bulk ingest off", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "opt", retire: "purge", historyDays: 3 }] }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("opt", "u-old", t0 - DAY, "old");
    s.needs.bulk = true;
    await s.connect();
    await s.idle("c1");
    await until("the optional scope is walked", async () => (await s.scope("opt"))?.state === "live" && (await s.scope("opt")).live_run === null);
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    // The owner removes the repository from warehouse coverage: the source stops declaring the scope, and its old
    // retirement record still says the bulk rule dropped it.
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }];
    expect(await s.api.resync(s.w.ws, "test", "acct", "opt")).toMatchObject({ code: "not_declared" });
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(false);
  }), 30_000);

test("an empty resync that keeps its live cursor keeps its repair checkpoints", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    // A prior committed high-water mark, as a live page of items would have left.
    await s.w.q("update core.source_scopes set high_committed = now() where scope = 'c1'");
    const before = await s.scope();
    expect(before.live).not.toBeNull();
    expect(before.covered_to).not.toBeNull();
    expect(before.high_committed).not.toBeNull();
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    const after = await s.scope();
    expect(after.live).toEqual(before.live);
    expect(after.covered_to).toEqual(before.covered_to);
    expect(after.high_committed).toEqual(before.high_committed);
  }), 30_000);

test("a resync that restores bulk takes the event head before the scope row", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    const ws = s.w.ws;
    let resyncing: Promise<unknown> | undefined;
    let scopeFree = false;
    await s.w.db.owner.tx(async (tx) => {
      await tx.query("insert into events.heads (workspace_id) values ($1) on conflict do nothing", [ws]);
      await tx.query("select 1 from events.heads where workspace_id = $1 for update", [ws]);
      resyncing = s.api.resync(ws, "test", "acct", "c1");
      // The resync holds nothing but waits on the head; before it takes that, nothing of its has the scope row.
      await until("the resync waits on the event head", async () => {
        const { rowCount } = await s.w.db.owner.pool.query(
          "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%events.heads%' limit 1",
        );
        return rowCount === 1 ? true : undefined;
      });
      scopeFree = (await s.w.db.owner.pool.query("select 1 from core.source_scopes where workspace_id = $1 and source = 'test' and account = 'acct' and scope = 'c1' for update nowait", [ws])).rowCount === 1;
    });
    expect(scopeFree).toBe(true);
    expect(await resyncing).toBeUndefined();
  }), 30_000);

test("retention keeps a scope's retirement record, so its reason and bulk intent stay readable", () =>
  run({}, async (s) => {
    const old = new Date(s.now().getTime() - 63 * DAY);
    await s.w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.dispositions (workspace_id, at, subject_kind, subject, outcome, why, detail) values ($1, $2, 'source', 'test:acct:opt', 'retired', 'bulk ingest is off', '{\"bulk\":true}')", [s.w.ws, old]);
      await tx.query("insert into core.dispositions (workspace_id, at, subject_kind, subject, outcome, why) values ($1, $2, 'source', 'test:acct:opt', 'refused', 'an old refusal')", [s.w.ws, old]);
    });
    await sourcesRetention({ store: s.w.core.store, now: s.now });
    expect((await s.dispositions()).map((d) => [d.outcome, d.detail])).toEqual([["retired", { bulk: true }]]);
  }), 30_000);

test("retention keeps 14 days of the ingest log and each scope's newest row, pass and retirement", () =>
  run({}, async (s) => {
    const ago = (d: number) => new Date(s.now().getTime() - d * DAY);
    await s.w.db.owner.tx(async (tx) => {
      const row = (scope: string, started: Date, finished: Date | null, status: string | null) =>
        tx.query("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, status, finished) values ($1, 'test', $2, $3, $4, $5, $6)", [s.w.ws, scope, started, finished, status, finished !== null]);
      await row("acct/old", ago(20), ago(20), null);
      await row("acct/old", ago(1), ago(1), null);
      await row("acct/quiet", ago(30), ago(30), null);
      // A start marker whose pass never ended ages from its start.
      await row("acct/stuck", ago(20), null, "running");
      await row("acct/stuck", ago(2), ago(2), null);
      // Markers only: the newest stays, the older go.
      await row("acct/dead", ago(30), null, "running");
      await row("acct/dead", ago(20), null, "running");
      // A pass followed only by failures stays: it anchors the outage.
      await tx.query("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, error) values ($1, 'test', 'acct/down', $2, $2, 'HTTP 502')", [s.w.ws, ago(16)]);
      await row("acct/down", ago(20), ago(20), null);
      await tx.query("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, error) values ($1, 'test', 'acct/down', $2, $2, 'HTTP 502')", [s.w.ws, ago(1)]);
      // A retirement after the kept pass stays: it is that pass's cutoff.
      await row("acct/down", ago(18), ago(18), "retired");
    });
    await sourcesRetention({ store: s.w.core.store, now: s.now }, 1);
    const left = await s.w.q("select scope, finished_at is null as open, error, status from src_meta.ingest_run where source = 'test' order by scope, started_at");
    expect(left.map((r) => [r.scope, r.open, r.error ?? r.status])).toEqual([["acct/dead", true, "running"], ["acct/down", false, null], ["acct/down", false, "retired"], ["acct/down", false, "HTTP 502"], ["acct/old", false, null], ["acct/quiet", false, null], ["acct/stuck", false, null]]);
  }), 30_000);

test("two accounts on one scope keep their own cursors and uncovered ranges", () =>
  run({}, async (s, v) => {
    v.add("c1", "m1", s.now().getTime() + 1000);
    for (const account of ["a/b", "a"]) expect(await s.api.connect(s.w.ws, "test", account)).toBeUndefined();
    const status = () => s.w.q("select account, scope, state, cursor, covered_to from src_meta.scopes where source = 'test' order by account");
    await until("both accounts polled", async () => (await status()).filter((r) => r.state === "live" && r.covered_to !== null).length === 2);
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
       values ($1, 'test', 'a', 'b/c1', 'live', 'keep', now(), '{"kind":"time","high":"2026-01-01T00:00:00Z"}', 0, 60000)`,
      [s.w.ws],
    );
    // The scope holds no rows of its own, so it re-baselines; it owes nothing for the other account's range.
    expect(await s.api.resync(s.w.ws, "test", "a", "b/c1")).toBeUndefined();
    expect((await s.w.q("select owed_from from core.source_scopes where source = 'test' and account = 'a' and scope = 'b/c1'"))[0].owed_from).toBeNull();
    expect(await s.api.resync(s.w.ws, "test", "a/b", "c1")).toBeUndefined();
  }), 30_000);

test("a pass writes its running start row before the first page, retires it when it finishes, and it is not a pass", () =>
  run({}, async (s, v) => {
    let seen: { status: string; finished_at: Date | null } | undefined;
    v.script.push(async () => {
      seen = (await s.w.q("select status, finished_at from src_meta.ingest_run where source = 'test' and scope = 'acct/c1'"))[0];
      return undefined;
    });
    await s.connect();
    await s.idle();
    expect(seen?.status).toBe("running");
    expect(seen?.finished_at).toBeNull();
    const rows = await s.w.q("select status, finished_at from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' order by id");
    // The finish row retires the marker: a finished pass never reads as running.
    expect(rows.filter((r) => r.status === "running")).toHaveLength(0);
    // What a completed-pass reader counts: the start marker is not one.
    const completed = Number((await s.w.q("select count(*)::int as n from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' and status is null and finished_at is not null"))[0].n);
    expect(completed).toBe(1);
  }), 30_000);

test("a pass past PASS_MS ends as a failed pass, releases the scope, and the next pass runs", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    const before = Number((await s.scope()).runs);
    // The vendor call is the slow work: it crosses the pass budget and still answers a page.
    v.script.push(() => {
      s.w.clock.offsetMs += 11 * MIN;
      return undefined;
    });
    s.w.clock.offsetMs += MIN;
    await s.api.due();
    await until("the overrun pass failed", async () => {
      const sc = await s.scope();
      return Number(sc.runs) > before && sc.live_run === null && sc.fails === 1 && sc;
    });
    const failed = (await s.w.q("select status, error, finished_at, next_at from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' and error is not null order by id desc limit 1"))[0];
    expect(failed.status).toBeNull();
    expect(failed.finished_at).not.toBeNull();
    expect(String(failed.error)).toBe("ingest pass test/acct/c1 ran past its 10 min deadline (11 min elapsed); ended as failed");
    const sc = await s.scope();
    expect(sc.live_run).toBeNull();
    expect(new Date(sc.next_at).getTime()).toBeGreaterThan(s.now().getTime());
    // The failed pass scheduled the retry, and the sweep did not leave the scope parked.
    await s.nextPass();
  }), 30_000);

test("a history walk past PASS_MS ends unfinished with its cursor kept, and the next pass resumes live", () =>
  run({ historyDays: 7, pageSize: 1 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (const [id, days] of [["old1", 3], ["old2", 2], ["old3", 1]] as const) v.add("c1", id, t0 - days * DAY);
    // Let the live page through, then cross the pass budget on the first history page.
    const slow = (_: unknown, mode: "live" | "history") => {
      if (mode === "live") {
        v.script.unshift(slow);
        return undefined;
      }
      s.w.clock.offsetMs += 11 * MIN;
      return undefined;
    };
    v.script.push(slow);
    await s.connect();
    await until("the history pass overran unfinished", async () => {
      const sc = await s.scope();
      return sc.live_run === null && sc.state === "history" && sc.history !== null;
    });
    const sc = await s.scope();
    expect(sc.history.page).toBe("1");
    expect(sc.last_error).toBeNull();
    const overrun = (await s.w.q("select error, status, finished, finished_at from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' order by id desc limit 1"))[0];
    expect(overrun.error).toBeNull();
    expect(overrun.status).toBeNull();
    expect(overrun.finished).toBe(false);
    expect(overrun.finished_at).not.toBeNull();
    // The committed page is banked, so the next pass resumes at the next history page and finishes to live.
    const seen = v.log.length;
    await s.nextPass();
    expect(v.log.slice(seen).filter((l) => l.includes(":history:"))[0]).toContain('"page":"1"');
    expect((await s.scope()).state).toBe("live");
    expect((await s.w.q("select ts from src_test.message order by ts")).map((r) => String(r.ts))).toEqual(["old1", "old2", "old3"]);
  }), 30_000);

test("the orphan sweep releases a stale running lease or a missing run, never a live lease or a queued/parked run", () =>
  run({}, async (s) => {
    await s.connect();
    await s.idle();
    const claimed = new Date(s.now().getTime() - MIN);
    const link = async (state: "pending" | "running" | "sleeping", lease: Date | null, available = new Date(s.now())) => {
      const task = randomUUID();
      const attempt = randomUUID();
      // A stale claim is not retried here: whether the engine's own sweep fails it first (its outcome releases the scope)
      // or ours sees it first (its lapsed lease releases it), the scope must not stay parked.
      await s.w.db.owner.pool.query("insert into absurd.t_runs (task_id, task_name, params, state, attempts, max_attempts, last_attempt_run) values ($1, 'source', '{}'::jsonb, $2, 1, 1, $3)", [task, state, attempt]);
      await s.w.db.owner.pool.query("insert into absurd.r_runs (run_id, task_id, attempt, state, claimed_by, claim_expires_at, available_at) values ($1, $2, 1, $3, $4, $5, $6)", [attempt, task, state, state === "running" ? "test" : null, lease, available]);
      await s.w.q("update core.source_scopes set live_run = $1 where workspace_id = $2 and source = 'test' and account = 'acct' and scope = 'c1'", [task, s.w.ws]);
      return task;
    };
    const alive = async (task: string) => (await s.w.q("select alive from core.engine_run_liveness where run = $1", [task]))[0]?.alive;
    const live = await link("running", new Date(s.now().getTime() + HOUR));
    expect(await alive(live)).toBe(true);
    await s.api.due();
    expect((await s.scope()).live_run).toBe(live);
    const stale = await link("running", claimed);
    expect(await alive(stale)).toBe(false);
    await s.api.due();
    expect((await s.scope()).live_run).toBeNull();
    // Releasing a dead run also retires its engine task, so a retry cannot start behind the release.
    expect((await s.w.q("select state from absurd.t_runs where task_id = $1", [stale]))[0]?.state).toBe("cancelled");
    // Queued and parked runs are the engine's, however long their queue is: only a lapsed running lease is stale.
    const queued = await link("pending", null, new Date(s.now().getTime() + MIN));
    expect(await alive(queued)).toBe(true);
    await s.api.due();
    expect((await s.scope()).live_run).toBe(queued);
    const parked = await link("sleeping", null, new Date(s.now().getTime() + HOUR));
    expect(await alive(parked)).toBe(true);
    await s.api.due();
    expect((await s.scope()).live_run).toBe(parked);
    const gone = randomUUID();
    await s.w.q("update core.source_scopes set live_run = $1 where workspace_id = $2 and source = 'test' and account = 'acct' and scope = 'c1'", [gone, s.w.ws]);
    await s.api.due();
    expect((await s.scope()).live_run).toBeNull();
  }), 30_000);

test("an ordinary live poll runs from the scheduler with no engine run, and the sweep releases its claim only once it expires", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    const runs = async () => Number((await s.w.q("select count(*)::int as n from absurd.t_runs where task_name = 'source'"))[0].n);
    const engineRuns = await runs();
    v.add("c1", "m1", s.now().getTime() + 1000);
    await s.nextPass();
    expect(await runs()).toBe(engineRuns);
    expect(await s.events()).toContain("acct/message:c1/m1");
    const claim = async (id: string, expired: boolean) =>
      s.w.q(`update core.source_scopes set live_run = $1, live_until = now() + interval '${expired ? "-1" : "60"} seconds' where workspace_id = $2 and source = 'test' and scope = 'c1'`, [id, s.w.ws]);
    // A claim still renewed is left alone, however its engine lookup reads.
    await claim("direct:held", false);
    await s.api.due();
    expect((await s.scope()).live_run).toBe("direct:held");
    await claim("direct:dead", true);
    await s.api.due();
    const released = await s.scope();
    expect(released.live_run).toBeNull();
    expect(released.live_until).toBeNull();
    expect(released.last_error).toBe("the pass's run ended without finishing");
  }), 30_000);

// A pass holds its scope row and writes it twice in one transaction (the second write re-checks the row's foreign key to the
// account); a reconcile holds the account row and then wants the scope row. The write must not need what the reconcile holds.
test("a reconcile overlapping a pass's scope write never deadlocks", () =>
  run({}, async (s) => {
    await s.connect();
    await s.idle();
    const key = { source: "test", account: "acct", scope: "c1" };
    const ws = s.w.ws;
    let reconciled: ReturnType<S["api"]["reconcile"]> | undefined;
    const bump = (tx: { query(sql: string, params: unknown[]): Promise<unknown> }) => tx.query("update core.source_scopes set fails = fails + 1 where workspace_id = $1 and source = $2 and account = $3 and scope = $4", [ws, key.source, key.account, key.scope]);
    await s.w.core.store.tx(async (tx) => {
      await tx.query("select 1 from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4 for update", [ws, key.source, key.account, key.scope]);
      await bump(tx);
      reconciled = s.api.reconcile(ws, "test", "acct");
      // The reconcile holds the account row once the owner connection cannot take it.
      await until("the reconcile holds the account", async () => ((await s.w.db.owner.pool.query("select 1 from core.source_accounts where source = 'test' and account = 'acct' for update nowait").then(() => false, () => true)) ? true : undefined));
      await bump(tx);
    });
    expect(await reconciled).toBeUndefined();
    expect(Number((await s.scope()).fails)).toBeGreaterThan(0);
  }), 30_000);

test("source_replay is an unreviewed core write that owes from a chosen time, announces it once and keeps the live position", () => {
  const seen: unknown[] = [];
  return run({ historyDays: 7, overlapMs: 10 * MIN, pageSize: 3, review: async (r) => (seen.push(r.write.args), { decision: "approve" as const, reason: "checked" }) }, async (s) => {
    await s.connect();
    await s.idle();
    const before = await s.scope();
    const t0 = new Date(before.live_since).getTime();
    const from = new Date(t0 - 3 * DAY).toISOString();
    // Below the cursor the first history walk covered, so only a replay can read it.
    s.vendor.add("c1", "missed", t0 - 2 * DAY);
    await s.w.q("update core.source_scopes set module_state = '{\"kept\":true}'::jsonb where workspace_id = $1 and source = 'test' and account = 'acct' and scope = 'c1'", [s.w.ws]);

    const steward = await s.w.agent("steward", true);
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'source_replay') on conflict do nothing", [s.w.ws, steward]);
    const results: ToolResult[] = [];
    s.w.bodies.set(steward, async (ctx) => {
      results.push(await ctx.tool("replay", { connection: "core", tool: "source_replay", args: { source: "test", account: "acct", scope: "c1", from, reason: "backfill the missing day" } }));
      return {};
    });
    const task = await s.w.task(steward, { title: "Backfill the source scope" });
    await until("the replay result", async () => results.length > 0);
    await s.w.settled(task);
    expect(results[0]).toMatchObject({ kind: "ok" });

    const after = await s.scope();
    expect(new Date(after.owed_from).toISOString()).toBe(from);
    expect(after.live).toEqual(before.live);
    expect(after.live_since).toEqual(before.live_since);
    expect(after.module_state).toEqual({ kept: true });
    expect(after.live_run).toBeNull();
    // A re-read destroys nothing: no review runs.
    expect(seen).toHaveLength(0);
    expect((await s.w.q("select access, review, needs_owner from core.tools where connection = 'core' and tool = 'source_replay'"))[0]).toEqual({ access: "write", review: "none", needs_owner: false });
    expect((await s.coreEvents("source.replayed")).map((e) => e.body)).toEqual([expect.objectContaining({ source: "test", account: "acct", scope: "c1", from, reason: "backfill the missing day" })]);

    await s.settled();
    expect(await s.w.q("select baseline from src_test.message where ts = 'missed'")).toHaveLength(1);
    expect(await s.events()).toEqual(["acct/message:c1/missed"]);

    // A second replay of the same range re-reads the same rows: no duplicate and no news.
    const count = Number((await s.w.q("select count(*) as n from src_test.message"))[0].n);
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    await s.settled();
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(count);
    expect(await s.events()).toEqual(["acct/message:c1/missed"]);
  });
}, 30_000);

test("source_replay owes from any instant; a second replay merges into the same debt", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle();
    const sc = await s.scope();
    const old = new Date(new Date(sc.live_since).getTime() - 30 * DAY).toISOString();
    const later = new Date(new Date(sc.live_since).getTime() - DAY).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", later)).toMatchObject({ from: later });
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", old)).toMatchObject({ from: old });
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(old);
    await s.api.due();
    await until("the replay walk ends", async () => {
      const row = await s.scope();
      return row.state === "live" && row.live_run === null && row.resync === null && row.owed_from === null && row;
    });
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", "start")).toMatchObject({ code: "bad_args" });
  }), 30_000);

test("source_replay announces a row a vendor lists beyond the replay's end", () =>
  run({ historyDays: 7 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const sc = await s.scope();
    const from = new Date(new Date(sc.live_since).getTime() - DAY).toISOString();
    const at = new Date(s.now().getTime() + MIN).toISOString();
    // The live read is the pass's first fetch; the history read then answers a row past the window's end.
    v.script.push(() => undefined, () => ({ page: { items: [{ at, table: "message", row: { channel_id: "c1", ts: "late", text: "late", sent_at: at, deleted: false } }], done: true } }));
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    await s.api.due();
    await until("the replay walk ends", async () => {
      const row = await s.scope();
      return row.state === "live" && row.live_run === null && row.resync === null && row;
    });
    expect(await s.events()).toEqual(["acct/message:c1/late"]);
  }), 30_000);

test("source_replay repairs a live row whose update the live feed missed", () =>
  run({ historyDays: 7, overlapMs: 0, pageSize: 3 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const live = new Date((await s.scope()).live_since).getTime();
    const sent = new Date(live - 6 * MIN).toISOString();
    // The live feed's row, from before the update it missed; only the replay will list the newer edit.
    await s.w.q(
      "insert into src_test.message (workspace_id, channel_id, ts, text, sent_at, edited_at, deleted, baseline) values ($1, 'c1', 'm1', 'before', $2, $2, false, false)",
      [s.w.ws, sent],
    );
    const edited = new Date(live - 5 * MIN).toISOString();
    v.add("c1", "m1", live - 5 * MIN, "after");
    v.items.at(-1)!.item = { at: edited, table: "message", row: { channel_id: "c1", ts: "m1", text: "after", sent_at: sent, edited_at: edited, deleted: false } };

    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", new Date(live - DAY).toISOString())).toMatchObject({ from: expect.any(String) });
    await s.api.due();
    await until("the replay walk ends", async () => {
      const sc = await s.scope();
      return sc.state === "live" && sc.live_run === null && sc.resync === null && sc;
    });
    const [row] = await s.w.q("select text, baseline from src_test.message where ts = 'm1'");
    expect(row).toEqual({ text: "after", baseline: false });
    // The edit the live feed missed is news once the recovery walk reads it.
    expect(await s.events()).toEqual(["acct/message:c1/m1"]);
  }), 30_000);

test("source_replay while a pass holds the scope owes the range for the pass to end into", () =>
  run({}, async (s) => {
    await s.connect();
    await s.idle();
    await s.w.q("update core.source_scopes set live_run = 'held' where workspace_id = $1 and source = 'test' and account = 'acct' and scope = 'c1'", [s.w.ws]);
    const from = new Date(s.now().getTime() - HOUR).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(from);
  }), 30_000);

test("a receipt inside a range its connection still owes survives the receipt prune, so the walk announces nothing twice", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    v.add("c1", "seen", s.now().getTime() + 1000);
    await s.nextPass();
    expect(await s.events()).toEqual(["acct/message:c1/seen"]);
    // The log forgot the announcement long ago and the receipt is past its own 30 days.
    await s.w.q("update events.keys set at = at - interval '40 days' where source = 'test'");
    await s.w.q("delete from events.log where source = 'test'");
    const from = new Date(s.now().getTime() - 60 * DAY).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    expect(await pruneKeys(s.w.core.store, s.w.ws, new Date(Date.now() - 30 * DAY))).toBe(0);
    await s.settled();
    expect(await s.events()).toEqual([]);
    // Once nothing is owed, the receipt ages out as any other.
    expect(await pruneKeys(s.w.core.store, s.w.ws, new Date(Date.now() - 30 * DAY))).toBe(1);
  }), 30_000);

test("a vendor that refuses even a fresh live cursor fails the pass once, never replacing it again and again", () =>
  run({ cursor: "token" }, async (s, v) => {
    await s.connect();
    await s.idle();
    // Every live read refuses its cursor; the recovery walk reads fine.
    const refuse = (_: unknown, mode: "live" | "history") => (v.script.unshift(refuse), mode === "live" ? { cursorInvalid: true as const } : undefined);
    v.script.push(refuse);
    await until("the pass backs off", async () => (await s.scope()).fails === 1 || (await s.nextPass(), false));
    v.script.length = 0;
    const sc = await s.scope();
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(2);
    expect(sc.fails).toBe(1);
    expect(sc.last_error).toBe("the vendor refused a fresh live cursor too");
  }), 30_000);

test("a doorbell starts a live pass at once, and a ring during a pass reads live again in that pass", () =>
  run({ cursor: "token", pageSize: 10 }, async (s, v) => {
    await s.connect();
    await s.settled();
    const ring = async () => expect(await s.api.wake(s.w.ws, "test", "acct")).toBe(true);
    // Only the listen holding the account's lease may ring.
    expect(await s.api.wake(s.w.ws, "test", "acct")).toBe(false);
    await s.w.q("update core.source_accounts set lease_holder = $1, lease_until = now() + interval '1 day' where source = 'test' and account = 'acct'", [s.api.holder]);
    // Idle with its cadence far off: the ring alone starts the pass, with no clock moved and no scheduler tick.
    await s.w.q("update core.source_scopes set next_at = now() + interval '1 hour' where scope = 'c1'");
    const before = Number((await s.scope()).runs);
    v.add("c1", "m1", s.now().getTime());
    await ring();
    await until("the rung pass reads m1", async () => (await s.events()).includes("acct/message:c1/m1") && Number((await s.scope()).runs) > before && (await s.scope()).live_run === null);
    // A ring while the pass's live read is in flight: the update it announces is read again in the same pass, not at the cadence.
    const fetch = v.calls.fetch;
    let rang = false;
    v.calls.fetch = async (...a) => {
      const r = await fetch(...a);
      if (!rang && a[4] === "live") {
        rang = true;
        v.add("c1", "m2", s.now().getTime());
        await ring();
      }
      return r;
    };
    const runs = Number((await s.scope()).runs);
    await ring();
    await until("m2 is read", async () => (await s.events()).includes("acct/message:c1/m2"));
    await until("the scope is idle", async () => (await s.scope()).live_run === null);
    expect(Number((await s.scope()).runs)).toBe(runs + 1);
    expect(Number((await s.scope()).wakes)).toBe(3);
  }));
