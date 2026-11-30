// Intake's own store (SQLite, data/modules/intake/intake.db): what the service decided and what it still owes the kernel.
//   rules      one ordered list of small records (owner, module, learned, builtin), each with its hit count
//   markers    conversation -> the task that tracks it (today's task markers: gmail:<thread>, slack:<channel>:<thread>, ...)
//   pending    the judgment queue: one row per item the rules left to the agent, queued -> offered -> decided | digested
//   batches    each offered batch: when it was announced, and the log seq of its wake event
//   decisions  the agent's outcomes per narrow key (a sender or a channel, with its connection), for learned rules
//   effects    the stable keys of kernel writes already done (a retry after a lost answer is a no-op)
//   processed  every object settled (a replayed item is settled only once)
//   outbox     kernel writes owed (file, comment, close, notify, event), drained in order, each under its effect key
//   proposals  learned-rule proposals per key (filed, active, or dropped until the next 20 decisions)
//   counts     settled items per UTC day and outcome (the page's numbers)
//   meta       the log cursor, the facts cursor, the holder task, the look-back runs
// Times are epoch ms (UTC instants).
import { DatabaseSync } from "node:sqlite";

export type Match = {
  connection?: string; resource?: string[] | "*"; kind?: string[]; author?: string[]; label?: string[]; contains?: string[];
  bot?: boolean; data?: Record<string, string | number | boolean | null>; held?: true;
  /** Data keys that must be set (truthy): a source's flag whose value is a reason, such as Gmail's `automated`. */
  present?: string[];
};
export type Origin = "owner" | "module" | "learned" | "builtin";
/** `name`: who or what a sender or channel rule covers, in words people read (a display name), when known. */
export type Rule = { id: number; origin: Origin; match: Match; action: string; key: string | null; name: string | null; source: string; hits: number; at: number };
export type Marker = { conv: string; task: string; at: number; key: string | null; author: string | null; open: number; account?: string | null; name?: string | null };
export type Pending = { id: string; conv: string; refs: string; bytes: number; low: number; state: "queued" | "offered" | "decided" | "digested"; batch: string | null; at: number };
export type Op = { key: string; op: "file" | "comment" | "close" | "notify" | "event" | "unlabel"; body: string; at: number; tries: number };

/** The order rules settle in after the signals: owner first, then module, then learned, then builtin. */
const ORDER = "CASE origin WHEN 'owner' THEN 0 WHEN 'module' THEN 1 WHEN 'learned' THEN 2 ELSE 3 END";

export function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY, origin TEXT NOT NULL, match TEXT NOT NULL, action TEXT NOT NULL, key TEXT, name TEXT, source TEXT NOT NULL UNIQUE, hits INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS markers (conv TEXT PRIMARY KEY, task TEXT NOT NULL, at INTEGER NOT NULL, key TEXT, author TEXT, open INTEGER NOT NULL DEFAULT 1);
    CREATE INDEX IF NOT EXISTS markers_task ON markers (task);
    CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, conv TEXT NOT NULL, refs TEXT NOT NULL, bytes INTEGER NOT NULL, low INTEGER NOT NULL, state TEXT NOT NULL, batch TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS pending_state ON pending (state, at);
    CREATE INDEX IF NOT EXISTS pending_batch ON pending (batch);
    CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, at INTEGER NOT NULL, announced INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0, seq INTEGER);
    CREATE TABLE IF NOT EXISTS decisions (key TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL, item TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS decisions_key ON decisions (key, at);
    CREATE TABLE IF NOT EXISTS effects (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS processed (object TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox (key TEXT PRIMARY KEY, op TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS proposals (key TEXT PRIMARY KEY, state TEXT NOT NULL, record TEXT, after INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS counts (day TEXT NOT NULL, what TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, what));
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  // The mailbox a Gmail conversation is in (its events' resource), so its task's close clears the label there.
  // The name a person reads for its key (the sender's, the channel's), so a correction's rule never shows an id.
  for (const c of ["account", "name"]) if (!(db.prepare("PRAGMA table_info(markers)").all() as { name: string }[]).some((x) => x.name === c)) db.exec(`ALTER TABLE markers ADD COLUMN ${c} TEXT`);
  const q = (sql: string) => db.prepare(sql);
  let depth = 0;
  const store = {
    db,
    /** One transaction (nested calls join the outer one). */
    tx<T>(fn: () => T): T {
      if (depth++) { try { return fn(); } finally { depth--; } }
      db.exec("BEGIN IMMEDIATE");
      try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { depth--; }
    },
    get: (k: string): string | undefined => (q("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)?.v,
    set: (k: string, v: string) => void q("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v),

    rules: (): Rule[] => (q(`SELECT * FROM rules ORDER BY ${ORDER}, id`).all() as any[]).map((r) => ({ ...r, match: JSON.parse(r.match) })),
    /** Adds or keeps a rule by its source (a fact seq, a module's entry, a builtin's name); the hit count stays. */
    putRule(r: { origin: Origin; match: Match; action: string; key?: string | null; name?: string | null; source: string }, at: number): number {
      q("INSERT INTO rules (origin, match, action, key, name, source, at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source) DO UPDATE SET match = excluded.match, action = excluded.action, key = excluded.key, name = COALESCE(excluded.name, rules.name)")
        .run(r.origin, JSON.stringify(r.match), r.action, r.key ?? null, r.name ?? null, r.source, at);
      return (q("SELECT id FROM rules WHERE source = ?").get(r.source) as { id: number }).id;
    },
    dropRule: (id: number) => Number(q("DELETE FROM rules WHERE id = ?").run(id).changes) > 0,
    /** Keeps exactly `sources` of one origin (the module and builtin rules, restated at start). */
    keepRules(origin: Origin, sources: string[]) {
      for (const r of q("SELECT id, source FROM rules WHERE origin = ?").all(origin) as { id: number; source: string }[]) if (!sources.includes(r.source)) store.dropRule(r.id);
    },
    hit: (id: number) => void q("UPDATE rules SET hits = hits + 1 WHERE id = ?").run(id),

    marker: (conv: string): Marker | undefined => q("SELECT * FROM markers WHERE conv = ?").get(conv) as Marker | undefined,
    markersOf: (task: string): Marker[] => q("SELECT * FROM markers WHERE task = ?").all(task) as Marker[],
    /** The conversation's task. The same task again (a note decided on it) keeps who asked and when it was filed. */
    putMarker: (m: { conv: string; task: string; key?: string | null; author?: string | null; account?: string | null; name?: string | null }, at: number) =>
      void q("INSERT INTO markers (conv, task, at, key, author, open, account, name) VALUES (?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (conv) DO UPDATE SET task = excluded.task, at = CASE WHEN markers.task = excluded.task THEN markers.at ELSE excluded.at END, key = CASE WHEN markers.task = excluded.task THEN COALESCE(markers.key, excluded.key) ELSE excluded.key END, author = CASE WHEN markers.task = excluded.task THEN COALESCE(markers.author, excluded.author) ELSE excluded.author END, account = COALESCE(excluded.account, markers.account), name = CASE WHEN markers.task = excluded.task THEN COALESCE(markers.name, excluded.name) ELSE excluded.name END, open = 1")
        .run(m.conv, m.task, at, m.key ?? null, m.author ?? null, m.account ?? null, m.name ?? null),
    closeTask: (task: string) => void q("UPDATE markers SET open = 0 WHERE task = ?").run(task),

    enqueue(op: Op["op"], key: string, body: unknown, at: number) {
      if (q("SELECT 1 FROM effects WHERE key = ?").get(key)) return;
      q("INSERT OR IGNORE INTO outbox (key, op, body, at) VALUES (?, ?, ?, ?)").run(key, op, JSON.stringify(body), at);
    },
    // Wake events first, then the least-retried: a write the kernel keeps refusing for now never holds the others back.
    outbox: (limit = 200): Op[] => q("SELECT * FROM outbox ORDER BY op = 'event' DESC, tries, at, rowid LIMIT ?").all(limit) as Op[],
    /** An owed write is done: its effect key is kept, so the same write is never owed again. */
    done(key: string, at: number) { store.tx(() => { q("DELETE FROM outbox WHERE key = ?").run(key); q("INSERT OR IGNORE INTO effects (key, at) VALUES (?, ?)").run(key, at); }); },
    failed: (key: string) => void q("UPDATE outbox SET tries = tries + 1 WHERE key = ?").run(key),
    discard: (key: string) => void q("DELETE FROM outbox WHERE key = ?").run(key),

    processed: (object: string) => Boolean(q("SELECT 1 FROM processed WHERE object = ?").get(object)),
    markProcessed: (object: string, at: number) => void q("INSERT OR IGNORE INTO processed (object, at) VALUES (?, ?)").run(object, at),

    count(what: string, at: number, n = 1) {
      q("INSERT INTO counts (day, what, n) VALUES (?, ?, ?) ON CONFLICT (day, what) DO UPDATE SET n = n + excluded.n").run(new Date(at).toISOString().slice(0, 10), what, n);
    },
    counts: (day: string): Record<string, number> => Object.fromEntries((q("SELECT what, n FROM counts WHERE day = ?").all(day) as { what: string; n: number }[]).map((r) => [r.what, r.n])),

    /** Forgets what no longer matters: processed objects and decided items past 14 days, effects past 30. */
    prune(now: number) {
      store.tx(() => {
        q("DELETE FROM processed WHERE at < ?").run(now - 14 * 864e5);
        q("DELETE FROM pending WHERE state IN ('decided', 'digested') AND at < ?").run(now - 14 * 864e5);
        q("DELETE FROM decisions WHERE at < ?").run(now - 15 * 864e5);
        q("DELETE FROM effects WHERE at < ?").run(now - 30 * 864e5);
        q("DELETE FROM batches WHERE id NOT IN (SELECT DISTINCT batch FROM pending WHERE batch IS NOT NULL)").run();
      });
    },
  };
  return store;
}
export type Store = ReturnType<typeof openStore>;
