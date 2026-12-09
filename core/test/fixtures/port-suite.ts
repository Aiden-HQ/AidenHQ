import type { SourceImpl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import type { Output } from "./compare-mappers.ts";
import { diffLegacy, EMPTY } from "./golden.ts";
import { sourceWorld, type SourceWorld, type Vendor } from "./source-world.ts";
import { clean, replayTape, tapesOf } from "./vendor-tapes.ts";

// The tests every ported source meets (plan phase 4, Tasks 8-13): its relations match the legacy DDL's, a scripted
// scenario gives the rows and events legacy wrote, a repeat changes nothing, and a vendor failure mid-run leaves no gap.
type Relations = Record<string, { kind: string; cols: string[] }>;
export type PortSuite<V extends { answer(tool: string, args: Record<string, unknown>): unknown }> = {
  module: string;
  connection: string;
  impl: (now: () => Date) => SourceImpl;
  // The vendor of the scenario; `now` is the world's clock, for a vendor whose queries are relative to it.
  vendor: (now: () => Date) => V;
  at: Date;
  // The scenario: connects, lets passes run and changes the vendor between them.
  play(w: SourceWorld, v: V): Promise<void>;
  golden: Output;
  relations: Relations;
  features?: string[];
  settings?: Record<string, string>;
};

export async function withWorld<V extends { answer(tool: string, args: Record<string, unknown>): unknown }>(s: PortSuite<V>, fn: (w: SourceWorld, v: V) => Promise<void>, o: { bulk?: boolean; wrap?: (vendor: Vendor) => Vendor } = {}) {
  const ref: { w?: SourceWorld } = {};
  const v = s.vendor(() => ref.w?.now() ?? s.at);
  const base: Vendor = (tool, args) => v.answer(tool, args);
  const w = await sourceWorld({ module: s.module, connection: s.connection, impl: s.impl, vendor: o.wrap ? o.wrap(base) : base, at: s.at, bulk: o.bulk ?? true, ...(s.features ? { features: s.features } : {}), ...(s.settings ? { settings: s.settings } : {}) });
  ref.w = w;
  try {
    await fn(w, v);
  } finally {
    await w.close();
  }
}

export function portSuite<V extends { answer(tool: string, args: Record<string, unknown>): unknown }>(s: PortSuite<V>) {
  const decl = s.impl(() => s.at).decl;
  // Legacy's per-schema `scope` cursor table is gone: cursors live in core.source_scopes (src_meta.scopes).
  const { scope: _cursors, ...legacy } = s.relations;
  // One world: its relations are the legacy DDL's before any pass, the scenario gives the rows and events legacy wrote, and
  // a repeat (the clock moving past two more passes) changes nothing.
  test("same input, same rows and events and relations as legacy; a repeat changes nothing", () =>
    withWorld(s, async (w, v) => {
      expect(await w.relations()).toEqual(legacy);
      await s.play(w, v);
      expect(await diffLegacy(decl, w, s.golden)).toEqual(EMPTY);
      const snapshot = async () => ({ events: await w.events(), rows: await Promise.all(decl.tables.map((t) => w.rows(t.name))) });
      const before = await snapshot();
      await w.advance(5 * 60_000);
      await w.advance(5 * 60_000);
      expect(await snapshot()).toEqual(before);
    }), 120_000);
  test("a vendor failure mid-run is retried with no gap or duplicate", () => {
    let calls = 0;
    // The seventh vendor read of the whole run fails once, wherever it falls.
    return withWorld(
      s,
      async (w, v) => {
        await s.play(w, v);
        expect(calls).toBeGreaterThan(7);
        expect(await diffLegacy(decl, w, s.golden)).toEqual(EMPTY);
      },
      { wrap: (vendor) => (tool, args) => (++calls === 7 ? (() => { throw new Error("the vendor connection dropped"); })() : vendor(tool, args)) },
    );
  }, 120_000);
  // The vendor's real answers, when this module's private tapes are here ($AIDENHQ_VENDOR_TAPES/<module>): each replays to what
  // its recording wrote, every pass ends clean (a shape the mapper can't read fails it) and every recorded read is asked for.
  for (const t of tapesOf(s.module)) {
    test(`replays ${s.module}'s recorded vendor tape ${t.meta.at}`, async () => {
      const r = await replayTape(t, s.impl);
      expect(r.summary.scopes.filter((x) => !clean({ ...r.summary, scopes: [x] }))).toEqual([]);
      expect(r.summary.events.distinct).toBe(r.summary.events.count);
      expect(r.missed).toEqual([]);
      expect(r.unused).toEqual([]);
      expect(r.summary).toEqual(t.meta.summary);
      // Each tape has two passes of at most 15 minutes to settle, and headroom.
    }, 2_100_000);
  }
}
