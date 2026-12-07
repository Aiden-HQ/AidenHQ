import { defineModule, z, type HostApi, type ModuleDef } from "@aidenhq/core-sdk";
import { client, GITHUB, Refused, type Api } from "./client.ts";
import { maintainerReads, maintainerWrites } from "./maintainer.ts";
import { linkReads, productReads, productWrites } from "./product.ts";
import { reads as coreReads } from "./reads.ts";
import { statusWrites } from "./status.ts";
import type { Ctx, Read, Write } from "./tool.ts";
import { sourceOp } from "./source-op.ts";
import { writes as coreWrites } from "./writes.ts";

// The github module's code: every tool of the `github` connection. A read runs here with the connection's credential; a
// write is a plan (the requests the kernel checks against the signed arguments and then sends itself). github_official is
// GitHub's own MCP server and needs no code here.

export const CONNECTION = "github";
const LINK = "github_report_link";

export function github(api: Api): ModuleDef {
  const reads: Record<string, Read> = { ...coreReads, ...productReads, ...maintainerReads };
  const writes: Record<string, Write> = { ...coreWrites, ...productWrites, ...maintainerWrites, ...statusWrites };
  const ctxOf = (ctx: HostApi): Ctx => ({ gh: client(ctx, api), ctx });
  // A refusal is the agent's to read; GitHub's own errors pass through with their status in the words.
  const words = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (err) {
      if (err instanceof Refused) throw new Error(err.message);
      throw err;
    }
  };
  const describe = (t: { description: string; input: z.ZodType }) => ({ description: t.description, input_schema: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) });
  return defineModule({
    // The github source (source-op.ts): decl, scopes, start, fetch.
    ops: { source: sourceOp },
    tools: {
      [CONNECTION]: Object.fromEntries(Object.entries(reads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.run(input, ctxOf(ctx)))])),
      [LINK]: Object.fromEntries(Object.entries(linkReads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.run(input, ctxOf(ctx)))])),
    },
    plans: { [CONNECTION]: Object.fromEntries(Object.entries(writes).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.plan(input, ctxOf(ctx)))])) },
    hooks: {
      tools: () => ({
        [CONNECTION]: Object.fromEntries([...Object.entries(reads), ...Object.entries(writes)].map(([name, t]) => [name, describe(t)])),
        [LINK]: Object.fromEntries(Object.entries(linkReads).map(([name, t]) => [name, describe(t)])),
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

export default github(GITHUB);
