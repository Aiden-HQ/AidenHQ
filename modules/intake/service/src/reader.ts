// Intake's log reader (kernel events.ts, `subscribes: { "*": ... }`): pages GET /v1/events/log?connection=* from its committed
// cursor. Reading with `after` acknowledges `after`, so each page is settled and committed in one transaction (processed rows,
// pending rows, outbox rows and the cursor) before the next page is read: a crash re-reads the page, never skips it. A replayed
// item (a look-back's reconcile run) is settled only when its object wasn't settled before.
import { apply, objectOf, settle, type Ctx, type Ev } from "./rules.ts";
import type { Kernel } from "./effects.ts";
import type { Store } from "./store.ts";

type Page = { events: Ev[]; next: number; gap: boolean; more: boolean };
type Log = (msg: string, f?: Record<string, unknown>) => void;

/** Settles a page of events and moves the cursor to `next`, in one transaction. Returns how many it settled. */
export function settlePage(store: Store, events: Ev[], next: number, ctx: () => Ctx, now: number): number {
  return store.tx(() => {
    const c = ctx();
    let n = 0;
    for (const ev of events) {
      if (ev.replay && store.processed(objectOf(ev))) continue;
      if (ev.connection !== "intake") store.set(`seen:${ev.connection}`, String(now));
      apply(store, ev, settle(ev, c), now);
      n++;
    }
    store.set("cursor", String(next));
    return n;
  });
}

export function createReader({ kernel, store, ctx, now, log }: { kernel: Kernel; store: Store; ctx: () => Ctx; now: () => number; log: Log }) {
  return {
    /** Reads the log to its end. A first read starts at the reader's acknowledged cursor (the live tail for a new reader). */
    async tick(): Promise<number> {
      if (store.get("cursor") === undefined) store.set("cursor", String((await kernel.call("GET", "/v1/events/log?connection=*")).next));
      let n = 0;
      for (;;) {
        const page = (await kernel.call("GET", `/v1/events/log?connection=*&after=${store.get("cursor")}`)) as Page;
        if (page.gap) log("events were pruned before Intake read them: a look-back recovers them", {});
        n += settlePage(store, page.events, page.next, ctx, now());
        if (!page.more) return n;
      }
    },
  };
}

/** The connections Intake has read items from (the look-back asks each one to replay; one that can't says so). */
export const seenConnections = (store: Store): string[] =>
  (store.db.prepare("SELECT k FROM meta WHERE k LIKE 'seen:%' ORDER BY k").all() as { k: string }[]).map((r) => r.k.slice(5));

export type LookbackRun = { connection: string; state: "running" | "done" | "failed"; run?: string; posted?: number; complete?: boolean; error?: string; at: string };

/**
 * The look-back: asks every source Intake reads to replay `days` days (POST /v1/events/reconcile, which can take minutes, so it
 * runs in the background). The replayed items reach the log reader with `replay` set and settle through the same rules.
 */
export function lookback(kernel: Kernel, store: Store, days: number, now: number, log: Log): LookbackRun[] {
  const since = new Date(now - days * 864e5).toISOString();
  const runs: LookbackRun[] = seenConnections(store).map((connection) => ({ connection, state: "running", at: new Date(now).toISOString() }));
  const save = () => store.set("lookback", JSON.stringify(runs));
  save();
  for (const r of runs) {
    void kernel.call("POST", "/v1/events/reconcile", { connection: r.connection, since }).then(
      (a: { run?: string; posted?: number; complete?: boolean }) => { Object.assign(r, { state: "done", run: a.run, posted: a.posted ?? 0, complete: a.complete === true }); save(); },
      (e: Error & { status?: number }) => { Object.assign(r, { state: "failed", error: e.status === 403 || e.status === 404 ? "this source can't replay" : String(e.message).slice(0, 200) }); save(); log("look-back not run", { connection: r.connection, err: String(e.message).slice(0, 200) }); },
    );
  }
  return runs;
}
export const lookbackRuns = (store: Store): LookbackRun[] => JSON.parse(store.get("lookback") ?? "[]");
