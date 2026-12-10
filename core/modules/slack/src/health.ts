import type { HostApi } from "@aidenhq/core-sdk";

// The module's one `module.health` row (the fleet's settler reads it as `degraded_modules`). Two kinds of trouble feed it: an agent's own
// app that stopped connecting (src/agents.ts) and a Slack delivery that was not stored, per link, until a later delivery of that link
// commits. In memory: a restarted worker starts clean and says `ok` once.
let apps: string[] = [];
// Whether `ok` follows an outage this process reported and every app it owed reconnecting: only then does it close an incident.
let appsRecovered = false;
const deliveries = new Map<string, string>();

const detail = (): string | undefined => {
  const parts = [
    ...(apps.length ? [`the own Slack app of ${apps.join(", ")} stopped connecting`] : []),
    ...[...deliveries].map(([link, why]) => `${link}: a Slack delivery was not stored (${why})`),
  ];
  return parts.length ? parts.join("; ").slice(0, 300) : undefined;
};

// Whether the row the fleet sees may differ from the state here (a publish failed): the next change or pass says it again.
let dirty = false;
export const unpublished = (): boolean => dirty;
/** Whether a delivery failure is outstanding: said again each pass, since any listener ending clears the module-wide row. */
export const outstanding = (): boolean => deliveries.size > 0;

// Publications are serialized and each says the state as it is when it is sent, so an older write can never land after a newer one.
let queue: Promise<unknown> = Promise.resolve();
export function publish(ctx: Pick<HostApi, "host">): Promise<void> {
  const run = queue.then(async () => {
    const d = detail();
    try {
      await ctx.host("module.health", d ? { state: "degraded", detail: d } : appsRecovered ? { state: "ok", evidence: "every agent's own Slack app that worked is connected again" } : { state: "ok" });
      dirty = false;
    } catch (err) {
      dirty = true;
      throw err;
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

export const setApps = (stuck: string[], recovered = false): void => void ((apps = stuck), (appsRecovered = recovered));

/** A delivery of `link` was not stored: the module is degraded with the reason until a delivery of that link commits. */
export async function deliveryFailed(ctx: Pick<HostApi, "host">, link: string, why: string): Promise<void> {
  if (deliveries.get(link) === why && !dirty) return;
  deliveries.set(link, why.slice(0, 120));
  await publish(ctx);
}

/** A delivery of `link` committed, or the link is retired (an app taken off the list, sockets no longer wanted): its failure no longer counts. */
export async function deliveryStored(ctx: Pick<HostApi, "host">, link: string): Promise<void> {
  if (deliveries.delete(link) || dirty) await publish(ctx);
}

export const forgetDeliveries = (): void => (deliveries.clear(), void (dirty = false));
