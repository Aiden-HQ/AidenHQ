// The worker entry: the module's tools (main.ts) plus its cutover import op and its subscribers, which live apart so the tools
// file stays the tools' alone.
import { defineModule, z, type HostApi } from "@aidenhq/core-sdk";
import { healthTick } from "./health.ts";
import { onGithub, onPreviews } from "./previews.ts";
import legacyImport from "./legacy-import.ts";
import tools from "./main.ts";

// `subscriber:apps-platform.<handler>`: pull request previews (previews.ts).
const Tick = z.object({ position: z.string(), kind: z.string(), body: z.object({ name: z.string() }).loose() });
// The module's one tick subscription: a `previews` tick runs the preview pass, a `health` tick the periodic health look.
const subscribers: Record<string, (input: unknown, ctx: HostApi) => Promise<unknown>> = {
  on_github: onGithub,
  on_previews: async (input, ctx) => {
    const owed = await onPreviews(input, ctx);
    const health = z.object({ events: z.array(z.unknown()) }).catch({ events: [] }).parse(input).events.flatMap((e) => {
      const t = Tick.safeParse(e);
      return t.success && t.data.body.name === "health" ? [t.data] : [];
    });
    const last = health.at(-1);
    return last ? [...owed, ...(await healthTick(ctx, last.position))] : owed;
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
