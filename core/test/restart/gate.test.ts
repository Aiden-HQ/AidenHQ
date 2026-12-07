import { afterEach, expect, test } from "bun:test";
import type { TaskId } from "../../src/kinds/index.ts";
import { SILENT, supervise } from "../../src/proc/index.ts";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

const STEPS = ["model#1", "read#1", "model#2", "read#2", "model#3"];
const ended = (task: TaskId, ms = 30_000) => until("the attempt to end", async () => (await g?.attempt(task))?.find((r) => r.state !== "running"), ms);

test("kill mid-step resumes", async () => {
  g = await gate();
  // Every step once, in order: a kill lands in each of them.
  for (const [trial, at] of STEPS.entries()) {
    await g.q("truncate public.test_counts, public.test_markers");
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
}, 60_000);

const writeOf = (task: TaskId) => until("the write", async () => (await g?.q("select * from core.writes where task_id = $1", [task]))?.[0]);
const writeIn = (task: TaskId, state: string) => until(`a ${state} write`, async () => (await g?.q("select * from core.writes where task_id = $1 and state = $2", [task, state]))?.[0], 30_000);
const pendingDecision = (task: TaskId) => until("a pending decision", async () => (await g?.q("select * from core.decisions where task_id = $1 and state = 'pending'", [task]))?.[0], 30_000);

test("crash after send never re-sends", async () => {
  g = await gate();
  for (let trial = 0; trial < 2; trial++) {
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
}, 60_000);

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
  // The decision's opening notice, then one expiry alert.
  expect((await g.q("select body->>'kind' as kind from events.log where kind = 'notice.owner' order by position")).map((r) => r.kind)).toEqual(["decision", "alert"]);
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

test("expired attempt is fenced at result, write and token", async () => {
  g = await gate();
  const { createIdentity } = await import("../../src/identity/index.ts");
  const { authorize } = await import("../../src/policy/index.ts");
  const ids = createIdentity(g.db.store, () => "test-secret-0123456789-0123456789-0123456789");
  const releaseA = await g.hold("A:work");
  const releaseB = await g.hold("B:work");
  await g.start({ WORKER: "A" });
  const task = await g.task("last fenced");
  await g.marker("in:A:work");
  await g.start({ WORKER: "B" });
  await g.marker("in:B:work");
  // While B still runs: the row is B's, and every move by A's fence is refused because of the fence alone.
  const [row] = await g.attempt(task);
  expect(row.state).toBe("running");
  expect(row.fence).toBeGreaterThan(1);
  const a = { ws: g.ws, agent: g.agent, task, attempt: row.id, fence: 1, authority: "owner" as const };
  expect(await g.db.store.tx((tx) => authorize(tx, a, { connection: "t", tool: "send" }, { dayUsd: 100, monthUsd: 1000 }))).toMatchObject({ code: "stale_authority" });
  expect(await g.db.store.tx((tx) => ids.verifyAgentToken(tx, ids.mintAgentToken(row.id, 1)))).toBeUndefined();
  expect(await g.db.store.tx((tx) => ids.verifyAgentToken(tx, ids.mintAgentToken(row.id, row.fence)))).toMatchObject({ attempt: row.id });
  // A, released while B holds the run, cannot finish it.
  await releaseA();
  await Bun.sleep(1000);
  expect(await g.q("select 1 from events.log where kind = 'attempt.done'")).toEqual([]);
  expect((await g.attempt(task))[0].state).toBe("running");
  await releaseB();
  expect((await ended(task)).state).toBe("done");
  expect(await g.q("select 1 from events.log where kind = 'attempt.done' and task_id = $1", [task])).toHaveLength(1);
}, 60_000);

// Absurd's lease timer shares the worker's event loop, so a synchronously blocked loop needs a watchdog in another
// process: the child pings over IPC (`pingParent`), and silence for two leases gets it killed and restarted.
function watchdog(cmd: string[], o: { leaseSeconds: number; env?: Record<string, string> }) {
  const kills: { at: number; pid: number }[] = [];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...o.env })) if (v !== undefined) env[k] = v;
  const sup = supervise({ name: "engine", argv: cmd, env, cwd: process.cwd(), livenessMs: o.leaseSeconds * 1000, backoff: { firstMs: 1000, maxMs: 30_000 }, ipc: "node" });
  let pid = sup.pid();
  sup.on("up", () => {
    pid = sup.pid();
  });
  sup.on("down", (why) => {
    if (why === SILENT && pid !== undefined) kills.push({ at: Date.now(), pid });
  });
  return { kills, pid: () => sup.pid(), stop: () => sup.stop() };
}

test("blocked loop is killed from outside the worker", async () => {
  g = await gate();
  const sup = watchdog(["bun", g.workerFile], { leaseSeconds: 2, env: g.workerEnv({ BLOCK_MS: "10000" }) });
  try {
    const task = await g.task("block once");
    await g.marker("in:block");
    const blockedAt = Date.now();
    const pid = sup.pid();
    await until("the watchdog's kill", async () => sup.kills.length > 0, 7_000);
    expect(sup.kills[0]?.at).toBeLessThan(blockedAt + 7_000);
    await until("a new worker", async () => sup.pid() !== pid);
    expect((await ended(task)).state).toBe("done");
    expect((await g.counts())["before-block"]).toBe(1);
    expect(await g.q("select 1 from core.tasks where title = 'after the block'")).toHaveLength(1);
  } finally {
    await sup.stop();
  }
}, 60_000);

test("healthy async work is never killed", async () => {
  g = await gate();
  const sup = watchdog(["bun", g.workerFile], { leaseSeconds: 3, env: g.workerEnv({ ASYNC_MS: "20000", LEASE_SECONDS: "3" }) });
  try {
    await until("the worker to start", async () => (await g?.q("select 1 from public.test_markers where name like 'ready:%'"))?.length === 1, 20_000);
    const pid = sup.pid();
    const task = await g.task("block slowly");
    expect((await ended(task, 90_000)).state).toBe("done");
    expect([sup.kills.length, sup.pid(), (await g.attempt(task)).length]).toEqual([0, pid, 1]);
  } finally {
    await sup.stop();
  }
}, 120_000);

// Process A parks; while no worker runs, the run is marked as spawned by an older contract, so B replaces it.
async function parkThenReplace(title: string, parked: (task: TaskId) => Promise<void>, meanwhile: (task: TaskId) => Promise<void>) {
  if (!g) throw new Error("no gate");
  const a = await g.start();
  const task = await g.task(title);
  await parked(task);
  await g.stop(a);
  await meanwhile(task);
  const [run] = await g.attempt(task);
  await g.db.owner.pool.query("update absurd.t_runs set params = jsonb_set(params, '{contract}', '0') where task_id = $1", [run.id]);
  const b = await g.start();
  await until("the successor to finish", async () => (await g?.attempt(task))?.some((r) => r.id !== run.id && r.state === "done") || undefined, 30_000);
  await g.stop(b);
  return { task, old: run.id };
}

test("old approval survives incompatible deployment", async () => {
  g = await gate();
  for (const decision of ["approve", "reject"] as const) {
    await g.q("truncate public.test_counts, public.vendor_calls");
    const { task, old } = await parkThenReplace(`drop ${decision}`, async (t) => void (await pendingDecision(t)), async (t) => {
      const dec = (await g!.q("select * from core.decisions where task_id = $1", [t]))[0];
      expect(await g!.tx((w) => g!.writes.decide(w.tx, w.ws, dec.id, { digest: dec.digest, decision, by: { user: g!.ownerId }, via: "board" }))).toMatchObject({ id: dec.id });
    });
    const runs = await g.q("select completed_payload from absurd.t_runs where task_id = $1", [old]);
    expect(runs[0]?.completed_payload).toMatchObject({ incompatible: true });
    expect([decision, (await g.q("select 1 from core.decisions where task_id = $1", [task])).length, (await g.q("select 1 from core.writes where task_id = $1", [task])).length]).toEqual([decision, 1, 1]);
    expect([decision, await g.vendorCalls(), (await g.counts())["after-send"]]).toEqual([decision, decision === "approve" ? 1 : 0, 1]);
  }
  // A delivered write and an owner reply whose engine event was pruned both carry over to the successor's fresh journal.
  await g.q("truncate public.test_counts, public.vendor_calls");
  const { comment } = await import("../../src/work/index.ts");
  const { task } = await parkThenReplace("sendask carried", async (t) => {
    await until("the reply wait", async () => (await g?.q("select 1 from core.tasks where id = $1 and waiting_on->>'kind' = 'reply'", [t]))?.length === 1, 30_000);
  }, async (t) => {
    await g!.tx((w) => comment(w, t, { body: "the first one", by: g!.owner }));
    await g!.db.owner.pool.query("delete from absurd.e_runs");
  });
  expect([await g.vendorCalls(), (await g.counts())["after-ask"]]).toEqual([1, 1]);
  expect(await g.q("select body from core.comments where task_id = $1 and body like '%the first one%' and author->>'kind' = 'agent'", [task])).toHaveLength(1);
}, 120_000);

test("captured slack message survives a kill", async () => {
  g = await gate();
  const intakeTask = await g.task("intake inbox");
  await g.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, '{slack}')", [g.ws, g.agent, intakeTask]);
  const fixture = (await import("../fixtures/slack-message.json", { with: { type: "json" } })).default;
  // The child task's insert is the seam: a trigger holds it, uncommitted, until the worker is killed.
  await g.db.owner.pool.query(`create function public.hold_insert() returns trigger language plpgsql as $$ begin
      perform pg_advisory_lock(hashtext('latch:w:createTask')); perform pg_advisory_unlock(hashtext('latch:w:createTask')); return new; end $$;
    create trigger hold_insert before insert on core.tasks for each row when (new.title <> 'intake inbox') execute function public.hold_insert()`);
  const first = await g.start();
  await ended(intakeTask);
  const release = await g.hold("w:createTask");
  const { append } = await import("../../src/events/index.ts");
  const { Actor } = await import("../../src/kinds/index.ts");
  const e = fixture.input;
  await g.tx((w) => append(w.tx, w.ws, { source: e.source, sourceId: e.sourceId, kind: e.kind, actor: Actor.parse(e.actor), body: e.body }));
  await g.waitingOn("w:createTask");
  await g.kill(first);
  await release();
  await g.start();
  await until("Intake's second attempt", async () => (await g?.q("select 1 from core.attempts where task_id = $1 and state = 'done'", [intakeTask]))?.length === 2, 30_000);
  expect(await g.q("select 1 from core.tasks where title = $1", [e.body.text])).toHaveLength(1);
  expect(await g.q("select 1 from events.log where kind = 'attempt.done' and task_id = $1", [intakeTask])).toHaveLength(2);
  expect(await g.q("select 1 from core.inputs where task_id = $1 and key like 'event:%'", [intakeTask])).toHaveLength(1);
  const [sub] = await g.q("select position from core.subscriptions where owner_kind = 'agent'");
  const [ev] = await g.q("select position from events.log where source = $1", [e.source]);
  expect(BigInt(sub.position)).toBeGreaterThanOrEqual(BigInt(ev.position));
}, 60_000);
