// Reads a work pass keeps for its continuation (`pass_cache`): a pass the call's room cut short resumes from what it read.
import type { HostApi } from "@aidenhq/core-sdk";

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
