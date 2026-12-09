import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

/**
 * Why no enabled app answers to `name`. An app whose module is not loaded right now (restarting, or refused) is unavailable, which a
 * caller must not read as the app being gone; only an app no enabled row names is "no enabled app".
 */
export async function appGone(store: Store, ws: WorkspaceId, name: string): Promise<string> {
  const { rows } = await store.pool.query(
    "select a.module, m.state from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.enabled where a.workspace_id = $1 and a.name = $2",
    [ws, name],
  );
  const r = rows[0];
  return r && r.state !== "loaded" ? `app ${name} is unavailable right now: its module ${String(r.module)} isn't loaded (it is restarting or was refused), so this says nothing of the app itself: try again shortly` : `no enabled app ${name}`;
}

/** What a caller is told of an app no deploy has landed on yet (the cutover starts a new deploy history): unknown, not stopped. */
export const FIRST_DEPLOY_PENDING = "has no generation on this core yet: a stateless app deploys itself within a few minutes of the cutover, so ask again shortly (a stateful app is deployed by its owner)";
