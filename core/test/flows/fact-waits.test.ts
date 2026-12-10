import { expect, test } from "bun:test";
import { armFactWait, assign, close, endFactWaits, type AttemptCtx } from "../../src/work/index.ts";
import { sharedWorld } from "../shared-world.ts";
import { world } from "../fixture.ts";

// A module's fact ends a wait: the waiting task's agent runs once, with no timer and no polling, and an ended wait wakes nothing again.
const fresh = sharedWorld(() => world());

async function rig(name: string) {
  const w = await fresh();
  const agent = await w.agent(name);
  const runs: string[][] = [];
  w.bodies.set(agent, async (a: AttemptCtx) => {
    runs.push(a.inputs.map((i) => (typeof i.body === "object" && i.body !== null && "kind" in i.body ? String(i.body.kind) : "")));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  const arm = (key = "deploy:app:1") => w.tx((x) => armFactWait(x, task, { source: "apps-platform", key, label: "deploy of app" }));
  const end = (key = "deploy:app:1", source = "apps-platform") => w.tx((x) => endFactWaits(x, { source, key, outcome: "deployed" }));
  const woke = () => w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended'", [task]);
  return { w, agent, task, runs, arm, end, woke };
}

test("a module's fact ends the wait and wakes the task once", async () => {
  const { w, task, runs, arm, end, woke } = await rig("builder-once");
  expect(await arm()).toBe(true);
  expect(await arm()).toBe(false);
  // Another source's fact under the same key is not this wait's end.
  expect(await end("deploy:app:1", "someone-else")).toBe(0);
  expect(await end()).toBe(1);
  expect(await end()).toBe(0);
  await w.settled(task, 2);
  expect(runs).toHaveLength(2);
  expect(runs[1]).toContain("wait.ended");
  expect(await woke()).toHaveLength(1);
});

test("a wait armed again after it ended wakes again; a closed task's wait ends with no wake", async () => {
  const { w, task, runs, arm, end, woke } = await rig("builder-again");
  await arm();
  await end();
  await w.settled(task, 2);
  expect(await arm()).toBe(true);
  expect(await end()).toBe(1);
  await w.settled(task, 3);
  expect(await woke()).toHaveLength(2);
  await arm("deploy:app:2");
  await w.tx((x) => close(x, task, "done", w.owner));
  expect(await end("deploy:app:2")).toBe(1);
  expect(await woke()).toHaveLength(2);
  expect(runs).toHaveLength(3);
});

test("a task handed to another agent since is not woken by the old agent's wait", async () => {
  const { w, task, runs, arm, end, woke } = await rig("builder-first");
  const other = await w.agent("builder-second");
  w.bodies.set(other, async () => ({}));
  await arm();
  await w.tx((x) => assign(x, task, { to: { agent: other }, by: w.owner, authority: "owner" }));
  await w.settled(task, 2);
  const before = runs.length;
  expect(await end()).toBe(1);
  expect(await woke()).toHaveLength(0);
  expect(runs).toHaveLength(before);
});

test("the new holder arming the same wait replaces the old holder's, and is the one woken", async () => {
  const { w, task, arm, end, woke } = await rig("holder-first");
  const other = await w.agent("holder-second");
  const seen: string[][] = [];
  w.bodies.set(other, async (a: AttemptCtx) => {
    seen.push(a.inputs.map((i) => (typeof i.body === "object" && i.body !== null && "kind" in i.body ? String(i.body.kind) : "")));
    return {};
  });
  await arm();
  await w.tx((x) => assign(x, task, { to: { agent: other }, by: w.owner, authority: "owner" }));
  await w.settled(task, 2);
  expect(await arm()).toBe(true);
  expect(await end()).toBe(1);
  await w.settled(task, 3);
  expect(await woke()).toHaveLength(1);
  expect(seen.at(-1)).toContain("wait.ended");
});
