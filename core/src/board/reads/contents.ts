import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Registry } from "../../modhost/index.ts";
import type { Tx } from "../../store/index.ts";
import type { ModuleContents } from "../contract.ts";
import { isoOrNull, revsSql, waitingSql } from "./common.ts";
import { SCHEDULE_FIELDS, ScheduleRevs } from "./tasks.ts";

// The start of a README is what the page shows; the rest is in the module's own repository.
const README_MAX = 20_000;

/** A module page's Contents: its connections and routines from their rows, and the README of the loaded module.
 * undefined: no such module. */
export async function moduleContents(tx: Tx, ws: WorkspaceId, name: string, reg: Registry | undefined): Promise<ModuleContents | undefined> {
  const mod = await tx.query("select 1 from core.modules where workspace_id = $1 and name = $2", [ws, name]);
  if (!mod.rowCount) return undefined;
  const conns = await tx.query("select name, status, problem from core.connections where workspace_id = $1 and module = $2 order by name", [ws, name]);
  const routines = await tx.query(
    `select s.id, s.key, s.task_template->>'title' as title, s.cron, s.tz, s.paused, s.next_at, g.key as agent_key, g.name as agent_name, ${waitingSql("s")} as waiting,
       ${revsSql("s.workspace_id", "'schedule:' || s.id", SCHEDULE_FIELDS)} as revs
     from core.schedules s left join core.agents g on g.workspace_id = s.workspace_id and g.id = s.agent_id
     where s.workspace_id = $1 and s.module = $2 order by s.key`,
    [ws, name],
  );
  const agents = await tx.query("select key, name, enabled from core.agents where workspace_id = $1 and module = $2 order by name", [ws, name]);
  const dir = reg?.modules.get(name)?.dir;
  // A module without a README is the normal case for a small one.
  const readme = dir ? await readFile(join(dir, "README.md"), "utf8").then((t) => t.slice(0, README_MAX), () => null) : null;
  return {
    connections: conns.rows.map((x) => {
      const c = z.object({ name: z.string(), status: z.enum(["connected", "needs_connect", "problem", "disabled"]), problem: z.string().nullable() }).parse(x);
      return { ...c, ...(reg?.modules.get(name)?.manifest.connections?.[c.name]?.optional ? { optional: true } : {}) };
    }),
    routines: routines.rows.map((x) => {
      const r = z
        .object({ id: z.string(), key: z.string(), title: z.string().nullable(), cron: z.string().nullable(), tz: z.string().nullable(), paused: z.boolean(), next_at: z.date().nullable(), agent_key: z.string().nullable(), agent_name: z.string().nullable(), waiting: z.array(z.string()), revs: ScheduleRevs })
        .parse(x);
      // A routine with no cron line never comes due on its own: it has no next run.
      const next = r.paused || r.cron === null ? null : r.next_at;
      return { id: r.id, key: r.key, title: r.title ?? r.key, agent: r.agent_key && r.agent_name ? { key: r.agent_key, name: r.agent_name } : null, cron: r.cron, tz: r.tz, paused: r.paused, nextRunAt: isoOrNull(next), waiting: r.paused ? [] : r.waiting, revs: r.revs };
    }),
    agents: agents.rows.map((x) => z.object({ key: z.string(), name: z.string(), enabled: z.boolean() }).parse(x)).map((a) => ({ key: a.key, name: a.name, on: a.enabled })),
    readme,
  };
}
