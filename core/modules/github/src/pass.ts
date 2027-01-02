import type { Effect, HostApi } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];

/** The receipt key of a work pass event: the module's own prefix keeps it apart from the feed events' receipts. */
export const workKey = (position: string) => `work|${position}`;
export const stashPrefix = (position: string) => `work|${position}|`;
/** An effect a unit of the work pass owes, kept with the unit's own commit so a later retry (or the pass's answer) still returns it. */
export async function stashEffects(q: Query, position: string, unit: string, effects: Effect[]): Promise<void> {
  if (!effects.length) return;
  await q("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do update set effects = excluded.effects, at = now()", [`${stashPrefix(position)}${unit}`, JSON.stringify(effects)]);
}
