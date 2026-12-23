import { z } from "zod";
import { Cursor } from "@aidenhq/core-sdk";
import pg from "pg";
import type { WorkspaceId } from "../kinds/index.ts";
import { subscriptionDisposition } from "../work/index.ts";
import { sourceEmpty, type Tx } from "../store/index.ts";
import { translateOffset } from "./decide.ts";
import { eventScopes, loadSeqMap } from "./events.ts";
import { listed, upsertMapped, leave, LEFT_BEHIND } from "./idmap.ts";
import { openSqlite, readOnlyPg } from "./legacy.ts";
import { READER } from "./map.ts";
import { ADAPTER_ACCOUNT, adapterAccount } from "./connections.ts";
import type { Counts, StepCtx } from "./step.ts";

// Consumer offsets and source state (plan Task 5). Every legacy reader becomes its subscription's position by the offset
// rule; a reader no subscription of the new core matches (its consumer retired, or its module off) is listed and not carried.
// Approved scopes carry to their account, and accounts are made not live: the cutover sets them live only after legacy ingress
// is stopped (one consumer per source).

const EVENTS = "data/kernel/events.db";
/** The report line of a reader no subscription reads: verification's offsets check knows it by this text. */
export const NO_CONSUMER = "no subscription in the new core reads it (its consumer is retired, or its module is off): its checkpoint is not carried, and a module switched on later starts at the head";
const Reader = z.object({ reader: z.string(), acked: z.number() });
const Meta = z.object({ v: z.coerce.number() });
const Pruned = z.object({ pruned_through: z.coerce.bigint() });
const Id = z.object({ id: z.uuid() });

/** The subscription a legacy reader name maps to: a module's by its connection key, an event routine's by its key. */
async function subscriptionOf(tx: Tx, ws: WorkspaceId, reader: string): Promise<string | undefined> {
  const m = READER.exec(reader)?.groups;
  const { rows } = m?.["module"]
    ? await tx.query("select id from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2 and filter->>'connection' = $3", [ws, m["module"], reader.slice(`module:${m["module"]}:`.length)])
    // An event routine is `<module>.<routine>` in the new core; legacy named it by its routine key alone.
    : await tx.query("select id from core.subscriptions where workspace_id = $1 and (routine = $2 or right(routine, length($2) + 1) = '.' || $2)", [ws, m?.["routine"] ?? ""]);
  // None: the reader's consumer is retired in the new core, or its module stays off; nothing here reads that range.
  if (!rows.length) return undefined;
  if (rows.length !== 1) throw new Error(`legacy reader ${reader} maps to ${rows.length} subscriptions in the new core, the import needs exactly one`);
  return Id.parse(rows[0]).id;
}

/** Legacy's reader checkpoints, the retention watermark and the tail of the `seq` sequence (the newest ever given, not the newest retained). */
export function legacyReaders(root: string): { readers: z.infer<typeof Reader>[]; pruned: number; tailSeq: number } | undefined {
  const db = openSqlite(root, EVENTS);
  if (!db) return undefined;
  try {
    return {
      readers: db.rows(Reader, "select reader, acked from readers order by reader"),
      pruned: db.rows(Meta, "select v from meta where k = 'pruned_through'")[0]?.v ?? 0,
      tailSeq: db.rows(Meta, "select seq as v from sqlite_sequence where name = 'events'")[0]?.v ?? 0,
    };
  } finally {
    db.close();
  }
}

/** Where a legacy checkpoint lands on the imported log, by the offset rule (rows retention removed still have seqs a reader may have acked). */
export async function translatedPosition(tx: Tx, ws: WorkspaceId, acked: number, l: { pruned: number; tailSeq: number }): Promise<ReturnType<typeof translateOffset>> {
  const rows = await loadSeqMap(tx, ws);
  const end = rows.at(-1);
  const seqmap = end && l.tailSeq > end.legacy ? [...rows, { legacy: l.tailSeq, position: end.position }] : rows;
  const newPruned = Pruned.parse((await tx.query("select coalesce((select pruned_through from events.heads where workspace_id = $1), 0) as pruned_through", [ws])).rows[0]).pruned_through;
  return translateOffset(seqmap, acked, l.pruned + 1, newPruned);
}

/** Reader checkpoints → subscription positions, translated through `seqmap`. */
export async function readerPositions(ctx: StepCtx): Promise<Counts> {
  const { store, ws } = ctx;
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const found = legacyReaders(ctx.src.root);
  if (!found) return counts;
  const { readers, pruned } = found;
  counts.legacy = readers.length;
  for (const r of readers) {
    const carried = await store.tx(async (tx) => {
      const sub = await subscriptionOf(tx, ws, r.reader);
      if (!sub) {
        await listed(tx, ws, "tail", { kind: "reader", ref: r.reader, why: NO_CONSUMER });
        return false;
      }
      const t = await translatedPosition(tx, ws, r.acked, found);
      // Once: a re-run after the core opened finds the reader moved and leaves its live position alone.
      const first = await upsertMapped(tx, ws, "reader", r.reader, async () => {
        await tx.query("update core.subscriptions set position = $3, tries = 0, state = 'active' where workspace_id = $1 and id = $2", [ws, sub, t.position.toString()]);
        return sub;
      });
      if (!first.fresh) return true;
      if (t.gap) {
        // Retention had removed events this reader never read: visible, and nothing for the owner to resync.
        // Once: a re-run of the step finds its gap recorded.
        const known = await tx.query("select 1 from core.dispositions where workspace_id = $1 and subject = $2 and outcome = 'window_expired'", [ws, `subscription:${sub}`]);
        if (!known.rowCount) {
          await subscriptionDisposition(tx, ws, sub, { outcome: "window_expired", why: `legacy retention removed events before reader ${r.reader}'s checkpoint`, detail: { acked: r.acked, pruned_through: pruned } });
          await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and outcome = 'window_expired' and resolved_at is null", [ws, `subscription:${sub}`]);
        }
        await listed(tx, ws, "tail", { kind: "reader", ref: r.reader, why: `gap: checkpoint ${r.acked} is below what legacy retention removed (through ${pruned})` });
      }
      if (t.clamped) await listed(tx, ws, "tail", { kind: "reader", ref: r.reader, why: `clamped to the head: checkpoint ${r.acked} is above the last event` });
      return true;
    });
    if (carried) counts.imported++;
    else counts.dropped.no_consumer = (counts.dropped.no_consumer ?? 0) + 1;
  }
  return counts;
}

/** A source scope's carried state, as a module's `legacy_import` returns it (Task 7) with its declaration's cadence. */
export type SourceScopeState = { scope: string; cursor: Cursor; liveSince: Date; everyMs: number; historyDays: number; retire: "keep" | "purge" };
export type SourceState = { source: string; account: string; approved?: string[]; liveSince: Date; scopes?: SourceScopeState[] };

/**
 * One account and its scopes, not live: each scope keeps its cursor and `live_since`, and is due at `reopenAt`, so the first
 * pass after reopen is the gap sync. A scope whose source tables hold no rows is imported `starting` instead, so its first pass
 * takes a fresh live cursor and walks the source's history: a cursor carried from legacy would claim rows the new core never got.
 * A source whose schema this workspace does not hold stops the import by name.
 */
export async function importSourceState(tx: Tx, ws: WorkspaceId, s: SourceState, reopenAt: Date): Promise<void> {
  const held = await tx.query("select schema from core.source_schemas where workspace_id = $1 and source = $2", [ws, s.source]);
  if (!held.rowCount) throw new Error(`source ${s.source} has no schema in this workspace: its module is not loaded`);
  await tx.query(
    `insert into core.source_accounts (workspace_id, source, account, live, live_since, approved) values ($1, $2, $3, false, $4, $5)
     on conflict (workspace_id, source, account) do update set live_since = least(core.source_accounts.live_since, excluded.live_since), approved = coalesce(excluded.approved, core.source_accounts.approved)`,
    [ws, s.source, s.account, s.liveSince, s.approved ?? null],
  );
  // A scope whose rows were not carried must not claim to be caught up: it starts over in history instead of live. A
  // schema that was never applied has no tables to have carried rows, so it is not evidence either.
  const probe = await sourceEmpty(tx, ws, s.source);
  // One table of it left behind is the same claim: the whole source reads its history again.
  const short = await tx.query("select 1 from cutover.report where workspace_id = $1 and kind = $2 and (ref = 'tail.warehouse' or starts_with(ref, 'tail.warehouse: ' || $3::text || '.')) limit 1", [ws, LEFT_BEHIND, String(held.rows[0]?.schema)]);
  const carried = probe.applied && !probe.empty && !short.rowCount;
  for (const sc of s.scopes ?? []) {
    // A feed scope has no history to recompute its rows from: only its saved cursor can read what arrived before reopen.
    const keep = carried || sc.historyDays === 0;
    await tx.query(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history_days, every_ms, next_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (workspace_id, source, account, scope) do nothing`,
      [ws, s.source, s.account, sc.scope, keep ? "live" : "starting", sc.retire, keep ? sc.liveSince : null, keep ? JSON.stringify(Cursor.parse(sc.cursor)) : null, sc.historyDays, sc.everyMs, reopenAt],
    );
  }
}

/**
 * A connection whose legacy source schemas held rows was ingesting, so it ends bulk-on: the new core's org and velocity scopes
 * (which carry no `requiredBy` and are kept only with bulk ingest on) then run and re-baseline from the vendor. A connection
 * with no such rows keeps the new default, bulk-off. A connection can feed several sources (`google_workspace` feeds `gmail`
 * and `docs`), so every loaded source it serves is probed; the legacy writer's per-scope `scope` table is not evidence of data.
 * A source whose module is not loaded is not mapped and not set.
 */
export async function carryIngest(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  // A legacy install with no warehouse has no source schema to hold rows, so no connection was ingesting.
  if (ctx.src.warehouseUrl === null) return counts;
  const bySource = new Map<string, Set<string>>();
  const add = (source: string, connection: string) => bySource.set(source, new Set([...(bySource.get(source) ?? []), connection]));
  for (const [connection, c] of Object.entries(ctx.connections ?? {})) add(c.source, connection);
  for (const [source, connection] of Object.entries(ctx.modules?.sources?.() ?? {})) add(source, connection);
  if (!bySource.size) return counts;
  const wh = readOnlyPg(ctx.src.warehouseUrl, { timezone: "UTC", datestyle: "ISO" });
  try {
    const present = await wh.rows(z.object({ schema: z.string() }), "select nspname as schema from pg_namespace where nspname = any($1::text[])", [[...bySource.keys()].map((source) => `src_${source}`)]);
    const ingested = new Set<string>();
    for (const r of present) {
      const tables = await wh.rows(z.object({ name: z.string() }), "select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r', 'p')", [r.schema]);
      for (const t of tables) {
        // The legacy writer's per-scope bookkeeping exists before any source row does; it is not evidence of ingestion.
        if (t.name === "scope") continue;
        const [has] = await wh.rows(z.object({ has: z.boolean() }), `select exists (select 1 from ${pg.escapeIdentifier(r.schema)}.${pg.escapeIdentifier(t.name)} limit 1) as has`);
        if (has?.has) {
          for (const connection of bySource.get(r.schema.slice("src_".length)) ?? []) ingested.add(connection);
          break;
        }
      }
    }
    counts.legacy = ingested.size;
    const connections = [...ingested];
    const { rows } = await ctx.owner.pool.query("select name from core.connections where workspace_id = $1 and name = any($2::text[])", [ctx.ws, connections]);
    const held = new Set(rows.map((x) => String(x.name)));
    if (held.size < connections.length) counts.dropped.module_off = connections.length - held.size;
    if (held.size) await ctx.owner.pool.query("update core.connections set bulk_ingest = true where workspace_id = $1 and name = any($2::text[]) and not bulk_ingest", [ctx.ws, [...held]]);
    counts.imported = held.size;
    return counts;
  } finally {
    await wh.end();
  }
}

/** `event_scopes` (what the owner approved each source to read) → its account's approved scopes, with the account not live. */
export async function sourceScopes(ctx: StepCtx): Promise<Counts> {
  const { store, ws } = ctx;
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const rows = eventScopes(ctx.src.root);
  counts.legacy = rows.length;
  const have = ctx.connections ?? {};
  for (const r of rows) {
    const c = have[r.connection];
    if (!c) {
      counts.dropped["not carried"] = (counts.dropped["not carried"] ?? 0) + 1;
      await store.tx((tx) => leave(tx, ws, "tail", `tail.scopes: ${r.connection}`, new Error("no source and account in the new core for this connection: approve its scope again once it is connected")));
      continue;
    }
    // An adapter's account is only known once it links: its session is carried with the adapter, so it links as the owner who wrote the
    // messages legacy stored, and the approval is kept under that account. Without such a message there is no account to name, and the
    // owner approves the chats again when it links.
    const account = c.account === ADAPTER_ACCOUNT ? await adapterAccount(ctx.src.warehouseUrl, r.connection) : c.account;
    if (!account) {
      counts.dropped["not carried"] = (counts.dropped["not carried"] ?? 0) + 1;
      await store.tx((tx) => listed(tx, ws, "tail", { kind: "scope", ref: r.connection, why: "its approved chats belong to the account the adapter reports once it links, which legacy's stored messages do not name: approve them again then" }));
      continue;
    }
    const held = await store.tx(async (tx) => {
      if (!(await tx.query("select 1 from core.source_schemas where workspace_id = $1 and source = $2", [ws, c.source])).rowCount) {
        await listed(tx, ws, "tail", { kind: "scope", ref: r.connection, why: `source ${c.source}'s module is not loaded: its approved scope is not carried; approve it again once the module is on` });
        return false;
      }
      await importSourceState(tx, ws, { source: c.source, account, ...(r.resources === "*" ? {} : { approved: r.resources }), liveSince: r.at }, ctx.now());
      return true;
    });
    if (held) counts.imported++;
    else counts.dropped.module_off = (counts.dropped.module_off ?? 0) + 1;
  }
  return counts;
}
