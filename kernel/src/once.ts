// One durable, idempotent write to the control plane: `once(key, write)` runs `write` once per key and returns the first
// run's result ever after (channels.ts, outcomes.ts, cp.ts and lane.ts all write through it). The key is written pending
// before the call and completed after it; a second call while the first is in flight waits for it and returns its result
// (or its error), never writing again (the kernel is one process, so the in-flight map is the lock). A write that fails for
// certain (a refusal) clears its key. One whose outcome is unknown (the error's code is "unknown": a 5xx, a timeout, a crash
// after the write landed) stays pending, and its retry is told (`retry`, with the key's `since`) to look for what the first
// try wrote before writing again.
//
// `pending` is what the write will act on (a channel decision's card and decider), recorded with the pending key before the
// call: a retry whose outcome is unknown reads that, so it can reconcile against the record even when the first try consumed
// what it acted on. The write can extend it with `mark` as it learns (an owner message records the thread's newest comment
// before it posts, so its retry knows which comments came after). A key can also outlive a window (a channel's 7-day replay window): past its `maxAge` its result is stale
// and a pending one is given up on, so the write runs again as a fresh one. The rows of the keys a window covers share a
// `prune` prefix, swept on each such write so a channel's every inbound message doesn't grow the table forever.
import type { DatabaseSync } from "node:sqlite";

/** A key's window: `maxAge` past which it is stale (and a pending one written again), `prune` the key prefix whose expired rows go with it. */
export type OnceOptions = { maxAge?: number; prune?: string };

export function createOnce(db: DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS pc_writes (key TEXT PRIMARY KEY, result TEXT, at INTEGER NOT NULL, pending TEXT)");
  // A kernel that predates the pending column adds it (SQLite has no ADD COLUMN IF NOT EXISTS).
  if (!(db.prepare("SELECT name FROM pragma_table_info('pc_writes')").all() as { name: string }[]).some((c) => c.name === "pending")) db.exec("ALTER TABLE pc_writes ADD COLUMN pending TEXT");
  const row = db.prepare("SELECT result, at, pending FROM pc_writes WHERE key = ?");
  const inFlight = new Map<string, Promise<{ value: unknown; again: boolean }>>();

  async function run<R>(key: string, write: (retry: boolean, since: number | undefined, pending: unknown, mark: (p: unknown) => void) => Promise<R>, { maxAge, prune }: OnceOptions, pending: unknown): Promise<{ value: R; again: boolean }> {
    const kept = row.get(key) as { result: string | null; at: number; pending: string | null } | undefined;
    const expired = maxAge !== undefined && kept !== undefined && kept.at < Date.now() - maxAge;
    const had = expired ? undefined : kept;
    if (had?.result) return { value: JSON.parse(had.result) as R, again: true };
    // A fresh key starts pending with what it acts on; an expired one (its row still there) restarts that way, from this write.
    if (!had) db.prepare("INSERT INTO pc_writes (key, at, pending) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at, result = NULL, pending = excluded.pending").run(key, Date.now(), pending === undefined ? null : JSON.stringify(pending));
    // What the write records as it learns it, kept with the pending key for its retry.
    const mark = (p: unknown) => void db.prepare("UPDATE pc_writes SET pending = ? WHERE key = ?").run(p === undefined ? null : JSON.stringify(p), key);
    let value: R;
    try {
      value = await write(Boolean(had), had?.at, had?.pending ? (JSON.parse(had.pending) as unknown) : pending, mark);
    } catch (e) {
      if ((e as { code?: string }).code !== "unknown") db.prepare("DELETE FROM pc_writes WHERE key = ? AND result IS NULL").run(key);
      throw e;
    }
    db.prepare("UPDATE pc_writes SET result = ? WHERE key = ?").run(JSON.stringify(value ?? null), key);
    if (maxAge !== undefined && prune) db.prepare("DELETE FROM pc_writes WHERE key LIKE ? AND at < ?").run(`${prune}%`, Date.now() - maxAge);
    return { value, again: Boolean(had) };
  }

  return function once<R>(key: string, write: (retry: boolean, since: number | undefined, pending: unknown, mark: (p: unknown) => void) => Promise<R>, opts: OnceOptions & { pending?: unknown } = {}): Promise<{ value: R; again: boolean }> {
    const first = inFlight.get(key);
    if (first) return first.then(({ value }) => ({ value: value as R, again: true }));
    const p = run(key, write, opts, opts.pending).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
    return p;
  };
}
export type Once = ReturnType<typeof createOnce>;
