import { afterEach, expect, test } from "bun:test";
import type { AgentId } from "../../src/kinds/index.ts";
import { createTask } from "../../src/work/index.ts";
import { OPENROUTER_PICKS } from "../fake-openrouter.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// An agent's manifest `model` and `effort` (core.agents.model/effort) run its tasks where it has no pick of its own; a routine's role on the task resolves the same way.
test("an agent's declared model and effort run its tasks; its own pick and the task's model still win", async () => {
  w = await loopWorld();
  const reviewer = await w.agent("ui-reviewer");
  await w.q("update core.agents set model = 'role:advisor' where id = $1", [reviewer]);
  w.replyAs(reviewer, { events: answer("Reviewed.") });
  await w.settled(await w.task(reviewer, { title: "review" }));
  expect((await w.specs(reviewer)).at(-1)?.model).toBe(OPENROUTER_PICKS.advisor.model);

  const careful = await w.agent("careful");
  await w.q("update core.agents set model = 'role:default', effort = 'low' where id = $1", [careful]);
  w.replyAs(careful, { events: answer("Done.") });
  await w.settled(await w.task(careful, { title: "think" }));
  const spec = (await w.specs(careful)).at(-1);
  expect(spec?.model).toBe(OPENROUTER_PICKS.default.model);
  expect(spec?.effort).toBe("low");

  // The agent's own pick on the provider stands over its declaration.
  await w.q("update core.agents set models = $2 where id = $1", [reviewer, JSON.stringify({ openrouter: { model: OPENROUTER_PICKS.checker.model, effort: "low" } })]);
  w.replyAs(reviewer, { events: answer("Reviewed again.") });
  await w.settled(await w.task(reviewer, { title: "review again" }));
  expect((await w.specs(reviewer)).at(-1)?.model).toBe(OPENROUTER_PICKS.checker.model);
});

test("a routine's own model runs its tasks", async () => {
  w = await loopWorld();
  const agent = await w.agent("sweeper");
  w.replyAs(agent, { events: answer("Swept.") });
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, model) values ($1, $2, $3, '0 0 1 1 *', 'UTC', now() - interval '1 minute', 'role:checker')", [w.ws, agent, JSON.stringify({ title: "sweep" })]);
  const task = await until("the routine's run", async () => (await w!.q("select id from core.tasks where title = 'sweep'"))[0]?.id);
  await w.settled(task);
  expect((await w.specs(agent)).at(-1)?.model).toBe(OPENROUTER_PICKS.checker.model);
});

test("a task's own model runs where its agent's pick is no longer listed; an effort alone still needs the agent's model", async () => {
  w = await loopWorld();
  const l = w;
  const agent = await l.agent("stale");
  await l.q("update core.agents set models = $2 where id = $1", [agent, JSON.stringify({ openrouter: { model: "gone/retired-model", effort: "high" } })]);
  // A task the owner set a model or an effort on, from its first run.
  const task = (title: string, executor: object) =>
    l.tx(async (x) => {
      const t = await createTask(x, { title, body: "Do the work.", assignee: { agent: agent as AgentId }, by: l.owner, authority: "owner" });
      await x.tx.query("update core.tasks set executor = $2 where id = $1", [t, JSON.stringify(executor)]);
      return t;
    });
  l.replyAs(agent, { events: calls(fnCall("c1", "core__task_get", "{}")) }, { events: answer("Done on the task's model.") });
  const own = await task("its own model", { model: OPENROUTER_PICKS.checker.model, provider: "openrouter" });
  await l.settled(own);
  expect((await l.specs(agent)).at(-1)).toMatchObject({ model: OPENROUTER_PICKS.checker.model, effort: "high" });
  const boxes = (await l.specs(agent)).length;

  const effort = await task("only an effort", { effort: "low" });
  await l.settled(effort);
  expect(await l.attempts(effort)).toMatchObject([{ state: "failed", why: expect.stringContaining("gone/retired-model") }]);
  expect(await l.specs(agent)).toHaveLength(boxes);
});
