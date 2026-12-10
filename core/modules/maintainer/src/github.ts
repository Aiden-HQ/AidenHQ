import { parseRepos, z, type HostApi } from "@aidenhq/core-sdk";
import { Repos, type Repo } from "./shared.ts";

const Answer = z.union([z.object({ kind: z.literal("ok"), result: z.unknown() }), z.object({ kind: z.string(), why: z.string().optional() }).loose()]);

/** One of the github module's granted reads, as the Maintainer: its result, or the refusal's words thrown. */
export async function github(ctx: HostApi, tool: string, args: unknown): Promise<unknown> {
  const a = Answer.parse(await ctx.tools.call("github", tool, args));
  if (a.kind !== "ok") throw new Error(`${tool}: ${a.kind}${"why" in a && a.why ? ` (${a.why})` : ""}`);
  return "result" in a ? a.result : undefined;
}

/** The maintained repos as the Maintainer reads them: the github module's `maintainer_repos` setting through the shared parser, no tool call (an event delivery makes none). */
export async function maintainedRepos(ctx: HostApi): Promise<Repo[]> {
  const got = z.object({ maintainer_repos: z.object({ value: z.unknown() }).optional() }).parse(await ctx.host("settings.read", { keys: ["maintainer_repos"] }));
  return Repos.parse({ repos: parseRepos(got.maintainer_repos?.value) }).repos;
}
