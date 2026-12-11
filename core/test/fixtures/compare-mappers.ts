import type { Json } from "@aidenhq/core-sdk";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { HOST, JsonValue, type Output } from "./http-tape-run.ts";

// The per-source mapping gate (phase 4 Task 7): the legacy ingest and the ported source run on identical vendor input,
// each into its own schema, and their outputs must be equal as complete sets. Pure over two outputs, so CI compares a
// ported run against a committed golden of the legacy run, and a real tape compares against a live legacy run locally.

// `duplicates`: a key either side wrote twice (prefixed with the side), so a changed key can't hide a second row. `key`:
// the two sides declare different key columns (rows are then compared by the legacy key).
export type TableDiff = { key?: { legacy: string[]; ported: string[] }; missing: string[]; extra: string[]; duplicates: string[]; differing: { key: string; column: string; legacy: Json; ported: Json }[] };
export type Diff = { tables: Record<string, TableDiff>; events: { missing: string[]; extra: string[] } };

const rowKey = (key: string[], r: Record<string, Json>) => JSON.stringify(key.map((k) => r[k] ?? null));

// Missing: in legacy, not ported. Extra: in ported, not legacy. A table only one side has counts every row of it.
export function compareMappers(legacy: Output, ported: Output): Diff {
  const tables: Record<string, TableDiff> = {};
  for (const name of [...new Set([...Object.keys(legacy.tables), ...Object.keys(ported.tables)])].sort()) {
    const l = legacy.tables[name];
    const p = ported.tables[name];
    const key = l?.key ?? p?.key ?? [];
    const lm = new Map((l?.rows ?? []).map((r) => [rowKey(key, r), r]));
    const pm = new Map((p?.rows ?? []).map((r) => [rowKey(key, r), r]));
    const twice = (side: string, rows: Record<string, Json>[]) => {
      const seen = new Set<string>();
      return rows.map((r) => rowKey(key, r)).filter((k) => seen.has(k) || !seen.add(k)).map((k) => `${side}:${k}`);
    };
    const duplicates = [...new Set([...twice("legacy", l?.rows ?? []), ...twice("ported", p?.rows ?? [])])].sort();
    const keyDiff = l && p && JSON.stringify(l.key) !== JSON.stringify(p.key) ? { key: { legacy: l.key, ported: p.key } } : {};
    const d: TableDiff = { ...keyDiff, missing: [...lm.keys()].filter((k) => !pm.has(k)).sort(), extra: [...pm.keys()].filter((k) => !lm.has(k)).sort(), duplicates, differing: [] };
    for (const [k, lr] of lm) {
      const pr = pm.get(k);
      if (!pr) continue;
      for (const c of [...new Set([...Object.keys(lr), ...Object.keys(pr)])].filter((x) => !HOST.has(x)).sort()) {
        if (!isDeepStrictEqual(lr[c] ?? null, pr[c] ?? null)) d.differing.push({ key: k, column: c, legacy: lr[c] ?? null, ported: pr[c] ?? null });
      }
    }
    if (d.key || d.missing.length || d.extra.length || d.duplicates.length || d.differing.length) tables[name] = d;
  }
  const le = new Set(legacy.events);
  const pe = new Set(ported.events);
  return { tables, events: { missing: [...le].filter((k) => !pe.has(k)).sort(), extra: [...pe].filter((k) => !le.has(k)).sort() } };
}

const OutputSchema = z.object({ tables: z.record(z.string(), z.object({ key: z.array(z.string()), rows: z.array(z.record(z.string(), JsonValue)) })), events: z.array(z.string()) });

// A golden file (`core/modules/<m>/test/tapes/<input>.legacy.json`): the legacy run's output on a synthetic input.
export const readGolden = (path: string): Output => OutputSchema.parse(JSON.parse(readFileSync(path, "utf8")));
