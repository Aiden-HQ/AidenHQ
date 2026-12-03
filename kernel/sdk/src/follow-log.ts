// The one way a module follows the kernel's event log (GET /v1/events/log, kernel/src/events.ts) for the connections it
// subscribes to: from its cursor, a page at a time until caught up. Reading with `after` acknowledges `after`, so the cursor moves
// only once a page is handled: a crash reads the page again, never skips it. Scheduling stays the module's.
import type { KernelClient } from "./kernel-client.ts";

export type LoggedEvent = { seq: number; connection: string; resource: string; id: string; kind: string; replay?: string; [k: string]: unknown };
export type LogPage<E = LoggedEvent> = { events: E[]; next: number; gap: boolean; more?: boolean };

/**
 * Returns `pump`, which reads the pages past the cursor (up to `maxPages`) and resolves with the number of events handed over; a pump already
 * running is joined, not doubled. With no cursor yet it starts at the log's end and calls `onStart` (read everything once). A page
 * with `gap` (events pruned before they were read) calls `onGap` before its events. `cursor` defaults to this process's memory;
 * a module that commits its cursor with its own writes passes its store (and may commit `next` inside `onEvents`).
 */
export function followLog<E = LoggedEvent>(kernel: Pick<KernelClient, "call">, o: {
  connection: string;
  limit?: number;
  /** Pages one pump reads at most (50 by default): a log that keeps growing never holds the pump; the next one goes on from the cursor. */
  maxPages?: number;
  cursor?: { get(): number | undefined; set(next: number): void };
  onEvents: (events: E[], next: number) => void | Promise<void>;
  onGap?: () => void | Promise<void>;
  onStart?: () => void | Promise<void>;
}): () => Promise<number> {
  let mem: number | undefined;
  const cursor = o.cursor ?? { get: () => mem, set: (n: number) => void (mem = n) };
  const url = (after?: number) => `/v1/events/log?connection=${encodeURIComponent(o.connection)}${o.limit ? `&limit=${o.limit}` : ""}${after === undefined ? "" : `&after=${after}`}`;
  let running: Promise<number> | undefined;
  async function read(): Promise<number> {
    if (cursor.get() === undefined) {
      const start = ((await kernel.call("GET", url())) as LogPage<E>).next;
      // Saved only once onStart succeeded: a failed start is tried again on the next pump.
      await o.onStart?.();
      cursor.set(start);
    }
    let n = 0;
    for (let pages = 1; ; pages++) {
      const page = (await kernel.call("GET", url(cursor.get()))) as LogPage<E>;
      if (page.gap) await o.onGap?.();
      await o.onEvents(page.events, page.next);
      cursor.set(page.next);
      n += page.events.length;
      // A short page is not the end of the log: `more` says whether the reader has caught up.
      if (!page.more || pages >= (o.maxPages ?? 50)) return n;
    }
  }
  return () => (running ??= read().finally(() => { running = undefined; }));
}
