import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { boardWorld, type BoardWorld } from "../board-world.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";
import { block, close, createTask, settleChat, startChat } from "../../src/work/index.ts";
import { agentTask, grantCore, numberOf, ownerTask, run } from "./task-tools-kit.ts";

// Audit fixes in the work, board-read and conversation seams, each through the route, tool or event that meets them.

let w: BoardWorld | undefined;
let l: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
  await l?.close();
  l = undefined;
});

test("a merge never gives a live wait another task's question, and the answer lands on the wait Home names", async () => {
  const x = (w = await boardWorld());
  const ask = async (key: string, question: string) => {
    const agent = await x.agent(key);
    x.bodies.set(agent, async (a) => {
      if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", question);
      return {};
    });
    const id = await x.task(agent, { title: key });
    await until("ask", async () => (await x.q("select waiting_on from core.tasks where id = $1", [id]))[0]?.waiting_on?.wait);
    return id;
  };
  const target = await ask("vendor", "Which vendor?");
  const from = await ask("date", "Which date?");
  const Row = z.object({ question: z.object({ text: z.string() }), wait: z.string() });
  const row = async () => {
    const home = z.object({ needs: z.object({ rows: z.array(z.object({ task: z.object({ id: z.string() }).nullable() }).loose()) }) }).parse((await x.call("GET", "/api/home")).body);
    return Row.parse(home.needs.rows.find((r) => r.task?.id === target));
  };
  const before = await row();
  expect((await x.call("POST", "/api/tasks/:id/merge", { params: { id: from }, input: { into: target } })).status).toBe(200);
  const after = await row();
  expect([after.question.text, after.wait]).toEqual(["Which vendor?", before.wait]);
  const detail = z.object({ waiting: z.object({ questions: z.array(z.object({ question: z.string() })) }) }).parse((await x.call("GET", "/api/tasks/:id", { params: { id: target } })).body);
  expect(detail.waiting.questions.map((q) => q.question)).toEqual(["Which vendor?"]);
});

test("an agent's recurring task takes the same cron rule as the Board: five fields, aliases and a line that runs", async () => {
  const x = (l = await loopWorld());
  const rhea = await x.agent("rhea");
  await grantCore(x, rhea, "task_recurring");
  const weekly = await ownerTask(x, "Weekly team update");
  const n = await numberOf(x, weekly);
  const set = (cron: string) => ["task_recurring", { task: n, action: "set", cron, tz: "Asia/Dubai" }] as [string, unknown];
  const r = await run(x, rhea, () => agentTask(x, rhea), set("*/5 * * * * *"), set("0 0 31 2 *"), set("@midnight"));
  expect(r.out[0]).toContain("invalid");
  expect(r.out[1]).toContain("invalid");
  expect(r.out[2]).toContain("repeats on schedule");
  expect(await x.q("select s.cron from core.schedules s join core.tasks t on t.schedule_id = s.id where t.id = $1", [weekly])).toEqual([{ cron: "@midnight" }]);
}, 30_000);

test("a chat waiting on another task is not settled, and a settled chat its blocker wakes returns to the active list", async () => {
  const { world } = await import("../fixture.ts");
  const x = await world();
  try {
    const agent = await x.agent("chatty");
    const made = await x.tx((t) => startChat(t, agent, x.owner, "Please make the update"));
    if ("code" in made) throw new Error(made.why);
    const chat = made.task;
    await x.settled(chat);
    const blocker = (title: string) => x.tx((t) => createTask(t, { title, assignee: { user: x.ownerId }, by: x.owner, authority: "owner" }));
    const first = await blocker("Owner must clarify");
    expect(await x.tx((t) => block(t, chat, [first], { actor: x.owner, authority: "owner" }))).toEqual({ ok: true });
    expect(await x.tx((t) => settleChat(t, chat, true, x.owner))).toMatchObject({ code: "chat_busy" });
    await x.tx((t) => close(t, first, "done", x.owner));
    await x.settled(chat, 2);
    expect(await x.tx((t) => settleChat(t, chat, true, x.owner))).toEqual({ settled: true });
    const second = await blocker("Owner must also decide");
    expect(await x.tx((t) => block(t, chat, [second], { actor: x.owner, authority: "owner" }))).toEqual({ ok: true });
    await x.tx((t) => close(t, second, "done", x.owner));
    await x.settled(chat, 3);
    expect((await x.q("select settled_at from core.tasks where id = $1", [chat]))[0]?.settled_at).toBeNull();
  } finally {
    await x.close();
  }
}, 30_000);
