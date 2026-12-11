import { z, type HostApi } from "@aidenhq/core-sdk";

const Answer = z.union([z.object({ kind: z.literal("ok"), result: z.unknown() }), z.object({ kind: z.string(), why: z.string().optional() }).loose()]);

/** One of the github module's granted reads, as the Maintainer: its result, or the refusal's words thrown. */
export async function github(ctx: HostApi, tool: string, args: unknown): Promise<unknown> {
  const a = Answer.parse(await ctx.tools.call("github", tool, args));
  if (a.kind !== "ok") throw new Error(`${tool}: ${a.kind}${"why" in a && a.why ? ` (${a.why})` : ""}`);
  return "result" in a ? a.result : undefined;
}
