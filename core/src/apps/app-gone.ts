import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

/**
 * Why no enabled app answers to `name`. An app whose module is not loaded right now (restarting, or refused) is unavailable, which a
 * caller must not read as the app being gone; only an app no enabled row names is "no enabled app" (and so is one the caller may not act on).
 */
export async function appGone(store: Store, ws: WorkspaceId, name: string, may: (app: { owner: string }) => boolean): Promise<string> {
  const { rows } = await store.pool.query(
    "select a.module, a.owner, m.state from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.enabled where a.workspace_id = $1 and a.name = $2",
    [ws, name],
  );
  const r = rows[0];
  // The module's name and state are told only to a caller that may act on the app: anyone else learns only that no app answers.
  return r && may({ owner: String(r.owner) }) && r.state !== "loaded" ? `app ${name} is unavailable right now: its module ${String(r.module)} isn't loaded (it is restarting or was refused), so this says nothing of the app itself: try again shortly` : `no enabled app ${name}`;
}

/**
 * What a caller is told of an app with no routed generation: unknown, not stopped. `tried`: the module's deploy history holds a deploy of
 * it, so a deploy was attempted and did not get running (app_status shows why), and waiting would not change that. Otherwise only an app
 * the reconciler deploys itself (stateless, built from a repository: `apps.auto_deploying`) is told to wait; any other needs a deploy.
 */
export const firstDeployPending = (decl: { repo?: string | undefined; own_repo?: string | undefined; stateful?: boolean | undefined; auto_deploy?: boolean | undefined }, tried = false): string =>
  tried
    ? "has no live generation on this core: its first deploy did not get running (app_status shows why); fix that and deploy it again"
    : (decl.stateful !== true || decl.auto_deploy === true) && (decl.own_repo ?? decl.repo)
      ? "has no generation on this core yet: it deploys itself within a few minutes of the cutover, so ask again shortly"
      : "has no generation on this core yet and does not deploy itself: deploy it (app_deploy, or app_deploy_stateful for a stateful app)";
