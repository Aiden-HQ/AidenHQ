import { HISTORY_ALL_DAYS, type SourceImpl } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openTape, withToolTape, type ToolRead } from "../../src/sources/index.ts";
import type { Output } from "./compare-mappers.ts";
import { sourceWorld } from "./source-world.ts";

// A ported source run on its vendor's REAL answers, read through the legacy instance's connection
// (scripts/record-legacy-tape.ts) and replayed from the private tape folder ($AIDENHQ_VENDOR_TAPES/<module>/). A run is the same
// in both: connect, every scope's first passes, then one later live pass. What it wrote is summed up without its text (counts
// and digests of the keys and event ids), so a replay is checked against the recording without the repo holding real data.

const TAPES = process.env.AIDENHQ_VENDOR_TAPES;
const MIN = 60_000;

const Summary = z.object({
  tables: z.record(z.string(), z.object({ rows: z.number(), keys: z.string() })),
  events: z.object({ count: z.number(), distinct: z.number(), ids: z.string() }),
  // Per scope: its state, whether its live cursor is set, and the error its last pass left.
  scopes: z.array(z.object({ scope: z.string(), state: z.string(), live: z.boolean(), last_error: z.string().nullable() })),
});
type Summary = z.infer<typeof Summary>;
const Meta = z.object({ module: z.string(), connection: z.string(), at: z.string(), historyDays: z.number(), settings: z.record(z.string(), z.string()).default({}), summary: Summary });
export type Meta = z.infer<typeof Meta>;

const digest = (xs: string[]) => createHash("sha256").update([...xs].sort().join("\n")).digest("hex").slice(0, 16);

// The source with its history window cut to `days`, its own and each scope's: a tape covers a small window, and its replay asks
// for the same one.
const windowed = (impl: (now: () => Date) => SourceImpl, days: number) => (now: () => Date) => {
  const s = impl(now);
  const clamp = (h: number): number => (h === HISTORY_ALL_DAYS ? days : Math.min(h, days));
  return {
    ...s,
    decl: { ...s.decl, historyDays: clamp(s.decl.historyDays) },
    scopes: async (...a: Parameters<SourceImpl["scopes"]>) => (await s.scopes(...a)).map((x) => (x.historyDays === undefined ? x : { ...x, historyDays: clamp(x.historyDays) })),
  };
};

// A run is clean when every scope is live with a live cursor and no pass left an error.
export const clean = (s: Summary) => s.scopes.every((x) => x.last_error === null && x.state === "live" && x.live);

export async function tapeRun(o: { module: string; connection: string; impl: (now: () => Date) => SourceImpl; tools: ToolRead; at: Date; historyDays: number; settings: Record<string, string>; settleMs?: number }): Promise<Summary> {
  const impl = windowed(o.impl, o.historyDays);
  const w = await sourceWorld({ module: o.module, connection: o.connection, impl, tools: o.tools, at: o.at, pin: true, bulk: true, settings: o.settings, ...(o.settleMs ? { settleMs: o.settleMs } : {}) });
  try {
    const failed = await w.connect();
    if (failed) throw new Error(`connect: ${failed.why}`);
    const summary = async (): Promise<Summary> => {
      const tables: Summary["tables"] = {};
      for (const t of impl(w.now).decl.tables) {
        const rows = await w.rows(t.name);
        tables[t.name] = { rows: rows.length, keys: digest(rows.map((r) => JSON.stringify(t.key.map((k) => r[k])))) };
      }
      const ids = (await w.events()).map((e) => String(e.source_id));
      const scopes = (await w.w.q("select scope, state, live is not null as live, last_error from core.source_scopes order by scope")).map((s) => ({ scope: String(s.scope), state: String(s.state), live: s.live === true, last_error: s.last_error === null ? null : String(s.last_error) }));
      return { tables, events: { count: ids.length, distinct: new Set(ids).size, ids: digest(ids) }, scopes };
    };
    await w.settle({ failures: true });
    // A failed first pass ends the run here: its retry must not hide it.
    const first = await summary();
    if (!clean(first)) return first;
    // Then one more pass of every recurring scope: the clock moves just past the latest one due.
    const due = (await w.scopes()).flatMap((x) => (x.next_at === null ? [] : [new Date(String(x.next_at)).getTime()]));
    await w.advance(Math.max(MIN, ...due.map((t) => t - w.now().getTime() + 1000)), { failures: true });
    return await summary();
  } finally {
    await w.close();
  }
}

// The recorded tapes of one module: each `<instant>.tools.ndjson.gz` with its `.json` meta beside it.
export function tapesOf(module: string): { tape: string; meta: Meta }[] {
  if (!TAPES) return [];
  const dir = join(TAPES, module);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".tools.ndjson.gz") && existsSync(join(dir, `${f}.json`)))
    .map((f) => ({ tape: join(dir, f), meta: Meta.parse(JSON.parse(readFileSync(join(dir, `${f}.json`), "utf8"))) }));
}

// Replays one tape: no vendor call leaves, and an unrecorded read fails naming it (`missed`, even when the source catches it).
export async function replayTape(t: { tape: string; meta: Meta }, impl: (now: () => Date) => SourceImpl) {
  const tape = openTape({ replay: t.tape, inOrder: true });
  const missed: string[] = [];
  const play = withToolTape(async (_c, tool) => {
    throw new Error(`a replay makes no live read (${tool})`);
  }, tape);
  const tools: ToolRead = (c, tool, args) =>
    play(c, tool, args).catch((err: unknown) => {
      missed.push(tool);
      throw err;
    });
  const summary = await tapeRun({ module: t.meta.module, connection: t.meta.connection, impl, tools, at: new Date(t.meta.at), historyDays: t.meta.historyDays, settings: t.meta.settings, settleMs: 15 * 60_000 });
  return { summary, unused: tape.unused(), missed };
}

// A source that reads vendor HTTP (scripts/record-source-tape.ts): its tape (`<instant>.ndjson.gz`) is the kernel's requests,
// replayed through the real module host; the `.json` beside it says how the recording ran and what it wrote.
const OutputSummary = z.object({ tables: z.record(z.string(), z.object({ rows: z.number(), keys: z.string() })), events: z.object({ count: z.number(), distinct: z.number(), ids: z.string() }) });
const HttpMeta = z.object({
  module: z.string(), requires: z.array(z.string()), source: z.string(), account: z.string(), now: z.string(),
  settings: z.record(z.string(), z.json()), passes: z.number(), gapMs: z.number(), summary: OutputSummary, kinds: z.record(z.string(), z.number()).default({}),
});
export type HttpMeta = z.infer<typeof HttpMeta>;

export function outputSummary(o: Output): z.infer<typeof OutputSummary> {
  const tables = Object.fromEntries(Object.entries(o.tables).map(([t, v]) => [t, { rows: v.rows.length, keys: digest(v.rows.map((r) => JSON.stringify(v.key.map((k) => r[k])))) }]));
  return { tables, events: { count: o.events.length, distinct: new Set(o.events).size, ids: digest(o.events) } };
}

// Every recorded HTTP tape of every source. A recording from before summaries (its `.json` holds no `summary`) can't be checked:
// it is named and skipped, to be recorded again.
export function httpTapes(): { tape: string; meta: HttpMeta }[] {
  const root = TAPES;
  if (!root || !existsSync(root)) return [];
  // A source's folder may be a link to a private store: its target decides.
  return readdirSync(root)
    .filter((d) => statSync(join(root, d)).isDirectory())
    .flatMap((d) =>
      readdirSync(join(root, d))
        .filter((f) => f.endsWith(".ndjson.gz") && !f.endsWith(".tools.ndjson.gz") && existsSync(join(root, d, `${f}.json`)))
        .flatMap((f) => {
          const raw: unknown = JSON.parse(readFileSync(join(root, d, `${f}.json`), "utf8"));
          if (typeof raw !== "object" || raw === null || !("summary" in raw)) {
            console.warn(`vendor tapes: ${d}/${f} predates replay summaries; record it again`);
            return [];
          }
          return [{ tape: join(root, d, f), meta: HttpMeta.parse(raw) }];
        }),
    );
}
