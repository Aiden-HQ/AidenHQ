// The event log's own thread (events-db.ts starts it): the only code that opens data/kernel/events.db. It runs each typed
// command it is sent ({ id, op, args } -> { id, ok, value | error }) against the log, commits each append as one transaction,
// tells the kernel the newest seq after each commit ({ appended }), and prunes the 3-day retention a slice at a time. The main
// thread never sends SQL, so a burst of appends never blocks the gateway, the proxy or jobs.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { matches, type Selector } from "../sdk/src/selector.ts";
import { ensureColumns } from "./schema.ts";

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
export type ReaderRow = { reader: string; sel: string | null; acked: number; at: number; gap_at: number | null; gap_why: string | null; skipped: number; skipped_acked: number; read_at: number | null };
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
  CREATE TABLE IF NOT EXISTS readers (reader TEXT PRIMARY KEY, sel TEXT, acked INTEGER NOT NULL, at INTEGER NOT NULL, gap_at INTEGER, gap_why TEXT, skipped INTEGER NOT NULL DEFAULT 0, skipped_acked INTEGER NOT NULL DEFAULT 0, read_at INTEGER);
  CREATE TABLE IF NOT EXISTS ranges (id TEXT PRIMARY KEY, reader TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, acked INTEGER NOT NULL, served INTEGER NOT NULL, task TEXT, tries INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, at INTEGER NOT NULL, why TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS ranges_live ON ranges (reader) WHERE state IN ('open', 'dispatching', 'fired');
  CREATE INDEX IF NOT EXISTS ranges_task ON ranges (task);
  CREATE INDEX IF NOT EXISTS ranges_state ON ranges (state);
  CREATE TABLE IF NOT EXISTS dispatches (key TEXT PRIMARY KEY, range TEXT NOT NULL, attempt INTEGER NOT NULL, state TEXT NOT NULL, issue TEXT, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS dispatches_range ON dispatches (range);`);

// An existing readers table gains `read_at` (a table an earlier release created lacks it). The column is additive, so older code
// ignores it and a rollback keeps working. Three states in `read_at`:
//   NULL  — never read: a row this code created (at the tail, or on reset) whose page was never acknowledged. A retention pass over it
//           lost nothing, so it is silent.
//   > 0   — it acknowledged a page, as of that instant. A skipped range is not an acknowledgement (the events were never acknowledged;
//           the skip is counted in `skipped` and reported separately), so it does not stamp this column.
//   0     — unknown: a row the upgrade found. The old schema could not tell "created at the tail" from "read, then fell behind", and a
//           missing `ranges` row proves nothing for a module reader (a code service reads through `GET /v1/events/log`, cutting none).
//           A row is backfilled to a time only where a range it acknowledged is evidence of a read. Every other pre-upgrade row stays
//           unknown: its existing `gap` note is kept and reported (a real legacy gap is not lost), but no new retention gap is
//           recorded for it, so a false gap an earlier pass recorded clears with the 24-hour tidy instead of re-filing on every pass.
//           Rows this code creates after the upgrade get NULL (the INSERT names no `read_at`) and are silent.
if (ensureColumns(db, "readers", { read_at: "INTEGER" }).length) {
  db.exec(`UPDATE readers SET read_at = (SELECT max(at) FROM ranges WHERE ranges.reader = readers.reader AND state != 'skipped' AND acked >= from_seq)
    WHERE EXISTS (SELECT 1 FROM ranges WHERE ranges.reader = readers.reader AND state != 'skipped' AND acked >= from_seq)`);
  // Every remaining row predates read tracking and has no evidence of a read: unknown (0), not never-read.
  db.exec("UPDATE readers SET read_at = 0 WHERE read_at IS NULL");
}

// An existing readers table gains `skipped_acked`: the reader's skip count as of its last acknowledged page. `skipped` keeps every
// skip for audit; the Steward reports only the skips above this baseline, so an incident recovers when a later page is
// acknowledged. A row an earlier release wrote gains 0, so every skip it already counted still reports (as it did before).
ensureColumns(db, "readers", { skipped_acked: "INTEGER NOT NULL DEFAULT 0" });

const meta = (k: string) => (db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: unknown } | undefined)?.v;
const setMeta = (k: string, v: unknown) => db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v as never);
/** The newest seq ever given (AUTOINCREMENT's own counter: pruning never lowers it). */
const tail = () => Number((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined)?.seq ?? 0);
const pruned = () => Number(meta("pruned_through") ?? 0);
// Per-connection delivery evidence, kept since `seen_since`. A connection with no row is known never to have delivered only once
// that is older than the retention (3 days): before it, an event may have been pruned from the log without a record here.
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'seen'").get()) {
  db.exec("CREATE TABLE seen (connection TEXT PRIMARY KEY, at INTEGER NOT NULL); INSERT INTO seen SELECT connection, max(at) FROM events GROUP BY connection");
  setMeta("seen_since", now());
}
const RETENTION_MS = 3 * 24 * 60 * 60_000;
const tx = <T>(f: () => T): T => {
  db.exec("BEGIN IMMEDIATE");
  try { const out = f(); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; }
};

const insert = db.prepare("INSERT INTO events (connection, resource, id, object, kind, author, bot, held, release, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
const touch = db.prepare("INSERT INTO seen (connection, at) VALUES (?, ?) ON CONFLICT (connection) DO UPDATE SET at = max(at, excluded.at)");
const known = db.prepare("SELECT 1 FROM events WHERE connection = ? AND id = ? AND release = ?");
// A duplicate is looked up first: a conflicting insert would still spend a seq.
function append(rows: AppendRow[]): AppendResult[] {
  return tx(() => rows.map((r) => {
    if (known.get(r.connection, r.id, r.release)) return { duplicate: true as const };
    const seq = Number(insert.run(r.connection, r.resource, r.id, r.object, r.kind, r.author, r.bot ? 1 : 0, r.held ? 1 : 0, r.release, r.body, r.at).lastInsertRowid);
    touch.run(r.connection, r.at);
    return { seq };
  }));
}

/** Whether a row is the reader's: granted connection and resource, its selector, and the held rule. */
function selects(a: PageArgs, r: { connection: string; resource: string; held: number; release: string; body: string }): boolean {
  if (!a.code && r.held) return false;
  // A code reader got the held original already (flagged): a summons' hand-back of it is the routines' only.
  if (a.code && r.release === "reoffer") return false;
  // One release: history from sources built before the log carried only news (delete next release).
  if (r.release.startsWith("replay:")) return false;
  // A legacy batch PR A's cutover carried over is its routine's only (such rows leave with the 3-day retention).
  if (r.release.startsWith("only:") && r.release !== `only:${a.reader ?? ""}`) return false;
  const g = a.grants.find((x) => x.connection === r.connection);
  if (!g || (g.resources !== "*" && !g.resources.some((x) => x.toLowerCase() === r.resource.toLowerCase()))) return false;
  const e = { connection: r.connection, ...JSON.parse(r.body) };
  if (e.data?.backfill === true) return false;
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
const READER_FIELDS = ["sel", "acked", "at", "gap_at", "gap_why", "read_at"], RANGE_FIELDS = ["from_seq", "to_seq", "acked", "served", "task", "tries", "state", "at", "why"];

const ops: Record<string, (a: any) => unknown> = {
  append: (a: { rows: AppendRow[] }) => append(a.rows),
  tail: () => ({ tail: tail(), pruned: pruned() }),
  /**
   * When any of the connections last delivered an event, even one retention has since pruned. Else seen_since while "never" isn't yet
   * certain, and undefined (never delivered, certain) once tracking is older than the retention.
   */
  seen: (a: { connections: string[] }) => {
    const at = a.connections.length ? (db.prepare(`SELECT max(at) AS at FROM seen WHERE connection IN (${a.connections.map(() => "?").join(",")})`).get(...a.connections) as { at: number | null }).at : null;
    const since = Number(meta("seen_since"));
    return at ?? (now() - since < RETENTION_MS ? since : undefined);
  },
  page,
  waiting,
  prune: () => prune(),
  /**
   * Raises the events table's AUTOINCREMENT counter to at least `seq` (never lowers it). Activation uses it to continue the
   * legacy router's sequence space: a module's persisted cursor from before the log stays behind the tail, so its next read
   * gets the new events instead of silently passing them.
   */
  "seq.raise": (a: { seq: number }) => {
    const cur = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined;
    if (!cur) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('events', ?)").run(a.seq);
    else if (Number(cur.seq) < a.seq) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'events'").run(a.seq);
    return { tail: tail() };
  },
  "meta.get": (a: { k: string }) => meta(a.k),
  "meta.set": (a: { k: string; v: unknown }) => void setMeta(a.k, a.v),
  "reader.get": (a: { reader: string }) => reader(a.reader),
  "reader.list": () => db.prepare("SELECT * FROM readers ORDER BY reader").all(),
  /** Creates the row when it is missing (with `acked`), else sets the given fields; `skip` adds one skipped range. */
  "reader.put": (a: { reader: string; set: Partial<ReaderRow>; skip?: true }) => {
    const cur = reader(a.reader);
    if (!cur) db.prepare("INSERT INTO readers (reader, sel, acked, at) VALUES (?, ?, ?, ?)").run(a.reader, a.set.sel ?? null, a.set.acked ?? tail(), a.set.at ?? now());
    // A write that acknowledges a page also baselines `skipped_acked`: every skip up to this acknowledgement is behind the
    // reader, so only a later one is reported. Those are the writes that stamp `read_at` and the ones that move the cursor
    // (a selector or grants re-anchor, a retention reset, a past-tail reset): the reader resumed past the skips. A row created
    // here acknowledges nothing and keeps its 0.
    const acks = cur !== undefined && (a.set.read_at !== undefined || a.set.acked !== undefined);
    const f = fields(a.set, READER_FIELDS);
    const sets = [...f.map(([k]) => `${k} = ?`), ...(acks ? ["skipped_acked = skipped"] : [])];
    // as: the values are a reader's own fields, already narrowed to ReaderRow's types by the call's Partial<ReaderRow>
    if (sets.length) db.prepare(`UPDATE readers SET ${sets.join(", ")} WHERE reader = ?`).run(...f.map(([, v]) => v as never), a.reader);
    if (a.skip) db.prepare("UPDATE readers SET skipped = skipped + 1 WHERE reader = ?").run(a.reader);
    return reader(a.reader);
  },
  "reader.drop": (a: { reader: string }) => void db.prepare("DELETE FROM readers WHERE reader = ?").run(a.reader),
  /**
   * Drops every reader not in `keep` (one no config declares any more) with its ranges and dispatches, but not a range whose run is
   * still out (`fired`: the kernel's settings gate knows the run by it; the sweep ends it and the next tidy drops it). Clears the gaps recorded before `gapsBefore`. */
  "reader.tidy": (a: { keep: string[]; gapsBefore: number }) => tx(() => {
    const keep = JSON.stringify(a.keep), gone = "SELECT value FROM json_each(?)";
    const stale = db.prepare(`SELECT reader FROM readers WHERE reader NOT IN (${gone})`).all(keep).map((r) => (r as { reader: string }).reader);
    db.prepare(`DELETE FROM dispatches WHERE range IN (SELECT id FROM ranges WHERE reader NOT IN (${gone}) AND state != 'fired')`).run(keep);
    db.prepare(`DELETE FROM ranges WHERE reader NOT IN (${gone}) AND state != 'fired'`).run(keep);
    db.prepare(`DELETE FROM readers WHERE reader NOT IN (${gone})`).run(keep);
    db.prepare("UPDATE readers SET gap_at = NULL, gap_why = NULL WHERE gap_at < ?").run(a.gapsBefore);
    return stale;
  }),
  "range.cut": (a: { id: string; reader: string; from: number; to: number; state?: string; task?: string }) => {
    db.prepare("INSERT INTO ranges (id, reader, from_seq, to_seq, acked, served, state, task, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(a.id, a.reader, a.from, a.to, a.from - 1, a.from - 1, a.state ?? "open", a.task ?? null, now());
    return range(a.id);
  },
  "range.get": (a: { id: string }) => range(a.id),
  "range.live": (a: { reader: string }) => db.prepare("SELECT * FROM ranges WHERE reader = ? AND state IN ('open', 'dispatching', 'fired')").get(a.reader),
  /**
   * Dispatch's claim, made atomically: the range moves to `dispatching` only while it is still dispatchable (`open`, or
   * `dispatching` for an ambiguous run's retry). A range a scheduled run bound to `fired` meanwhile (or one done or skipped)
   * changes nothing and is returned as it is; null when there is no such row.
   */
  "range.claim": (a: { id: string }) => tx(() => {
    const changed = Number(db.prepare("UPDATE ranges SET state = 'dispatching', at = ? WHERE id = ? AND state IN ('open', 'dispatching')").run(now(), a.id).changes);
    return changed ? range(a.id) : null;
  }),
  /**
   * Dispatch's final transition, made atomically: the range takes `set` only while it is still `dispatching` (one the dispatch
   * itself claimed). A range a scheduled run bound to `fired` meanwhile keeps that binding and its task; the row is returned as
   * it is. Null when there is no such row.
   */
  "range.settle": (a: { id: string; set: Partial<RangeRow> }) => tx(() => {
    const f = fields(a.set, RANGE_FIELDS).filter(([k]) => k !== "from_seq" && k !== "to_seq");
    const state = db.prepare("SELECT state FROM ranges WHERE id = ?").get(a.id) as { state: string } | undefined;
    if (!state) return null;
    if (state.state === "dispatching" && f.length) db.prepare(`UPDATE ranges SET ${f.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ? AND state = 'dispatching'`).run(...f.map(([, v]) => v as never), a.id);
    return range(a.id);
  }),
  /**
   * A skipped range's replay, made atomically: it reopens only while the reader has no live range, so a wake cutting a new range
   * meanwhile cannot leave two (the unique live index refuses a second one, and a second INSERT OR a reopen would race). The row
   * comes back as it is when the reader is busy, and null when the row is gone or no longer skipped.
   */
  "range.reopen": (a: { id: string; tries: number }) => tx(() => {
    const r = range(a.id);
    if (!r || r.state !== "skipped") return null;
    if (db.prepare("SELECT 1 FROM ranges WHERE reader = ? AND state IN ('open', 'dispatching', 'fired')").get(r.reader)) return r;
    db.prepare("UPDATE ranges SET state = 'open', task = NULL, tries = ?, at = ? WHERE id = ? AND state = 'skipped'").run(a.tries, now(), a.id);
    return range(a.id);
  }),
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
    const through = Math.max(r.acked, Math.min(a.through, r.to_seq)), t = now();
    db.prepare("UPDATE ranges SET acked = ? WHERE id = ?").run(through, a.id);
    db.prepare("UPDATE readers SET acked = max(acked, ?), at = ?, read_at = ?, skipped_acked = skipped WHERE reader = ?").run(through, t, t, r.reader);
    return range(a.id);
  }),
  /** The range gives up: its reader's cursor moves past it, one skip counted, why kept. Nothing was acknowledged, so `read_at` is untouched. */
  "range.skip": (a: { id: string; why: string }) => tx(() => {
    const r = range(a.id)!, t = now();
    db.prepare("UPDATE ranges SET state = 'skipped', why = ?, at = ? WHERE id = ?").run(a.why, t, a.id);
    db.prepare("UPDATE readers SET acked = max(acked, ?), skipped = skipped + 1, at = ? WHERE reader = ?").run(r.to_seq, t, r.reader);
    return range(a.id);
  }),
  "dispatch.get": (a: { key: string }) => db.prepare("SELECT * FROM dispatches WHERE key = ?").get(a.key),
  "dispatch.last": (a: { range: string }) => db.prepare("SELECT * FROM dispatches WHERE range = ? ORDER BY attempt DESC LIMIT 1").get(a.range),
  "dispatch.put": (a: DispatchRow) => void db.prepare("INSERT INTO dispatches (key, range, attempt, state, issue, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET state = excluded.state, issue = excluded.issue, at = excluded.at").run(a.key, a.range, a.attempt, a.state, a.issue, a.at),
};

let last = 0;
const timer = setInterval(() => { try { prune(); } catch { /* ignore: the next tick tries again */ } }, pruneEveryMs);
parentPort!.on("message", (m: { id: number; op: string; args: unknown } | { close: true }) => {
  if ("close" in m) { clearInterval(timer); db.close(); parentPort!.postMessage({ closed: true }); return; }
  try {
    const fn = ops[m.op];
    if (!fn) throw new Error(`events store: no op ${m.op}`);
    const value = fn(m.args ?? {});
    parentPort!.postMessage({ id: m.id, ok: true, value });
    if (m.op === "append") { const t = tail(); if (t > last) { last = t; parentPort!.postMessage({ appended: t }); } }
  } catch (e) {
    parentPort!.postMessage({ id: m.id, ok: false, error: String((e as Error).message ?? e) });
  }
});
