import { AsyncLocalStorage } from "node:async_hooks";
import type { Absurd, ClaimedTask } from "absurd-sdk";
import type { Store } from "../store/index.ts";
import { liveKicks } from "../work/loop.ts";

export const WAKE = "core_wake";

// The claim an execution runs under, scoped to that execution: a reclaim of the same task while the old run unwinds never shares it.
export const claimScope = new AsyncLocalStorage<ClaimedTask>();

// startWorker has no wake hook, so this is our own claim loop: a NOTIFY hint (or a reconnect) drains claims at once, and a
// backstop poll catches a hint that never arrived.
export async function wakeLoop(
  store: Store,
  absurd: Absurd,
  o: { lease: number; concurrency: number; backstopMs: number },
): Promise<{ pause(): void; stop(): Promise<void> }> {
  let running = true;
  let hinted = true; // a hint that lands mid-scan is latched, never lost
  let wake: (() => void) | undefined;
  const kick = () => {
    hinted = true;
    wake?.();
  };
  const listener = await store.listen(WAKE, { notify: kick, reconnected: kick });
  liveKicks.add(kick);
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
          const p: Promise<void> = claimScope
            .run(t, () => absurd.executeTask(t, o.lease, { fatalOnLeaseTimeout: true }))
            .catch((err: unknown) => console.error("engine: run failed outside its handler", err))
            .finally(() => {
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
  // `pause` only stops claiming (a drain on SIGTERM); `stop` also waits for in-flight steps.
  const pause = () => {
    liveKicks.delete(kick);
    running = false;
    wake?.();
  };
  return {
    pause,
    async stop() {
      pause();
      await loop;
      await Promise.allSettled(inflight);
      await listener.close();
    },
  };
}
