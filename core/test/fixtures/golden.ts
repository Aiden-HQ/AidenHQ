import type { SourceDecl } from "@aidenhq/core-sdk";
import type { SourceWorld } from "./source-world.ts";

// What the legacy module's ingest wrote on a synthetic scenario (rows per table and the event ids it posted), committed
// beside the port as `<scenario>.legacy.json`, so CI compares the port against it without any legacy code.
export type Golden = { tables: Record<string, Record<string, unknown>[]>; events: string[] };

const keyOf = (key: string[], row: Record<string, unknown>) => key.map((k) => String(row[k])).join("\u0000");

// Complete key sets in both directions and every vendor column of every row; empty means equal.
export async function diffGolden(decl: SourceDecl, w: SourceWorld, golden: Golden): Promise<string[]> {
  const out: string[] = [];
  for (const t of decl.tables) {
    const got = new Map((await w.rows(t.name)).map((r) => [keyOf(t.key, r), r]));
    const want = new Map((golden.tables[t.name] ?? []).map((r) => [keyOf(t.key, r), r]));
    for (const k of want.keys()) if (!got.has(k)) out.push(`${t.name}: missing ${k.replaceAll("\u0000", "/")}`);
    for (const k of got.keys()) if (!want.has(k)) out.push(`${t.name}: extra ${k.replaceAll("\u0000", "/")}`);
    for (const [k, r] of want) {
      const g = got.get(k);
      if (!g) continue;
      for (const c of Object.keys(t.cols)) {
        // The store holds a time as Postgres reads it, so the legacy file's offset spellings compare as the same instant.
        const norm = (v: unknown) => (t.cols[c] === "timestamptz" && typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : (v ?? null));
        const a = JSON.stringify(norm(g[c]));
        const b = JSON.stringify(norm(r[c]));
        if (a !== b) out.push(`${t.name} ${k.replaceAll("\u0000", "/")} ${c}: ${a} (port) vs ${b} (legacy)`);
      }
    }
  }
  const events = (await w.events()).map((e) => String(e.source_id)).sort();
  for (const e of golden.events) if (!events.includes(e)) out.push(`event missing ${e}`);
  for (const e of events) if (!golden.events.includes(e)) out.push(`event extra ${e}`);
  return out;
}
