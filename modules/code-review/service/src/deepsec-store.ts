// deepsec's records per repo, kept on this service's own storage (/data), never in the repo: they hold unfixed vulnerability
// write-ups. Every deepsec check (a PR's or a repo review's) is handed the repo's records as an uploaded input and leaves the ones
// it changed (recipe/deepsec.ts leave), which are laid over what is held here: a PR check that ran beside a repo review never
// erases the review's progress. A record is laid over one of the same path only while the held one is not newer (the scan's
// lastScannedAt): a review of an older commit that finishes last never overwrites a newer one's record. A tree run also names the
// records of files gone (with the fileHash and the scan time it was handed), each dropped only while it is still that record: a newer
// run's record of the same path stays. The box's file is data: only a gzipped
// { records: { path: record }, removed: [[path, fileHash, lastScannedAt?]] } whose paths are relative and whose records name their
// own path is taken.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/** The most a check input may be (the kernel's INPUT_MAX): records past it are not handed in, and the run starts afresh. */
export const INPUT_MAX = 64 * 1024 * 1024;
/** The most a records file unpacks to. */
const UNPACKED_MAX = 512 << 20;
/** A record's path as deepsec takes one (recipe/deepsec.ts recordPath). */
const recordPath = (p: unknown): p is string => typeof p === "string" && p.length > 0 && p.length <= 1000 && !/[\\\0]/.test(p) && !p.startsWith("/") && p.split("/").every((x) => x && x !== "." && x !== "..");

/** When a record's scan stamped it (`lastScannedAt`, deepsec's ISO time; a run that leaves a fresh record without one is no time). */
const scannedAt = (r: unknown): number | undefined => {
  const t = r && typeof r === "object" ? (r as { lastScannedAt?: unknown }).lastScannedAt : undefined;
  const ms = typeof t === "string" ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
};
/**
 * `held` (what the service holds, or none) with a run's left records laid over it: a new gzipped file. A run's record of a path is
 * taken unless the held one is strictly newer (the scan's own `lastScannedAt`): a review of an older commit finishing after a newer
 * one's never overwrites the newer record (it still adds paths the newer run never saw). A tree run's `removed` names the records of
 * files gone with the fileHash and the scan time it was handed, each dropped only while the held one is still that record and not
 * newer. Throws on a file that isn't one.
 */
export function mergeRecords(held: Buffer | undefined, left: Buffer, tree: boolean): Buffer {
  const j = JSON.parse(gunzipSync(left, { maxOutputLength: UNPACKED_MAX }).toString("utf8"));
  if (!j || typeof j !== "object" || !j.records || typeof j.records !== "object" || Array.isArray(j.records)) throw new Error("deepsec's records aren't { records }");
  const records: Record<string, unknown> = held ? JSON.parse(gunzipSync(held, { maxOutputLength: UNPACKED_MAX }).toString("utf8")).records ?? {} : {};
  const newer = (p: string, r: unknown) => { const had = scannedAt(records[p]), now = scannedAt(r); return had !== undefined && now !== undefined && had > now; };
  for (const [p, r] of Object.entries<Record<string, unknown>>(j.records)) if (recordPath(p) && r && typeof r === "object" && r.filePath === p && !newer(p, r)) records[p] = r;
  if (tree && Array.isArray(j.removed)) {
    const when = (t: unknown) => { const ms = typeof t === "string" ? Date.parse(t) : NaN; return Number.isFinite(ms) ? ms : undefined; };
    for (const x of j.removed) {
      if (!Array.isArray(x) || !recordPath(x[0])) continue;
      const had = records[x[0]] as { fileHash?: unknown } | undefined;
      if (had?.fileHash !== x[1]) continue;
      // A removal names the record the run was handed: it drops the path only while the held one is still that snapshot, never one a
      // newer run stored (a restored file to the same hash, whose scan time is later; a tuple with no time keeps the hash check only).
      const at = when(x[2]), hadAt = scannedAt(had);
      if (at !== undefined && hadAt !== undefined && hadAt > at) continue;
      delete records[x[0]];
    }
  }
  return gzipSync(JSON.stringify({ records }));
}

/** The records per repo under `dir` (one gzipped file each). */
export function deepsecStore(dir: string) {
  const file = (repo: string) => join(dir, `${repo.toLowerCase().replace(/\//g, "__")}.json.gz`);
  return {
    // Only a missing file is "no records": any other failure must not read as empty and be overwritten.
    read(repo: string): Buffer | undefined { try { return readFileSync(file(repo)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } },
    write(repo: string, data: Buffer) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${file(repo)}.tmp`, data);
      renameSync(`${file(repo)}.tmp`, file(repo));
    },
  };
}
export type DeepsecStore = ReturnType<typeof deepsecStore>;
