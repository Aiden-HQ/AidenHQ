import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { disposition } from "../../src/models/index.ts";
import { AgentId, AttemptId, TaskId, type Actor } from "../../src/kinds/index.ts";
import { NEVER_RUNS } from "../../src/schedule/index.ts";
import { assign, block, close, comment, reopen, createTask, enqueue, merge, resumeWait, stop, tellRequester, unblock, type AttemptBody, type AttemptCtx } from "../../src/work/index.ts";
import { recordPolicy } from "../../src/policy/index.ts";
import { external, world, type World } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { answer, loopWorld } from "../loop-world.ts";

// The work lifecycle's invariants, each pinned by a flow: a stale wake starts nothing, failed input stays owed and is
// told once, a close delivers once per real close, a batch wakes once, a Stop stays stopped, module news merges only while unclaimed,
// a routine's handoff leaves one standing task, and a sandbox wait resumes only on its own exit.

let w: World;
type Opts = Parameters<typeof world>[0];
const shared = sharedWorld<World, [Opts?]>(
  (o?: Opts) => world(o),
  async (x) => {
    x.clock.offsetMs = 0;
  },
  { key: (o) => String(o?.attempts ?? "") },
);

test("words resume a wait only from whoever it waits on: an outsider's never does, the owner's answers a reply wait, and an ordinary owner comment leaves a decision wait", async () => {
  w = await shared();
  const a = await w.agent("a");
  const task = await w.task(a);
  await w.settled(task);
  const waitOn = (on: object) => w.q("update core.tasks set status = 'waiting_owner', waiting_on = $2 where id = $1", [task, JSON.stringify(on)]);
  const status = async () => (await w.q("select status from core.tasks where id = $1", [task]))[0]?.status;
  await waitOn({ kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "owner" } });
  await w.tx((x) => comment(x, task, { body: "from outside", by: external }));
  expect(await w.q("select 1 from core.wait_results where wait = 'o:reply:q'")).toEqual([]);
  expect(await status()).toBe("waiting_owner");
  await w.tx((x) => comment(x, task, { body: "the answer", by: w.owner }));
  expect(await w.q("select payload from core.wait_results where wait = 'o:reply:q'")).toEqual([{ payload: expect.objectContaining({ body: "the answer", authority: "owner" }) }]);
  await waitOn({ kind: "decision", run: "r1", wait: "o:decision:d", decision: "d" });
  await w.tx((x) => comment(x, task, { body: "a word, not the decision", by: w.owner }));
  expect(await w.q("select 1 from core.wait_results where wait = 'o:decision:d'")).toEqual([]);
});

test("comment, its pending row and its event commit together", async () => {
  w = await shared();
  const a = await w.agent("a");
  const task = await w.task(a);
  await w.settled(task);
  const before = [(await w.pending(a, task)).revision, (await w.events("comment.added")).length];
  await w
    .tx(async (x) => {
      await comment(x, task, { body: "rolled back", by: w.owner });
      throw new Error("rollback");
    })
    .catch(() => undefined);
  expect([(await w.pending(a, task)).revision, (await w.events("comment.added")).length]).toEqual(before);
  expect(await w.q("select 1 from core.comments where body = 'rolled back'")).toEqual([]);
});

test("a returning assignee processes fresh input", async () => {
  w = await shared();
  const [a, b] = [await w.agent("a"), await w.agent("b")];
  // Both first runs do nothing; the recording body replaces a's between settled runs.
  w.bodies.set(a, async () => ({}));
  w.bodies.set(b, async () => ({}));
  const task = await w.task(a);
  await w.settled(task);
  await w.tx((x) => assign(x, task, { to: { agent: b }, by: w.owner, authority: "owner" }));
  await w.settled(task, 2);
  await w.tx((x) => assign(x, task, { to: { agent: a }, by: w.owner, authority: "owner" }));
  await w.settled(task, 3);
  const seen: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    seen.push(...ctx.inputs.map((n) => n.body));
    return {};
  });
  await w.tx((x) => comment(x, task, { body: "fresh", by: w.owner }));
  await w.settled(task, 4);
  const runs = await w.attempts(task);
  expect(runs.at(-1)?.spawn_key).toBe(`attempt:${a}:${task}:3`);
  expect(seen).toEqual([{ kind: "comment", body: "fresh" }]);
  expect(runs.every((r) => r.state === "done")).toBe(true);
});

const latch = () => Promise.withResolvers<void>();
const Kind = z.object({ kind: z.string() });
const kinds = (a: AttemptCtx) => a.inputs.map((n) => Kind.safeParse(n.body).data?.kind ?? "?");
const inputsOf = async (agent: AgentId, task: TaskId) => (await w.q("select key, body, authority from core.inputs where agent_id = $1 and task_id = $2 order by revision", [agent, task])) as { key: string | null; body: Record<string, unknown> & { kind: string; child?: string }; authority: string }[];
const as = (agent: AgentId): Actor => ({ kind: "agent", agent, attempt: AttemptId.parse(randomUUID()) });
const status = async (task: TaskId) => String((await w.q("select status from core.tasks where id = $1", [task]))[0]?.status);

test("new work claims only the contiguous due prefix and keeps later input for its slot", async () => {
  w = await shared();
  const a = await w.agent("a");
  const Label = z.object({ label: z.string() });
  const started = latch();
  const release = latch();
  const seen: string[][] = [];
  w.bodies.set(a, async (ctx) => {
    const labels = ctx.inputs.flatMap((input) => {
      const body = Label.safeParse(input.body);
      return body.success ? [body.data.label] : [];
    });
    if (labels.length === 0) return {};
    seen.push(labels);
    if (seen.length === 1) {
      started.resolve();
      await release.promise;
    }
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  const now = Math.ceil((Date.now() + w.clock.offsetMs) / 1_000) * 1_000;
  const firstDue = new Date(now + 120_000);
  const secondDue = new Date(firstDue.getTime() + 120_000);
  const thirdDue = new Date(secondDue.getTime() + 120_000);
  const queued = (label: string, due: Date) =>
    w.tx((x) =>
      enqueue(x, {
        agent: a,
        task,
        key: `due:${label}`,
        due,
        input: { sender: w.owner, authority: "owner", body: { label } },
      }),
    );

  await queued("first", firstDue);
  await queued("second", secondDue);
  await w.core.pass();
  expect(seen).toEqual([]);

  w.clock.offsetMs += firstDue.getTime() - (Date.now() + w.clock.offsetMs) + 1_000;
  await w.core.pass();
  await started.promise;
  expect(seen).toEqual([["first"]]);
  await queued("third", thirdDue);
  release.resolve();
  await w.settled(task, 2);
  const waiting = await w.pending(a, task);
  expect(String(waiting?.acked)).toBe("2");
  expect(waiting?.item).toBeNull();
  expect(new Date(String(waiting?.due_at)).getTime()).toBe(secondDue.getTime());

  w.clock.offsetMs += secondDue.getTime() - (Date.now() + w.clock.offsetMs) + 1_000;
  await w.core.pass();
  await w.settled(task, 3);
  expect(seen).toEqual([["first"], ["second"]]);
  const next = await w.pending(a, task);
  expect(new Date(String(next?.due_at)).getTime()).toBe(thirdDue.getTime());

  w.clock.offsetMs += thirdDue.getTime() - (Date.now() + w.clock.offsetMs) + 1_000;
  await w.core.pass();
  await w.settled(task, 4);
  expect(seen).toEqual([["first"], ["second"], ["third"]]);
  expect((await w.attempts(task)).map((run) => String(run.handled))).toEqual(["1", "2", "3", "4"]);
});

test("unblock makes held input due now and leaves a later-due input for its slot", async () => {
  w = await shared();
  const [a, b] = [await w.agent("a"), await w.agent("b")];
  const Label = z.object({ label: z.string() });
  const live = latch();
  const release = latch();
  const seen: string[][] = [];
  w.bodies.set(a, async (ctx) => {
    const labels = ctx.inputs.flatMap((input) => {
      const body = Label.safeParse(input.body);
      return body.success ? [body.data.label] : [];
    });
    seen.push(labels);
    if (seen.length === 1) {
      live.resolve();
      await release.promise;
    }
    return {};
  });
  const task = await w.task(a);
  await live.promise;
  const blocker = await w.tx((x) => createTask(x, { title: "blocker", assignee: { agent: b }, by: w.owner, authority: "owner", hold: true }));
  await w.tx((x) => block(x, task, [blocker], { actor: w.owner, authority: "owner" }));
  const now = Math.ceil((Date.now() + w.clock.offsetMs) / 1_000) * 1_000;
  const slot = new Date(now + 120_000);
  await w.tx((x) =>
    enqueue(x, {
      agent: a,
      task,
      key: "held",
      due: NEVER_RUNS,
      input: { sender: w.owner, authority: "owner", body: { label: "held" } },
    }),
  );
  await w.tx((x) =>
    enqueue(x, {
      agent: a,
      task,
      key: "slot",
      due: slot,
      input: { sender: w.owner, authority: "owner", body: { label: "slot" } },
    }),
  );
  release.resolve();
  await w.settled(task, 1);
  // Held input never strands the input due after it: the row waits for the slot, not for another wake.
  const held = await w.pending(a, task);
  expect(String(held?.acked)).toBe("1");
  expect(new Date(String(held?.due_at)).getTime()).toBe(slot.getTime());

  expect(await w.tx((x) => unblock(x, task))).toBe(1);
  await w.settled(task, 2);
  expect(seen).toEqual([[], ["held"]]);
  const waiting = await w.pending(a, task);
  expect(String(waiting?.acked)).toBe("2");
  expect(new Date(String(waiting?.due_at)).getTime()).toBe(slot.getTime());

  w.clock.offsetMs += slot.getTime() - (Date.now() + w.clock.offsetMs) + 1_000;
  await w.core.pass();
  await w.settled(task, 3);
  expect(seen).toEqual([[], ["held"], ["slot"]]);
});

// A child still at work: its run ends armed (a timed wake past any clock step here). A run that ends idle leaves a dead end, which
// its requester hears of (`child.unarmed`) from the unarmed check beside a later pass, blocked on it or not: a wake at no set time.
const working: AttemptBody = async (ctx) => {
  await ctx.wake("check-back", { due: new Date(Date.now() + 86_400_000), note: "check back" });
  return {};
};

// A parent with a child task the parent's agent asked for (created_by the parent's agent, under the parent).
// `childBody` (by default `working`) is installed before the kids exist: a kid's first run starts the moment it is created, so a
// body set after would race it.
async function family(o: { kids?: number; childBody?: AttemptBody } = {}) {
  const parent = await w.agent("parent");
  const child = await w.agent("child");
  w.bodies.set(child, o.childBody ?? working);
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
  w = await shared();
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
  w = await shared();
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
  await Bun.sleep(200); // sleep: nothing further may start; there is no event for "nothing happened"
  expect(await w.attempts(task)).toHaveLength(1);
  expect([(await w.events("attempt.refused")).length, (await w.events("attempt.started")).length]).toEqual([0, 1]);
  // Input for a task that is closed is not even recorded.
  await w.tx((x) => enqueue(x, { agent: a, task, input: { sender: w.owner, authority: "owner", body: { kind: "comment", body: "late" } } }));
  expect((await w.events("wake.dropped")).map((e) => e.body.why)).toEqual(["task_gone"]);
});

test("a close takes the task's timed wakes with it; a reassignment moves them to the new agent", async () => {
  w = await shared();
  const a = await w.agent("a");
  const b = await w.agent("b");
  w.bodies.set(a, async () => ({}));
  const t1 = await w.task(a);
  const t2 = await w.task(a);
  await w.settled(t1);
  await w.settled(t2);
  const later = new Date(Date.now() + 3_600_000);
  for (const [task, key] of [[t1, "w1"], [t2, "w2"]] as const) await w.q("insert into core.wakes (workspace_id, key, agent_id, task_id, due_at, sender, authority, note, chat, kind) values ($1, $2, $3, $4, $5, $6, 'owner', 'check', false, 'reminder')", [w.ws, key, a, task, later, JSON.stringify(w.owner)]);
  await w.tx((x) => close(x, t1, "done", w.owner));
  await w.tx((x) => assign(x, t2, { to: { agent: b }, by: w.owner, authority: "owner" }));
  expect(await w.q("select key, agent_id::text as agent from core.wakes")).toEqual([{ key: "w2", agent: b }]);
});

test("a child the Board closes wakes its requester once, with nothing it said; a reopen and a second close wake it again", async () => {
  w = await shared();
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

test("a child under its own agent's parent still delivers answer, failure and notice to the parent task", async () => {
  w = await shared();
  const a = await w.agent("a");
  w.bodies.set(a, async () => ({}));
  const parent = await w.task(a, { title: "parent" });
  await w.settled(parent);
  const child = await w.tx((x) => createTask(x, { title: "child", assignee: { agent: a }, parent, by: as(a), authority: "owner" }));
  await w.settled(child);
  await w.tx((x) => close(x, child, "done", w.owner));
  await w.settled(parent, 2);
  const failed = await w.tx((x) => tellRequester(x, child, "failure", { key: "failed:1", item: "i", title: "Failed", body: { kind: "child.failed", child, number: 1, why: "boom" }, notice: { kind: "alert", text: "boom" }, by: w.owner, authority: "owner" }));
  const told = await w.tx((x) => tellRequester(x, child, "notice", { key: "notice:1", item: "i", title: "No request", body: { kind: "no_request", child, number: 1, text: "empty" }, notice: { kind: "decision", text: "empty" }, by: as(a), authority: "owner" }));
  expect(failed).toEqual({ kind: "agent", agent: a, task: parent });
  expect(told).toEqual({ kind: "agent", agent: a, task: parent });
  const onParent = (await inputsOf(a, parent)).map((i) => i.body.kind);
  expect(onParent).toEqual(expect.arrayContaining(["child.done", "child.failed", "no_request"]));
  expect((await inputsOf(a, child)).filter((i) => ["child.done", "child.failed", "no_request"].includes(i.body.kind))).toEqual([]);
});

test("a child that closes silently still tells its requester, and a run closing its own child is not woken by it", async () => {
  w = await shared();
  // The kids' runs hold until their ids are known, so which one closes silently never depends on timing.
  const known = latch();
  let silent: TaskId | undefined;
  let f: Awaited<ReturnType<typeof family>>;
  try {
    f = await family({
      kids: 2,
      childBody: async (ctx) => {
        await known.promise;
        return ctx.task === silent ? { close: "done" } : working(ctx);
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
  w = await shared();
  // The kid's first run leaves it at work; the finishing body replaces it between settled runs.
  const f = await family({ childBody: working });
  const [kid] = f.kids;
  if (!kid) throw new Error("no kid");
  await w.settled(kid);
  expect(await w.tx((x) => block(x, f.ptask, [kid], { actor: as(f.parent), authority: "owner" }))).toEqual({ ok: true });
  w.bodies.set(f.child, async () => ({ reply: "done it", close: "done" }));
  await w.tx((x) => comment(x, kid, { body: "finish it", by: w.owner }));
  await w.settled(kid, 2);
  await w.settled(f.ptask, 2);
  await w.core.pass();
  await Bun.sleep(200); // sleep: nothing further may start; there is no event for "nothing happened"
  expect(await w.attempts(f.ptask)).toHaveLength(2);
  expect(f.seen.at(-1)).toEqual(["child.done"]);
});

test("a parent blocked on a batch runs once, at the last close, with every result; concurrent last closes wake it once", async () => {
  w = await shared();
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
  await Bun.sleep(200); // sleep: nothing further may start; there is no event for "nothing happened"
  expect(await w.attempts(f.ptask)).toHaveLength(2);
  expect(f.seen.at(-1)).toEqual(["child.done", "child.done", "child.done"]);
});

test("input owed when a run failed is kept: the next run reads both the failed range and the new input, and the requester hears once", async () => {
  w = await shared({ attempts: 1 });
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
  expect(failed.map((i) => i.key)).toEqual([`failed:${item}`]);
  expect((await w.pending(f.child, kid)).acked).toBe("3");
});

test("a run the machinery lost resumes the same item on a fresh execution, and its settled effect is not redone", async () => {
  w = await shared();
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
    if (ctx.gen === 0) return { unfinished: { why: "the computer was lost", code: "lost" as const, cause: "interrupted" } };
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
  w = await shared({ attempts: 1 });
  const gens: number[] = [];
  const provider = (kind: Parameters<typeof disposition>[0]) => ({ unfinished: { why: `the model provider: ${kind}`, code: "provider" as const, cause: "provider" as const, disposition: disposition(kind) } });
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
  w = await shared();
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
  w = await shared();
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
  await w.core.pass();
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

// Sandbox waits.
const Exit = z.object({ exit: z.string() });
const assigned = (a: AttemptCtx) => a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success);
const waitingOnSandbox = (task: string) =>
  until("the attempt waits on its sandbox", async () => (await w.q("select 1 from core.attempts where task_id = $1 and waiting->>'kind' = 'sandbox'", [task])).length === 1);

test("sandbox wait resumes only on its exit", async () => {
  w = await shared();
  const a = await w.agent("a");
  let origKey = "";
  const got: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    origKey = ctx.origKey;
    got.push(await ctx.waitOn("sbx_x", { kind: "sandbox", expiresAt: new Date(Date.now() + 10_000), schema: Exit }));
    return {};
  });
  const task = await w.task(a);
  await waitingOnSandbox(task);
  const [first] = await w.attempts(task);
  const before = (await w.pending(a, task)).revision;

  // An owner comment is new input for the next work item; another wait's result is not this wait's.
  await w.tx((x) => comment(x, task, { body: "meanwhile", by: w.owner }));
  expect(await w.tx((x) => resumeWait(x, `${origKey}:reply:sbx_x`, { exit: "wrong" }))).toBe("resumed");
  await Bun.sleep(300); // sleep: a wrong wake must not resume the run; there is no event for "nothing happened"
  expect((await w.attempts(task)).map((r) => r.state)).toEqual(["running"]);
  expect((await w.pending(a, task)).revision).toBe(String(BigInt(before) + 1n));

  expect(await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_x`, { exit: "done" }))).toBe("resumed");
  await w.settled(task);
  const runs = await w.attempts(task);
  expect(runs[0]?.id).toBe(first?.id);
  expect(runs[0]?.state).toBe("done");
  expect(got[0]).toEqual({ exit: "done" });
  expect(await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_x`, { exit: "later" }))).toBe("already");
});

test("a pruned sandbox event still resumes", async () => {
  w = await shared();
  const a = await w.agent("a");
  const gate = latch();
  const keyed = Promise.withResolvers<string>();
  const got: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    keyed.resolve(ctx.origKey);
    await gate.promise;
    got.push(await ctx.waitOn("sbx_y", { kind: "sandbox", expiresAt: new Date(Date.now() + 10_000), schema: Exit }));
    return {};
  });
  const task = await w.task(a);
  const origKey = await keyed.promise;
  // The exit commits and its engine event is pruned before the run ever waits: the stored result still resumes it.
  await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_y`, { exit: "done" }));
  await w.q("select absurd.cleanup_events('runs', 0)");
  expect((await w.q("select count(*)::int as n from absurd.e_runs"))[0].n).toBe(0);
  gate.resolve();
  await w.settled(task);
  expect(got).toEqual([{ exit: "done" }]);
});

// Folds "an unanswered sandbox wait expires" and "a sandbox wait's expiry is the item's result" (same run, both assertions).
test("an unanswered sandbox wait expires, and the expiry is the item's result: a late exit finds it stored", async () => {
  w = await shared();
  const a = await w.agent("a");
  let origKey = "";
  const got: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    origKey = ctx.origKey;
    got.push(await ctx.waitOn("sbx_z", { kind: "sandbox", expiresAt: new Date(Date.now() + 500), schema: Exit }));
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  expect(got).toEqual(["expired"]);
  expect((await w.q("select waiting from core.attempts where task_id = $1", [task]))[0].waiting).toBeNull();
  // A retry or successor sees what its predecessor acted on.
  expect(await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_z`, { exit: "done" }))).toBe("already");
});

// Reassignment, blockers, merge and the fair slot (architecture review L1): a move keeps every obligation, a dependent hears how
// each prerequisite ended, a merge never releases work still going on elsewhere, and a busy task never keeps the last slot.
describe("hand-over, blocker outcomes, merge and the fair slot", () => {
  const unblocks = async (agent: AgentId, task: TaskId) => (await inputsOf(agent, task)).filter((i) => i.body.kind === "unblocked").map((i) => i.body);

  test("a reassignment after a write landed never sends it again: the new agent runs the same item", async () => {
    const sent: unknown[] = [];
    const own = await world({ executor: { execute: async (c) => (sent.push(c.args), { outcome: "delivered", result: { id: "m1" } }), status: async () => "unsupported" } });
    try {
      const [a, b] = [await own.agent("sender-a"), await own.agent("sender-b")];
      await own.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [own.ws]);
      for (const g of [a, b]) await own.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [own.ws, g]);
      const landed = latch();
      const release = latch();
      const send = (ctx: AttemptCtx) => ctx.tool("send", { connection: "chat", tool: "send", args: { text: "hello" } });
      own.bodies.set(a, async (ctx) => {
        await send(ctx);
        landed.resolve();
        await release.promise;
        return {};
      });
      own.bodies.set(b, async (ctx) => (await send(ctx), {}));
      const task = await own.task(a);
      await landed.promise;
      expect(await own.tx((x) => assign(x, task, { to: { agent: b }, by: own.owner, authority: "owner" }))).not.toHaveProperty("code");
      release.resolve();
      await own.settled(task, 2);
      expect(sent).toHaveLength(1);
      const items = await own.q("select agent_id::text as agent, work_item from core.attempts where task_id = $1 order by started_at", [task]);
      expect(items.map((r) => r.agent)).toEqual([a, b]);
      expect(items[1]?.work_item).toBe(items[0]?.work_item);
    } finally {
      await own.close();
    }
  });

  test("a hand-over between agents renders the moved item's context again, for the new agent's handbook and tools", async () => {
    const l = await loopWorld();
    try {
      const [a, b] = [await l.agent("hand-a"), await l.agent("hand-b")];
      await l.q("update core.agents set handbook = 'Handbook of A.' where id = $1", [a]);
      await l.q("update core.agents set handbook = 'Handbook of B.' where id = $1", [b]);
      await l.tool(a, "chat", "only_a");
      await l.tool(b, "chat", "only_b");
      const gate = latch();
      l.replyAs(a, { events: answer("A's answer."), headersGate: gate.promise });
      l.replyAs(b, { events: answer("B's answer.") });
      const task = await l.task(a);
      const item = await until("A's run renders its context", async () => z.string().optional().parse((await l.q("select c.work_item from core.contexts c join core.work_items wi on wi.id = c.work_item where wi.task_id = $1", [task]))[0]?.work_item));
      await l.tx((x) => assign(x, task, { to: { agent: b }, by: l.owner, authority: "owner" }));
      gate.resolve();
      await l.settled(task, 2);
      expect((await l.q("select work_item from core.attempts where task_id = $1 and agent_id = $2", [task, b]))[0]?.work_item).toBe(item);
      expect((await l.specs(b)).at(-1)?.handbook).toContain("Handbook of B.");
      const served = l.served(b).at(-1) ?? [];
      expect(served.some((n) => n.includes("only_b"))).toBe(true);
      expect(served.some((n) => n.includes("only_a"))).toBe(false);
    } finally {
      await l.close();
    }
  }, 30_000);

  test("a reassignment carries owed and future input with its time, after the new agent's assignment", async () => {
    w = await shared();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    const seen: string[][] = [];
    w.bodies.set(a, async () => ({}));
    w.bodies.set(b, async (ctx) => (seen.push(ctx.inputs.map((n) => Kind.safeParse(n.body).data?.kind ?? z.object({ label: z.string() }).parse(n.body).label)), {}));
    const task = await w.task(a);
    await w.settled(task);
    const slot = new Date(Math.ceil((Date.now() + w.clock.offsetMs) / 1_000) * 1_000 + 120_000);
    await w.tx((x) => enqueue(x, { agent: a, task, key: "later", due: slot, input: { sender: w.owner, authority: "owner", body: { label: "later" } } }));
    const before = (await w.q("select due_at, policy_id, ask_id from core.inputs where agent_id = $1 and task_id = $2 and key = 'later'", [a, task]))[0];
    await w.tx((x) => assign(x, task, { to: { agent: b }, by: w.owner, authority: "owner" }));
    await w.settled(task, 2);
    expect(seen).toEqual([["assigned"]]);
    expect((await w.q("select due_at, policy_id, ask_id from core.inputs where agent_id = $1 and task_id = $2 and key = $3", [b, task, `carried:${a}:key:later`]))[0]).toEqual(before);
    w.clock.offsetMs += slot.getTime() - (Date.now() + w.clock.offsetMs) + 1_000;
    await w.core.pass();
    await w.settled(task, 3);
    expect(seen).toEqual([["assigned"], ["later"]]);
  });

  test("a reassignment of work an outsider asked an agent's service for is refused, and nothing moves", async () => {
    w = await shared();
    const [a, b] = [await w.agent("svc-a"), await w.agent("svc-b")];
    const release = latch();
    const inside = latch();
    w.bodies.set(a, async () => (inside.resolve(), await release.promise, {}));
    await w.q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, 'scheduling', 1, 'svc', 'addressed', 'anyone', 'Help them.', 'none', 'conversation')", [w.ws, a]);
    const policy = await w.tx((x) =>
      recordPolicy(x.tx, x.ws, {
        kind: "service",
        provenance: "claim",
        principal: { subject: { issuer: "slack:T1", id: "U-asker" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null },
        agent: a,
        offer: { name: "scheduling", version: 1 },
        uses: [],
        gate: "none",
        context: "conversation",
        conversation: "slack|T1|C1|1.0",
        budget: { sender: "slack:T1:U-asker", conversation: "slack|T1|C1|1.0" },
      }),
    );
    const task = await w.tx((x) => createTask(x, { title: "asked", body: "Book it.", assignee: { agent: a }, by: { kind: "system" }, authority: "external", provenance: { policy: policy.id, ask: null } }));
    await inside.promise;
    const owed = await w.pending(a, task);
    expect(await w.tx((x) => assign(x, task, { to: { agent: b }, by: w.owner, authority: "owner" }))).toMatchObject({ kind: "refused", code: "bound_work" });
    expect((await w.q("select assignee_agent_id::text as agent from core.tasks where id = $1", [task]))[0]?.agent).toBe(a);
    expect(await w.pending(a, task)).toEqual(owed);
    release.resolve();
    await w.settled(task);
  });

  test("two blockers closing done and cancelled give one run that sees how each ended", async () => {
    w = await shared();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    w.bodies.set(b, async () => ({}));
    const task = await w.task(a);
    await w.settled(task);
    const [x1, x2] = [await w.task(b), await w.task(b)];
    for (const x of [x1, x2]) await w.settled(x);
    await w.tx((x) => block(x, task, [x1, x2], { actor: w.owner, authority: "owner" }));
    await w.tx((x) => close(x, x1, "done", w.owner));
    await w.core.pass();
    expect(await w.attempts(task)).toHaveLength(1);
    await w.tx((x) => close(x, x2, "cancelled", w.owner));
    await w.settled(task, 2);
    const n = new Map<string, number>((await w.q("select id, number from core.tasks where id = any($1::uuid[])", [[x1, x2]])).map((r) => [String(r.id), Number(r.number)]));
    expect(await unblocks(a, task)).toEqual([
      { kind: "unblocked", blocker: n.get(x1), status: "done" },
      { kind: "unblocked", blocker: n.get(x2), status: "cancelled" },
    ]);
    expect(await w.attempts(task)).toHaveLength(2);
  });

  test("a held blocker outcome never strands the due one after it: the next run starts at once and sees both", async () => {
    w = await shared();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    w.bodies.set(b, async () => ({}));
    const inside = latch();
    const release = latch();
    const seen: string[][] = [];
    w.bodies.set(a, async (ctx) => {
      seen.push(kinds(ctx));
      if (seen.length === 2) (inside.resolve(), await release.promise);
      return {};
    });
    const task = await w.task(a);
    await w.settled(task);
    const [x1, x2] = [await w.task(b), await w.task(b)];
    for (const x of [x1, x2]) await w.settled(x);
    await w.tx((x) => block(x, task, [x1, x2], { actor: w.owner, authority: "owner" }));
    await w.tx((x) => comment(x, task, { body: "keep going", by: w.owner }));
    await inside.promise;
    await w.tx((x) => close(x, x1, "done", w.owner));
    await w.tx((x) => close(x, x2, "done", w.owner));
    release.resolve();
    await w.settled(task, 3);
    expect(seen.at(-1)).toEqual(["unblocked", "unblocked"]);
  });

  test("a merge moves what waited on the merged task to the one it merged into", async () => {
    w = await shared();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    w.bodies.set(b, async () => ({}));
    const task = await w.task(a);
    await w.settled(task);
    const [from, into] = [await w.task(b), await w.task(b)];
    for (const x of [from, into]) await w.settled(x);
    expect(await w.tx((x) => block(x, task, [from], { actor: w.owner, authority: "owner" }))).toEqual({ ok: true });
    expect(await w.tx((x) => merge(x, from, into, w.owner))).toEqual({ ok: true });
    await w.core.pass();
    expect(await w.attempts(task)).toHaveLength(1);
    expect(await w.q("select blocker_id::text as b from core.task_blockers where task_id = $1", [task])).toEqual([{ b: into }]);
    await w.tx((x) => close(x, into, "done", w.owner));
    await w.settled(task, 2);
    expect((await unblocks(a, task)).map((u) => u.status)).toEqual(["done"]);
  });

  test("a block waits out a task row another transaction holds, as the unarmed check does after a run, and then takes the edge", async () => {
    w = await shared();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    w.bodies.set(b, async () => ({}));
    const task = await w.task(a);
    const blocker = await w.task(b);
    for (const x of [task, blocker]) await w.settled(x);
    const locked = Promise.withResolvers<number>();
    const release = latch();
    const holder = w.core.store.tx(async (tx) => {
      await tx.query("select 1 from core.tasks where id = any($1::uuid[]) for no key update", [[task, blocker]]);
      locked.resolve(Number((await tx.query("select pg_backend_pid() as pid")).rows[0]?.pid));
      await release.promise;
    });
    const pid = await locked.promise;
    let answered = false;
    const blocked = w.tx((x) => block(x, task, [blocker], { actor: w.owner, authority: "owner" })).finally(() => (answered = true));
    // Released only once the block has answered or waits on the row, so it never simply runs after the holder.
    try {
      await until("the block waits on the held row", async () => answered || (await w.q("select 1 from pg_locks where not granted and $1 = any(pg_blocking_pids(pid))", [pid])).length > 0 || undefined);
    } finally {
      release.resolve();
      await Promise.allSettled([holder, blocked]);
    }
    expect(await blocked).toEqual({ ok: true });
    expect(await w.q("select blocker_id::text as b from core.task_blockers where task_id = $1", [task])).toEqual([{ b: blocker }]);
  });

  test("two blocks that each hold their own task and wait on the other's both refuse busy, never abort, and a retry is the cycle refusal", async () => {
    w = await shared();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    w.bodies.set(b, async () => ({}));
    const [x, y] = [await w.task(a), await w.task(b)];
    for (const t of [x, y]) await w.settled(t);
    const [held, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let [h, n] = [0, 0];
    // As the tool path does: each call's transaction holds its own task (`auth`) before it blocks, and keeps it until both answered.
    const call = (own: TaskId, on: TaskId) =>
      w.tx(async (t) => {
        await t.tx.query("select 1 from core.tasks where id = $1 for no key update", [own]);
        if (++h === 2) held.resolve();
        await held.promise;
        const r = await block(t, own, [on], { actor: w.owner, authority: "owner" });
        if (++n === 2) answered.resolve();
        await answered.promise;
        return r;
      });
    const out = await Promise.all([call(x, y), call(y, x)]);
    expect(out.map((r) => ("code" in r ? r.code : "ok"))).toEqual(["busy", "busy"]);
    expect(await w.tx((t) => block(t, x, [y], { actor: w.owner, authority: "owner" }))).toEqual({ ok: true });
    expect(await w.tx((t) => block(t, y, [x], { actor: w.owner, authority: "owner" }))).toMatchObject({ code: "cycle" });
  });

  test("a child merged into a task already closed tells its requester where the work went", async () => {
    w = await shared();
    const f = await family();
    const [kid] = f.kids;
    if (!kid) throw new Error("no kid");
    await w.settled(kid);
    const into = await w.task(f.child);
    await w.settled(into);
    await w.tx((x) => close(x, into, "done", w.owner));
    expect(await w.tx((x) => merge(x, kid, into, w.owner))).toEqual({ ok: true });
    const intoNumber = Number((await w.q("select number from core.tasks where id = $1", [into]))[0]?.number);
    expect((await inputsOf(f.parent, f.ptask)).filter((i) => i.body.kind === "child.done").map((i) => [i.body.status, i.body.mergedInto])).toEqual([["cancelled", intoNumber]]);
  });

  test("a merge racing the close of a dependent that shares the edge: both commit", async () => {
    w = await shared();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    w.bodies.set(a, async () => ({}));
    w.bodies.set(b, async () => ({}));
    const dep = await w.task(a);
    const [from, into] = [await w.task(b), await w.task(b)];
    for (const x of [from, into]) await w.settled(x);
    await w.settled(dep);
    await w.tx((x) => block(x, dep, [from], { actor: w.owner, authority: "owner" }));
    const out = await Promise.all([w.tx((x) => merge(x, from, into, w.owner)), w.tx((x) => close(x, dep, "done", w.owner))]);
    expect(out[0]).toEqual({ ok: true });
    expect(await status(dep)).toBe("done");
    expect(await w.q("select 1 from core.task_blockers where task_id = $1", [dep])).toEqual([]);
  });

  test("with one slot, an older waiting task runs before the busy task's newer input; with nothing waiting it goes on at once", async () => {
    w = await shared();
    const a = await w.agent("a");
    await w.q("update core.agents set max_parallel = 1 where id = $1", [a]);
    const inside = latch();
    const release = latch();
    let first = true;
    w.bodies.set(a, async () => {
      if (first) (first = false, inside.resolve(), await release.promise);
      return {};
    });
    const busy = await w.task(a, { title: "busy" });
    await inside.promise;
    const older = await w.task(a, { title: "older" });
    w.clock.offsetMs += 1_000;
    await w.tx((x) => comment(x, busy, { body: "more", by: w.owner }));
    release.resolve();
    await w.settled(busy, 2);
    await w.settled(older);
    const order = await w.q("select t.title from core.attempts a join core.tasks t on t.id = a.task_id where a.agent_id = $1 order by a.started_at", [a]);
    expect(order.map((r) => r.title)).toEqual(["busy", "older", "busy"]);
    // Nothing waits: the task's new input runs right after its run.
    await w.tx((x) => comment(x, busy, { body: "again", by: w.owner }));
    await w.settled(busy, 3);
  });
});
