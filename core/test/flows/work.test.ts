import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, TaskId, UserId, WriteId, type Actor } from "../../src/kinds/index.ts";
import { applyPending, assign, comment, pendingStep, taskStep, type PendingState, type TaskState, type WaitOn } from "../../src/work/index.ts";
import { external, world, type World } from "../fixture.ts";

const A = AgentId.parse(randomUUID());
const B = AgentId.parse(randomUUID());
const T = TaskId.parse(randomUUID());
const ownerUser: Actor = { kind: "user", user: UserId.parse(randomUUID()) };
const t0 = new Date("2026-12-06T00:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const fresh: PendingState = { agent: A, task: T, revision: 0n, acked: 0n, dueAt: t0, liveRun: null, item: null, seq: 0, fails: 0, failedRev: null };
const kinds = (fx: { kind: string }[]) => fx.map((f) => f.kind);

describe("reducers", () => {
  const open: TaskState = { status: "open", assignee: { agent: A }, waiting: null, run: "r1" };
  const waits: WaitOn[] = [
    { kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "owner" } },
    { kind: "decision", run: "r1", wait: "o:decision:d", decision: "d" },
    { kind: "delivery", run: "r1", wait: "o:delivery:w", write: WriteId.parse(randomUUID()) },
  ];
  const say = (from: Actor, ownerPrincipal: boolean) => ({ kind: "comment" as const, from, authority: ownerPrincipal ? ("owner" as const) : ("external" as const), ownerPrincipal, body: "hi" });

  test("reassign retires the old agent's pending work and supersedes its run", () => {
    const r = taskStep(open, { kind: "assign", to: { agent: B }, by: ownerUser, authority: "owner" });
    expect(r.effects).toContainEqual({ kind: "retire_pending", agent: A });
    expect(r.effects).toContainEqual({ kind: "supersede", run: "r1" });
    expect(r.effects.filter((f) => f.kind === "enqueue").map((f) => "agent" in f && f.agent)).toEqual([B]);
  });

  test("external words never resume a waiting task", () => {
    for (const on of waits) {
      const r = taskStep({ ...open, status: "waiting_owner", waiting: on }, say(external, false));
      expect(kinds(r.effects)).toEqual(["enqueue"]);
      expect(r.state.status).toBe("waiting_owner");
    }
  });

  test("only the requesting attempt's task answers a child's question", () => {
    const parentTask = TaskId.parse(randomUUID());
    const waiting: TaskState = { ...open, status: "waiting_owner", waiting: { kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "agent", agent: B, task: parentTask } } };
    const from: Actor = { kind: "agent", agent: B, attempt: AttemptId.parse("other-run") };
    const other = TaskId.parse(randomUUID());
    expect(kinds(taskStep(waiting, { ...say(from, false), fromTask: other }).effects)).toEqual(["enqueue"]);
    expect(kinds(taskStep(waiting, { ...say(from, false), fromTask: parentTask }).effects)).toContain("signal");
  });

  test("ordinary owner comment does not resume a decision or delivery wait", () => {
    for (const on of waits.slice(1)) {
      const waiting: TaskState = { ...open, status: "waiting_owner", waiting: on };
      expect(kinds(taskStep(waiting, say(ownerUser, true)).effects)).toEqual(["enqueue"]);
      const resume = taskStep(waiting, on.kind === "decision" ? { kind: "decided", payload: {} } : { kind: "delivery_resolved", payload: {} });
      expect(kinds(resume.effects)).toEqual(["signal"]);
    }
    expect(kinds(taskStep({ ...open, status: "waiting_owner", waiting: waits[0] ?? null }, say(ownerUser, true)).effects)).toContain("signal");
  });

  test("enqueue coalesces and spawns once; finished with more owed spawns again", () => {
    let p = fresh;
    const spawns: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = pendingStep(p, { kind: "enqueue", due: t0, now: t0 });
      p = r.state;
      for (const f of r.effects) if (f.kind === "spawn") spawns.push(f.key);
    }
    expect([spawns.length, p.revision, p.item?.toRev]).toEqual([1, 3n, 1n]);
    const r = pendingStep(p, { kind: "finished", run: spawns[0] ?? "", now: t0 });
    expect([r.state.acked, r.state.item?.fromRev, r.state.item?.toRev]).toEqual([1n, 1n, 3n]);
    expect(kinds(r.effects)).toEqual(["end_item", "open_item", "spawn"]);
  });

  test("a run cut short by its agent going off leaves its input owed, with nothing failed", () => {
    const started = pendingStep(fresh, { kind: "enqueue", due: t0, now: t0 }).state;
    const r = pendingStep({ ...started, agentOff: true }, { kind: "failed", run: started.liveRun ?? "", now: t0, recovery: { kind: "park" } });
    expect([r.state.liveRun, r.state.failedRev, r.state.fails, r.state.acked, r.state.item?.toRev, r.state.revision]).toEqual([null, null, 0, 0n, 1n, 1n]);
    expect(kinds(r.effects)).toEqual([]);
    // Nothing starts while the agent is off; the same item runs once it is back, as its next execution.
    expect(kinds(pendingStep({ ...r.state, agentOff: true }, { kind: "due", now: at(5) }).effects)).toEqual([]);
    expect(kinds(pendingStep({ ...r.state, agentOff: false }, { kind: "due", now: at(5) }).effects)).toEqual(["extend_item", "spawn"]);
  });

  test("a parked item waits for new input or an explicit retry, and keeps its range and identity", () => {
    const keys: string[] = [];
    const run = (p: PendingState, e: Parameters<typeof pendingStep>[1]) => {
      const r = pendingStep(p, e);
      for (const f of r.effects) if (f.kind === "spawn") keys.push(f.key);
      return r.state;
    };
    const failed = (p: PendingState) => run(p, { kind: "failed", run: p.liveRun ?? "", now: t0, recovery: { kind: "park" } });
    let p = failed(run(fresh, { kind: "enqueue", due: t0, now: t0 }));
    expect([p.liveRun, p.failedRev, p.fails, p.acked]).toEqual([null, 1n, 1, 0n]);
    p = run(run(p, { kind: "due", now: at(5) }), { kind: "due", now: at(3600) });
    expect(keys.length).toBe(1);

    // New input runs the same item over the whole owed range, as its next generation: nothing is dropped.
    const viaInput = run(p, { kind: "enqueue", due: at(1), now: at(1) });
    expect([viaInput.seq, viaInput.item?.id, viaInput.item?.fromRev, viaInput.item?.toRev, viaInput.item?.gen, viaInput.acked]).toEqual([2, p.item?.id, 0n, 2n, 1, 0n]);

    // An explicit Retry runs it at once.
    const retried = run(p, { kind: "retry", now: at(0) });
    expect([retried.seq, retried.item?.id, retried.item?.gen, retried.liveRun]).toEqual([2, p.item?.id, 1, keys.at(-1)]);
  });

  test("machinery that lost a run resumes the same item after a backoff, and a Stop ends that", () => {
    const started = pendingStep(fresh, { kind: "enqueue", due: t0, now: t0 }).state;
    const lost = pendingStep(started, { kind: "failed", run: started.liveRun ?? "", now: t0, recovery: { kind: "resume" } });
    expect([lost.state.liveRun, lost.state.failedRev, lost.state.dueAt, kinds(lost.effects)]).toEqual([null, null, at(60), []]);
    expect(kinds(pendingStep(lost.state, { kind: "due", now: at(59) }).effects)).toEqual([]);
    const again = pendingStep(lost.state, { kind: "due", now: at(60) });
    expect([kinds(again.effects), again.state.item?.gen, again.state.item?.id]).toEqual([["extend_item", "spawn"], 1, started.item?.id]);
    const stopped = pendingStep(lost.state, { kind: "stopped", run: null, now: at(1) });
    expect([stopped.state.item, stopped.state.acked, kinds(stopped.effects)]).toEqual([null, 1n, ["end_item"]]);
  });

  test("input held until a later time stays held when it arrives while a run is live", () => {
    const live = pendingStep(fresh, { kind: "enqueue", due: t0, now: t0 }).state;
    const held = pendingStep(live, { kind: "enqueue", due: at(1_000_000), now: at(1) }).state;
    expect(held.dueAt).toEqual(at(1_000_000));
    const r = pendingStep(held, { kind: "finished", run: live.liveRun ?? "", now: at(2) });
    expect([kinds(r.effects), r.state.revision, r.state.acked]).toEqual([["end_item"], 2n, 1n]);
  });

  test("input after everything was acked keeps its own due time", () => {
    const idle = { ...fresh, revision: 1n, acked: 1n };
    const r = pendingStep(idle, { kind: "enqueue", due: at(100), now: at(0) });
    expect([r.state.dueAt, kinds(r.effects)]).toEqual([at(100), []]);
  });

  test("a stale finish is a no-op", () => {
    const p = pendingStep(fresh, { kind: "enqueue", due: t0, now: t0 }).state;
    expect(pendingStep(p, { kind: "finished", run: "someone-else", now: t0 })).toEqual({ state: p, effects: [] });
  });
});

describe("shells", () => {
  let w: World;
  afterEach(async () => w?.close());

  test("comment, its pending row and its event commit together", async () => {
    w = await world();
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

  test("finish on a successor's row changes nothing", async () => {
    w = await world();
    const a = await w.agent("a");
    const task = await w.task(a);
    await w.settled(task);
    await w.q("update core.pending set live_run = 'run-b' where agent_id = $1", [a]);
    const before = await w.pending(a, task);
    await w.tx((x) => applyPending(x, { agent: a, task }, { kind: "finished", run: "run-a", now: x.now() }));
    const after = await w.pending(a, task);
    expect([after.live_run, after.acked]).toEqual(["run-b", before.acked]);
  });

  test("a returning assignee processes fresh input", async () => {
    w = await world();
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
});
