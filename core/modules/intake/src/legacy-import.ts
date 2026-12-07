// Intake's cutover import (phase 8 Task 7): the legacy intake.db's rules, learning state, settled objects, the day-0 clock
// of each source and the items still waiting for judgment. Markers are the core's (task_markers); the batches, outbox and
// effects of the legacy kernel writer have no counterpart here (every write is a keyed effect of the subscriber now).
import { legacyImport, legacyTime, type LegacyResult } from "@aidenhq/core-sdk";
import { asEv } from "./store.ts";

export const INTAKE_DB = "data/modules/intake/intake/intake.db";
const iso = (ms: unknown) => legacyTime(ms) ?? new Date(0).toISOString();
const PROPOSAL = { filed: "proposed", active: "active", dropped: "dropped" } as const;

export default legacyImport("intake", async (run) => {
  const src = run.store(INTAKE_DB);
  const counts: Record<string, number> = {};
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  if (!src) return { counts };
  const n = (table: string, k = 1) => void (counts[table] = (counts[table] ?? 0) + k);
  await run.db.tx(async (q) => {
    for (const r of src.rows("select origin, match, action, key, name, source, at from rules")) {
      const { rowCount } = await q.query(
        "insert into rules (origin, match, action, key, name, source, at) values ($1, $2::jsonb, $3, $4, $5, $6, $7) on conflict (source) do nothing",
        [r.origin === "owner" ? "owner" : "learned", String(r.match), r.action, r.key ?? null, r.name ?? null, r.source, iso(r.at)],
      );
      n("rules", rowCount);
    }
    for (const r of src.rows("select key, state, after from proposals")) {
      const state = PROPOSAL[String(r.state) as keyof typeof PROPOSAL];
      if (!state) continue;
      n("proposals", (await q.query("insert into proposals (key, state, after) values ($1, $2, $3) on conflict (key) do nothing", [r.key, state, iso(r.after)])).rowCount);
    }
    for (const r of src.rows("select item, key, outcome, at from decisions"))
      n("decisions", (await q.query("insert into decisions (item, key, outcome, at) values ($1, $2, $3, $4) on conflict do nothing", [r.item, r.key, r.outcome, iso(r.at)])).rowCount);
    for (const r of src.rows("select object, at from processed"))
      n("processed", (await q.query("insert into processed (object, action, at) values ($1, 'imported', $2) on conflict (object) do nothing", [r.object, iso(r.at)])).rowCount);
    for (const r of src.rows("select id, conv, refs, at from replies")) {
      const ev = asEv(JSON.parse(String(r.refs)));
      if (ev) n("replies", (await q.query("insert into replies (id, conv, ev, at) values ($1, $2, $3::jsonb, $4) on conflict (id) do nothing", [r.id, r.conv, JSON.stringify(ev), iso(r.at)])).rowCount);
    }
    // Each source's day 0 (`day0:<connection>` in meta): a source whose day 0 ran must not run it again.
    for (const r of src.rows("select k, v from meta where k like 'day0:%' and k <> 'day0:init'")) {
      const s = JSON.parse(String(r.v)) as { first: number; woke?: number; done?: number };
      n("day0", (await q.query("insert into day0 (connection, first, asked, done) values ($1, $2, $3, $4) on conflict (connection) do nothing", [String(r.k).slice(5), iso(s.first), iso(s.woke ?? s.first), s.done ? iso(s.done) : null])).rowCount);
    }
    // Items still waiting for judgment stay queued, so the next batch offers them.
    for (const r of src.rows("select id, conv, refs, low, state, at from pending where state in ('queued', 'offered')")) {
      const ev = asEv(JSON.parse(String(r.refs)));
      if (ev) n("pending", (await q.query("insert into items (id, conv, ev, low, at) values ($1, $2, $3::jsonb, $4, $5) on conflict (id) do nothing", [r.id, r.conv, JSON.stringify(ev), r.low === 1, iso(r.at)])).rowCount);
      obligations.push({ legacyRef: String(r.id), key: `pending:${String(r.id)}`, state: `pending.${String(r.state)}`, file: INTAKE_DB });
    }
  });
  // A kernel write the legacy outbox still owed is reported, not replayed: the new core issues writes only as keyed effects of a delivery.
  for (const r of src.rows("select key from outbox")) obligations.push({ legacyRef: String(r.key), key: `outbox:${String(r.key)}`, state: "outbox", file: INTAKE_DB });
  const dropped = [
    { table: "batches", why: "offer bookkeeping: an offered item is queued again" },
    { table: "counts", why: "daily tallies the new store derives from its settled objects" },
    { table: "effects", why: "receipts of legacy kernel writes; the new subscriber keys its own effects" },
    { table: "meta", why: "the legacy event cursor is the core's reader position; day 0 is carried" },
    { table: "outbox", why: "legacy kernel writes are reported as owed, not replayed" },
  ];
  return { counts, obligations, dropped };
});
