import { expect, test } from "bun:test";
import { armFactWait, assign, block, close, comment, endFactWaits, stop, unblock, type AttemptCtx } from "../../src/work/index.ts";
import type { Input, TaskId } from "../../src/kinds/index.ts";
import { sharedWorld } from "../shared-world.ts";
import { world, type World } from "../fixture.ts";

// A module's fact ends a wait: the waiting task's agent runs once, with no timer and no polling, and an ended wait wakes nothing again.
const fresh = sharedWorld(() => world());
const latch = () => Promise.withResolvers<void>();
const hold = { p: latch() };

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

test("a reassignment moves the wait: the new assignee is woken once by the old agent's wait", async () => {
  const { w, task, arm, end, woke } = await rig("builder-first");
  const other = await w.agent("builder-second");
  const seen: string[][] = [];
  w.bodies.set(other, async (a: AttemptCtx) => {
    seen.push(kinds(a));
    return {};
  });
  await arm();
  await w.tx((x) => assign(x, task, { to: { agent: other }, by: w.owner, authority: "owner" }));
  await w.settled(task, 2);
  // The new holder arming it again finds it already held.
  expect(await arm()).toBe(false);
  expect(await end()).toBe(1);
  await w.settled(task, 3);
  expect(await woke()).toHaveLength(1);
  expect(seen.at(-1)).toContain("wait.ended");
});

const kinds = (a: AttemptCtx) => a.inputs.map((i) => (typeof i.body === "object" && i.body !== null && "kind" in i.body ? String(i.body.kind) : ""));
const ended = (w: World, task: TaskId) => w.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended' order by revision", [task]);

test("a Stop of the arming run leaves its late fact as held news the next run reads, however long the thread", async () => {
  const w = await fresh();
  const agent = await w.agent("stopped-builder");
  hold.p = latch();
  const live = latch();
  const seen: Input[][] = [];
  w.bodies.set(agent, async (a: AttemptCtx) => {
    seen.push(a.inputs);
    if (seen.length === 1) {
      await w.tx((x) => armFactWait(x, a.task, { source: "apps-platform", key: "deploy:s", label: "deploy", item: a.item }));
      live.resolve();
      await hold.p.promise;
    }
    return {};
  });
  const task = await w.task(agent);
  await live.promise;
  expect(await w.tx((x) => stop(x, task, w.owner))).toBe(true);
  hold.p.resolve();
  expect(await w.tx((x) => endFactWaits(x, { source: "apps-platform", key: "deploy:s", outcome: "deployed" }))).toBe(1);
  await w.core.pass();
  expect(await w.attempts(task)).toHaveLength(1);
  expect((await ended(w, task)).map((r) => r.body.stopped)).toEqual([true]);
  // A crowded thread: the comment budget would push a comment out, but held input is the run's own input.
  for (let n = 0; n < 40; n++) await w.q("insert into core.comments (workspace_id, task_id, author, authority, body, kind) values ($1, $2, $3, 'owner', $4, 'comment')", [w.ws, task, JSON.stringify(w.owner), `note ${n} ${"x".repeat(2000)}`]);
  await w.tx((x) => comment(x, task, { body: "what now?", by: w.owner }));
  await w.settled(task, 2);
  expect(seen.at(-1)?.map((i) => i.body)).toContainEqual(expect.objectContaining({ kind: "wait.ended", stopped: true }));
});

test("a wait an earlier finished item armed still wakes after a Stop of a later item; re-arming after a Stop wakes again", async () => {
  const w = await fresh();
  const agent = await w.agent("two-items");
  hold.p = latch();
  const live = latch();
  let n = 0;
  w.bodies.set(agent, async (a: AttemptCtx) => {
    n++;
    if (n === 1) await w.tx((x) => armFactWait(x, a.task, { source: "apps-platform", key: "early", label: "early", item: a.item }));
    if (n === 2) {
      await w.tx((x) => armFactWait(x, a.task, { source: "apps-platform", key: "late", label: "late", item: a.item }));
      live.resolve();
      await hold.p.promise;
    }
    if (n === 3) await w.tx((x) => armFactWait(x, a.task, { source: "apps-platform", key: "late", label: "late", item: a.item }));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  await w.tx((x) => comment(x, task, { body: "next", by: w.owner }));
  await live.promise;
  await w.tx((x) => stop(x, task, w.owner));
  hold.p.resolve();
  await w.tx((x) => endFactWaits(x, { source: "apps-platform", key: "early", outcome: "ok" }));
  await w.settled(task, 3);
  expect((await ended(w, task)).map((r) => [r.body.label, r.body.stopped ?? false])).toEqual([["early", false]]);
  // Run 3 re-armed the stopped wait: its end wakes again.
  await w.tx((x) => endFactWaits(x, { source: "apps-platform", key: "late", outcome: "ok" }));
  await w.settled(task, 4);
  expect((await ended(w, task)).map((r) => [r.body.label, r.body.stopped ?? false])).toEqual([["early", false], ["late", false]]);
});

test("a wait handed over, then stopped under the new assignee, ends as held news with no run", async () => {
  const w = await fresh();
  const first = await w.agent("hand-first");
  const second = await w.agent("hand-second");
  hold.p = latch();
  const live = latch();
  w.bodies.set(first, async (a: AttemptCtx) => {
    await w.tx((x) => armFactWait(x, a.task, { source: "apps-platform", key: "deploy:h", label: "deploy", item: a.item }));
    live.resolve();
    await hold.p.promise;
    return {};
  });
  const started = latch();
  w.bodies.set(second, async () => {
    started.resolve();
    await hold.p.promise;
    return {};
  });
  const task = await w.task(first);
  await live.promise;
  await w.tx((x) => assign(x, task, { to: { agent: second }, by: w.owner, authority: "owner" }));
  await started.promise;
  expect(await w.tx((x) => stop(x, task, w.owner))).toBe(true);
  hold.p.resolve();
  const before = (await w.attempts(task)).length;
  expect(await w.tx((x) => endFactWaits(x, { source: "apps-platform", key: "deploy:h", outcome: "deployed" }))).toBe(1);
  await w.core.pass();
  expect(await w.attempts(task)).toHaveLength(before);
  expect(await w.q("select agent_id::text as agent, body->>'stopped' as stopped from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended'", [task])).toEqual([{ agent: second, stopped: "true" }]);
});

test("dropping a task's blockers leaves a stopped run's result held: it starts no run of its own", async () => {
  const w = await fresh();
  const agent = await w.agent("stopped-unblock");
  const other = await w.agent("stopped-blocker");
  w.bodies.set(other, async () => ({}));
  hold.p = latch();
  const live = latch();
  w.bodies.set(agent, async (a: AttemptCtx) => {
    await w.tx((x) => armFactWait(x, a.task, { source: "apps-platform", key: "deploy:u", label: "deploy", item: a.item }));
    live.resolve();
    await hold.p.promise;
    return {};
  });
  const task = await w.task(agent);
  const blocker = await w.task(other);
  await w.settled(blocker);
  await live.promise;
  expect(await w.tx((x) => block(x, task, [blocker], { actor: w.owner, authority: "owner" }))).toEqual({ ok: true });
  await w.tx((x) => stop(x, task, w.owner));
  hold.p.resolve();
  await w.tx((x) => endFactWaits(x, { source: "apps-platform", key: "deploy:u", outcome: "deployed" }));
  expect(await w.tx((x) => unblock(x, task))).toBe(1);
  await w.core.pass();
  expect(await w.attempts(task)).toHaveLength(1);
});
