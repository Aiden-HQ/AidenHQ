import { expect, test } from "bun:test";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { portSuite, withWorld, type PortSuite } from "../../../test/fixtures/port-suite.ts";
import relations from "./tapes/relations.legacy.json" with { type: "json" };

import { hubspot } from "../src/source.ts";
import { hubspotVendor, T0 } from "./vendor.ts";

const golden = readGolden(new URL("./tapes/scenario.legacy.json", import.meta.url).pathname);
const MIN = 60_000;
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

const contactsOnly: PortSuite<ReturnType<typeof hubspotVendor>> = { ...suite, settings: { hubspot_objects: "contacts" } };

test("ties at a page boundary lose nothing", () =>
  withWorld(suite, async (w, v) => {
    v.bulk(450);
    await w.connect();
    await w.settle();
    const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
    expect(ids.length).toBe(450);
    expect(new Set(ids).size).toBe(450);
    const run = (await w.w.q("select fetched from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' order by finished_at desc limit 1"))[0];
    expect(Number(run.fetched)).toBe(450);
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
    const run = (await w.w.q("select finished, total, fetched, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' order by finished_at desc limit 1"))[0];
    expect(run).toMatchObject({ finished: true, error: null });
    // The short first page did not end the search: the walk kept asking from the last record's time.
    const reads = w.requests.filter((r) => r.tool === "search_crm_objects" && r.args.objectType === "contacts");
    expect(reads.length).toBeGreaterThan(3);
  }), 120_000);

test("a drifting total does not end the pass before its continuation is exhausted", () =>
  withWorld(contactsOnly, async (w, v) => {
    v.spread(450);
    // The live window holds none of these contacts; the history pages report the growing and shrinking totals.
    v.drift = (page, total) => (total === 0 ? 0 : page === 1 ? 4950 : page === 2 ? 4900 : 4960);
    await w.connect();
    await w.settle();
    expect((await w.rows("contact")).length).toBe(450);
    const run = (await w.w.q("select finished, total, fetched, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' order by finished_at desc limit 1"))[0];
    expect(run).toMatchObject({ finished: true, error: null });
    // The first page's count is the pass's work set; later drift must not change the recorded diagnostic.
    expect(Number(run.total)).toBe(4950);
    expect(Number(run.fetched)).toBe(450);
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
    expect((await w.rows("contact")).length).toBe(2);
    // One live window with no contacts, one history page with both: the answer's `offset` is not a continuation.
    const reads = w.requests.filter((r) => r.tool === "search_crm_objects" && r.args.objectType === "contacts" && Array.isArray(r.args.filterGroups) && r.args.filterGroups.length === 1);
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
    const failed = (await w.w.q("select finished, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' order by finished_at desc limit 1"))[0];
    expect(failed.error).toContain("dropped");
    expect(failed.finished).toBeNull();
    const held = JSON.parse((await w.w.q("select history from core.source_scopes where scope = 'contacts'"))[0].history.page);
    expect(held.o).toBeUndefined();
    expect(held.s).toBe(T0.getTime() - 3 * 60 * 60_000 + 199_000);
    const mark = w.requests.length;
    await w.advance(0);
    expect((await w.rows("contact")).length).toBe(450);
    const resumed = w.requests.slice(mark).filter((r) => r.tool === "search_crm_objects" && r.args.objectType === "contacts");
    expect(resumed.some((r) => JSON.stringify(r.args).includes(`"value":"${held.s}"`))).toBe(true);
    const run = (await w.w.q("select finished, error from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' order by finished_at desc limit 1"))[0];
    expect(run).toMatchObject({ finished: true, error: null });
    expect(Number((await w.w.q("select fetched from src_meta.ingest_run where source = 'hubspot' and scope = 'acct/contacts' order by finished_at desc limit 1"))[0].fetched)).toBe(450);
  }, {
    wrap: (vendor) => (tool, args) => {
      // The live walk's one GTE page and the first history page read, then the continuation after them fails.
      if (tool === "search_crm_objects" && args.objectType === "contacts" && Array.isArray(args.filterGroups) && args.filterGroups.length === 1) {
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

test("records the index counted at a bulk-edit time but did not serve are read again", () =>
  withWorld(suite, async (w, v) => {
    v.bulk(450);
    v.hideFirstRound = 100;
    await w.connect();
    await w.settle();
    expect((await w.rows("contact")).length).toBe(450);
  }), 120_000);
