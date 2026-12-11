import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { SandboxCaller } from "./token.ts";

/** Whether the run's agent belongs to a third-party module: its runs get no GitHub read route (token or bundle). */
export async function thirdPartyAgent(store: Pick<Store, "pool">, c: Pick<SandboxCaller, "ws" | "item">): Promise<boolean> {
  if (!c.item) return false;
  const { rowCount } = await store.pool.query(
    `select 1 from core.work_items wi join core.agents a on a.workspace_id = wi.workspace_id and a.id = wi.agent_id
       join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
     where wi.workspace_id = $1 and wi.id = $2 and m.tier = 'third-party'`,
    [c.ws, c.item],
  );
  return Boolean(rowCount);
}

/**
 * Legacy's caller checks for a run's GitHub read token (kernel jobtools.ts `gitToken`), beyond a check job's and an untrusted
 * task's: autonomy is not on (anything but tier0 or full reads as off, as the settings reader does), the work item's agent belongs to
 * a third-party module (the sandboxed tier reads outside text, so a token is a write reach outside its grants), or the run is scoped
 * to a recipe's tools (its task's, or an input's: it has only those). The reason it refuses, or undefined.
 * Autonomy gates authority, so `autonomy` reads it from its row in this call's own transaction, never a view a save may
 * not have reached yet. [R:core.settings-revisions]
 */
export function gitTokenGate(store: Store, autonomy: (tx: Tx, ws: WorkspaceId) => Promise<string>): (c: SandboxCaller) => Promise<string | undefined> {
  return async (c) => {
    const level = await store.tx((tx) => autonomy(tx, c.ws));
    if (level !== "tier0" && level !== "full") return "autonomy is off: an agent's run gets no GitHub token until the owner turns it on";
    // Read from the work item, which holds its agent and task even between two attempts.
    if (!c.item) return "this run has no work item";
    if (await thirdPartyAgent(store, c)) return "this agent's module is third-party: its runs get no GitHub token";
    const scoped = await store.pool.query(
      `select 1 from core.work_items wi join core.tasks t on t.workspace_id = wi.workspace_id and t.id = wi.task_id
       where wi.workspace_id = $1 and wi.id = $2 and t.tools is not null
       union all
       select 1 from core.work_items wi join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev
       where wi.workspace_id = $1 and wi.id = $2 and n.tools is not null`,
      [c.ws, c.item],
    );
    return scoped.rowCount ? "a scoped recipe run gets no GitHub token: it has only its recipe's tools" : undefined;
  };
}
