// The worker entry: the module's tools (main.ts) plus its cutover import op and its subscribers, which live apart so the tools
// file stays the tools' alone.
import { defineModule, z, type HostApi } from "@aidenhq/core-sdk";
import { onCore } from "./builds.ts";
import { healthTick } from "./health.ts";
import { proposeIdentities } from "./people.ts";
import { onGithub, onPreviews } from "./previews.ts";
import { DUE } from "./util.ts";
import { onPush, reconcileTick } from "./reconcile.ts";
import tools from "./main.ts";

// `subscriber:apps-platform.<handler>`: pull request previews (previews.ts).
const Tick = z.object({ position: z.string(), kind: z.string(), body: z.object({ name: z.string() }).loose() });
// The module's one work subscription: a `previews` tick or `apps-platform.due` runs the preview pass, a `health` tick or `apps-platform.due`
// the reconcile pass, a `health` tick the periodic health look, a `people` tick the hourly identity proposal pass (people.ts).
const Events = z.object({ events: z.array(z.unknown()) }).catch({ events: [] });
const isPush = (e: unknown) => z.object({ kind: z.literal("push") }).safeParse(e).success;
const subscribers: Record<string, (input: unknown, ctx: HostApi) => Promise<unknown>> = {
  // The change feed, database only (an event handler makes no outbound call): a branch move leaves the apps' deploy asks
  // (reconcile.ts) and its PR events keep the previews, and `apps-platform.due` asks `on_previews` to file and run them.
  on_github: async (input, ctx) => {
    const events = Events.parse(input).events;
    const owed = [...(await onPush(events, ctx)), ...(await onGithub({ events: events.filter((e) => !isPush(e)) }, ctx))];
    // One ask for the pass is enough; every other effect (a note a delivery before the upgrade stored) is kept.
    const ask = owed.filter((e) => e.kind === "emit").at(-1);
    return [...owed.filter((e) => e.kind !== "emit"), ...(ask ? [ask] : [])];
  },
  // The local code host's merges.
  on_push: async (input, ctx) => onPush(Events.parse(input).events, ctx),
  // A cancelled task's unfinished build records go.
  on_core: onCore,
  on_previews: async (input, ctx) => {
    const ticks = (name: string) =>
      Events.parse(input).events.flatMap((e) => {
        const t = Tick.safeParse(e);
        return t.success && t.data.body.name === name ? [t.data] : [];
      });
    const last = ticks("health").at(-1);
    const asked = Events.parse(input).events.some((e) => z.object({ kind: z.literal(DUE) }).safeParse(e).success);
    // The reconcile pass, once per delivery: the minute's health tick or a due ask files the deploys owed (in the background).
    if (last || asked) await reconcileTick(ctx);
    // The health look goes next, on its own: a slow preview or people pass never delays an outage look.
    const health = last ? await healthTick(ctx, last.position) : [];
    const owed = await onPreviews(input, ctx);
    // A pass that fails (a source's users unreadable) is retried on the next tick without holding up the others.
    if (ticks("people").length) await proposeIdentities(ctx).catch((err: unknown) => console.error(`apps-platform: people proposal pass failed: ${String(err).slice(0, 300)}`));
    return [...health, ...owed];
  },
};

export default defineModule({
  ...tools,
  ops: {
    ...tools.ops,
    subscriber: (rest, input, ctx) => {
      const fn = subscribers[rest.replace(/^apps-platform\./, "")];
      if (!fn) throw new Error(`apps-platform has no subscriber ${rest}`);
      return fn(input, ctx);
    },
  },
});
