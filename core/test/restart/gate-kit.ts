import type { TaskId } from "../../src/kinds/index.ts";
import { until } from "../until.ts";
import type { Gate } from "./kill.ts";

// The waits the gate tests share; `current` is the file's own gate (each test opens one and its afterEach closes it).
export function gateWaits(current: () => Gate | undefined) {
  const ended = (task: TaskId, ms = 30_000) => until("the attempt to end", async () => (await current()?.attempt(task))?.find((r) => r.state !== "running"), ms);
  const writeOf = (task: TaskId) => until("the write", async () => (await current()?.q("select * from core.writes where task_id = $1", [task]))?.[0]);
  const writeIn = (task: TaskId, state: string) => until(`a ${state} write`, async () => (await current()?.q("select * from core.writes where task_id = $1 and state = $2", [task, state]))?.[0], 30_000);
  const pendingDecision = (task: TaskId) => until("a pending decision", async () => (await current()?.q("select * from core.decisions where task_id = $1 and state = 'pending'", [task]))?.[0], 30_000);
  return { ended, writeOf, writeIn, pendingDecision };
}
