import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { deliveryTrouble } from "./fleet-detector.ts";
import { openIncidents, raiseIncident, resolveIncident } from "./incidents.ts";
import { serialPass } from "../proc/index.ts";
import { DELIVERY, type ModuleGate } from "./subscribe/deliver.ts";
import type { WorkDeps } from "./tasks.ts";
import { log } from "../kinds/index.ts";

const QUIET_MS = 10 * 60_000;
const MODULE = "module:";

/** What the consumer measured of one module's delivery (in memory: since its start, or since the module's last incident closed). */
type DeliveryView = {
  slowest(module: string): { handler: string; kind: string; ms: number; events: number; outcome: string } | undefined;
  breachAt(module: string): Date | undefined;
  settled(module: string): void;
};

/**
 * Once a minute, apart from delivery: a module whose subscription is stopped behind a gap, holds events it set aside, or has an
 * event waiting over ten minutes gets one incident (producer `core:consumer`, cause `module:<name>`, no severity, so the fleet's
 * settler gets it and the owner is never paged), naming what is wrong and its slowest recent handler. It closes only when a full
 * look finds the module's subscriptions caught up, nothing set aside, and no broken delivery for ten minutes.
 */
export function startDeliveryHealth(store: Store, deps: WorkDeps, o: { ws: WorkspaceId; gate: ModuleGate; delivery: DeliveryView; ready: Promise<boolean>; heartbeat: (now?: Date) => Promise<void>; everyMs?: number }) {
  let closed = false;
  let wake: () => void = () => undefined;
  const stop = new Promise<false>((resolve) => (wake = () => resolve(false)));
  const check = async () => {
    // This kernel's boot must be on record before the first look, so a backlog queued while the kernel was down is not
    // counted as lag against uptime the kernel never had; a close before it lands cancels the wait.
    if (closed || !(await Promise.race([o.ready, stop]))) return;
    // Record the heartbeat before capturing now so a suspend mark written concurrently is at or before the check time.
    await o.heartbeat();
    const now = deps.now();
    const trouble = await store.tx((tx) => deliveryTrouble(tx, o.ws, now, o.gate));
    const open = new Map((await store.tx((tx) => openIncidents({ tx, ws: o.ws }, DELIVERY))).filter((i) => i.cause.startsWith(MODULE)).map((i) => [i.cause.slice(MODULE.length), i]));
    for (const [module, t] of trouble) {
      if (!t.why.length || open.has(module)) continue;
      const slow = o.delivery.slowest(module);
      const body = [
        `Module ${module}'s event delivery is not keeping up:`,
        ...t.why.map((w) => `- ${w}`),
        slow ? `Its slowest recent handler: ${slow.handler} (${slow.kind}), ${slow.ms} ms for ${slow.events} event(s), ${slow.outcome}.` : "Its handlers' times are not measured since the kernel started.",
        `Other modules are not held up. Fix it in the module (event handlers record and emit their own \`${module}.due\`; network, vendor and model calls run in that work pass), then the settler replays the set-aside events (fleet_operate \`replay_events\`) or starts a stopped handler again (\`resync_events\`).`,
      ].join("\n");
      await store
        .tx((tx) => raiseIncident({ ...deps, tx, ws: o.ws }, DELIVERY, { cause: `${MODULE}${module}`, episode: String(now.getTime()), title: `${module} is falling behind on its events`.slice(0, 200), body: body.slice(0, 4_000), facts: { module } }))
        .catch((err: unknown) => log("error", "delivery health", `raising ${module}'s incident failed`, err));
    }
    for (const [module, inc] of open) {
      const t = trouble.get(module);
      if (t?.why.length || t?.unknown) continue;
      // Quiet for ten minutes since the later of the last broken delivery seen and the incident's opening (its episode, on the
      // kernel's clock; a restart forgets the first).
      const opened = Number(inc.episode);
      const broke = Math.max(o.delivery.breachAt(module)?.getTime() ?? 0, Number.isFinite(opened) ? opened : Date.parse(inc.since));
      if (now.getTime() - broke < QUIET_MS) continue;
      const state = await store
        .tx((tx) => resolveIncident({ ...deps, tx, ws: o.ws }, DELIVERY, { cause: inc.cause, episode: inc.episode, evidence: `${module}'s subscriptions are caught up, nothing is set aside, and no delivery broke for ten minutes.` }))
        .catch((err: unknown) => {
          log("error", "delivery health", `resolving ${module}'s incident failed`, err);
          return undefined;
        });
      if (state === "closed") o.delivery.settled(module);
    }
  };
  const loop = serialPass("delivery health", check, o.everyMs ?? 60_000);
  return {
    check: loop.run,
    async close() {
      closed = true;
      wake();
      await loop.close();
    },
  };
}
