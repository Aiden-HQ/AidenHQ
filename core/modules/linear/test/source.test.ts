import { expect, test } from "bun:test";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { portSuite, withWorld, type PortSuite } from "../../../test/fixtures/port-suite.ts";
import relations from "./tapes/relations.legacy.json" with { type: "json" };

import { linear } from "../src/source.ts";
import { linearVendor, T0 } from "./vendor.ts";

const golden = readGolden(new URL("./tapes/scenario.legacy.json", import.meta.url).pathname);
const MIN = 60_000;
const suite: PortSuite<ReturnType<typeof linearVendor>> = {
  module: "linear",
  connection: "linear",
  impl: linear,
  vendor: () => linearVendor(),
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

test("with bulk ingest off, only what Intake and the people matching need is kept, and its events still flow", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("issue")).length).toBe(4);
    expect((await w.rows("users")).length).toBe(2);
    expect(await w.rows("project")).toEqual([]);
    expect(await w.rows("cycle")).toEqual([]);
    expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(golden.events);
  }, { bulk: false }), 120_000);

test("with only the apps platform enabled, people are kept and no table else", () =>
  withWorld({ ...suite, features: ["apps-platform"] }, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("users")).length).toBe(2);
    expect(await w.rows("issue")).toEqual([]);
    // Events for subscribers do not depend on which tables are kept.
    expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(golden.events);
  }, { bulk: false }), 120_000);

test("a rejected page token restarts the walk with no gap or duplicate", () => {
  let rejected = false;
  return withWorld(
    suite,
    async (w, v) => {
      await suite.play(w, v);
      expect(rejected).toBe(true);
      expect((await w.rows("issue")).length).toBe(4);
      expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(golden.events);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "list_issues" && args.cursor !== undefined && !rejected) {
          rejected = true;
          throw new Error("Invalid cursor: expired");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("a page too large for one read is asked again smaller", () => {
  let refused = 0;
  return withWorld(
    suite,
    async (w, v) => {
      await suite.play(w, v);
      expect(refused).toBeGreaterThan(0);
      expect((await w.rows("issue")).length).toBe(4);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "list_issues" && Number(args.limit) > 25) {
          refused++;
          throw new Error("oversized: linear.list_issues answered 2000000 bytes, too many for one read");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);
