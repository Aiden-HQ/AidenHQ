import { z } from "zod";
import { TaskId, WriteId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody } from "../work/index.ts";
import type { ToolResult } from "../writes/index.ts";

// E8-3: the body an imported write's self-task runs. The held kernel reopens; the task's marker `import:write:<record>`
// names its obligation, so the body never counts inputs or asks a model. It resumes the one write through the write
// record's own steps (the decision, the effect claim, the unknown-delivery wait), reports the outcome on the legacy task and
// closes. Any other input that reaches it changes nothing.

const Payload = z.object({ write: z.uuid(), plan: z.enum(["resume", "decision", "delivery", "review"]) });
const MARKER = "import:write:";

const say = (out: ToolResult): string => {
  switch (out.kind) {
    case "ok":
      return "It was sent.";
    case "failed":
      return `It was not sent: ${out.error}`;
    case "refused":
      return `It was not sent (${out.code}): ${out.why}`;
    case "unknown":
      return "It may or may not have been sent: you will be asked to confirm.";
    default: {
      const never: never = out;
      return never;
    }
  }
};
// A refusal that leaves the task waiting on the owner again: the write is not finished.
const WAITING = new Set(["awaiting_owner", "expired", "not_approved", "in_flight", "delivery_unknown"]);

/** The loop body for every task but an import self-task, which runs its obligation instead. */
export function importBody(store: Store, loop: AttemptBody): AttemptBody {
  return async (a) => {
    const marker = await store.pool.query("select marker from core.task_markers where workspace_id = $1 and task_id = $2 and marker like $3", [a.ws, a.task, `${MARKER}%`]);
    if (!marker.rows[0]) return loop(a);
    const row = await store.pool.query("select payload from cutover.obligations where workspace_id = $1 and key = $2", [a.ws, `import:write:${String(marker.rows[0].marker).slice(MARKER.length)}`]);
    const payload = Payload.parse(row.rows[0]?.payload);
    const out = await a.tool("import:resume", { resume: WriteId.parse(payload.write) });
    const parent = await store.pool.query("select parent_id from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task]);
    const on = TaskId.safeParse(parent.rows[0]?.parent_id);
    const waiting = out.kind === "unknown" || (out.kind === "refused" && WAITING.has(out.code));
    if (on.success && !waiting) await a.notice("import:report", `A write from before the cutover has finished. ${say(out)}`, on.data);
    return waiting ? {} : { close: "done" };
  };
}
