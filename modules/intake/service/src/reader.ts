// Intake's log reader (kernel events.ts, `subscribes: { "*": ... }`): pages GET /v1/events/log?connection=* from its committed
// cursor. Reading with `after` acknowledges `after`, so each page is settled and committed in one transaction (processed rows,
// pending rows, outbox rows and the cursor) before the next page is read: a crash re-reads the page, never skips it.
import { seen } from "./day0.ts";
import { apply, settle, type Ctx, type Ev } from "./rules.ts";
import type { Kernel } from "./effects.ts";
import type { Store } from "./store.ts";

type Page = { events: Ev[]; next: number; gap: boolean; more: boolean };
type Log = (msg: string, f?: Record<string, unknown>) => void;

export function settlePage(store: Store, events: Ev[], next: number, ctx: () => Ctx, now: number): number {
  return store.tx(() => {
    const c = ctx();
    for (const ev of events) {
      seen(store, ev.connection, now);
      apply(store, ev, settle(ev, c), now);
    }
    store.set("cursor", String(next));
    return events.length;
  });
}

export function createReader({ kernel, store, ctx, now, log }: { kernel: Kernel; store: Store; ctx: () => Ctx; now: () => number; log: Log }) {
  return {
    async tick(): Promise<number> {
      if (store.get("cursor") === undefined) store.set("cursor", String((await kernel.call("GET", "/v1/events/log?connection=*")).next));
      let n = 0;
      for (;;) {
        const page = (await kernel.call("GET", `/v1/events/log?connection=*&after=${store.get("cursor")}`)) as Page;
        // The kernel records the reader's gap (the Steward flags it); the items stay searchable in their sources.
        if (page.gap) log("events were pruned before Intake read them: they are lost to Intake", {});
        n += settlePage(store, page.events, page.next, ctx, now());
        if (!page.more) return n;
      }
    },
  };
}
