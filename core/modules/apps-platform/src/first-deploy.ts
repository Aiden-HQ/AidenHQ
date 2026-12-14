import { z, type HostApi } from "@aidenhq/core-sdk";

const AutoDeploying = z.array(z.object({ app: z.string(), first: z.boolean() }));

/** What a caller is told of an app with no generation on this core: the cutover starts a new deploy history, so an app the reconciler
 * gives a first deploy (`apps.auto_deploying`'s `first`) is unknown for a few minutes, and any other (stateful, or built from no
 * repository) needs a deploy. */
export async function pendingFirstDeploy(ctx: HostApi, name: string): Promise<string> {
  const auto = AutoDeploying.parse(await ctx.host("apps.auto_deploying", {})).some((a) => a.app === name && a.first);
  return auto
    ? "has no generation on this core yet: it deploys itself within a few minutes, so ask again shortly"
    : "has no generation on this core yet and does not deploy itself: deploy it (app_deploy, or app_deploy_stateful for a stateful app)";
}

/** Whether no generation of the app was ever recorded on this core. */
export async function neverDeployed(ctx: HostApi, name: string): Promise<boolean> {
  return (await ctx.db.query("select 1 from deploys where app = $1 limit 1", [name])).rows.length === 0;
}
