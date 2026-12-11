// The work pass's call budget: a delivery returns before the kernel's deadline, and this reserve is what the consumer has
// left to file the effects the pass returns.
import type { HostApi } from "@aidenhq/core-sdk";

const TICK_RESERVE_MS = 15_000;

/** Whether the call has room left for one more host or network read. */
export const hasRoom = (ctx: HostApi) => ctx.call.deadline() - Date.now() > TICK_RESERVE_MS;

/** A pass's room for one more item: no room means the next item waits, owed, for the continuation pass. */
export const tickRoom = (ctx: HostApi) => () => hasRoom(ctx);

/** Thrown inside a claimed item when the room runs out, so its transaction rolls back and the row stays owed. */
export class NoRoom extends Error {}

const workPasses = new WeakSet<HostApi>();

/** Marks this call as the module's work pass: its network reads keep the pass's reserve. Other deliveries (a tool's verify read) are not held to it. */
export const markWorkPass = (ctx: HostApi): void => void workPasses.add(ctx);

/** Whether this call is the module's work pass. */
export const inWorkPass = (ctx: HostApi): boolean => workPasses.has(ctx);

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
