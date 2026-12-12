import { OPEN_TASK } from "../kinds/index.ts";

// Whether a task is something agent work waits on: another task is blocked on it (`task_block`), or it is the open child of an
// agent's own task (that task runs again when this one closes). The owner's stale sweep leaves such a task alone, and an owner-wait
// digest reads the same definition. `t` is the task's alias in the caller's query.
export const blocksAgentWork = (t: string): string =>
  `(exists (select 1 from core.task_blockers b where b.workspace_id = ${t}.workspace_id and b.blocker_id = ${t}.id)
    or exists (select 1 from core.tasks p where p.workspace_id = ${t}.workspace_id and p.id = ${t}.parent_id and p.assignee_agent_id is not null and ${OPEN_TASK("p")}))`;
