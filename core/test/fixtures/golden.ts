import type { Json, SourceDecl } from "@aidenhq/core-sdk";
import { compareMappers, type Diff } from "./compare-mappers.ts";
import { eventKeys, tableRows, type Output } from "./http-tape-run.ts";
import type { SourceWorld } from "./source-world.ts";

// A ported run against what the legacy module's ingest wrote on the same synthetic scenario (a committed golden,
// `<scenario>.legacy.json`, so CI needs no legacy code), compared as complete sets by the phase's comparator.

export const EMPTY: Diff = { tables: {}, events: { missing: [], extra: [] } };

// Times as Postgres spells them and as a vendor does are the same instant: both sides are written as ISO text.
function normalize(decl: SourceDecl, out: Output): Output {
  const times = new Map(decl.tables.map((t) => [t.name, Object.entries(t.cols).filter(([, type]) => type === "timestamptz").map(([c]) => c)]));
  const fix = (v: Json): Json => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : v);
  return {
    events: out.events,
    tables: Object.fromEntries(
      Object.entries(out.tables).map(([name, t]) => [name, { key: t.key, rows: t.rows.map((r) => Object.fromEntries(Object.entries(r).map(([c, v]) => [c, times.get(name)?.includes(c) ? fix(v) : v]))) }]),
    ),
  };
}

export async function diffLegacy(decl: SourceDecl, w: SourceWorld, legacy: Output): Promise<Diff> {
  const q = w.w.db.owner.pool;
  const ported: Output = { tables: await tableRows(q, `src_${decl.name}`, decl.tables, w.w.ws), events: await eventKeys(q, w.w.ws, w.connection) };
  return compareMappers(normalize(decl, legacy), normalize(decl, ported));
}
