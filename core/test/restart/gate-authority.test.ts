import { afterEach, expect, test } from "bun:test";
import { until } from "../until.ts";
import { gateWaits } from "./gate-kit.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

const { ended, pendingDecision, writeIn, writeOf } = gateWaits(() => g);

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
