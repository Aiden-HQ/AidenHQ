import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { dueClock } from "../../src/proc/index.ts";
import { AttemptId, type Actor, type AgentId, type TaskId } from "../../src/kinds/index.ts";
import { engineUpkeep } from "../../src/engine/index.ts";
import { recordNotice } from "../../src/events/index.ts";
import { assign, comment, createTask, fleetStatus, ONE_RUN, reopen, retry, startScheduler, stop, type AttemptCtx } from "../../src/work/index.ts";
import { external, world, type World } from "../fixture.ts";
import { until } from "../until.ts";

let w: World;
afterEach(async () => w?.close());
const latch = () => Promise.withResolvers<void>();
const Said = z.object({ kind: z.literal("comment"), body: z.string() });
const said = (a: AttemptCtx) => a.inputs.flatMap((n) => (Said.safeParse(n.body).success ? [Said.parse(n.body).body] : []));
const assigned = (a: AttemptCtx) => a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success);
const say = (task: TaskId, body: string, by: Actor = w.owner) => w.tx((x) => comment(x, task, { body, by }));
const status = async (task: TaskId) => (await w.q("select status from core.tasks where id = $1", [task]))[0].status;
const waiting = (task: TaskId) => until("the task waits on its owner", async () => (await status(task)) === "waiting_owner");
const DAY = 86_400_000;

test("wake → attempt → journaled steps", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async (ctx) => {
    await ctx.step("model", async () => "plan");
    await ctx.step("model", async () => "answer");
    await ctx.comment("reply", "done");
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  const [run] = await w.attempts(task);
  expect(run?.state).toBe("done");
  expect(await w.steps(run?.id)).toEqual(["admitted", "inputs", "model", "model#2", "comment:reply", "finish"]);
  expect((await w.pending(a, task)).acked).toBe("1");
  expect([(await w.events("attempt.started")).length, (await w.events("attempt.done")).length]).toEqual([1, 1]);
  // Wake to start is measured from the input the run answers.
  const [woke] = await w.q("select a.woke_at = (select max(at) from core.inputs where task_id = $1) as same, a.started_at >= a.woke_at as after from core.attempts a where a.id = $2", [task, run?.id]);
  expect(woke).toEqual({ same: true, after: true });
});

test("a one-run task ends with its run, unless something is armed to wake it or newer input is owed", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const file = (title: string, labels: string[]) => w.tx((x) => createTask(x, { title, body: "Judge it.", assignee: { agent: a }, by: w.owner, authority: "owner", labels }));
  // The run that waits on another agent's task (an open child) keeps its task; a plain run ends it.
  w.bodies.set(a, async (ctx) => {
    if (said(ctx).includes("more")) return {};
    const t = await status(ctx.task);
    if ((await w.q("select title from core.tasks where id = $1", [ctx.task]))[0].title === "armed" && t === "open") await w.tx((x) => createTask(x, { title: "child", body: "Help.", assignee: { agent: b }, parent: ctx.task, by: w.owner, authority: "owner" }));
    if ((await w.q("select title from core.tasks where id = $1", [ctx.task]))[0].title === "owed") await say(ctx.task, "more");
    return {};
  });
  w.bodies.set(b, async () => ({}));
  const once = await file("once", [ONE_RUN]);
  const armed = await file("armed", [ONE_RUN]);
  const owed = await file("owed", [ONE_RUN]);
  const plain = await file("plain", []);
  await Promise.all([w.settled(once), w.settled(armed), w.settled(plain)]);
  expect(await status(once)).toBe("done");
  expect(await status(armed)).toBe("open");
  expect(await status(plain)).toBe("open");
  // Input that came in during the run is the next run's: that run, ending with nothing owed, closes it.
  await w.settled(owed, 2);
  await until("the owed run's task closes", async () => (await status(owed)) === "done");
});

test("owner reply resumes the same attempt; nobody else's words do", async () => {
  w = await world();
  const a = await w.agent("a");
  const c = await w.agent("c");
  const replies: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    await ctx.step("pre", () => w.mark(`pre:${ctx.task}`));
    replies.push(await ctx.ask("q", "which one?"));
    return {};
  });
  const cases: [string, Actor | undefined][] = [
    ["plain", undefined],
    ["external first", external],
    ["inherited owner authority", { kind: "agent", agent: c, attempt: AttemptId.parse(randomUUID()) }],
    ["non-attesting connector", { kind: "connector", connection: "slack", externalId: "U9", attestedOwner: true }],
  ];
  for (const [name, intruder] of cases) {
    const task = await w.task(a, { title: name });
    await waiting(task);
    const before = (await w.pending(a, task)).revision;
    if (intruder) {
      await say(task, "not you", intruder);
      await Bun.sleep(150);
      // The input of a connector (or the owner's own comment elsewhere) is owed; an agent that did not ask for the task starts nothing.
      expect([name, await status(task), (await w.pending(a, task)).revision]).toEqual([name, "waiting_owner", String(BigInt(before) + (intruder.kind === "agent" ? 0n : 1n))]);
    }
    await say(task, `answer ${name}`);
    await w.settled(task, intruder && intruder.kind !== "agent" ? 2 : 1);
    const runs = await w.attempts(task);
    expect([name, runs[0]?.state, await w.marks(`pre:${task}`)]).toEqual([name, "done", 1]);
    if (!intruder || intruder.kind === "agent") expect((await w.pending(a, task)).revision).toBe(before);
  }
  const attesting = await w.task(a, { title: "attesting" });
  await waiting(attesting);
  await say(attesting, "answer attesting", { kind: "connector", connection: "attesting", externalId: "U1", attestedOwner: true });
  await w.settled(attesting);
  expect(replies.at(-1)).toEqual({ reply: "answer attesting" });
  expect(replies.slice(0, 4)).toEqual(cases.map(([n]) => ({ reply: `answer ${n}` })));
});

test("timed wake never runs early", async () => {
  w = await world();
  const a = await w.agent("a");
  let at = 0;
  let woke = 0;
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    at = await ctx.step("at", async () => Date.now() + 1000);
    await ctx.sleepUntil("nap", new Date(at));
    woke = await ctx.step("woke", async () => Date.now());
    return {};
  });
  const task = await w.task(a);
  await until("asleep", async () => at > 0);
  await w.core.pass();
  await say(task, "poke");
  await w.q("select pg_notify('core_wake', '')");
  await w.settled(task);
  expect(woke).toBeGreaterThanOrEqual(at);
  expect((await w.attempts(task))[0]?.state).toBe("done");
});

test("an unanswered question expires once, for every replay", async () => {
  w = await world({ replyExpiryMs: 1000 });
  const a = await w.agent("a");
  const got: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    got.push(await ctx.ask("q", "anyone?"));
    if (got.length === 1) throw new Error("fail once after the wait");
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  expect(got).toEqual(["expired", "expired"]);
  expect([await status(task), (await w.events("notice.owner")).length, (await w.attempts(task))[0]?.state]).toEqual(["open", 1, "done"]);
  const before = (await w.pending(a, task)).revision;
  await say(task, "late answer");
  await w.settled(task, 2);
  expect((await w.pending(a, task)).revision).toBe(String(BigInt(before) + 1n));
});

// A run's end clears only the task's wait on that run: one naming it, or (a Stop) a predecessor no live run can answer.
test("a run's end releases the wait it held and nothing else", async () => {
  w = await world();
  const a = await w.agent("a");
  const gate = latch();
  const waitOn = (run: string | undefined) => JSON.stringify({ kind: "decision", ...(run ? { run } : {}), wait: `o:decision:${randomUUID()}`, decision: randomUUID() });
  const park = (task: TaskId, run: string | undefined) => w.q("update core.tasks set status = 'waiting_owner', waiting_on = $2 where id = $1", [task, waitOn(run)]);
  const row = async (task: TaskId) => (await w.q("select status, waiting_on is null as clear, updated_at from core.tasks where id = $1", [task]))[0];
  w.bodies.set(a, async (ctx) => {
    if (said(ctx).includes("fail")) {
      await park(ctx.task, ctx.attempt);
      throw new Error("boom");
    }
    if (said(ctx).includes("hold")) await gate.promise;
    return {};
  });

  const failing = await w.task(a, { title: "fails while waiting" });
  await say(failing, "fail");
  await until("the failed run", async () => (await w.attempts(failing)).some((r) => r.state === "failed"));
  expect(await row(failing)).toMatchObject({ status: "open", clear: true });

  // A detached wait (no run) outlives a failed run, and the row is left untouched.
  const detached = await w.task(a, { title: "detached wait" });
  await w.settled(detached);
  await park(detached, undefined);
  let before: unknown;
  w.bodies.set(a, async (ctx) => {
    before = await row(ctx.task);
    throw new Error("boom");
  });
  await say(detached, "again");
  await until("the failed run", async () => (await w.attempts(detached)).some((r) => r.state === "failed"));
  expect(await row(detached)).toEqual(before);
  expect(before).toMatchObject({ status: "waiting_owner", clear: false });

  // A Stop also ends a wait an engine replacement left naming the stopped run's predecessor.
  w.bodies.set(a, async (ctx) => (said(ctx).includes("hold") ? await gate.promise : undefined, {}));
  const held = await w.task(a, { title: "held" });
  await w.settled(held);
  await say(held, "hold");
  await until("the held run", async () => (await w.attempts(held)).some((r) => r.state === "running"));
  await park(held, randomUUID());
  expect(await w.tx((x) => stop(x, held, w.owner))).toBe(true);
  expect(await row(held)).toMatchObject({ status: "open", clear: true });
  gate.resolve();
});

test("a retry starts with the authority a reply lowered", async () => {
  w = await world({ attempts: 1 });
  const r = await w.agent("r");
  const a = await w.agent("a");
  const seen: string[] = [];
  let failing = true;
  let child: TaskId | undefined;
  let needed = false;
  // The requester answers only from an attempt that external input lowered, so its reply carries external authority.
  w.bodies.set(r, async (ctx) => {
    child ??= await ctx.createTask("child", { title: "c", assignee: { agent: a } });
    needed ||= ctx.inputs.some((n) => z.object({ kind: z.literal("child.needs") }).safeParse(n.body).success);
    if (needed && ctx.authority === "external") await ctx.comment("answer", "answer", child);
    return {};
  });
  w.bodies.set(a, async (ctx) => {
    seen.push(ctx.authority);
    await ctx.ask("q", "?");
    if (failing) throw new Error("boom");
    return {};
  });
  const parent = await w.task(r);
  const kid = await until("the child task", async () => child);
  await waiting(kid);
  await w.settled(parent, 2);
  await say(parent, "from outside", external);
  await w.settled(kid);
  failing = false;
  await w.tx((x) => retry(x, a, kid, w.owner));
  w.clock.offsetMs += 61_000;
  await w.core.pass();
  await w.settled(kid, 2);
  expect([seen[0], seen.at(-1)]).toEqual(["owner", "external"]);
});

test("input during a suspension stays owed", async () => {
  w = await world();
  const a = await w.agent("a");
  const seen: string[][] = [];
  w.bodies.set(a, async (ctx) => {
    seen.push(said(ctx));
    if (assigned(ctx)) await ctx.ask("q", "?");
    return {};
  });
  const task = await w.task(a);
  await waiting(task);
  await say(task, "meanwhile", external);
  await Bun.sleep(150);
  expect((await w.attempts(task)).length).toBe(1);
  await say(task, "answer");
  await w.settled(task, 2);
  const runs = await w.attempts(task);
  expect([runs[0]?.handled, runs[1]?.handled]).toEqual(["1", "2"]);
  expect(seen.at(-1)).toEqual(["meanwhile"]);
});

test("failed attempt parks until new input or a Retry, which runs it at once", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async () => {
    throw new Error("boom");
  });
  const task = await w.task(a);
  await w.settled(task);
  const p = await w.pending(a, task);
  expect([p.live_run, p.acked, p.failed_rev, p.fails]).toEqual([null, "0", "1", 1]);
  for (let i = 0; i < 3; i++) await w.core.pass();
  expect((await w.attempts(task)).length).toBe(1);
  await w.tx((x) => retry(x, a, task, w.owner));
  await w.settled(task, 2);
  expect((await w.attempts(task))[1]?.spawn_key).toBe(`attempt:${a}:${task}:2`);

  await say(task, "try this instead");
  await w.settled(task, 3);
  expect((await w.attempts(task)).length).toBe(3);
});

test("input after the snapshot becomes the next item when the run fails", async () => {
  w = await world();
  const a = await w.agent("a");
  const hold = latch();
  const inside = latch();
  const seen: string[][] = [];
  w.bodies.set(a, async (ctx) => {
    seen.push(said(ctx));
    if (said(ctx).includes("late")) return {};
    inside.resolve();
    await hold.promise;
    throw new Error("boom");
  });
  const task = await w.task(a);
  await inside.promise;
  await say(task, "late");
  hold.resolve();
  await w.settled(task, 2);
  const runs = await w.attempts(task);
  expect(runs.map((r) => r.state)).toEqual(["failed", "done"]);
  expect(seen.at(-1)).toEqual(["late"]);
});

test("late input during a retry is the next item, never deduped", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  let failing = true;
  const hold = latch();
  let retrying = false;
  w.bodies.set(a, async (ctx) => {
    const title = said(ctx).at(-1);
    if (!title) return {};
    if (retrying) {
      retrying = false;
      await hold.promise;
    }
    await ctx.createTask("dispatch", { title, assignee: { agent: b } });
    if (failing) throw new Error("boom");
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  await say(task, "title-1");
  await w.settled(task, 2);
  retrying = true;
  await w.tx((x) => retry(x, a, task, w.owner));
  w.clock.offsetMs += 61_000;
  await w.core.pass();
  await until("the retry runs", async () => !retrying);
  await say(task, "title-2");
  failing = false;
  hold.resolve();
  await w.settled(task, 4);
  const titles = await w.q("select title from core.tasks where assignee_agent_id = $1 order by number", [b]);
  expect(titles.map((t) => t.title)).toEqual(["title-1", "title-2"]);
});

test("a replayed ask finds the stored answer", async () => {
  w = await world();
  const parent = await w.agent("parent");
  const child = await w.agent("child");
  let failing = true;
  w.bodies.set(parent, async (ctx) => {
    for (const n of ctx.inputs) {
      const needs = z.object({ kind: z.literal("child.needs"), child: z.string() }).safeParse(n.body);
      if (needs.success) await ctx.comment("answer", "repo-x", z.uuid().brand<"TaskId">().parse(needs.data.child));
      if (assigned(ctx)) await ctx.createTask("kid", { title: "kid", assignee: { agent: child } });
    }
    return {};
  });
  const got: unknown[] = [];
  w.bodies.set(child, async (ctx) => {
    got.push(await ctx.ask("q1", "which repo?"));
    if (failing) throw new Error("boom");
    return {};
  });
  const standing = await w.task(parent);
  const kid = await until("the kid task", async () => (await w.q("select id from core.tasks where parent_id = $1", [standing]))[0]?.id);
  await w.settled(kid);
  expect((await w.attempts(kid))[0]?.state).toBe("failed");
  failing = false;
  await w.tx((x) => retry(x, child, kid, w.owner));
  w.clock.offsetMs += 61_000;
  await w.core.pass();
  await w.settled(kid, 2);
  expect((await w.attempts(kid)).map((r) => r.state)).toEqual(["failed", "done"]);
  expect(got.at(-1)).toEqual({ reply: "repo-x" });
  expect((await w.q("select 1 from core.inputs where body->>'kind' = 'child.needs'")).length).toBe(1);
});

test("an ask is refused while a question notice waits on the owner", async () => {
  w = await world();
  const a = await w.agent("a");
  let answer: unknown;
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    await w.tx((x) => recordNotice(x.tx, x.ws, { source: "core", key: "pending-question", actor: { kind: "system" }, task: ctx.task, notice: { kind: "decision", text: "Which vendor?" } }));
    answer = await ctx.ask("q", "Which vendor?");
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  expect(answer).toEqual({ kind: "refused", code: "notify_limit", why: expect.stringContaining("A question is already waiting for the owner's answer on this task.") });
  expect((await w.q("select 1 from core.comments where task_id = $1", [task])).length).toBe(0);
});

test("a refused run is an authority decision: its agent still holds the task, and the owner is told nothing", async () => {
  w = await world();
  const a = await w.agent("a");
  const hold = latch();
  const inside = latch();
  w.bodies.set(a, async () => {
    inside.resolve();
    await hold.promise;
    return { reply: "outcome" };
  });
  const task = await w.task(a);
  await inside.promise;
  // The agent is turned off mid-run: its outcome is refused, and the task stays its own.
  await w.q("update core.agents set enabled = false where id = $1", [a]);
  hold.resolve();
  await w.settled(task);
  expect((await w.attempts(task))[0]).toMatchObject({ state: "refused", why: "agent_off" });
  expect((await w.events("notice.owner")).length).toBe(0);
  // Its input stays owed for when the agent is back.
  const p = await w.pending(a, task);
  expect(BigInt(p.revision) > BigInt(p.acked)).toBe(true);
});

test("reassignment immediately before finish refuses the outcome", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const hold = latch();
  const inside = latch();
  w.bodies.set(a, async () => {
    inside.resolve();
    await hold.promise;
    return { reply: "outcome" };
  });
  const task = await w.task(a);
  await inside.promise;
  await w.q("update core.tasks set assignee_agent_id = $2 where id = $1", [task, b]);
  hold.resolve();
  await w.settled(task);
  expect((await w.attempts(task))[0]?.why).toBe("stale_authority");
  // An attempt that lost its task failed nothing: the owner is told nothing.
  expect((await w.events("notice.owner")).length).toBe(0);
  expect([(await w.events("attempt.done")).length, (await w.q("select 1 from core.comments where body = 'outcome'")).length]).toEqual([0, 0]);
  expect((await w.pending(a, task)).acked).toBe("0");

  const hold2 = latch();
  const inside2 = latch();
  w.bodies.set(a, async () => {
    inside2.resolve();
    await hold2.promise;
    return {};
  });
  const task2 = await w.task(a);
  await inside2.promise;
  await w.tx((x) => assign(x, task2, { to: { agent: b }, by: w.owner, authority: "owner" }));
  hold2.resolve();
  await w.settled(task2, 2);
  const runs = await w.attempts(task2);
  expect(runs.map((r) => [r.agent_id, r.state])).toEqual([[a, "superseded"], [b, "done"]]);
  // The new agent acked the work it took over and its own assignment.
  expect((await w.pending(b, task2)).acked).toBe("2");
});

// Puts a finished engine task back in the queue, as a crash before its last checkpoint would.
async function reenter(run: string, drop: string) {
  await w.db.owner.tx(async (tx) => {
    await tx.query("delete from absurd.c_runs where task_id = $1 and checkpoint_name = $2", [run, drop]);
    await tx.query("update absurd.t_runs set state = 'pending', completed_payload = null where task_id = $1", [run]);
    await tx.query("update absurd.r_runs set state = 'pending', available_at = now(), claimed_by = null, claim_expires_at = null, completed_at = null where run_id = (select last_attempt_run from absurd.t_runs where task_id = $1)", [run]);
  });
  await w.q("select pg_notify('core_wake', '')");
  await until("re-entry completes", async () => (await w.q("select state from absurd.t_runs where task_id = $1", [run]))[0]?.state === "completed");
}

test("replay after a committed finish changes nothing; the guard never revives a terminal attempt", async () => {
  w = await world();
  const a = await w.agent("a");
  const hold = latch();
  const inside = latch();
  w.bodies.set(a, async (ctx) => {
    if (said(ctx).includes("second")) {
      inside.resolve();
      await hold.promise;
    } else if (!assigned(ctx)) throw new Error("boom");
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  await say(task, "second");
  await inside.promise;
  const [first] = await w.attempts(task);
  const live = (await w.pending(a, task)).live_run;
  const calls = w.calls.get(a);
  await reenter(first?.id, "finish");
  expect([(await w.attempts(task))[0]?.state, w.calls.get(a), (await w.pending(a, task)).live_run]).toEqual(["done", calls, live]);
  hold.resolve();
  await w.settled(task, 2);

  await say(task, "fail me");
  await w.settled(task, 3);
  const failed = (await w.attempts(task))[2];
  expect(failed?.state).toBe("failed");
  await reenter(failed?.id, "finish");
  expect((await w.attempts(task))[2]?.state).toBe("failed");
});

test("mid-run input stays owed", async () => {
  w = await world();
  const a = await w.agent("a");
  const hold = latch();
  const inside = latch();
  w.bodies.set(a, async (ctx) => {
    if (assigned(ctx)) {
      inside.resolve();
      await hold.promise;
    }
    return {};
  });
  const task = await w.task(a);
  await inside.promise;
  await say(task, "second");
  hold.resolve();
  await w.settled(task, 2);
  expect((await w.attempts(task)).map((r) => r.handled)).toEqual(["1", "2"]);
  expect((await w.pending(a, task)).acked).toBe("2");
});

test("an attempt reassigns only its own task or a task under it", async () => {
  w = await world({ attempts: 1 });
  const a = await w.agent("a");
  const b = await w.agent("b");
  const theirs = await w.task(b);
  await w.settled(theirs);
  w.bodies.set(a, async (ctx) => {
    await ctx.assign("grab", theirs, a);
    return {};
  });
  const mine = await w.task(a);
  await w.settled(mine);
  expect((await w.attempts(mine))[0]?.state).toBe("failed");
  expect((await w.q("select assignee_agent_id from core.tasks where id = $1", [theirs]))[0].assignee_agent_id).toBe(b);
});

test("reassigned before start never runs", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const viaAssign = await w.tx(async (x) => {
    const t = await createTask(x, { title: "t", assignee: { agent: a }, by: w.owner, authority: "owner" });
    await assign(x, t, { to: { agent: b }, by: w.owner, authority: "owner" });
    return t;
  });
  await w.settled(viaAssign);
  expect((await w.attempts(viaAssign)).map((r) => r.agent_id)).toEqual([b]);
  expect((await w.q("select t.state from absurd.t_runs t where t.params->>'key' = $1", [`attempt:${a}:${viaAssign}:1`]))[0]?.state).toBe("cancelled");

  const viaUpdate = await w.tx(async (x) => {
    const t = await createTask(x, { title: "t", assignee: { agent: a }, by: w.owner, authority: "owner" });
    await x.tx.query("update core.tasks set assignee_agent_id = $2 where id = $1", [t, b]);
    return t;
  });
  await w.settled(viaUpdate);
  expect((await w.attempts(viaUpdate)).map((r) => [r.agent_id, r.state, r.why])).toEqual([[a, "refused", "stale_authority"]]);
  expect(w.calls.get(a)).toBeUndefined();
  expect(await w.pending(b, viaUpdate)).toBeUndefined();
});

test("missed schedule slots fire once", async () => {
  w = await world();
  const a = await w.agent("a");
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{\"title\": \"daily\"}', '* * * * *', 'UTC', $3)", [w.ws, a, new Date(minute - 4 * 60_000)]);
  const deps = { engine: w.core.engine, now: () => new Date(), attests: () => false };
  const [one, two] = [startScheduler(w.core.store, deps), startScheduler(w.core.store, deps)];
  await Promise.all([one.pass(), two.pass()]);
  await one.pass();
  await Promise.all([one.close(), two.close()]);
  // The core's own scheduler races these two for the row and may still be committing the slots it took.
  await until("the slots to commit", async () => (await w.q("select 1 from core.schedules where last_slot is not null")).length === 1);
  // The schedulers run on the real clock, so a minute rolling over mid-test legitimately adds one more slot: expect every
  // minute from the first missed slot to the cursor, read in one statement so the cursor and the tasks are one snapshot.
  const [snap] = await w.q(
    `select s.id, s.last_slot,
       (select coalesce(array_agg(i.key order by i.key), '{}') from core.inputs i where i.key like 'schedule:%') as keys,
       (select count(*)::int from core.tasks t where t.title = 'daily') as tasks,
       (select count(*)::int from core.tasks t where t.title = 'daily' and t.schedule_id = s.id) as linked,
       (select count(*)::int from core.tasks t where t.title = 'daily' and $1 = any(t.labels)) as labelled
     from core.schedules s`,
    [ONE_RUN],
  );
  const last = new Date(snap.last_slot).getTime();
  // The cursor stops at the current real minute: a slot filed early would move it past.
  expect(last).toBeGreaterThanOrEqual(minute);
  expect(last).toBeLessThanOrEqual(Math.floor(Date.now() / 60_000) * 60_000);
  const slots = Array.from({ length: (last - (minute - 4 * 60_000)) / 60_000 + 1 }, (_, n) => new Date(minute - 4 * 60_000 + n * 60_000).toISOString());
  expect(snap.keys).toEqual(slots.map((slot) => `schedule:${snap.id}:${slot}`).sort());
  expect(snap.tasks).toBe(slots.length);
  expect(snap.linked).toBe(slots.length);
  expect(snap.labelled).toBe(slots.length);
});

test("a scheduled fire that ends done without closing closes its task, while one that files a child stays open", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  // A fire whose body files an open child has something armed on its task; a plain fire ends with nothing armed and closes.
  w.bodies.set(a, async (ctx) => {
    if ((await w.q("select title from core.tasks where id = $1", [ctx.task]))[0]?.title === "holds") {
      await w.tx((x) => createTask(x, { title: "child", body: "Help.", assignee: { agent: b }, parent: ctx.task, by: w.owner, authority: "owner" }));
    }
    return {};
  });
  w.bodies.set(b, async () => ({}));
  // An hour ahead, so the world's own scheduler (on the real clock) never sees these slots as due.
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 3_600_000);
  const add = (title: string) =>
    w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, $3, '* * * * *', 'UTC', $4)", [w!.ws, a, JSON.stringify({ title }), at]);
  await add("closes");
  await add("holds");
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => at, attests: () => false });
  try {
    // The schedule lane files in parallel with the due lane, and the agent runs one at a time: pass until both have run.
    await until(
      "both scheduled fires to finish",
      async () => {
        await s.pass();
        const [r] = await w.q("select count(*)::int as n from core.attempts a join core.tasks t on t.id = a.task_id where t.title in ('closes', 'holds') and a.state <> 'running'");
        return r.n === 2;
      },
      20_000,
    );
  } finally {
    await s.close();
  }
  const idOf = async (title: string) => {
    const row = (await w.q("select id, labels from core.tasks where title = $1", [title]))[0];
    return row as { id: TaskId; labels: string[] } | undefined;
  };
  const attemptOf = async (title: string) => (await w.q("select a.state from core.attempts a join core.tasks t on t.id = a.task_id where t.title = $1 order by a.started_at desc limit 1", [title]))[0]?.state;
  const closes = (await until("the closing fire's task", () => idOf("closes")))!.id;
  const holds = (await until("the holding fire's task", () => idOf("holds")))!.id;
  expect(await attemptOf("closes")).toBe("done");
  expect(await attemptOf("holds")).toBe("done");
  expect(await status(closes)).toBe("done");
  expect(await status(holds)).toBe("open");
  expect((await idOf("closes"))!.labels).toContain(ONE_RUN);
  expect((await idOf("holds"))!.labels).toContain(ONE_RUN);
  expect(await w.q("select 1 from core.tasks where title = 'child'")).toHaveLength(1);
});

test("a one-run task with a requester stays open when its run ends done, so its close cannot race a later wait", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  w.bodies.set(a, async () => ({}));
  w.bodies.set(b, async () => ({}));
  const parent = await w.task(b, { title: "asks" });
  const child = await w.tx((x) => createTask(x, { title: "child", assignee: { agent: a }, parent, by: w.owner, authority: "owner", labels: [ONE_RUN] }));
  await w.settled(child);
  expect(await status(child)).toBe("open");
  expect(await w.q("select 1 from core.effects where effect_key = $1", [`one-run-close:${child}`])).toHaveLength(0);
});

test("a module wait's system comment on a one-run task its run auto-closed reopens it, while an unrelated system comment does not", async () => {
  w = await world();
  const a = await w.agent("a");
  const gate = latch();
  let runs = 0;
  w.bodies.set(a, async () => {
    runs++;
    if (runs === 2) await gate.promise;
    return {};
  });
  const task = await w.tx((x) => createTask(x, { title: "fires", assignee: { agent: a }, by: w.owner, authority: "owner", labels: [ONE_RUN] }));
  await w.settled(task);
  expect(await status(task)).toBe("done");
  // Ship's merge note on a task that never armed a wait is not a wake: the task stays closed.
  await w.tx((x) => comment(x, task, { body: "the PR merged", by: { kind: "system" } }));
  expect(await status(task)).toBe("done");
  // A module's wait ending can land after the one-run close: it reopens the task and is owed as its next input.
  await w.tx((x) => comment(x, task, { body: "the waited-on PR merged", by: { kind: "system" }, wake: true }));
  expect(await status(task)).toBe("open");
  await until("the reopened run", async () => runs === 2);
  gate.resolve();
  await w.settled(task, 2);
});

test("an explicit reopen clears the one-run close marker, so the next finished run closes the task again", async () => {
  w = await world();
  const a = await w.agent("a");
  let runs = 0;
  w.bodies.set(a, async () => {
    runs++;
    return {};
  });
  const task = await w.tx((x) => createTask(x, { title: "reopened", assignee: { agent: a }, by: w.owner, authority: "owner", labels: [ONE_RUN] }));
  await w.settled(task);
  expect(await status(task)).toBe("done");
  expect(await w.q("select 1 from core.effects where effect_key = $1", [`one-run-close:${task}`])).toHaveLength(1);
  await w.tx((x) => reopen(x, task, { by: w.owner, authority: "owner" }));
  expect(await status(task)).toBe("open");
  expect(await w.q("select 1 from core.effects where effect_key = $1", [`one-run-close:${task}`])).toHaveLength(0);
  await w.settled(task, 2);
  expect(await status(task)).toBe("done");
  expect(await w.q("select 1 from core.effects where effect_key = $1", [`one-run-close:${task}`])).toHaveLength(1);
  expect(runs).toBe(2);
});

test("a wedged earlier step never holds a due routine: its lane files and starts it, and steps record their duration", async () => {
  w = await world();
  const a = await w.agent("a");
  // An hour on, so the world's own scheduler (on the real clock) never sees this slot as due.
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 3_600_000);
  const held = await w.task(a, { title: "held" });
  await w.settled(held);
  await w.q(
    `insert into core.wakes (workspace_id, key, agent_id, task_id, due_at, sender, authority, note, kind)
     values ($1, 'wedged', $2, $3, $4, $5, 'owner', 'a wake behind a held row', 'reminder')`,
    [w.ws, a, held, at, JSON.stringify(w.owner)],
  );
  const schedule = z.object({ id: z.string() }).parse(
    (
      await w.q(
        `insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key)
         values ($1, $2, '{"title": "due"}', '* * * * *', 'UTC', $3, 't', 't.due') returning id`,
        [w.ws, a, at],
      )
    )[0],
  );
  // The wakes step's task lock waits on this row, as it would on a lock an exit-137 run left behind.
  const lock = await w.db.owner.pool.connect();
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await lock.query("rollback").catch(() => undefined);
    lock.release();
  };
  await lock.query("begin");
  await lock.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for update", [w.ws, held]);
  const said: string[] = [];
  const record = (...args: unknown[]) => void said.push(args.map(String).join(" "));
  const info = spyOn(console, "info").mockImplementation(record);
  const warn = spyOn(console, "warn").mockImplementation(record);
  const stepRecords = () =>
    said.flatMap((line) => {
      try {
        const p = z.object({ msg: z.string(), step: z.string().optional(), ms: z.number().optional(), outcome: z.string().optional() }).safeParse(JSON.parse(line));
        return p.success && p.data.msg === "scheduler step" ? [p.data] : [];
      } catch {
        return [];
      }
    });
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => at, attests: () => false }, { clock: dueClock(w.core.store.pool, { tickMs: 100 }) });
  try {
    const run = await until(
      "the due routine's run",
      async () => {
        const [row] = await w.q(
          `select t.id from core.tasks t where t.title = 'due'
             and exists (select 1 from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id)`,
        );
        return row ? String(row.id) : undefined;
      },
      5_000,
    );
    expect(run).toBeDefined();
    // The schedule lane recorded its own duration while the lane ahead of it was still wedged on the row lock.
    const recorded = await until("the schedules step's duration", async () => stepRecords().find((r) => r.step === "schedules" && r.outcome === "ok"), 5_000);
    expect(recorded.ms).toEqual(expect.any(Number));
    // Release the earlier step; a further pass files nothing more.
    await release();
    await s.pass();
    expect(await w.q("select 1 from core.tasks where title = 'due'")).toHaveLength(1);
    expect(await w.q("select 1 from core.inputs where key like $1", [`schedule:${schedule.id}:%`])).toHaveLength(1);
  } finally {
    info.mockRestore();
    warn.mockRestore();
    await release();
    await s.close();
  }
});

test("slots a routine cannot file pass with one skip event per pass saying why, and fleet status lists the routine", async () => {
  w = await world();
  const a = await w.agent("a");
  const off = await w.agent("off");
  await w.q("update core.agents set enabled = false where id = $1", [off]);
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  const add = (agent: AgentId, key: string, needs: string[]) =>
    w!.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, needs) values ($1, $2, '{\"title\": \"held\"}', '* * * * *', 'UTC', $3, 'm', $4, $5)", [w!.ws, agent, new Date(minute - 2 * 60_000), key, needs]);
  await add(off, "m.disabled", []);
  await add(a, "m.unmet", ["zeta", "alpha"]);
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => new Date(minute), attests: () => false });
  await s.pass();
  await s.close();
  expect(await w.q("select 1 from core.tasks where title = 'held'")).toEqual([]);
  const skipped = (await w.events("schedule.skipped")).map((e) => z.object({ slots: z.number(), why: z.string(), slot: z.string() }).parse(e.body));
  expect(skipped.map((b) => [b.slots, b.why]).sort()).toEqual([[3, "its agent is disabled"], [3, "needs alpha, zeta connected"]]);
  expect(skipped.every((b) => b.slot === new Date(minute - 2 * 60_000).toISOString())).toBe(true);
  const status = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(minute)));
  expect(status.held_routines.items.map((r) => [r.routine, r.agent, r.why])).toEqual([
    ["m.disabled", "off", "its agent off is disabled"],
    ["m.unmet", "a", "needs alpha, zeta connected"],
  ]);
});

test("skip_if_active: an overlapping slot is skipped and recorded, a slot after the run ends files", async () => {
  w = await world();
  const a = await w.agent("a");
  const gate = latch();
  const entered = latch();
  w.bodies.set(a, async () => {
    entered.resolve();
    await gate.promise;
    return {};
  });
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  // A routine's cron lines are separate schedule rows (`#2`): a run from one line holds back the others.
  for (const [key, from] of [["t.daily", minute - 60_000], ["t.daily#2", minute]] as const) {
    await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, '{\"title\": \"daily\", \"concurrency\": \"skip_if_active\"}', '* * * * *', 'UTC', $3, 't', $4)", [w.ws, a, new Date(from), key]);
  }
  let at = new Date(minute);
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => at, attests: () => false });
  try {
    const titles = async () => (await w.q("select id from core.tasks where title = 'daily'")).map((r) => r.id as TaskId);
    const skipped = async () => (await w.events("schedule.skipped")).length;
    // A slot whose routine a delivery is working defers to the next pass: pass until the expected state is reached.
    const passUntil = (what: string, done: () => Promise<boolean>) =>
      until(what, async () => {
        await s.pass();
        return await done();
      });
    // Three slots were due: the first filed, the others found it running.
    await passUntil("the first slot files and the others skip", async () => (await titles()).length === 1 && (await skipped()) === 2);
    await entered.promise;
    at = new Date(minute + 60_000);
    await passUntil("the next slots skip", async () => (await skipped()) === 4);
    expect(await titles()).toHaveLength(1);
    const second = latch();
    w.bodies.set(a, async () => {
      await second.promise;
      return {};
    });
    gate.resolve();
    const [first] = await titles();
    await w.settled(first as TaskId);
    at = new Date(minute + 120_000);
    // Both lines are due again: one files, the other sees it running.
    await passUntil("one line files and the other skips", async () => (await titles()).length === 2 && (await skipped()) === 5);
    second.resolve();
  } finally {
    await s.close();
  }
});

test("skip_if_active: a routine's subscription standing task holds its cron slot, which files once that run ends", async () => {
  w = await world();
  const a = await w.agent("a");
  // The standing task's run holds the gate; a cron run (schedule_id set) ends at once.
  const entered = latch();
  const gate = latch();
  w.bodies.set(a, async (ctx) => {
    const [row] = await w.q("select schedule_id from core.tasks where id = $1", [ctx.task]);
    if (row?.schedule_id == null) {
      entered.resolve();
      await gate.promise;
    }
    return {};
  });
  // An hour on, so the world's own scheduler (on the real clock) never sees the slot as due.
  const minute = Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000;
  const schedule = z.object({ id: z.string() }).parse(
    (
      await w.q(
        `insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key)
         values ($1, $2, '{"title": "daily", "body": "events", "concurrency": "skip_if_active"}', '* * * * *', 'UTC', $3, 't', 't.daily') returning id`,
        [w.ws, a, new Date(minute)],
      )
    )[0],
  );
  // The routine's event subscription, held by a standing task of its own (no schedule_id), with no events of its own to read.
  const filter = JSON.stringify({ connection: "t.none", resource: "*" });
  const ws = w.ws;
  const standing = await w.tx(async (x) => {
    const id = await createTask(x, { title: "daily", body: "events", assignee: { agent: a }, by: { kind: "schedule", schedule: schedule.id, standing: true }, authority: "owner" });
    await x.tx.query(
      `insert into core.subscriptions (workspace_id, owner_kind, agent_id, routine, schedule_id, task_id, filter, position, kinds)
       values ($1, 'agent', $2, 't.daily', $3, $4, $5, (select coalesce(max(position), 0) from events.log where workspace_id = $1), '{t.none}')`,
      [ws, a, schedule.id, id, filter],
    );
    return id;
  });
  await entered.promise;
  let at = new Date(minute);
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => at, attests: () => false });
  try {
    const cronRuns = async () => (await w.q("select id from core.tasks where title = 'daily' and schedule_id is not null")).map((r) => r.id as TaskId);
    // A slot whose routine a delivery is working defers to the next pass: pass until the expected state is reached.
    const passUntil = (what: string, done: () => Promise<boolean>) =>
      until(what, async () => {
        await s.pass();
        return await done();
      });
    // The cron slot found the standing task live: it filed nothing and said why.
    await passUntil("the cron slot skips", async () => (await w.events("schedule.skipped")).length === 1);
    expect(await cronRuns()).toHaveLength(0);
    // Once the standing run ends and answers its input, the next slot files a run of its own.
    gate.resolve();
    // The run's finish transaction also answers its input; wait for the run to end, or the next slot can still see it live.
    await w.settled(standing);
    await until(
      "the standing run answers its input",
      async () => {
        const p = await w.pending(a, standing);
        return p !== undefined && BigInt(p.revision) === BigInt(p.acked);
      },
      5_000,
    );
    at = new Date(minute + 60_000);
    await passUntil("the next slot files a run", async () => (await cronRuns()).length === 1);
    expect(await w.events("schedule.skipped")).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("only_if open_work: a slot passes unrun, with its reason, until the agent has an open task of its own", async () => {
  w = await world();
  const a = await w.agent("a");
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, '{\"title\": \"check\", \"only_if\": \"open_work\"}', '* * * * *', 'UTC', $3, 't', 't.check')", [w.ws, a, new Date(minute - 60_000)]);
  let at = new Date(minute);
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => at, attests: () => false });
  await s.pass();
  expect(await w.q("select 1 from core.tasks where title = 'check'")).toHaveLength(0);
  expect((await w.events("schedule.skipped")).length).toBeGreaterThan(0);
  expect(JSON.stringify(await w.events("schedule.skipped"))).toContain("no open work");
  // An open task of the agent's own (here one its body leaves running) is open work: the next slot files.
  const gate = latch();
  w.bodies.set(a, async () => {
    await gate.promise;
    return {};
  });
  await w.task(a);
  const before = (await w.events("schedule.skipped")).length;
  w.bodies.set(a, async () => ({}));
  at = new Date(minute + 60_000);
  await s.pass();
  await s.close();
  expect(await w.q("select 1 from core.tasks where title = 'check'")).toHaveLength(1);
  expect((await w.events("schedule.skipped")).length).toBe(before);
  gate.resolve();
});

test("only_if tool: a slot files a run unless its check answered that nothing is due; a failing check files it", async () => {
  w = await world();
  const a = await w.agent("a");
  // An hour on: the world's own scheduler, on the real clock, never files this schedule's slots.
  const minute = Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000;
  const only = JSON.stringify({ title: "scan", only_if: { tool: "c.t", nonempty: ["files", "work"] } });
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, $3, '* * * * *', 'UTC', $4, 't', 't.scan')", [w.ws, a, only, new Date(minute - 60_000)]);
  let at = new Date(minute);
  let answer: boolean | Error = false;
  const asked: string[] = [];
  const s = startScheduler(w.core.store, {
    engine: w.core.engine,
    now: () => at,
    attests: () => false,
    due: async (_agent, check) => {
      asked.push(`${check.tool}:${check.nonempty.join(",")}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  await s.pass();
  expect(await w.q("select 1 from core.tasks where title = 'scan'")).toHaveLength(0);
  expect(JSON.stringify(await w.events("schedule.skipped"))).toContain("nothing to do");
  // The check is asked once for the pass, however many slots were owed.
  expect(asked).toEqual(["c.t:files,work"]);
  answer = new Error("drive is down");
  at = new Date(minute + 60_000);
  await s.pass();
  expect(await w.q("select 1 from core.tasks where title = 'scan'")).toHaveLength(1);
  await w.settled((await w.q("select id from core.tasks where title = 'scan'"))[0]?.id as TaskId);
  answer = false;
  at = new Date(minute + 120_000);
  await s.pass();
  expect(await w.q("select 1 from core.tasks where title = 'scan'")).toHaveLength(1);
  answer = true;
  at = new Date(minute + 180_000);
  await s.pass();
  await s.close();
  expect(await w.q("select 1 from core.tasks where title = 'scan'")).toHaveLength(2);
});

test("each only_if pre-check is bounded by what is left of the pass's shared window", async () => {
  w = await world();
  const a = await w.agent("a");
  const minute = Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000;
  let at = new Date(minute);
  const only = (title: string) => JSON.stringify({ title, only_if: { tool: "c.t", nonempty: ["work"] } });
  // Both rows are due for this one slot; their ids order the checks, so the first spends nearly the whole pass window.
  await w.q(
    `insert into core.schedules (id, workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values
       ($1, $3, $4, $5, '* * * * *', 'UTC', $6, 't', 't.first'),
       ($2, $3, $4, $7, '* * * * *', 'UTC', $6, 't', 't.second')`,
    ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", w.ws, a, only("first"), at, only("second")],
  );
  let checks = 0;
  const s = startScheduler(w.core.store, {
    engine: w.core.engine,
    now: () => at,
    attests: () => false,
    due: async () => {
      checks += 1;
      if (checks === 1) {
        // Leave about a second of the shared window for the second check, which then answers no faster than a slow vendor.
        at = new Date(at.getTime() + 59_000);
        return true;
      }
      return await new Promise<boolean>(() => undefined);
    },
  });
  try {
    const passing = s.pass();
    await until("the second routine's slot with the window nearly spent", async () => (await w.q("select 1 from core.tasks where title = 'second'")).length === 1, 3_000);
    await passing;
    expect(checks).toBe(2);
    expect(await w.q("select 1 from core.tasks where title = 'first'")).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("retention prunes metadata, never domain rows", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) throw new Error("open item stays");
    await ctx.createTask("dispatch", { title: "child", assignee: { agent: b } });
    await ctx.comment("note", "dispatched");
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  await say(task, "this one fails");
  await w.settled(task, 2);
  const items = await w.q("select id, state from core.work_items where task_id = $1 order by id", [task]);
  expect(items.map((i) => i.state).sort()).toEqual(["done", "open"]);
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => new Date(Date.now() + 63 * DAY), attests: () => false });
  await s.retention();
  await s.close();
  // An episode's claim (a report made) outlives its record.
  const left = await w.q("select work_item from core.effects where kind <> 'episode'");
  expect(left.every((e) => items.find((i) => i.id === e.work_item)?.state === "open")).toBe(true);
  expect(await w.q("select 1 from core.attempts where task_id = $1 and state = 'done'", [task])).toEqual([]);
  expect((await w.q("select title from core.tasks where title = 'child'")).length).toBe(1);
  expect((await w.q("select 1 from core.comments where body = 'dispatched'")).length).toBe(1);
});

test("queue upkeep preserves owed work", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async (ctx) => {
    if (assigned(ctx)) await ctx.ask("q", "?");
    return {};
  });
  const done = await w.task(a);
  await waiting(done);
  await say(done, "answer");
  await w.settled(done);
  const parked = await w.task(a);
  await waiting(parked);
  await w.db.owner.tx((tx) => tx.query("update absurd.r_runs set completed_at = now() - interval '15 days' where state = 'completed'"));
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => new Date(), attests: () => false });
  await s.retention();
  await s.retention();
  await s.close();
  expect((await w.q("select state from absurd.t_runs")).map((r) => r.state)).toEqual(["sleeping"]);
  await say(parked, "answer");
  await w.settled(parked);

  await w.db.owner.tx((tx) => tx.query("select absurd.create_queue('pfix', 'partitioned')"));
  await engineUpkeep(w.db.owner, w.db.owner);
  await w.db.owner.tx((tx) => tx.query("select absurd.spawn_task('pfix', 'noop', '{}'::jsonb, '{}'::jsonb)"));
  await engineUpkeep(w.db.owner, w.db.owner);
  expect((await w.db.owner.tx((tx) => tx.query("select count(*)::int as n from absurd.t_pfix"))).rows[0].n).toBe(1);
});

test("the kernel heartbeat writes a suspend mark for a host sleep and a boot mark only for a restart", async () => {
  // A held core, so its own scheduler doesn't race this test's heartbeat writes.
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  // Heartbeats a minute apart, driven by `beat()` inside a scheduler pass. Both clocks are scripted: the wall clock is the
  // test's own `at`, and the monotonic uptime is mocked so a sleep (wall moves, uptime does not) and a restart (uptime drops)
  // are exact. Nothing else runs here, so the mocked `Date` and `process.uptime` only affect this scheduler.
  // Anchor the scripted clock at the process's own start, so `boot` (computed once from it) is a real past instant.
  const base = Math.floor(Date.now() / 60_000) * 60_000 + 120_000;
  let at = new Date(base);
  const dateNow = spyOn(Date, "now").mockReturnValue(base);
  let uptimeS = 100;
  const uptime = spyOn(process, "uptime").mockImplementation(() => uptimeS);
  const clock = dueClock(w.core.store.pool, { tickMs: 3_600_000 });
  const sched = startScheduler(w.core.store, { engine: w.core.engine, now: () => at, attests: () => false }, { clock });
  const pass = async (ms: number) => {
    at = new Date(ms);
    dateNow.mockReturnValue(ms);
    await sched.pass();
  };
  const beatRow = async () => (await w.q("select at, boot, writers_at, uptime_ms, events, scheduler_at from core.kernel_heartbeat where workspace_id = $1", [w.ws]))[0];
  const marks = async () => ((await beatRow()).events as { kind: string }[]).map((e) => e.kind);
  const count = async (kind: string) => (await marks()).filter((k) => k === kind).length;
  // Boot marks written after a given instant (the row's first write already carries one for this process's start).
  const bootsAfter = async (t: Date) => ((await beatRow()).events as { kind: string; at: string }[]).filter((e) => e.kind === "boot" && new Date(e.at) > t).length;

  // The first pass here writes the row with this process's start as its first boot mark.
  uptimeS = 100;
  await pass(base + 120_000);
  const first = await beatRow();
  expect(await count("boot")).toBe(1);
  // `writers_at` is when writers opened, kept apart from the process boot backing the heartbeat's evidence.
  expect(new Date(first.writers_at).getTime()).toBe(base);
  expect(new Date(first.boot).getTime()).toBe(base - 100_000);

  // A host sleep: wall time jumps 20 minutes while the monotonic clock does not move. The process start (`boot`) does not
  // move, a suspend mark is written, and no boot mark is added (that would name a restart that did not happen).
  await pass(base + 20 * 60_000);
  const slept = await beatRow();
  expect(new Date(slept.boot).getTime()).toBe(new Date(first.boot).getTime());
  expect(new Date(slept.writers_at).getTime()).toBe(base);
  expect(await count("suspend")).toBe(1);
  expect(await bootsAfter(new Date(first.at))).toBe(0);
  // The suspend mark records how long the host slept so delivery lag can exclude it.
  const suspend = ((await beatRow()).events as { kind: string; ms?: number; prev_at?: string }[]).find((e) => e.kind === "suspend");
  expect(suspend?.ms).toBe(1_080_000);
  expect(new Date(suspend?.prev_at ?? 0).getTime()).toBe(new Date(first.at).getTime());

  // A restart: the process's own uptime goes back down (a new process), so a boot mark is added. The wall clock is only two
  // minutes on, so no second suspend fires.
  uptimeS = 5;
  await pass(base + 22 * 60_000);
  expect(Number((await beatRow()).uptime_ms)).toBe(5000);
  // The boot mark is the point: it is written when the process restarted (uptime dropped).
  expect(await bootsAfter(new Date(first.at))).toBeGreaterThanOrEqual(1);
  // The gap since the last beat before the restart is recorded on the boot mark: the host may have slept through it.
  const reboot = ((await beatRow()).events as { kind: string; at: string; ms?: number }[]).filter((e) => e.kind === "boot" && new Date(e.at) > new Date(first.at)).at(-1);
  expect(reboot?.ms).toBe(2 * 60_000);
  expect(await count("suspend")).toBe(1);
  await sched.close();
  // A quick restart whose new process has a higher uptime than the old one: the new writers' open is what names the
  // restart, so it still writes only a boot mark, never a bogus suspend.
  const restarted = base + 23 * 60_000;
  uptimeS = 10;
  at = new Date(restarted);
  dateNow.mockReturnValue(restarted);
  const sched2 = startScheduler(w.core.store, { engine: w.core.engine, now: () => at, attests: () => false }, { clock });
  await sched2.pass();
  expect(await bootsAfter(new Date(first.at))).toBeGreaterThanOrEqual(2);
  const quick = ((await beatRow()).events as { kind: string; at: string; ms?: number }[]).filter((e) => e.kind === "boot" && new Date(e.at) > new Date(first.at)).at(-1);
  expect(quick?.ms).toBe(60_000);
  expect(await count("suspend")).toBe(1);
  // A heartbeat delivery health writes refreshes `at` but leaves the scheduler's own beat (`scheduler_at`) alone.
  const healthAt = restarted + 70_000;
  at = new Date(healthAt);
  dateNow.mockReturnValue(healthAt);
  uptimeS = 80;
  await sched2.heartbeat();
  const health = await beatRow();
  expect(new Date(health.at).getTime()).toBe(healthAt);
  expect(new Date(health.scheduler_at).getTime()).toBe(restarted);
  // A scheduler beat right after still advances scheduler_at, even inside the heartbeat's one-minute write spacing.
  const beatAt = healthAt + 50_000;
  at = new Date(beatAt);
  dateNow.mockReturnValue(beatAt);
  uptimeS = 130;
  await sched2.pass();
  const beat = await beatRow();
  expect(new Date(beat.at).getTime()).toBe(beatAt);
  expect(new Date(beat.scheduler_at).getTime()).toBe(beatAt);
  expect(await count("suspend")).toBe(1);
  await sched2.close();
  uptime.mockRestore();
  dateNow.mockRestore();
}, 30_000);
