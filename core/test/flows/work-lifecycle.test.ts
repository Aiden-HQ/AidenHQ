import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { disposition } from "../../src/models/index.ts";
import { AttemptId, TaskId, type Actor, type AgentId } from "../../src/kinds/index.ts";
import { applyPending, assign, block, close, comment, reopen, createTask, enqueue, enqueueRoutineWork, stop, syncRoutineSubscription, Selector, wake, type AttemptBody, type AttemptCtx } from "../../src/work/index.ts";
import { episodeKey } from "../../src/work/unarmed-sql.ts";
import { external, world, type World } from "../fixture.ts";
import { until } from "../until.ts";

// The work lifecycle's invariants, each pinned by a flow: a stale wake starts nothing, failed input stays owed and is told once,
// a close delivers once per real close, a batch wakes once, a Stop stays stopped, module news merges only while unclaimed, and a
// routine's handoff leaves one standing task.

let w: World;
afterEach(async () => w?.close());
const latch = () => Promise.withResolvers<void>();
const Kind = z.object({ kind: z.string() });
const kinds = (a: AttemptCtx) => a.inputs.map((n) => Kind.safeParse(n.body).data?.kind ?? "?");
const inputsOf = async (agent: AgentId, task: TaskId) => (await w.q("select key, body, authority from core.inputs where agent_id = $1 and task_id = $2 order by revision", [agent, task])) as { key: string | null; body: Record<string, unknown> & { kind: string; child?: string }; authority: string }[];
const as = (agent: AgentId): Actor => ({ kind: "agent", agent, attempt: AttemptId.parse(randomUUID()) });
const status = async (task: TaskId) => String((await w.q("select status from core.tasks where id = $1", [task]))[0]?.status);

// A parent with a child task the parent's agent asked for (created_by the parent's agent, under the parent).
// `childBody` is installed before the kids exist: a kid's first run starts the moment it is created, so a body set after would race it.
async function family(o: { kids?: number; childBody?: AttemptBody } = {}) {
  const parent = await w.agent("parent");
  const child = await w.agent("child");
  if (o.childBody) w.bodies.set(child, o.childBody);
  const seen: string[][] = [];
  w.bodies.set(parent, async (ctx) => {
    seen.push(kinds(ctx));
    return {};
  });
  const ptask = await w.task(parent);
  await w.settled(ptask);
  const kids: TaskId[] = [];
  for (let i = 0; i < (o.kids ?? 1); i++) kids.push(await w.tx((x) => createTask(x, { title: `kid ${i}`, assignee: { agent: child }, parent: ptask, by: as(parent), authority: "owner" })));
  return { parent, child, ptask, kids, seen };
}

test("a note and a close from another run are one step: the closed task's agent starts no run", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b", true);
  w.bodies.set(a, async () => ({}));
  const task = await w.task(a);
  await w.settled(task);
  w.bodies.set(b, async (ctx) => {
    if (kinds(ctx).includes("assigned")) await ctx.close("close-it", task, "done", "Superseded by the newer one.");
    return {};
  });
  const settler = await w.task(b);
  await w.settled(settler);
  await w.core.pass();
  expect(await status(task)).toBe("done");
  expect(await w.attempts(task)).toHaveLength(1);
  expect(await w.events("attempt.refused")).toHaveLength(0);
  expect((await w.q("select kind, body from core.comments where task_id = $1 and body like 'Superseded%'", [task]))[0]).toMatchObject({ kind: "notice" });
});

test("a spawn its task closed before the claim leaves no attempt and no attempt event", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async () => ({}));
  const task = await w.task(a);
  await w.settled(task);
  // The comment spawns a run and the close retires it in the same transaction: whatever the engine does, nothing runs.
  await w.tx(async (x) => {
    await comment(x, task, { body: "one more thing", by: w.owner });
    await close(x, task, "done", w.owner);
  });
  await w.core.pass();
  await Bun.sleep(200);
  expect(await w.attempts(task)).toHaveLength(1);
  expect([(await w.events("attempt.refused")).length, (await w.events("attempt.started")).length]).toEqual([0, 1]);
  // Input for a task that is closed is not even recorded.
  await w.tx((x) => enqueue(x, { agent: a, task, input: { sender: w.owner, authority: "owner", body: { kind: "comment", body: "late" } } }));
  expect((await w.events("wake.dropped")).map((e) => e.body.why)).toEqual(["task_gone"]);
});

test("a close or a reassignment takes the task's timed wakes with it; a chat's stay", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  w.bodies.set(a, async () => ({}));
  const t1 = await w.task(a);
  const t2 = await w.task(a);
  await w.settled(t1);
  await w.settled(t2);
  const later = new Date(Date.now() + 3_600_000);
  for (const [task, key] of [[t1, "w1"], [t2, "w2"]] as const) await w.tx((x) => wake(x, { agent: a, task, due: later, note: "check", key, sender: w.owner, authority: "owner" }));
  await w.tx((x) => close(x, t1, "done", w.owner));
  await w.tx((x) => assign(x, t2, { to: { agent: b }, by: w.owner, authority: "owner" }));
  expect(await w.q("select key from core.wakes")).toEqual([]);
});

test("a child the Board closes wakes its requester once, with nothing it said; a reopen and a second close wake it again", async () => {
  w = await world();
  const f = await family();
  const [kid] = f.kids;
  if (!kid) throw new Error("no kid");
  await w.settled(kid);
  await w.tx((x) => close(x, kid, "cancelled", w.owner));
  // Closing a closed task again is no transition: nothing more is delivered.
  await w.tx((x) => close(x, kid, "done", w.owner));
  await w.settled(f.ptask, 2);
  const done = (await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind === "child.done");
  expect(done.map((i) => i.body)).toEqual([{ kind: "child.done", child: kid, number: expect.any(Number), status: "cancelled" }]);
  // It carries no more authority than the child was asked with.
  expect(done[0]?.authority).toBe("owner");
  await w.tx((x) => reopen(x, kid, { by: w.owner, authority: "owner" }));
  await w.settled(kid, 2);
  await w.tx((x) => close(x, kid, "done", w.owner));
  await w.settled(f.ptask, 3);
  expect((await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind === "child.done")).toHaveLength(2);
});

test("a child that closes silently still tells its requester, and a run closing its own child is not woken by it", async () => {
  w = await world();
  // The kids' runs hold until their ids are known, so which one closes silently never depends on timing.
  const known = latch();
  let silent: TaskId | undefined;
  let f: Awaited<ReturnType<typeof family>>;
  try {
    f = await family({
      kids: 2,
      childBody: async (ctx) => {
        await known.promise;
        return ctx.task === silent ? { close: "done" } : {};
      },
    });
    silent = f.kids[0];
  } finally {
    known.resolve();
  }
  const [, own] = f.kids;
  if (!silent || !own) throw new Error("no kids");
  await w.settled(silent);
  await w.settled(f.ptask, 2);
  expect((await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind === "child.done").map((i) => i.body.child)).toEqual([silent]);
  // The parent's own run closes its other child: it already knows.
  w.bodies.set(f.parent, async (ctx) => {
    if (kinds(ctx).includes("comment")) await ctx.close("close-own", own, "done");
    return {};
  });
  await w.tx((x) => comment(x, f.ptask, { body: "close the other one", by: w.owner }));
  await w.settled(f.ptask, 3);
  await w.core.pass();
  expect(await status(own)).toBe("done");
  expect((await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind === "child.done").map((i) => i.body.child)).toEqual([silent]);
  expect(await w.attempts(f.ptask)).toHaveLength(3);
});

test("a parent blocked on its child gets one run when the child closes: its result, no separate unblocked", async () => {
  w = await world();
  // The kid's first run does nothing; the finishing body replaces it between settled runs.
  const f = await family({ childBody: async () => ({}) });
  const [kid] = f.kids;
  if (!kid) throw new Error("no kid");
  await w.settled(kid);
  expect(await w.tx((x) => block(x, f.ptask, [kid], { actor: as(f.parent), authority: "owner" }))).toEqual({ ok: true });
  w.bodies.set(f.child, async () => ({ reply: "done it", close: "done" }));
  await w.tx((x) => comment(x, kid, { body: "finish it", by: w.owner }));
  await w.settled(kid, 2);
  await w.settled(f.ptask, 2);
  await w.core.pass();
  await Bun.sleep(200);
  expect(await w.attempts(f.ptask)).toHaveLength(2);
  expect(f.seen.at(-1)).toEqual(["child.done"]);
});

test("a parent blocked on a batch runs once, at the last close, with every result; concurrent last closes wake it once", async () => {
  w = await world();
  const f = await family({ kids: 3 });
  for (const k of f.kids) await w.settled(k);
  expect(await w.tx((x) => block(x, f.ptask, f.kids, { actor: as(f.parent), authority: "owner" }))).toEqual({ ok: true });
  const [k0, k1, k2] = f.kids;
  if (!k0 || !k1 || !k2) throw new Error("no kids");
  await w.tx((x) => close(x, k0, "done", w.owner));
  await w.core.pass();
  expect(await w.attempts(f.ptask)).toHaveLength(1);
  await Promise.all([k1, k2].map((k) => w.tx((x) => close(x, k, "done", w.owner))));
  await w.settled(f.ptask, 2);
  await w.core.pass();
  await Bun.sleep(200);
  expect(await w.attempts(f.ptask)).toHaveLength(2);
  expect(f.seen.at(-1)).toEqual(["child.done", "child.done", "child.done"]);
});

test("input owed when a run failed is kept: the next run reads both the failed range and the new input, and the requester hears once", async () => {
  w = await world({ attempts: 1 });
  const read: string[][] = [];
  let n = 0;
  const f = await family({
    childBody: async (ctx) => {
      read.push(kinds(ctx));
      n++;
      if (n <= 2) throw new Error("poison");
      return {};
    },
  });
  const [kid] = f.kids;
  if (!kid) throw new Error("no kid");
  await w.settled(kid);
  // Parked: nothing runs on its own, however often the scheduler passes or the kernel restarts its loops.
  for (let i = 0; i < 3; i++) await w.core.pass();
  expect(await w.attempts(kid)).toHaveLength(1);
  // New input runs the same item over the whole owed range; it fails again: still one report for the episode.
  await w.tx((x) => comment(x, kid, { body: "try again", by: w.owner }));
  await w.settled(kid, 2);
  await w.tx((x) => comment(x, kid, { body: "and once more", by: w.owner }));
  await w.settled(kid, 3);
  expect(read).toEqual([["assigned"], ["assigned", "comment"], ["assigned", "comment", "comment"]]);
  const item = String((await w.q("select work_item from core.attempts where task_id = $1 order by started_at", [kid]))[0]?.work_item);
  expect(new Set((await w.q("select work_item from core.attempts where task_id = $1", [kid])).map((r) => r.work_item))).toEqual(new Set([item]));
  const failed = (await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind === "child.failed");
  expect(failed.map((i) => i.key)).toEqual([episodeKey(item)]);
  expect((await w.pending(f.child, kid)).acked).toBe("3");
});

test("a run the machinery lost resumes the same item on a fresh execution, and its settled effect is not redone", async () => {
  w = await world();
  const a = await w.agent("a");
  const gens: number[] = [];
  const auths: string[] = [];
  w.bodies.set(a, async (ctx) => {
    gens.push(ctx.gen);
    auths.push(ctx.authority);
    // The write succeeds; its answer is lost with the run.
    await ctx.act("send", async () => {
      await w.mark("sent");
      return "ok";
    });
    if (ctx.gen === 0) return { unfinished: { why: "the computer was lost", cause: "interrupted" } };
    return { reply: "sent it" };
  });
  const task = await w.task(a);
  await w.settled(task);
  expect((await w.attempts(task))[0]).toMatchObject({ state: "failed" });
  // Nobody is told of an interruption; it waits out its backoff, then resumes.
  expect(await w.events("notice.owner")).toHaveLength(0);
  // Narrower input arrives meanwhile: the resumed execution runs under it, never back at the owner's authority.
  await w.tx((x) => comment(x, task, { body: "fyi", by: external }));
  w.clock.offsetMs += 61_000;
  await w.core.pass();
  await w.settled(task, 2);
  expect(gens).toEqual([0, 1]);
  expect(auths).toEqual(["owner", "external"]);
  expect(await w.marks("sent")).toBe(1);
  // The resumed run's own answer is posted (it is not taken for the lost run's).
  expect((await w.q("select body from core.comments where task_id = $1 and author->>'kind' = 'agent'", [task])).map((r) => r.body)).toEqual(["sent it"]);
});

test("a provider failure resumes when its outcome says so (transient, ambiguous) and parks with one report otherwise (model_unavailable)", async () => {
  w = await world({ attempts: 1 });
  const gens: number[] = [];
  const provider = (kind: Parameters<typeof disposition>[0]) => ({ unfinished: { why: `the model provider: ${kind}`, cause: "provider" as const, disposition: disposition(kind) } });
  let n = 0;
  // The kids' runs hold until their ids are known, so which one resumes never depends on timing.
  const known = latch();
  let resumes: TaskId | undefined;
  let f: Awaited<ReturnType<typeof family>>;
  try {
    f = await family({
      kids: 2,
      childBody: async (ctx) => {
        await known.promise;
        if (ctx.task === resumes) {
          gens.push(ctx.gen);
          return ctx.gen === 0 ? provider("transient") : { reply: "done after the blip" };
        }
        n++;
        return provider("model_unavailable");
      },
    });
    resumes = f.kids[0];
  } finally {
    known.resolve();
  }
  const parks = f.kids[1];
  if (!resumes || !parks) throw new Error("no kids");
  await w.settled(resumes);
  await w.settled(parks);
  // The transient one is told to nobody and runs again by itself after its backoff.
  expect(await w.events("notice.owner")).toHaveLength(0);
  w.clock.offsetMs += 61_000;
  await w.core.pass();
  await w.settled(resumes, 2);
  expect(gens).toEqual([0, 1]);
  // The one with no route parks: nothing runs on its own, and its requester hears once.
  for (let i = 0; i < 3; i++) await w.core.pass();
  expect(n).toBe(1);
  expect(await w.attempts(parks)).toHaveLength(1);
  const failed = (await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind === "child.failed");
  expect(failed).toHaveLength(1);
});

test("a Stop stays stopped: its run's input is acked, newer input runs once, and no result is delivered", async () => {
  w = await world();
  const hold = latch();
  const inside = latch();
  const read: string[][] = [];
  const f = await family({
    childBody: async (ctx) => {
      read.push(kinds(ctx));
      if (read.length === 1) {
        inside.resolve();
        await hold.promise;
      }
      return {};
    },
  });
  const [kid] = f.kids;
  if (!kid) throw new Error("no kid");
  await inside.promise;
  await w.tx((x) => comment(x, kid, { body: "and this", by: w.owner }));
  const run = String((await w.attempts(kid))[0]?.id);
  // A Stop naming another run stops nothing.
  expect(await w.tx((x) => stop(x, kid, w.owner, "stopped by the owner", ["not-this-run"]))).toBe(false);
  expect(await w.tx((x) => stop(x, kid, w.owner, "stopped by the owner", [run]))).toBe(true);
  hold.resolve();
  await w.settled(kid, 2);
  for (let i = 0; i < 3; i++) await w.core.pass();
  expect(read).toEqual([["assigned"], ["comment"]]);
  expect(await w.attempts(kid)).toHaveLength(2);
  expect(await status(kid)).toBe("open");
  expect((await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind.startsWith("child.") && i.body.kind !== "child.unarmed")).toEqual([]);
});

test("a module's same news merges while no run has claimed it; once claimed, new news runs again, and a replayed key stays a no-op", async () => {
  w = await world();
  const a = await w.agent("a");
  const hold = latch();
  const inside = latch();
  const read: number[] = [];
  w.bodies.set(a, async (ctx) => {
    if (kinds(ctx).includes("assigned")) return {};
    read.push(ctx.inputs.length);
    if (read.length === 1) {
      inside.resolve();
      await hold.promise;
    }
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  const news = (key: string, due = true) =>
    w.tx(async (x) => {
      await enqueue(x, { agent: a, task, key, merge: true, hold: !due, input: { sender: { kind: "system" }, authority: "external", body: { kind: "subscriber", module: "intake", position: key, body: { kind: "intake.judge" } } } });
    });
  await news("k1", false);
  await news("k2", false);
  await news("k2", false);
  await w.tx((x) => applyPending(x, { agent: a, task }, { kind: "due", now: new Date() }));
  await inside.promise;
  // Claimed: the same news is owed again for the next run.
  await news("k3");
  await news("k4");
  hold.resolve();
  await w.settled(task, 3);
  expect(read).toEqual([1, 1]);
  await news("k2");
  await news("k3");
  await w.core.pass();
  expect(await w.attempts(task)).toHaveLength(3);
});

test("a routine moved to another agent hands its standing task over: its owed input moves, the old task closes, one stays open", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const hold = latch();
  const inside = latch();
  w.bodies.set(a, async () => {
    inside.resolve();
    await hold.promise;
    return {};
  });
  const read: string[][] = [];
  w.bodies.set(b, async (ctx) => {
    read.push(ctx.inputs.flatMap((n) => {
      const got = z.object({ body: z.object({ n: z.number() }) }).safeParse(n.body);
      return got.success ? [got.data.body.n.toString()] : [];
    }));
    return {};
  });
  const sched = z.string().parse((await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, null, null, $4, 'intake', 'intake.work', false) returning id", [w.ws, a, JSON.stringify({ title: "Intake" }), new Date(8.64e15)]))[0]?.id);
  const sync = (agent: AgentId) => w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "intake.work", agent, filter: Selector.parse({ connection: "intake", kind: ["work"] }), schedule: sched }));
  await sync(a);
  const put = (key: string, agent: string, n: number) => w.tx((x) => enqueueRoutineWork(x, { agent, routine: "intake.work", key, module: "intake", body: { n } }));
  await put("i1", "a", 1);
  await inside.promise;
  await put("i2", "a", 2);
  const old = TaskId.parse((await w.q("select task_id from core.subscriptions where routine = 'intake.work'"))[0]?.task_id);
  await w.q("update core.schedules set agent_id = $1 where id = $2", [b, sched]);
  await sync(b);
  await w.core.pass();
  hold.resolve();
  const fresh = await until("the new standing task", async () => {
    const t = (await w.q("select task_id from core.subscriptions where routine = 'intake.work'"))[0]?.task_id;
    return t && t !== old ? TaskId.parse(t) : undefined;
  });
  await w.settled(fresh);
  expect(await status(old)).toBe("cancelled");
  expect(read).toEqual([["1", "2"]]);
  expect((await w.q("select id from core.tasks where created_by->>'kind' = 'schedule' and status in ('open', 'waiting_owner')")).map((r) => r.id)).toEqual([fresh]);
});

