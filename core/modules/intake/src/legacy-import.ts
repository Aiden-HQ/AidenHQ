// Intake's cutover import (phase 8 Task 7): the legacy intake.db's owner rules, settled objects and the items still waiting
// for judgment. Conversation markers are the core's (the cutover's markers step files them as Intake's filings), and each
// source's Day 0 is the sources kernel's owe, so neither is carried here. The batches, outbox and
// effects of the legacy kernel writer have no counterpart here (every write is a keyed effect of the subscriber now).
import { legacyImport, legacyTime, tally, type LegacyResult } from "@aidenhq/core-sdk";
import { asEv } from "./store.ts";

export const INTAKE_DB = "data/modules/intake/intake/intake.db";
const iso = (ms: unknown) => legacyTime(ms) ?? new Date(0).toISOString();
const NOT_LEARNED = "Intake no longer learns rules: the owner's ignore list is the only drop";

export default legacyImport("intake", async (run) => {
  const src = run.store(INTAKE_DB);
  const t = tally();
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  if (!src) return { counts: t.counts };
  // Each query's rows are read; each one is then carried (written, or already there) or skipped with why.
  const rows = (kind: string, sql: string) => {
    const out = src.rows(sql);
    t.read(kind, out.length);
    return out;
  };
  await run.db.tx(async (q) => {
    // Built-in and module rules are loaded from code and the modules; only the owner's are state. Learned rules, proposals and decisions are not carried.
    for (const r of rows("rules", "select origin, match, action, key, name, source, at from rules where origin in ('owner', 'learned') order by id")) {
      if (r.origin === "learned") {
        t.skipped("rules", NOT_LEARNED);
        continue;
      }
      await q.query("insert into rules (origin, match, action, key, name, source, at) values ($1, $2::jsonb, $3, $4, $5, $6, $7) on conflict (source) do nothing", [r.origin, r.match, r.action, r.key ?? null, r.name ?? null, r.source, iso(r.at)]);
      t.carried("rules");
    }
    for (const _ of rows("proposals", "select key from proposals")) t.skipped("proposals", NOT_LEARNED);
    for (const _ of rows("decisions", "select key from decisions")) t.skipped("decisions", NOT_LEARNED);
    for (const r of rows("processed", "select object, at from processed")) {
      await q.query("insert into processed (object, action, at) values ($1, 'imported', $2) on conflict (object) do nothing", [r.object, iso(r.at)]);
      t.carried("processed");
    }
    for (const r of rows("replies", "select id, conv, refs, at from replies")) {
      const ev = asEv(JSON.parse(String(r.refs)));
      if (!ev) {
        t.skipped("replies", "its message reference is not one the new store reads");
        continue;
      }
      await q.query("insert into replies (id, conv, ev, at) values ($1, $2, $3::jsonb, $4) on conflict (id) do nothing", [r.id, r.conv, JSON.stringify(ev), iso(r.at)]);
      t.carried("replies");
    }
    // Items still waiting for judgment stay queued and due: the dispatcher's next look asks for them with any new ones.
    for (const r of rows("pending", "select id, conv, refs, low, state, at from pending where state in ('queued', 'offered')")) {
      const ev = asEv(JSON.parse(String(r.refs)));
      if (ev) {
        const owner = ev.from_owner === true;
        await q.query("insert into items (id, conv, ev, low, owner, at, next_at) values ($1, $2, $3::jsonb, $4, $5, $6, now()) on conflict (id) do nothing", [r.id, r.conv, JSON.stringify(ev), r.low === 1, owner, iso(r.at)]);
        t.carried("pending");
      } else t.skipped("pending", "its message reference is not one the new store reads (reported as owed)");
      obligations.push({ legacyRef: String(r.id), key: `pending:${String(r.id)}`, state: `pending.${String(r.state)}`, file: INTAKE_DB });
    }
  });
  // A kernel write the legacy outbox still owed is reported, not replayed: the new core issues writes only as keyed effects of a delivery.
  for (const r of src.rows("select key from outbox")) obligations.push({ legacyRef: String(r.key), key: `outbox:${String(r.key)}`, state: "outbox", file: INTAKE_DB });
  const dropped = [
    { table: "batches", why: "offer bookkeeping: an offered item is queued again" },
    { table: "counts", why: "daily tallies the new store derives from its settled objects" },
    { table: "effects", why: "receipts of legacy kernel writes; the new subscriber keys its own effects" },
    { table: "meta", why: "the legacy event cursor is the core's reader position; Day 0 is the sources kernel's owe" },
    { table: "markers", why: "carried by the cutover's markers step as the core's conversation markers and Intake's filings" },
    { table: "outbox", why: "legacy kernel writes are reported as owed, not replayed" },
  ];
  return { counts: t.counts, obligations, dropped };
});
