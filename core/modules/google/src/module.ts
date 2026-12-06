import { defineModule, z, type HostApi, type ModuleDef } from "@aidenhq/core-sdk";
import { calendarReads } from "./calendar.ts";
import { client, Refused, type Api } from "./client.ts";
import type { Ctx, Read, Write } from "./tool.ts";
import { docsReads } from "./docs.ts";
import { calendarWrites } from "./calendar-writes.ts";
import { fileWrites } from "./file-writes.ts";
import { gmailReads } from "./gmail.ts";
import { gmailWrites } from "./gmail-writes.ts";

// The google module's code: every tool of the `google_workspace` connection. A read runs here with the invocation's own
// credential; a write is a plan (the requests the kernel checks against the signed arguments and then sends itself).

export const CONNECTION = "google_workspace";

/** The owner's clock, for `day` bounds and today's events; the module's setting once phase 5 binds live values. */
const TIMEZONE = "UTC";

export function google(api: Api, o: { timezone?: string } = {}): ModuleDef {
  const reads: Record<string, Read> = { ...calendarReads, ...gmailReads, ...docsReads };
  const writes: Record<string, Write> = { ...calendarWrites, ...gmailWrites, ...fileWrites };
  const ctxOf = (ctx: HostApi): Ctx => ({ g: client(ctx, api), ctx, timezone: o.timezone ?? TIMEZONE });
  // A refusal is the agent's to read; Google's own errors pass through with their status in the words.
  const words = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (err) {
      if (err instanceof Refused) throw new Error(err.message);
      throw err;
    }
  };
  const describe = (t: Read | Write) => ({ description: t.description, input_schema: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) });
  return defineModule({
    tools: { [CONNECTION]: Object.fromEntries(Object.entries(reads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.run(t.input.parse(input), ctxOf(ctx)))])) },
    plans: { [CONNECTION]: Object.fromEntries(Object.entries(writes).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.plan(t.input.parse(input), ctxOf(ctx)))])) },
    hooks: {
      tools: () => ({ [CONNECTION]: Object.fromEntries([...Object.entries(reads), ...Object.entries(writes)].map(([name, t]) => [name, describe(t)])) }),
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
