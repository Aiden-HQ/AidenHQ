// A loop world's `manualBoxes`, ended by hand.
import type { TaskId } from "../src/kinds/index.ts";
import { resumeWait } from "../src/work/index.ts";
import type { LoopWorld } from "./loop-world.ts";
import { until } from "./until.ts";

/** The task's `n`th box, once its attempt waits on it. */
export async function box(l: LoopWorld, task: TaskId, n: number) {
  const r = await until(`box ${n} waits`, async () => {
    const rows = await l.q("select s.id, s.wait, s.envelope::text as envelope from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1", [task]);
    return rows[0] && (await l.q("select 1 from core.sandboxes where task_id = $1", [task])).length === n ? rows[0] : undefined;
  });
  return { id: String(r.id), wait: String(r.wait), envelope: String(r.envelope) };
}

export async function ends(l: LoopWorld, b: { id: string; wait: string }, result: Record<string, unknown>, runState: Record<string, unknown> = { calls: 1 }) {
  await l.tx(async (t) => {
    await t.tx.query("update core.sandboxes set state = 'exited', result = $2, run_state = $3, ended_at = now() where id = $1", [b.id, JSON.stringify(result), JSON.stringify(runState)]);
    await resumeWait(t, b.wait, { exited: true });
  });
}

/** No retry is left for what these tasks' runs have read, so the next failure is the one a person hears of. */
export const lastTry = (l: LoopWorld, ...tasks: TaskId[]) =>
  l.q(
    `insert into core.effects (workspace_id, effect_key, work_item, kind)
     select wi.workspace_id, 'retry:fault:' || wi.id || ':' || wi.to_rev || ':' || n, wi.id, 'retry' from core.work_items wi, unnest('{1,2,3,4,5,timeout}'::text[]) n
     where wi.task_id = any($1::uuid[]) on conflict do nothing`,
    [tasks],
  );

/** The task's `n`th box ends on its provider refusing with `kind`. */
export async function failsOn(l: LoopWorld, task: TaskId, n: number, kind: string) {
  await ends(l, await box(l, task, n), { exit: "harness_failed", final: "", harnessSession: null }, { calls: 1, provider: { kind, message: "no" } });
  await l.settled(task, n);
}
