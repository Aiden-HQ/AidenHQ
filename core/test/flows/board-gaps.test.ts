import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BoardOpts } from "../../src/board/index.ts";
import { AgentId, AttemptId } from "../../src/kinds/index.ts";
import { close, comment, createTask, type AttemptCtx } from "../../src/work/index.ts";
import { boardModulesWorld, boardWorld, workerModule, type BoardWorld } from "../board-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

let w: BoardWorld | undefined;
const gates: (() => void)[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const g of gates.splice(0)) g();
  await w?.close();
  w = undefined;
});
const open = async (o: Parameters<typeof boardWorld>[0] = {}) => (w = await boardWorld(o));
// The connections Home's Get started reads as connected (the model provider's among them): rows, as a module host's sign-in leaves them.
const connect = async (x: BoardWorld, ...names: string[]) => {
  for (const name of names) {
    await x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [x.ws, name]);
    await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $2, '{}', 'connected') on conflict (workspace_id, name) do update set status = 'connected'", [x.ws, name]);
  }
};
const Rows = z.object({ total: z.number(), rows: z.array(z.object({ kind: z.string() }).loose()) });

test("an ask's form gives Home its one-tap options and questions, and plain asks are typed", async () => {
  const form = `Which vendor?\n<!-- aidenhq-questions:${JSON.stringify([
    { question: "Which vendor?", options: ["Acme (recommended)", "Approve the spend", "Globex"] },
    { question: "When?", options: ["Today", "Next week"], multi: true },
    { question: "No choices", options: [] },
  ])} -->`;
  const x = await open();
  const asker = await x.agent("asker");
  x.bodies.set(asker, async (a: AttemptCtx) => {
    if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", form);
    return {};
  });
  const plain = await x.agent("plain");
  x.bodies.set(plain, async (a: AttemptCtx) => {
    if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", "Just tell me <!-- aidenhq-questions:[nope] -->");
    return {};
  });
  // A first question left with no options gives the card no one-tap answers: another question's never stand in.
  const approver = await x.agent("approver");
  x.bodies.set(approver, async (a: AttemptCtx) => {
    const form = JSON.stringify([{ question: "Which vendor?", options: ["Approve the spend"] }, { question: "When?", options: ["Today", "Next week"] }]);
    if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", `Which vendor?\n<!-- aidenhq-questions:${form} -->`);
    return {};
  });
  const task = await x.task(asker, { title: "Pick a vendor" });
  const typed = await x.task(plain, { title: "Free text" });
  const dropped = await x.task(approver, { title: "Vendor and day" });
  await until("the asks", async () => (await x.q("select count(*)::int as n from core.tasks where status = 'waiting_owner'"))[0]?.n === 3);
  const rows = z.object({ needs: Rows }).parse((await x.call("GET", "/api/home")).body).needs.rows;
  const row = (id: string) => rows.find((r) => z.object({ task: z.object({ id: z.string() }) }).safeParse(r).data?.task.id === id);
  // Approval-like and option-less choices are dropped; the marker never shows in the question.
  expect(row(task)).toMatchObject({
    question: { text: "Which vendor?", untrusted: true },
    options: ["Acme (recommended)", "Globex"],
    questions: [
      { question: "Which vendor?", options: ["Acme (recommended)", "Globex"] },
      { question: "When?", options: ["Today", "Next week"], multi: true },
    ],
  });
  expect(row(dropped)).toMatchObject({ options: [], questions: [{ question: "When?", options: ["Today", "Next week"] }] });
  expect(row(typed)).toMatchObject({ question: { text: "Just tell me" }, options: [], questions: [{ question: "Just tell me", options: [] }] });
});

test("an answer names the wait it answers, and one the task has moved past is refused as stale", async () => {
  const x = await open();
  const asker = await x.agent("asker");
  x.bodies.set(asker, async (a: AttemptCtx) => {
    if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", "Which vendor?");
    return {};
  });
  const task = await x.task(asker, { title: "Pick a vendor" });
  await until("the ask", async () => (await x.q("select status from core.tasks where id = $1", [task]))[0]?.status === "waiting_owner");
  const need = z.object({ needs: z.object({ rows: z.array(z.object({ wait: z.string() }).loose()) }) }).parse((await x.call("GET", "/api/home")).body).needs.rows[0];
  const issue = z.object({ waiting: z.object({ wait: z.string() }) }).parse((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body);
  expect(need?.wait).toBeTruthy();
  expect(issue.waiting.wait).toBe(need?.wait ?? "");
  const answer = (wait?: string) => x.call("POST", "/api/tasks/:id/comments", { params: { id: task }, input: { body: "Acme", ...(wait ? { wait } : {}) } });
  // A wait that isn't the task's is refused and nothing is posted.
  expect(await answer("w:some-earlier-ask")).toMatchObject({ status: 409, body: { code: "stale" } });
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'Acme'", [task]))[0].n).toBe(0);
  // A wait of another kind (an approval's, a delivery's) can't be answered by a comment.
  await x.q("update core.tasks set waiting_on = jsonb_set(waiting_on, '{kind}', '\"delivery\"') where id = $1", [task]);
  expect((await answer(need?.wait)).status).toBe(409);
  await x.q("update core.tasks set waiting_on = jsonb_set(waiting_on, '{kind}', '\"reply\"') where id = $1", [task]);
  expect((await answer(need?.wait)).status).toBe(200);
  await x.settled(task);
  // Answered: the same answer sent again (another tab) is refused, not applied twice.
  expect(await answer(need?.wait)).toMatchObject({ status: 409, body: { code: "stale" } });
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'Acme'", [task]))[0].n).toBe(1);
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
  // Closed again by the owner, the agent's old closure offers nothing.
  await x.call("POST", "/api/tasks/:id/close", { params: { id: auto }, input: {} });
  expect(Since.parse((await x.call("GET", "/api/home")).body).since.items.filter((i) => i.task?.id === auto).map((i) => i.reopen)).toEqual([undefined, undefined]);

  expect("brief" in z.object({}).loose().parse((await x.call("GET", "/api/home")).body)).toBe(false);
  await x.call("POST", "/api/tasks", { input: { title: "Brief, Monday", assignee: "me", labels: ["daily-brief"] } });
  const made = z.object({ id: z.string(), identifier: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title: "Brief, Tuesday", assignee: "me", labels: ["daily-brief"] } })).body);
  expect((await x.call("GET", "/api/home")).body).toMatchObject({ brief: { task: made.id, identifier: made.identifier } });
  // Read and closed, a brief is no longer offered.
  for (const t of await x.q("select id from core.tasks where 'daily-brief' = any(labels)")) await x.call("POST", "/api/tasks/:id/close", { params: { id: z.string().parse(t.id) }, input: {} });
  expect("brief" in z.object({}).loose().parse((await x.call("GET", "/api/home")).body)).toBe(false);
});

test("Tips: one dismissed, all hidden and brought back, kept per user", async () => {
  const x = await open();
  await connect(x, "openrouter");
  const tips = async () => z.object({ getStarted: z.object({ tips: z.object({ hidden: z.boolean(), dismissed: z.array(z.string()) }) }) }).parse((await x.call("GET", "/api/home")).body).getStarted.tips;
  expect(await tips()).toEqual({ hidden: false, dismissed: [] });
  expect((await x.call("POST", "/api/get-started/tips", { input: { dismiss: "cc" } })).status).toBe(200);
  expect((await x.call("POST", "/api/get-started/tips", { input: { dismiss: "cc" } })).status).toBe(200);
  expect((await x.call("POST", "/api/get-started/tips", { input: { dismiss: "hire" } })).status).toBe(200);
  expect(await tips()).toEqual({ hidden: false, dismissed: ["cc", "hire"] });
  expect((await x.call("POST", "/api/get-started/tips", { input: { hidden: true } })).status).toBe(200);
  expect(await tips()).toEqual({ hidden: true, dismissed: ["cc", "hire"] });
  expect((await x.call("POST", "/api/get-started/tips", { input: { hidden: false } })).status).toBe(200);
  expect((await tips()).hidden).toBe(false);
  // One thing at a time, and an id is a plain word.
  expect((await x.call("POST", "/api/get-started/tips", { input: { hidden: true, dismiss: "cc" } })).status).toBe(400);
  expect((await x.call("POST", "/api/get-started/tips", { input: { dismiss: "No Way!" } })).status).toBe(400);
});

test("Home says a live provider plan limit is a quota pause, from the run's own wait record", async () => {
  const x = await open();
  await connect(x, "openrouter");
  const agent = await x.agent("asker");
  // The agent holds its attempt, so the row is running while the test writes the pause onto its own wait record.
  const g = Promise.withResolvers<void>();
  gates.push(g.resolve);
  x.bodies.set(agent, async () => (await g.promise, {}));
  const task = await x.task(agent, { title: "A chat" });
  await until("a running attempt", async () => (await x.attempts(task)).some((a) => a.state === "running"));
  const state = async () => z.object({ getStarted: z.object({ model: z.object({ state: z.string() }) }) }).parse((await x.call("GET", "/api/home")).body).getStarted.model.state;
  expect(await state()).toBe("ready");
  await x.q(
    "update core.attempts set waiting = $3 where workspace_id = $1 and task_id = $2 and state = 'running'",
    [x.ws, task, JSON.stringify({ kind: "timer", name: "pause:m1:1", expires_at: new Date().toISOString(), pause: { kind: "model", state: "quota", message: "the key's credit or spend limit is reached" } })],
  );
  expect(await state()).toBe("quota");
  g.resolve();
});

test("Get started: a step skipped and brought back, per user, and the teammate's first look", async () => {
  // The teammate is a module's agent: `mail` declares it.
  const mail = workerModule("mail", { mail_noop: "{}" }, { extra: "agents:\n  mailer:\n    name: Mailer\n    title: Reads mail.\n    description: Reads the owner's mail.\n    teammate: { job: Mail, sample: Read it. }\n" });
  const x = await boardModulesWorld({ mail: { ...mail, files: { "agents/mailer/AGENTS.md": "Handbook.\n" } } });
  cleanups.push(() => x.close());
  await connect(x, "openrouter", "gmail");
  const mailer = AgentId.parse((await x.q("select id from core.agents where key = 'mailer'"))[0]?.id);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gmail', 'read')", [x.ws, mailer]);
  // The routine whose trial run is its first look.
  const routine = (await x.q("insert into core.schedules (workspace_id, agent_id, task_template, next_at, module, key, trial) values ($1, $2, '{\"title\":\"First look\"}', 'infinity', 'mail', 'mail.triage', true) returning id", [x.ws, mailer]))[0].id;
  const started = async () => z.object({ getStarted: z.object({ phase: z.string(), steps: z.array(z.object({ id: z.string(), state: z.string() })), teammate: z.object({ look: z.string() }).nullable() }) }).parse((await x.call("GET", "/api/home")).body).getStarted;
  expect((await started()).teammate?.look).toBe("none");
  expect((await x.call("POST", "/api/get-started/skip", { input: { step: "reach" } })).status).toBe(200);
  expect((await started()).steps.find((s) => s.id === "reach")?.state).toBe("skipped");
  expect((await x.call("POST", "/api/get-started/skip", { input: { step: "model" } })).status).toBe(400);
  // Skipping the teammate too leaves nothing to do, but the card stays open until the owner finishes Get started.
  await x.call("POST", "/api/get-started/skip", { input: { step: "teammate" } });
  expect((await started()).phase).toBe("open");
  await x.q("update core.workspaces set onboarded_at = now() where id = $1", [x.ws]);
  expect((await started()).phase).toBe("done");
  await x.q("update core.workspaces set onboarded_at = null where id = $1", [x.ws]);
  await x.call("POST", "/api/get-started/skip", { input: { step: "reach", skipped: false } });
  expect(await started()).toMatchObject({ phase: "open", steps: [{ state: "done" }, { state: "skipped" }, { state: "todo" }] });
  // Its first look: running, then failed.
  const g = Promise.withResolvers<void>();
  gates.push(g.resolve);
  // An ordinary run of the teammate is not its first look.
  x.bodies.set(mailer, async () => ({}));
  await x.settled(await x.task(mailer));
  expect(await started()).toMatchObject({ steps: [{}, { state: "done" }, {}], teammate: { look: "none" } });
  x.bodies.set(mailer, async () => {
    await g.promise;
    throw new Error("no inbox");
  });
  const t = await x.tx((c) => createTask(c, { title: "First look", assignee: { agent: mailer }, by: { kind: "schedule", schedule: routine }, authority: "owner", markers: ["run:trial:mail.triage"] }));
  await until("running", async () => (await started()).teammate?.look === "running");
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
  // The body has started, not just the attempt row: a Stop before it starts would skip run 1 and shift the run numbers.
  await until("running", async () => runs === 1 && (await x.attempts(task)).length === 1);
  // The page names the run it showed: a Stop naming another run (one that ended since) stops nothing.
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: task }, input: { run: "01a25f3c-0000-7000-8000-000000000000" } })).body).toEqual({ stopped: false });
  const shown = String((await x.attempts(task))[0]?.id);
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: task }, input: { run: shown } })).body).toEqual({ stopped: true });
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

  // Input that arrives during a run stays owed when the run is stopped: the next run takes it.
  const slow = Promise.withResolvers<void>();
  gates.push(slow.resolve);
  const seen: string[] = [];
  x.bodies.set(agent, async (a: AttemptCtx) => {
    seen.push(...a.inputs.map((n) => JSON.stringify(n.body)));
    if (seen.length === 1) await slow.promise;
    return {};
  });
  await x.call("POST", "/api/tasks/:id/comments", { params: { id: task }, input: { body: "first" } });
  await until("the first runs", async () => seen.length === 1);
  await x.call("POST", "/api/tasks/:id/comments", { params: { id: task }, input: { body: "second" } });
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: task } })).body).toEqual({ stopped: true });
  await until("the second runs", async () => seen.length === 2);
  expect(seen[1]).toContain("second");
  slow.resolve();
  await until("settled", async () => (await x.pending(agent, task))?.live_run === null);

  // A run waiting on a delivery is not stopped: the owner resolves the delivery first.
  const held = Promise.withResolvers<void>();
  gates.push(held.resolve);
  x.bodies.set(agent, async () => (await held.promise, {}));
  await x.call("POST", "/api/tasks/:id/comments", { params: { id: task }, input: { body: "once more" } });
  await until("running again", async () => (await x.attempts(task)).length === 5);
  await x.q(`update core.tasks set status = 'waiting_owner', waiting_on = jsonb_build_object('kind', 'delivery', 'wait', 'w:delivery', 'write', $2::text, 'run', 'r') where id = $1`, [task, randomUUID()]);
  expect((await x.call("POST", "/api/tasks/:id/stop", { params: { id: task } })).body).toMatchObject({ code: "delivery_pending" });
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
  // The drawer marks the reply that was corrected, and only it.
  const view = z.object({ comments: z.array(z.object({ id: z.string(), corrected: z.boolean() })) }).parse((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body);
  expect(view.comments.filter((c) => c.corrected).map((c) => c.id)).toEqual([reply]);
  // An agent's reply names the run it was written in, so the chat can link its trace.
  // Its length rides on the reply itself, so the link survives the thread's 20-attempt cut.
  const named = z.object({ comments: z.array(z.object({ id: z.string(), ran: z.object({ id: z.string(), seconds: z.number() }).optional() })), attempts: z.array(z.object({ id: z.string() })) }).parse((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body);
  const ran = named.comments.find((c) => c.id === reply)?.ran;
  expect(ran?.seconds).toBeGreaterThanOrEqual(0);
  expect(named.attempts.map((a) => a.id)).toContain(ran!.id);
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
  await channelChat(x.q, agent, chat);
  const request = randomUUID();
  const send = () => x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi", request } });
  const [a, b] = [await send(), await send()];
  expect(a.body).toEqual(b.body);
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'hi'", [chat]))[0].n).toBe(1);
  await x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi" } });
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'hi'", [chat]))[0].n).toBe(2);
});

test("a host setting's failure says why, and a pending one waits on the updater until one has answered", async () => {
  const x = await open();
  const saved = await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "timezone" }, value: "Asia/Dubai", base: 0 }] } });
  const revision = z.object({ revision: z.string() }).parse(saved.body).revision;
  const row = async () => z.object({ rows: z.array(z.object({ key: z.string(), host: z.string().optional(), hostDetail: z.string().optional() }).loose()) }).parse((await x.call("GET", "/api/settings", { input: { scope: "core" } })).body).rows.find((r) => r.key === "setting:timezone");
  expect(await row()).toMatchObject({ host: "waiting_updater" });
  await x.q("update core.revisions set host_state = 'failed', host_detail = 'the updater could not write the zone' where id = $1", [revision]);
  expect(await row()).toMatchObject({ host: "failed", hostDetail: "the updater could not write the zone" });
  // The failed apply's automatic undo is newer, and the failure still shows with its reason.
  expect((await x.call("POST", "/api/settings/undo", { input: { revision } })).status).toBe(200);
  expect(await row()).toMatchObject({ host: "failed", hostDetail: "the updater could not write the zone" });
  // Once an updater has settled one revision, a newer pending one is simply pending.
  await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "timezone" }, value: "UTC", base: 2 }] } });
  const r = await row();
  expect(r?.host).toBe("pending");
  expect(r?.hostDetail).toBeUndefined();
});

test("the model catalog for the role picker: listed, or not loaded yet", async () => {
  let list: ReturnType<BoardOpts["models"]["catalog"]> = "cold";
  const x = await open({ board: { models: { catalog: () => list } } });
  expect((await x.call("GET", "/api/models")).body).toMatchObject({ code: "not_ready" });
  const price = { in: 0.1, cachedIn: 0.01, out: 0.4, output: 8192 };
  list = {
    provider: "openrouter",
    models: [
      { id: "old/model", ...price, created: 1_700_000_000 },
      { id: "plain/unlisted", ...price },
      { id: "new/model", ...price, name: "New Model", context: 200_000, created: 1_760_000_000, tools: true, reasoning: false },
    ],
  };
  // Newest first; what the provider's list doesn't carry is null or false, and the name falls back to the id; the vendor is worded and the family drops versions.
  expect((await x.call("GET", "/api/models")).body).toEqual({
    provider: "openrouter",
    models: [
      { id: "new/model", ...price, name: "New Model", provider: "New", family: "new/model", context: 200_000, created: "2025-10-09T08:53:20.000Z", tools: true, reasoning: false },
      { id: "old/model", ...price, name: "old/model", provider: "Old", family: "old/model", context: null, created: "2023-11-14T22:13:20.000Z", tools: false, reasoning: false },
      { id: "plain/unlisted", ...price, name: "plain/unlisted", provider: "Plain", family: "plain/unlisted", context: null, created: null, tools: false, reasoning: false },
    ],
  });
});

test("spend shows the open tasks nearest the per-task cap, and Costs its costliest tasks", async () => {
  const x = await open();
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "task_usd" }, value: 5, base: 0 }] } })).status).toBe(200);
  const agent = await x.agent("spender");
  x.bodies.set(agent, async () => ({}));
  const big = await x.task(agent, { title: "Big" });
  const small = await x.task(agent, { title: "Small" });
  const done = await x.task(agent, { title: "Done" });
  for (const t of [big, small, done]) await x.settled(t);
  const bill = async (task: string, usd: number) => {
    const a = z.string().parse((await x.q("select id from core.attempts where task_id = $1", [task]))[0]?.id);
    await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, reserved_usd, cost_usd, model) values ($1, $2, $3, 'turn', 'settled', $4, $4, 'm')", [x.ws, a, randomUUID(), usd]);
  };
  await bill(big, 3);
  await bill(big, 1);
  await bill(small, 0.5);
  await bill(done, 9);
  await x.tx((t) => close(t, done, "done", x.owner));
  const board = z.object({ spend: z.object({ task: z.object({ cap: z.number(), tasks: z.array(z.object({ task: z.object({ id: z.string() }), spent: z.number() })) }) }) }).parse((await x.call("GET", "/api/board")).body);
  expect(board.spend.task.cap).toBe(5);
  expect(board.spend.task.tasks.map((t) => [t.task.id, t.spent])).toEqual([[big, 4], [small, 0.5]]);
  const costs = z.object({ tasks: z.array(z.object({ task: z.object({ id: z.string() }), usd: z.number(), calls: z.number() })) }).parse((await x.call("GET", "/api/costs", { input: {} })).body);
  expect(costs.tasks.map((t) => [t.task.id, t.usd, t.calls])).toEqual([[done, 9, 1], [big, 4, 2], [small, 0.5, 1]]);
});

test("Costs reads a custom range cut by the hour, and drills into one agent's or model's spend", async () => {
  const x = await open();
  const agent = await x.agent("spender");
  x.bodies.set(agent, async () => ({}));
  const a = await x.task(agent, { title: "Costly" });
  const b = await x.task(agent, { title: "Cheap" });
  for (const t of [a, b]) await x.settled(t);
  const attempt = async (task: string) => z.string().parse((await x.q("select id from core.attempts where task_id = $1", [task]))[0]?.id);
  const bill = async (task: string | null, usd: number, model: string, ago: string) =>
    x.q(`insert into core.spend (workspace_id, attempt_id, effect_key, step, status, reserved_usd, cost_usd, model, at) values ($1, $2, $3, 'turn', 'settled', $4, $4, $5, now() - $6::interval)`, [x.ws, task ? await attempt(task) : null, randomUUID(), usd, model, ago]);
  await bill(a, 3, "big", "2 hours");
  await bill(a, 1, "small", "3 hours");
  await bill(b, 0.5, "big", "30 hours");
  await bill(null, 2, "big", "1 hour");
  const input = (o: Record<string, string>) => ({ input: o });
  const day = 86_400_000;
  const from = new Date(Date.now() - day).toISOString();
  const ranged = z.object({ bucket: z.string(), totals: z.object({ usd: z.number() }), series: z.array(z.object({ t: z.string(), usd: z.number() })) }).parse((await x.call("GET", "/api/costs", input({ from }))).body);
  // A day's range is hourly by default; spend older than its start stays out.
  expect(ranged.bucket).toBe("hour");
  expect(ranged.totals.usd).toBe(6);
  expect(ranged.series.every((r) => /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(r.t))).toBe(true);
  const wide = z.object({ bucket: z.string(), totals: z.object({ usd: z.number() }) }).parse((await x.call("GET", "/api/costs", input({ from: new Date(Date.now() - 20 * day).toISOString(), bucket: "hour" }))).body);
  expect(wide).toMatchObject({ bucket: "day", totals: { usd: 6.5 } });
  expect((await x.call("GET", "/api/costs", input({ from: new Date(Date.now() - 90 * day).toISOString() }))).body).toMatchObject({ code: "bad_range" });
  expect((await x.call("GET", "/api/costs", input({ to: from }))).body).toMatchObject({ code: "bad_range" });
  // An agent's drill-down: by model, its costliest task and run, and the calls that name no task kept apart.
  const top = z.object({ total: z.object({ usd: z.number() }), split: z.array(z.object({ name: z.string(), usd: z.number() })), tasks: z.array(z.object({ task: z.object({ id: z.string() }), usd: z.number() })), runs: z.array(z.object({ run: z.string(), usd: z.number() })), noTask: z.number() });
  const agentId = z.string().parse((await x.q("select id from core.agents where name = 'spender'"))[0]?.id);
  const byAgent = top.parse((await x.call("GET", "/api/costs/top", input({ from: new Date(Date.now() - 20 * day).toISOString(), agent: agentId }))).body);
  expect(byAgent.total.usd).toBe(4.5);
  expect(byAgent.split.map((r) => [r.name, r.usd])).toEqual([["big", 3.5], ["small", 1]]);
  expect(byAgent.tasks.map((r) => [r.task.id, r.usd])).toEqual([[a, 4], [b, 0.5]]);
  expect(byAgent.runs.map((r) => r.usd)).toEqual([4, 0.5]);
  const byModel = top.parse((await x.call("GET", "/api/costs/top", input({ from: new Date(Date.now() - 20 * day).toISOString(), model: "big" }))).body);
  expect(byModel.total.usd).toBe(5.5);
  expect(byModel.noTask).toBe(2);
  expect((await x.call("GET", "/api/costs/top", input({ from }))).body).toMatchObject({ code: "bad_focus" });
  // The split always sums to the total: past the top groups, the rest is one Other row.
  for (let i = 0; i < 12; i++) await bill(a, 0.01 * (i + 1), `extra-${i}`, "4 hours");
  const wideTop = top.parse((await x.call("GET", "/api/costs/top", input({ from: new Date(Date.now() - 20 * day).toISOString(), agent: agentId }))).body);
  expect(wideTop.split).toHaveLength(10);
  expect(wideTop.split.at(-1)?.name).toBe("Other");
  expect(Math.round(wideTop.split.reduce((n, r) => n + r.usd, 0) * 100) / 100).toBe(Math.round(wideTop.total.usd * 100) / 100);
});

test("marketplace sources: saved, listed with the modules that run from them, and kept while one does", async () => {
  const x = await open();
  const sha = "a".repeat(40);
  const save = (value: unknown, base: number) => x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "marketplace", name: "acme" }, value, base }] } });
  expect((await save({ url: "https://github.com/acme/modules", sha }, 0)).status).toBe(200);
  const list = async () => z.object({ marketplaces: z.array(z.object({ name: z.string(), url: z.string(), sha: z.string(), rev: z.number(), usedBy: z.array(z.string()) })) }).parse((await x.call("GET", "/api/marketplaces")).body).marketplaces;
  expect(await list()).toEqual([{ name: "acme", url: "https://github.com/acme/modules", sha, rev: 1, usedBy: [] }]);
  await x.q(`insert into core.modules (workspace_id, name, tier, digest, state, source) values ($1, 'notes', 'third-party', 'd', 'loaded', $2)`, [x.ws, JSON.stringify({ marketplace: "acme", sha })]);
  expect((await list())[0]?.usedBy).toEqual(["notes"]);
  const refused = await save(null, 1);
  expect(refused.body).toMatchObject({ code: "in_use" });
  expect(String(z.object({ why: z.string() }).parse(refused.body).why)).toContain("notes");
  await x.q("update core.modules set enabled = false where name = 'notes'");
  expect((await save(null, 1)).status).toBe(200);
  expect(await list()).toEqual([]);
});
