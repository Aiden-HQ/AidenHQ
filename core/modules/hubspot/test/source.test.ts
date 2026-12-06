import { expect, test } from "bun:test";
import { portSuite, withWorld, type PortSuite } from "../../../test/fixtures/port-suite.ts";
import relations from "./tapes/relations.legacy.json" with { type: "json" };
import golden from "./tapes/scenario.legacy.json" with { type: "json" };
import { hubspot } from "../src/source.ts";
import { hubspotVendor, T0 } from "./vendor.ts";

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
