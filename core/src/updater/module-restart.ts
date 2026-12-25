// The restart verb: one compose service recreated, and back only once compose reports it up (healthy, for a service with a
// healthcheck) and it holds its networks again. Every wait has the same deadline, so a hung Docker daemon never keeps the lock.
import { z } from "zod";
import { RestartUnknown } from "./api.ts";
import type { Exec } from "./host.ts";
import { Refused } from "./manifest.ts";

export const RESTART_MS = 5 * 60_000;
/** Module networks are the updater's (`joinModuleNetworks`), never the launcher's sweep: a kernel restart rejoins them itself. */
const MODULE_NETWORK = /^aidenhq-(mod|isolated)-/;

export function serviceRestart(d: { exec: Exec; compose: string[]; joinModuleNetworks(): Promise<void>; before?(service: string): Promise<void>; now?: () => number; sleep?: (ms: number) => Promise<unknown>; deadlineMs?: number }) {
  const { exec, compose } = d;
  // A monotonic clock: a host clock step never turns a cut-off recreate into a refusal.
  const now = d.now ?? (() => performance.now());
  const sleep = d.sleep ?? Bun.sleep;
  const deadline = d.deadlineMs ?? RESTART_MS;
  // `all`: a stopped container too (a replacement that exited before `--wait` returned is still the replacement).
  const idOf = async (service: string, all = false): Promise<string | null> => {
    const ps = await exec([...compose, "ps", ...(all ? ["--all"] : []), "-q", service], { timeoutMs: 30_000 });
    return ps.code === 0 ? (ps.out.trim().split("\n")[0] ?? "") : null;
  };
  // A compose recreate keeps only the networks the compose file declares; the launcher attaches app networks (and the gate's
  // canary networks) by hand and rejoins them on its sweep.
  const networksOf = async (service: string): Promise<string[] | null> => {
    const id = await idOf(service);
    if (id === null) return null;
    if (!id) return [];
    const r = await exec(["docker", "inspect", "--format", "{{json .NetworkSettings.Networks}}", id], { timeoutMs: 30_000 });
    if (r.code !== 0) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(r.out || "{}");
    } catch {
      return null;
    }
    const parsed = z.record(z.string(), z.unknown()).nullable().safeParse(raw);
    return parsed.success ? Object.keys(parsed.data ?? {}) : null;
  };
  // The kernel records the restart as done when this returns, so the service is only back once the launcher's sweep has
  // rejoined the networks it held. A network whose run ended during the recreate is gone on purpose.
  const rejoin = async (service: string, before: string[], at: number): Promise<void> => {
    for (;;) {
      const networks = await networksOf(service);
      if (!networks) throw new RestartUnknown(`restarting ${service} may have happened, but the networks it holds could not be read`);
      const held = new Set(networks);
      const missing = before.filter((network) => !held.has(network));
      const gone = new Set<string>();
      for (const network of missing) {
        const r = await exec(["docker", "network", "inspect", network], { timeoutMs: 10_000 });
        if (r.code !== 0 && /no such network/i.test(r.err)) gone.add(network);
      }
      if (!missing.some((network) => !gone.has(network))) return;
      if (now() - at >= deadline) throw new RestartUnknown(`restarting ${service} took over ${deadline / 60_000} minutes to rejoin its networks: it may have restarted`);
      await sleep(1_000);
    }
  };
  return async (service: string): Promise<void> => {
    await d.before?.(service);
    const at = now();
    const was = await idOf(service, true);
    const before = await networksOf(service);
    if (!before) throw new Refused(`restarting ${service} failed: the networks it holds could not be read`);
    // `--wait` returns once the service is healthy (a healthcheck) or running (none). Raced on its own timer too: a Compose plugin
    // that outlives the killed CLI and holds its pipes never keeps the lock.
    const up = [...compose, "up", "-d", "--force-recreate", "--no-deps", "--wait", "--wait-timeout", String(Math.floor(deadline / 1000)), service];
    const r = await Promise.race([exec(up, { timeoutMs: deadline }), sleep(deadline + 5_000).then(() => null)]);
    if (r?.code === 0) {
      // Readiness gets its own window: a slow recreate must not leave it less than the launcher's sweep needs.
      const ready = now();
      // A recreated kernel starts without its module networks: they are joined here, as after any `up`.
      // A failed join is logged (the health loop's minute sweep joins again); one cut off by the deadline may still be running.
      if (service === "kernel") {
        const join = d.joinModuleNetworks().then(() => true, (e: unknown) => (console.error("updater: joining the kernel to the module networks failed", e), true));
        if (!(await Promise.race([join, sleep(deadline).then(() => false)]))) throw new RestartUnknown(`restarting kernel took over ${deadline / 60_000} minutes to join its module networks: it may have restarted`);
      }
      await rejoin(service, before.filter((network) => !MODULE_NETWORK.test(network)), ready);
      return;
    }
    if (!r || now() - at >= deadline) throw new RestartUnknown(`restarting ${service} took over ${deadline / 60_000} minutes and was cut off: it may have restarted`);
    // A failed `--wait` may come after the recreate (the new container never became healthy): that restart happened.
    const after = await idOf(service, true);
    if (was === null || after === null || after !== was) throw new RestartUnknown(`restarting ${service} recreated it, but it did not come up: ${(r.err || r.out).trim().slice(0, 300)}`);
    throw new Refused(`restarting ${service} failed: ${(r.err || r.out).trim().slice(0, 300)}`);
  };
}
