// The history reader (`whatsapp_history {since, until, page}`): WhatsApp keeps no server history, so a range is served from what this adapter retained,
// each message as the update it was first queued as (its original routing and provenance: a muted-group mention still wakes, forwarded text is never
// the owner's), the owner's lines in their Aiden group, and a revoke for each deleted message. A message stored before the adapter kept its original
// update is `lost` for its stretch, never rebuilt. The walk is `done` only once the session's offline sync is, since that is when WhatsApp has
// redelivered what queued while the link was down; until then it answers the same position and waits.
import { z } from "zod";
import type { Store } from "./store.js";
import type { Update } from "./updates.js";

const LIMIT = 200;
const WAIT_MS = 15_000;
// `sync` names the offline sync the scan began after: what a later sync delivers can sit before the scan's position, so a scan from before it starts over.
const Pos = z.strictObject({ ts: z.number(), chat: z.string(), id: z.string(), sync: z.string().optional() });
export type HistoryArgs = { since: string; until: string; page?: string };
export type HistoryPage = { updates: Update[]; next_page?: string; yield_ms?: number; lost?: { from: string; to: string; why: string }[] };
type Row = { chat: string; id: string; ts: number; update_body: string | null; deleted: number };

export function historyPage(o: { store: Store; revoked: (chat: string, id: string) => Update; synced: () => string | undefined; args: HistoryArgs }): HistoryPage {
  const since = Math.floor(Date.parse(o.args.since) / 1000);
  const until = Math.ceil(Date.parse(o.args.until) / 1000);
  const sync = o.synced();
  const start = { ts: since - 1, chat: "", id: "" };
  // Nothing is read until the session's offline sync is done (what it redelivers lands in the retained messages), and a scan that began before the current sync starts over.
  if (sync === undefined) return { updates: [], next_page: JSON.stringify(start), yield_ms: WAIT_MS };
  const given = o.args.page === undefined ? undefined : Pos.parse(JSON.parse(o.args.page));
  const first = given === undefined || given.sync !== sync;
  const pos = first ? start : given;
  const updates: Update[] = [];
  if (first) {
    for (const r of o.store.db.prepare("SELECT body FROM owner_line").all() as { body: string }[]) { // as: the column selected
      const line = JSON.parse(r.body) as Update; // as: a line as queued
      if (line.kind === "owner_message" && Date.parse(line.at) / 1000 >= since && Date.parse(line.at) / 1000 <= until) updates.push(line);
    }
  }
  const rows = o.store.db
    .prepare("SELECT chat, id, ts, update_body, deleted FROM message WHERE ts >= ? AND ts <= ? AND (ts > ? OR (ts = ? AND (chat > ? OR (chat = ? AND id > ?)))) ORDER BY ts, chat, id LIMIT ?")
    .all(since, until, pos.ts, pos.ts, pos.chat, pos.chat, pos.id, LIMIT) as Row[]; // as: the columns selected
  const unserved: number[] = [];
  for (const r of rows) {
    if (r.deleted) updates.push(o.revoked(r.chat, r.id));
    else if (r.update_body) updates.push(JSON.parse(r.update_body) as Update); // as: the update as it was queued
    else unserved.push(r.ts);
  }
  const lost = unserved.length ? [{ from: new Date(Math.min(...unserved) * 1000).toISOString(), to: new Date(Math.max(...unserved) * 1000).toISOString(), why: "stored before the adapter kept each message's original update: its routing and provenance cannot be replayed" }] : [];
  const last = rows.at(-1);
  const base = { updates, ...(lost.length ? { lost } : {}) };
  if (rows.length === LIMIT && last) return { ...base, next_page: JSON.stringify({ ts: last.ts, chat: last.chat, id: last.id, sync }) };
  // Everything held is served after a completed sync: but a sync that ends later (a reconnect) sends the scan back to its start.
  return base;
}
