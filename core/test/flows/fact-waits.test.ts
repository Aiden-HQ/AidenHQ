import { afterEach, expect, test } from "bun:test";
import { armFactWait, close, endFactWaits, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

let w: World;
afterEach(async () => w?.close());

// A module's fact ends a wait: the waiting task's agent runs once, with no timer and no polling, and an ended wait wakes nothing again.
async function rig() {
  w = await world();
  const agent = await w.agent("builder");
  const runs: string[][] = [];
  w.bodies.set(agent, async (a: AttemptCtx) => {
    runs.push(a.inputs.map((i) => String((i.body as { kind?: string } | null)?.kind)));
    return {};
  });
  const task = await w.task(agent);
  await until("the first run", async () => (await w.attempts(task)).find((r) => r.state !== "running"));
  return { agent, task, runs };
}
const arm = (task: Parameters<typeof armFactWait>[1], key = "deploy:app:1") => w.tx((x) => armFactWait(x, task, { source: "apps-platform", key, label: "deploy of app" }));
const end = (key = "deploy:app:1", source = "apps-platform") => w.tx((x) => endFactWaits(x, { source, key, outcome: "deployed" }));
const woke = (task: string) => w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended'", [task]);

test("a module's fact ends the wait and wakes the task once", async () => {
  const { task, runs } = await rig();
  expect(await arm(task)).toBe(true);
  expect(await arm(task)).toBe(false);
  // Another source's fact under the same key is not this wait's end.
  expect(await end("deploy:app:1", "someone-else")).toBe(0);
  expect(await end()).toBe(1);
  expect(await end()).toBe(0);
  await until("the wake", async () => runs.length === 2);
  expect(runs[1]).toContain("wait.ended");
  expect(await woke(task)).toHaveLength(1);
  await Bun.sleep(300);
  expect(runs).toHaveLength(2);
});

test("a wait armed again after it ended wakes again; a closed task's wait ends with no wake", async () => {
  const { task, runs } = await rig();
  await arm(task);
  await end();
  await until("the first wake", async () => runs.length === 2);
  expect(await arm(task)).toBe(true);
  expect(await end()).toBe(1);
  await until("the second wake", async () => runs.length === 3);
  expect(await woke(task)).toHaveLength(2);
  await arm(task, "deploy:app:2");
  await w.tx((x) => close(x, task, "done", w.owner));
  expect(await end("deploy:app:2")).toBe(1);
  await Bun.sleep(300);
  expect(runs).toHaveLength(3);
});
