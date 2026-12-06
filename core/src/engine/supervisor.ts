import { SILENT, supervise as superviseProc } from "../proc/index.ts";

// Absurd's lease timer shares the worker's event loop, so a synchronously blocked loop needs a watchdog in another
// process: the child pings over IPC (`pingParent`), and silence for two leases gets it killed and restarted.
export function supervise(cmd: string[], o: { leaseSeconds: number; env?: Record<string, string> }) {
  const kills: { at: number; pid: number }[] = [];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...o.env })) if (v !== undefined) env[k] = v;
  const sup = superviseProc({ name: "engine", argv: cmd, env, cwd: process.cwd(), livenessMs: o.leaseSeconds * 1000, backoff: { firstMs: 1000, maxMs: 30_000 }, ipc: "node" });
  let pid = sup.pid();
  sup.on("up", () => { pid = sup.pid(); });
  sup.on("down", (why) => { if (why === SILENT && pid !== undefined) kills.push({ at: Date.now(), pid }); });
  return { kills, pid: () => sup.pid(), stop: () => sup.stop() };
}
