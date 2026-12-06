import type { Json } from "@aidenhq/core-sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { z } from "zod";
import { requestKey, type Tape } from "../../src/sources/index.ts";

// The per-source mapping gate (phase 4 Task 7): the legacy ingest and the ported source run on identical vendor input,
// each into its own schema, and their outputs must be equal as complete sets. Pure over two outputs, so CI compares a
// ported run against a committed golden of the legacy run, and a real tape compares against a live legacy run locally.

// What one mapper produced: each table's key columns and rows (vendor columns only), and the event keys
// `<connection>:<id>[:<revision>]`, the phase 0 capture's `source_key` without its release.
export type Output = { tables: Record<string, { key: string[]; rows: Record<string, Json>[] }>; events: string[] };
// `duplicates`: a key either side wrote twice (prefixed with the side), so a changed key can't hide a second row. `key`:
// the two sides declare different key columns (rows are then compared by the legacy key).
export type TableDiff = { key?: { legacy: string[]; ported: string[] }; missing: string[]; extra: string[]; duplicates: string[]; differing: { key: string; column: string; legacy: Json; ported: Json }[] };
export type Diff = { tables: Record<string, TableDiff>; events: { missing: string[]; extra: string[] } };

// The columns the kernel adds: never a vendor column.
const HOST = new Set(["workspace_id", "baseline", "first_seen_at", "ingested_at", "seq", "tsv"]);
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

export const isEmpty = (d: Diff) => Object.keys(d.tables).length === 0 && d.events.missing.length === 0 && d.events.extra.length === 0;

// Per-table row counts and event count: what a PR body reports beside the empty diff.
export const counts = (o: Output) => ({ ...Object.fromEntries(Object.entries(o.tables).map(([t, v]) => [t, v.rows.length])), events: o.events.length });

const JsonValue: z.ZodType<Json> = z.lazy(() => z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(JsonValue), z.record(z.string(), JsonValue)]));
const OutputSchema = z.object({ tables: z.record(z.string(), z.object({ key: z.array(z.string()), rows: z.array(z.record(z.string(), JsonValue)) })), events: z.array(z.string()) });

// A golden file (`core/modules/<m>/test/tapes/<input>.legacy.json`): the legacy run's output on a synthetic input.
export const readGolden = (path: string): Output => OutputSchema.parse(JSON.parse(readFileSync(path, "utf8")));
export function writeGolden(path: string, o: Output): void {
  const sorted: Output = {
    tables: Object.fromEntries(Object.entries(o.tables).sort(([a], [b]) => a.localeCompare(b)).map(([t, v]) => [t, { key: v.key, rows: [...v.rows].sort((a, b) => rowKey(v.key, a).localeCompare(rowKey(v.key, b))) }])),
    events: [...o.events].sort(),
  };
  writeFileSync(path, `${JSON.stringify(sorted, null, 1)}\n`);
}

type Q = { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
const ident = pg.escapeIdentifier;

// Rows of the named tables in `schema`, read the same way for the legacy and the ported schema (as JSON, host columns
// dropped), so both sides normalise times and numbers alike. `ws` narrows a new-core table to one workspace.
export async function tableRows(q: Q, schema: string, tables: { name: string; key: string[] }[], ws?: string): Promise<Output["tables"]> {
  const out: Output["tables"] = {};
  for (const t of tables) {
    const { rows } = await q.query(`select to_jsonb(t) - $1::text[] as r from ${ident(schema)}.${ident(t.name)} t${ws ? " where workspace_id = $2" : ""}`, ws ? [[...HOST], ws] : [[...HOST]]);
    out[t.name] = { key: t.key, rows: rows.map((r) => z.record(z.string(), JsonValue).parse(r.r)) };
  }
  return out;
}

// The ported run's event keys: every event its connection appended, as `<connection>:<id>[:<revision>]`.
export async function portedEvents(q: Q, ws: string, connection: string): Promise<string[]> {
  const { rows } = await q.query("select body->>'id' as id, body->>'revision' as revision from events.log where workspace_id = $1 and source = $2", [ws, connection]);
  return rows.map((r) => `${connection}:${String(r.id)}${r.revision == null ? "" : `:${String(r.revision)}`}`);
}

// A `fetch` that answers from a tape, for the legacy module's HTTP client in a local legacy run: the same keys as the
// kernel's taped request, so one tape serves both mappers. An unrecorded request fails, naming it.
export function tapeFetch(tape: Tape): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const req = new Request(input, init);
    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    const Answer = z.object({ status: z.number(), headers: z.record(z.string(), z.string()), body: z.string() });
    const res = Answer.parse(
      await tape.call(requestKey(req.method, req.url, Object.fromEntries(req.headers), body), null, async () => {
        throw new Error(`a legacy run never reaches the vendor: ${req.method} ${req.url}`);
      }),
    );
    return new Response(res.status === 204 || res.status === 304 ? null : res.body, { status: res.status, headers: res.headers });
  };
}
