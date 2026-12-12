import { SILENT, supervise } from "../proc/index.ts";
import { LEASE_SECONDS } from "../runtime/index.ts";
import { DRAIN_MS, log } from "../kinds/index.ts";

// Absurd's lease timer shares the kernel's event loop, so a blocked loop is caught from this parent: silence for two leases
// kills the kernel and starts a new one. Any other exit ends this process with the kernel's code; compose restarts the container.
export function watchKernel(argv: string[], o: { livenessMs?: number; drainMs?: number } = {}): void {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const sup = supervise({ name: "kernel", argv, env, cwd: process.cwd(), livenessMs: o.livenessMs ?? LEASE_SECONDS * 1000, backoff: { firstMs: 1000, maxMs: 30_000 }, ipc: "node", drainMs: o.drainMs ?? DRAIN_MS + 5_000 });
  sup.on("down", (why, code) => {
    if (why === SILENT) return log("error", "kernel", `${why}, restarting it`);
    process.exit(code ?? 1);
  });
  // The kernel drains on SIGTERM; with no kernel running (between restarts) there is nothing to wait for.
  const stop = () => void sup.stop().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
