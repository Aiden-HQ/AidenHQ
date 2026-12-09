// The task page's reads and writes that the legacy board had: an owner's task repeating through a teammate and stopping, the family
// a task started with what it cost, the one-line pointers on a delegated card, and the routing description on an assignee.
import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { boardWorld, type BoardWorld } from "./../board-fixture.ts";
import { createTask } from "../../src/work/index.ts";
import { until } from "../until.ts";

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
const open = async () => (w = await boardWorld());

test("a task the owner holds repeats through a named teammate, and Stop repeating ends only that schedule", async () => {
  const x = await open();
  const agent = await x.agent("reporter");
  const mine = await x.tx((t) => createTask(t, { title: "Weekly review", body: "Review the week.", assignee: { user: x.ownerId }, by: x.owner, authority: "owner" }));
  const input = { cron: "0 9 * * 1", tz: "UTC" };
  // Without a teammate to run the copies there is nothing to file them to.
  expect((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: mine }, input })).body).toMatchObject({ code: "owner_task" });
  const made = z.object({ schedule: z.string() }).parse((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: mine }, input: { ...input, agent } })).body);
  expect((await x.q("select agent_id from core.schedules where id = $1", [made.schedule]))[0]?.agent_id).toBe(agent);
  // A routine a module declared has no task definition behind it: it is not stopped here.
  const routine = z.object({ id: z.string() }).parse((await x.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, $3, '0 8 * * *', 'UTC', now()) returning id", [x.ws, agent, JSON.stringify({ title: "Routine", body: "Do it." })]))[0]);
  const other = await x.tx((t) => createTask(t, { title: "Other", body: "x", assignee: { agent }, by: x.owner, authority: "owner" }));
  await x.q("update core.tasks set schedule_id = $2 where id = $1", [other, routine.id]);
  expect((await x.call("POST", "/api/tasks/:id/recurring/stop", { params: { id: other } })).body).toEqual({ stopped: false });
  expect(await x.q("select 1 from core.schedules where id = $1", [routine.id])).toHaveLength(1);
  expect((await x.call("POST", "/api/tasks/:id/recurring/stop", { params: { id: mine } })).body).toEqual({ stopped: true });
  expect(await x.q("select 1 from core.schedules where id = $1", [made.schedule])).toHaveLength(0);
  expect((await x.call("POST", "/api/tasks/:id/recurring/stop", { params: { id: mine } })).body).toEqual({ stopped: false });
});

test("a task shows the work it started: each sub-task with its holder, state and billed cost, and the family's totals", async () => {
  const x = await open();
  const lead = await x.agent("lead");
  const helper = await x.agent("helper");
  const parent = await x.task(lead, { title: "Ship the report" });
  const child = await x.task(helper, { title: "Pull the numbers", parent });
  const grand = await x.task(helper, { title: "Check one figure", parent: child });
  await x.settled(parent);
  await x.settled(child);
  const attempt = z.string().parse((await x.attempts(child))[0]?.id);
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, tokens, model) values ($1, $2, 'k1', 's', 'settled', 0.25, $3, 'ran-on-this')", [x.ws, attempt, JSON.stringify({ input: 100, cached: 50, output: 10 })]);
  // A reservation is not billed yet.
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, reserved_usd) values ($1, $2, 'k2', 's', 'reserved', 9)", [x.ws, attempt]);
  const got = z.object({ lineage: z.object({ rows: z.array(z.object({ task: z.object({ id: z.string() }), depth: z.number(), usd: z.number(), tokens: z.number(), agent: z.string().nullable(), model: z.string().nullable() })), total: z.object({ tasks: z.number(), usd: z.number(), runs: z.number() }) }) }).parse((await x.call("GET", "/api/tasks/:id", { params: { id: parent } })).body);
  expect(got.lineage.rows.map((r) => [r.task.id, r.depth])).toEqual([[child, 1], [grand, 2]]);
  expect(got.lineage.rows[0]).toMatchObject({ usd: 0.25, tokens: 160, agent: "helper", model: "ran-on-this" });
  expect(got.lineage.total).toMatchObject({ tasks: 3, usd: 0.25 });
  // A task that delegated nothing has no lineage.
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: grand } })).body).not.toHaveProperty("lineage");
});

test("a delegated card points at the run that failed, and an assignee carries its routing description", async () => {
  const x = await open();
  const agent = await x.agent("scribe");
  await x.q("update core.agents set description = 'Writes up meeting notes' where id = $1", [agent]);
  x.bodies.set(agent, async () => {
    throw new Error("no notes app");
  });
  const task = await x.task(agent, { title: "Write notes" });
  await until("failed work", async () => (await x.pending(agent, task))?.failed_rev !== null && (await x.pending(agent, task))?.live_run === null);
  const run = z.string().parse((await x.attempts(task)).at(-1)?.id);
  const board = z.object({ assignees: z.array(z.object({ key: z.string(), role: z.string().optional() })), work: z.array(z.object({ id: z.string(), failed: z.boolean(), attention: z.object({ run: z.string().optional() }).optional() })) }).parse((await x.call("GET", "/api/board")).body);
  expect(board.assignees.find((a) => a.key === agent)?.role).toBe("Writes up meeting notes");
  expect(board.work.find((c) => c.id === task)).toMatchObject({ failed: true, attention: { run } });
});

test("a copy a schedule filed cannot stop its definition's schedule, and a module's keyed routine is never stopped here", async () => {
  const x = await open();
  const agent = await x.agent("reporter");
  const template = await x.task(agent, { title: "Daily report" });
  await x.settled(template);
  const made = z.object({ schedule: z.string() }).parse((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: template }, input: { cron: "0 9 * * *", tz: "UTC" } })).body);
  const copy = z.object({ task: z.string() }).parse((await x.call("POST", "/api/schedules/:id/run", { params: { id: made.schedule }, input: { request: crypto.randomUUID() } })).body).task;
  expect((await x.call("POST", "/api/tasks/:id/recurring/stop", { params: { id: copy } })).body).toEqual({ stopped: false });
  expect(await x.q("select 1 from core.schedules where id = $1", [made.schedule])).toHaveLength(1);
  // A routine a module declared has a key, whatever its text says.
  await x.q("update core.schedules set key = 'routine', module = 'mod' where id = $1", [made.schedule]);
  expect((await x.call("POST", "/api/tasks/:id/recurring/stop", { params: { id: template } })).body).toEqual({ stopped: false });
  await x.q("update core.schedules set key = null, module = null where id = $1", [made.schedule]);
  expect((await x.call("POST", "/api/tasks/:id/recurring/stop", { params: { id: template } })).body).toEqual({ stopped: true });
});
