import { z } from "zod";
import { TaskId, type WorkspaceId } from "../kinds/index.ts";
import { holds } from "../policy/index.ts";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";
import { armFactWait, endFactWaits, type WorkDeps } from "../work/index.ts";

// `waits.arm` / `waits.end`: a module's typed wait. A tool's run arms a wait for its own task under a key of the module's choosing;
// the module ends it, with a one-line outcome, when the fact it owns happens. The source is always the calling module, so a module
// only ever ends its own waits. The end wakes the waiting task's agent once, in the same transaction that ends the wait.
export function bindFactWaits(host: ModuleHost, d: { store: Store; ws: WorkspaceId; work: WorkDeps }): void {
  const Arm = z.strictObject({ key: z.string().min(1).max(200), label: z.string().min(1).max(200) });
  const End = z.strictObject({ key: z.string().min(1).max(200), outcome: z.string().min(1).max(500) });
  host.registerHostFn(
    "waits.arm",
    Arm,
    async (call, args) => {
      const a = Arm.parse(args);
      const ref = call.ref;
      if (!ref) throw new HostRefused("only an agent's own call arms a wait: it waits that call's task");
      const task = TaskId.parse(ref.task);
      return d.store.tx(async (tx) => {
        // The call may have outlived its attempt: only the attempt that still holds the task arms a wait on it.
        await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [d.ws, task]);
        if (!(await holds(tx, ref))) throw new HostRefused("this attempt no longer holds its task");
        const item = (await tx.query("select work_item from core.attempts where workspace_id = $1 and id = $2", [d.ws, ref.attempt])).rows[0]?.work_item;
        return { armed: await armFactWait({ ...d.work, tx, ws: d.ws }, task, { source: call.module.name, key: a.key, label: a.label, ...(typeof item === "string" ? { item } : {}) }) };
      });
    },
    () => true,
  );
  host.registerHostFn(
    "waits.end",
    End,
    async (call, args) => {
      const a = End.parse(args);
      return d.store.tx(async (tx) => ({ ended: await endFactWaits({ ...d.work, tx, ws: d.ws }, { source: call.module.name, key: a.key, outcome: a.outcome }) }));
    },
    () => true,
  );
}
