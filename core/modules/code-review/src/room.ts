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
