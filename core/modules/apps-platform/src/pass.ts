import { isPassCut, PASS_RESERVE_MS, PassCut, passRoom, type HostApi } from "@aidenhq/core-sdk";

export type Query = HostApi["db"]["query"];

/** The room a commit of work already done keeps for its own statement and the pass's answer. */
export const WRITE_RESERVE_MS = 1_000;

/** Whether a work pass still has room for another read or unit before its own writes and answer. */
export const inPass = (ctx: Pick<HostApi, "call">, by?: number): boolean => passRoom(ctx) && (by === undefined || Date.now() < by);

/** A transaction in the work pass: its body commits only when it finishes with room left. If the room runs out while a
 *  statement is in flight, the pass stops waiting and the transaction rolls back rather than committing work it gave up on. */
export async function passTx<T>(ctx: Pick<HostApi, "call" | "db">, what: string, run: (q: Query) => Promise<T>, o: { reserve?: number } = {}): Promise<T> {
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
