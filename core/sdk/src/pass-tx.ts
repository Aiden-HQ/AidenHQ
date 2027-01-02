import type { HostApi } from "./module.ts";
import { isPassCut, PASS_RESERVE_MS, PassCut } from "./pass.ts";

/** A transaction in the work pass: its body commits only when it finishes with room left. If the room runs out while a
 *  statement is in flight, the pass stops waiting and the transaction rolls back rather than committing work it gave up on. */
export async function passTx<T>(ctx: Pick<HostApi, "call" | "db">, what: string, run: (q: HostApi["db"]["query"]) => Promise<T>, o: { reserve?: number } = {}): Promise<T> {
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
