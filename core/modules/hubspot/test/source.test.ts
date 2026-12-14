import { expect, test } from "bun:test";
import { hubspot as expected } from "../../../test/fixtures/expected-hubspot.ts";
import { sourceSuite, withWorld, type SourceSuite } from "../../../test/fixtures/source-suite.ts";
import type { Vendor } from "../../../test/fixtures/source-world.ts";

import { hubspot } from "../src/source.ts";
import { hubspotVendor, T0 } from "./vendor.ts";

type V = ReturnType<typeof hubspotVendor>;
const MIN = 60_000;
const SCOPE = "select state, history, resync, fails, last_error, next_at, baseline_from from core.source_scopes where scope = 'contacts'";
const LAST_RUN = "select finished, total, fetched, rows, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' and status is distinct from 'running' order by finished_at desc limit 1";
const suite: SourceSuite<V> = {
  module: "hubspot",
  connection: "hubspot",
  impl: (now) => hubspot({ now }),
  vendor: () => hubspotVendor(),
  at: T0,
  async play(w, v) {
    await w.connect();
    await w.settle();
    v.changed();
    await w.advance(60 * MIN);
    await w.advance(5 * MIN);
  },
  expected,
};
const contactsOnly: SourceSuite<V> = { ...suite, settings: { hubspot_objects: "contacts" } };
const searches = (w: { requests: { tool: string; args: Record<string, unknown> }[] }) => w.requests.filter((r) => r.tool === "search_crm_objects" && r.args.objectType === "contacts");

sourceSuite(suite);

// A page the portal cannot return whole: asked again smaller, once per refusal.
const oversized = (hits: { n: number }) => (vendor: Vendor): Vendor => (tool, args) => {
  if (tool === "search_crm_objects" && args.objectType === "contacts" && Number(args.limit) > 100) {
    hits.n++;
    throw new Error("oversized: hubspot.search_crm_objects answered 2000000 bytes, too many for one read");
  }
  return vendor(tool, args);
};

// Each page's first read is terminal-short; the retry finds the continuation the lagging index withheld.
const shortOnce = () => {
  const attempts = new Map<string, number>();
  return (vendor: Vendor): Vendor => (tool, args) => {
    const spec = JSON.stringify(args);
    if (tool !== "search_crm_objects" || !spec.includes('"operator":"LT"')) return vendor(tool, args);
    const answer = vendor(tool, args);
    const since = /"operator":"GTE","value":"([^"]+)"/.exec(spec)?.[1];
    if (since === undefined || typeof answer !== "object" || answer === null || !("results" in answer) || !Array.isArray(answer.results)) return answer;
    const attempt = (attempts.get(since) ?? 0) + 1;
    attempts.set(since, attempt);
    return attempt === 1 ? { ...answer, total: answer.results.length + 5, paging: undefined } : answer;
  };
};

// Page boundaries, continuations, drifting totals and oversize reads: whatever the walk meets, every contact lands exactly once.
const walks: { name: string; scenario?: SourceSuite<V>; seed(v: V): void; wrap?: (hits: { n: number }) => (vendor: Vendor) => Vendor; passes?: number; n: number; check?(w: Parameters<Parameters<typeof withWorld<V>>[1]>[0], run: Record<string, unknown>, hits: { n: number }): void }[] = [
  // A multi-page walk may serve an edited record twice, so it reports no fetched count for the shortfall comparison.
  { name: "ties at a page boundary lose nothing", seed: (v) => v.bulk(450), n: 450, check: (_w, run) => expect(run.fetched).toBeNull() },
  {
    name: "a short page carrying a continuation is followed to the next page",
    scenario: contactsOnly,
    seed: (v) => { v.spread(450); v.pageCap = 150; },
    n: 450,
    // The short first page did not end the search: the walk kept asking from the last record's time.
    check: (w, run) => { expect(run).toMatchObject({ finished: true, error: null }); expect(searches(w).length).toBeGreaterThan(3); },
  },
  {
    name: "a drifting total does not end the pass before its continuation is exhausted",
    scenario: contactsOnly,
    // The history pages that carry a continuation report drifting totals; the last reports what it served.
    seed: (v) => { v.spread(450); v.drift = (page, total) => (total === 0 ? 0 : page === 1 ? 4950 : page === 2 ? 4900 : total); },
    n: 450,
    // The first page's count is the pass's work set; later drift must not change the recorded diagnostic.
    check: (_w, run) => { expect(run).toMatchObject({ finished: true, error: null, fetched: null }); expect(Number(run.total)).toBe(4950); },
  },
  { name: "a short id page carrying a continuation goes on from its last id", seed: (v) => { v.bulk(450); v.tieCap = 150; }, n: 450 },
  { name: "records the index counted at a bulk-edit time but did not serve are read again", seed: (v) => { v.bulk(450); v.hideFirstRound = 100; }, n: 450 },
  { name: "a page too large for one read is asked again smaller", seed: (v) => v.bulk(250), wrap: oversized, n: 250, check: (_w, _run, hits) => expect(hits.n).toBeGreaterThan(0) },
  {
    // A counter carried from the resolved pages would cap a later page after a single retry and fail the whole walk.
    name: "a shortfall at one page does not spend a later page's retry budget",
    scenario: contactsOnly,
    seed: (v) => { v.spread(650); v.pageCap = 150; },
    wrap: shortOnce,
    passes: 8,
    n: 650,
    check: async (w, run) => { expect(run).toMatchObject({ finished: true, error: null }); expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null, fails: 0 }); },
  },
];
for (const row of walks) {
  test(row.name, () => {
    const hits = { n: 0 };
    return withWorld(row.scenario ?? suite, async (w, v) => {
      row.seed(v);
      await w.connect();
      await w.settle();
      for (let pass = 0; pass < (row.passes ?? 0); pass++) await w.advance(15 * MIN + 1_000);
      const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
      expect(ids.length).toBe(row.n);
      expect(new Set(ids).size).toBe(row.n);
      await row.check?.(w, (await w.w.q(LAST_RUN))[0], hits);
    }, row.wrap ? { wrap: row.wrap(hits) } : {});
  }, 120_000);
}

// An index that lags: the page is held retryable (the scope keeps its page, backs off on its own clock and finishes nothing) and, once the
// index catches up, the walk re-reads it and ends live with every contact.
const lagging: { name: string; seed(v: V, lag: { on: boolean }): void; wrap?: (hits: { n: number }) => (vendor: Vendor) => Vendor; hold?(w: Parameters<Parameters<typeof withWorld<V>>[1]>[0]): Promise<void>; release(v: V): void; held(s: Record<string, any>, w: Parameters<Parameters<typeof withWorld<V>>[1]>[0], hits: { n: number }): Promise<void> | void; n: number }[] = [
  {
    name: "a growing total on a short terminal page stays retryable",
    // The first history page counts 201 and serves 200 with a continuation; the next serves 50 and reports a higher total with no continuation.
    seed: (v, lag) => { v.spread(250); v.drift = (_page, total) => (!lag.on || total === 0 ? total : total >= 250 ? 201 : 206); },
    release: (v) => v.spread(450),
    // The held page keeps its own time boundary, so the retry resumes there instead of the history window start.
    held: (s) => { expect(s.fails).toBe(0); expect(s.last_error).toBeNull(); expect(JSON.parse(s.history.page).s).toBeGreaterThan(new Date(s.baseline_from).getTime()); },
    n: 450,
  },
  {
    // The first history page hides an older contact while it carries a continuation; the next page is short, which reveals the index was behind.
    name: "a shortfall later in the walk re-reads earlier history",
    seed: (v, lag) => { v.spread(250); v.hideFirstGte = 1000; v.drift = (_page, total) => (lag.on && total > 0 && total < 250 ? total + 100 : total); },
    release: (v) => { delete v.hideFirstGte; },
    held: async (_s, w) => expect((await w.rows("contact")).some((r) => String(r.contact_id) === "1000")).toBe(false),
    n: 250,
  },
  { name: "a single history page short of its total stays retryable", seed: (v) => { v.shortfall = true; }, release: (v) => { v.shortfall = false; }, held: (s) => expect(s.fails).toBe(0), n: 3 },
  {
    name: "a short page after an oversized read is held retryable",
    seed: (v) => { v.shortfall = true; },
    wrap: oversized,
    release: (v) => { v.shortfall = false; },
    // The reduced page size survives the hold: the retry asks 100, not the oversized 200 again.
    held: (s, _w, hits) => { expect(hits.n).toBeGreaterThan(0); expect(s.fails).toBe(0); expect(s.last_error).toBeNull(); expect(JSON.parse(s.history.page).n).toBe(100); },
    n: 3,
  },
  {
    // The same page stays short across its retries; past the cap the walk fails loudly so a lagging index cannot hold the scope silently forever.
    name: "a shortfall that never clears fails the walk instead of holding it forever",
    seed: (v) => { v.shortfall = true; },
    hold: async (w) => { for (let pass = 0; pass < 2; pass++) await w.advance(15 * MIN + 1_000); await w.advance(15 * MIN + 1_000, { failures: true }); },
    release: (v) => { v.shortfall = false; },
    held: (s) => { expect(Number(s.fails)).toBeGreaterThanOrEqual(1); expect(s.last_error).toContain("HubSpot's index is behind"); },
    n: 3,
  },
];
for (const row of lagging) {
  test(row.name, () => {
    const hits = { n: 0 };
    const lag = { on: true };
    return withWorld(contactsOnly, async (w, v) => {
      row.seed(v, lag);
      await w.connect();
      await w.settle();
      await row.hold?.(w);
      const s = (await w.w.q(SCOPE))[0];
      expect(s).toMatchObject({ state: "history", resync: null });
      expect(s.history).not.toBeNull();
      expect(s.next_at).not.toBeNull();
      await row.held(s, w, hits);
      if (!row.hold) expect((await w.w.q(LAST_RUN))[0].finished).toBe(false);
      lag.on = false;
      row.release(v);
      await w.advance(row.hold ? 2 * 60 * MIN : 15 * MIN + 1_000);
      expect((await w.rows("contact")).length).toBe(row.n);
      expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null, fails: 0 });
      if (!row.hold) expect((await w.w.q(LAST_RUN))[0]).toMatchObject({ finished: true, error: null });
    }, row.wrap ? { wrap: row.wrap(hits) } : {});
  }, 120_000);
}

test("a completed live pass advances the cursor to the poll time", () =>
  withWorld(contactsOnly, async (w) => {
    await w.connect();
    await w.settle();
    await w.advance(15 * MIN);
    const live = (await w.w.q("select live from core.source_scopes where scope = 'contacts'"))[0].live;
    expect(Date.parse(live.high)).toBeGreaterThanOrEqual(T0.getTime() + 15 * MIN);
  }), 120_000);

test("a numeric offset without a continuation token does not prolong the walk", () =>
  withWorld(contactsOnly, async (w) => {
    await w.connect();
    await w.settle();
    expect((await w.rows("contact")).length).toBe(3);
    // One live window with no contacts, one history page with all three: the answer's `offset` is not a continuation.
    const reads = w.requests.filter((r) => r.tool === "search_crm_objects" && r.args.objectType === "contacts");
    expect(reads.length).toBe(2);
  }), 120_000);

test("a failed continuation holds the cursor at the last page read and resumes there", () => {
  let fail = true;
  let reads = 0;
  return withWorld(contactsOnly, async (w, v) => {
    v.spread(450);
    await w.connect();
    await w.advance(0, { failures: true });
    expect((await w.rows("contact")).length).toBe(200);
    // The silent baseline walk fails on its own clock: the scope's last_error names the drop and its backoff is set.
    const failed = (await w.w.q(SCOPE))[0];
    expect(failed.last_error).toContain("dropped");
    expect(failed.state).toBe("history");
    expect(failed.resync).toBeNull();
    expect(Number(failed.fails)).toBeGreaterThanOrEqual(1);
    expect(failed.next_at).not.toBeNull();
    expect((await w.w.q("select error from src_meta.ingest_run where scope = 'acct/contacts' and error is not null"))[0].error).toContain("dropped");
    const held = JSON.parse(failed.history.page);
    expect(held.o).toBeUndefined();
    expect(held.s).toBe(T0.getTime() - 3 * 60 * 60_000 + 199_000);
    const mark = w.requests.length;
    await w.advance(15 * MIN + 1_000);
    expect((await w.rows("contact")).length).toBe(450);
    const resumed = w.requests.slice(mark).filter((r) => r.tool === "search_crm_objects" && r.args.objectType === "contacts");
    expect(resumed.some((r) => JSON.stringify(r.args).includes(`"value":"${held.s}"`))).toBe(true);
    expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null, fails: 0 });
    const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
    expect(ids.length).toBe(450);
    expect(new Set(ids).size).toBe(450);
  }, {
    wrap: (vendor) => (tool, args) => {
      // The live walk's one GTE page and the first history page read, then the continuation after them fails.
      if (tool === "search_crm_objects" && args.objectType === "contacts" && JSON.stringify(args).includes('"operator":"GTE"')) {
        reads++;
        if (fail && reads === 3) {
          fail = false;
          throw new Error("hubspot search dropped");
        }
      }
      return vendor(tool, args);
    },
  });
}, 120_000);

test("a record edited across a page is not counted twice", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.spread(220);
    const since = new Date(T0.getTime() - 3 * 60 * MIN).toISOString();
    const scope = { account: "acct", scope: "contacts" };
    const first = await w.impl.fetch(scope, { since }, "live", {}, w.ctx);
    if (!first.next || first.next.kind !== "time" || first.next.page === undefined) throw new Error("expected a continuation page");
    // Move the first record ahead of the boundary, so the next page serves it again.
    v.retime(1000, -3 * 60 * MIN + 210_000);
    const second = await w.impl.fetch(scope, { since, page: first.next.page }, "live", {}, w.ctx);
    expect(second.done).toBe(true);
    expect(second.measured?.total).toBe(220);
    expect(second.measured?.fetched).toBeUndefined();
  }), 120_000);

test("a resumed live walk keeps its original poll time as the high-water mark", () =>
  withWorld(contactsOnly, async (w, v) => {
    await w.connect();
    await w.settle();
    const live = (await w.w.q("select live from core.source_scopes where scope = 'contacts'"))[0].live;
    const polled = Date.parse(String(live.high));
    const since = new Date(polled - 2 * 60 * MIN).toISOString();
    // The walk resumes hours after its first page, as after an outage.
    w.w.clock.offsetMs += 5 * 60 * MIN;
    v.changed();
    const page = await w.impl.fetch({ account: "acct", scope: "contacts" }, { since, page: JSON.stringify({ s: Date.parse(since), p: polled, l: Date.parse(since) }) }, "live", {}, w.ctx);
    if (!page.next || page.next.kind !== "time") throw new Error("expected a live cursor");
    expect(Date.parse(page.next.high)).toBe(polled);
  }), 120_000);

test("history counts only records before the live start", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.liveOnly();
    await w.connect();
    await w.settle();
    const run = (await w.w.q("select total, fetched, rows from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' and status is distinct from 'running' order by finished_at desc limit 1"))[0];
    expect(Number(run.total)).toBe(3);
    expect(Number(run.fetched)).toBe(3);
    expect(Number(run.rows)).toBe(4);
  }), 120_000);

test("with only the apps platform enabled, owners are kept and no record is", () =>
  withWorld({ ...suite, features: ["apps-platform"] }, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("users")).map((r) => r.user_id)).toEqual(["11", "12"]);
    expect(await w.rows("contact")).toEqual([]);
    expect(await w.rows("deal_stage")).toEqual([]);
  }, { bulk: false }), 120_000);

// A silent resync repairs a CRM record the live feed held when HubSpot's own modified time is newer, and never writes an older copy over it.
test("a silent resync updates a changed record the live feed wrote, without news, and leaves a newer live value alone", async () => {
  const { commitPage, loadScope } = await import("../../../src/sources/index.ts");
  const { sourcesDb } = await import("../../../test/fixtures/source-world.ts");
  const { decl } = await import("../src/source.ts");
  const w = await sourcesDb();
  try {
    const parsed = await w.apply(decl, "hubspot");
    const key = { source: "hubspot", connection: "hubspot", account: "acct", scope: "contacts" };
    const liveSince = new Date(T0.getTime() - 60 * MIN);
    await w.db.store.tx(async (tx) => {
      await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'hubspot', 'acct', $2)", [w.ws, liveSince]);
      await tx.query(
        `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history, history_days, every_ms, live_run)
         values ($1, 'hubspot', 'acct', 'contacts', 'history', 'keep', $2, $3, $4, 365, 60000, 'r1')`,
        [w.ws, liveSince, JSON.stringify({ kind: "time", high: liveSince.toISOString() }), JSON.stringify({ kind: "time", high: liveSince.toISOString() })],
      );
    });
    const ctx = { decl: parsed, attests: false, writes: () => true, now: new Date() };
    const at = (ms: number) => new Date(T0.getTime() + ms).toISOString();
    const item = (stage: string, edited: string) => ({ at: edited, table: "contact", row: { contact_id: "1", email: "a@x.com", lifecycle_stage: stage, source_updated_at: edited } });
    const commit = async (walk: "live" | "history", items: unknown[], silent: boolean) => {
      const s = await w.db.store.tx((tx) => loadScope(tx, w.ws, key, { lock: false }));
      return w.db.store.tx((tx) => commitPage(tx, w.ws, key, { items, done: false, silent }, { kind: "pass", run: "r1", walk, readCursor: (walk === "live" ? s?.live : s?.history) ?? null }, ctx));
    };
    const stage = async () => (await w.db.owner.pool.query("select lifecycle_stage, baseline from src_hubspot.contact")).rows[0];
    await commit("live", [item("lead", at(10 * MIN))], false);
    expect(await stage()).toEqual({ lifecycle_stage: "lead", baseline: false });
    await commit("history", [item("customer", at(20 * MIN))], true);
    expect(await stage()).toMatchObject({ lifecycle_stage: "customer" });
    await commit("history", [item("lead", at(5 * MIN))], true);
    expect(await stage()).toMatchObject({ lifecycle_stage: "customer" });
  } finally {
    await w.close();
  }
}, 60_000);
