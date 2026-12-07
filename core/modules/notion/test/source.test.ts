import { test, expect } from "bun:test";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { portSuite, withWorld, type PortSuite } from "../../../test/fixtures/port-suite.ts";
import relations from "./tapes/relations.legacy.json" with { type: "json" };

import { notion } from "../src/source.ts";
import { notionVendor, T0 } from "./vendor.ts";

const golden = readGolden(new URL("./tapes/scenario.legacy.json", import.meta.url).pathname);
const MIN = 60_000;
const suite: PortSuite<ReturnType<typeof notionVendor>> = {
  module: "notion",
  connection: "notion",
  impl: notion,
  vendor: () => notionVendor(),
  at: T0,
  async play(w, v) {
    await w.connect();
    await w.settle();
    v.changed();
    await w.advance(5 * MIN);
    await w.advance(5 * MIN);
  },
  golden,
  relations,
};

portSuite(suite);

test("a page first watched after the connect posts nothing, and the watched pages stay with bulk ingest off", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect(await w.rows("page")).toEqual([]);
    expect((await w.rows("page_comments")).length).toBe(3);
    expect((await w.events()).map((e) => String(e.source_id))).toHaveLength(1);
  }, { bulk: false }), 120_000);

test("a watched set longer than one pass reads is read in turns", () =>
  withWorld(suite, async (w, v) => {
    v.many(150);
    await w.connect();
    await w.settle();
    await w.advance(5 * MIN);
    expect(new Set(v.asked.filter((id) => id.startsWith("m"))).size).toBe(150);
  }), 120_000);

test("a page whose comments are out of reach does not block the rest", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("page_comments")).map((r) => r.page_id)).toContain("p1");
  }, { bulk: true, wrap: (vendor) => (tool, args) => (tool === "notion-get-comments" && args.page_id === "p2" ? (() => { throw new Error("object_not_found: Could not find page"); })() : vendor(tool, args)) }), 120_000);

test("the recent-pages list is walked across every nextCursor page", () =>
  withWorld(suite, async (w, v) => {
    v.paged();
    await w.connect();
    await w.settle();
    expect(v.asked).toContain("11111111-2222-3333-4444-555555555555");
  }), 120_000);
