import type { TaskId } from "../kinds/index.ts";
import type { W } from "./tasks.ts";

// A routine's own `model` (the manifest's, or the owner's saved one: core.schedules.model) runs its tasks instead of the agent's
// (legacy admission's): a role resolves on whatever provider runs, a model id is OpenRouter's (the loop's runEnv resolves both).
// Only on a task this transaction made, so a replayed request that returns an earlier task never undoes the owner's change to it.
export async function routineModel(w: W, task: TaskId, schedule: string): Promise<void> {
  const { rows } = await w.tx.query("select model from core.schedules where workspace_id = $1 and id = $2", [w.ws, schedule]);
  const model: unknown = rows[0]?.model;
  if (typeof model !== "string" || !model) return;
  const id = model.replace(/^openrouter\//, "");
  const executor = id.startsWith("role:") ? { model: id } : { model: id, provider: "openrouter" };
  await w.tx.query("update core.tasks set executor = $3::jsonb where workspace_id = $1 and id = $2 and executor is null and created_at = now()", [w.ws, task, JSON.stringify(executor)]);
}
