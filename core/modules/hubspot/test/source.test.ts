import { expect, test } from "bun:test";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { portSuite, withWorld, type PortSuite } from "../../../test/fixtures/port-suite.ts";
import relations from "./tapes/relations.legacy.json" with { type: "json" };

import { hubspot } from "../src/source.ts";
import { hubspotVendor, T0 } from "./vendor.ts";

const golden = readGolden(new URL("./tapes/scenario.legacy.json", import.meta.url).pathname);
const MIN = 60_000;
const SCOPE = "select state, history, resync, fails, last_error, next_at, baseline_from from core.source_scopes where scope = 'contacts'";
const LAST_RUN = "select finished, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' and status is distinct from 'running' order by finished_at desc limit 1";
const suite: PortSuite<ReturnType<typeof hubspotVendor>> = {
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
  golden,
  relations,
};

portSuite(suite);

test("first connect reads every contact, including one older than the history window", () =>
  withWorld(suite, async (w) => {
    await w.connect();
    await w.settle();
    const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
    expect(ids).toContain("3");
  }), 120_000);

const contactsOnly: PortSuite<ReturnType<typeof hubspotVendor>> = { ...suite, settings: { hubspot_objects: "contacts" } };

test("ties at a page boundary lose nothing", () =>
  withWorld(suite, async (w, v) => {
    v.bulk(450);
    await w.connect();
    await w.settle();
    const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
    expect(ids.length).toBe(450);
    expect(new Set(ids).size).toBe(450);
    const run = (await w.w.q("select fetched from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' and status is distinct from 'running' order by finished_at desc limit 1"))[0];
    // A multi-page walk may serve an edited record twice, so it reports no fetched count for the shortfall comparison.
    expect(run.fetched).toBeNull();
  }), 120_000);

test("a short page carrying a continuation is followed to the next page", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.spread(450);
    v.pageCap = 150;
    await w.connect();
    await w.settle();
    const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
    expect(ids.length).toBe(450);
    expect(new Set(ids).size).toBe(450);
    const run = (await w.w.q("select finished, total, fetched, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' and status is distinct from 'running' order by finished_at desc limit 1"))[0];
    expect(run).toMatchObject({ finished: true, error: null });
    // The short first page did not end the search: the walk kept asking from the last record's time.
    const reads = w.requests.filter((r) => r.tool === "search_crm_objects" && r.args.objectType === "contacts");
    expect(reads.length).toBeGreaterThan(3);
  }), 120_000);

test("a drifting total does not end the pass before its continuation is exhausted", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.spread(450);
    // The live window holds none of these contacts; the history pages that carry a continuation report drifting totals.
    // The last page reports what it served: a terminal page that claims more than it served is held retryable (next test).
    v.drift = (page, total) => (total === 0 ? 0 : page === 1 ? 4950 : page === 2 ? 4900 : total);
    await w.connect();
    await w.settle();
    expect((await w.rows("contact")).length).toBe(450);
    const run = (await w.w.q("select finished, total, fetched, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' and status is distinct from 'running' order by finished_at desc limit 1"))[0];
    expect(run).toMatchObject({ finished: true, error: null });
    // The first page's count is the pass's work set; later drift must not change the recorded diagnostic, and a
    // multi-page walk reports no fetched count (a record edited ahead can be served twice).
    expect(Number(run.total)).toBe(4950);
    expect(run.fetched).toBeNull();
  }), 120_000);

test("a growing total on a short terminal page stays retryable", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.spread(250);
    // The first history page counts 201 and serves 200 with a continuation; the next serves 50 and reports a higher
    // total of 206 with no continuation. The higher total is indexing drift, not proof the short page is complete.
    // The index stays behind (every retry sees the same counts) until the test lets it catch up.
    let lag = true;
    v.drift = (_page, total) => (!lag || total === 0 ? total : total >= 250 ? 201 : 206);
    await w.connect();
    await w.settle();
    const held = (await w.w.q(SCOPE))[0];
    expect(held.state).toBe("history");
    expect(held.history).not.toBeNull();
    expect(held.resync).toBeNull();
    expect(held.fails).toBe(0);
    expect(held.last_error).toBeNull();
    expect(held.next_at).not.toBeNull();
    // The held page keeps its own time boundary, so the retry resumes there instead of the history window start.
    expect(JSON.parse(held.history.page).s).toBeGreaterThan(new Date(held.baseline_from).getTime());
    expect((await w.w.q(LAST_RUN))[0].finished).toBe(false);
    // The index catches up; the walk re-reads the held page and picks up the records it had hidden.
    lag = false;
    v.spread(450);
    await w.advance(15 * MIN + 1_000);
    expect((await w.rows("contact")).length).toBe(450);
    expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null });
    expect((await w.w.q(LAST_RUN))[0]).toMatchObject({ finished: true, error: null });
  }), 120_000);

test("a shortfall later in the walk re-reads earlier history", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.spread(250);
    // The first history page hides an older contact while it carries a continuation; the next page is short, which
    // reveals the index was behind. The walk must revisit the range, not record history complete without that contact.
    v.hideFirstGte = 1000;
    // The index stays behind (every retry sees it) until the test lets it catch up.
    let lag = true;
    v.drift = (_page, total) => (lag && total > 0 && total < 250 ? total + 100 : total);
    await w.connect();
    await w.settle();
    const held = (await w.w.q(SCOPE))[0];
    expect(held.state).toBe("history");
    expect(held.history).not.toBeNull();
    expect(held.resync).toBeNull();
    expect((await w.rows("contact")).some((r) => String(r.contact_id) === "1000")).toBe(false);
    // The index catches up; the held page resolves, then the walk re-reads the range and finds the hidden contact.
    lag = false;
    delete v.hideFirstGte;
    await w.advance(15 * MIN + 1_000);
    expect((await w.rows("contact")).length).toBe(250);
    expect((await w.rows("contact")).some((r) => String(r.contact_id) === "1000")).toBe(true);
    expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null });
    expect((await w.w.q(LAST_RUN))[0]).toMatchObject({ finished: true, error: null });
  }), 120_000);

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

test("a single history page short of its total stays retryable", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.shortfall = true;
    await w.connect();
    await w.settle();
    // The all-history baseline holds at the short page and backs off on its own clock.
    const held = (await w.w.q(SCOPE))[0];
    expect(held.state).toBe("history");
    expect(held.history).not.toBeNull();
    expect(held.resync).toBeNull();
    expect(held.fails).toBe(0);
    expect(held.next_at).not.toBeNull();
    // The held page ends the pass unfinished; the walk resumes from its cursor.
    expect((await w.w.q(LAST_RUN))[0].finished).toBe(false);
    // The index catches up; the walk's retry re-reads the same page and finishes.
    v.shortfall = false;
    await w.advance(15 * MIN + 1_000);
    expect((await w.rows("contact")).length).toBe(3);
    const done = (await w.w.q(SCOPE))[0];
    expect(done).toMatchObject({ state: "live", resync: null, fails: 0 });
    expect((await w.w.q(LAST_RUN))[0]).toMatchObject({ finished: true, error: null });
  }), 120_000);

test("a shortfall that never clears fails the walk instead of holding it forever", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.shortfall = true;
    await w.connect();
    await w.settle();
    // The same page stays short across its retries; past the cap the walk fails loudly (its own fails and last_error)
    // so a lagging index cannot hold the scope silently forever.
    for (let pass = 0; pass < 2; pass++) await w.advance(15 * MIN + 1_000);
    await w.advance(15 * MIN + 1_000, { failures: true });
    const scope = (await w.w.q(SCOPE))[0];
    expect(scope.state).toBe("history");
    expect(Number(scope.fails)).toBeGreaterThanOrEqual(1);
    expect(scope.last_error).toContain("HubSpot's index is behind");
    expect(scope.history).not.toBeNull();
    expect(scope.resync).toBeNull();
    // The index catches up; the same held page finishes and the walk ends live.
    v.shortfall = false;
    await w.advance(2 * 60 * MIN);
    expect((await w.rows("contact")).length).toBe(3);
    expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null, fails: 0 });
  }), 120_000);

test("a shortfall at one page does not spend a later page's retry budget", () => {
  const attempts = new Map<string, number>();
  return withWorld(contactsOnly, async (w, v) => {
    v.spread(650);
    v.pageCap = 150;
    await w.connect();
    await w.settle();
    // Each page's first read is terminal-short; the retry finds the continuation the lagging index withheld. A counter
    // carried from the resolved pages would cap a later page after a single retry and fail the whole walk.
    for (let pass = 0; pass < 8; pass++) await w.advance(15 * MIN + 1_000);
    const run = (await w.w.q("select finished, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' and status is distinct from 'running' order by finished_at desc limit 1"))[0];
    expect(run).toMatchObject({ finished: true, error: null });
    // A page short once is retried within its own page, not charged against the next page's budget: the walk ends complete.
    expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null, fails: 0 });
    const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
    expect(ids.length).toBe(650);
    expect(new Set(ids).size).toBe(650);
  }, {
    wrap: (vendor) => (tool, args) => {
      const spec = JSON.stringify(args);
      if (tool !== "search_crm_objects" || !spec.includes('"operator":"LT"')) return vendor(tool, args);
      const answer = vendor(tool, args);
      const since = /"operator":"GTE","value":"([^"]+)"/.exec(spec)?.[1];
      if (since === undefined || typeof answer !== "object" || answer === null || !("results" in answer) || !Array.isArray(answer.results)) return answer;
      const attempt = (attempts.get(since) ?? 0) + 1;
      attempts.set(since, attempt);
      return attempt === 1 ? { ...answer, total: answer.results.length + 5, paging: undefined } : answer;
    },
  });
}, 120_000);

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

test("a short id page carrying a continuation goes on from its last id", () =>
  withWorld(suite, async (w, v) => {
    v.bulk(450);
    v.tieCap = 150;
    await w.connect();
    await w.settle();
    expect((await w.rows("contact")).length).toBe(450);
  }), 120_000);

test("with only the apps platform enabled, owners are kept and no record is", () =>
  withWorld({ ...suite, features: ["apps-platform"] }, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("users")).map((r) => r.user_id)).toEqual(["11", "12"]);
    expect(await w.rows("contact")).toEqual([]);
    expect(await w.rows("deal_stage")).toEqual([]);
  }, { bulk: false }), 120_000);

test("a page too large for one read is asked again smaller", () => {
  let refused = 0;
  return withWorld(
    suite,
    async (w, v) => {
      v.bulk(250);
      await w.connect();
      await w.settle();
      expect(refused).toBeGreaterThan(0);
      expect((await w.rows("contact")).length).toBe(250);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "search_crm_objects" && args.objectType === "contacts" && Number(args.limit) > 100) {
          refused++;
          throw new Error("oversized: hubspot.search_crm_objects answered 2000000 bytes, too many for one read");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("a short page after an oversized read is held retryable", () => {
  let refused = 0;
  return withWorld(
    contactsOnly,
    async (w, v) => {
      v.shortfall = true;
      await w.connect();
      await w.settle();
      expect(refused).toBeGreaterThan(0);
      const held = (await w.w.q(SCOPE))[0];
      expect(held.state).toBe("history");
      expect(held.history).not.toBeNull();
      expect(held.resync).toBeNull();
      expect(held.fails).toBe(0);
      expect(held.last_error).toBeNull();
      expect(held.next_at).not.toBeNull();
      // The reduced page size survives the hold: the retry asks 100, not the oversized 200 again.
      expect(JSON.parse(held.history.page).n).toBe(100);
      expect((await w.w.q(LAST_RUN))[0].finished).toBe(false);
      // The index catches up; the walk's retry re-reads the same short page and finishes.
      v.shortfall = false;
      await w.advance(15 * MIN + 1_000);
      expect((await w.rows("contact")).length).toBe(3);
      expect((await w.w.q(SCOPE))[0]).toMatchObject({ state: "live", resync: null });
      expect((await w.w.q(LAST_RUN))[0]).toMatchObject({ finished: true, error: null });
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "search_crm_objects" && args.objectType === "contacts" && Number(args.limit) > 100) {
          refused++;
          throw new Error("oversized: hubspot.search_crm_objects answered 2000000 bytes, too many for one read");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("records the index counted at a bulk-edit time but did not serve are read again", () =>
  withWorld(suite, async (w, v) => {
    v.bulk(450);
    v.hideFirstRound = 100;
    await w.connect();
    await w.settle();
    expect((await w.rows("contact")).length).toBe(450);
  }), 120_000);
