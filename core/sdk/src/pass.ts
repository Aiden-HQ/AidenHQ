import type { HostApi } from "./module.ts";

// A work pass's reads, bounded by its call: each read must end with the reserve still in the call, so the pass answers before the
// kernel's deadline. The calls a pass returns are filed after it answers, outside that deadline, so they need no room of it.

/** What a work pass keeps of its call after its last read: its own writes and its answer. */
export const PASS_RESERVE_MS = 5_000;

const CUT = Symbol.for("aidenhq.pass-cut");
/** A read that did not fit the pass: what it was for is left for the next pass, never failed. Recognised by a marker, so a copy
 *  bundled into a module still counts. */
export class PassCut extends Error {
  readonly [CUT] = true;
  constructor(what: string) {
    super(`the work pass ran out of its call's room ${what}`);
    this.name = "PassCut";
  }
}
export const isPassCut = (err: unknown): err is PassCut => err instanceof Error && CUT in err && err[CUT] === true;

/** Whether the pass has room left for another read. */
export const passRoom = (ctx: Pick<HostApi, "call">): boolean => ctx.call.deadline() - Date.now() > PASS_RESERVE_MS;

/** One read inside a work pass: one that starts with no room, or runs past it, throws `PassCut` (the read goes on unread). */
export async function passRead<T>(ctx: Pick<HostApi, "call">, what: string, read: () => Promise<T>): Promise<T> {
  const room = ctx.call.deadline() - Date.now() - PASS_RESERVE_MS;
  if (room <= 0) throw new PassCut(what);
  const reading = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PassCut(what)), room);
  });
  try {
    return await Promise.race([reading, cut]);
  } catch (err) {
    if (isPassCut(err)) reading.catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
