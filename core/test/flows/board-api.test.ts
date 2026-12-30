import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Journeys } from "@aidenhq/core-sdk";
import { z } from "zod";
import { indexTask } from "../../src/search/index.ts";
import { append, prune } from "../../src/events/index.ts";
import { AgentId, AttemptId, TaskId, WriteId } from "../../src/kinds/index.ts";
import { attach, close, comment, createTask, ONE_RUN, startScheduler, type AttemptCtx } from "../../src/work/index.ts";
import type { Models } from "../../src/models/index.ts";
import type { Executor, ReviewHook } from "../../src/writes/index.ts";
import { boardModulesWorld, boardWorld, workerModule, type BoardWorld } from "../board-world.ts";
import { until } from "../until.ts";

const worlds: { close(): Promise<void> }[] = [];
const gates: (() => void)[] = [];
afterEach(async () => {
  for (const g of gates.splice(0)) g();
  for (const x of worlds.splice(0).reverse()) await x.close();
});
const track = <T extends { close(): Promise<void> }>(x: T): T => (worlds.push(x), x);
const open = async (o: Parameters<typeof boardWorld>[0] = {}) => track(await boardWorld(o));
const openModules = async (...a: Parameters<typeof boardModulesWorld>) => track(await boardModulesWorld(...a));
const gate = () => {
  const g = Promise.withResolvers<void>();
  gates.push(g.resolve);
  return g;
};
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

// A scripted small model for approval summaries: every answer is the same plain three-part summary, or the call fails.
function summaryWorld(o: { fail?: boolean; leaky?: boolean; hold?: Promise<void> } = {}): { calls: string[]; models: Models } {
  const calls: string[] = [];
  const nope = () => {
    throw new Error("not used by approval summaries");
  };
  const models: Models = {
    resolve: () => ({ model: "cheap/model", effort: "low" }),
    provider: () => "openrouter",
    estimateUsd: () => ({ usd: 0.001, maxOutput: 600, provider: "openrouter" as const }),
    turn: async (r) => {
      calls.push(JSON.stringify(r.input));
      if (o.hold) await o.hold;
      if (o.fail) throw new Error("the model is down");
      const approved = JSON.stringify(r.input).includes("State: approved");
      const why = o.leaky ? "The change to core/src/board/contract.ts at commit f9b55c2b5461 (sha256:9f2c) is ready." : approved ? "You approved the removal of a message from your account." : "You must decide whether an agent may remove a message from your account.";
      return {
        value: { kind: "final", text: JSON.stringify({ why, what: "It removes one message that the agent selected.", needed: approved ? "The message was no longer needed." : "The message is taking space and the agent needs it gone." }), output: [] },
        receipt: { model: "cheap/model", tokens: { input: 5, cached: 0, output: 5 }, costUsd: 0.00001 },
      };
    },
    trueUp: nope,
    generation: nope,
    embed: nope,
    resolveAgent: nope,
    refresh: nope,
    hydrate: nope,
    account: () => "",
    memory: { get: () => undefined, set: () => undefined, remove: () => undefined, clear: () => undefined },
    catalog: nope,
    close: () => undefined,
  };
  return { calls, models };
}

// A destructive tool that the reviewer escalates: its pending decision is an owner card.
async function cardWorld(extra: { execute?: Executor["execute"]; models?: Models } = {}) {
  const calls: unknown[] = [];
  const executor: Executor = { execute: extra.execute ?? (async (c) => (calls.push(c.args), { outcome: "delivered", result: { id: "m1" } })) };
  const review: ReviewHook = async () => ({ decision: "escalate", reason: "deletes data" });
  const x = await open({ executor, review, ...(extra.models ? { search: { models: extra.models } } : {}) });
  const agent = await x.agent("mailer");
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'destructive')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, agent]);
  x.bodies.set(agent, async (a: AttemptCtx) => {
    await a.tool("send", { connection: "chat", tool: "send", args: { text: "hello" } });
    return {};
  });
  const task = await x.task(agent, { title: "Send the note" });
  const decision = await until("a pending decision", async () => (await x.q("select * from core.decisions where task_id = $1", [task]))[0]);
  return { x, agent, task, decision, calls };
}

test("a task's page says its work failed, a chat task's too, though the board's work list leaves chats out", async () => {
  const x = await open();
  const broken = await x.agent("broken");
  x.bodies.set(broken, async () => Promise.reject(new Error("boom")));
  const task = await x.task(broken, { title: "Doomed" });
  await until("failed work", async () => (await x.pending(broken, task))?.failed_rev !== null && (await x.pending(broken, task))?.live_run === null);
  await x.q("update core.tasks set chat_agent = $2 where workspace_id = $1 and id = $3", [x.ws, broken, task]);
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body).toMatchObject({ failed: true, chat: { agent: { key: "broken" } } });
});

test("needs you holds asks, cards, people waiting and failed work, newest first, snoozes excluded", async () => {
  const { x, task: cardTask } = await cardWorld();
  const scout = await x.agent("scout");
  // The owner's other agent-asks: one waits on the owner, one on another agent (never the owner's).
  const ask = await x.tx((t) => createTask(t, { title: "Which vendor?", assignee: { agent: scout }, by: x.owner, authority: "owner", waiting: { kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "owner" } } }));
  const said = (await x.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, 'external', 'Which vendor?') returning id", [x.ws, ask, JSON.stringify({ kind: "agent", agent: scout })]))[0].id;
  await x.q("insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id) values ($1, 'ask:test', $2, 'ask', $3)", [x.ws, `task:${ask}`, String(said)]);
  await x.tx((t) => createTask(t, { title: "Child waits on parent", assignee: { agent: scout }, parent: ask, by: x.owner, authority: "owner", waiting: { kind: "reply", run: "r2", wait: "o:reply:p", requester: { kind: "agent", agent: scout, task: ask } } }));
  const people = await x.call("POST", "/api/tasks", { input: { title: "Reply to Dana", assignee: "me", labels: ["needs-response"] } });
  const waitingOn = await x.call("POST", "/api/tasks", { input: { title: "Legal review", assignee: "me", labels: ["waiting-on"] } });
  expect([people.status, waitingOn.status]).toEqual([200, 200]);
  // Failed work on an owner-created task.
  const broken = await x.agent("broken");
  x.bodies.set(broken, async () => Promise.reject(new Error("boom")));
  const failedTask = await x.task(broken, { title: "Doomed" });
  await until("failed work", async () => (await x.pending(broken, failedTask))?.failed_rev !== null && (await x.pending(broken, failedTask))?.live_run === null);

  const home = await x.call("GET", "/api/home");
  expect(home.status).toBe(200);
  const rows = z.object({ needs: z.object({ total: z.number(), asks: z.number(), rows: z.array(z.object({ kind: z.string(), task: z.object({ id: z.string() }).nullable() })) }) }).parse(home.body).needs;
  expect(new Set(rows.rows.map((r) => r.kind))).toEqual(new Set(["answer", "approval", "open", "failed"]));
  expect(rows.total).toBe(4);
  // What the agents ask comes first (questions and cards newest first, then failed work); the owner's own task is a to-do after them, not counted as needing them.
  expect(rows.rows.map((r) => r.kind).slice(2)).toEqual(["failed", "open"]);
  expect(rows.asks).toBe(3);
  expect(rows.rows.find((r) => r.kind === "answer")?.task?.id).toBe(ask);
  expect(rows.rows.some((r) => r.task?.id === cardTask && r.kind !== "approval")).toBe(false);
  expect(home.body).toMatchObject({ waiting: { total: 1 }, greeting: { needs: 3 } });

  // A snooze hides one row until its time.
  const waitingId = z.object({ id: z.string() }).parse(waitingOn.body).id;
  for (const ref of [`task:${ask}`, `task:${waitingId}`]) await x.q("insert into core.snoozes (workspace_id, user_id, ref, until) values ($1, $2, $3, now() + interval '1 hour')", [x.ws, x.ownerId, ref]);
  const after = await x.call("GET", "/api/home");
  expect(after.body).toMatchObject({ needs: { total: 3, asks: 2 }, waiting: { total: 0, rows: [] } });
});

test("the owner's tasks are to-dos, a blocked agent task's first, unless raised as an incident; Today joins once, after setup, and to-dos never page an ask out", async () => {
  const x = await open();
  const agent = await x.agent("idler");
  const file = async (title: string, more: Record<string, unknown> = {}) => z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title, assignee: "me", ...more } })).body).id;
  const replies = [];
  for (let i = 0; i < 11; i++) replies.push(await file(`Reply ${i}`, { labels: ["needs-response"] }));
  const raised = await file("Server is down", { labels: ["needs-response"] });
  await x.q("insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id) values ($1, $2, 'w', 'incident', 'r')", [x.ws, `incident-task:${raised}`]);
  // A step an agent filed under its own task, and one another task is blocked on.
  const parent = await x.tx((t) => createTask(t, { title: "Renew the lease", assignee: { agent }, by: x.owner, authority: "owner", waiting: { kind: "reply", run: "r1", wait: "o:reply:c", requester: { kind: "agent", agent, task: TaskId.parse(raised) } } }));
  const blocking = await x.tx((t) => createTask(t, { title: "Sign the form", assignee: { user: x.ownerId }, parent, by: x.owner, authority: "owner" }));
  const blocker = await file("Pick the venue");
  await x.q("insert into core.task_blockers (workspace_id, task_id, blocker_id, authority) values ($1, $2, $3, 'owner')", [x.ws, parent, blocker]);
  const today = await file("Pay the invoice");
  await x.q("update core.tasks set bucket = 'today' where id = $1", [today]);
  await x.q("update core.tasks set bucket = 'today' where id = $1", [replies[0]]);
  const read = async () => z.object({ greeting: z.object({ needs: z.number() }), needs: z.object({ total: z.number(), asks: z.number(), rows: z.array(z.object({ group: z.string(), why: z.string(), chip: z.string().optional(), closes: z.boolean(), task: z.object({ id: z.string() }) })) }) }).parse((await x.call("GET", "/api/home")).body);
  await x.q("update core.workspaces set onboarded_at = null where id = $1", [x.ws]);
  expect((await read()).needs).toMatchObject({ total: 14, asks: 1 });
  await x.q("update core.workspaces set onboarded_at = now() where id = $1", [x.ws]);
  const home = await read();
  expect([home.greeting.needs, home.needs.total, home.needs.asks]).toEqual([1, 15, 1]);
  // The ask and every to-do.
  expect(home.needs.rows.map((r) => r.group)).toEqual(["ask", ...Array.from({ length: 14 }, () => "todo")]);
  expect(home.needs.rows.slice(0, 2).map((r) => [r.task.id, r.why, r.chip, r.closes])).toEqual([[raised, "raised to you: the agents could not settle it", undefined, true], [blocker, "yours to do", "An agent is waiting", true]]);
  const all = z.object({ rows: z.array(z.object({ group: z.string(), task: z.object({ id: z.string() }) })) }).parse((await x.call("GET", "/api/home/needs?limit=50")).body);
  expect(all.rows.find((r) => r.task.id === blocking)?.group).toBe("todo");
});

test("needs you keeps a waiting question after effect retention prunes its ask", async () => {
  const x = await open();
  const scout = await x.agent("scout");
  const other = await x.agent("other");
  const ask = await x.tx((t) => createTask(t, { title: "Which vendor?", assignee: { agent: scout }, by: x.owner, authority: "owner", waiting: { kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "owner" } } }));
  const said = (await x.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, 'external', 'Which vendor?') returning id", [x.ws, ask, JSON.stringify({ kind: "agent", agent: scout })]))[0].id;
  await x.q("insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id) values ($1, 'ask:durable', $2, 'ask', $3)", [x.ws, `task:${ask}`, String(said)]);
  // Another agent's later note is not the question.
  await x.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, 'external', 'unrelated note')", [x.ws, ask, JSON.stringify({ kind: "agent", agent: other })]);
  // The retention job deletes the run's ask effect 62 days after it ended; the task and its question comment remain.
  await x.q("delete from core.effects where workspace_id = $1 and effect_key = 'ask:durable'", [x.ws]);
  const home = z.object({ needs: z.object({ total: z.number(), rows: z.array(z.object({ kind: z.string(), task: z.object({ id: z.string() }).nullable(), question: z.object({ text: z.string() }).optional() })) }) }).parse((await x.call("GET", "/api/home")).body);
  expect(home.needs.total).toBe(1);
  expect(home.needs.rows.find((r) => r.task?.id === ask)?.question?.text).toBe("Which vendor?");
});

test("an agent's page lists the needs the board attributes to it, including a card on a chat task its task list leaves out", async () => {
  const { x, agent, task, decision } = await cardWorld();
  await x.q("update core.tasks set chat_agent = $2 where workspace_id = $1 and id = $3", [x.ws, agent, task]);
  const page = await x.call("GET", "/api/agents/:key", { params: { key: "mailer" } });
  expect(page).toMatchObject({ status: 200, body: { tasks: [], needs: { total: 1, rows: [{ kind: "approval", id: decision.id }] } } });
});

test("needs you lists the owner's own task an agent left with nothing armed, with no page", async () => {
  const x = await open();
  const agent = await x.agent("idler");
  x.bodies.set(agent, async () => ({}));
  const task = await x.task(agent, { title: "Look into it" });
  await x.settled(task);
  const sched = startScheduler(x.core.store, { engine: x.core.engine, now: () => new Date(), attests: () => false }, { ticks: false });
  await sched.pass();
  await sched.close();
  const home = z.object({ needs: z.object({ rows: z.array(z.object({ kind: z.string(), task: z.object({ id: z.string() }).nullable() })) }) }).parse((await x.call("GET", "/api/home")).body);
  expect(home.needs.rows).toEqual([expect.objectContaining({ kind: "open", task: expect.objectContaining({ id: task }) })]);
  expect((await x.events("notice.owner")).length).toBe(0);
});

test("the board names the web hosts of the connected accounts, for links that open in the vendor's app", async () => {
  const x = await open();
  const hosts = async () => z.object({ appHosts: z.record(z.string(), z.record(z.string(), z.string())) }).parse((await x.call("GET", "/api/board")).body).appHosts;
  expect(await hosts()).toEqual({});
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'chatter', 'official', 'd', 'loaded')", [x.ws]);
  await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'chatter', 'chatter', '{}', 'connected')", [x.ws]);
  await x.q("insert into core.connection_accounts (workspace_id, connection, account, is_default, link_hosts) values ($1, 'chatter', 'a', true, $2), ($1, 'chatter', 'b', false, $3), ($1, 'chatter', 'c', false, null)", [x.ws, JSON.stringify({ "acme.slack.com": "T012AB" }), JSON.stringify({ "beta.slack.com": "T034CD" })]);
  expect(await hosts()).toEqual({ chatter: { "acme.slack.com": "T012AB", "beta.slack.com": "T034CD" } });
});

test("a held ask carries its options on the task, so the thread can answer with one tap", async () => {
  const x = await open();
  const asker = await x.agent("asker");
  x.bodies.set(asker, async (a: AttemptCtx) => {
    if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", 'Which vendor?\n<!-- aidenhq-questions:[{"question":"Which vendor?","options":["Acme","Globex","Approve it"]}] -->');
    return {};
  });
  const task = await x.task(asker, { title: "Pick a vendor" });
  await until("the ask", async () => (await x.q("select status from core.tasks where id = $1", [task]))[0]?.status === "waiting_owner");
  const view = z.object({ waiting: z.object({ questions: z.array(z.object({ question: z.string(), options: z.array(z.string()) })) }) }).parse((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body);
  // An option that reads like an approval is dropped, as on Home.
  expect(view.waiting.questions).toEqual([{ question: "Which vendor?", options: ["Acme", "Globex"] }]);
});

test("a chat's live run paused at the model provider reports why, from its own wait record", async () => {
  const x = await open();
  const agent = await x.agent("asker");
  // Held so the attempt is still running while the test writes the pause onto its wait record (as the loop's sleepUntil does).
  const g = gate();
  x.bodies.set(agent, async () => (await g.promise, {}));
  const task = await x.task(agent, { title: "A chat" });
  await until("a running attempt", async () => (await x.attempts(task)).some((a) => a.state === "running"));
  // The run holds no pause yet: nothing to say.
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body).toMatchObject({ modelPaused: null });
  await x.q(
    "update core.attempts set waiting = $3 where workspace_id = $1 and task_id = $2 and state = 'running'",
    [x.ws, task, JSON.stringify({ kind: "timer", name: "pause:m1:1", expires_at: new Date().toISOString(), pause: { kind: "model", state: "quota", message: "Model calls are paused (the key's credit or spend limit is reached)." } })],
  );
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body).toMatchObject({ modelPaused: { state: "quota", message: "Model calls are paused (the key's credit or spend limit is reached)." } });
});

test("a task's title, description, project and model are edited from the Board", async () => {
  const x = await open();
  const made = z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title: "Vague", assignee: "me" } })).body);
  const params = { id: made.id };
  expect((await x.call("POST", "/api/tasks/:id/edit", { params, input: { title: "  Renew the lease  ", description: "Before March.", executor: { model: "vendor/model-x", effort: "high" } } })).status).toBe(200);
  expect(await x.q("select title, body, executor from core.tasks where id = $1", [made.id])).toEqual([{ title: "Renew the lease", body: "Before March.", executor: { model: "vendor/model-x", effort: "high" } }]);
  // The task detail reads them back; null clears the model; a bad effort or project is refused and changes nothing.
  expect((await x.call("GET", "/api/tasks/:id", { params })).body).toMatchObject({ title: "Renew the lease", description: "Before March.", executor: { model: "vendor/model-x", effort: "high" } });
  expect((await x.call("POST", "/api/tasks/:id/edit", { params, input: { executor: { effort: "High!" } } })).body).toMatchObject({ code: "invalid_input" });
  expect((await x.call("POST", "/api/tasks/:id/edit", { params, input: { project: "no-such-project" } })).body).toMatchObject({ code: "unknown_project" });
  expect((await x.call("POST", "/api/tasks/:id/edit", { params, input: { executor: null } })).status).toBe(200);
  expect((await x.q("select title, executor from core.tasks where id = $1", [made.id]))[0]).toEqual({ title: "Renew the lease", executor: null });
});

test("a module's declared journey reads as subjects in progress and finished, over the ids the GitHub feed emits", async () => {
  const journey = (label: string, start: string, end: string) => `journeys:\n  pull_request: { label: ${label}, start: ${start}, end: ${end} }\n`;
  const x = await openModules({
    ghfeed: workerModule("ghfeed", { github_noop: "{}" }, { connection: "github", extra: journey("Pull request", "pull_request.opened", "pull_request.closed") }),
    gitlab: workerModule("gitlab", { gitlab_noop: "{}" }, { extra: journey("Merge request", "merge_request.opened", "merge_request.closed") }),
  });
  const now = Date.now();
  const at = (minutes: number) => new Date(now - minutes * 60_000);
  // Each event carries its own id in its body, as a source's events do; an account's events are keyed under the account.
  const ev = (source: string, id: string, kind: string, minutesAgo: number, body: object = {}, account = "") =>
    x.tx((t) => append(t.tx, x.ws, { source, sourceId: account ? `${encodeURIComponent(account)}/${id}/` : id, kind, actor: { kind: "system" }, body: { id, account, ...body }, at: at(minutesAgo) }));
  // PR 1 merged after 60 minutes, PR 2 closed after 20, PR 3 is still open; the feed's own ids end in what happened and when.
  await ev("github", "acme/api#1:opened", "pull_request.opened", 300, { url: "https://github.com/acme/api/pull/1", text: "Fix the export\n\nlong body" });
  await ev("github", "acme/api#1:merged:abc123", "pull_request.closed", 240);
  await ev("github", "acme/api#2:opened", "pull_request.opened", 100);
  await ev("github", "acme/api#2:closed:2026-12-07T10:00:00Z", "pull_request.closed", 80);
  await ev("github", "acme/api#2:closed:2026-12-07T11:00:00Z", "pull_request.closed", 10);
  await ev("github", "acme/api#3:opened", "pull_request.opened", 30, { url: "javascript:alert(1)" });
  // The module's own events (`events.append` records the module's name) join; a close with no open in the window, an account-prefixed id
  // and another connector's events with the same ids are not these.
  await ev("ghfeed", "acme/api#5:opened", "pull_request.opened", 20);
  await ev("github", "acme/api#9:merged:def456", "pull_request.closed", 5);
  await ev("github", "acme/api#4:opened", "pull_request.opened", 50, {}, "work@acme.test");
  await ev("other", "acme/api#3:closed:2026-12-07T12:00:00Z", "pull_request.closed", 2);
  const flow = z.object({ lifecycles: z.array(z.object({ module: z.string(), name: z.string(), open: z.number(), finished: z.number(), medianMs: z.number().nullable(), rows: z.array(z.object({ subject: z.string(), title: z.string().nullable(), url: z.string().nullable(), endedAt: z.string().nullable() })) })) }).parse((await x.call("GET", "/api/flow", { input: { days: 1 } })).body);
  // Two modules declaring a journey of one name are two journeys, each its own module's.
  expect(flow.lifecycles.map((l) => [l.module, l.name])).toEqual([["ghfeed", "pull_request"], ["gitlab", "pull_request"]]);
  const [lc] = flow.lifecycles;
  expect(lc).toMatchObject({ module: "ghfeed", name: "pull_request", open: 3, finished: 2, medianMs: 40 * 60_000 });
  // In progress first, the oldest start first, then the newest finish; the title is the first line only, a link that isn't https is dropped,
  // and a close counts once (the first).
  expect(lc?.rows.map((r) => [r.subject, r.endedAt === null, r.title, r.url])).toEqual([
    ["acme/api#4", true, null, null],
    ["acme/api#3", true, null, null],
    ["acme/api#5", true, null, null],
    ["acme/api#2", false, null, null],
    ["acme/api#1", false, "Fix the export", "https://github.com/acme/api/pull/1"],
  ]);
});

test("flow's churn is the answer of the module read declared as board.reads flow_churn, and absent when none answers", async () => {
  const stats = { added: 150, rewritten: 60, share30d: 0.6, hotLines: 60 };
  const flowOf = async (x: BoardWorld) => (await x.call("GET", "/api/flow", { input: { days: 1 } })).body as { churn: typeof stats | null };
  expect((await flowOf(await open())).churn).toBeNull();
  const answering = (answer: string) => openModules({ churner: workerModule("churner", { flow_churn_stats: answer }, { extra: "contributes:\n  board.reads?:\n    - { id: flow_churn, connection: churner, tool: flow_churn_stats }\n" }) });
  const served = await answering(JSON.stringify(stats));
  expect((await flowOf(served)).churn).toEqual(stats);
  // A read that answers something else is no section.
  const odd = await answering('{ nonsense: true }');
  expect((await flowOf(odd)).churn).toBeNull();
});
test("Home asks the open question, an FYI says its notice, and module labels reach the board", async () => {
  const x = await open();
  const asker = await x.agent("asker");
  const other = await x.agent("other");
  x.bodies.set(asker, async (a: AttemptCtx) => {
    if (a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) await a.ask("q", "Which vendor?");
    return {};
  });
  const task = await x.task(asker, { title: "Pick a vendor" });
  await until("the ask", async () => (await x.q("select status from core.tasks where id = $1", [task]))[0]?.status === "waiting_owner");
  // Another agent speaks on the task after the ask: the question is still the ask's.
  await x.tx((t) => comment(t, task, { body: "unrelated note", by: { kind: "agent", agent: other, attempt: AttemptId.parse(randomUUID()) } }));
  // A reply wait that never carried a question (an imported chat's placeholder) is no ask: it neither shows nor counts.
  await x.tx((t) => createTask(t, { title: "Chat", assignee: { agent: other }, by: x.owner, authority: "owner", waiting: { kind: "reply", wait: "import:chat", requester: { kind: "owner" } } }));
  const home = z.object({ needs: z.object({ total: z.number(), rows: z.array(z.object({ kind: z.string(), question: z.object({ text: z.string() }).optional() })) }) }).parse((await x.call("GET", "/api/home")).body);
  expect(home.needs.rows.filter((r) => r.kind === "answer").map((r) => r.question?.text)).toEqual(["Which vendor?"]);
  expect(home.needs.total).toBe(home.needs.rows.length);

  await x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'probe', 'official', 'd', 'loaded') on conflict do nothing", [x.ws]);
  await x.q("insert into core.module_labels (workspace_id, name, module, color) values ($1, 'release', 'probe', 'green')", [x.ws]);
  const labels = z.object({ labels: z.array(z.object({ name: z.string(), color: z.string() })) }).parse((await x.call("GET", "/api/board")).body).labels;
  expect(labels).toContainEqual({ name: "release", color: "green" });
});

test("delegated lanes, one fixture per lane", async () => {
  const x = await open();
  const worker = await x.agent("worker");
  const asker = await x.agent("asker");
  const parent = await x.agent("parent");
  const kid = await x.agent("kid");
  const later = await x.agent("later");
  const finisher = await x.agent("finisher");
  const g = gate();
  x.bodies.set(worker, async () => (await g.promise, {}));
  const working = await x.task(worker, { title: "working" });
  await until("a running attempt", async () => (await x.attempts(working)).find((a) => a.state === "running"));
  const needsYou = await x.tx((t) => createTask(t, { title: "needs", assignee: { agent: asker }, by: x.owner, authority: "owner", waiting: { kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "owner" } } }));
  const blocked = await x.task(parent, { title: "blocked" });
  await x.settled(blocked);
  await x.task(kid, { title: "child", parent: blocked });
  const queued = await x.tx((t) => createTask(t, { title: "queued", assignee: { agent: later }, by: x.owner, authority: "owner", due: new Date(Date.now() + 3_600_000) }));
  // A wait on another agent's reply is blocked, not the owner's.
  const onAgent = await x.tx((t) => createTask(t, { title: "waits on an agent", assignee: { agent: asker }, by: x.owner, authority: "owner", waiting: { kind: "reply", run: "r2", wait: "o:reply:a", requester: { kind: "agent", agent: parent, task: blocked } } }));
  const finished = await x.task(finisher, { title: "finished" });
  await x.settled(finished);
  await x.tx((c) => close(c, finished, "done", x.owner));

  const board = z.object({ work: z.array(z.object({ id: z.string(), lane: z.string(), failed: z.boolean() })) }).parse((await x.call("GET", "/api/board")).body);
  const laneOfTask = (id: TaskId) => board.work.find((c) => c.id === id)?.lane;
  expect([working, needsYou, blocked, onAgent, queued, finished].map(laneOfTask)).toEqual(["working", "needs_you", "blocked", "blocked", "queued", "done_today"]);
});

test("assign stops the previous run and the new agent gets the note", async () => {
  const x = await open();
  const a = await x.agent("first");
  const b = await x.agent("second");
  const g = gate();
  x.bodies.set(a, async () => (await g.promise, {}));
  const t = await x.task(a, { title: "Pick a colour" });
  await until("the first agent running", async () => (await x.attempts(t)).find((r) => r.state === "running"));
  const res = await x.call("POST", "/api/tasks/:id/assign", { params: { id: t }, input: { to: b, note: "use the blue one" } });
  expect(res.status).toBe(200);
  expect((await x.attempts(t)).find((r) => r.agent_id === a)?.state).toBe("superseded");
  const bodies = (agent: AgentId) => x.q("select body from core.inputs where task_id = $1 and agent_id = $2 order by revision", [t, agent]);
  // The first agent's claimed work moves with the task (its own assignment), then the new assignment and the note.
  expect((await bodies(b)).map((r) => r.body.kind)).toEqual(["assigned", "assigned", "comment"]);
  expect((await bodies(b))[2].body.body).toBe("use the blue one");
  expect(await bodies(a)).toHaveLength(1);
  await until("the new agent to run", async () => x.calls.get(b));
});

test("stale base reaches the web with subject, value and rev", async () => {
  const x = await open();
  const save = (value: number) => x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "spend_day_usd" }, value, base: 0 }] } });
  expect(await save(70)).toMatchObject({ status: 200, body: { rev: { "setting:spend_day_usd": 1 } } });
  const second = await save(90);
  expect(second.status).toBe(409);
  expect(second.body).toMatchObject({ code: "stale_base", subject: "setting:spend_day_usd", value: 70, rev: 1 });
  // A missing value is refused, never read as a reset.
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "spend_day_usd" }, base: 1 }] } })).body).toMatchObject({ code: "invalid_input" });
});

// A module declaring a setting of its own and two pages: a page may propose its module's keys and no core one.
const pager = () =>
  openModules({
    pager: workerModule("pager", { pager_status: "{}" }, { extra: `settings:\n  pager_mode:\n    title: Mode\n    default: a\npages:\n  costs: { title: Costs, icon: costs, order: 10, connection: pager, view: "ui://pager/page", tools: [pager_status] }\n  zone: { title: Zone, icon: settings, order: 11, connection: pager, view: "ui://pager/zone", tools: [pager_status] }\n`, pages: { costs: "ui://pager/page", zone: "ui://pager/zone" } }),
  });

test("settings: read, undo and history, and a page may touch only its own keys", async () => {
  const x = await pager();
  const saved = await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "spend_day_usd" }, value: 80, base: 0 }] } });
  const read = await x.call("GET", "/api/settings", { input: { scope: "core" } });
  expect(read.body).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ key: "setting:spend_day_usd", value: 80, rev: 1, overridden: true, active: true })]), revisions: [{ via: "board", by: { name: "You" } }] });
  const revision = z.object({ revision: z.string() }).parse(saved.body).revision;
  expect((await x.call("POST", "/api/settings/undo", { input: { revision } })).status).toBe(200);
  expect((await x.call("POST", "/api/settings/undo", { input: { revision } })).status).toBe(409);
  const hist = await x.call("GET", "/api/settings/revisions", { input: { subject: "setting:spend_day_usd" } });
  expect(z.object({ revisions: z.array(z.object({ undoes: z.string().nullable() })) }).parse(hist.body).revisions.map((r) => r.undoes !== null)).toEqual([true, false]);
  const outside = await x.call("POST", "/api/settings", { input: { page: "costs", changes: [{ subject: { kind: "setting", key: "task_usd" }, value: 5, base: 0 }] } });
  expect(outside).toMatchObject({ status: 422, body: { code: "outside_page" } });
  expect((await x.call("POST", "/api/settings", { input: { page: "nope", changes: [{ subject: { kind: "setting", key: "task_usd" }, value: 5, base: 0 }] } })).body).toMatchObject({ code: "unknown_page" });
});

test("settings: a page reads the keys it may propose, with their revisions", async () => {
  const x = await pager();
  const keys = async (input: Record<string, string>) => z.object({ rows: z.array(z.object({ key: z.string() }).loose()) }).parse((await x.call("GET", "/api/settings", { input })).body).rows.map((r) => r.key);
  // The page's own list (a key that may belong to another scope), with its revision for the page's Save.
  expect(await keys({ scope: "core", page: "zone" })).toEqual(["setting:pager_mode"]);
  expect(await keys({ scope: "core" })).toEqual(expect.arrayContaining(["setting:spend_day_usd", "setting:timezone"]));
  await expect(x.call("GET", "/api/settings", { input: { scope: "core", page: "nope" } })).resolves.toMatchObject({ status: 422, body: { code: "unknown_page" } });
});

test("the Updates page reads the refused update and its Retry names that refusal, so a newer one is never retried in its place", async () => {
  const calls: string[] = [];
  const refused = { release: "core-2026.12.20", manifestSha256: "a".repeat(64), reason: "posts the vault", at: new Date("2026-12-06T03:00:00.000Z") };
  const version = { running: "core-2026.12.01", available: { release: "core-2026.12.20", notes: ["Faster boards"], compare: "https://github.com/Aiden-HQ/AidenHQ/compare/a...b" }, phase: "good", settled: true, error: null, auto: true, timezone: "UTC", window: { from: 2, to: 5 }, last: null };
  const x = await open({ board: { updates: { refused: async () => refused, retryRefused: async (sha) => (calls.push(sha ?? ""), `updating to ${refused.release}`), status: async () => version, updateNow: async () => "updating to core-2026.12.20" } } });
  expect((await x.call("GET", "/api/settings/updates/refused", { input: {} })).body).toEqual({ release: refused.release, manifestSha256: refused.manifestSha256, reason: refused.reason, at: "2026-12-06T03:00:00.000Z" });
  // Retry must name the refusal it was shown: a body without one (or with an empty one) fails the input schema, never guessed.
  // The field is the schema's answer (`errors[].field`), not the message (which is the generic `invalid_input`).
  const fields = async (input: Record<string, unknown>) => {
    const r = await x.call("POST", "/api/settings/updates/retry", { input });
    expect(r.status).toBe(400);
    return z.object({ errors: z.array(z.object({ field: z.string() })) }).parse(r.body).errors.map((i) => i.field);
  };
  expect(await fields({})).toEqual(["manifestSha256"]);
  expect(await fields({ manifestSha256: "" })).toEqual(["manifestSha256"]);
  expect((await x.call("POST", "/api/settings/updates/retry", { input: { manifestSha256: refused.manifestSha256 } })).body).toEqual({ said: `updating to ${refused.release}` });
  expect(calls).toEqual([refused.manifestSha256]);
  // The Version row: what runs and what is available; Update now asks the loop.
  expect((await x.call("GET", "/api/settings/updates/status", { input: {} })).body).toEqual(version);
  expect((await x.call("POST", "/api/settings/updates/now", { input: {} })).body).toEqual({ said: "updating to core-2026.12.20" });
  // Nothing refused: the page offers no Retry; no updater: Retry refuses `not_wired`.
  const none = await open({ board: { updates: { refused: async () => undefined, retryRefused: async () => "nothing was refused", status: async () => ({ ...version, running: null, available: null }), updateNow: async () => "nothing available" } } });
  expect((await none.call("GET", "/api/settings/updates/refused", { input: {} })).body).toBeNull();
  const wired = await open();
  expect(await wired.call("POST", "/api/settings/updates/retry", { input: { manifestSha256: refused.manifestSha256 } })).toMatchObject({ status: 422, body: { code: "not_wired" } });
  expect((await wired.call("GET", "/api/settings/updates/status", { input: {} })).body).toBeNull();
  expect(await wired.call("POST", "/api/settings/updates/now", { input: {} })).toMatchObject({ status: 422, body: { code: "not_wired" } });
});

test("a task's detail carries the lines modules add to it, asked for by the task's number", async () => {
  const x = await openModules({ liner: workerModule("liner", { liner_line: '({ text: "Met: task " + input.task + ".", tone: "ok" })' }, { extra: "contributes:\n  board.task_lines?:\n    - { id: grade, label: Check, connection: liner, tool: liner_line }\n" }) });
  const made = z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title: "Lined", assignee: "me" } })).body);
  const [row] = await x.q("select number from core.tasks where id = $1", [made.id]);
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: made.id } })).body).toMatchObject({ lines: [{ id: "liner.grade", label: "Check", text: `Met: task ${row?.number}.`, tone: "ok" }] });
});

test("a scope's history and host state survive activity on other settings", async () => {
  const x = await open();
  const saved = await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "timezone" }, value: "Asia/Dubai", base: 0 }] } });
  const revision = z.object({ revision: z.string() }).parse(saved.body).revision;
  await x.q("update core.revisions set host_state = 'failed' where id = $1", [revision]);
  // Newer revisions of a subject outside the core scope, past the history's page.
  await x.q(
    `with r as (insert into core.revisions (workspace_id, id, by, authority, via) select $1, gen_random_uuid(), '{"kind":"user"}', 'owner', 'board' from generate_series(1, 250) returning id)
     insert into core.revision_changes (workspace_id, revision_id, subject_key, subject, after, before_inherited, rev) select $1, id, 'setting:elsewhere', '{"kind":"setting","key":"elsewhere"}', '1', true, 1 from r`,
    [x.ws],
  );
  const read = z.object({ rows: z.array(z.object({ key: z.string(), host: z.string().optional() }).loose()), revisions: z.array(z.object({ id: z.string() }).loose()) }).parse((await x.call("GET", "/api/settings", { input: { scope: "core" } })).body);
  expect(read.rows.find((r) => r.key === "setting:timezone")?.host).toBe("failed");
  expect(read.revisions.map((r) => r.id)).toEqual([revision]);
});

test("a conditional setting reads active once its condition holds", async () => {
  const x = await open();
  const active = async () => {
    const r = await x.call("GET", "/api/settings", { input: { scope: "core" } });
    return z.object({ rows: z.array(z.object({ key: z.string(), active: z.boolean() })) }).parse(r.body).rows.find((row) => row.key === "setting:oidc_issuer")?.active;
  };
  expect(await active()).toBe(false);
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "setting", key: "login" }, value: "oidc", base: 0 }] } })).status).toBe(200);
  expect(await active()).toBe(true);
});

test("today's cost is cut from each charge's time in the owner's zone, as policy cuts it, compared with the day before", async () => {
  const x = await open();
  // An hour before today's midnight in the zone (UTC here) is yesterday's, whatever day the row was stamped with.
  await x.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at, day) values ($1, 'k1', 's', 'settled', 2, date_trunc('day', now()) - interval '1 hour', current_date)", [x.ws]);
  await x.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'k2', 's', 'settled', 0.5)", [x.ws]);
  const costs = await x.call("GET", "/api/costs");
  expect(costs.body).toMatchObject({ overview: { today: { usd: 0.5, calls: 1, prev: 2 } } });
});

test("Run now is idempotent per click", async () => {
  const x = await open();
  const agent = await x.agent("reporter");
  const template = await x.task(agent, { title: "Daily report" });
  await x.settled(template);
  const rec = await x.call("POST", "/api/tasks/:id/recurring", { params: { id: template }, input: { cron: "0 9 * * *", tz: "UTC" } });
  const schedule = z.object({ schedule: z.string() }).parse(rec.body).schedule;
  const run = (request: string) => x.call("POST", "/api/schedules/:id/run", { params: { id: schedule }, input: { request } });
  const click = randomUUID();
  const first = z.object({ task: z.string() }).parse((await run(click)).body).task;
  expect(z.object({ task: z.string() }).parse((await run(click)).body).task).toBe(first);
  expect((await x.q("select labels from core.tasks where id = $1", [first]))[0].labels).toContain(ONE_RUN);
  expect(await x.q("select 1 from core.tasks where title = 'Daily report' and id <> $1", [template])).toHaveLength(1);
  expect(await x.q("select 1 from core.inputs where task_id = $1", [first])).toHaveLength(1);
  const second = z.object({ task: z.string() }).parse((await run(randomUUID())).body).task;
  expect(second).not.toBe(first);
  expect(await x.q("select 1 from core.inputs where task_id = $1", [second])).toHaveLength(1);
  expect(await x.q("select 1 from core.tasks where title = 'Daily report'")).toHaveLength(3);
  expect((await run(randomUUID())).status).toBe(200);
  expect((await x.call("POST", "/api/schedules/:id/run", { params: { id: randomUUID() }, input: { request: randomUUID() } })).status).toBe(404);

  // The schedule's own rules hold on create and on change: five cron fields (no seconds), and a real zone.
  expect((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: template }, input: { cron: "* * * * * *", tz: "UTC" } })).body).toMatchObject({ code: "invalid" });
  expect((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: template }, input: { cron: "0 9 * * *", tz: "Nowhere/Land" } })).body).toMatchObject({ code: "invalid" });
  // A second call changes the existing schedule through its settings subjects, as any save does.
  expect((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: template }, input: { cron: "30 7 * * 1", tz: "Asia/Dubai" } })).body).toMatchObject({ schedule });
  expect((await x.q("select cron, tz from core.schedules where id = $1", [schedule]))[0]).toEqual({ cron: "30 7 * * 1", tz: "Asia/Dubai" });
  expect((await x.call("GET", "/api/settings/revisions", { input: { subject: `schedule:${schedule}:cron` } })).body).toMatchObject({ revisions: [{ via: "board" }] });
});

test("a scoped task repeats with its tools, Run now keeps them, a schedule that never runs is refused, and a one-off routine stays off the board", async () => {
  const x = await open();
  const agent = await x.agent("reporter");
  // Made from an outside sender's words: its runs keep that authority, never the owner's.
  const scoped = await x.tx((t) => createTask(t, { title: "Scoped report", body: "Report for {{date}}", assignee: { agent }, by: x.owner, authority: "external", tools: ["chat.read"] }));
  expect((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: scoped }, input: { cron: "0 9 31 2 *", tz: "UTC" } })).body).toMatchObject({ code: "invalid" });
  const schedule = z.object({ schedule: z.string() }).parse((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: scoped }, input: { cron: "0 9 * * *", tz: "UTC" } })).body).schedule;
  expect((await x.q("select task_template->'tools' as tools from core.schedules where id = $1", [schedule]))[0]?.tools).toEqual(["chat.read"]);
  const run = z.object({ task: z.string() }).parse((await x.call("POST", "/api/schedules/:id/run", { params: { id: schedule }, input: { request: randomUUID() } })).body).task;
  const filed = (await x.q("select tools, body, created_authority from core.tasks where id = $1", [run]))[0];
  expect(filed).toMatchObject({ tools: ["chat.read"], created_authority: "external" });
  // Run now renders the template as the scheduler does.
  expect(filed?.body).toMatch(/^Definition: task #\d+\.\n\nReport for \d{4}-\d{2}-\d{2}$/);
  // A routine with only a one-off run has no cron: it isn't a recurring row, and the board still answers.
  await x.q("insert into core.schedules (workspace_id, agent_id, task_template, next_at, after_setup) values ($1, $2, $3, 'infinity', true)", [x.ws, agent, JSON.stringify({ title: "Welcome" })]);
  const board = await x.call("GET", "/api/board");
  expect(board.status).toBe(200);
  expect(z.object({ schedules: z.array(z.object({ id: z.string() })) }).parse(board.body).schedules.map((r) => r.id)).toEqual([schedule]);
  const roster = z.object({ roster: z.array(z.object({ key: z.string(), schedules: z.array(z.object({ id: z.string() })) })) }).parse((await x.call("GET", "/api/agents")).body).roster;
  expect(roster.find((r) => r.key === "reporter")?.schedules.map((r) => r.id)).toEqual([schedule]);

  // Each schedule field carries its revision, the base a save sends: Pause bumps only `paused`.
  const revsOf = async () => z.object({ schedules: z.array(z.object({ paused: z.boolean(), revs: z.object({ paused: z.number(), cron: z.number(), tz: z.number() }) })) }).parse((await x.call("GET", "/api/board")).body).schedules[0];
  const before = await revsOf();
  expect(before?.revs).toEqual({ paused: 0, cron: 0, tz: 0 });
  const paused = await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "schedule", schedule, field: "paused" }, value: true, base: before?.revs.paused }] } });
  expect(paused.status).toBe(200);
  expect(await revsOf()).toEqual({ paused: true, revs: { paused: 1, cron: 0, tz: 0 } });
});

test("a task's fields go through plan, and a refused field leaves no task behind", async () => {
  const x = await open();
  const before = (await x.q("select count(*)::int as n from core.tasks"))[0].n;
  expect((await x.call("POST", "/api/tasks", { input: { title: "Blank label", assignee: "me", labels: [" "] } })).body).toMatchObject({ code: "bad_label" });
  expect((await x.q("select count(*)::int as n from core.tasks"))[0].n).toBe(before);
  const ok = await x.call("POST", "/api/tasks", { input: { title: "Planned", assignee: "me", bucket: "later", labels: ["ops"], priority: "urgent" } });
  expect(ok.status).toBe(200);
  expect((await x.q("select bucket, labels, priority from core.tasks where title = 'Planned'"))[0]).toEqual({ bucket: "later", labels: ["ops"], priority: "urgent" });
  expect((await x.q("select name from core.labels"))).toEqual([{ name: "ops" }]);
});

test("Home's Get started reads the model and the connected sources from the connection rows", async () => {
  const x = await open();
  await x.agent("scout");
  const mailer = await x.agent("mailer");
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gmail', 'read')", [x.ws, mailer]);
  const started = async () => (await x.call("GET", "/api/home")).body;
  // Nothing is connected: the model is not ready.
  expect(await started()).toMatchObject({ getStarted: { phase: "open", model: { ready: false, state: "auth" } } });
  for (const name of ["openrouter", "gmail"]) {
    await x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [x.ws, name]);
    await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $2, '{}', 'connected') on conflict (workspace_id, name) do update set status = 'connected'", [x.ws, name]);
  }
  expect(await started()).toMatchObject({
    getStarted: { phase: "open", model: { ready: true, state: "ready" }, steps: [{ id: "model", state: "done" }, { id: "teammate", state: "todo" }, { id: "reach", state: "todo" }] },
  });
});

test("a subscription past retention is listed as behind on the agent roster", async () => {
  const x = await open();
  const agent = await x.agent("watcher");
  await x.tx((c) => createTask(c, { title: "t", assignee: { agent }, by: x.owner, authority: "owner" }));
  const sub = (await x.q("insert into core.subscriptions (workspace_id, agent_id, kinds, position) values ($1, $2, '{task.*}', 0) returning id", [x.ws, agent]))[0].id;
  await prune(x.core.store, x.ws, new Date(Date.now() + 60_000));
  const attention = z.object({ attention: z.object({ behind: z.array(z.object({ id: z.string(), agent: z.object({ key: z.string(), name: z.string() }) })) }) }).parse((await x.call("GET", "/api/agents")).body).attention;
  expect(attention.behind).toEqual([expect.objectContaining({ id: sub, agent: { key: "watcher", name: "watcher" } })]);
});

test("a source reads Empty only when a pass reported rows over no data table, and only a scope that walks history offers resync", async () => {
  const x = await open();
  await x.db.owner.pool.query("create schema src_fresh; create table src_fresh.item (id text primary key); grant usage on schema src_fresh to aidenhq_app; grant select on src_fresh.item to aidenhq_app");
  await x.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'fresh', 'fresh', 'src_fresh', now())", [x.ws]);
  await x.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'fresh', 'acct', now())", [x.ws]);
  await x.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'fresh', 'acct', 'items', 'live', 'keep', '{}', now(), 7, 60000, now())", [x.ws]);
  // A feed scope on the same source: an event cursor with no history to walk, so it cannot repopulate the empty tables.
  await x.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'fresh', 'acct', 'mail', 'live', 'keep', '{}', now(), 0, 60000, now())", [x.ws]);
  // A scope still starting: it reads no tables yet, so it is not Empty and its Resync would refuse.
  await x.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'fresh', 'acct', 'prs', 'starting', 'keep', null, now(), 7, 60000, now())", [x.ws]);
  const read = async () => {
    const r = await x.call("GET", "/api/connections/sources");
    expect(r.status).toBe(200);
    return z.object({ sources: z.array(z.object({ source: z.string(), scope: z.string(), empty: z.boolean(), resync: z.boolean() })) }).parse(r.body).sources;
  };
  const fresh = async () => (await read()).filter((r) => r.source === "fresh");
  // Nothing has run yet: an empty table is not evidence of a loss, and Resync would refuse.
  expect(await fresh()).toEqual([expect.objectContaining({ scope: "items", empty: false, resync: false }), expect.objectContaining({ scope: "mail", empty: false, resync: false }), expect.objectContaining({ scope: "prs", empty: false, resync: false })]);
  await x.q("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, finished) values ($1, 'fresh', 'acct/items', now(), now(), 9, true)", [x.ws]);
  // Empty is a running scope that reported rows itself: the one with no pass of its own, and the starting one, are not flagged.
  expect(await fresh()).toEqual([expect.objectContaining({ scope: "items", empty: true, resync: true }), expect.objectContaining({ scope: "mail", empty: false, resync: false }), expect.objectContaining({ scope: "prs", empty: false, resync: false })]);
  // A feed scope with its own reported pass reads Empty but is not offered Resync: it walks no history.
  await x.q("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, finished) values ($1, 'fresh', 'acct/mail', now(), now(), 2, true)", [x.ws]);
  expect(await fresh()).toEqual([expect.objectContaining({ scope: "items", empty: true, resync: true }), expect.objectContaining({ scope: "mail", empty: true, resync: false }), expect.objectContaining({ scope: "prs", empty: false, resync: false })]);
  // A feed with no data table is never empty, even after a pass reported events.
  await x.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'feed', 'feed', 'src_feed', now())", [x.ws]);
  await x.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'feed', 'acct', now())", [x.ws]);
  await x.db.owner.pool.query("create schema src_feed; create table src_feed.change (seq bigint); grant usage on schema src_feed to aidenhq_app");
  await x.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'feed', 'acct', 'mail', 'live', 'keep', '{}', now(), 0, 60000, now())", [x.ws]);
  await x.q("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, finished) values ($1, 'feed', 'acct/mail', now(), now(), 4, true)", [x.ws]);
  expect((await read()).find((r) => r.source === "feed")).toMatchObject({ empty: false, resync: false });
});

test("the owner decides a card and resolves an unknown delivery from the Board", async () => {
  const { x, task, decision, calls } = await cardWorld();
  const list = await x.call("GET", "/api/writes", { input: { pending: "true" } });
  expect(list.body).toMatchObject({ rows: [{ connection: "chat", tool: "send", state: "awaiting_decision", decision: { id: decision.id, state: "pending" }, decidedBy: null }] });
  const wrong = await x.call("POST", "/api/decisions/:id/decide", { params: { id: decision.id }, input: { digest: "not-it", decision: "approve" } });
  expect(wrong).toMatchObject({ status: 422, body: { code: "digest_mismatch" } });
  const right = await x.call("POST", "/api/decisions/:id/decide", { params: { id: decision.id }, input: { digest: decision.digest, decision: "approve" } });
  expect(right).toMatchObject({ status: 200, body: { id: decision.id, state: "approved" } });
  await until("the write to land", async () => (await x.q("select 1 from core.writes where task_id = $1 and state = 'delivered'", [task]))[0]);
  expect(calls).toHaveLength(1);
  const write = (await x.q("select id from core.writes where task_id = $1", [task]))[0].id;
  const why = await x.call("GET", "/api/writes/:id", { params: { id: write } });
  expect(why.body).toMatchObject({ decider: { kind: "owner" }, review: { note: "deletes data", concern: true }, request: { connection: "chat", tool: "send", args: { untrusted: true } } });
  expect((await x.call("POST", "/api/decisions/:id/decide", { params: { id: decision.id }, input: { digest: decision.digest, decision: "approve" } })).body).toMatchObject({ code: "not_pending" });
  expect((await x.call("POST", "/api/writes/:id/resolve", { params: { id: write }, input: { outcome: "failed" } })).body).toMatchObject({ code: "not_unknown" });
});

test("a card past its deadline reads as expired on a fresh read, as Home already hides it", async () => {
  const { x, decision } = await cardWorld();
  const write = () => x.q("select w.id from core.writes w join core.decisions d on d.write_id = w.id where d.id = $1", [decision.id]).then((r) => r[0].id);
  expect((await x.call("GET", "/api/writes/:id", { params: { id: await write() } })).body).toMatchObject({ row: { decision: { state: "pending" } } });
  await x.q("update core.decisions set expires_at = now() - interval '1 minute' where id = $1", [decision.id]);
  expect((await x.call("GET", "/api/writes/:id", { params: { id: await write() } })).body).toMatchObject({ row: { decision: { state: "expired" } }, decider: { kind: "none" } });
  expect((await x.call("GET", "/api/writes")).body).toMatchObject({ rows: [{ decision: { id: decision.id, state: "expired" } }] });
});

test("an explanation carries the whole digest-bound request, a long one marked partial until read in full", async () => {
  const { x, task } = await cardWorld();
  const write = (await x.q("select id from core.writes where task_id = $1", [task]))[0].id;
  const long = "x".repeat(5000);
  // As a module's prepare and render would have stored them.
  await x.q("update core.writes set account = 'work', args = $2, rendered = $3 where id = $1", [write, JSON.stringify({ text: long }), JSON.stringify({ body: `Hi, ${long}` })]);
  const Request = z.object({ request: z.object({ account: z.string().nullable(), args: z.object({ text: z.string() }), rendered: z.object({ text: z.string() }).nullable(), partial: z.boolean() }) });
  const preview = Request.parse((await x.call("GET", "/api/writes/:id", { params: { id: write } })).body).request;
  expect(preview.account).toBe("work");
  expect(preview.partial).toBe(true);
  expect(preview.args.text.length).toBeLessThan(long.length);
  expect(preview.rendered?.text.startsWith("{")).toBe(true);
  const whole = Request.parse((await x.call("GET", "/api/writes/:id", { params: { id: write }, input: { full: "true" } })).body).request;
  expect(whole.partial).toBe(false);
  expect(JSON.parse(whole.args.text)).toEqual({ text: long });
  expect(JSON.parse(whole.rendered?.text ?? "")).toEqual({ body: `Hi, ${long}` });
});

test("an approval summary is written once, stored, and free of internal detail", async () => {
  const m = summaryWorld();
  const { x, task } = await cardWorld({ models: m.models });
  await x.q("update core.tasks set title = $2 where id = $1", [task, "Apply a change to the fleet's configuration (commit f9b55c2b5461)"]);
  const write = (await x.q("select id from core.writes where task_id = $1", [task]))[0].id;
  await x.q("update core.writes set args = $2, rendered = $3 where id = $1", [write, JSON.stringify({ path: "core/src/board/contract.ts" }), JSON.stringify({ file: "core/src/board/contract.ts", digest: "sha256:9f2c" })]);
  const Summary = z.object({ summary: z.object({ why: z.string(), what: z.string(), needed: z.string() }) });
  const first = Summary.parse((await x.call("GET", "/api/writes/:id", { params: { id: write }, input: { full: "true" } })).body).summary;
  const text = [first.why, first.what, first.needed].join(" ");
  expect(text).not.toMatch(/f9b55c2|core\/src|\.ts\b|sha256|delete_thread|_|[A-Z]{2,}/);
  const second = Summary.parse((await x.call("GET", "/api/writes/:id", { params: { id: write }, input: { full: "true" } })).body).summary;
  expect(second).toEqual(first);
  expect(m.calls).toHaveLength(1);
  expect(m.calls[0]).toContain("f9b55c2b5461");
});

test("a summary being written for a pending decision is not handed to a decided view", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const m = summaryWorld({ hold: held });
  const { x, task, decision } = await cardWorld({ models: m.models });
  const write = (await x.q("select id from core.writes where task_id = $1", [task]))[0].id;
  const Summary = z.object({ summary: z.object({ why: z.string(), what: z.string(), needed: z.string() }) });
  const pending = x.call("GET", "/api/writes/:id", { params: { id: write }, input: { full: "true" } });
  await until("the pending summary call", async () => m.calls.length === 1);
  await x.q("update core.decisions set state = 'approved' where id = $1", [decision.id]);
  const decided = x.call("GET", "/api/writes/:id", { params: { id: write }, input: { full: "true" } });
  await until("a summary call for the decided view", async () => m.calls.length === 2);
  release();
  const [before, after] = await Promise.all([pending, decided]);
  expect(Summary.parse(before.body).summary.why).toBe("You must decide whether an agent may remove a message from your account.");
  expect(Summary.parse(after.body).summary.why).toBe("You approved the removal of a message from your account.");
  expect(m.calls[1]).toContain("State: approved");
});

// The words the card shows when no model summary stands, and the model's own words before and after the owner decides.
const NEUTRAL = { why: "An agent asks for your approval.", what: expect.stringMatching(/ asks: .+\?$/), needed: "Your approval is needed before it runs." };
const PENDING = { why: "You must decide whether an agent may remove a message from your account." };
const APPROVED = { why: "You approved the removal of a message from your account." };
type Step = { act?: (x: BoardWorld, ids: { write: string; decision: string }) => Promise<unknown>; shows: Record<string, string> };
const approve = (x: BoardWorld, ids: { decision: string }) => x.q("update core.decisions set state = 'approved' where id = $1", [ids.decision]);
const writeState = (state: string) => (x: BoardWorld, ids: { write: string }) => x.q("update core.writes set state = $2 where id = $1", [ids.write, state]);
test.each<[string, Parameters<typeof summaryWorld>[0], Step[], number]>([
  ["a failed summary call leaves the card working with neutral words, and is not retried", { fail: true }, [{ shows: NEUTRAL }, { shows: NEUTRAL }], 1],
  ["a summary answer with internal detail is rejected for neutral words", { leaky: true }, [{ shows: NEUTRAL }], 1],
  ["a request too large to fit whole is not summarized", {}, [{ act: (x, i) => x.q("update core.writes set args = $2 where id = $1", [i.write, JSON.stringify({ text: "x".repeat(20_000) })]), shows: NEUTRAL }], 0],
  ["a decision change writes a new summary, and a later view reuses it", {}, [{ shows: PENDING }, { act: approve, shows: APPROVED }, { shows: APPROVED }], 2],
  [
    "a fallback summary is rebuilt when the write's state changes",
    { fail: true },
    [
      { act: async (x, i) => (await approve(x, i), writeState("sending")(x, i)), shows: { why: "You approved this request.", needed: "It is running now." } },
      { act: writeState("delivered"), shows: { why: "You approved this request.", needed: "It has run." } },
    ],
    2,
  ],
])("%s", async (_name, model, steps, calls) => {
  const m = summaryWorld(model);
  const { x, task, decision } = await cardWorld({ models: m.models });
  const ids = { write: (await x.q("select id from core.writes where task_id = $1", [task]))[0].id, decision: decision.id };
  for (const step of steps) {
    await step.act?.(x, ids);
    const r = await x.call("GET", "/api/writes/:id", { params: { id: ids.write }, input: { full: "true" } });
    expect(r).toMatchObject({ status: 200, body: { summary: step.shows } });
  }
  expect(m.calls).toHaveLength(calls);
});

test("a settings change and a fleet operation read as words on their card, never the kernel's bound data", async () => {
  const { x, task } = await cardWorld();
  const write = (await x.q("select id from core.writes where task_id = $1", [task]))[0].id;
  const Card = z.object({ card: z.object({ title: z.string(), fields: z.array(z.object({ label: z.string(), value: z.string() })), complete: z.boolean() }), ownerReason: z.string().nullable() });
  const cardFor = async (connection: string, args: unknown) => {
    await x.q("update core.writes set connection = $2, args = $3 where id = $1", [write, connection, JSON.stringify(args)]);
    return Card.parse((await x.call("GET", "/api/writes/:id", { params: { id: write } })).body);
  };
  const says = { title: "Change “Synced organizations”?", rows: [{ label: "Synced organizations", value: "Add acme", whole: true }] };
  const args = { changes: [{ base: 0, value: ["acme"], subject: { kind: "setting", key: "acme_orgs" } }], bound: { rating: "owner_only", actor: "a-1", effective: [], says } };
  // The reviewer's reason is the review's alone while the card is open, not the owner's too.
  expect(await cardFor("core", args)).toEqual({ card: { title: says.title, fields: [{ label: "Synced organizations", value: "Add acme" }], complete: true }, ownerReason: null });
  // A value cut short, or one that hides characters, has to be read in the full request.
  expect((await cardFor("core", { ...args, bound: { says: { ...says, rows: [{ ...says.rows[0], whole: false }] } } })).card.complete).toBe(false);
  expect((await cardFor("core", { ...args, bound: { says: { ...says, rows: [{ ...says.rows[0], value: "Add ac\u202Eme" }] } } })).card.complete).toBe(false);
  // Another connection's arguments can't borrow the kernel's words.
  expect((await cardFor("chat", args)).card.title).not.toBe(says.title);
  expect((await cardFor("core", { op: "stop_run", bound: { agent: "a-1", sentence: "Stop the running run of task T-5, leaving it open." } })).card).toEqual({ title: "Stop the running run of task T-5, leaving it open?", fields: [{ label: "What it does", value: "Stop the running run of task T-5, leaving it open." }], complete: false });
  const nested = (await cardFor("chat", { filter: { from: "acme", limits: { days: 3 } } })).card;
  expect(nested.fields.find((f) => f.label === "Filter")?.value).toBe("From: acme\nLimits:\n  Days: 3");
  expect(nested.complete).toBe(false);
});

test("a write the reviewer rejected is explained as refused, with its reason", async () => {
  const x = await open({ executor: { execute: async () => ({ outcome: "delivered", result: {} }) }, review: async () => ({ decision: "reject", reason: "it deletes the inbox" }) });
  const agent = await x.agent("mailer");
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'destructive')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, agent]);
  x.bodies.set(agent, async (a: AttemptCtx) => {
    await a.tool("send", { connection: "chat", tool: "send", args: { text: "hello" } });
    return {};
  });
  const task = await x.task(agent, { title: "Send the note" });
  const write = (await until("a refused write", async () => (await x.q("select id from core.writes where task_id = $1 and state = 'refused'", [task]))[0])).id;
  const r = await x.call("GET", "/api/writes/:id", { params: { id: write } });
  const e = z.object({ decider: z.object({ kind: z.string() }), path: z.array(z.string()), review: z.object({ note: z.string() }).nullable() }).parse(r.body);
  expect(e.path.some((p) => /approved/.test(p))).toBe(false);
  expect(e.decider.kind).toBe("none");
  expect(e.review?.note).toBe("it deletes the inbox");
});

test("an unknown write no agent settled is in Needs you, put off by its write and resolved from the Board", async () => {
  const { x, task, decision } = await cardWorld({ execute: async () => ({ outcome: "unknown", why: "timed out after sending" }) });
  await x.call("POST", "/api/decisions/:id/decide", { params: { id: decision.id }, input: { digest: decision.digest, decision: "approve" } });
  const write = (await until("an unknown write", async () => (await x.q("select id from core.writes where task_id = $1 and state = 'unknown'", [task]))[0])).id;
  const rows = async () => z.object({ needs: z.object({ rows: z.array(z.looseObject({ kind: z.string(), id: z.string() })) }) }).parse((await x.call("GET", "/api/home")).body).needs.rows.filter((r) => r.kind === "delivery");
  // Its checks ended (no way to prove it), and its task's agent holds the input to settle it: not the owner's yet.
  await until("the checks to end", async () => (await x.q("select 1 from core.writes where id = $1 and proof_ended_at is not null", [write]))[0]);
  expect((await rows()).map((r) => r.id)).not.toContain(write);
  // The agent did not settle it: the owner is asked.
  await x.q("update core.writes set owner_needed_at = now() where id = $1", [write]);
  expect(await rows()).toContainEqual(expect.objectContaining({ kind: "delivery", id: write, write, connection: "chat", tool: "send", task: expect.objectContaining({ id: task }) }));
  // An owner's own action has no task: its row stands alone once its checks end.
  const own = await x.core.writes.ownerWrite(x.ws, { connection: "chat", tool: "send", args: { text: "mine" }, user: x.ownerId, key: "own" });
  expect(own).toEqual({ kind: "unknown" });
  const lone = (await x.q("select id from core.writes where task_id is null and state = 'unknown'"))[0].id;
  await x.core.writes.proveUnknowns();
  expect(await rows()).toContainEqual(expect.objectContaining({ kind: "delivery", id: lone, task: null, connection: "chat", tool: "send" }));
  // Later puts it off by its write.
  const until8 = new Date(Date.now() + 86_400_000).toISOString();
  expect((await x.call("POST", "/api/home/snooze", { input: { ref: `write:${lone}`, until: until8 } })).status).toBe(200);
  expect((await rows()).map((r) => r.id)).not.toContain(lone);
  expect((await x.call("POST", "/api/writes/:id/resolve", { params: { id: write }, input: { outcome: "delivered" } })).body).toMatchObject({ id: write });
  expect((await x.q("select state from core.writes where id = $1", [write]))[0].state).toBe("delivered");
  expect((await rows()).map((r) => r.id)).not.toContain(write);
});

test("a workspace write is never a delivery row, taskless or closed; an external write still is and resolves", async () => {
  const x = await open({ executor: { execute: async () => ({ outcome: "unknown", why: "the answer was lost" }) } });
  const agent = await x.agent("clerk");
  await x.q("insert into core.tools (workspace_id, connection, tool, access, visibility) values ($1, 'notes', 'log', 'write', 'workspace'), ($1, 'chat', 'send', 'write', 'external')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'notes', 'log'), ($1, $2, 'chat', 'send')", [x.ws, agent]);
  const kindOf = (i: { body: unknown }) => z.looseObject({ kind: z.string().optional() }).safeParse(i.body).data?.kind;
  x.bodies.set(agent, async (a: AttemptCtx) => {
    if (a.inputs.some((i) => kindOf(i) === "write.unresolved")) return {};
    await a.tool("log", { connection: "notes", tool: "log", args: { entries: [{ item: "one", outcome: "nothing" }] } });
    return {};
  });
  const task = await x.task(agent, { title: "Triage" });
  // The task's agent is told to settle the unknown write; it does not, and the task closes.
  const write = WriteId.parse((await until("the agent told to settle", async () => (await x.q("select w.id from core.writes w join core.inputs i on i.workspace_id = w.workspace_id and i.body->>'write' = w.id::text where w.task_id = $1 and w.state = 'unknown' and i.body->>'kind' = 'write.unresolved'", [task]))[0]))?.id);
  await until("the task's input to be acked", async () => (await x.q("select 1 from core.pending p where p.task_id = $1 and p.live_run is null and p.acked >= coalesce((select max(revision) from core.inputs i where i.task_id = $1), 0)", [task]))[0]);
  await x.tx((c) => close(c, task, "done", x.owner));
  // An owner's own taskless write of the workspace tool.
  expect(await x.core.writes.ownerWrite(x.ws, { connection: "notes", tool: "log", args: { entries: [] }, user: x.ownerId, key: "own-ws" })).toEqual({ kind: "unknown" });
  const loneWs = WriteId.parse((await x.q("select id from core.writes where task_id is null and tool = 'log' and state = 'unknown'"))[0].id);
  await x.core.writes.proveUnknowns();
  // The workspace writes asked no owner and have no delivery row, taskless or closed.
  for (const id of [write, loneWs]) {
    expect(await x.q("select 1 from core.writes where id = $1 and owner_needed_at is not null", [id])).toEqual([]);
    expect(await x.q("select 1 from events.log where kind = 'write.unresolved' and source_id = $1", [`write.unresolved:${id}:owner`])).toEqual([]);
  }
  const home = async () =>
    z
      .object({
        greeting: z.object({ needs: z.number() }),
        needs: z.object({ total: z.number(), asks: z.number(), rows: z.array(z.looseObject({ kind: z.string(), id: z.string(), task: z.object({ id: z.string() }).nullable().optional() })) }),
      })
      .parse((await x.call("GET", "/api/home")).body);
  const delivery = async () => (await home()).needs.rows.filter((r) => r.kind === "delivery");
  expect(await delivery()).toEqual([]);
  expect(await home()).toMatchObject({ greeting: { needs: 0 }, needs: { asks: 0 } });
  // An external write still reaches the Board and resolves there.
  expect(await x.core.writes.ownerWrite(x.ws, { connection: "chat", tool: "send", args: { text: "mine" }, user: x.ownerId, key: "own-ext" })).toEqual({ kind: "unknown" });
  const loneExt = WriteId.parse((await x.q("select id from core.writes where task_id is null and tool = 'send' and state = 'unknown'"))[0].id);
  await x.core.writes.proveUnknowns();
  expect(await delivery()).toContainEqual(expect.objectContaining({ kind: "delivery", id: loneExt, write: loneExt, task: null, why: "AidenHQ could not confirm this went through" }));
  expect(await home()).toMatchObject({ greeting: { needs: 1 }, needs: { asks: 1 } });
  expect((await x.call("POST", "/api/writes/:id/resolve", { params: { id: loneExt }, input: { outcome: "delivered" } })).body).toMatchObject({ id: loneExt });
  expect((await x.q("select state from core.writes where id = $1", [loneExt]))[0].state).toBe("delivered");
  expect(await delivery()).toEqual([]);
});

test("a delivery row follows the visibility a write was sent under, not a later tool revision", async () => {
  const x = await open({ executor: { execute: async () => ({ outcome: "unknown", why: "the answer was lost" }) } });
  await x.q("insert into core.tools (workspace_id, connection, tool, access, visibility) values ($1, 'notes', 'log', 'write', 'workspace'), ($1, 'chat', 'send', 'write', 'workspace')", [x.ws]);
  const delivery = async () =>
    (await z.object({ needs: z.object({ rows: z.array(z.looseObject({ kind: z.string(), id: z.string() })) }) }).parse((await x.call("GET", "/api/home")).body)).needs.rows.filter((r) => r.kind === "delivery");
  // A workspace write whose tool is later reclassified external stays off the Board.
  expect(await x.core.writes.ownerWrite(x.ws, { connection: "notes", tool: "log", args: { entries: [] }, user: x.ownerId, key: "ws-then-ext" })).toEqual({ kind: "unknown" });
  await x.q("update core.tools set visibility = 'external' where connection = 'notes' and tool = 'log'");
  await x.core.writes.proveUnknowns();
  expect(await delivery()).toEqual([]);
  // An external write whose tool is later reclassified workspace still reaches the Board.
  await x.q("update core.tools set visibility = 'external' where connection = 'chat' and tool = 'send'");
  expect(await x.core.writes.ownerWrite(x.ws, { connection: "chat", tool: "send", args: { text: "mine" }, user: x.ownerId, key: "ext-then-ws" })).toEqual({ kind: "unknown" });
  const ext = WriteId.parse((await x.q("select id from core.writes where tool = 'send' and state = 'unknown'"))[0].id);
  await x.q("update core.tools set visibility = 'workspace' where connection = 'chat' and tool = 'send'");
  await x.core.writes.proveUnknowns();
  expect((await delivery()).map((r) => r.id)).toEqual([ext]);
});

test("a write already unknown before the upgrade closes quietly; one that went unknown since still reaches the owner", async () => {
  // A vendor that would prove any write delivered: a closed write never asks it.
  let vendorAsked = 0;
  const w = await open({ executor: { execute: async () => ({ outcome: "unknown", why: "lost" }), status: async () => (vendorAsked++, "delivered") } });
  // The proof-window migration took this install 10 days ago; the closing migration runs now, as an upgrade's next file.
  await w.db.owner.tx((tx) => tx.query("update core_meta.migrations set applied_at = now() - interval '10 days' where name = '202612220200_write_proof_ended.sql'"));
  const insert = (tx: { query(sql: string, p: unknown[]): Promise<unknown> }, unknownDaysAgo: number, asked: boolean) => {
    const id = WriteId.parse(randomUUID());
    return tx
      .query(
        `insert into core.writes (workspace_id, id, origin, connection, tool, args, digest, effect_key, authority, state, unknown_at, proof_ended_at, owner_needed_at)
         values ($1, $2, $3, 'chat', 'send', '{}', 'd', $4, 'owner', 'unknown', now() - make_interval(days => $5), $6::timestamptz, $6::timestamptz)`,
        [w.ws, id, JSON.stringify({ kind: "owner", user: w.ownerId }), `k-${id}`, unknownDaysAgo, asked ? new Date() : null],
      )
      .then(() => id);
  };
  // Before the cutoff: one the owner was already asked about (as the first pass of the proof checks left them) and one never
  // checked. After it, past its 7-day window: one the new path ends and asks the owner about. Seeded with the migration in one
  // transaction, so no pass of the running kernel sees them before it.
  const [asked, unchecked, since] = await w.db.owner.tx(async (tx) => {
    const ids = [await insert(tx, 12, true), await insert(tx, 11, false), await insert(tx, 8, false)] as const;
    await tx.query(readFileSync(new URL("../../migrations/202612220600_settle_pre_upgrade_unknown_writes.sql", import.meta.url), "utf8"));
    return ids;
  });
  await w.core.writes.proveUnknowns();
  const row = (id: string) => w.q("select state, closed_why, proof_ended_at is not null as ended, owner_needed_at is not null as asked from core.writes where id = $1", [id]);
  for (const id of [asked, unchecked]) expect(await row(id)).toEqual([{ state: "unknown", closed_why: "pre-upgrade", ended: true, asked: false }]);
  expect(await row(since)).toEqual([{ state: "unknown", closed_why: null, ended: true, asked: true }]);
  const home = z.object({ needs: z.object({ rows: z.array(z.looseObject({ kind: z.string(), id: z.string() })) }) }).parse((await w.call("GET", "/api/home")).body);
  expect(home.needs.rows.filter((r) => r.kind === "delivery").map((r) => r.id)).toEqual([since]);
  const told = (await w.q("select source_id from events.log where kind = 'write.unresolved'")).map((r) => r.source_id);
  expect(told.sort()).toEqual([`write.unresolved:${since}`, `write.unresolved:${since}:owner`].sort());
  expect(await w.q("select 1 from core.inputs where body->>'kind' = 'write.unresolved'")).toEqual([]);
  // A retry's direct proof leaves a closed write closed, unasked.
  expect(await w.core.writes.proveUnknown(w.ws, asked)).toBe("unsupported");
  expect(vendorAsked).toBe(0);
});

test("task mutations: create, comment, close, reopen, attach, retry, chat; only the owner", async () => {
  const x = await open();
  const agent = await x.agent("helper");
  const created = await x.call("POST", "/api/tasks", { input: { title: "Plan the offsite", body: "Plan it.", assignee: agent, labels: ["trip"], priority: "high" } });
  const id = z.object({ id: z.string(), identifier: z.string() }).parse(created.body);
  expect(id.identifier).toMatch(/^T-\d+$/);
  const mine = z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title: "Book flights", assignee: "me", planOn: "2020-01-01" } })).body).id;
  const board = await x.call("GET", "/api/board");
  expect(board.body).toMatchObject({ buckets: { today: [{ id: mine, scheduled: { date: "2020-01-01" } }] } });
  expect((await x.call("POST", "/api/tasks", { input: { title: "x", assignee: randomUUID() } })).body).toMatchObject({ code: "unknown_agent" });

  expect((await x.call("POST", "/api/tasks/:id/comments", { params: { id: id.id }, input: { body: "Start with venues" } })).status).toBe(200);
  const file = Buffer.from("hello").toString("base64");
  const att = z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks/:id/attachments", { params: { id: id.id }, input: { name: "a.txt", mime: "text/plain", data: file } })).body);
  const dl = await fetch(`${x.http.url}/api/tasks/${id.id}/attachments/${att.id}`, { headers: { cookie: await x.cookie() } });
  expect([dl.status, await dl.text(), dl.headers.get("content-disposition")?.startsWith("attachment")]).toEqual([200, "hello", true]);
  const issue = await x.call("GET", "/api/tasks/:id", { params: { id: id.id } });
  expect(issue.body).toMatchObject({ lines: [], labels: [{ name: "trip" }], priority: "high", comments: [{ body: "Start with venues", author: { kind: "me" }, untrusted: false }], files: [{ name: "a.txt", size: 5 }] });

  await x.settled(id.id as TaskId);
  expect((await x.call("POST", "/api/tasks/:id/close", { params: { id: id.id }, input: { as: "done" } })).status).toBe(200);
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: id.id } })).body).toMatchObject({ status: "done" });
  expect((await x.call("POST", "/api/tasks/:id/reopen", { params: { id: id.id } })).status).toBe(200);
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: id.id } })).body).toMatchObject({ status: "open" });
  expect((await x.call("POST", "/api/tasks/:id/retry", { params: { id: id.id } })).body).toMatchObject({ code: "not_failed" });
  // Assigning an owner task to an agent and back keeps the bucket rule.
  expect((await x.call("POST", "/api/tasks/:id/assign", { params: { id: mine }, input: { to: agent } })).status).toBe(200);
  expect((await x.call("POST", "/api/tasks/:id/assign", { params: { id: mine }, input: { to: "me" } })).status).toBe(200);

  // Retry: failed work on a task the owner made.
  const broken = await x.agent("broken");
  x.bodies.set(broken, async () => Promise.reject(new Error("boom")));
  const failed = await x.task(broken, { title: "Doomed" });
  await until("failed work", async () => (await x.pending(broken, failed))?.failed_rev !== null && (await x.pending(broken, failed))?.live_run === null);
  expect((await x.call("POST", "/api/tasks/:id/retry", { params: { id: failed } })).status).toBe(200);

  // Chat: the owner's comment on the agent's chat task, made by the first message and the same one after.
  const first = await x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi" } });
  expect(first.status).toBe(200);
  const chat = z.object({ task: z.string() }).parse(first.body).task;
  expect((await x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "again" } })).body).toMatchObject({ task: chat });
  expect((await x.call("GET", "/api/agents/:key/chats", { params: { key: "helper" } })).body).toMatchObject({ rows: [{ task: { id: chat }, standing: true }], more: false });
  // A turned-off teammate gets no chat.
  const off = await x.agent("napping");
  await x.q("update core.agents set enabled = false where id = $1", [off]);
  expect((await x.call("POST", "/api/agents/:key/chat", { params: { key: "napping" }, input: { body: "hi" } })).body).toMatchObject({ code: "agent_off" });
  expect(await x.q("select chat_task from core.agents where id = $1", [off])).toEqual([{ chat_task: null }]);

  // Every mutation is the owner's.
  expect(await x.call("POST", "/api/tasks", { input: { title: "nope", assignee: "me" }, signedOut: true })).toMatchObject({ status: 401, body: { code: "signed_out" } });
  // A session whose user was demoted meanwhile is a member's now: the mutation is refused.
  await x.q("update core.users set role = 'member' where id = $1", [x.ownerId]);
  const demoted = await x.call("POST", "/api/tasks", { input: { title: "nope", assignee: "me" } });
  expect(demoted.status).toBeGreaterThanOrEqual(400);
  expect(demoted.body).toMatchObject({ code: expect.stringMatching(/not_owner|signed_out/) });
  expect(await x.q("select 1 from core.tasks where title = 'nope'")).toEqual([]);
});

test("every route's output parses with its contract", async () => {
  const { x, task } = await cardWorld();
  const comment = await x.call("POST", "/api/tasks/:id/comments", { params: { id: task }, input: { body: "ping" } });
  expect(comment.status).toBe(200);
  expect((await x.call("POST", "/api/tasks/:id/recurring", { params: { id: task }, input: { cron: "0 8 * * *", tz: "UTC" } })).status).toBe(200);
  const attempt = (await x.q("select id from core.attempts where task_id = $1", [task]))[0].id;
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, model, tokens) values ($1, $2, 'k1', 'model:1', 'settled', 0.25, 'm/one', '{\"input\":10,\"cached\":2,\"output\":5}')", [x.ws, attempt]);
  const write = (await x.q("select id from core.writes where task_id = $1", [task]))[0].id;
  await x.q("insert into core.attachments (workspace_id, task_id, name, mime, bytes, sha256) values ($1, $2, 'f', 'text/plain', 'x', 'h')", [x.ws, task]);

  await x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'probe', 'official', 'd', 'loaded')", [x.ws]);
  // The owner's GET routes, each with its seed.
  const table: [string, { input?: Record<string, unknown>; params?: Record<string, string> }][] = [
    ["/api/home", {}],
    ["/api/board", {}],
    ["/api/tasks/:id", { params: { id: task } }],
    ["/api/agents", {}],
    ["/api/agents/:key", { params: { key: "mailer" } }],
    ["/api/agents/:key/chats", { params: { key: "mailer" } }],
    ["/api/agents/:key/memory", { params: { key: "mailer" } }],
    ["/api/agents/:key/scorecard", { params: { key: "mailer" } }],
    ["/api/connections/added/:name/access", { params: { name: "chat" } }],
    ["/api/teammates", {}],
    ["/api/teammates/:ref/trial", { params: { ref: "none:nobody" } }],
    ["/api/modules/:name/contents", { params: { name: "probe" } }],
    ["/api/writes", {}],
    ["/api/writes/:id", { params: { id: write } }],
    ["/api/costs", {}],
    ["/api/costs/top", { input: { model: "m/one" } }],
    ["/api/flow", {}],
    ["/api/attempts/:id", { params: { id: attempt } }],
    ["/api/why", { input: { q: "x" } }],
    ["/api/settings", { input: { scope: "core" } }],
    ["/api/settings/revisions", {}],
    ["/api/settings/updates/refused", {}],
    ["/api/skills", {}],
    ["/api/settings/updates/status", {}],
    ["/api/search", { input: { q: "note" } }],
    ["/api/refs", { input: { ids: "T-1" } }],
    ["/api/home/needs", { input: {} }],
    ["/api/models", {}],
    ["/api/box-proof", { input: { release: "test" } }],
    ["/api/marketplaces", {}],
  ];
  for (const [path, c] of table) {
    const r = await x.call("GET", path, c);
    // The model catalog isn't loaded in this world: its refusal is still the route's shape; no teammate is declared here.
    expect([path, r.status]).toEqual([path, path === "/api/models" ? 422 : path === "/api/teammates/:ref/trial" ? 404 : 200]);
  }
  const costs = await x.call("GET", "/api/costs");
  expect(costs.body).toMatchObject({ totals: { usd: 0.25, calls: 1, input: 10, cached: 2, output: 5 }, models: [{ model: "m/one" }], agents: [{ name: "mailer" }] });
  expect((await x.call("GET", "/api/attempts/:id", { params: { id: attempt } })).body).toMatchObject({ agent: { key: "mailer" }, usd: 0.25, writes: [{ connection: "chat", tool: "send" }] });
  expect((await x.call("GET", "/api/flow")).body).toMatchObject({ journeys: [{ task: { id: task }, attempts: 1 }] });
  expect((await x.call("GET", "/api/agents/:key", { params: { key: "mailer" } })).body).toMatchObject({ profile: { key: "mailer", state: "waiting" }, grants: expect.arrayContaining([expect.objectContaining({ id: "chat", tools: [expect.objectContaining({ name: "send", granted: true })] })]) });
});

test("order ranks the owner's tasks of one bucket, and the board reads them in that order", async () => {
  const x = await open();
  const made = async (title: string, bucket = "today") => z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title, assignee: "me", bucket } })).body).id;
  const [a, b, c] = [await made("First"), await made("Second"), await made("Third")];
  const inToday = async () => z.object({ buckets: z.object({ today: z.array(z.object({ id: z.string() })) }) }).parse((await x.call("GET", "/api/board")).body).buckets.today.map((t) => t.id);
  expect((await x.call("POST", "/api/board/order", { input: { ids: [c, a, b] } })).status).toBe(200);
  expect(await inToday()).toEqual([c, a, b]);
  expect((await x.call("POST", "/api/board/order", { input: { ids: [b, c, a] } })).status).toBe(200);
  expect(await inToday()).toEqual([b, c, a]);
  expect(await x.q("select count(*)::int as n from events.log where kind = 'task.planned' and task_id = $1", [a])).toEqual([{ n: 3 }]);
  // The owner's own tasks, each listed once; an agent's task has no place on the owner's board.
  const agent = await x.agent("mailer");
  const theirs = await x.task(agent, { title: "Theirs" });
  expect((await x.call("POST", "/api/board/order", { input: { ids: [a, theirs] } })).body).toMatchObject({ code: "bad_order" });
  expect((await x.call("POST", "/api/board/order", { input: { ids: [a, a] } })).body).toMatchObject({ code: "bad_order" });
  expect((await x.call("POST", "/api/board/order", { input: { ids: [a, randomUUID()] } })).body).toMatchObject({ code: "not_found" });
  expect(await inToday()).toEqual([b, c, a]);
  // A drop from another column plans the task and ranks it in one write: it answers what it replaced, and a refusal leaves it where it was.
  const other = await made("Elsewhere", "later");
  const placed = await x.call("POST", "/api/board/order", { input: { ids: [b, other, c, a], move: { task: other, bucket: "today" } } });
  expect(placed).toMatchObject({ status: 200, body: { undo: { bucket: "later" } } });
  expect(await inToday()).toEqual([b, other, c, a]);
  const stays = await made("Stays", "backlog");
  expect((await x.call("POST", "/api/board/order", { input: { ids: [stays, theirs], move: { task: stays, bucket: "today" } } })).body).toMatchObject({ code: "bad_order" });
  expect(await x.q("select bucket from core.tasks where id = $1", [stays])).toEqual([{ bucket: "backlog" }]);
  expect((await x.call("POST", "/api/board/order", { input: { ids: [b], move: { task: a, bucket: "today" } } })).body).toMatchObject({ code: "bad_order" });
  // A closed task has no place to rank.
  const finished = await made("Finished");
  expect((await x.call("POST", "/api/tasks/:id/close", { params: { id: finished }, input: { as: "done" } })).status).toBe(200);
  expect((await x.call("POST", "/api/board/order", { input: { ids: [b, finished] } })).body).toMatchObject({ code: "bad_order" });
  // Undoing a move can restore the day and carried-over count it replaced.
  const back = await x.call("POST", "/api/board/order", { input: { ids: [stays], move: { task: stays, bucket: "today", planOn: null, since: "2026-12-01" } } });
  expect(back.status).toBe(200);
  expect((await x.q("select bucket_since::text as since from core.tasks where id = $1", [stays]))[0]).toEqual({ since: "2026-12-01" });
});

test("a list the owner has not ranked keeps its order: through equal times, an edit to one of its tasks and a close", async () => {
  const x = await open();
  const made: string[] = [];
  for (let i = 0; i < 6; i++) made.push(z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title: `Task ${i}`, assignee: "me", labels: ["needs-response"] } })).body).id);
  const Tasks = z.array(z.object({ id: z.string() }));
  const lists = async () => {
    const board = z.object({ buckets: z.object({ triage: Tasks }) }).parse((await x.call("GET", "/api/board")).body).buckets.triage.map((t) => t.id);
    const home = z.object({ needs: z.object({ rows: Tasks }) }).parse((await x.call("GET", "/api/home")).body).needs.rows.map((t) => t.id);
    return { board, home };
  };
  const newest = made.toReversed();
  await x.q("update core.tasks set updated_at = '2026-12-01T00:00:00Z' where id = any($1::uuid[])", [made]);
  expect(await lists()).toEqual({ board: newest, home: newest });
  await x.q("update core.tasks set updated_at = now() where id = $1", [made[1]]);
  expect(await lists()).toEqual({ board: newest, home: newest });
  expect((await x.call("POST", "/api/tasks/:id/close", { params: { id: made[3]! }, input: { as: "cancelled" } })).status).toBe(200);
  const left = newest.filter((id) => id !== made[3]);
  expect(await lists()).toEqual({ board: left, home: left });
});

test("plan, merge, read, snooze, seen and search from the Board", async () => {
  const x = await open();
  const made = async (title: string) => z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title, assignee: "me", bucket: "triage" } })).body).id;
  const a = await made("Draft the venue note");
  const b = await made("Offsite plan");
  const row = async (id: string) => (await x.q("select bucket, priority, labels, merged_into, status from core.tasks where id = $1", [id]))[0];

  // Plan answers what it replaced, and planning with that is Undo, back to the day it entered its bucket.
  await x.q("update core.tasks set bucket_since = '2026-12-01' where id = $1", [a]);
  const planned = await x.call("POST", "/api/tasks/:id/plan", { params: { id: a }, input: { bucket: "today", priority: "high", labels: ["ops"] } });
  expect(planned).toMatchObject({ status: 200, body: { undo: { bucket: "triage", priority: "none", labels: [] } } });
  expect(await row(a)).toMatchObject({ bucket: "today", priority: "high", labels: ["ops"] });
  const undo = z.object({ undo: z.object({ bucket: z.string(), priority: z.string(), labels: z.array(z.string()), planOn: z.string().nullable(), rank: z.number().nullable(), since: z.string().nullable() }) }).parse(planned.body).undo;
  expect((await x.call("POST", "/api/tasks/:id/plan", { params: { id: a }, input: undo })).status).toBe(200);
  expect(await row(a)).toMatchObject({ bucket: "triage", priority: "none", labels: [] });
  expect((await x.q("select bucket_since::text as since from core.tasks where id = $1", [a]))[0].since).toBe("2026-12-01");
  expect((await x.call("POST", "/api/tasks/:id/plan", { params: { id: randomUUID() }, input: { bucket: "today" } })).status).toBe(404);
  // The contract refuses a day that isn't on the calendar (the gate answers 400), before it reaches the date column.
  const bad = await x.call("POST", "/api/tasks/:id/plan", { params: { id: a }, input: { planOn: "2026-02-30" } });
  expect(bad).toMatchObject({ status: 400, body: { code: "invalid_input", errors: [{ field: "planOn" }] } });

  // Merge moves the thread and closes the from task as merged.
  await x.call("POST", "/api/tasks/:id/comments", { params: { id: a }, input: { body: "Venue shortlist attached" } });
  expect((await x.call("POST", "/api/tasks/:id/merge", { params: { id: a }, input: { into: b } })).status).toBe(200);
  expect(await row(a)).toMatchObject({ merged_into: b, status: "cancelled" });
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: b } })).body).toMatchObject({ comments: expect.arrayContaining([expect.objectContaining({ body: "Venue shortlist attached" })]) });
  expect((await x.call("POST", "/api/tasks/:id/merge", { params: { id: b }, input: { into: b } })).body).toMatchObject({ code: "self_merge" });

  // Read and snooze are the owner's own rows.
  expect((await x.call("POST", "/api/tasks/:id/read", { params: { id: b } })).status).toBe(200);
  expect(await x.q("select task_id from core.task_reads where user_id = $1", [x.ownerId])).toEqual([{ task_id: b }]);
  const until = new Date(Date.now() + 86_400_000).toISOString();
  expect((await x.call("POST", "/api/home/snooze", { input: { ref: `task:${b}`, until } })).status).toBe(200);
  expect(await x.q("select ref from core.snoozes")).toEqual([{ ref: `task:${b}` }]);
  expect((await x.call("POST", "/api/home/snooze", { input: { ref: `task:${b}`, until: null } })).status).toBe(200);
  expect(await x.q("select ref from core.snoozes")).toEqual([]);
  expect((await x.call("POST", "/api/home/snooze", { input: { ref: "nonsense", until } })).body).toMatchObject({ code: "bad_ref" });

  // Without an embedder, search answers by keyword and says so.
  await x.core.store.tx((tx) => indexTask(tx, x.ws, TaskId.parse(b)));
  expect((await x.call("GET", "/api/search", { input: { q: "venue shortlist" } })).body).toEqual({ rows: [expect.objectContaining({ id: b, title: "Offsite plan" })], semantic: false, more: false });
  // The chips ride along as one JSON value; a label no task has finds nothing, and a malformed value is refused.
  expect((await x.call("GET", "/api/search", { input: { q: "venue shortlist", filter: JSON.stringify({ label: ["no-such-label"] }) } })).body).toMatchObject({ rows: [] });
  expect((await x.call("GET", "/api/search", { input: { q: "venue shortlist", filter: "{" } })).status).toBe(400);
  // Paging: a second match rank past a one-row page, read with the offset; the last page says there is no more.
  const c = await made("Venue shortlist for the offsite");
  await x.core.store.tx((tx) => indexTask(tx, x.ws, TaskId.parse(c)));
  const page = async (offset: number) => z.object({ rows: z.array(z.object({ id: z.string() })), more: z.boolean() }).parse((await x.call("GET", "/api/search", { input: { q: "venue shortlist", limit: 1, offset } })).body);
  const [first, second] = [await page(0), await page(1)];
  expect([first.more, second.more]).toEqual([true, false]);
  expect([first.rows[0]?.id, second.rows[0]?.id].sort()).toEqual([b, c].sort());

  // Only the owner.
  expect((await x.call("POST", "/api/home/snooze", { input: { ref: `task:${b}`, until: null }, signedOut: true })).body).toMatchObject({ code: "signed_out" });
});

test("a merge locks both tasks in one order, never the source first", async () => {
  const x = await open();
  const made = async (title: string) => z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title, assignee: "me", bucket: "triage" } })).body).id;
  const [lo, hi] = [await made("One"), await made("Two")].sort();
  // Another transaction holds the lower task, as an opposite merge would after taking it first.
  const holder = await x.db.owner.pool.connect();
  const probe = await x.db.owner.pool.connect();
  let merging: ReturnType<typeof x.call> | undefined;
  let free = false;
  // Both clients go back to the pool whatever fails, so a failed wait never leaves the merge blocked or teardown hung.
  try {
    await holder.query("begin");
    await holder.query("select 1 from core.tasks where id = $1 for no key update", [lo]);
    merging = x.call("POST", "/api/tasks/:id/merge", { params: { id: hi ?? "" }, input: { into: lo } });
    await until("the merge waiting on the lower task", async () => ((await x.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%core.tasks%'")).rowCount ?? 0) > 0);
    // While it waits, it holds nothing on the higher task, so the opposite merge can take both in turn.
    await probe.query("begin");
    free = await probe.query("select 1 from core.tasks where id = $1 for no key update nowait", [hi]).then(() => true, () => false);
  } finally {
    await probe.query("rollback").catch(() => undefined);
    probe.release();
    await holder.query("rollback").catch(() => undefined);
    holder.release();
  }
  expect(await merging).toMatchObject({ status: 200 });
  expect(free).toBe(true);
});

test("a detached card is found on the self-task that waits for it, and Home links there", async () => {
  const executor: Executor = { execute: async () => ({ outcome: "delivered", result: { id: "m1" } }) };
  const review: ReviewHook = async () => ({ decision: "escalate", reason: "deletes data" });
  const x = await open({ executor, review });
  const agent = await x.agent("mailer");
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'destructive')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, agent]);
  x.bodies.set(agent, async (a: AttemptCtx) => {
    await a.tool("send", { connection: "chat", tool: "send", args: { text: "hello" }, detachDecision: true });
    return {};
  });
  const task = await x.task(agent, { title: "Send the note" });
  const d = await until("a pending decision", async () => (await x.q("select id, task_id from core.decisions where state = 'pending'"))[0]);
  expect(d.task_id).not.toBe(task);
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: d.task_id } })).body).toMatchObject({ decisions: [{ decision: { id: d.id } }] });
  const needs = z.object({ needs: z.object({ rows: z.array(z.object({ kind: z.string(), task: z.object({ id: z.string() }).nullable() }).loose()) }) }).parse((await x.call("GET", "/api/home")).body).needs.rows;
  expect(needs.filter((r) => r.kind === "approval").map((r) => r.task?.id)).toEqual([d.task_id]);
  // A card that timed out leaves the pending list and rides the task read's `expired`, which a chat folds to one line.
  await x.q("update core.decisions set state = 'expired' where id = $1", [d.id]);
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: d.task_id } })).body).toMatchObject({ decisions: [], expired: [{ decision: { id: d.id, state: "expired" } }] });
});

test("a module's internal identity is not a Board assignee and takes no task", async () => {
  const x = await open();
  const status = await x.agent("status");
  await x.q("update core.agents set internal = true where id = $1", [status]);
  const board = z.object({ assignees: z.array(z.object({ key: z.string() })) }).parse((await x.call("GET", "/api/board")).body);
  expect(board.assignees.map((a) => a.key)).not.toContain(status);
  expect((await x.call("POST", "/api/tasks", { input: { title: "scan follow-up", assignee: status } })).status).not.toBe(200);
  const owner = z.object({ id: z.string() }).parse((await x.call("POST", "/api/tasks", { input: { title: "owner task", assignee: "me" } })).body);
  expect((await x.call("POST", "/api/tasks/:id/assign", { params: { id: owner.id }, input: { to: status } })).status).not.toBe(200);
  // A chat with it is refused too: it has no work loop to answer.
  expect((await x.call("POST", "/api/chats", { input: { agent: status, text: "scan follow-up" } })).status).not.toBe(200);
  // A normal agent still takes work.
  const worker = await x.agent("worker");
  expect((await x.call("POST", "/api/tasks", { input: { title: "work", assignee: worker } })).status).toBe(200);
  // An id in capitals is the same agent.
  expect((await x.call("POST", "/api/tasks", { input: { title: "work again", assignee: worker.toUpperCase() } })).status).toBe(200);
});

test("an internal identity's tasks (the kernel's release proofs) are nobody's delegated work, nor on Home's team", async () => {
  const x = await open();
  const helper = await x.agent("helper");
  const prover = await x.agent("core-box-proof");
  await x.q("update core.agents set internal = true where id = $1", [prover]);
  x.bodies.set(prover, async () => ({ close: "done" as const }));
  x.bodies.set(helper, async () => ({ close: "done" as const }));
  const proof = await x.tx((t) => createTask(t, { title: "Release proof", assignee: { agent: prover }, by: { kind: "system" }, authority: "external" }));
  const work = await x.task(helper, { title: "Real work" });
  await until("both closed", async () => (await x.q("select 1 from core.tasks where id = any($1) and status = 'done'", [[proof, work]])).length === 2);
  const board = JSON.stringify((await x.call("GET", "/api/board")).body);
  expect(board).toContain(work);
  expect(board).not.toContain(proof);
  const home = z.object({ team: z.array(z.object({ agent: z.object({ key: z.string() }) })) }).parse((await x.call("GET", "/api/home")).body);
  // No module declares a teammate here, so nobody is on the team (hidden staff never are).
  expect(home.team).toEqual([]);
});

test("a card carries every argument of a send and says so, and stops saying so for one it does not know or cannot show", async () => {
  const { x, task } = await cardWorld();
  const write = (await x.q("select id from core.writes where task_id = $1", [task]))[0].id;
  await x.q("update core.tools set sends = $2 where workspace_id = $1 and connection = 'chat' and tool = 'send'", [x.ws, JSON.stringify({ verify: { format: "json", content: { arg: "text", at: "/text" }, recipient: { arg: "to", at: "/to" } } })]);
  const Card = z.object({ card: z.object({ layout: z.string(), title: z.string(), action: z.string(), fields: z.array(z.object({ label: z.string(), value: z.string() })), body: z.string().nullable(), more: z.number(), complete: z.boolean() }) });
  const card = async (args: Record<string, unknown>) => {
    await x.q("update core.writes set account = 'alex@example.com', args = $2 where id = $1", [write, JSON.stringify(args)]);
    return Card.parse((await x.call("GET", "/api/writes/:id", { params: { id: write } })).body).card;
  };
  const mail = { to: ["Morgan Lee <morgan@fernway.example>"], cc: [], subject: "Re: yearly plan", text: "Hi Morgan,\n\nWe can do it." };
  const whole = await card(mail);
  expect(whole).toMatchObject({ layout: "message", title: "Send this email to Morgan Lee?", action: "Approve and send", body: mail.text, more: 0, complete: true });
  // The real address stays on the card, and an empty copy list sends nothing so it is not listed.
  expect(whole.fields).toEqual([{ label: "To", value: "Morgan Lee <morgan@fernway.example>" }, { label: "From", value: "alex@example.com" }, { label: "Subject", value: "Re: yearly plan" }]);

  const unknown = await card({ ...mail, reply_to: "other@example.com" });
  expect(unknown.complete).toBe(false);
  expect(unknown.fields).toContainEqual({ label: "Reply to", value: "other@example.com" });
  for (const hidden of [
    { ...mail, text: Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n") },
    { ...mail, subject: "s".repeat(600) },
    { ...mail, attachments: [{ name: "terms.pdf", sha256: "ab", size: 184320 }] },
    { ...mail, thread_id: "18f2c9a1b2c3" },
    { ...mail, to: ["morgan@fernway.example\u200b"] },
    { ...mail, subject: { rich: "text" } },
  ])
    expect((await card(hidden)).complete).toBe(false);
  expect((await card({ ...mail, text: Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n") })).more).toBe(80);
  // An account argument is on the card whether or not it names the bound one; one that can't be written out is not.
  expect((await card({ ...mail, account: "alex@example.com" })).complete).toBe(true);
  expect((await card({ ...mail, account: "sam@example.com" })).fields).toContainEqual({ label: "Account asked for", value: "sam@example.com" });
  expect((await card({ ...mail, account: { id: "other" } })).complete).toBe(false);
  // An event keeps its own layout though its description is the signed text.
  await x.q("update core.tools set sends = $2 where workspace_id = $1 and connection = 'chat' and tool = 'send'", [x.ws, JSON.stringify({ verify: { format: "json", content: { arg: "description", at: "/description" } } })]);
  expect(await card({ summary: "Planning", start: "2026-01-12T10:00:00+04:00", end: "2026-01-12T11:00:00+04:00", description: "Agenda" })).toMatchObject({ layout: "event", body: "Agenda", complete: true, fields: [{ label: "What", value: "Planning" }, { label: "Starts", value: "Mon, 12 Jan 2026, 10:00 (UTC+04:00)" }, { label: "Ends", value: "Mon, 12 Jan 2026, 11:00 (UTC+04:00)" }, { label: "Account", value: "alex@example.com" }] });
  // A tool that works out the guest itself: the card names everyone the prepared request invites.
  const booking = { title: "Intro", start: "2026-01-12T10:00:00+04:00", end: "2026-01-12T10:30:00+04:00", description: "The launch, with o'dana@fernway.example" };
  const invites = (people: string[]) => x.q("update core.writes set rendered = $2 where id = $1", [write, JSON.stringify({ requests: [{ method: "GET", path: "https://api.example.com/of/sam@example.com" }, { method: "POST", path: "https://api.example.com/events", body: { attendees: people.map((email) => ({ email })) } }] })]);
  await invites(["alex@example.com", "O'Dana@fernway.example"]);
  const booked = await card(booking);
  expect(booked.fields).toContainEqual({ label: "Guests", value: "o'dana@fernway.example" });
  expect(booked.complete).toBe(true);
  expect((await card({ ...booking, attendees: ["ana@fernway.example"] })).fields).toContainEqual({ label: "Guests", value: "ana@fernway.example\no'dana@fernway.example" });
  // A title that is the guest's address is still a title.
  expect((await card({ ...booking, title: "o'dana@fernway.example" })).fields).toContainEqual({ label: "Guests", value: "o'dana@fernway.example" });
  expect((await card({ ...booking, optional_attendees: ["o'dana@fernway.example"] })).fields.filter((f) => f.label === "Guests")).toEqual([]);
  await invites(Array.from({ length: 40 }, (_, i) => `guest${i}@fernway.example`));
  expect((await card(booking)).complete).toBe(false);
  // A plan that changes more than once does more than the arguments on the card say.
  await x.q("update core.writes set rendered = $2 where id = $1", [write, JSON.stringify({ requests: [{ method: "POST", path: "https://api.example.com/a" }, { method: "DELETE", path: "https://api.example.com/b" }] })]);
  expect((await card({ summary: "Planning", start: "2026-01-12T10:00:00+04:00", end: "2026-01-12T11:00:00+04:00" })).complete).toBe(false);
});

test("a failed task is one Needs you row in plain words, and its chat says why with one fix", async () => {
  const x = await open();
  const broken = await x.agent("broken");
  x.bodies.set(broken, async () => Promise.reject(new Error("boom")));
  const task = await x.task(broken, { title: "Weekly digest" });
  const failed = async (n: number) => until("failed work", async () => (await x.q("select 1 from core.attempts where task_id = $1 and state = 'failed'", [task])).length >= n && (await x.pending(broken, task))?.live_run === null);
  await failed(1);
  await x.tx((t) => comment(t, task, { body: "Please try once more.", by: x.owner }));
  await failed(2);
  const Rows = z.object({ rows: z.array(z.object({ kind: z.string(), title: z.string(), why: z.string(), detail: z.object({ text: z.string() }).nullish() })) });
  const { rows } = Rows.parse((await x.call("GET", "/api/home/needs")).body);
  expect(rows).toEqual([expect.objectContaining({ kind: "failed", title: "Weekly digest failed twice", why: "something went wrong. Try again, or comment with what to change" })]);
  expect(rows[0]?.detail?.text).toContain("boom");
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body).toMatchObject({ failure: { says: "something went wrong", fix: "retry", connection: null } });
});

test("a file a run attached belongs to that run's reply; one the owner uploaded stays in the list", async () => {
  const x = await open();
  const maker = await x.agent("maker");
  x.bodies.set(maker, async (a: AttemptCtx) => {
    await x.tx((t) => attach(t, a.task, { name: "chart.png", mime: "image/png", bytes: Buffer.from("png"), by: { kind: "agent", agent: a.agent, attempt: a.attempt } }));
    await a.comment("reply", "Here is the chart.");
    // A progress notice after it is not the reply.
    await x.tx(async (t) => {
      await comment(t, a.task, { body: "Filing it.", by: { kind: "agent", agent: a.agent, attempt: a.attempt } });
      await t.tx.query("update core.comments set kind = 'notice' where body = 'Filing it.'");
    });
    return {};
  });
  const task = await x.task(maker, { title: "Chart the tickets" });
  await x.tx((t) => attach(t, task, { name: "mine.txt", mime: "text/plain", bytes: Buffer.from("x"), by: x.owner }));
  const View = z.object({ comments: z.array(z.object({ id: z.string(), body: z.string() })), files: z.array(z.object({ name: z.string(), reply: z.string().optional() })) });
  const view = await until("the reply and its file", async () => {
    const v = View.parse((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body);
    return v.files.some((f) => f.reply) ? v : undefined;
  });
  const reply = view.comments.find((c) => c.body === "Here is the chart.")?.id;
  expect(view.files).toEqual([{ name: "chart.png", reply }, { name: "mine.txt" }]);
});
