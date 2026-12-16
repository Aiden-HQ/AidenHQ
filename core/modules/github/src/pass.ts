import { isPassCut, PASS_RESERVE_MS, PassCut, type Effect, type HostApi } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];

/** A transaction in the work pass: its body commits only when it finishes with room left. If the room runs out while a
 *  statement is in flight, the pass stops waiting and the transaction rolls back rather than committing work it gave up on. */
export async function passTx<T>(ctx: Pick<HostApi, "call" | "db">, what: string, run: (q: Query) => Promise<T>, o: { reserve?: number } = {}): Promise<T> {
  // The host reads inside a transaction cut themselves at PASS_RESERVE_MS; this timer is the backstop for a slow database
  // statement, leaving enough of the call to record the deferral and answer.
  const room = ctx.call.deadline() - Date.now() - (o.reserve ?? PASS_RESERVE_MS);
  if (room <= 0) throw new PassCut(what);
  let cut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tx = ctx.db.tx(async ({ query }) => {
    const out = await run(query);
    if (cut) throw new PassCut(what);
    return out;
  });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cut = true;
      reject(new PassCut(what));
    }, room);
  });
  try {
    return await Promise.race([tx, timeout]);
  } catch (err) {
    if (isPassCut(err)) void tx.catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** The receipt key of a work pass event: the module's own prefix keeps it apart from the feed events' receipts. */
export const workKey = (position: string) => `work|${position}`;
export const stashPrefix = (position: string) => `work|${position}|`;
/** An effect a unit of the work pass owes, kept with the unit's own commit so a later retry (or the pass's answer) still returns it. */
export async function stashEffects(q: Query, position: string, unit: string, effects: Effect[]): Promise<void> {
  if (!effects.length) return;
  await q("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do update set effects = excluded.effects, at = now()", [`${stashPrefix(position)}${unit}`, JSON.stringify(effects)]);
}
