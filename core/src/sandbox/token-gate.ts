import type { Store } from "../store/index.ts";
import type { SandboxCaller } from "./token.ts";

/**
 * Legacy's caller checks for a run's GitHub read token (kernel jobtools.ts `gitToken`), beyond a check job's and an untrusted
 * task's: the agent's module is third-party (the sandboxed tier reads outside text, so a token is a write reach outside its grants),
 * the run is scoped to a recipe's tools (it has only those), and autonomy is off. The reason it refuses, or undefined.
 */
export function gitTokenGate(store: Store, autonomy: (ws: string) => unknown): (c: SandboxCaller) => Promise<string | undefined> {
  return async (c) => {
    if (autonomy(c.ws) === "off") return "autonomy is off: an agent's run gets no GitHub token until the owner turns it on";
    const agent = c.ref?.agent;
    if (agent) {
      const m = await store.pool.query("select 1 from core.agents a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module where a.workspace_id = $1 and a.id = $2 and m.tier = 'third-party'", [c.ws, agent]);
      if (m.rowCount) return "this agent's module is third-party: its runs get no GitHub token";
    }
    if (c.item) {
      const s = await store.pool.query(
        `select 1 from core.work_items wi join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev
         where wi.workspace_id = $1 and wi.id = $2 and n.tools is not null limit 1`,
        [c.ws, c.item],
      );
      if (s.rowCount) return "a scoped recipe run gets no GitHub token: it has only its recipe's tools";
    }
    return undefined;
  };
}
