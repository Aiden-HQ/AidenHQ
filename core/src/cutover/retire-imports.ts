import { recordNotice } from "../events/index.ts";
import { WorkspaceId, type Actor } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { close, type WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";

// K97: the imported writes still waiting to be sent are settled at start, before the scheduler runs, so no self-task resumes one
// after the cutover's resume path is deleted. Each is cancelled or refused, its self-task closed, and the owner told on the task
// it was made on. A failure stops the start: the release that carries this never opens with one left. Goes with the cutover.

const SYSTEM: Actor = { kind: "system" };

export async function retireImports(d: { store: Store; writes: Writes; work: WorkDeps }): Promise<number> {
  const { rows } = await d.store.pool.query(
    `select w.workspace_id, w.id from core.writes w
     where w.origin->>'kind' = 'import' and w.state in ('intent', 'awaiting_decision') order by w.created_at, w.id`,
  );
  let n = 0;
  for (const r of rows) {
    const ws = WorkspaceId.parse(r.workspace_id);
    const id = String(r.id);
    await d.store.tx(async (tx) => {
      // The tasks first, in id order, then the write: the order a write's own transitions take.
      await tx.query(
        "select 1 from core.tasks t where t.workspace_id = $1 and t.id in (select x from core.writes w, unnest(array[w.task_id, w.wait_task]) x where w.workspace_id = $1 and w.id = $2) order by t.id for no key update",
        [ws, id],
      );
      const done = await d.writes.retireImported(tx, ws, id);
      if (!done) return;
      if (done.holder) await close({ ...d.work, tx, ws }, done.holder, "cancelled", SYSTEM);
      await recordNotice(tx, ws, {
        source: "import",
        key: `retired:${id}`,
        actor: SYSTEM,
        ...(done.task ? { task: done.task } : {}),
        notice: { kind: "alert", dedupe_key: `import:retired:${id}`, text: `A write from before the cutover (${done.call}, write ${id.slice(0, 8)}) was never sent and is now cancelled. Ask for it again if it is still wanted.` },
      });
      n++;
    });
  }
  return n;
}
