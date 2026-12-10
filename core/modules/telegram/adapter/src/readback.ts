// Reading a chat back from TDLib, and the adapter's progress through it. The first-connect history walk (history.ts) and the read-back of what a
// gap missed (ingest.ts) page a chat the same way, so a page is read once, here. `chat_state` is the adapter's own progress: `checkpoint_id` says
// every message of the chat up to it was read from TDLib and queued by a completed read-back (a live update never advances it), and a long
// walk's position and backoff are kept per chat so a restart resumes and one failing chat never holds the others.
import type { DatabaseSync } from "node:sqlite";
import type { TdClient } from "./td.js";
import type * as Td from "./tdlib-types.js";

export const PAGE = 100;

/** One page of a chat's history older than `from` (0 = the newest), as TDLib answers it. The anchor itself is dropped: a page holding only the anchor is an empty one. */
export async function readPage(td: TdClient, chat_id: number, from: number, limit = PAGE): Promise<Td.message[]> {
  const page = await td.invoke<Td.messages>({ _: "getChatHistory", chat_id, from_message_id: from, offset: 0, limit, only_local: false });
  return page.messages.filter((m): m is Td.message => !!m && (from === 0 || m.id < from));
}

export type ChatState = { chat_id: number; checkpoint_id: number; checkpoint_date: number; walk_from: number; fails: number; next_at: number };

/** A wait after `fails` failures in a row: 5 s doubling to an hour, or longer when TDLib named one. */
export const backoffMs = (fails: number, retryAfterS?: number): number => Math.max(Math.min(2 ** fails * 5_000, 3_600_000), (retryAfterS ?? 0) * 1000);

export function chatStates(db: DatabaseSync) {
  const q = {
    get: db.prepare("select * from chat_state where chat_id = ?"),
    seed: db.prepare("insert or ignore into chat_state (chat_id, checkpoint_id, checkpoint_date) values (?, ?, ?)"),
    advance: db.prepare("insert into chat_state (chat_id, checkpoint_id, checkpoint_date) values (?, ?, ?) on conflict (chat_id) do update set checkpoint_id = max(checkpoint_id, excluded.checkpoint_id), checkpoint_date = max(checkpoint_date, excluded.checkpoint_date), walk_from = 0, fails = 0, next_at = 0"),
    walk: db.prepare("update chat_state set walk_from = ?, fails = 0, next_at = 0 where chat_id = ?"),
    fail: db.prepare("update chat_state set fails = fails + 1, next_at = ? where chat_id = ?"),
    due: db.prepare("select * from chat_state where next_at <= ? order by chat_id"),
  };
  return {
    get: (chat: number) => q.get.get(chat) as ChatState | undefined, // as: the table's own columns
    /** A chat seen for the first time, proven up to its newest message (first sight) or left unproven when there is none. A known chat keeps its checkpoint. */
    seed: (chat: number, id: number, date: number) => void q.seed.run(chat, id, date),
    /** The read-back of a chat finished: everything up to `id` is queued. */
    advance: (chat: number, id: number, date: number) => void q.advance.run(chat, id, date),
    /** A walk's position, saved with the items its page queued. */
    walk: (chat: number, from: number) => void q.walk.run(from, chat),
    /** A failed read: the chat waits, the others go on. */
    fail: (chat: number, now: number, retryAfterS?: number): number => {
      const fails = (q.get.get(chat) as ChatState | undefined)?.fails ?? 0; // as: the table's own columns
      q.fail.run(now + backoffMs(fails + 1, retryAfterS), chat);
      return fails + 1;
    },
    due: (now: number) => q.due.all(now) as ChatState[], // as: the table's own columns
  };
}
