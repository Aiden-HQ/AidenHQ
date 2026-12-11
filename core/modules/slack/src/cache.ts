// What a Slack call learned and may be asked again, each with its own expiry: a DM's members, a channel's size, the bot's workspace, the
// instance's own app and a sign-in's workspace. One map for the module's worker (one instance), so every path that learns a fact (the
// listen, a delivery, a poll) reads what another learned, and every fact ends.
const held = new Map<string, { value: unknown; until: number }>();

export function recall<T>(key: string, now: number = Date.now()): T | undefined {
  const hit = held.get(key);
  if (!hit || hit.until <= now) return undefined;
  return hit.value as T; // as: each key is read at the type its writer stored under it
}

export function remember<T>(key: string, value: T, until: number): T {
  held.set(key, { value, until });
  return value;
}

/** Forgets everything held (a test starts from nothing). */
export const forgetAll = (): void => held.clear();
