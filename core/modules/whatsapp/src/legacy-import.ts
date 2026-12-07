// WhatsApp's cutover import (phase 8 Task 7): the legacy whatsapp-live.sqlite is the old adapter's working state (its local copy of
// chats and messages, address aliases, its send ledger, its queue to the warehouse, kernel and owner). The new module keeps no
// table of its own: stored messages are the warehouse's `src_whatsapp` rows (already shipped there by legacy), the queue and
// session are the new adapter's files. So nothing is carried; what legacy still owed is reported.
import { legacyImport, type LegacyResult } from "@aidenhq/core-sdk";

export const WHATSAPP_DB = "data/modules/whatsapp/whatsapp-live/whatsapp-live.sqlite";

const DROPPED = [
  { table: "agent_sent", why: "marks the agent's own messages so ingest skips their echo; the new adapter classifies the echo itself" },
  { table: "alias", why: "LID to phone-number pairs the new adapter relearns from the account's contact sync" },
  { table: "card_msg", why: "the posted body of an owner-chat card; the new module has no owner-chat card store" },
  { table: "chat", why: "the adapter's local chat list; the warehouse holds the chats and the new adapter resyncs them on link" },
  { table: "contact", why: "the adapter's local contact names; the warehouse holds users and the new adapter resyncs contacts" },
  { table: "ingested", why: "legacy's dedupe set; the warehouse keys messages by chat and id" },
  { table: "kv", why: "session, halt and owner-chat flags of the old adapter; the new adapter holds its own session state" },
  { table: "message", why: "the adapter's local copy of messages, already posted to the warehouse; WhatsApp has no server history to rebuild it from, so the warehouse holds the only copy" },
  { table: "msg_thread", why: "the owner-chat card to task mapping; the new module has no owner-chat store" },
  { table: "outbox", why: "legacy's delivery queue; undelivered rows are reported as owed" },
  { table: "send_log", why: "the hourly send cap's history; it ages out within the hour" },
  { table: "summoned_chats", why: "short summon windows; a summon is a core record now" },
  { table: "writes", why: "the legacy executor's ledger of sends; a send still in flight is reported as owed, the rest is history" },
];

export default legacyImport("whatsapp", async (run) => {
  const src = run.store(WHATSAPP_DB);
  if (!src) return { counts: {} };
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  const owed = (ref: unknown, state: string) => obligations.push({ legacyRef: String(ref), key: `${state}:${String(ref)}`, state, file: WHATSAPP_DB });
  for (const r of src.rows("select seq, target from outbox where dead = 0")) owed(r.seq, `outbox.${String(r.target)}`);
  for (const r of src.rows("select id, state from writes where state in ('sending', 'unknown')")) owed(r.id, `writes.${String(r.state)}`);
  return { counts: {}, dropped: DROPPED, obligations };
});
