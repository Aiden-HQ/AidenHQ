import type { HostApi } from "@aidenhq/core-sdk";

// An app with no generation on this core yet is unknown, not down: a cutover starts a fresh deploy history (legacy-import drops
// the old `deploys`) and the reconcile pass files the first deploy for every stateless app a minute or so later. Until its row
// exists every read of the app would otherwise collapse "nothing here yet" into "it stopped". These helpers name that state on
// the tools, and FIRST_DEPLOY_S is how long the health tick lets a first deploy take before it raises it.

/** How long a stateless app's first deploy may take before the health tick raises `first_deploy_stalled`. */
export const FIRST_DEPLOY_S = 10 * 60;

/** What app_status and app_list show for an enabled, declared app with no deploy on this core yet. */
export const awaiting = (name: string) => ({ state: "pending" as const, detail: `app ${name} has no deploy on this core yet: awaiting its first deploy` });

/** One line a tool says of that state: not running *yet*, never a confirmed outage. */
export const awaitingDetail = (name: string) => `app ${name} has no deploy on this core yet: it awaits its first deploy, so it is not running yet (not a confirmed outage)`;

/** Whether the app has any generation on this core yet (a deploy, restart or rollback record). */
export async function deployed(ctx: HostApi, name: string): Promise<boolean> {
  return (await ctx.db.query("select 1 from deploys where app = $1 limit 1", [name])).rowCount > 0;
}

// The kernel's refusals that mean "not ready", not "does not exist": the registry (core/src/runtime/app-*.ts) names an app
// whose module is not loaded this way, and a routed app with no address is "not running".
const NOT_READY = / is not ready: /;
const NOT_RUNNING = / isn't running/;
const FIRST_PENDING = /has no deploy on this core yet/;
export const isNotReady = (why: string) => NOT_READY.test(why);
export const isNotRunning = (why: string) => NOT_RUNNING.test(why);
export const isFirstPending = (why: string) => FIRST_PENDING.test(why);

/**
 * What the kernel's "no deploy on this core yet" refusal really is, from the app's own history: awaiting its first deploy, or a
 * first deploy that started and did not get running (core.apps.gen stays null until a generation routes, so the kernel's line
 * alone cannot tell them apart).
 */
export async function notRunningDetail(ctx: HostApi, name: string): Promise<string> {
  const { rows } = await ctx.db.query("select gen, state from deploys where app = $1 order by gen desc limit 1", [name]);
  const last = rows[0];
  if (!last) return awaitingDetail(name);
  return `app ${name}'s generation ${String(last.gen)} did not get running (${String(last.state)}): it serves no address, so it is not running`;
}
