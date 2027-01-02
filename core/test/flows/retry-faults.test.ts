import { afterEach, expect, test } from "bun:test";
import { AttemptId, TaskId, WorkspaceId, type AgentId } from "../../src/kinds/index.ts";
import { chargeChild, releaseUnstarted } from "../../src/policy/index.ts";
import { assign, close, comment, createTask, enqueue, resumeRecovered, resumeWait, stop, type AttemptBody } from "../../src/work/index.ts";
import type { ProviderId } from "../../src/models/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { channelChat } from "../chat-fixture.ts";
import { world, type World, type WorldOpts } from "../fixture.ts";
import { box, ends, failsOn } from "../box-ends.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// A run that failed is retried by itself before anyone hears of it, and work its model provider parked runs again once the
// same provider works (work/retries.ts). A write that went out, or may have, stops both.

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});
const FAILED = "I couldn't finish that one. Send it again and I'll take another run at it.";
const start = async (o: WorldOpts = {}) => {
  const w = await world({ failedReply: async (tx, ref) => ((await tx.query("select 1 from core.tasks where id = $1 and chat_agent is not null", [ref.task])).rowCount ? FAILED : undefined), attests: () => true, ...o });
  worlds.push(w);
  return w;
};
type End = Awaited<ReturnType<AttemptBody>>;
const timedOut: End = { stopped: "**Timed out.**", unfinished: { why: "timed out", code: "timeout", cause: "failed" } };
// A fault a run meets in minutes, not hours.
const quick: End = { stopped: "**Stopped.**", unfinished: { why: "ended without a reply", code: "no_reply", cause: "failed" } };
// The scheduler's next pass once the backoff is over.
const later = async (w: World) => {
  w.clock.offsetMs += 3_700_000;
  await w.core.pass();
};
const said = async (w: World, task: TaskId) => (await w.q("select body from core.comments where task_id = $1 and author->>'kind' = 'agent' order by at, id", [task])).map((r) => String(r.body));
const notices = (w: World) => w.q("select body from events.log where kind = 'notice.owner'");
// Parked work is what "Needs you" lists as failed.
const parked = async (w: World, agent: AgentId, task: TaskId) => (await w.pending(agent, task))?.failed_rev !== null;

test("a run that times out once is retried by itself: the owner sees nothing, not even a failure message", async () => {
  const w = await start();
  const agent = await w.agent("a");
  const ends: End[] = [{ ...timedOut, record: "Blocked on the vendor." }, { reply: "Done." }];
  w.bodies.set(agent, async () => ends.shift() ?? {});
  const task = await w.task(agent);
  // The retry starts at once; what the first run's tools had noted is kept, without the failure.
  await w.settled(task, 2);
  expect((await w.attempts(task)).map((a) => a.state)).toEqual(["failed", "done"]);
  expect(await said(w, task)).toEqual(["Blocked on the vendor.", "Done."]);
  expect(await notices(w)).toEqual([]);
});

for (const code of ["tool_loop", "tools_failing", "no_reply", "harness_failed", "text_as_call", "no_call"] as const) {
  test(`a run that keeps ending ${code} is retried five times, at once and then after 1, 2, 4 and 8 minutes, and says so once`, async () => {
    const w = await start();
    const agent = await w.agent("a");
    w.bodies.set(agent, async () => ({ stopped: "**Stopped.**", unfinished: { why: "it stopped", code, cause: "failed" } }));
    const task = await w.task(agent);
    await w.settled(task, 2);
    for (const [i, minutes] of [1, 2, 4, 8].entries()) {
      const wait = (await w.q("select round(extract(epoch from p.due_at - a.ended_at) / 60)::int as minutes from core.pending p join core.attempts a on a.task_id = p.task_id where p.task_id = $1 order by a.started_at desc limit 1", [task]))[0]?.minutes;
      expect(wait).toBe(minutes);
      expect(await said(w, task)).toEqual([]);
      expect(await parked(w, agent, task)).toBe(false);
      await later(w);
      await w.settled(task, 3 + i);
    }
    await later(w);
    expect(await w.attempts(task)).toHaveLength(6);
    expect(await parked(w, agent, task)).toBe(true);
    expect(await said(w, task)).toEqual(["**Stopped.**"]);
    // Only the last is the work's failure: a transient fault is not five failing runs to whoever counts them.
    expect(await w.q("select count(*)::int as n from core.attempts where task_id = $1 and outcome->>'retried' is null", [task])).toEqual([{ n: 1 }]);
  });
}

for (const [first, then] of [["timeout", "timeout"], ["no_computer", "no_computer"], ["tool_loop", "timeout"]] as const) {
  test(`work that ends ${first} and then ${then} is retried once only: a slow end may have taken hours`, async () => {
    const w = await start();
    const agent = await w.agent("a");
    let run = 0;
    w.bodies.set(agent, async () => ({ stopped: "**Stopped.**", unfinished: { why: "it stopped", code: run++ ? then : first, cause: "failed" } }));
    const task = await w.task(agent);
    await w.settled(task, 2);
    await later(w);
    expect(await w.attempts(task)).toHaveLength(2);
    expect(await said(w, task)).toEqual(["**Stopped.**"]);
  });
}

for (const how of ["stopped", "handed to another agent", "closed"] as const) {
  test(`work waiting for its next retry that is ${how} is not retried`, async () => {
    const w = await start();
    const [agent, other] = [await w.agent("a"), await w.agent("b")];
    w.bodies.set(agent, async () => quick);
    w.bodies.set(other, async () => ({ reply: "Done." }));
    const task = await w.task(agent);
    await w.settled(task, 2);
    await w.tx(async (x) => {
      if (how === "stopped") await stop(x, task, w.owner, "stopped by the owner");
      else if (how === "closed") await close(x, task, "done", w.owner);
      else await assign(x, task, { to: { agent: other }, by: w.owner, authority: "owner" });
    });
    await later(w);
    await later(w);
    expect(await w.q("select count(*)::int as n from core.attempts where task_id = $1 and agent_id = $2", [task, agent])).toEqual([{ n: 2 }]);
    expect(await parked(w, agent, task)).toBe(false);
  });
}

for (const unfinished of [{ why: "couldn't start", code: "no_start", cause: "failed" }, { why: "a tool is gone", code: "tools_failing", cause: "failed", disposition: "park" }] as const)
test(`a failure another run would only repeat parks at once: ${unfinished.why}`, async () => {
  const w = await start();
  const agent = await w.agent("a");
  w.bodies.set(agent, async () => ({ stopped: "**Failed**", unfinished }));
  const task = await w.task(agent);
  await w.settled(task);
  expect(await parked(w, agent, task)).toBe(true);
  expect(await said(w, task)).toEqual(["**Failed**"]);
});

const sends: { title: string; answer: Awaited<ReturnType<Executor["execute"]>>; retried: boolean }[] = [
  { title: "delivered", answer: { outcome: "delivered", result: { id: "m1" } }, retried: false },
  { title: "whose delivery is unknown", answer: { outcome: "unknown", why: "no answer" }, retried: false },
  { title: "that failed, so nothing went out,", answer: { outcome: "failed", error: "nope" }, retried: true },
];
for (const s of sends) {
  test(`a write ${s.title} ${s.retried ? "leaves the retry" : "prevents the retry itself"}`, async () => {
    const calls: unknown[] = [];
    const w = await start({ executor: { execute: async (c) => (calls.push(c.args), s.answer), status: async () => "unknown" } });
    const agent = await w.agent("a");
    await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [w.ws]);
    await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
    w.bodies.set(agent, async (a) => {
      if (calls.length) return { reply: "Done." };
      await a.tool("send", { connection: "chat", tool: "send", args: { text: `hello ${calls.length}` } });
      return timedOut;
    });
    const task = await w.task(agent);
    await w.settled(task, s.retried ? 2 : 1);
    expect(await parked(w, agent, task)).toBe(!s.retried);
    expect(calls).toHaveLength(1);
    expect((await said(w, task)).includes("**Timed out.**")).toBe(!s.retried);
  });
}

test("a write the owner approved and the run then sent prevents the retry of the run that sent it", async () => {
  const w = await start({ executor: { execute: async () => ({ outcome: "delivered", result: {} }), status: async () => "unknown" }, review: async () => ({ decision: "escalate", reason: "ask" }) });
  const agent = await w.agent("a");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'destructive')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  w.bodies.set(agent, async (a) => {
    const made = a.inputs.map((n) => n.body as { kind?: string; write?: string }).find((b) => b.kind === "decision.made");
    if (!made) return void (await a.tool("send", { connection: "chat", tool: "send", args: { text: "hi" }, detachDecision: true })), {};
    await a.tool("resume", { resume: made.write as never });
    return timedOut;
  });
  const task = await w.task(agent);
  const d = await until("the decision", async () => (await w.q("select id, digest, task_id from core.decisions where state = 'pending'"))[0]);
  await w.settled(task);
  const holder = TaskId.parse(d.task_id);
  expect(holder).not.toBe(task);
  await w.tx((x) => w.core.writes.decide(x.tx, x.ws, String(d.id), { digest: String(d.digest), decision: "approve", by: { user: w.ownerId }, via: "board" }));
  await w.settled(holder);
  expect((await w.q("select state from core.writes"))[0]?.state).toBe("delivered");
  expect(await parked(w, agent, holder)).toBe(true);
});

test("a run settling a write whose delivery stayed unknown is not retried either", async () => {
  const w = await start({ executor: { execute: async () => ({ outcome: "unknown", why: "no answer" }), status: async () => "unknown" } });
  const agent = await w.agent("a");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  w.bodies.set(agent, async (a) => {
    if (a.inputs.some((n) => (n.body as { kind?: string }).kind === "write.unresolved")) return timedOut;
    await a.tool("send", { connection: "chat", tool: "send", args: { text: "hi" } });
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  const write = String((await w.q("select id from core.writes"))[0]?.id);
  await w.tx((x) => enqueue(x, { agent, task, key: `write-unresolved:${write}`, input: { sender: { kind: "system" }, authority: "external", body: { kind: "write.unresolved", write, connection: "chat", tool: "send" } } }));
  await w.settled(task, 2);
  expect(await parked(w, agent, task)).toBe(true);
});

for (const via of ["slack", "telegram_bot", "whatsapp"]) {
  test(`a chat that fails for good says so on ${via} as well as the Board, and only after its retry`, async () => {
    const w = await start({ attempts: 1 });
    const agent = await w.agent("aiden");
    w.bodies.set(agent, async () => ({}));
    const chat = await w.task(agent, { title: "chat" });
    await w.settled(chat);
    await channelChat(w.q, agent, chat);
    const relayed = async () => (await notices(w)).map((r) => r.body as { kind: string; via?: string; text: string }).map((b) => [b.kind, b.via, b.text]);
    const ask = (body: string) => w.tx((x) => comment(x, chat, { body, by: { kind: "connector", connection: via, externalId: "owner", attestedOwner: true } }));
    // The engine gives up on a run whose code keeps throwing.
    w.bodies.set(agent, async () => { throw new Error("boom"); });
    await ask("What changed?");
    await w.settled(chat, 2);
    expect(await relayed()).toEqual([["reply", via, FAILED]]);
    expect(await said(w, chat)).toEqual([FAILED]);
    // A fault with no words of its own: said only after its retry.
    w.bodies.set(agent, async () => ({ unfinished: { why: "timed out", code: "timeout", cause: "failed" } }));
    await ask("And now?");
    await w.settled(chat, 4);
    expect(await relayed()).toEqual([["reply", via, FAILED], ["reply", via, FAILED]]);
    expect(await said(w, chat)).toEqual([FAILED, FAILED]);
  });
}

for (const again of ["answers", "fails the same way"] as const) {
  test(`a person's message during the backoff starts the run at once: it ${again}`, async () => {
    const w = await start();
    const agent = await w.agent("a");
    const seen: unknown[][] = [];
    w.bodies.set(agent, async (a) => (seen.push(a.inputs.map((n) => n.body)), seen.length < 3 || again !== "answers" ? quick : { reply: "Done." }));
    const task = await w.task(agent);
    await w.settled(task, 2);
    // The clock never moves: only the message starts it.
    await w.core.pass();
    expect(await w.attempts(task)).toHaveLength(2);
    await w.tx((x) => comment(x, task, { body: "Use the staging copy.", by: w.owner }));
    await w.settled(task, 3);
    expect(seen[2]).toContainEqual(expect.objectContaining({ kind: "comment", body: "Use the staging copy." }));
    for (let n = 4; again !== "answers" && n <= 8; n++) {
      // The message earned its own five tries, all unsaid.
      expect(await said(w, task)).toEqual([]);
      await later(w);
      await w.settled(task, n);
    }
    await later(w);
    expect(await said(w, task)).toEqual([again === "answers" ? "Done." : "**Stopped.**"]);
    expect(await w.attempts(task)).toHaveLength(again === "answers" ? 3 : 8);
    expect(await parked(w, agent, task)).toBe(again !== "answers");
  });
}

test("a message that came while the run was failing starts its retry at once; a reminder due later does not", async () => {
  const w = await start();
  const agent = await w.agent("a");
  let on: TaskId | undefined;
  let write: (task: TaskId) => Promise<unknown> = async () => undefined;
  let runs = 0;
  w.bodies.set(agent, async (a) => {
    if (a.task !== on) return {};
    // The first retry starts at once whatever came: the second run is the one that waits.
    if (++runs > 2) return { reply: "Done." };
    if (runs === 2) await write(a.task);
    return quick;
  });
  const go = async (fn: typeof write) => {
    runs = 0;
    write = fn;
    const task = await w.task(agent);
    on = task;
    // The task's own run may have begun before it was named here: the owner's word starts the one that counts.
    await w.settled(task);
    if (!runs) await w.tx((x) => comment(x, task, { body: "Go.", by: w.owner }));
    await until("the failed run", async () => (await w.attempts(task)).filter((r) => r.state === "failed").length === 2);
    return task;
  };
  const said1 = await go((task) => w.tx((x) => comment(x, task, { body: "One more thing.", by: w.owner })));
  await until("the answer", async () => (await said(w, said1)).includes("Done."));
  const held = await go((task) => w.tx((x) => enqueue(x, { agent, task, due: new Date(Date.now() + 3 * 3_600_000), key: "later", input: { sender: { kind: "system" }, authority: "external", body: { kind: "reminder" } } })));
  await w.core.pass();
  expect((await w.attempts(held)).at(-1)?.state).toBe("failed");
  await later(w);
  await until("the retry", async () => (await said(w, held)).includes("Done."));
});

test("a run that asked to close its task and then timed out is retried when later input keeps the task open", async () => {
  const w = await start();
  const agent = await w.agent("a");
  let runs = 0;
  w.bodies.set(agent, async (a) => {
    if (runs++) return { reply: "Done." };
    await w.tx((x) => enqueue(x, { agent, task: a.task, due: new Date(Date.now() + 3 * 3_600_000), key: "later", input: { sender: { kind: "system" }, authority: "external", body: { kind: "reminder" } } }));
    return { close: "done", reply: "Closed: merged.", unfinished: { why: "timed out", code: "timeout", cause: "failed" } };
  });
  const task = await w.task(agent);
  await w.settled(task, 2);
  expect(await said(w, task)).toEqual(["Done."]);
});

test("a kernel restart between a failure and its retry neither loses nor repeats a count", async () => {
  const w = await start();
  const agent = await w.agent("a");
  w.bodies.set(agent, async () => quick);
  const task = await w.task(agent);
  await w.settled(task, 2);
  await w.stop();
  worlds.pop();
  const again = await start({ restart: { db: w.db, ws: w.ws, ownerId: w.ownerId } });
  again.bodies.set(agent, async () => quick);
  for (let n = 3; n <= 6; n++) {
    await later(again);
    await again.settled(task, n);
  }
  await later(again);
  expect(await again.attempts(task)).toHaveLength(6);
  expect(await parked(again, agent, task)).toBe(true);
});

// ---- The model provider: boxes ended by hand, each on the provider in use when it was launched.

async function providerWorld() {
  const at: { provider: ProviderId } = { provider: "openrouter" };
  const l = await loopWorld({ manualBoxes: true, provider: () => at.provider });
  worlds.push(l);
  return { l, at };
}
const goodRun = async (l: LoopWorld, agent: AgentId) => {
  const t = await l.task(agent, { title: "Another task" });
  await ends(l, await box(l, t, 1), { exit: "done", final: "Fine.", harnessSession: "g" });
  await l.settled(t);
};
const recover = (l: LoopWorld) => resumeRecovered(l.core.store, { engine: l.core.engine, now: () => new Date(), attests: () => false });

for (const [title, state] of [
  ["out of credit", { calls: 1, provider: { kind: "quota", message: "no credit" } }],
  // The owner replaces the key: the same provider answers again, on another key.
  ["with a refused key", { calls: 1, paused: { kind: "auth", message: "invalid key" } }],
] as const) {
  test(`work parked ${title} resumes once a run on the same provider succeeds, and not again if it fails again`, async () => {
    const { l, at } = await providerWorld();
    const [agent, other] = [await l.agent("a"), await l.agent("b")];
    const task = await l.task(agent);
    const fails = async (n: number) => {
      await ends(l, await box(l, task, n), { exit: "harness_failed", final: "", harnessSession: null }, state);
      await l.settled(task, n);
      expect(await parked(l, agent, task)).toBe(true);
    };
    await fails(1);
    expect(await recover(l)).toBe(0);
    // Another provider working says nothing about this one.
    at.provider = "chatgpt";
    await goodRun(l, other);
    expect(await recover(l)).toBe(0);
    at.provider = "openrouter";
    await goodRun(l, other);
    expect(await recover(l)).toBe(1);
    await fails(2);
    await goodRun(l, other);
    expect(await recover(l)).toBe(0);
    expect(await parked(l, agent, task)).toBe(true);
  }, 40_000);
}

test("a bad request is not the provider being down; a chat waiting on its provider is answered once it works, but not a day later", async () => {
  const { l } = await providerWorld();
  const [agent, other] = [await l.agent("a"), await l.agent("b")];
  const bad = await l.task(agent);
  await failsOn(l, bad, 1, "request");
  const chat = await l.task(agent, { title: "chat" });
  await channelChat(l.q, agent, chat);
  await failsOn(l, chat, 1, "auth");
  await goodRun(l, other);
  await l.q("update core.attempts set ended_at = ended_at - interval '25 hours' where task_id = $1", [chat]);
  expect(await recover(l)).toBe(0);
  await l.q("update core.attempts set ended_at = ended_at + interval '25 hours' where task_id = $1", [chat]);
  expect(await recover(l)).toBe(1);
  await box(l, chat, 2);
  expect(await parked(l, agent, bad)).toBe(true);
}, 40_000);

test("the Fleet Steward's parked settle task resumes the same way", async () => {
  const { l } = await providerWorld();
  const [steward, other] = [await l.agent("steward", true), await l.agent("b")];
  const task = await l.tx((x) => createTask(x, { title: "A delegated task failed", body: "Settle it.", assignee: { agent: steward }, by: { kind: "system" }, authority: "external", effect: { key: "settle:x:failed:y", item: "y" } }));
  await failsOn(l, task, 1, "auth");
  expect(await parked(l, steward, task)).toBe(true);
  await goodRun(l, other);
  expect(await recover(l)).toBe(1);
  await ends(l, await box(l, task, 2), { exit: "done", final: "Settled.", harnessSession: "s" });
  await l.settled(task, 2);
  expect((await l.attempts(task)).at(-1)?.state).toBe("done");
}, 40_000);

test("work whose computer could not reach the server goes on by itself once another run got through", async () => {
  const { l } = await providerWorld();
  const [agent, other] = [await l.agent("a"), await l.agent("b")];
  const task = await l.task(agent);
  await ends(l, await box(l, task, 1), { exit: "harness_failed", final: "", why: "could not connect", unreachable: true, harnessSession: null }, { calls: 0 });
  await l.settled(task);
  expect(await recover(l)).toBe(0);
  await goodRun(l, other);
  expect(await recover(l)).toBe(1);
}, 40_000);

test("a stall after the person's new message is that message's first: it resumes unsaid", async () => {
  const { l } = await providerWorld();
  const agent = await l.agent("a");
  const task = await l.task(agent);
  const stall = async (n: number) => {
    const b = await box(l, task, n);
    await l.q("update core.sandboxes set stop_reason = 'progress' where id = $1", [b.id]);
    await ends(l, b, { exit: "stopped", final: "", harnessSession: "t" }, { calls: 1, stalled: "no progress for 35 min" });
    await l.settled(task, n);
    return parked(l, agent, task);
  };
  const again = async () => {
    await l.q("update core.pending set due_at = now() where task_id = $1", [task]);
    await l.core.pass();
  };
  expect(await stall(1)).toBe(false);
  await again();
  expect(await stall(2)).toBe(true);
  await l.tx((x) => comment(x, task, { body: "Try the other branch.", by: l.owner }));
  expect(await stall(3)).toBe(false);
  await again();
  expect(await stall(4)).toBe(true);
}, 40_000);

test("a stall none of whose calls reached the provider does not count toward giving up on the second one", async () => {
  const { l } = await providerWorld();
  const agent = await l.agent("a");
  const task = await l.task(agent);
  const limits = { dayUsd: 100, monthUsd: 1000 };
  // As the gateway records a call to an upstream it could not connect to, which it keeps trying until the box is stopped.
  const stall = async (n: number, reached: boolean) => {
    const b = await box(l, task, n);
    const c = await chargeChild(l.core.store, { ws: WorkspaceId.parse(l.ws), id: b.envelope }, 0.01, "m", limits);
    if ("kind" in c) throw new Error(c.why);
    await l.tx((x) => releaseUnstarted(x.tx, { ws: x.ws, id: c.id, child: true }, reached ? { outcome: "transient", httpStatus: 503 } : { outcome: "transient" }));
    await l.q("update core.sandboxes set stop_reason = 'progress' where id = $1", [b.id]);
    await ends(l, b, { exit: "stopped", final: "", harnessSession: "t" }, { calls: 0, stalled: "no progress for 35 min" });
    await l.settled(task, n);
    const p = await parked(l, agent, task);
    await l.q("update core.pending set due_at = now() where task_id = $1", [task]);
    await l.core.pass();
    return p;
  };
  expect([await stall(1, false), await stall(2, false), await stall(3, true), await stall(4, false), await stall(5, true)]).toEqual([false, false, false, false, true]);
}, 40_000);
