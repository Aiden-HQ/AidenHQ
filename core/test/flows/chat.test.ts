import { afterEach, expect, test } from "bun:test";
import { TaskId, type AgentId } from "../../src/kinds/index.ts";
import { block, close, comment, createTask, resumeWait, startChat } from "../../src/work/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

// Owner chat on the same loop: streaming, mid-turn messages, the acknowledgement, the promise check, the failure reply,
// and a chat that never waits on a timer, a decision or a delivery.

const ACK = "On it: this needs a little longer. I'll follow up here.";
let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
const textOf = (l: LoopWorld, name: string) => l.calls().find((c) => c.name === name)?.text;

async function chatAgent(l: LoopWorld, key = "aiden"): Promise<{ agent: AgentId; chat: TaskId }> {
  const agent = await l.agent(key);
  l.replyAs(agent, { events: answer("NO_REPLY") });
  const chat = await l.task(agent, { title: "chat" });
  await l.settled(chat);
  await channelChat(l.q, agent, chat);
  return { agent, chat };
}
// A chat's box the test ends itself (`manualBoxes`): its row, once its attempt waits on it.
async function box(l: LoopWorld, task: TaskId) {
  await until("the box waits", async () => {
    const r = (await l.q("select s.id, s.wait from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0];
    return r ? { id: String(r["id"]), wait: String(r["wait"]) } : undefined;
  });
  const r = (await l.q("select id, wait from core.sandboxes where task_id = $1 order by created_at desc limit 1", [task]))[0];
  return { id: String(r?.id), wait: String(r?.wait) };
}
async function ends(l: LoopWorld, b: { id: string; wait: string }, result: Record<string, unknown>) {
  await l.tx(async (t) => {
    await t.tx.query("update core.sandboxes set state = 'exited', result = $2, ended_at = now() where id = $1", [b.id, JSON.stringify(result)]);
    await resumeWait(t, b.wait, { exited: true });
  });
}
const say = (l: LoopWorld, task: TaskId, body: string) => {
  const by = l.owner;
  return l.tx((x) => comment(x, task, { body, by }));
};
const replies = async (l: LoopWorld, task: TaskId) => (await l.comments(task)).filter((c) => c.author.kind === "agent" && c.kind === "comment").map((c) => c.body);
const childOf = async (l: LoopWorld, parent: TaskId, title: string) => TaskId.parse((await l.q("select id from core.tasks where parent_id = $1 and title = $2", [parent, title]))[0]?.id);

test("owner chat replies on the chat's own model pick", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  w.replyAs(agent, { events: answer("Morning! Two meetings today.") });
  await say(w, chat, "what's on today?");
  await w.settled(chat, 2);
  expect(await replies(w, chat)).toEqual(["Morning! Two meetings today."]);
  // The chat runs on the agent's chat pick.
  expect((await w.specs(agent)).at(-1)?.model).toBe("~z-ai/glm-flash-latest");
});

test("owner messages one after the other are each answered by their own run, the second on the first's thread", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  w.replyAs(agent, { events: answer("First answer.") }, { events: answer("Second answer.") });
  await say(w, chat, "first question");
  await w.settled(chat, 2);
  await say(w, chat, "second question");
  await w.settled(chat, 3);
  expect(await replies(w, chat)).toEqual(["First answer.", "Second answer."]);
  const second = (await w.specs(agent)).at(-1);
  expect(second?.fresh).toBe(false);
  expect(second?.prompt).toContain("second question");
});

test("slow first run posts the acknowledgement once, before the reply", async () => {
  w = await loopWorld({ ackAfterMs: 300, manualBoxes: true });
  const l = w;
  const agent = await l.agent("aiden");
  const made = await l.tx((x) => startChat(x, agent, l.owner, "dig into last quarter"));
  if ("code" in made) throw new Error(made.why);
  const chat = made.task;
  const b = await box(l, chat);
  await until("the acknowledgement", async () => (await l.comments(chat)).some((c) => c.body === ACK) || undefined);
  await ends(l, b, { exit: "done", final: "Here it is.", harnessSession: "t" });
  await l.settled(chat, 1);
  const said = await l.comments(chat);
  expect(said.filter((c) => c.body === ACK).map((c) => c.kind)).toEqual(["notice"]);
  expect(said.findIndex((c) => c.body === ACK)).toBeLessThan(said.findIndex((c) => c.body === "Here it is."));
});

// A chat run the test answers with boxes it ends itself, each kept open past the acknowledgement's delay, until the run ends.
async function slowRun(l: LoopWorld, chat: TaskId, attempts: number) {
  await until("the woken run", async () => (await l.q("select 1 from core.attempts where task_id = $1", [chat])).length >= attempts || undefined);
  const running = async () => (await l.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [chat])).length > 0;
  for (let n = 0; n < 3 && (await running()); n++) {
    const b = await box(l, chat);
    await Bun.sleep(600);
    await ends(l, b, { exit: "done", final: "Noted.", harnessSession: "t" });
    const latest = async () => String((await l.q("select id from core.sandboxes where task_id = $1 order by created_at desc limit 1", [chat]))[0]?.id);
    await until("the run ends or takes another turn", async () => !(await running()) || (await latest()) !== b.id || undefined);
  }
  await l.settled(chat, attempts);
}

test("a slow run woken only by the fleet posts no acknowledgement, even with the owner's authority: it owes the owner no answer", async () => {
  w = await loopWorld({ ackAfterMs: 300, manualBoxes: true });
  const l = w;
  const agent = await l.agent("aiden");
  const made = await l.tx((x) => startChat(x, agent, l.owner, "dig into last quarter"));
  if ("code" in made) throw new Error(made.why);
  const chat = made.task;
  const first = await box(l, chat);
  await until("the acknowledgement", async () => (await l.comments(chat)).some((c) => c.body === ACK) || undefined);
  await ends(l, first, { exit: "done", final: "Here it is.", harnessSession: "t" });
  await l.settled(chat, 1);
  // An event on the chat (external), then a blocker the chat waited on with the owner's authority closing (`unblocked`).
  await l.tx((x) => comment(x, chat, { body: "GitHub: the pull request merged.", by: { kind: "system" } }));
  await slowRun(l, chat, 2);
  const side = await l.tx((x) => createTask(x, { title: "side work", assignee: { user: l.ownerId }, by: l.owner, authority: "owner" }));
  await l.tx(async (x) => {
    const r = await block(x, chat, [side], { actor: { kind: "agent", agent, attempt: "a" } as never, authority: "owner" });
    if ("code" in r) throw new Error(r.why);
  });
  await l.tx((x) => close(x, side, "done", l.owner));
  await slowRun(l, chat, 3);
  expect((await l.comments(chat)).filter((c) => c.body === ACK)).toHaveLength(1);
});

test("a post from the owner's operator files no owner task, the owner's own message can", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  // Calendar is down (the owner's to reconnect); GitHub is connected, so it reports nothing the owner must fix.
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'calendar', 'conn', '{}', 'needs_connect'), ($1, 'github', 'conn', '{}', 'connected')", [w.ws]);
  const file = (id: string, args: object) => call(id, "core__task_create", { title: id, body: "x", ...args });
  w.replyAs(
    agent,
    { events: calls(file("omitted", {}), file("named", { assignee: "owner" }), file("down", { owner: { class: "access", connection: "calendar" } }), file("up", { owner: { class: "access", connection: "github" } }), file("bogus", { owner: { class: "access", connection: "nope" } })) },
    { events: answer("Noted.") },
    { events: calls(file("direct", {})) },
    { events: answer("Filed.") },
  );
  await w.tx((x) => comment(x, chat, { body: "Hold fleet work on X.", by: w!.owner, operator: true }));
  await w.settled(chat, 2);
  const out = w.calls(agent).map((c) => c.text);
  expect(out.filter((o) => o.startsWith("error: operator_post:"))).toHaveLength(2);
  // A typed owner call still files when live state backs it, and is refused when it does not.
  expect(out.filter((o) => o.startsWith("error: not_owner_only:"))).toHaveLength(1);
  expect(out.filter((o) => o.startsWith("error: unknown_connection:"))).toHaveLength(1);
  expect((await w.q("select title from core.tasks where parent_id = $1 and title not like 'check task%' order by title", [chat])).map((r) => r["title"])).toEqual(["down"]);
  await say(w, chat, "File that for me.");
  await w.settled(chat, 3);
  expect((await w.q("select title from core.tasks where parent_id = $1 and assignee_user_id = $2 order by title", [chat, w.ownerId])).map((r) => r["title"])).toEqual(["direct", "down"]);
});

test("deferred promise continues the same attempt", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  w.replyAs(agent, { events: answer("On it, I'll get back to you.") }, { events: answer("DEFERRED") }, { events: answer("Revenue was up 12%.") });
  await say(w, chat, "how did revenue do?");
  await w.settled(chat, 2);
  expect(await replies(w, chat)).toEqual(["Revenue was up 12%."]);
  const last = (await w.specs(agent)).at(-1);
  expect(last?.fresh).toBe(false);
  expect(last?.prompt).toContain("Answer now, or file the work with task_create");
  expect((await w.attempts(chat)).length).toBe(2);
});

test("a chat reply that tells the owner to run a command goes back to be reworded", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  w.replyAs(agent, { events: answer("Run `sudo bash ~/aidenhq/ops/vm/setup.sh` on the server.") }, { events: answer("The server needs its host setup repaired; the update stays pending.") });
  await say(w, chat, "why is the update stuck?");
  await w.settled(chat, 2);
  expect(await replies(w, chat)).toEqual(["The server needs its host setup repaired; the update stays pending."]);
  expect((await w.specs(agent)).at(-1)?.prompt).toContain("tells the reader to run a root or shell command");
});

test("destructive work from chat goes to a self-task", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "mail", "delete_all", { access: "destructive" });
  await w.tool(agent, "mail", "read");
  // The chat's own run is offered the read tool and not the destructive one; it files the work as a self-task.
  w.replyAs(agent, { events: calls(call("r1", "mail__read", {}), call("x1", "mail__delete_all", {}), call("c1", "core__task_create", { title: "delete the old mail", body: "Delete it.", assignee: { agent: "aiden" } })) }, { events: answer("Started on it.") });
  // The filed task's own run asks for the destructive write; the reviewer sends it to the owner, and it waits there.
  const escalate = JSON.stringify({ decision: "escalate", reason_code: "private_disclosure", reason: "the owner should see this", findings: [] });
  w.replyAs(agent, { events: calls(call("d1", "mail__delete_all", {})) }, { events: answer(escalate) }, { events: answer("Waiting on the owner.") });
  await say(w, chat, "delete all my old mail");
  await w.settled(chat, 2);
  const mine = w.calls(agent).filter((c) => c.box === w!.calls(agent)[0]?.box);
  expect(mine.find((c) => c.name === "mail__read")?.isError).toBe(false);
  expect(mine.find((c) => c.name === "mail__delete_all")?.text).toContain("unknown_tool");
  await childOf(w, chat, "delete the old mail");
  // The write is held for the owner on its own follow-up task, which waits there while the chat goes on.
  const held = await until("the write waits on the owner", async () => (await w?.q("select task_id from core.decisions where workspace_id = $1", [w.ws]))?.[0]?.task_id);
  await until("its task waits on the owner", async () => (await w?.q("select status from core.tasks where id = $1", [held]))?.[0]?.status === "waiting_owner" || undefined);
  expect(String(held)).not.toBe(chat);
  w.replyAs(agent, { events: answer("Still here.") });
  await say(w, chat, "anything else?");
  await w.settled(chat, 3);
  expect((await replies(w, chat)).at(-1)).toBe("Still here.");
});

test("a reviewed tool that takes only the owner's own request is made from the chat, and one sent to the owner leaves the chat free", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "office", "hire", { access: "destructive" });
  await w.q("update core.tools set needs_owner = true where connection = 'office' and tool = 'hire'");
  w.replyAs(agent, { events: calls(call("a1", "office__hire", {})) }, { events: answer(JSON.stringify({ decision: "escalate", reason_code: "private_disclosure", reason: "the owner should see this", findings: [] })) }, { events: answer("It waits for your OK.") });
  await say(w, chat, "make me a bot");
  await w.settled(chat, 2);
  expect(w.calls(agent).find((c) => c.name === "office__hire")?.text).not.toContain("unknown_tool");
  const held = await until("the write waits on the owner", async () => (await w?.q("select task_id from core.decisions where workspace_id = $1", [w.ws]))?.[0]?.task_id);
  expect(String(held)).not.toBe(chat);
  expect((await replies(w, chat)).at(-1)).toBe("It waits for your OK.");
});

test("stalled filed work is reported after 30 minutes, and chat messages never consume the check", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const b = await w.agent("b");
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "long research", body: "Research it.", assignee: { agent: "b" } })) }, { events: answer("Filed it.") });
  w.replyAs(b, { events: answer("NO_REPLY") });
  await say(w, chat, "research the market");
  await w.settled(chat, 2);
  // The child ended with nothing armed: its requester (this chat's agent) is told once, and answers it silently.
  w.replyAs(agent, { events: answer("NO_REPLY") });
  await until("the requester is told", async () => (await w?.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.unarmed'", [chat]))?.length === 1);
  await w.settled(chat, 3);
  const child = await childOf(w, chat, "long research");
  const check = await childOf(w, chat, `check task #${Number((await w.q("select number from core.tasks where id = $1", [child]))[0]?.number)}`);
  for (const [i, minutes] of [1, 10].entries()) {
    w.clock.offsetMs = minutes * 60_000;
    w.replyAs(agent, { events: answer(`answer ${i}`) });
    await say(w, chat, `message ${i}`);
    await w.settled(chat, 4 + i);
    await w.core.pass();
  }
  expect((await w.attempts(check)).length).toBe(0);
  w.clock.offsetMs = 31 * 60_000;
  w.replyAs(agent, { events: calls(call("k1", "core__report", { body: "Task long research is still open." }), call("k2", "core__task_close", { status: "done" })) }, { events: answer("NO_REPLY") });
  await w.core.pass();
  await w.settled(check);
  const notes = (await w.comments(chat)).filter((c) => c.kind === "notice" && c.body.includes("still open"));
  expect(notes.length).toBe(1);
  expect((await w.attempts(check)).length).toBe(1);
  // The check's close reaches the chat once as `child.done` (P5: every real close tells its requester): the sixth run, after the
  // unarmed report, two messages and the check.
  await w.settled(chat, 6);
  expect((await w.attempts(chat)).length).toBe(6);
}, 20_000);

test("a finished child's check posts nothing", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const b = await w.agent("b");
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "quick job", body: "Do it.", assignee: { agent: "b" } })) }, { events: answer("Filed it.") });
  w.replyAs(b, { events: calls(call("x", "core__task_close", { status: "done" })) }, { events: answer("Done.") });
  await say(w, chat, "do the quick job");
  await w.settled(chat, 2);
  const child = await childOf(w, chat, "quick job");
  await w.settled(child);
  // The child's own answer reaches the chat as `child.done`.
  w.replyAs(agent, { events: answer("The quick job is done.") });
  await w.settled(chat, 3);
  const before = w.bodies().length;
  w.clock.offsetMs = 31 * 60_000;
  await w.core.pass();
  const check = TaskId.parse((await w.q("select task_id from core.task_markers where marker = $1", [`check:${child}`]))[0]?.task_id);
  await w.settled(check);
  expect((await w.q("select status from core.tasks where id = $1", [check]))[0]?.status).toBe("done");
  expect((await w.comments(chat)).filter((c) => c.kind === "notice")).toEqual([]);
  // The check bought no model call.
  expect(w.bodies().length - before).toBe(0);
});

test("unknown delivery never parks chat and makes no confirm task", async () => {
  let vendor = 0;
  // The module can prove the write later, so its checks go on and no agent is asked to settle it yet.
  const executor: Executor = { execute: async () => (vendor++, { outcome: "unknown", why: "the connection dropped after the claim" }), status: async () => "unknown" };
  w = await loopWorld({ executor });
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "slack", "post", { access: "write" });
  w.replyAs(agent, { events: calls(call("s1", "slack__post", { q: "hello team" })) }, { events: answer("I sent it, but its delivery is unconfirmed.") });
  await say(w, chat, "post hello to the team");
  await w.settled(chat, 2);
  expect(textOf(w, "slack__post")).toStartWith("error: delivery_unknown:");
  w.replyAs(agent, { events: answer("Yes?") });
  await say(w, chat, "and now?");
  await w.settled(chat, 3);
  const write = (await w.q("select id, effect_key, wait_task, state from core.writes where workspace_id = $1", [w.ws]))[0];
  expect(write?.state).toBe("unknown");
  expect(write?.wait_task).toBeNull();
  expect(await w.q("select 1 from core.tasks where workspace_id = $1 and status = 'waiting_owner'", [w.ws])).toEqual([]);
  expect((await w.attempts(chat)).length).toBe(3);
  expect(vendor).toBe(1);
});

test("a held chat write the owner approves is sent by its self-task", async () => {
  let vendor = 0;
  const executor: Executor = { execute: async () => (vendor++, { outcome: "delivered", result: { ok: true } }) };
  w = await loopWorld({ executor, gate: async () => "escalate" });
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "slack", "post", { access: "write" });
  w.replyAs(agent, { events: calls(call("s1", "slack__post", { q: "hello" })) }, { events: answer("That post waits on your approval.") });
  await say(w, chat, "post hello");
  await w.settled(chat, 2);
  expect(textOf(w, "slack__post")).toStartWith("error: awaiting_owner:");
  expect(textOf(w, "slack__post")).toContain("slack.post; followed up on task");
  expect(vendor).toBe(0);
  const dec = (await w.q("select id, digest, task_id from core.decisions where workspace_id = $1", [w.ws]))[0];
  const self = TaskId.parse(dec?.task_id);
  w.replyAs(agent, { events: calls(call("r1", "core__report", { body: "Posted after your approval." }), call("r2", "core__task_close", { status: "done" })) }, { events: answer("NO_REPLY") });
  const user = w.ownerId;
  await w.tx((x) => w?.core.writes.decide(x.tx, x.ws, String(dec?.id), { digest: String(dec?.digest), decision: "approve", by: { user }, via: "board" }) ?? Promise.resolve(undefined));
  await w.settled(self);
  expect(vendor).toBe(1);
  const resumed = (await w.specs(agent)).find((x) => x.task === self);
  expect(resumed?.fullPrompt).toContain("The owner approved the held write");
  expect(resumed?.fullPrompt).toContain('"ok":true');
  expect((await w.comments(chat)).filter((c) => c.kind === "notice" && c.body.includes("Posted after")).length).toBe(1);
});

// Gap: a box run counts only the box's own work, so the owner-approved write the self-task sends first does not count as work
// and the Engineer's final words go back as a no-work run (codex-body.ts createCodexBody held-write resume / madeNoChange).
test("an engineer's self-task that sends the owner-approved write may report it without another call", async () => {
  const executor: Executor = { execute: async () => ({ outcome: "delivered", result: { ok: true } }) };
  w = await loopWorld({ executor, gate: async () => "escalate" });
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "code", "code_session");
  await w.tool(agent, "slack", "post", { access: "write" });
  w.replyAs(agent, { events: calls(call("s1", "slack__post", { q: "hello" })) }, { events: answer("That post waits on your approval.") });
  await say(w, chat, "post hello");
  await w.settled(chat, 2);
  const dec = (await w.q("select id, digest, task_id from core.decisions where workspace_id = $1", [w.ws]))[0];
  const self = TaskId.parse(dec?.task_id);
  w.replyAs(agent, { events: answer("Posted after your approval.") });
  const user = w.ownerId;
  await w.tx((x) => w?.core.writes.decide(x.tx, x.ws, String(dec?.id), { digest: String(dec?.digest), decision: "approve", by: { user }, via: "board" }) ?? Promise.resolve(undefined));
  await w.settled(self);
  const said = [...(await w.comments(self)), ...(await w.comments(chat))].map((c) => c.body);
  expect(said.some((b) => b.includes("Posted after your approval."))).toBe(true);
  expect(said.some((b) => b.includes("Stopped before finishing"))).toBe(false);
});

test("an owner-key comment as the newest owner input keeps the reply off the channel ", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const channel = { kind: "connector" as const, connection: "attesting", externalId: "owner", attestedOwner: true };
  const relayed = async () => (await w?.q("select body->>'text' as text from events.log where kind = 'notice.owner' and body->>'kind' = 'reply' and body->>'via' = 'attesting'")) ?? [];
  w.replyAs(agent, { events: answer("Seen.") }, { events: answer("Relayed.") });
  // The channel word is held; the owner's own comment follows and starts the run with both as its inputs.
  await w.tx((x) => comment(x, chat, { body: "Ping me when it is done.", by: channel, hold: true }));
  await say(w, chat, "Heads-up from the board.");
  await until("the reply", async () => ((await replies(w as LoopWorld, chat)).length === 1 ? true : undefined));
  expect(await relayed()).toEqual([]);
  // Control: the channel word as the newest owner input does relay.
  await w.tx((x) => comment(x, chat, { body: "And on Telegram?", by: channel }));
  await until("the relayed reply", async () => ((await relayed()).length === 1 ? true : undefined));
});

test("a run no word of the owner's started (their reminder) answers on the channel they last wrote from", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const channel = { kind: "connector" as const, connection: "attesting", externalId: "owner", attestedOwner: true };
  const relayed = async () => (await w?.q("select body->>'text' as text from events.log where kind = 'notice.owner' and body->>'kind' = 'reply' and body->>'via' = 'attesting'")) ?? [];
  const at = new Date(Date.now() + 3_600_000);
  w.replyAs(agent, { events: calls(call("c1", "core__remind_at", { at: at.toISOString(), note: "is it live?" })) }, { events: answer("I'll check in an hour.") });
  await w.tx((x) => comment(x, chat, { body: "Tell me when it is live.", by: channel }));
  await until("the first reply", async () => ((await relayed()).length === 1 ? true : undefined));
  w.replyAs(agent, { events: answer("It is live.") });
  w.clock.offsetMs = 3_601_000;
  await w.core.pass();
  await until("the reminder's reply on the channel", async () => ((await relayed()).some((r) => r.text === "It is live.") ? true : undefined));
});
