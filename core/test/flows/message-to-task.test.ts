import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { append } from "../../src/events/index.ts";
import { Actor, TaskId, type AgentId } from "../../src/kinds/index.ts";
import { close, comment, type AttemptCtx } from "../../src/work/index.ts";
import fixture from "../fixtures/slack-message.json" with { type: "json" };
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

const Fixture = z.object({ input: z.object({ source: z.string(), sourceId: z.string(), kind: z.string(), actor: Actor, body: z.object({ text: z.string() }) }) });
const event = Fixture.parse(fixture).input;
const Ev = z.object({ kind: z.literal("event"), body: z.object({ text: z.string() }) });
const Needs = z.object({ kind: z.literal("child.needs"), child: TaskId });
const of = <T>(s: z.ZodType<T>, a: AttemptCtx) => a.inputs.flatMap((n) => (s.safeParse(n.body).success ? [s.parse(n.body)] : []));

let w: World;
afterEach(async () => w?.close());

// Intake files a task for B from each Slack event, and answers B's questions on B's task.
async function intakeWorld(o: { settler?: boolean } = {}) {
  w = await world();
  const intake = await w.agent("intake");
  const b = await w.agent("b");
  // b's first run (the dispatched task) does nothing; a test's own body replaces it between settled runs.
  w.bodies.set(b, async () => ({}));
  const settler = o.settler ? await w.agent("settler", true) : undefined;
  // The standing task's first run does nothing; the real body replaces it between settled runs.
  w.bodies.set(intake, async () => ({}));
  const standing = await w.task(intake, { title: "Intake inbox" });
  await w.settled(standing);
  await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, '{slack}')", [w.ws, intake, standing]);
  const answer = async (a: AttemptCtx) => {
    for (const n of of(Needs, a)) await a.comment(`a:${n.child}`, "aidenhq", n.child);
    return {};
  };
  w.bodies.set(intake, async (a) => {
    for (const e of of(Ev, a)) await a.createTask("dispatch", { title: e.body.text, body: e.body.text, assignee: { agent: b } });
    return answer(a);
  });
  if (settler) w.bodies.set(settler, answer);
  return { intake, b, standing, settler };
}
const childOf = async (b: AgentId) => until("the filed task", async () => (await w.q("select * from core.tasks where assignee_agent_id = $1", [b]))[0]);
const publish = () => w.tx((x) => append(x.tx, x.ws, event));

test("captured slack message becomes a task", async () => {
  const { intake, b, standing } = await intakeWorld();
  await publish();
  const child = await childOf(b);
  expect([child.title, child.created_authority, child.created_by.agent]).toEqual([event.body.text, "external", intake]);
  await w.settled(standing, 2);
  const [, run] = await w.attempts(standing);
  expect(run?.state).toBe("done");
  expect(await w.steps(run?.id)).toEqual(["admitted", "inputs", "createTask:dispatch", "finish"]);
  expect(child.created_by.attempt).toBe(run?.id);
  const sub = (await w.q("select position from core.subscriptions where owner_kind = 'agent'"))[0];
  const ev = (await w.q("select position from events.log where source = 'slack'"))[0];
  // The checkpoint reaches the router's position, past the message.
  expect(BigInt(sub.position)).toBeGreaterThanOrEqual(BigInt(ev.position));

  expect(await publish()).toEqual({ duplicate: true });
  await Bun.sleep(300);
  expect((await w.q("select 1 from core.tasks where assignee_agent_id = $1", [b])).length).toBe(1);
});

test("child needs help wakes its requester", async () => {
  const { b, standing } = await intakeWorld();
  let got: unknown;
  w.bodies.set(b, async (a) => {
    await a.step("before", () => w.mark("before"));
    got = await a.ask("q1", "which repo?");
    return {};
  });
  await publish();
  const child = await childOf(b);
  await w.settled(child.id);
  expect(got).toEqual({ reply: "aidenhq" });
  const runs = await w.attempts(child.id);
  expect([runs.length, runs[0]?.state, await w.marks("before")]).toEqual([1, "done", 1]);
  expect((await w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [standing])).length).toBe(1);
  expect((await w.q("select status from core.tasks where id = $1", [child.id]))[0].status).toBe("open");
});

async function askAfterParentCloses(x: { b: AgentId; standing: TaskId; intake: AgentId }) {
  await publish();
  const child = await childOf(x.b);
  await w.settled(child.id);
  await w.tx((t) => close(t, x.standing, "done", w.owner));
  const intakeRuns = (await w.attempts(x.standing)).length;
  w.bodies.set(x.b, async (a) => {
    await a.ask("q1", "which repo?");
    return {};
  });
  await w.tx((t) => comment(t, child.id, { body: "go", by: w.owner }));
  return { child, intakeRuns };
}

test("a closed requester falls through to the settler agent", async () => {
  const x = await intakeWorld({ settler: true });
  const { child, intakeRuns } = await askAfterParentCloses(x);
  await w.settled(child.id, 2);
  const settle = await w.q("select t.id from core.tasks t join core.effects e on e.ref_id = t.id::text where e.effect_key like $1", [`settle:${child.id}:%`]);
  expect(settle.length).toBe(1);
  expect((await w.attempts(settle[0].id)).map((r) => r.state)).toEqual(["done"]);
  expect((await w.attempts(child.id)).map((r) => r.state)).toEqual(["done", "done"]);
  expect([(await w.events("notice.owner")).length, (await w.attempts(x.standing)).length]).toEqual([0, intakeRuns]);
});

test("with no settler the question goes to the owner", async () => {
  const x = await intakeWorld();
  const { child, intakeRuns } = await askAfterParentCloses(x);
  const task = await until("child waits for the owner", async () => (await w.q("select status, waiting_on from core.tasks where id = $1 and status = 'waiting_owner'", [child.id]))[0]);
  expect(task.waiting_on.requester).toEqual({ kind: "owner" });
  expect([(await w.events("notice.owner")).length, (await w.attempts(x.standing)).length]).toEqual([1, intakeRuns]);
});
