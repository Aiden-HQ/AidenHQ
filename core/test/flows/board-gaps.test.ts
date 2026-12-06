import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { InputError } from "../../src/board/index.ts";
import { askForm } from "../../src/board/reads/home.ts";
import { AttemptId } from "../../src/kinds/index.ts";
import { close, comment, createTask, type AttemptCtx } from "../../src/work/index.ts";
import { boardWorld, type BoardWorld } from "../board-fixture.ts";
import { until } from "../until.ts";

let w: BoardWorld | undefined;
const gates: (() => void)[] = [];
afterEach(async () => {
  for (const g of gates.splice(0)) g();
  await w?.close();
  w = undefined;
});
const open = async (o: Parameters<typeof boardWorld>[0] = {}) => (w = await boardWorld(o));
const Rows = z.object({ total: z.number(), rows: z.array(z.object({ kind: z.string() }).loose()) });

test("an ask's form gives Home its one-tap options and questions, and plain asks are typed", async () => {
  const form = `Which vendor?\n<!-- aidenhq-questions:${JSON.stringify([
    { question: "Which vendor?", options: ["Acme (recommended)", "Approve the spend", "Globex"] },
    { question: "When?", options: ["Today", "Next week"], multi: true },
    { question: "No choices", options: [] },
  ])} -->`;
  expect(askForm(form)).toEqual({
    text: "Which vendor?",
    questions: [
      { question: "Which vendor?", options: ["Acme (recommended)", "Globex"] },
      { question: "When?", options: ["Today", "Next week"], multi: true },
    ],
  });
  expect(askForm("Just tell me")).toEqual({ text: "Just tell me", questions: [{ question: "Just tell me", options: [] }] });
  expect(askForm("Broken <!-- aidenhq-questions:[nope] -->").questions).toEqual([{ question: "Broken", options: [] }]);

  const x = await open();
  const asker = await x.agent("asker");
  x.bodies.set(asker, async (a: AttemptCtx) => {
    if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", form);
    return {};
  });
  const task = await x.task(asker, { title: "Pick a vendor" });
  await until("the ask", async () => (await x.q("select status from core.tasks where id = $1", [task]))[0]?.status === "waiting_owner");
  const home = z.object({ needs: Rows }).parse((await x.call("GET", "/api/home")).body);
  expect(home.needs.rows.find((r) => r.kind === "answer")).toMatchObject({ question: { text: "Which vendor?", untrusted: true }, options: ["Acme (recommended)", "Globex"], questions: [{ question: "Which vendor?" }, { question: "When?", multi: true }] });
});

test("Home's needs page past the first ten, and a page past the end still counts them", async () => {
  const x = await open();
  for (let i = 0; i < 12; i++) expect((await x.call("POST", "/api/tasks", { input: { title: `Reply ${i}`, assignee: "me", labels: ["needs-response"] } })).status).toBe(200);
  const home = z.object({ needs: Rows }).parse((await x.call("GET", "/api/home")).body);
  expect([home.needs.total, home.needs.rows.length]).toEqual([12, 10]);
  const rest = Rows.parse((await x.call("GET", "/api/home/needs", { input: { offset: "10" } })).body);
  expect([rest.total, rest.rows.length]).toEqual([12, 2]);
  const all = Rows.parse((await x.call("GET", "/api/home/needs", { input: {} })).body);
  expect(all.rows.length).toBe(12);
  expect(Rows.parse((await x.call("GET", "/api/home/needs", { input: { offset: "40" } })).body)).toEqual({ total: 12, rows: [] });
});

test("since offers reopen on an owner task an agent closed, and Home names today's brief", async () => {
  const x = await open();
  const triage = await x.agent("triage");
  const by = { kind: "agent" as const, agent: triage, attempt: AttemptId.parse(randomUUID()) };
  const auto = await x.tx((t) => createTask(t, { title: "Old newsletter", assignee: { user: x.ownerId }, by, authority: "owner" }));
  const mine = await x.tx((t) => createTask(t, { title: "Mine", assignee: { user: x.ownerId }, by: x.owner, authority: "owner" }));
  await x.tx((t) => close(t, auto, "done", by));
  await x.tx((t) => close(t, mine, "done", x.owner));
  const Since = z.object({ since: z.object({ items: z.array(z.object({ task: z.object({ id: z.string() }).nullable(), reopen: z.literal(true).optional() })) }) });
  const items = Since.parse((await x.call("GET", "/api/home")).body).since.items;
  expect(items.find((i) => i.task?.id === auto)?.reopen).toBe(true);
  expect(items.find((i) => i.task?.id === mine)?.reopen).toBeUndefined();
  // Reopened, it no longer offers it.
  expect((await x.call("POST", "/api/tasks/:id/reopen", { params: { id: auto } })).status).toBe(200);
  expect(Since.parse((await x.call("GET", "/api/home")).body).since.items.find((i) => i.task?.id === auto)?.reopen).toBeUndefined();

  expect("brief" in z.object({}).loose().parse((await x.call("GET", "/api/home")).body)).toBe(false);
  await x.call("POST", "/api/tasks", { input: { title: "Brief, Monday", assignee: "me", labels: ["daily-brief"] } });
  const made = z.object({ id: z.string(), identifier: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title: "Brief, Tuesday", assignee: "me", labels: ["daily-brief"] } })).body);
  expect((await x.call("GET", "/api/home")).body).toMatchObject({ brief: { task: made.id, identifier: made.identifier } });
});

test("Get started: a step skipped and brought back, per user, and the teammate's first look", async () => {
  const x = await open({ ports: { status: { facts: async () => ({ model: { ready: true, state: "ready" }, reach: { set: false, transports: [] }, connected: ["gmail"] }) } } });
  const mailer = await x.agent("mailer");
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gmail', 'read')", [x.ws, mailer]);
  const started = async () => z.object({ getStarted: z.object({ phase: z.string(), steps: z.array(z.object({ id: z.string(), state: z.string() })), teammate: z.object({ look: z.string() }).nullable() }) }).parse((await x.call("GET", "/api/home")).body).getStarted;
  expect((await started()).teammate?.look).toBe("none");
  expect((await x.call("POST", "/api/get-started/skip", { input: { step: "reach" } })).status).toBe(200);
  expect((await started()).steps.find((s) => s.id === "reach")?.state).toBe("skipped");
  expect(await x.call("POST", "/api/get-started/skip", { input: { step: "model" } }).catch((e: unknown) => e)).toBeInstanceOf(InputError);
  // Skipping the teammate too leaves nothing to do: the card is done.
  await x.call("POST", "/api/get-started/skip", { input: { step: "teammate" } });
  expect((await started()).phase).toBe("done");
  await x.call("POST", "/api/get-started/skip", { input: { step: "reach", skipped: false } });
  expect(await started()).toMatchObject({ phase: "open", steps: [{ state: "done" }, { state: "skipped" }, { state: "todo" }] });
  // Its first look: running, then failed.
  const g = Promise.withResolvers<void>();
  gates.push(g.resolve);
  x.bodies.set(mailer, async () => {
    await g.promise;
    throw new Error("no inbox");
  });
  const t = await x.task(mailer);
  await until("running", async () => (await started()).teammate?.look === "running");
  expect((await started()).steps.find((s) => s.id === "teammate")?.state).toBe("done");
  g.resolve();
  await x.settled(t);
  expect((await started()).teammate?.look).toBe("failed");
});

test("Stop ends a running run and a run parked on an ask, and nothing reruns until new input", async () => {
  const x = await open();
  const agent = await x.agent("worker");
  const g = Promise.withResolvers<void>();
  gates.push(g.resolve);
  let runs = 0;
  x.bodies.set(agent, async (a: AttemptCtx) => {
    runs++;
    if (runs === 1) await g.promise;
    if (runs === 2) await a.ask("q", "Which one?");
    return {};
  });
  const task = await x.task(agent, { title: "Long job" });
  await until("running", async () => (await x.attempts(task)).length === 1);
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: task } })).body).toEqual({ stopped: true });
  expect((await x.attempts(task))[0]).toMatchObject({ state: "superseded", why: "stopped by the owner" });
  expect(await x.pending(agent, task)).toMatchObject({ live_run: null });
  expect((await x.events("attempt.stopped")).length).toBe(1);
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: task } })).body).toEqual({ stopped: false });
  g.resolve();

  // The owner's next word starts a fresh run, which parks on an ask; Stop ends that too, and the wait goes with it.
  await x.call("POST", "/api/tasks/:id/comments", { params: { id: task }, input: { body: "try again" } });
  await until("the ask", async () => (await x.q("select status from core.tasks where id = $1", [task]))[0]?.status === "waiting_owner");
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: task } })).body).toEqual({ stopped: true });
  expect((await x.q("select status, waiting_on from core.tasks where id = $1", [task]))[0]).toEqual({ status: "open", waiting_on: null });
  expect(runs).toBe(2);
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: randomUUID() } })).status).toBe(404);
});

test("Not right files a correction tied to the reply, as the owner's word on the task", async () => {
  const x = await open();
  const agent = await x.agent("writer");
  x.bodies.set(agent, async () => ({ reply: "Here is the draft" }));
  const task = await x.task(agent, { title: "Draft it" });
  await x.settled(task);
  const reply = z.string().parse((await x.q("select id from core.comments where task_id = $1 and author->>'kind' = 'agent'", [task]))[0]?.id);
  const r = await x.call("POST", "/api/tasks/:id/not-right", { params: { id: task }, input: { text: "Too long", reply } });
  expect(r).toMatchObject({ status: 200, body: { task } });
  expect(await x.q("select reply_id, body from core.corrections where task_id = $1", [task])).toEqual([{ reply_id: reply, body: "Too long" }]);
  expect((await x.q("select body from core.comments where id = $1", [z.object({ comment: z.string() }).parse(r.body).comment]))[0]?.body).toBe("Not right: Too long");
  // The owner's word is input: the agent runs again.
  await x.settled(task, 2);
  // A reply that isn't an agent's on this task is refused, and nothing is filed.
  const own = await x.tx((t) => comment(t, task, { body: "mine", by: x.owner }));
  expect((await x.call("POST", "/api/tasks/:id/not-right", { params: { id: task }, input: { text: "x", reply: own } })).status).toBe(404);
  expect((await x.q("select count(*)::int as n from core.corrections"))[0].n).toBe(1);
});

test("a chat message resent with its request id posts once", async () => {
  const x = await open();
  const agent = await x.agent("helper");
  const chat = await x.tx((t) => createTask(t, { title: "Chat", assignee: { agent }, by: x.owner, authority: "owner" }));
  await x.q("update core.agents set chat_task = $2 where id = $1", [agent, chat]);
  const request = randomUUID();
  const send = () => x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi", request } });
  const [a, b] = [await send(), await send()];
  expect(a.body).toEqual(b.body);
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'hi'", [chat]))[0].n).toBe(1);
  await x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi" } });
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'hi'", [chat]))[0].n).toBe(2);
});
