import type { HostApi } from "@aidenhq/core-sdk";

// The cutover starts a new deploy history, and every stateless app deploys itself once: until that lands an app has no generation on this
// core, which is unknown, not stopped.
export const PENDING_FIRST_DEPLOY = "has no generation on this core yet: a stateless app deploys itself within a few minutes of the cutover, so ask again shortly (a stateful app is deployed by its owner with app_deploy_stateful)";

/** Whether no generation of the app was ever recorded on this core. */
export async function neverDeployed(ctx: HostApi, name: string): Promise<boolean> {
  return (await ctx.db.query("select 1 from deploys where app = $1 limit 1", [name])).rows.length === 0;
}
