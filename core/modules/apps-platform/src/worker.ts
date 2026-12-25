// The worker entry: the module's tools (main.ts) plus its cutover import op and its subscribers, which live apart so the tools
// file stays the tools' alone.
import { defineModule, isPassCut, PASS_RESERVE_MS, z, type HostApi } from "@aidenhq/core-sdk";
import { onCore } from "./builds.ts";
import { healthTick } from "./health.ts";
import { inPass } from "./pass.ts";
import { proposeIdentities } from "./people.ts";
import { onGithub, onPreviews, type Effect } from "./previews.ts";
import { DUE, due } from "./util.ts";
import { onPush, reconcileTick } from "./reconcile.ts";
import tools from "./main.ts";

// `subscriber:apps-platform.<handler>`: pull request previews (previews.ts).
const Tick = z.object({ position: z.string(), kind: z.string(), body: z.object({ name: z.string() }).loose() });
const DueBody = z.object({ health: z.literal(true).optional(), people: z.literal(true).optional() }).loose().catch({});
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
    const raw = Events.parse(input).events;
    const ticks = raw.flatMap((e) => {
      const t = Tick.safeParse(e);
      return t.success ? [t.data] : [];
    });
    const healthTickEvent = ticks.findLast((t) => t.body.name === "health");
    const peopleTick = ticks.some((t) => t.body.name === "people");
    const dues = raw.flatMap((e) => {
      const d = z.object({ position: z.string(), kind: z.literal(DUE), body: z.unknown() }).safeParse(e);
      return d.success ? [{ position: d.data.position, body: DueBody.parse(d.data.body) }] : [];
    });
    const dueHealth = dues.findLast((d) => d.body.health === true);
    const duePeople = dues.some((d) => d.body.people === true);
    const healthAnchor = healthTickEvent?.position ?? dueHealth?.position;
    const by = ctx.call.deadline() - PASS_RESERVE_MS;

    const order: ("reconcile" | "health" | "previews" | "people")[] = [];
    if (dueHealth) order.push("health");
    if (duePeople) order.push("people");
    if (healthTickEvent || dues.length) order.push("reconcile");
    if (healthTickEvent && !order.includes("health")) order.push("health");
    order.push("previews");
    if (peopleTick && !order.includes("people")) order.push("people");

    const effects: Effect[] = [];
    let reconcileMore = false;
    let healthMore = false;
    let previewsMore = false;
    let peopleMore = false;
    const hitDeadline = (sub: string) => console.error(`apps-platform: on_previews ${sub} hit its deadline`);
    for (const step of order) {
      if (step === "previews") {
        try {
          const result = await onPreviews(input, ctx, by);
          effects.push(...result.effects);
          if (result.more) {
            previewsMore = true;
            if (!inPass(ctx, by)) hitDeadline("previews");
          }
        } catch (err) {
          if (isPassCut(err)) {
            previewsMore = true;
            hitDeadline("previews");
          } else throw err;
        }
        continue;
      }
      if (!inPass(ctx, by)) {
        hitDeadline(step);
        if (step === "reconcile") reconcileMore = true;
        else if (step === "health") healthMore = true;
        else peopleMore = true;
        continue;
      }
      if (step === "reconcile") {
        try {
          if (await reconcileTick(ctx)) {
            reconcileMore = true;
            if (!inPass(ctx, by)) hitDeadline("reconcile");
          }
        } catch (err) {
          if (isPassCut(err)) {
            reconcileMore = true;
            hitDeadline("reconcile");
          } else throw err;
        }
      } else if (step === "health") {
        if (!healthAnchor) continue;
        try {
          const result = await healthTick(ctx, healthAnchor, Date.now(), by);
          effects.push(...result.effects);
          if (result.more) {
            healthMore = true;
            if (!inPass(ctx, by)) hitDeadline("health");
          }
        } catch (err) {
          if (isPassCut(err)) {
            healthMore = true;
            hitDeadline("health");
          } else throw err;
        }
      } else {
        try {
          const result = await proposeIdentities(ctx, by);
          if (result.more) {
            peopleMore = true;
            if (!inPass(ctx, by)) hitDeadline("people");
          }
        } catch (err) {
          if (isPassCut(err)) {
            peopleMore = true;
            hitDeadline("people");
          } else console.error(`apps-platform: people proposal pass failed: ${String(err).slice(0, 300)}`);
        }
      }
    }

    if (reconcileMore || healthMore || previewsMore || peopleMore) {
      const lastPosition = z.object({ position: z.string() }).safeParse(raw.at(-1)).data?.position;
      const anchor = dues.at(-1)?.position ?? ticks.at(-1)?.position ?? lastPosition;
      if (anchor) effects.push(due(anchor, { ...(healthMore ? { health: true as const } : {}), ...(peopleMore ? { people: true as const } : {}) }));
    }
    return effects;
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
