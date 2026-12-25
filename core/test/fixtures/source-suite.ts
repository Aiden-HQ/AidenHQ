import type { HttpRequest, HttpResponse, Json, SourceDecl, SourceImpl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { sourceWorld, type SourceWorld, type Vendor } from "./source-world.ts";
import { clean, replayTape, tapesOf } from "./vendor-tapes.ts";

// What every source meets: a scripted scenario through the real runner leaves the rows and events its author wrote down by
// hand, a repeat changes nothing, and (where private tapes are present) a vendor's recorded answers replay clean.
type Answers = { answer(tool: string, args: Record<string, unknown>): unknown };

// What the scenario leaves, written from the vendor's own scenario and never from the source's declaration:
// - `rows`: per table, how many rows there are and the rows (every vendor column) that must be among them;
// - `empty`: the declared tables the scenario leaves empty (every other declared table is named in `rows`);
// - `events`: every event the scenario raises, `<connection>:<id>[:<revision>]`.
export type Expected = {
  rows: Record<string, { n: number; has: Record<string, Json>[] }>;
  empty?: string[];
  events: string[];
};

export type SourceScenario<V extends Answers> = {
  module: string;
  connection: string;
  impl: (now: () => Date) => SourceImpl;
  // The vendor of the scenario; `now` is the world's clock, for a vendor whose queries are relative to it.
  vendor: (now: () => Date) => V;
  // For a source that reads vendor REST through the module's `http.fetch` rather than tool reads: the vendor's answers to it.
  http?: (v: V) => (req: HttpRequest) => Promise<HttpResponse>;
  at: Date;
  // Connects, lets passes run and changes the vendor between them.
  play(w: SourceWorld, v: V): Promise<void>;
  features?: string[];
  // Columns a repeat pass advances by design (a read-through watermark), per table: the repeat check leaves them out.
  moves?: Record<string, string[]>;
  settings?: Record<string, string>;
};
export type SourceSuite<V extends Answers> = SourceScenario<V> & { expected: Expected };

export async function withWorld<V extends Answers>(s: SourceScenario<V>, fn: (w: SourceWorld, v: V) => Promise<void>, o: { bulk?: boolean; pin?: boolean; wrap?: (vendor: Vendor) => Vendor } = {}) {
  const ref: { w?: SourceWorld } = {};
  const v = s.vendor(() => ref.w?.now() ?? s.at);
  const base: Vendor = (tool, args) => v.answer(tool, args);
  const w = await sourceWorld({ module: s.module, connection: s.connection, impl: s.impl, vendor: o.wrap ? o.wrap(base) : base, at: s.at, bulk: o.bulk ?? true, ...(o.pin ? { pin: true } : {}), ...(s.http ? { http: s.http(v) } : {}), ...(s.features ? { features: s.features } : {}), ...(s.settings ? { settings: s.settings } : {}) });
  ref.w = w;
  try {
    await fn(w, v);
  } finally {
    await w.close();
  }
}

// Every declared table is named, either empty or holding exactly the rows counted, each listed row (found by its key) equal in
// the columns given; the events are exactly the listed ones.
// `w` is a source world, or any harness that can read the declared tables and the events (a source with no `SourceImpl` of its own).
export type Observed = Pick<SourceWorld, "connection" | "rows" | "events" | "relations"> & { impl: { decl: Pick<SourceDecl, "tables" | "views"> } };
export async function checkExpected(w: Observed, expected: Expected) {
  const tables = w.impl.decl.tables;
  expect(tables.map((t) => t.name).sort()).toEqual([...Object.keys(expected.rows), ...(expected.empty ?? [])].sort());
  for (const t of tables) {
    const rows = await w.rows(t.name);
    const want = expected.rows[t.name];
    if (!want) {
      expect(rows).toEqual([]);
      continue;
    }
    expect(rows).toHaveLength(want.n);
    for (const row of want.has) {
      const hit = rows.find((r) => t.key.every((k) => r[k] === row[k]));
      expect(hit, `${t.name} has no row keyed ${JSON.stringify(t.key.map((k) => row[k]))}`).toBeDefined();
      expect(Object.fromEntries(Object.keys(row).map((c) => [c, hit?.[c]]))).toEqual(row);
    }
  }
  // The schema the host installed carries every declared table and view (the host adds its own change table beside them).
  expect(Object.keys(await w.relations())).toEqual(expect.arrayContaining([...tables.map((t) => t.name), ...(w.impl.decl.views ?? []).map((v) => v.name)]));
  const events = (await w.events()).map((e) => `${w.connection}:${String(e.source_id)}`).sort();
  expect(events).toEqual([...expected.events].sort());
}

// The vendor's real answers, when this module's private tapes are here ($AIDENHQ_VENDOR_TAPES/<module>): each replays to what
// its recording wrote, every pass ends clean (a shape the mapper can't read fails it) and every recorded read is asked for.
export function tapeTests(s: Pick<SourceScenario<Answers>, "module" | "impl">) {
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

export function sourceSuite<V extends Answers>(s: SourceSuite<V>) {
  // One world: the scenario leaves what `expected` says, and a repeat (the clock moving past two more passes) changes nothing.
  test(`${s.module}: the scenario leaves the expected rows and events, and a repeat changes nothing`, () =>
    withWorld(s, async (w, v) => {
      await s.play(w, v);
      await checkExpected(w, s.expected);
      const withoutMoves = (table: string, rows: Record<string, unknown>[]) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([c]) => !s.moves?.[table]?.includes(c))));
      const snapshot = async () => ({ events: await w.events(), rows: await Promise.all(w.impl.decl.tables.map(async (t) => withoutMoves(t.name, await w.rows(t.name)))) });
      const before = await snapshot();
      // Two more passes of every recurring scope: the clock moves just past the latest one due.
      for (let i = 0; i < 2; i++) {
        const due = (await w.scopes()).flatMap((x) => (x.next_at === null ? [] : [new Date(String(x.next_at)).getTime() - w.now().getTime() + 1000]));
        await w.advance(Math.max(60_000, ...due));
      }
      expect(await snapshot()).toEqual(before);
    }), 120_000);
  tapeTests(s);
}
