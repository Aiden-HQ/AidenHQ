import { z } from "zod";
import { Cursor } from "@aidenhq/core-sdk";
import type { WorkspaceId } from "../kinds/index.ts";
import { subscriptionDisposition } from "../work/index.ts";
import type { Tx } from "../store/index.ts";
import { translateOffset } from "./decide.ts";
import { loadSeqMap } from "./events.ts";
import { listed } from "./idmap.ts";
import { legacyTime, openSqlite } from "./legacy.ts";
import { READER } from "./map.ts";
import type { Counts, StepCtx } from "./step.ts";

// Consumer offsets and source state (plan Task 5). Every legacy reader becomes its subscription's position by the offset
// rule; a reader whose subscription the new core does not have stops the import by name (a later sync would start it at the
// head and lose its unacked range). Approved scopes carry to their account, and accounts are made not live: the cutover sets
// them live only after legacy ingress is stopped (one consumer per source).

const EVENTS = "data/kernel/events.db";
const KERNEL = "data/kernel/kernel.db";
const Reader = z.object({ reader: z.string(), acked: z.number() });
const Meta = z.object({ v: z.coerce.number() });
const Pruned = z.object({ pruned_through: z.coerce.bigint() });
const Id = z.object({ id: z.uuid() });

/** The subscription a legacy reader name maps to: a module's by its connection key, an event routine's by its key. */
async function subscriptionOf(tx: Tx, ws: WorkspaceId, reader: string): Promise<string> {
  const m = READER.exec(reader)?.groups;
  const { rows } = m?.["module"]
    ? await tx.query("select id from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2 and filter->>'connection' = $3", [ws, m["module"], reader.slice(`module:${m["module"]}:`.length)])
    // An event routine is `<module>.<routine>` in the new core; legacy named it by its routine key alone.
    : await tx.query("select id from core.subscriptions where workspace_id = $1 and (routine = $2 or right(routine, length($2) + 1) = '.' || $2)", [ws, m?.["routine"] ?? ""]);
  if (rows.length !== 1) throw new Error(`legacy reader ${reader} maps to ${rows.length} subscriptions in the new core, the import needs exactly one`);
  return Id.parse(rows[0]).id;
}

/** Reader checkpoints → subscription positions, translated through `seqmap`. */
export async function readerPositions(ctx: StepCtx): Promise<Counts> {
  const { store, ws } = ctx;
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const db = openSqlite(ctx.src.root, EVENTS);
  if (!db) return counts;
  let readers: z.infer<typeof Reader>[];
  // Retention's own watermark (what legacy pruned) and the sequence's tail (the newest seq ever given), not the retained rows.
  let pruned: number;
  let tailSeq: number;
  try {
    readers = db.rows(Reader, "select reader, acked from readers order by reader");
    pruned = db.rows(Meta, "select v from meta where k = 'pruned_through'")[0]?.v ?? 0;
    tailSeq = db.rows(Meta, "select seq as v from sqlite_sequence where name = 'events'")[0]?.v ?? 0;
  } finally {
    db.close();
  }
  counts.legacy = readers.length;
  for (const r of readers) {
    await store.tx(async (tx) => {
      const rows = await loadSeqMap(tx, ws);
      // Rows retention removed from the tail still have seqs a reader may have acked.
      const end = rows.at(-1);
      const seqmap = end && tailSeq > end.legacy ? [...rows, { legacy: tailSeq, position: end.position }] : rows;
      const newPruned = Pruned.parse((await tx.query("select coalesce((select pruned_through from events.heads where workspace_id = $1), 0) as pruned_through", [ws])).rows[0]).pruned_through;
      const sub = await subscriptionOf(tx, ws, r.reader);
      const t = translateOffset(seqmap, r.acked, pruned + 1, newPruned);
      await tx.query("update core.subscriptions set position = $3, tries = 0, state = 'active' where workspace_id = $1 and id = $2", [ws, sub, t.position.toString()]);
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
    });
    counts.imported++;
  }
  return counts;
}

/** A source scope's carried state, as a module's `legacy_import` returns it (Task 7) with its declaration's cadence. */
export type SourceScopeState = { scope: string; cursor: Cursor; liveSince: Date; everyMs: number; historyDays: number; retire: "keep" | "purge" };
export type SourceState = { source: string; account: string; approved?: string[]; liveSince: Date; scopes?: SourceScopeState[] };

/**
 * One account and its scopes, not live: each scope keeps its cursor and `live_since`, and is due at `reopenAt`, so the first
 * pass after reopen is the gap sync. A source whose schema this workspace does not hold stops the import by name.
 */
export async function importSourceState(tx: Tx, ws: WorkspaceId, s: SourceState, reopenAt: Date): Promise<void> {
  const held = await tx.query("select 1 from core.source_schemas where workspace_id = $1 and source = $2", [ws, s.source]);
  if (!held.rowCount) throw new Error(`source ${s.source} has no schema in this workspace: its module is not loaded`);
  await tx.query(
    `insert into core.source_accounts (workspace_id, source, account, live, live_since, approved) values ($1, $2, $3, false, $4, $5)
     on conflict (workspace_id, source, account) do update set live = false, live_since = least(core.source_accounts.live_since, excluded.live_since), approved = coalesce(excluded.approved, core.source_accounts.approved)`,
    [ws, s.source, s.account, s.liveSince, s.approved ?? null],
  );
  for (const sc of s.scopes ?? []) {
    await tx.query(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history_days, every_ms, next_at)
       values ($1, $2, $3, $4, 'live', $5, $6, $7, $8, $9, $10)
       on conflict (workspace_id, source, account, scope) do nothing`,
      [ws, s.source, s.account, sc.scope, sc.retire, sc.liveSince, JSON.stringify(Cursor.parse(sc.cursor)), sc.historyDays, sc.everyMs, reopenAt],
    );
  }
}

const Scope = z.object({ connection: z.string(), resources: z.string().transform((x) => z.union([z.literal("*"), z.array(z.string())]).parse(JSON.parse(x))), at: legacyTime });

/** `event_scopes` (what the owner approved each source to read) → its account's approved scopes, with the account not live. */
export async function sourceScopes(ctx: StepCtx): Promise<Counts> {
  const { store, ws } = ctx;
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const db = openSqlite(ctx.src.root, KERNEL);
  if (!db) return counts;
  let rows: z.infer<typeof Scope>[];
  try {
    rows = db.rows(Scope, "select connection, resources, at from event_scopes order by connection");
  } finally {
    db.close();
  }
  counts.legacy = rows.length;
  const have = ctx.connections ?? {};
  const missing = rows.filter((r) => !have[r.connection]).map((r) => r.connection);
  if (missing.length) throw new Error(`the import has no source and account for connection ${missing.join(", ")}: name it in the connections the import is given`);
  for (const r of rows) {
    const c = have[r.connection];
    if (!c) continue;
    await store.tx((tx) => importSourceState(tx, ws, { source: c.source, account: c.account, ...(r.resources === "*" ? {} : { approved: r.resources }), liveSince: r.at }, ctx.now()));
    counts.imported++;
  }
  return counts;
}
