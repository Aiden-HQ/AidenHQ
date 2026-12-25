import { authNeedOf, callNow, defineModule, describeTool, isRefused, readSetting, sourceOps, z, type HostApi, type ModuleDef } from "@aidenhq/core-sdk";
import { permanentHttpStatus } from "@aidenhq/core-sdk/official";
import { calendarReads } from "./calendar.ts";
import { client, gmailRoot, GoogleApiError, Profile, rateLimited, Refused, type Api } from "./client.ts";
import type { Ctx, Read, Write } from "./tool.ts";
import { docsReads } from "./docs.ts";
import { calendarWrites } from "./calendar-writes.ts";
import { outsideReads, outsideWrites } from "./calendar-outside.ts";
import { fileWrites } from "./file-writes.ts";
import { gmailReads } from "./gmail.ts";
import { gmailWrites, summonReads } from "./gmail-writes.ts";
import { parseAddresses } from "./mail-map.ts";
import { docsSource, gmailSource, labelNames } from "./source.ts";
import { SUMMARIES, summaryTools } from "./summaries.ts";

// The google module's code: every tool of the `google_workspace` connection. A read runs here with the invocation's own
// credential; a write is a plan (the requests the kernel checks against the signed arguments and then sends itself).

export const CONNECTION = "google_workspace";

const ZoneList = z.object({ timeZone: z.string() }).loose();

export function google(api: Api): ModuleDef {
  const reads: Record<string, Read> = { ...calendarReads, ...outsideReads, ...gmailReads, ...summonReads, ...docsReads };
  const writes: Record<string, Write> = { ...calendarWrites, ...outsideWrites, ...gmailWrites, ...fileWrites };
  const ctxOf = (ctx: HostApi): Ctx => {
    const g = client(ctx, api);
    const once = <T>(f: () => Promise<T>) => {
      let p: Promise<T> | undefined;
      return () => (p ??= f());
    };
    const owner = once(async () => (await g.get(Profile, `${gmailRoot(g)}/profile`)).emailAddress);
    // UTC when Google will not say (scope missing, setting unreadable): a clock is better late than a refused read.
    const zone = once(() => g.get(ZoneList, `${api.www}/calendar/v3/calendars/primary/events`, { maxResults: 1, fields: "timeZone" }).then((s) => s.timeZone, () => "UTC"));
    return { g, ctx, zone, owner };
  };
  // The two sources this connection feeds the runner: the mailbox's events and Drive's changes. The agent addresses are the owner's live setting.
  const sources = sourceOps({
    gmail: gmailSource({ now: callNow, api, addresses: async (ctx) => parseAddresses(await readSetting(ctx, "google_agent_addresses")), labels: async (ctx) => labelNames(await ctx.host("points.read", { point: "labels" })) }),
    docs: docsSource({ now: callNow, api }),
  });
  // A write's hook or plan reads Google before the kernel checks and sends it: a permanent Google refusal (or a lapsed
  // sign-in) is the module's own refusal, so a subscription records it instead of retrying the same batch forever.
  const refusalOf = (err: unknown): Refused | undefined => {
    if (isRefused(err)) return err;
    if (err instanceof GoogleApiError && permanentHttpStatus(err.status) && !rateLimited(err)) return new Refused(err.message);
    const need = authNeedOf(err);
    return need ? new Refused(need.message) : undefined;
  };
  return defineModule({
    ops: { source: sources },
    tools: {
      [CONNECTION]: Object.fromEntries(Object.entries(reads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => t.run(input, ctxOf(ctx))])),
      [SUMMARIES]: Object.fromEntries(Object.entries(summaryTools).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => t.run(input, ctx)])),
    },
    plans: {
      [CONNECTION]: Object.fromEntries(
        Object.entries(writes).map(([name, t]) => [
          name,
          async (input: unknown, ctx: HostApi) => {
            try {
              return await t.plan(input, ctxOf(ctx));
            } catch (err) {
              throw refusalOf(err) ?? err;
            }
          },
        ]),
      ),
    },
    hooks: {
      tools: () => ({
        [CONNECTION]: Object.fromEntries([...Object.entries(reads), ...Object.entries(writes)].map(([name, t]) => [name, describeTool(t)])),
        [SUMMARIES]: Object.fromEntries(Object.entries(summaryTools).map(([name, t]) => [name, describeTool(t)])),
      }),
      args: async (input, ctx) => {
        const c = z.object({ connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), recheck: z.boolean().optional() }).safeParse(input);
        const fill = c.success && c.data.connection === CONNECTION ? writes[c.data.tool]?.args : undefined;
        if (!c.success || !fill) return {};
        try {
          return { args: await fill(c.data.args, ctxOf(ctx), c.data.recheck) };
        } catch (err) {
          const refused = refusalOf(err);
          if (refused) return { refuse: refused.message };
          throw err;
        }
      },
    },
  });
}
