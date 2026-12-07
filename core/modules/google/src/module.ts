import { callNow, defineModule, readSetting, sourceOps, z, type HostApi, type ModuleDef } from "@aidenhq/core-sdk";
import { calendarReads } from "./calendar.ts";
import { client, Refused, type Api } from "./client.ts";
import type { Ctx, Read, Write } from "./tool.ts";
import { docsReads } from "./docs.ts";
import { calendarWrites } from "./calendar-writes.ts";
import { fileWrites } from "./file-writes.ts";
import { gmailReads } from "./gmail.ts";
import { gmailWrites } from "./gmail-writes.ts";
import { parseAddresses } from "./mail-map.ts";
import { docsSource, gmailSource } from "./source.ts";
import { SUMMARIES, summaryTools } from "./summaries.ts";

// The google module's code: every tool of the `google_workspace` connection. A read runs here with the invocation's own
// credential; a write is a plan (the requests the kernel checks against the signed arguments and then sends itself).

export const CONNECTION = "google_workspace";

const Profile = z.object({ emailAddress: z.string() }).loose();
const ZoneList = z.object({ timeZone: z.string() }).loose();

export function google(api: Api): ModuleDef {
  const reads: Record<string, Read> = { ...calendarReads, ...gmailReads, ...docsReads };
  const writes: Record<string, Write> = { ...calendarWrites, ...gmailWrites, ...fileWrites };
  const ctxOf = (ctx: HostApi): Ctx => {
    const g = client(ctx, api);
    const once = <T>(f: () => Promise<T>) => {
      let p: Promise<T> | undefined;
      return () => (p ??= f());
    };
    const owner = once(async () => (await g.get(Profile, `${api.gmail}/gmail/v1/users/me/profile`)).emailAddress);
    // UTC when Google will not say (scope missing, setting unreadable): a clock is better late than a refused read.
    const zone = once(() => g.get(ZoneList, `${api.www}/calendar/v3/calendars/primary/events`, { maxResults: 1, fields: "timeZone" }).then((s) => s.timeZone, () => "UTC"));
    return { g, ctx, zone, owner };
  };
  // A refusal is the agent's to read; Google's own errors pass through with their status in the words.
  const words = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (err) {
      if (err instanceof Refused) throw new Error(err.message);
      throw err;
    }
  };
  const describe = (t: { description: string; input: z.ZodType }) => ({ description: t.description, input_schema: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) });
  // The two sources this connection feeds the runner: the mailbox's events and Drive's changes. The agent addresses are the owner's live setting.
  const sources = sourceOps({
    gmail: gmailSource({ now: callNow, api, addresses: async (ctx) => parseAddresses(await readSetting(ctx, "google_agent_addresses")) }),
    docs: docsSource({ now: callNow, api }),
  });
  return defineModule({
    // The Google setup's first choice (`setup:google.way`): where the OAuth client comes from. The choice writes nothing: every
    // way ends in the same two pasted values, and the answer names the way so the Board shows its own guidance.
    setup: { google: { way: (input) => ({ way: z.object({ value: z.enum(["organisation", "colleague", "create", "personal"]) }).parse(input).value }) } },
    ops: { source: sources },
    tools: {
      [CONNECTION]: Object.fromEntries(Object.entries(reads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.run(t.input.parse(input), ctxOf(ctx)))])),
      [SUMMARIES]: {
        doc_summaries: (input: unknown, ctx: HostApi) => summaryTools.doc_summaries.run(summaryTools.doc_summaries.input.parse(input), ctx),
        doc_summary_save: (input: unknown, ctx: HostApi) => summaryTools.doc_summary_save.run(summaryTools.doc_summary_save.input.parse(input), ctx),
      },
    },
    plans: { [CONNECTION]: Object.fromEntries(Object.entries(writes).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.plan(t.input.parse(input), ctxOf(ctx)))])) },
    hooks: {
      tools: () => ({
        [CONNECTION]: Object.fromEntries([...Object.entries(reads), ...Object.entries(writes)].map(([name, t]) => [name, describe(t)])),
        [SUMMARIES]: Object.fromEntries(Object.entries(summaryTools).map(([name, t]) => [name, describe(t)])),
      }),
      args: async (input, ctx) => {
        const c = z.object({ connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()) }).safeParse(input);
        const fill = c.success && c.data.connection === CONNECTION ? writes[c.data.tool]?.args : undefined;
        if (!c.success || !fill) return {};
        try {
          return { args: await fill(c.data.args, ctxOf(ctx)) };
        } catch (err) {
          if (err instanceof Refused) return { refuse: err.message };
          throw err;
        }
      },
    },
  });
}
