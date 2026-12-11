import { expect, test } from "bun:test";
import type { Output } from "./http-tape-run.ts";
import { diffLegacy, EMPTY } from "./golden.ts";
import { tapeTests, withWorld, type SourceScenario } from "./source-suite.ts";

// The tests every ported source meets (plan phase 4, Tasks 8-13): its relations match the legacy DDL's, a scripted
// scenario gives the rows and events legacy wrote, a repeat changes nothing, and a vendor failure mid-run leaves no gap.
// Superseded by `source-suite.ts`; each module moves onto it with hand-written expectations, then this file is deleted.
type Relations = Record<string, { kind: string; cols: string[] }>;
export type PortSuite<V extends { answer(tool: string, args: Record<string, unknown>): unknown }> = SourceScenario<V> & {
  golden: Output;
  relations: Relations;
};
export { withWorld };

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
  tapeTests(s);
}
