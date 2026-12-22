import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// 202612221745_repeat_catch_up_skip.sql gives repeats made before `recur` set its policy the same `catch_up` and `concurrency`; it
// leaves module routines and every other column of the schedule as they were.
const MIGRATION = readFileSync(new URL("../../migrations/202612221745_repeat_catch_up_skip.sql", import.meta.url), "utf8");
const fresh = sharedWorld(() => world());
type W = Awaited<ReturnType<typeof fresh>>;

const SLOT = new Date(Date.UTC(2026, 11, 20, 9, 0));
let n = 0;

// A schedule row as it stood before the migration; `module` and `key` are set only for a module's routine.
async function row(w: W, template: Record<string, unknown>, o: { module?: string } = {}) {
  const k = `rc${++n}`;
  const agent = await w.agent(k);
  const id = z.string().parse(
    (
      await w.q(
        "insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, last_slot, module, key, paused) values ($1, $2, $3, '0 9 * * *', 'Asia/Dubai', $4, $5, $6, $7, true) returning id",
        [w.ws, agent, JSON.stringify({ title: k, body: "Today is {{date}}.", ...template }), SLOT, SLOT, o.module ?? null, o.module ? `${o.module}.${k}` : null],
      )
    )[0]?.id,
  );
  return id;
}
const state = async (w: W, id: string) =>
  (await w.q("select task_template, cron, tz, next_at, last_slot, module, key, paused, agent_id from core.schedules where workspace_id = $1 and id = $2", [w.ws, id]))[0];

test("the migration gives each repeat the catch-up and skip policy it lacks, keeps what it sets, leaves module routines and the rest of the schedule alone", async () => {
  const w = await fresh();
  // Before the slot, so the live scheduler does not advance these rows while the test reads them.
  w.clock.frozenAt = Date.UTC(2026, 11, 20, 8, 0);
  const old = await row(w, {});
  const partial = await row(w, { catch_up: "each" });
  const set = await row(w, { catch_up: "none", concurrency: "coalesce_if_active" });
  const routine = await row(w, {}, { module: "m" });
  const before = { old: await state(w, old), partial: await state(w, partial), set: await state(w, set), routine: await state(w, routine) };

  await w.q(MIGRATION);

  const after = { old: await state(w, old), partial: await state(w, partial), set: await state(w, set), routine: await state(w, routine) };
  expect(after.old.task_template).toMatchObject({ catch_up: "latest", concurrency: "skip_if_active" });
  expect(after.partial.task_template).toMatchObject({ catch_up: "each", concurrency: "skip_if_active" });
  expect(after.set.task_template).toMatchObject({ catch_up: "none", concurrency: "coalesce_if_active" });
  expect(after.routine.task_template).toEqual(before.routine.task_template);
  // Everything else on the schedule is what it was, the template's other keys included.
  for (const k of ["old", "partial", "set", "routine"] as const) {
    const { task_template: _b, ...rest } = before[k];
    const { task_template: _a, ...restAfter } = after[k];
    expect(restAfter).toEqual(rest);
  }
  expect(after.old.task_template.title).toBe(before.old.task_template.title);
  expect(after.old.task_template.body).toBe(before.old.task_template.body);

  // Run again: nothing changes.
  await w.q(MIGRATION);
  expect(await state(w, old)).toEqual(after.old);
  expect(await state(w, partial)).toEqual(after.partial);
});
