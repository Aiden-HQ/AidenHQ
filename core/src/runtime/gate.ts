import { z } from "zod";
import { route, type Route } from "../board/index.ts";
import { refuse, type WorkspaceId } from "../kinds/index.ts";
import type { Gate } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";

const ROLE = /^[a-z][a-z0-9-]{1,30}$/;

/**
 * `app_session` (the owner MCP's tool, phase 3b Task 9): a session for the owner's own Claude on one running app, as one role
 * (admin by default), at most an hour. Its requests go to /mcp/apps/<app>/… with the token in X-AidenHQ-App-Session.
 */
export function appSessionRoute(d: { store: Store; ws: WorkspaceId; gate: Gate }): Route {
  return route({
    method: "POST",
    path: "/api/apps/:app/session",
    auth: "bearer",
    tool: "app_session",
    input: z.object({ role: z.string().regex(ROLE).refine((r) => r !== "blocked", "a role an app grants").optional() }),
    output: z.object({ token: z.string(), origin: z.string(), role: z.string(), expires_at: z.string() }),
    async handle({ user, params, input }) {
      const app = params.app ?? "";
      const { rows } = await d.store.pool.query(
        `select u.id, u.email, u.name, a.address is not null as running from core.users u
           join core.apps a on a.workspace_id = u.workspace_id and a.name = $3 and a.enabled
         where u.workspace_id = $1 and u.id = $2 and u.role = 'owner'`,
        [d.ws, user, app],
      );
      const r = z.object({ id: z.string(), email: z.string(), name: z.string(), running: z.boolean() }).optional().parse(rows[0]);
      if (!r) return refuse("not_found", `no app ${app}: list the apps for their names`);
      if (!r.running) return refuse("not_running", `${app} isn't running: deploy or restart it first`);
      const role = input.role ?? "admin";
      return { ...d.gate.appSession({ user: r.id, email: r.email, name: r.name, app, role }), role };
    },
  });
}
