// The work pass's call budget: a delivery returns before the kernel's deadline, and this reserve is what the consumer has
// left to file the effects the pass returns.
import type { HostApi } from "@aidenhq/core-sdk";

const TICK_RESERVE_MS = 15_000;

/** Whether the call has room left for one more host or network read. */
export const hasRoom = (ctx: HostApi) => ctx.call.deadline() - Date.now() > TICK_RESERVE_MS;

/** Thrown inside a claimed item when the room runs out, so its transaction rolls back and the row stays owed. */
export class NoRoom extends Error {}

/**
 * One host or network read, bounded so it ends with the reserve still in the call: a read that starts with too little
 * room, or runs past it, stops the item (NoRoom) instead of letting the kernel kill the pass before it returns.
 */
export async function readWithin<T>(ctx: HostApi, what: string, read: () => Promise<T>): Promise<T> {
  const room = ctx.call.deadline() - Date.now() - TICK_RESERVE_MS;
  if (room <= 0) throw new NoRoom(`the work pass ran out of its call's room ${what}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NoRoom(`the work pass ran out of its call's room ${what}`)), room);
  });
  try {
    return await Promise.race([read(), stopped]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A read an earlier pass kept under `key`, reused for 15 minutes: a pass that ran out of room resumes from what it read instead of reading it again. */
export async function resumable<T>(ctx: HostApi, key: string, read: () => Promise<T>): Promise<T> {
  const hit = (await ctx.db.query("select value from pass_cache where key = $1 and at > now() - interval '15 minutes'", [key])).rows[0];
  if (hit) return hit.value as T; // as: the jsonb this function wrote
  const value = await read();
  await ctx.db.query("insert into pass_cache (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value, at = now()", [key, JSON.stringify(value)]);
  return value;
}

/** Drops every kept read whose key starts with `prefix` (keys end in the separator, so one PR's or run's never matches another's). */
export const forget = (db: Pick<HostApi["db"], "query">, prefix: string) => db.query("delete from pass_cache where starts_with(key, $1)", [prefix]);
