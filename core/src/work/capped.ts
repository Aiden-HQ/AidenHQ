import { z } from "zod";
import { AgentId, OPEN_TASK, TaskId, WorkspaceId } from "../kinds/index.ts";
import { cappedTasks, installLimitTasks, TASK_USD, type LimitsOf } from "../policy/index.ts";
import { workspaces, type Store } from "../store/index.ts";
import { backoffMs } from "./decide.ts";
import { retry, type WorkDeps } from "./tasks.ts";

/**
 * A task whose attempt failed at the per-task cap runs again by itself once what the cap counts (settled spend and running
 * calls) falls back under it, as a retry of the failed item. Returns how many it resumed; the cap value is the owner's.
 */
export async function resumeCapped(store: Store, deps: WorkDeps, limits: LimitsOf): Promise<number> {
  let resumed = 0;
  for (const ws of await workspaces(store)) {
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

/**
 * A task whose last attempt ended at the install's spend limit runs again by itself, on the same work item, once the
 * install's day and month limits have room for a next step. The first refusal retries as soon as there is room; one
 * refused again after a retry waits out the same bounded backoff as a resumed interruption, so a little headroom for a
 * larger call never spins. Returns how many tasks it retried.
 */
export async function resumeInstallLimit(store: Store, deps: WorkDeps, limits: LimitsOf): Promise<number> {
  let resumed = 0;
  const now = deps.now().getTime();
  for (const ws of await workspaces(store)) {
    const found = await store.tx(async (tx) => installLimitTasks(tx, ws, await limits(tx, ws)));
    for (const t of found) {
      if (t.fails > 1 && t.endedAt.getTime() + backoffMs(t.fails - 1) > now) continue;
      let retried = false;
      await store.tx((tx) =>
        retry({ ...deps, tx, ws }, AgentId.parse(t.agent), TaskId.parse(t.task), { kind: "system" }, async (loaded, q) => {
          if (loaded.failedRev === null || loaded.liveRun !== null || loaded.item?.id !== t.item || loaded.revision > loaded.failedRev) return false;
          const { rows } = await q.query(
            `select ${OPEN_TASK("t")} as open,
                    (select a.outcome->>'code' from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id order by a.started_at desc, a.id desc limit 1) as code
             from core.tasks t where t.workspace_id = $1 and t.id = $2`,
            [ws, t.task],
          );
          if (rows[0]?.open !== true || rows[0]?.code !== "spend_limit") return false;
          retried = true;
          return true;
        }),
      );
      if (retried) resumed++;
    }
  }
  return resumed;
}
