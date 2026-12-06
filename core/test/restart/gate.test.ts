import { afterEach, expect, test } from "bun:test";
import type { TaskId } from "../../src/kinds/index.ts";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

const STEPS = ["model#1", "read#1", "model#2", "read#2", "model#3"];
const ended = (task: TaskId) => until("the attempt to end", async () => (await g?.attempt(task))?.find((r) => r.state !== "running"), 30_000);

test("kill mid-step resumes", async () => {
  g = await gate();
  for (let trial = 0; trial < 10; trial++) {
    await g.q("truncate public.test_counts, public.test_markers");
    const at = STEPS[Math.floor(Math.random() * STEPS.length)] ?? "model#1";
    const release = await g.hold(`w:${at}`);
    const first = await g.start();
    const task = await g.task(`steps5 trial ${trial}`);
    await g.marker(`in:w:${at}`);
    const [run] = await g.attempt(task);
    await g.kill(first);
    // The kill landed inside the step: the first process left no checkpoint for it.
    expect(await g.q("select 1 from absurd.c_runs where task_id = $1 and checkpoint_name = $2", [run.id, at])).toEqual([]);
    await release();
    const second = await g.start();
    const done = await ended(task);
    expect([trial, done.state]).toEqual([trial, "done"]);
    const counts = await g.counts();
    expect(STEPS.map((s) => counts[s])).toEqual(STEPS.map((s) => (s === at ? 2 : 1)));
    const p = (await g.q("select revision, acked from core.pending where task_id = $1", [task]))[0];
    expect(p.acked).toBe(p.revision);
    await g.stop(second);
  }
}, 120_000);

const writeOf = (task: TaskId) => until("the write", async () => (await g?.q("select * from core.writes where task_id = $1", [task]))?.[0]);
const writeIn = (task: TaskId, state: string) => until(`a ${state} write`, async () => (await g?.q("select * from core.writes where task_id = $1 and state = $2", [task, state]))?.[0], 30_000);
const pendingDecision = (task: TaskId) => until("a pending decision", async () => (await g?.q("select * from core.decisions where task_id = $1 and state = 'pending'", [task]))?.[0], 30_000);

test("crash after send never re-sends", async () => {
  g = await gate();
  for (let trial = 0; trial < 10; trial++) {
    await g.q("truncate public.test_markers");
    const release = await g.hold("w:after-vendor:send");
    const first = await g.start();
    const task = await g.task(`send trial ${trial}`);
    await g.marker("in:w:after-vendor:send");
    await g.kill(first);
    await release();
    const second = await g.start();
    await writeIn(task, "unknown");
    await until("the owner sees the delivery", async () => (await g?.q("select 1 from core.tasks where id = $1 and waiting_on->>'kind' = 'delivery'", [task]))?.length === 1, 30_000);
    expect([trial, await g.vendorCalls(), (await g.counts())["after-send"]]).toEqual([trial, trial + 1, undefined]);
    await g.stop(second);
  }
}, 180_000);

test("killed before the claim sends exactly once", async () => {
  g = await gate();
  // The claim's transaction holds no injected code, so this latch is a trigger on the claim itself.
  await g.db.owner.pool.query(`create function public.before_claim() returns trigger language plpgsql as $$ begin
      perform pg_advisory_lock(hashtext('latch:w:before-claim')); perform pg_advisory_unlock(hashtext('latch:w:before-claim')); return new; end $$;
    create trigger before_claim before update on core.writes for each row when (new.state = 'sending') execute function public.before_claim()`);
  const release = await g.hold("w:before-claim");
  const first = await g.start();
  const task = await g.task("send once");
  await g.waitingOn("w:before-claim");
  await g.kill(first);
  expect((await writeOf(task)).state).toBe("intent");
  await release();
  await g.start();
  await writeIn(task, "delivered");
  expect(await g.vendorCalls()).toBe(1);
}, 60_000);

test("killed after the claim resolves unknown, not resent", async () => {
  g = await gate();
  for (const status of ["", "failed"]) {
    const release = await g.hold("w:after-claim:send");
    const first = await g.start();
    const task = await g.task(`send after claim ${status}`);
    await g.marker("in:w:after-claim:send");
    await g.kill(first);
    await release();
    const second = await g.start({ STATUS: status });
    await writeIn(task, status ? "failed" : "unknown");
    expect(await g.vendorCalls()).toBe(0);
    await g.stop(second);
    await g.q("truncate public.test_markers");
  }
}, 60_000);

test("stale authority refused", async () => {
  g = await gate();
  const other = (await g.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'other', 'Other', 'fake') returning id", [g.ws]))[0].id;
  await g.start();
  const { assign } = await import("../../src/work/index.ts");
  // (a) reassigned through assign: the run and its decision are cancelled, and the approval is refused.
  const a = await g.task("drop a");
  let dec = await pendingDecision(a);
  await g.tx((w) => assign(w, a, { to: { agent: other }, by: g!.owner, authority: "owner" }));
  expect(await g.tx((w) => g!.writes.decide(w.tx, w.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: g!.ownerId }, via: "board" }))).toMatchObject({ code: "not_pending" });
  // (a') reassigned behind assign's back: the approval commits and the resumed run is refused before its effect.
  const a2 = await g.task("drop a-prime");
  dec = await pendingDecision(a2);
  await g.q("update core.tasks set assignee_agent_id = $2, status = 'open', waiting_on = null where id = $1", [a2, other]);
  expect(await g.tx((w) => g!.writes.decide(w.tx, w.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: g!.ownerId }, via: "board" }))).toMatchObject({ state: "approved" });
  expect((await ended(a2)).why).toBe("stale_authority");
  expect((await writeOf(a2)).state).toBe("intent");
  // (b) the grant revoked while the decision waits: the resumed effect's own authorize refuses the claim.
  const b = await g.task("drop b");
  dec = await pendingDecision(b);
  await g.q("delete from core.grants where agent_id = $1 and tool = 'drop'", [g.agent]);
  await g.tx((w) => g!.writes.decide(w.tx, w.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: g!.ownerId }, via: "board" }));
  await writeIn(b, "refused");
  expect(await g.vendorCalls()).toBe(0);
  // (c) reassigned while the body is inside its last step: finish changes nothing; the new assignee runs and acks.
  const release = await g.hold("w:work");
  const c = await g.task("last c");
  await g.marker("in:w:work");
  await g.tx((w) => assign(w, c, { to: { agent: other }, by: g!.owner, authority: "owner" }));
  await release();
  await until("the new assignee to finish", async () => (await g?.q("select 1 from core.attempts where task_id = $1 and agent_id = $2 and state = 'done'", [c, other]))?.length === 1, 30_000);
  await Bun.sleep(500);
  const mine = (await g.attempt(c)).filter((r) => r.agent_id === g!.agent);
  expect(mine.map((r) => r.state)).toEqual(["superseded"]);
  expect(await g.q("select 1 from core.comments where task_id = $1 and author->>'agent' = $2", [c, g.agent])).toEqual([]);
  expect(await g.q("select 1 from events.log where kind = 'attempt.done' and actor->>'attempt' = $1", [mine[0].id])).toEqual([]);
  const p = (await g.q("select revision, acked from core.pending where task_id = $1 and agent_id = $2", [c, other]))[0];
  expect(p.acked).toBe(p.revision);
}, 90_000);

test("expired approval submitted while workers are down", async () => {
  g = await gate();
  const first = await g.start({ DECISION_EXPIRY: "2" });
  const task = await g.task("drop expiring");
  const dec = await pendingDecision(task);
  await g.stop(first);
  await Bun.sleep(3000);
  expect(await g.tx((w) => g!.writes.decide(w.tx, w.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: g!.ownerId }, via: "board" }))).toMatchObject({ code: "expired" });
  expect((await g.q("select state from core.decisions where id = $1", [dec.id]))[0].state).toBe("expired");
  expect((await writeOf(task)).state).toBe("cancelled");
  expect(await g.q("select 1 from events.log where kind = 'notice.owner'")).toHaveLength(1);
  await g.start({ DECISION_EXPIRY: "2" });
  expect((await ended(task)).state).toBe("done");
  expect(await g.vendorCalls()).toBe(0);
  expect((await g.q("select body from core.comments where task_id = $1 and body like '%refused%'", [task])).length).toBe(1);
}, 60_000);

test("external reply carries no owner authority", async () => {
  g = await gate();
  await g.q("update core.tools set needs_owner = true where tool = 'send'");
  await g.start();
  const task = await g.task("reply needs the owner");
  await ended(task);
  const { comment } = await import("../../src/work/index.ts");
  await g.tx((w) => comment(w, task, { body: "send it now", by: { kind: "connector", connection: "slack", externalId: "U9", attestedOwner: true } }));
  await until("the reply attempt", async () => (await g?.attempt(task))?.filter((r) => r.state === "done").length === 2, 30_000);
  expect((await g.q("select body from core.comments where task_id = $1 and body like '%needs_owner_authority%'", [task])).length).toBe(1);
  expect(await g.vendorCalls()).toBe(0);
}, 60_000);
