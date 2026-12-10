import { z } from "zod";
import type { WorkDeps } from "../work/index.ts";
import type { ModuleHost } from "../modhost/index.ts";

// The unarmed check (`work/unarmed.ts`) asks the loaded modules whether they hold a wait for a task (a module's `hook:waits`), since a
// module's waits live in its own tables. No module is named here: any with code may answer, and one without the hook holds none.

const WAITS_MS = 10_000;
const Answer = z.object({ armed: z.boolean() });

export function moduleWaits(host: Pick<ModuleHost, "registry" | "workers">, log: (msg: string, f?: Record<string, unknown>) => void): NonNullable<WorkDeps["waits"]> {
  return async (task) => {
    const said = await Promise.all(
      [...host.registry.modules.values()]
        .filter((m) => m.bundle)
        .map(async (m) => {
          const r = await host.workers.invoke(m.name, "hook:waits", { task }, WAITS_MS);
          if (!("ok" in r)) {
            if (r.error !== "no_handler") log("loop: a module could not say whether it holds a wait for a task", { module: m.name, task, why: r.why });
            // A module that cannot say counts as holding one: a task is never reported unarmed on a failed question.
            return r.error !== "no_handler";
          }
          const a = Answer.safeParse(r.value);
          if (!a.success) log("loop: a module's answer about its waits is out of shape", { module: m.name, task });
          return !a.success || a.data.armed;
        }),
    );
    return said.some(Boolean);
  };
}
