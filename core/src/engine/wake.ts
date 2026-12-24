import { AsyncLocalStorage } from "node:async_hooks";
import type { Absurd, ClaimedTask } from "absurd-sdk";
import type { DueClock } from "../proc/index.ts";
import type { Store } from "../store/index.ts";
import { log } from "../kinds/index.ts";

export const WAKE = "core_wake";

// The claim an execution runs under, scoped to that execution: a reclaim of the same task while the old run unwinds never shares it.
export const claimScope = new AsyncLocalStorage<ClaimedTask>();

// What `absurd.claim_task` would act on now: a run whose start, sleep, wait or retry time has come, and a claim that expired.
// (Our spawns set no cancellation rules, the one other thing it acts on.)
const CLAIMABLE = `(select 1 from absurd.r_runs r join absurd.t_runs t on t.task_id = r.task_id
    where r.state in ('pending', 'sleeping') and t.state in ('pending', 'sleeping', 'running') and r.available_at <= (select absurd.current_time()) limit 1)
  union all (select 1 from absurd.r_runs where state = 'running' and claim_expires_at <= (select absurd.current_time()) limit 1)`;

// startWorker has no wake hook, so this is our own claim loop: a NOTIFY hint (or a reconnect) drains claims at once, the due
// check finds what no hint announces, and once a minute it claims whatever the check said.
export async function wakeLoop(
  store: Store,
  absurd: Absurd,
  o: { lease: number; concurrency: number; clock: DueClock },
): Promise<{ pause(): void; stop(): Promise<void> }> {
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
      wake = () => {
        wake = undefined;
        resolve();
      };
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
            .catch((err: unknown) => log("error", "engine", "run failed outside its handler", err))
            .finally(() => {
              inflight.delete(p);
              kick();
            });
          inflight.add(p);
        }
      } catch (err) {
        log("error", "engine", "claim failed", err);
      }
      if (running && claimed === 0 && !hinted) await idle();
    }
  })();
  const lane = o.clock.lane("engine", [
    { name: "claims", when: () => inflight.size < o.concurrency, due: () => CLAIMABLE, run: async () => kick() },
    { name: "claim backstop", everyMs: 60_000, run: async () => kick() },
  ]);
  // `pause` only stops claiming (a drain on SIGTERM); `stop` also waits for in-flight steps.
  const pause = () => {
    running = false;
    wake?.();
  };
  return {
    pause,
    async stop() {
      pause();
      await lane.close();
      await loop;
      await Promise.allSettled(inflight);
      await listener.close();
    },
  };
}
