import { SILENT, supervise } from "../proc/index.ts";
import { LEASE_SECONDS } from "../runtime/index.ts";
import { DRAIN_MS, log } from "../kinds/index.ts";
import { openStore } from "../store/index.ts";
import { recordKernelStall } from "../work/index.ts";

// Absurd's lease timer shares the kernel's event loop, so a blocked loop is caught from this parent: silence for two leases
// kills the kernel and starts a new one. Any other exit ends this process with the kernel's code; compose restarts the container.
export function watchKernel(argv: string[], o: { livenessMs?: number; drainMs?: number } = {}): void {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const livenessMs = o.livenessMs ?? LEASE_SECONDS * 1000;
  const sup = supervise({ name: "kernel", argv, env, cwd: process.cwd(), livenessMs, backoff: { firstMs: 1000, maxMs: 30_000 }, ipc: "node", drainMs: o.drainMs ?? DRAIN_MS + 5_000 });
  sup.on("down", (why, code) => {
    if (why !== SILENT) process.exit(code ?? 1);
    log("error", "kernel", `${why}, restarting it`);
    // The watchdog outlives the kernel it kills: it writes the stall fact itself, so fleet_status shows the kill however
    // long the restarted kernel takes to beat (or if it never does). A missing DATABASE_URL (a bare local start) skips it.
    const url = process.env.DATABASE_URL;
    if (!url) return;
    const store = openStore(url);
    void recordKernelStall(store, { at: new Date(), ms: 2 * livenessMs, by: "watchdog", killed: true })
      .catch((err: unknown) => log("error", "kernel", "recording the kernel stall failed", err))
      .finally(() => void store.close().catch(() => undefined));
  });
  // The kernel drains on SIGTERM; with no kernel running (between restarts) there is nothing to wait for.
  const stop = () => void sup.stop().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
