import { type ScopeDecl, type SourceDecl } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { refuse } from "../../src/kinds/index.ts";
import { sourcesRetention } from "../../src/sources/index.ts";
import { pruneKeys } from "../../src/events/index.ts";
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

const account = async (s: S) => (await s.w.q("select paused_until, limits, max_passes from core.source_accounts where source = 'test' and account = 'acct'"))[0];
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
  // Both accounts declare `c1` and `b/c1`: account `a/b` scope `c1` and account `a` scope `b/c1` share the text `test/a/b/c1`.
  // Declared, not hand-made: the kernel's own reconcile (its first tick, then hourly) may land at any point and retires a scope
  // the source does not declare.
  run({ scopes: ["b/c1", "c1"].map((scope) => ({ scope, retire: "keep" as const, requiredBy: ["intake"] })) }, async (s, v) => {
    v.add("c1", "m1", s.now().getTime() + 1000);
    for (const account of ["a/b", "a"]) expect(await s.api.connect(s.w.ws, "test", account)).toBeUndefined();
    const status = () => s.w.q("select account, scope, state, cursor, covered_to from src_meta.scopes where source = 'test' order by account, scope");
    const polled = () => s.w.q("select 1 from core.source_scopes where source = 'test' and state = 'live' and covered_to is not null and live_run is null");
    // Each try starts whatever first poll is due, never waiting on the scheduler's own tick.
    await until("both accounts polled", async () => {
      await s.api.due();
      return (await polled()).length === 4;
    });
    // One row per account and scope: neither account overwrote the other's cursor.
    expect((await status()).map((r) => [r.account, r.scope, r.cursor?.kind])).toEqual([["a", "b/c1", "time"], ["a", "c1", "time"], ["a/b", "b/c1", "time"], ["a/b", "c1", "time"]]);
    // An uncovered range recorded for account `a/b` scope `c1` is never account `a` scope `b/c1`'s to resync.
    await s.w.db.owner.pool.query(
      `insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail, source, account, scope)
       values ($1, 'source', 'test/a/b/c1', 'window_expired', 'test', '{"from":"2026-01-01T00:00:00Z","to":"2026-01-02T00:00:00Z"}', 'test', 'a/b', 'c1')`,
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

test("a scope an engine run held before every pass was claimed is given back by the migration, and its run ends", () =>
  run({}, async (s) => {
    await s.connect();
    await s.idle();
    const task = randomUUID();
    const attempt = randomUUID();
    await s.w.db.owner.pool.query("insert into absurd.t_runs (task_id, task_name, params, state, attempts, max_attempts, last_attempt_run) values ($1, 'source', '{}'::jsonb, 'running', 1, 5, $2)", [task, attempt]);
    await s.w.db.owner.pool.query("insert into absurd.r_runs (run_id, task_id, attempt, state, claimed_by, claim_expires_at, available_at) values ($1, $2, 1, 'running', 'test', now() + interval '1 hour', now())", [attempt, task]);
    await s.w.q("update core.source_scopes set live_run = $1, live_until = null where workspace_id = $2 and source = 'test' and account = 'acct' and scope = 'c1'", [task, s.w.ws]);
    // Such a claim never expires: only the migration gives it back.
    await s.api.due();
    expect((await s.scope()).live_run).toBe(task);
    await s.w.db.owner.pool.query(readFileSync(new URL("../../migrations/202612112300_source_passes_claimed.sql", import.meta.url), "utf8"));
    expect((await s.w.q("select state from absurd.t_runs where task_id = $1", [task]))[0]?.state).toBe("cancelled");
    expect((await s.scope()).live_run).toBeNull();
    await s.nextPass();
  }), 30_000);

test("every pass runs from the scheduler with no engine run, and the sweep releases its claim only once it expires", () =>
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
    // A claim still renewed is left alone.
    await claim("held", false);
    await s.api.due();
    expect((await s.scope()).live_run).toBe("held");
    await claim("dead", true);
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
