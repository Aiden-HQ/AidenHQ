// Telegram's cutover import (phase 8 Task 7): the legacy telegram-live.sqlite is the old adapter's working state (what it had
// ingested, its send ledger, its queue to the warehouse and kernel). The new module keeps no table of its own: its messages are
// the warehouse's `src_telegram` rows, its queue and session are the new adapter's files, and its source starts at the head of
// that queue and walks 30 days of history. So nothing is carried; what legacy still owed is reported.
import { legacyImport, type LegacyResult } from "@aidenhq/core-sdk";

export const TELEGRAM_DB = "data/modules/telegram/telegram-live/telegram-live.sqlite";

const DROPPED = [
  { table: "agent_pending", why: "an echo guard for an agent send in flight; an unresolved one is reported as owed" },
  { table: "agent_sent", why: "marks the agent's own messages so ingest skips their echo; the new adapter classifies the echo itself" },
  { table: "backfill", why: "the legacy history walk's per-chat position; the new source walks its own 30 days from the connect time" },
  { table: "checkpoint", why: "legacy's per-chat last message id, not a position in the new adapter's update queue; the source starts at the queue's head" },
  { table: "ingested", why: "legacy's dedupe set; the warehouse keys messages by chat and id" },
  { table: "kv", why: "session flags and an edit counter of the old adapter; the new adapter holds its own session and edit state" },
  { table: "message_edits", why: "legacy's edit digests; the warehouse logs edits as changes" },
  { table: "msg_root", why: "a cache of reply roots the new adapter rebuilds as messages arrive" },
  { table: "outbox", why: "legacy's delivery queue to the warehouse and kernel; undelivered rows are reported as owed, the new source re-reads the window" },
  { table: "send_log", why: "the hourly send cap's history; it ages out within the hour" },
  { table: "summoned_chats", why: "short summon windows; a summon is a core record now" },
  { table: "writes", why: "the legacy executor's ledger of sends; a send still in flight is reported as owed, the rest is history" },
];

export default legacyImport("telegram", async (run) => {
  const src = run.store(TELEGRAM_DB);
  if (!src) return { counts: {} };
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  const owed = (ref: unknown, state: string) => obligations.push({ legacyRef: String(ref), key: `${state}:${String(ref)}`, state, file: TELEGRAM_DB });
  for (const r of src.rows("select chat_id, temp_message_id, write_id from agent_pending where final_message_id is null and error is null")) owed(`${String(r.chat_id)}/${String(r.temp_message_id)}`, "agent_pending.open");
  for (const r of src.rows("select seq, target from outbox where dead = 0")) owed(r.seq, `outbox.${String(r.target)}`);
  for (const r of src.rows("select id, state from writes where state in ('sending', 'unknown')")) owed(r.id, `writes.${String(r.state)}`);
  return { counts: {}, dropped: DROPPED, obligations };
});
