// deepsec's records per repo, kept in this module's own table (`deepsec_records`), never in the repo: they hold unfixed vulnerability
// write-ups. Every deepsec check (a PR's or a repo review's) is handed the repo's records as an uploaded input and leaves the ones
// it changed (recipe/deepsec.ts leave), which are laid over what is held here (as base64 text of the gzip, as the kernel's check inputs and kept files are text): a PR check that ran beside a repo review never
// erases the review's progress. A run's records carry the scan's `lastScannedAt`, and a path is taken only while that is not
// older than what is held: a review of an older commit finishing last never overwrites a newer one's record (nor resurrects a
// path a newer run removed, which leaves a deletion tombstone at its scan time). A tree run names the files gone (the record's
// fileHash and the scan time it was handed), each dropped only while it is still that snapshot: a newer run's record of the same
// path stays, even a rescan that only restamped the file (its own new scan time is a record too). The box's file is data: only a
// gzipped { records: { path: record }, removed: [[path, fileHash, lastScannedAt?]] } whose paths are relative and whose records
// name their own path is taken.
import { gunzipSync, gzipSync } from "node:zlib";

/** The most a check input may be (the kernel's CHECK_INPUT_MAX, 2 MiB of text): records past it are not handed in, and the run starts afresh (legacy's cap was 64 MiB). */
export const INPUT_MAX = 2 * 1024 * 1024;
/** The most a records file unpacks to (the module's worker shares its memory with the other official modules). */
const UNPACKED_MAX = 64 << 20;
const recordPath = (p: unknown): p is string => typeof p === "string" && p.length > 0 && p.length <= 1000 && !/[\\\0]/.test(p) && !p.startsWith("/") && p.split("/").every((x) => x && x !== "." && x !== "..");

/** When a record's scan stamped it (`lastScannedAt`, deepsec's ISO time; a run that leaves a fresh record without one is no time). */
const scannedAt = (r: unknown): number | undefined => {
  const t = r && typeof r === "object" ? (r as { lastScannedAt?: unknown }).lastScannedAt : undefined; // as: a record of the held or left JSON, read for one optional field
  const ms = typeof t === "string" ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
};
/** A deletion tombstone (`gone`) or no scan time: the value it holds as a time. */
const at = (v: unknown): number | undefined => { const ms = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(ms) ? ms : undefined; };
/** What the held file keeps besides `records`: the deletion tombstones (`gone`), path to the ISO scan time it was removed. Absent is none. */
type Held = { records: Record<string, unknown>; gone?: Record<string, string> };
/**
 * `held` (what the service holds, or none) with a run's left records laid over it: a new gzipped file. A run's record of a path is
 * taken unless the held one is strictly newer (the scan's own `lastScannedAt`, or a deletion tombstone's time): a review of an
 * older commit finishing after a newer one's never overwrites the newer record and never brings back a file the newer run removed
 * (it still adds paths the newer run never saw). A tree run's `removed` names the records of files gone with the fileHash and the
 * scan time it was handed, each dropped only while the held one is still that record and not newer; the deletion leaves a tombstone
 * at its scan time, so a still older run's record of the same path can't resurrect it. Throws on a file that isn't one.
 */
export function mergeRecords(held: Buffer | undefined, left: Buffer, tree: boolean): Buffer {
  const j = JSON.parse(gunzipSync(left, { maxOutputLength: UNPACKED_MAX }).toString("utf8"));
  if (!j || typeof j !== "object" || !j.records || typeof j.records !== "object" || Array.isArray(j.records)) throw new Error("deepsec's records aren't { records }");
  const prior: Held = held ? JSON.parse(gunzipSync(held, { maxOutputLength: UNPACKED_MAX }).toString("utf8")) : {};
  const records: Record<string, unknown> = { ...(prior.records ?? {}) };
  const gone: Record<string, string> = { ...(prior.gone ?? {}) };
  // A path's newest known time: the record's scan time, or a tombstone's removal time.
  const newest = (p: string) => { const r = scannedAt(records[p]), g = at(gone[p]); return r !== undefined && g !== undefined ? Math.max(r, g) : r ?? g; };
  // A tombstone is newer than the record it stands for: none is kept beside a record that now holds a newer scan (or a fresh one).
  const dropTombstone = (p: string) => { const r = scannedAt(records[p]), g = at(gone[p]); if (g !== undefined && (r === undefined || r > g)) delete gone[p]; };
  for (const [p, r] of Object.entries<Record<string, unknown>>(j.records)) {
    if (!recordPath(p) || !r || typeof r !== "object" || r.filePath !== p) continue;
    // A file this run only listed (pending, from a check that never analysed it) never replaces the analysis another run saved of the same file version.
    const heldRec = records[p] as { status?: unknown; fileHash?: unknown } | undefined; // as: a held record of the stored JSON
    if (r.status !== "analyzed" && heldRec?.status === "analyzed" && heldRec.fileHash === r.fileHash) continue;
    const had = newest(p), now = scannedAt(r);
    if (had !== undefined && now !== undefined && had > now) continue; // an older scan finishing last: the newer snapshot (or its deletion) stands
    records[p] = r;
    dropTombstone(p);
  }
  if (tree && Array.isArray(j.removed)) {
    for (const x of j.removed) {
      if (!Array.isArray(x) || !recordPath(x[0])) continue;
      const p = x[0], had = records[p] as { fileHash?: unknown } | undefined; // as: a held record of the stored JSON, read for its hash
      if (had?.fileHash !== x[1]) continue;
      // A removal names the record the run was handed: it drops the path only while the held one is still that snapshot, never one a
      // newer run stored (a restored file to the same hash, whose scan time is later; a tuple with no time keeps the hash check only).
      const when = at(x[2]), hadAt = scannedAt(had);
      if (when !== undefined && hadAt !== undefined && hadAt > when) continue;
      delete records[p];
      // The deletion carries the tuple's time (a no-time one takes the removed record's): a still older run's record of the path is
      // refused by it, so the path never comes back after a newer run saw it gone.
      const removedAt = when !== undefined ? (x[2] as string) : (had as { lastScannedAt?: string } | undefined)?.lastScannedAt; // as: x is a removal tuple of the left JSON whose time was read just above (x[2] is a string when `when` is defined)
      if (removedAt !== undefined) gone[p] = removedAt;
    }
  }
  return gzipSync(JSON.stringify({ records, gone }));
}

/** `mergeRecords` over the base64 text the table and the check hold. */
export const mergeText = (held: string | undefined, left: string, tree: boolean): string =>
  mergeRecords(held ? Buffer.from(held, "base64") : undefined, Buffer.from(left, "base64"), tree).toString("base64");
