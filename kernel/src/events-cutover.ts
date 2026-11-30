// The one-shot move from the legacy event router (kernel.db `event_queue`, `event_batches`, `event_log`, `event_log_pruned`,
// `event_readers`) to the event log (events.ts). Deleted in the follow-up PR, which refuses to start over the legacy tables.
// main.ts calls it every 10 s once the previous kernel has exited, until it answers "active"; meanwhile ingest answers 503 and
// sources keep their items. Order:
// 1. Quiesce: wait until every legacy batch fired into a task has that task ended (a definitive read). After HUNG_MS a run still
//    going is cancelled through Paperclip. Each run still open when first seen has its batch delivered again as its routine's
//    next range, once (after the restart it can't read its batch any more).
// 2. Import, once, into events.db: the log's rows with their seqs, where it was pruned to, each module reader's cursor, and each
//    routine's undelivered batches as its first range: appended after them under release `only:<reader>`, so no other reader
//    sees them (and they are still served through the reader's current grants, scope and selector, page by page).
// 3. Activate when grants.json says the new contract (`events_contract: 2`, written by the new setup): drop the legacy tables,
//    then start ingest and wakes. grants.json counts only once every routine_events entry has the new shape (`selector`).
import type { DatabaseSync } from "node:sqlite";
import type { EventsDb } from "./events-db.ts";
import type { Events, GrantsTable } from "./events.ts";

type Log = (msg: string, f?: Record<string, unknown>) => void;
export const HUNG_MS = 30 * 60_000;
const LEGACY = ["event_queue", "event_batches", "event_log", "event_log_pruned", "event_readers"];

export async function cutover(o: {
  kernelDb: DatabaseSync; store: EventsDb; events: Events; grants: () => GrantsTable;
  /** A task's status; undefined when gone. Throws when it can't be read now. */
  issue: (id: string) => Promise<{ status: string } | undefined>;
  /** Cancels a hung legacy run's task through Paperclip (as the owner). Throws when it didn't. */
  cancel: (id: string, body: string) => Promise<void>;
  now?: () => number; log?: Log;
}): Promise<"active" | "waiting"> {
  const { kernelDb: db, store } = o, now = o.now ?? Date.now, log = o.log ?? (() => {});
  if (o.events.active()) return "active";
  const has = (t: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
  if (has("event_batches")) {
    // 1. Quiesce.
    const fired = db.prepare("SELECT id, routine, task FROM event_batches WHERE state = 'fired' AND task IS NOT NULL").all() as { id: string; routine: string; task: string }[];
    const running: typeof fired = [];
    for (const b of fired) {
      let st: { status: string } | undefined;
      try { st = await o.issue(b.task); } catch { running.push(b); continue; }
      if (st && !["done", "cancelled"].includes(st.status)) running.push(b);
    }
    // Every legacy run still open when the cutover first saw it is delivered again once it ends: after the restart it can no
    // longer read its batch (the batch route is gone), so it may have ended without it. Kept in events.db across passes.
    const ended = new Set<string>(JSON.parse(String(await store.call("meta.get", { k: "cutover_replay" }) ?? "[]")) as string[]);
    if (running.some((b) => !ended.has(b.id))) { for (const b of running) ended.add(b.id); await store.call("meta.set", { k: "cutover_replay", v: JSON.stringify([...ended]) }); }
    if (running.length) {
      const since = Number(await store.call("meta.get", { k: "cutover_since" }) ?? 0) || now();
      await store.call("meta.set", { k: "cutover_since", v: since });
      if (now() - since < HUNG_MS) {
        log("events: cutover waits for legacy routine runs to finish", { running: running.length, tasks: running.slice(0, 5).map((b) => b.task) });
        return "waiting";
      }
      // Past the wait: each hung run is cancelled and its batch becomes its routine's next range (delivered again, once).
      for (const b of running) {
        try { await o.cancel(b.task, "Cancelled by the kernel's move to the event log: this run's events are delivered again to the routine's next run."); } catch (e) {
          log("events: cutover couldn't cancel a hung legacy run; tried again", { task: b.task, err: String((e as Error).message).slice(0, 200) });
          return "waiting";
        }
        log("events: cutover cancelled a hung legacy run; its events go to the routine's next run", { task: b.task, batch: b.id });
      }
    }
    // 2. Import.
    // The routine's compiled key (both grants shapes carry it).
    const sub = (routine: string) => o.grants().routine_events?.[routine] as { key?: string } | undefined;
    const rows = has("event_log") ? db.prepare("SELECT seq, connection, resource, id, kind, body, at FROM event_log ORDER BY seq").all() as { seq: number; connection: string; resource: string; id: string; kind: string; body: string; at: number }[] : [];
    const pruned = has("event_log_pruned") ? Number((db.prepare("SELECT max(through) AS m FROM event_log_pruned").get() as { m: number | null }).m ?? 0) : 0;
    const readers = has("event_readers") ? (db.prepare("SELECT module, connection, after FROM event_readers").all() as { module: string; connection: string; after: number }[]).map((r) => ({ reader: `module:${r.module}:${r.connection}`, acked: r.after })) : [];
    const pending = db.prepare("SELECT id, routine, sub FROM event_batches WHERE state IN ('open', 'sealed', 'firing') OR (state = 'fired' AND id IN (SELECT value FROM json_each(?)))").all(JSON.stringify([...ended])) as { id: string; routine: string; sub: string }[];
    const byReader = new Map<string, { id: string; events: Record<string, unknown>[] }>();
    for (const b of pending) {
      // The connection the batch was accepted under (its `sub`: [key, agent, connection, resource, filter]); the reader's current
      // grants and selector decide whether it is still delivered.
      const k = sub(b.routine)?.key, connection = String((JSON.parse(b.sub || "[]") as unknown[])[2] ?? "");
      const events = (db.prepare("SELECT body FROM event_queue WHERE batch = ? AND body IS NOT NULL ORDER BY seq").all(b.id) as { body: string }[]).map((q) => ({ connection, ...JSON.parse(q.body) }));
      if (!k) { log("events: cutover dropped a legacy batch: its routine is gone", { batch: b.id, count: events.length }); continue; }
      if (!events.length) continue;
      const r = byReader.get(`routine:${k}`) ?? { id: b.id, events: [] };
      r.events.push(...events);
      byReader.set(`routine:${k}`, r);
    }
    await store.call("import", {
      rows: rows.map((r) => {
        const body = JSON.parse(r.body) as { author?: string; bot?: boolean; object?: string };
        return { seq: r.seq, connection: r.connection, resource: r.resource, id: r.id, object: body.object ?? r.id, kind: r.kind, author: body.author ?? null, bot: body.bot === true, held: false, release: "", body: r.body, at: r.at };
      }),
      pruned, readers,
      ranges: [...byReader].map(([reader, r]) => ({
        id: r.id, reader,
        rows: r.events.map(({ connection, ...e }) => ({ connection: String(connection), resource: String(e.resource), id: String(e.id), object: String(e.object ?? e.id), kind: String(e.kind), author: typeof e.author === "string" ? e.author : null, bot: e.bot === true, held: false, release: "", body: JSON.stringify(e), at: now() })),
      })),
    });
    log("events: cutover imported the legacy log", { rows: rows.length, pruned, readers: readers.length, ranges: byReader.size });
  }
  // 3. Activate.
  const g = o.grants();
  if (g.events_contract !== 2 || Object.values(g.routine_events ?? {}).some((s) => !s.selector)) { log("events: cutover waits for the new setup (grants.json events_contract 2, every routine with a selector)"); return "waiting"; }
  db.exec("BEGIN IMMEDIATE");
  try { for (const t of LEGACY) db.exec(`DROP TABLE IF EXISTS ${t}`); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  await o.events.activate();
  log("events: the event log is active");
  return "active";
}
