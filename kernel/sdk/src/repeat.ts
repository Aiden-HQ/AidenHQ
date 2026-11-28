// What a tool answers a run that read the same thing again, and a page of rows that fits a size: one place, so every read tool
// that long runs repeat (a task's comments, the fleet's status, the warehouse) keeps its prompt small the same way.
// First-party modules hold byte-identical copies (scripts/sync-shared.ts: edit this one and run it).
import { createHash } from "node:crypto";

/** The newest reads per run (the caller's `run`: a kernel job's id), by tool and arguments: what was read, and when. */
const reads = new Map<string, { hash: string; at: string }>();
const MAX_READS = 2000;

/**
 * The short answer for a read the same run made before whose result has not changed, else undefined. Always call it with the
 * fresh result: nothing is served from a cache. `full` (the caller asks again, e.g. after its context was compacted) and a
 * caller with no run both get the whole result.
 */
export function unchangedSince(run: string | undefined, key: string, result: unknown, full?: boolean): { unchanged: true; since: string; note: string } | undefined {
  if (!run) return undefined;
  const k = `${run}\0${key}`, hash = createHash("sha256").update(JSON.stringify(result)).digest("hex").slice(0, 16);
  const before = reads.get(k), same = before?.hash === hash;
  reads.delete(k);
  reads.set(k, { hash, at: same ? before!.at : new Date().toISOString() });
  while (reads.size > MAX_READS) reads.delete(reads.keys().next().value!);
  if (!same || full) return undefined;
  return { unchanged: true, since: before!.at, note: `Unchanged since ${before!.at} (your earlier result in this run still holds). Pass \`full: true\` to read it again.` };
}

/** Rows from `offset` on, as many as fit `max` characters (whole rows, at least one, at most `limit`), and a note on how to read on. */
export function pageRows<T>(rows: T[], { offset = 0, limit = Infinity, max = 4000 }: { offset?: number; limit?: number; max?: number }): { rows: T[]; more?: string } {
  const out: T[] = [];
  let size = 0;
  for (let i = offset; i < rows.length && out.length < limit; i++) {
    size += JSON.stringify(rows[i]).length;
    if (out.length && size > max) break;
    out.push(rows[i]!);
  }
  const next = offset + out.length;
  return { rows: out, ...(next < rows.length ? { more: `${rows.length - next} more: call again with cursor ${next}` } : {}) };
}
