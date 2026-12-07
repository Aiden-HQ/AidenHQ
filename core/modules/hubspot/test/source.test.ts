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

test("ties at a page boundary lose nothing", () =>
  withWorld(suite, async (w, v) => {
    v.bulk(450);
    await w.connect();
    await w.settle();
    const ids = (await w.rows("contact")).map((r) => String(r.contact_id));
    expect(ids.length).toBe(450);
    expect(new Set(ids).size).toBe(450);
  }), 120_000);

test("a search page short of its own total fails loudly and writes nothing", () =>
  withWorld(suite, async (w, v) => {
    v.shortfall = true;
    await w.connect();
    await w.advance(0, { failures: true }).catch(() => undefined);
    await Bun.sleep(500);
    expect((await w.scopes()).find((s) => s.scope === "contacts")?.last_error).toContain("index is behind");
    expect(await w.rows("contact")).toEqual([]);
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
