// The repo snapshot listing cache the Reviews page reads through (engine.ts treeOf). A listing is kept two minutes under its commit;
// a default-branch read is shared only while it is in flight, and a settled entry past its two minutes is dropped so memory never
// grows with every commit read since the service started. The sweep is a pure function over the map, so it is tested on its own.

/** A snapshot listing is reused for this long; a settled entry past it is dropped on the next lookup (never one still in flight). */
export const TREE_TTL_MS = 120_000;

/** Drops settled entries older than TREE_TTL_MS. An in-flight read (`at` Infinity: its promise hasn't resolved) always stays. */
export function evictTrees<K, V extends { at: number }>(reads: Map<K, V>, now: number): void {
  for (const [k, e] of reads) if (Number.isFinite(e.at) && now - e.at > TREE_TTL_MS) reads.delete(k);
}
