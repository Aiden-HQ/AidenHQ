// The worker entry: the module's tools (main.ts) plus its cutover import op and its subscribers, which live apart so the tools
// file stays the tools' alone.
import { defineModule, z, type HostApi } from "@aidenhq/core-sdk";
import { healthTick } from "./health.ts";
import { proposeIdentities } from "./people.ts";
import { onGithub, onPreviews } from "./previews.ts";
import { onPush } from "./reconcile.ts";
import legacyImport from "./legacy-import.ts";
import tools from "./main.ts";

// `subscriber:apps-platform.<handler>`: pull request previews (previews.ts).
const Tick = z.object({ position: z.string(), kind: z.string(), body: z.object({ name: z.string() }).loose() });
// The module's one tick subscription: a `previews` tick runs the preview pass, a `health` tick the periodic health look, a
// `people` tick the hourly identity proposal pass (people.ts).
const Events = z.object({ events: z.array(z.unknown()) }).catch({ events: [] });
const isPush = (e: unknown) => z.object({ kind: z.literal("push") }).safeParse(e).success;
const subscribers: Record<string, (input: unknown, ctx: HostApi) => Promise<unknown>> = {
  // The change feed: a branch move leaves the apps' deploy asks (reconcile.ts); its PR events keep the previews.
  on_github: async (input, ctx) => {
    const events = Events.parse(input).events;
    await onPush(events, ctx);
    return onGithub({ events: events.filter((e) => !isPush(e)) }, ctx);
  },
  // The local code host's merges.
  on_push: async (input, ctx) => (await onPush(Events.parse(input).events, ctx), []),
  on_previews: async (input, ctx) => {
    const ticks = (name: string) =>
      Events.parse(input).events.flatMap((e) => {
        const t = Tick.safeParse(e);
        return t.success && t.data.body.name === name ? [t.data] : [];
      });
    // The health look goes first, on its own: a slow preview or people pass never delays an outage look.
    const last = ticks("health").at(-1);
    const health = last ? await healthTick(ctx, last.position) : [];
    const owed = await onPreviews(input, ctx);
    // A pass that fails (a source's users unreadable) is retried on the next tick, as legacy's was, without holding up the others.
    if (ticks("people").length) await proposeIdentities(ctx).catch((err: unknown) => console.error(`apps-platform: people proposal pass failed: ${String(err).slice(0, 300)}`));
    return [...health, ...owed];
  },
};

export default defineModule({
  ...tools,
  ops: {
    ...tools.ops,
    legacy_import: legacyImport,
    subscriber: (rest, input, ctx) => {
      const fn = subscribers[rest.replace(/^apps-platform\./, "")];
      if (!fn) throw new Error(`apps-platform has no subscriber ${rest}`);
      return fn(input, ctx);
    },
  },
});
