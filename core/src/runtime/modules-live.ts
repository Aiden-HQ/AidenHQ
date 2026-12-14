import { randomUUID } from "node:crypto";
import { append } from "../events/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import { serialLane } from "../proc/index.ts";
import type { Store } from "../store/index.ts";
import { backoff } from "@aidenhq/core-sdk";

/**
 * The owner's module on/off applied while the kernel runs: each settings notice (and the scheduler's pass, the
 * backstop) has the host converge on the `module.changed` revisions since its load, then `changed` gets the modules it
 * started or stopped. One pass at a time; the first runs as soon as the listener is up, so nothing saved during the
 * load is missed. `close` waits for the pass in flight.
 */
const RETRY_MS = 2_000;
const RETRY_MAX_MS = 60_000;

export async function startModuleConvergence(store: Store, host: ModuleHost, changed: (modules: string[]) => Promise<void>) {
  let closed = false;
  // Modules started or stopped whose subscriptions and sources are not updated yet: kept until `changed` succeeds.
  const owed = new Set<string>();
  // Back off while a module keeps failing (an unreachable repository), so an outage is not hammered every 2 s. One retry is
  // pending at a time: a settings notice or the scheduler's kick during an outage runs a pass, never another chain of retries.
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const pass = async () => {
    if (closed) return;
    const r = await host.converge();
    for (const n of r.changed) owed.add(n);
    // A module that failed (another kernel process publishing it at the same moment) is tried again shortly.
    if (r.retry) {
      if (!retry) {
        retry = setTimeout(() => {
          retry = undefined;
          void kick();
        }, backoff(failures++, { firstMs: RETRY_MS, maxMs: RETRY_MAX_MS }));
        retry.unref();
      }
    } else {
      failures = 0;
      clearTimeout(retry);
      retry = undefined;
    }
    if (!owed.size) return;
    const names = [...owed];
    await changed(names);
    // The Board's open tabs hear it (the fleet view), once the modules run as their rows say.
    await store.tx((tx) => append(tx, host.registry.ws, { source: "modhost", sourceId: `module.live:${randomUUID()}`, kind: "module.live", actor: { kind: "system" }, body: { modules: names } }));
    for (const n of names) owed.delete(n);
  };
  const lane = serialLane("modhost: converging the modules on their revisions", () => pass().then(() => false));
  const kick = lane.kick;
  const sub = await store.listen("core_settings", { notify: (ws) => void (ws === host.registry.ws && kick()), reconnected: () => void kick() });
  void kick();
  return {
    kick,
    async close() {
      closed = true;
      clearTimeout(retry);
      await sub.close();
      await lane.close();
    },
  };
}
