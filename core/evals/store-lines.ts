import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { z } from "zod";

const Rec = z.record(z.string(), z.unknown());

/** The days from the day before `from` through the day after `to` (a row or event of a window day can land a day late). */
export function windowDays(from: string, to: string): string[] {
  const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const days: string[] = [];
  for (let d = shift(from, -1); d <= shift(to, 1); d = shift(d, 1)) days.push(d);
  return days;
}

/** Every record of the store's day files that contains one of `marks` (a cheap filter before parsing), with its day. Missing days are skipped. */
export async function storeLines(dir: string, days: readonly string[], marks: readonly string[], fn: (day: string, r: Record<string, unknown>) => void): Promise<void> {
  for (const day of days) {
    const path = join(dir, `${day}.ndjson.gz`);
    if (!existsSync(path)) continue;
    const lines = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!marks.some((m) => line.includes(m))) continue;
      const r = Rec.safeParse(JSON.parse(line));
      if (r.success) fn(day, r.data);
    }
  }
}

/**
 * Recorded events in delivery batches: the feed hands a subscriber what arrived together, and a module judges a batch as one
 * (a head a later event of the batch replaces is never reviewed). The capture keeps no batch boundaries, so events within
 * `gapMs` of a batch's first one are taken as one batch.
 */
export function batches<T extends { at: number }>(events: readonly T[], gapMs = 2_000): T[][] {
  const out: T[][] = [];
  for (const e of events) {
    const last = out.at(-1);
    if (last && e.at - (last[0]?.at ?? e.at) <= gapMs) last.push(e);
    else out.push([e]);
  }
  return out;
}

/** A share, or null when nothing was compared (never a perfect score on no evidence). */
export const share = (agree: number, of: number): number | null => (of ? agree / of : null);
