// The event log's own thread (events-db.ts starts it): the only code that opens data/kernel/events.db. It runs each typed
// command it is sent ({ id, op, args } -> { id, ok, value | error }) against the log, commits each append as one transaction,
// tells the kernel the newest seq after each commit ({ appended }), and prunes the 3-day retention a slice at a time. The main
// thread never sends SQL, so a burst of appends never blocks the gateway, the proxy or jobs.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { matches, type Selector } from "../sdk/src/selector.ts";

export type AppendRow = { connection: string; resource: string; id: string; object: string; kind: string; author: string | null; bot: boolean; held: boolean; release: string; body: string; at: number };
export type AppendResult = { seq: number } | { duplicate: true };
/** A logged row as a page serves it: the envelope (`body`, without its connection) and where it sits. */
export type Row = { seq: number; connection: string; at: number; held: boolean; release: string; body: string };
/** One connection a reader may read now, and its resources ("*": every one). */
export type Grant = { connection: string; resources: string[] | "*" };
/**
 * A page: rows after `after` up to `through` (the range's fixed tail, or the log's), scanning at most `scan` rows, returning at
 * most `events` rows or `bytes` of body. `code`: a code reader (sees held rows, flagged; never a summons' re-offer of one).
 */
export type PageArgs = { reader?: string; after: number; through?: number; grants: Grant[]; kinds?: string[]; sel: Selector; code: boolean; scan: number; events: number; bytes: number };
export type PageOut = { rows: Row[]; next: number; more: boolean; tail: number; scanned: number; matched_bytes: number };
export type ReaderRow = { reader: string; sel: string | null; acked: number; at: number; gap_at: number | null; gap_why: string | null; skipped: number };
export type RangeRow = { id: string; reader: string; from_seq: number; to_seq: number; acked: number; served: number; task: string | null; tries: number; state: string; at: number; why: string | null };
export type DispatchRow = { key: string; range: string; attempt: number; state: string; issue: string | null; at: number };

const PRUNE_EVERY_MS = 10_000, PRUNE_ROWS = 20_000, KEEP_MS = 3 * 24 * 3600_000, RANGES_KEEP_MS = 7 * 24 * 3600_000;

const { file, keepMs = KEEP_MS, pruneEveryMs = PRUNE_EVERY_MS, clock } = workerData as { file: string; keepMs?: number; pruneEveryMs?: number; clock?: SharedArrayBuffer };
// A test's clock (events-db.ts `now`) is shared memory the main thread writes; the kernel's is the wall clock.
const shared = clock ? new Float64Array(clock) : undefined;
const now = () => (shared ? shared[0]! : Date.now());

const db = new DatabaseSync(file);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT NOT NULL, resource TEXT NOT NULL, id TEXT NOT NULL, object TEXT NOT NULL, kind TEXT NOT NULL, author TEXT, bot INTEGER NOT NULL, held INTEGER NOT NULL, release TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE (connection, id, release));
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v);
  CREATE TABLE IF NOT EXISTS readers (reader TEXT PRIMARY KEY, sel TEXT, acked INTEGER NOT NULL, at INTEGER NOT NULL, gap_at INTEGER, gap_why TEXT, skipped INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS ranges (id TEXT PRIMARY KEY, reader TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, acked INTEGER NOT NULL, served INTEGER NOT NULL, task TEXT, tries INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, at INTEGER NOT NULL, why TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS ranges_live ON ranges (reader) WHERE state IN ('open', 'dispatching', 'fired');
  CREATE INDEX IF NOT EXISTS ranges_task ON ranges (task);
  CREATE INDEX IF NOT EXISTS ranges_state ON ranges (state);
  CREATE TABLE IF NOT EXISTS dispatches (key TEXT PRIMARY KEY, range TEXT NOT NULL, attempt INTEGER NOT NULL, state TEXT NOT NULL, issue TEXT, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS dispatches_range ON dispatches (range);
  CREATE TABLE IF NOT EXISTS deliveries (connection TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, n INTEGER NOT NULL);`);

const meta = (k: string) => (db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: unknown } | undefined)?.v;
const setMeta = (k: string, v: unknown) => db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v as never);
/** The newest seq ever given (AUTOINCREMENT's own counter: pruning never lowers it). */
const tail = () => Number((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined)?.seq ?? 0);
const pruned = () => Number(meta("pruned_through") ?? 0);
const tx = <T>(f: () => T): T => {
  db.exec("BEGIN IMMEDIATE");
  try { const out = f(); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; }
};

// One backfill on the first start after the deliveries table existed: a connection that delivered before it was created (an
// upgraded instance) keeps a marker. Rows pruned before the upgrade are gone, but `/internal/sources` still covers ingest runs.
if (!meta("deliveries_seeded")) {
  tx(() => {
    db.exec(`INSERT INTO deliveries (connection, first_at, last_at, n)
      SELECT connection, min(at), max(at), count(*) FROM events GROUP BY connection
      ON CONFLICT (connection) DO UPDATE SET n = max(n, excluded.n), last_at = max(last_at, excluded.last_at)`);
    setMeta("deliveries_seeded", 1);
  });
}
const insert = db.prepare("INSERT INTO events (connection, resource, id, object, kind, author, bot, held, release, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
const known = db.prepare("SELECT 1 FROM events WHERE connection = ? AND id = ? AND release = ?");
/**
 * A connection's durable delivery marker: it had at least one event, ever. It outlives retention pruning, so a reader whose
 * cursor fell past the prune point can be told from one that never had anything to read (a source the owner never connected).
 */
const delivered = db.prepare("INSERT INTO deliveries (connection, first_at, last_at, n) VALUES (?, ?, ?, 1) ON CONFLICT (connection) DO UPDATE SET last_at = excluded.last_at, n = n + 1");
// A duplicate is looked up first: a conflicting insert would still spend a seq.
function append(rows: AppendRow[]): AppendResult[] {
  return tx(() => rows.map((r) => {
    if (known.get(r.connection, r.id, r.release)) return { duplicate: true as const };
    delivered.run(r.connection, r.at, r.at);
    return { seq: Number(insert.run(r.connection, r.resource, r.id, r.object, r.kind, r.author, r.bot ? 1 : 0, r.held ? 1 : 0, r.release, r.body, r.at).lastInsertRowid) };
  }));
}

/** Whether a row is the reader's: granted connection and resource, its selector, and the held rule. */
function selects(a: PageArgs, r: { connection: string; resource: string; held: number; release: string; body: string }): boolean {
  if (!a.code && r.held) return false;
  // A code reader got the held original already (flagged): a summons' hand-back of it is the routines' only.
  if (a.code && r.release === "reoffer") return false;
  // A legacy batch the cutover carried over is its routine's only.
  if (r.release.startsWith("only:") && r.release !== `only:${a.reader ?? ""}`) return false;
  const g = a.grants.find((x) => x.connection === r.connection);
  if (!g || (g.resources !== "*" && !g.resources.some((x) => x.toLowerCase() === r.resource.toLowerCase()))) return false;
  const e = { connection: r.connection, ...JSON.parse(r.body) };
  // A source's backfill (history it imported) is never live work: a routine reads it only when its selector asks for it.
  if (!a.code && e.data?.backfill === true && a.sel.data?.backfill !== true) return false;
  return matches(a.sel, e);
}

/** The scan window: rows on the primary key after `after`, so a page costs what it scans whatever the selector. */
function window(a: PageArgs) {
  const t = tail(), to = Math.min(a.through ?? t, t, a.after + a.scan);
  const conns = a.grants.map((g) => g.connection), kinds = a.kinds ?? [];
  const rows = !conns.length || to <= a.after ? [] : db.prepare(`SELECT seq, connection, resource, held, release, body, at FROM events WHERE seq > ? AND seq <= ? AND connection IN (${conns.map(() => "?").join(",")})${kinds.length ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : ""} ORDER BY seq`)
    .all(a.after, to, ...conns, ...kinds) as { seq: number; connection: string; resource: string; held: number; release: string; body: string; at: number }[];
  return { t, to, rows };
}

function page(a: PageArgs): PageOut {
  const { t, to, rows } = window(a);
  const out: Row[] = [];
  let bytes = 0, next = to;
  for (const r of rows) {
    if (!selects(a, r)) continue;
    if (out.length >= a.events || (out.length && bytes + r.body.length > a.bytes)) { next = r.seq - 1; break; }
    out.push({ seq: r.seq, connection: r.connection, at: r.at, held: r.held === 1, release: r.release, body: r.body });
    bytes += r.body.length;
  }
  const end = Math.min(a.through ?? t, t);
  return { rows: out, next: Math.max(next, a.after), more: next < end, tail: t, scanned: Math.max(0, next - a.after), matched_bytes: bytes };
}

/** How many of a reader's events wait past `after`, scanning at most `scan` rows; `scanned_to` says how far it looked. */
function waiting(a: PageArgs): { n: number; oldest: number | null; scanned_to: number } {
  const { to, rows } = window(a);
  let n = 0, oldest: number | null = null;
  for (const r of rows) if (selects(a, r)) { n++; oldest ??= r.at; }
  return { n, oldest, scanned_to: to };
}

/** One slice of retention: the oldest rows past it, at most PRUNE_ROWS, and the old finished ranges and dispatches. */
function prune(): number {
  const cut = now() - keepMs;
  const last = (db.prepare("SELECT max(seq) AS m FROM (SELECT seq, at FROM events ORDER BY seq LIMIT ?) WHERE at < ?").get(PRUNE_ROWS, cut) as { m: number | null }).m;
  if (!last) return 0;
  return tx(() => {
    const n = Number(db.prepare("DELETE FROM events WHERE seq <= ? AND at < ?").run(last, cut).changes);
    setMeta("pruned_through", Math.max(pruned(), last));
    db.prepare("DELETE FROM dispatches WHERE at < ? AND range IN (SELECT id FROM ranges WHERE state IN ('done', 'skipped'))").run(now() - RANGES_KEEP_MS);
    db.prepare("DELETE FROM ranges WHERE state IN ('done', 'skipped') AND at < ?").run(now() - RANGES_KEEP_MS);
    return n;
  });
}

const reader = (r: string) => db.prepare("SELECT * FROM readers WHERE reader = ?").get(r) as ReaderRow | undefined;
const range = (id: string) => db.prepare("SELECT * FROM ranges WHERE id = ?").get(id) as RangeRow | undefined;
const fields = (o: Record<string, unknown>, allowed: string[]) => Object.entries(o).filter(([k]) => allowed.includes(k));
const READER_FIELDS = ["sel", "acked", "at", "gap_at", "gap_why"], RANGE_FIELDS = ["from_seq", "to_seq", "acked", "served", "task", "tries", "state", "at", "why"];

const ops: Record<string, (a: any) => unknown> = {
  append: (a: { rows: AppendRow[] }) => append(a.rows),
  tail: () => ({ tail: tail(), pruned: pruned() }),
  page,
  waiting,
  prune: () => prune(),
  /** The connections that have ever delivered an event (the durable marker, unaffected by pruning). */
  deliveries: () => (db.prepare("SELECT connection FROM deliveries ORDER BY connection").all() as { connection: string }[]).map((r) => r.connection),
  "meta.get": (a: { k: string }) => meta(a.k),
  "meta.set": (a: { k: string; v: unknown }) => void setMeta(a.k, a.v),
  "reader.get": (a: { reader: string }) => reader(a.reader),
  "reader.list": () => db.prepare("SELECT * FROM readers ORDER BY reader").all(),
  /** Creates the row when it is missing (with `acked`), else sets the given fields; `skip` adds one skipped range. */
  "reader.put": (a: { reader: string; set: Partial<ReaderRow>; skip?: true }) => {
    if (!reader(a.reader)) db.prepare("INSERT INTO readers (reader, sel, acked, at) VALUES (?, ?, ?, ?)").run(a.reader, a.set.sel ?? null, a.set.acked ?? tail(), a.set.at ?? now());
    const f = fields(a.set, READER_FIELDS);
    if (f.length) db.prepare(`UPDATE readers SET ${f.map(([k]) => `${k} = ?`).join(", ")} WHERE reader = ?`).run(...f.map(([, v]) => v as never), a.reader);
    if (a.skip) db.prepare("UPDATE readers SET skipped = skipped + 1 WHERE reader = ?").run(a.reader);
    return reader(a.reader);
  },
  "reader.drop": (a: { reader: string }) => void db.prepare("DELETE FROM readers WHERE reader = ?").run(a.reader),
  "range.cut": (a: { id: string; reader: string; from: number; to: number; state?: string; task?: string }) => {
    db.prepare("INSERT INTO ranges (id, reader, from_seq, to_seq, acked, served, state, task, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(a.id, a.reader, a.from, a.to, a.from - 1, a.from - 1, a.state ?? "open", a.task ?? null, now());
    return range(a.id);
  },
  "range.get": (a: { id: string }) => range(a.id),
  "range.live": (a: { reader: string }) => db.prepare("SELECT * FROM ranges WHERE reader = ? AND state IN ('open', 'dispatching', 'fired')").get(a.reader),
  "range.byTask": (a: { task: string }) => db.prepare("SELECT * FROM ranges WHERE task = ? ORDER BY at DESC LIMIT 1").get(a.task),
  "range.list": (a: { state: string }) => db.prepare("SELECT * FROM ranges WHERE state = ?").all(a.state),
  "range.set": (a: { id: string; set: Partial<RangeRow> }) => {
    const f = fields(a.set, RANGE_FIELDS);
    if (f.length) db.prepare(`UPDATE ranges SET ${f.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...f.map(([, v]) => v as never), a.id);
    return range(a.id);
  },
  /** The run finished through `through`: the range and its reader's cursor move together. */
  "range.ack": (a: { id: string; through: number }) => tx(() => {
    const r = range(a.id)!;
    const through = Math.max(r.acked, Math.min(a.through, r.to_seq));
    db.prepare("UPDATE ranges SET acked = ? WHERE id = ?").run(through, a.id);
    db.prepare("UPDATE readers SET acked = max(acked, ?), at = ? WHERE reader = ?").run(through, now(), r.reader);
    return range(a.id);
  }),
  /** The range gives up: its reader's cursor moves past it, one skip counted, why kept. */
  "range.skip": (a: { id: string; why: string }) => tx(() => {
    const r = range(a.id)!;
    db.prepare("UPDATE ranges SET state = 'skipped', why = ?, at = ? WHERE id = ?").run(a.why, now(), a.id);
    db.prepare("UPDATE readers SET acked = max(acked, ?), skipped = skipped + 1, at = ? WHERE reader = ?").run(r.to_seq, now(), r.reader);
    return range(a.id);
  }),
  "dispatch.get": (a: { key: string }) => db.prepare("SELECT * FROM dispatches WHERE key = ?").get(a.key),
  "dispatch.last": (a: { range: string }) => db.prepare("SELECT * FROM dispatches WHERE range = ? ORDER BY attempt DESC LIMIT 1").get(a.range),
  "dispatch.put": (a: DispatchRow) => void db.prepare("INSERT INTO dispatches (key, range, attempt, state, issue, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET state = excluded.state, issue = excluded.issue, at = excluded.at").run(a.key, a.range, a.attempt, a.state, a.issue, a.at),
  /**
   * The one-shot cutover import (events-cutover.ts), in one transaction: legacy log rows with their seqs, where it was pruned to,
   * module readers' cursors, then each routine's undelivered legacy events appended after them under release `only:<reader>`
   * (its own range: no other reader sees them) with the reader just before them. A repeat of the import changes nothing.
   */
  import: (a: { rows: (AppendRow & { seq: number })[]; pruned: number; readers: { reader: string; acked: number }[]; ranges: { id: string; reader: string; rows: AppendRow[] }[] }) => tx(() => {
    if (meta("imported")) return;
    const ins = db.prepare("INSERT OR IGNORE INTO events (seq, connection, resource, id, object, kind, author, bot, held, release, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)");
    let top = a.pruned;
    for (const r of a.rows) { ins.run(r.seq, r.connection, r.resource, r.id, r.object, r.kind, r.author, r.bot ? 1 : 0, r.body, r.at); delivered.run(r.connection, r.at, r.at); if (r.seq > top) top = r.seq; }
    // New appends continue after the legacy seqs (a pruned tail with no rows left keeps its place too).
    if (top) {
      db.prepare("INSERT INTO sqlite_sequence (name, seq) SELECT 'events', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'events')").run(top);
      db.prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'events'").run(top);
    }
    setMeta("pruned_through", Math.max(pruned(), a.pruned));
    for (const r of a.readers) db.prepare("INSERT INTO readers (reader, sel, acked, at) VALUES (?, NULL, ?, ?) ON CONFLICT (reader) DO UPDATE SET acked = excluded.acked, sel = NULL").run(r.reader, r.acked, now());
    for (const g of a.ranges) {
      const seqs = g.rows.map((r) => { const res = insert.run(r.connection, r.resource, r.id, r.object, r.kind, r.author, r.bot ? 1 : 0, 0, `only:${g.reader}`, r.body, r.at); delivered.run(r.connection, r.at, r.at); return Number(res.lastInsertRowid); });
      if (!seqs.length) continue;
      const from = seqs[0]!, to = seqs[seqs.length - 1]!;
      db.prepare("INSERT INTO readers (reader, sel, acked, at) VALUES (?, NULL, ?, ?) ON CONFLICT (reader) DO UPDATE SET acked = excluded.acked, sel = NULL").run(g.reader, from - 1, now());
      db.prepare("INSERT INTO ranges (id, reader, from_seq, to_seq, acked, served, state, at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)").run(g.id, g.reader, from, to, from - 1, from - 1, now());
    }
    setMeta("imported", 1);
  }),
};

let last = 0;
const timer = setInterval(() => { try { prune(); } catch { /* the next tick tries again */ } }, pruneEveryMs);
parentPort!.on("message", (m: { id: number; op: string; args: unknown } | { close: true }) => {
  if ("close" in m) { clearInterval(timer); db.close(); parentPort!.postMessage({ closed: true }); return; }
  try {
    const fn = ops[m.op];
    if (!fn) throw new Error(`events store: no op ${m.op}`);
    const value = fn(m.args ?? {});
    parentPort!.postMessage({ id: m.id, ok: true, value });
    if (m.op === "append" || m.op === "import") { const t = tail(); if (t > last) { last = t; parentPort!.postMessage({ appended: t }); } }
  } catch (e) {
    parentPort!.postMessage({ id: m.id, ok: false, error: String((e as Error).message ?? e) });
  }
});
