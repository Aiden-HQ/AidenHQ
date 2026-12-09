// Intake's cutover import (phase 8 Task 7): the legacy intake.db's owner and learned rules, learning state, settled objects,
// conversation markers, the day-0 clock of each source and the items still waiting for judgment. The batches, outbox and
// effects of the legacy kernel writer have no counterpart here (every write is a keyed effect of the subscriber now).
import { legacyImport, legacyTime, tally, z, type LegacyResult } from "@aidenhq/core-sdk";
import { asEv } from "./store.ts";
import { AGENT, JUDGE, ROUTINE } from "./subscriber.ts";

export const INTAKE_DB = "data/modules/intake/intake/intake.db";
const iso = (ms: unknown) => legacyTime(ms) ?? new Date(0).toISOString();
const Day0 = z.object({ first: z.number(), woke: z.number().optional(), done: z.number().optional() });
// Legacy called a filed proposal `filed`.
const PROPOSAL: Record<string, "proposed" | "active" | "dropped"> = { filed: "proposed", active: "active", dropped: "dropped" };

export default legacyImport("intake", async (run) => {
  const src = run.store(INTAKE_DB);
  const t = tally();
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  let queued = false;
  if (!src) return { counts: t.counts };
  // Each query's rows are read; each one is then carried (written, or already there) or skipped with why.
  const rows = (kind: string, sql: string) => {
    const out = src.rows(sql);
    t.read(kind, out.length);
    return out;
  };
  // Intake learns channels and chats, never a person: a sender's learned rule, proposal and decisions are not carried (an owner's rule on one is).
  const person = (key: unknown) => String(key ?? "").split("|")[1] === "author";
  await run.db.tx(async (q) => {
    // Built-in and module rules are loaded from code and the modules; only the owner's and the learned ones are state.
    for (const r of rows("rules", "select origin, match, action, key, name, source, at from rules where origin in ('owner', 'learned') order by id")) {
      if (r.origin === "learned" && (person(r.key) || String(r.match).includes('"author"'))) {
        t.skipped("rules", "Intake no longer learns a rule on a person");
        continue;
      }
      await q.query("insert into rules (origin, match, action, key, name, source, at) values ($1, $2::jsonb, $3, $4, $5, $6, $7) on conflict (source) do nothing", [r.origin, r.match, r.action, r.key ?? null, r.name ?? null, r.source, iso(r.at)]);
      t.carried("rules");
    }
    // A filed proposal's age is its filing time (`at`); a dropped one waits from `after`.
    for (const r of rows("proposals", "select key, state, after, at from proposals")) {
      const state = PROPOSAL[String(r.state)];
      if (person(r.key)) {
        t.skipped("proposals", "Intake no longer learns a rule on a person");
        continue;
      }
      if (!state) {
        t.skipped("proposals", `state ${String(r.state)} has no counterpart`);
        continue;
      }
      await q.query("insert into proposals (key, state, after) values ($1, $2, $3) on conflict (key) do nothing", [r.key, state, iso(state === "proposed" ? r.at : r.after)]);
      t.carried("proposals");
    }
    for (const r of rows("decisions", "select item, key, outcome, at from decisions")) {
      if (person(r.key)) {
        t.skipped("decisions", "Intake no longer learns a rule on a person");
        continue;
      }
      await q.query("insert into decisions (item, key, outcome, at) values ($1, $2, $3, $4) on conflict do nothing", [r.item, r.key, r.outcome, iso(r.at)]);
      t.carried("decisions");
    }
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
    // A conversation's task, by the task's number (Intake's readers key by it) with the number's task id for notes.
    for (const r of rows("markers", "select conv, task, key, author, account, name, open, at from markers")) {
      const number = run.idmap.numbers[String(r.task)];
      const id = run.idmap.tasks[String(r.task)];
      if (!number || !id) {
        t.skipped("markers", "task not carried");
        continue;
      }
      await q.query("insert into tasks (number, id) values ($1, $2) on conflict (number) do nothing", [number, id]);
      await q.query("insert into markers (conv, task, key, author, account, name, open, at) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (conv) do nothing", [r.conv, number, r.key ?? null, r.author ?? null, r.account ?? null, r.name ?? null, r.open === 1, iso(r.at)]);
      t.carried("markers");
    }
    // Each source's day 0 (`day0:<connection>` in meta): a source whose day 0 ran must not run it again.
    for (const r of rows("day0", "select k, v from meta where k like 'day0:%' and k <> 'day0:init'")) {
      const s = Day0.parse(JSON.parse(String(r.v)));
      await q.query("insert into day0 (connection, first, asked, done) values ($1, $2, $3, $4) on conflict (connection) do nothing", [String(r.k).slice(5), iso(s.first), iso(s.woke ?? s.first), s.done ? iso(s.done) : null]);
      t.carried("day0");
    }
    // Items still waiting for judgment stay queued: the next judgment run offers them with any new ones.
    for (const r of rows("pending", "select id, conv, refs, low, state, at from pending where state in ('queued', 'offered')")) {
      const ev = asEv(JSON.parse(String(r.refs)));
      if (ev) {
        const owner = ev.from_owner === true;
        queued = true;
        await q.query("insert into items (id, conv, ev, low, owner, at) values ($1, $2, $3::jsonb, $4, $5, $6) on conflict (id) do nothing", [r.id, r.conv, JSON.stringify(ev), r.low === 1, owner, iso(r.at)]);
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
    { table: "meta", why: "the legacy event cursor is the core's reader position; day 0 is carried" },
    { table: "outbox", why: "legacy kernel writes are reported as owed, not replayed" },
  ];
  // The backlog is judged now, not when a new item next arrives. The run is external, which sees every queued item (only an owner-authority run is limited to the owner's).
  const work = queued ? [{ agent: AGENT, routine: ROUTINE, key: "import:judgment", body: JUDGE }] : [];
  return { counts: t.counts, obligations, dropped, work };
});
