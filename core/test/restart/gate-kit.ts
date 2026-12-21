import type { TaskId } from "../../src/kinds/index.ts";
import { until } from "../until.ts";
import type { Gate } from "./kill.ts";

// The waits the gate tests share; `current` is the file's own gate (each test opens one and its afterEach closes it).
export function gateWaits(current: () => Gate | undefined) {
  const ended = (task: TaskId, ms = 30_000) => until("the attempt to end", async () => (await current()?.attempt(task))?.find((r) => r.state !== "running"), ms);
  const writeOf = (task: TaskId) => until("the write", async () => (await current()?.q("select * from core.writes where task_id = $1", [task]))?.[0]);
  const writeIn = (task: TaskId, state: string) => until(`a ${state} write`, async () => (await current()?.q("select * from core.writes where task_id = $1 and state = $2", [task, state]))?.[0], 30_000);
  const pendingDecision = (task: TaskId) => until("a pending decision", async () => (await current()?.q("select * from core.decisions where task_id = $1 and state = 'pending'", [task]))?.[0], 30_000);
  // An unknown write's checks end once its module cannot prove it, and that wakes the task's agent with `write.unresolved`,
  // a second attempt: wait until every attempt has ended and every input is acknowledged, and answer the attempts' states.
  const settled = (task: TaskId) =>
    until("the run ended past its unknown write", async () => {
      const g = current();
      if (!g) return undefined;
      const quiet = await g.q(
        `select 1 from core.writes w where w.task_id = $1 and w.proof_ended_at is not null
           and not exists (select 1 from core.pending p where p.task_id = $1 and (p.live_run is not null or p.acked < p.revision))
           and not exists (select 1 from core.attempts a where a.task_id = $1 and a.state = 'running')`,
        [task],
      );
      return quiet.length ? (await g.attempt(task)).map((r) => r.state) : undefined;
    }, 30_000);
  return { ended, writeOf, writeIn, pendingDecision, settled };
}
