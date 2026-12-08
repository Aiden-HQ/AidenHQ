import { afterEach, expect, test } from "bun:test";
import { OPENROUTER_PICKS } from "../../src/models/index.ts";
import { answer, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// An agent's manifest `model` and `effort` (core.agents.model/effort) run its tasks where it has no pick of its own, as
// legacy's admission ran them; a routine's role on the task resolves the same way.
test("an agent's declared model and effort run its tasks; its own pick and the task's model still win", async () => {
  w = await loopWorld();
  const reviewer = await w.agent("ui-reviewer");
  await w.q("update core.agents set model = 'role:advisor' where id = $1", [reviewer]);
  w.replyAs(reviewer, { events: answer("Reviewed.") });
  await w.settled(await w.task(reviewer, { title: "review" }));
  expect(w.bodies(reviewer).at(-1)?.["model"]).toBe(OPENROUTER_PICKS.advisor.model);

  const careful = await w.agent("careful");
  await w.q("update core.agents set model = 'role:default', effort = 'low' where id = $1", [careful]);
  w.replyAs(careful, { events: answer("Done.") });
  await w.settled(await w.task(careful, { title: "think" }));
  const body = w.bodies(careful).at(-1);
  expect(body?.["model"]).toBe(OPENROUTER_PICKS.default.model);
  expect(body?.["reasoning"]).toMatchObject({ effort: "low" });

  // The agent's own pick on the provider stands over its declaration.
  await w.q("update core.agents set models = $2 where id = $1", [reviewer, JSON.stringify({ openrouter: { model: OPENROUTER_PICKS.checker.model, effort: "low" } })]);
  w.replyAs(reviewer, { events: answer("Reviewed again.") });
  await w.settled(await w.task(reviewer, { title: "review again" }));
  expect(w.bodies(reviewer).at(-1)?.["model"]).toBe(OPENROUTER_PICKS.checker.model);
});

test("a routine's own model runs its tasks", async () => {
  w = await loopWorld();
  const agent = await w.agent("sweeper");
  w.replyAs(agent, { events: answer("Swept.") });
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, $3, '0 0 1 1 *', 'UTC', now() - interval '1 minute')", [w.ws, agent, JSON.stringify({ title: "sweep", model: "role:checker" })]);
  const task = await until("the routine's run", async () => (await w!.q("select id from core.tasks where title = 'sweep'"))[0]?.id);
  await w.settled(task);
  expect(w.bodies(agent).at(-1)?.["model"]).toBe(OPENROUTER_PICKS.checker.model);
});
