import { z } from "zod";
import { AgentId, TaskId, WorkspaceId } from "../kinds/index.ts";
import { cappedTasks, TASK_USD, type LimitsOf } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { retry, type WorkDeps } from "./tasks.ts";

/**
 * A task whose attempt failed at the per-task cap runs again by itself once what the cap counts (settled spend and running
 * calls) falls back under it, as a retry of the failed item. Returns how many it resumed; the cap value is the owner's.
 */
export async function resumeCapped(store: Store, deps: WorkDeps, limits: LimitsOf): Promise<number> {
  let resumed = 0;
  const ids = await store.pool.query("select id from core.workspaces");
  for (const ws of ids.rows.map((r) => WorkspaceId.parse(z.object({ id: z.string() }).parse(r).id))) {
    const found = await store.tx(async (tx) => {
      const l = await limits(tx, ws);
      return cappedTasks(tx, ws, { now: deps.now(), timezone: l.timezone ?? "UTC", cap: l.taskUsd ?? TASK_USD });
    });
    for (const t of found) {
      await store.tx((tx) => retry({ ...deps, tx, ws }, AgentId.parse(t.agent), TaskId.parse(t.task), { kind: "system" }));
      resumed++;
    }
  }
  return resumed;
}
