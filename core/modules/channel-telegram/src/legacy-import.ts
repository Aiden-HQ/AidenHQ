// The Telegram bot's cutover import (phase 8 Task 7): the legacy telegram.sqlite is the old bot service's working state. The new
// module keeps no table of its own: its updates are pushed through the core's source, its chat is the core's tasks, and the paired
// owner is the core's (`core.connection_owners`), which only a redeemed code writes. So nothing is carried; the owner's pairing,
// which the new bot needs before it answers anyone, is reported as owed.
import { legacyImport, type LegacyResult } from "@aidenhq/core-sdk";

export const TELEGRAM_DB = "data/modules/channel-telegram/telegram/telegram.sqlite";

const DROPPED = [
  { table: "events", why: "the old bot's inbound queue; its updates were forwarded to the kernel's event log, which the cutover carries" },
  { table: "kv", why: "the update offset is Telegram's own record of what the bot confirmed and the new listener starts without one; the owner chat is reported as owed" },
  { table: "notify_sent", why: "a ledger of notices already sent, to keep one per task; the core's notice queue keeps its own" },
  { table: "pair_code", why: "at most one code, live for 15 minutes; mint a new one on the board" },
  { table: "thread", why: "maps a chat message to the old chat's issue; the chat is the core's tasks now" },
  { table: "urgent_dms", why: "when an urgent DM was last posted per thread, a rate guard that ages out" },
];

export default legacyImport("channel-telegram", async (run) => {
  const src = run.store(TELEGRAM_DB);
  if (!src) return { counts: {} };
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  // The paired chat decides approval cards, so the new bot stays silent until the owner pairs again (a code from the board).
  if (src.rows("select 1 from kv where k = 'owner_chat' and v <> ''").length) obligations.push({ legacyRef: "owner_chat", key: "pairing:telegram_bot", state: "pairing.owner", file: TELEGRAM_DB });
  return { counts: {}, dropped: DROPPED, obligations };
});
