import type { Absurd, ClaimedTask } from "absurd-sdk";
import type { Store } from "../store/index.ts";

export const WAKE = "core_wake";

// startWorker has no wake hook, so this is our own claim loop: a NOTIFY hint (or a reconnect) drains claims at once, and a
// backstop poll catches a hint that never arrived.
export async function wakeLoop(
  store: Store,
  absurd: Absurd,
  claims: Map<string, ClaimedTask>,
  o: { lease: number; concurrency: number; backstopMs: number },
): Promise<() => Promise<void>> {
  let running = true;
  let hinted = true; // a hint that lands mid-scan is latched, never lost
  let wake: (() => void) | undefined;
  const kick = () => {
    hinted = true;
    wake?.();
  };
  const listener = await store.listen(WAKE, { notify: kick, reconnected: kick });
  const inflight = new Set<Promise<void>>();
  const idle = () =>
    new Promise<void>((resolve) => {
      const t = setTimeout(done, o.backstopMs);
      function done() {
        clearTimeout(t);
        wake = undefined;
        resolve();
      }
      wake = done;
    });
  const loop = (async () => {
    while (running) {
      hinted = false;
      let claimed = 0;
      try {
        const free = o.concurrency - inflight.size;
        const tasks = free > 0 ? await absurd.claimTasks({ batchSize: free, claimTimeout: o.lease, workerId: `core-${process.pid}` }) : [];
        claimed = tasks.length;
        for (const t of tasks) {
          claims.set(t.task_id, t);
          const p: Promise<void> = absurd
            .executeTask(t, o.lease, { fatalOnLeaseTimeout: true })
            .catch((err: unknown) => console.error("engine: run failed outside its handler", err))
            .finally(() => {
              claims.delete(t.task_id);
              inflight.delete(p);
              kick();
            });
          inflight.add(p);
        }
      } catch (err) {
        console.error("engine: claim failed", err);
      }
      if (running && claimed === 0 && !hinted) await idle();
    }
  })();
  return async () => {
    running = false;
    wake?.();
    await loop;
    await Promise.allSettled(inflight);
    await listener.close();
  };
}
