import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { HostRefused, type HostFn } from "./workers.ts";

// Two lookups a module that wakes an agent for its own source's news needs (Primer's comment on a document an agent published):
// which task made the thing the news is about, and the open task a marker names. Each reads only the module's own writes and
// markers, and tells only the task, the agent's key and whether it is still open: never an argument or a vendor's answer.

const Found = z.strictObject({ tools: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/)).min(1).max(10), contains: z.string().regex(/^[\w:.-]{1,200}$/) });
const Marker = z.strictObject({ marker: z.string().min(1).max(500) });
type Hit = { task: string; agent: string; open: boolean } | null;

export function findFns(d: { store: Store; ws: WorkspaceId }): Record<string, HostFn> {
  const declared = (m: { manifest: { connections?: Record<string, unknown> | undefined } }) => Object.keys(m.manifest.connections ?? {}).length > 0;
  return {
    // The task of the earliest delivered write of the module's own connections, by one of `tools`, whose vendor answer holds `contains` as a whole id
    // (an id the vendor made for it, not a part of a longer one): who published the document, who made the thread.
    "writes.found": {
      args: Found,
      declared,
      async run(call, args): Promise<Hit> {
        const a = Found.parse(args);
        const own = Object.keys(call.module.manifest.connections ?? {});
        const { rows } = await d.store.pool.query(
          `select w.task_id, g.key, t.status in ('open', 'waiting_owner') and t.assignee_agent_id = w.agent_id as open
             from core.writes w join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
             join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
            where w.workspace_id = $1 and w.connection = any($2) and w.tool = any($3) and w.state = 'delivered' and w.outcome::text ~ $4
            order by w.updated_at limit 1`,
          [d.ws, own, a.tools, `(^|[^A-Za-z0-9_:.-])${a.contains.replace(/[.\-]/g, "\\$&")}($|[^A-Za-z0-9_:.-])`],
        );
        const r = rows[0];
        return r ? { task: String(r.task_id), agent: String(r.key), open: r.open === true } : null;
      },
    },
    // Whether a write of the module's own connections by one of `tools` is still being made (filed or sending) whose request names
    // `contains`: its answer, and the id in it, are not recorded yet, so an event about it cannot yet be told from someone else's.
    "writes.pending": {
      args: Found,
      declared,
      async run(call, args): Promise<boolean> {
        const a = Found.parse(args);
        const own = Object.keys(call.module.manifest.connections ?? {});
        const { rows } = await d.store.pool.query(
          "select 1 from core.writes w where w.workspace_id = $1 and w.connection = any($2) and w.tool = any($3) and w.state in ('intent', 'sending') and strpos(w.args::text, $4) > 0 limit 1",
          [d.ws, own, a.tools, a.contains],
        );
        return rows.length > 0;
      },
    },
    // The newest task carrying a marker the module itself set (`<module>:…`), with its agent and whether it is still open.
    "tasks.by_marker": {
      args: Marker,
      declared,
      async run(call, args): Promise<Hit> {
        const a = Marker.parse(args);
        if (!a.marker.startsWith(`${call.module.name}:`)) throw new HostRefused(`a marker looked up by module ${call.module.name} starts with ${call.module.name}:`);
        const { rows } = await d.store.pool.query(
          `select t.id, g.key, t.status in ('open', 'waiting_owner') as open from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
             join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
            where m.workspace_id = $1 and m.marker = $2 order by t.created_at desc limit 1`,
          [d.ws, a.marker],
        );
        const r = rows[0];
        return r ? { task: String(r.id), agent: String(r.key), open: r.open === true } : null;
      },
    },
  };
}
