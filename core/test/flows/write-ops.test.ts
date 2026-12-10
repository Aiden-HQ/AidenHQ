import { expect, test } from "bun:test";
import type { Executor, ToolResult } from "../../src/writes/index.ts";
import { sharedWorld } from "../shared-world.ts";
import { world } from "../fixture.ts";

// A box's write is one operation of its work item. A box that lost a reply, or a recovered execution, makes the same call again under
// a new step key (its step names carry the box generation); it is the write already recorded, never a second send.
const vendor: { calls: unknown[]; answer: () => Awaited<ReturnType<Executor["execute"]>> } = { calls: [], answer: () => ({ outcome: "delivered", result: { id: "m1" } }) };
const executor: Executor = { execute: async (c) => (vendor.calls.push(c.args), vendor.answer()) };
const fresh = sharedWorld(() => world({ executor }));

async function rig(name: string, calls: { step: string; epoch: string; text: string }[]) {
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent(name);
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    for (const c of calls) results.push(await a.tool(c.step, { connection: "chat", tool: "send", args: { text: c.text }, detachDelivery: true, epoch: c.epoch }));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  return { w, task, results };
}
const rows = (w: Awaited<ReturnType<typeof fresh>>, task: string) => w.q("select state from core.writes where task_id = $1 order by created_at", [task]);

test("a write whose reply was lost is not sent again by a recovery in a fresh generation", async () => {
  vendor.answer = () => ({ outcome: "delivered", result: { id: "m1" } });
  const { w, task, results } = await rig("ops-delivered", [
    { step: "mcp:box:1:r1", epoch: "box:1", text: "hello" },
    { step: "mcp:box:2:r1", epoch: "box:2", text: "hello" },
  ]);
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
  expect(vendor.calls).toHaveLength(1);
  expect(await rows(w, task)).toEqual([{ state: "delivered" }]);
});

test("an ambiguous earlier write is parked, not resent, when the call comes again", async () => {
  vendor.answer = () => ({ outcome: "unknown", why: "timed out after sending" });
  const { w, task, results } = await rig("ops-unknown", [
    { step: "mcp:box:1:r1", epoch: "box:1", text: "hello" },
    { step: "mcp:box:2:r1", epoch: "box:2", text: "hello" },
  ]);
  expect(results).toEqual([{ kind: "unknown" }, { kind: "unknown" }]);
  expect(vendor.calls).toHaveLength(1);
  expect(await rows(w, task)).toEqual([{ state: "unknown" }]);
});

test("identical calls in one generation are separate writes, and a replay in the next maps each to its own", async () => {
  vendor.answer = () => ({ outcome: "delivered", result: { id: "m1" } });
  const { w, task } = await rig("ops-repeat", [
    { step: "mcp:box:1:r1", epoch: "box:1", text: "again" },
    { step: "mcp:box:1:r2", epoch: "box:1", text: "again" },
    { step: "mcp:box:2:r1", epoch: "box:2", text: "again" },
    { step: "mcp:box:2:r2", epoch: "box:2", text: "again" },
    { step: "mcp:box:2:r3", epoch: "box:2", text: "again" },
  ]);
  // Two sent in the first generation, none by the replay of both, one more for the genuinely third call.
  expect(vendor.calls).toHaveLength(3);
  expect(await rows(w, task)).toHaveLength(3);
});

test("a write that failed sent nothing, so the same call in a later generation is a new write", async () => {
  let n = 0;
  vendor.answer = () => (n++ === 0 ? { outcome: "failed", error: "rejected" } : { outcome: "delivered", result: { id: "m2" } });
  const { w, task, results } = await rig("ops-failed", [
    { step: "mcp:box:1:r1", epoch: "box:1", text: "hello" },
    { step: "mcp:box:2:r1", epoch: "box:2", text: "hello" },
  ]);
  expect(results).toEqual([{ kind: "failed", error: "rejected" }, { kind: "ok", result: { id: "m2" } }]);
  expect(vendor.calls).toHaveLength(2);
  expect(await rows(w, task)).toEqual([{ state: "failed" }, { state: "delivered" }]);
});

test("a recovered execution of the item (its execution generation advanced) re-issuing a call is the write already made", async () => {
  vendor.answer = () => ({ outcome: "delivered", result: { id: "m1" } });
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent("ops-recovered");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    results.push(await a.tool("mcp:box:1:r1", { connection: "chat", tool: "send", args: { text: "hello" }, detachDelivery: true, epoch: "box:1" }));
    await w.q("update core.work_items set exec_gen = exec_gen + 1 where workspace_id = $1 and id = $2", [w.ws, a.item]);
    // The same box label after the recovery: only the item's execution generation tells the two apart.
    results.push(await a.tool("mcp:box:1:r2", { connection: "chat", tool: "send", args: { text: "hello" }, detachDelivery: true, epoch: "box:1" }));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
  expect(vendor.calls).toHaveLength(1);
  expect(await rows(w, task)).toEqual([{ state: "delivered" }]);
});

test("a live write recorded before the operation table is carried across the upgrade by its prepared digest", async () => {
  vendor.answer = () => ({ outcome: "delivered", result: { id: "m1" } });
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent("ops-upgrade");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    results.push(await a.tool("mcp:box:1:r1", { connection: "chat", tool: "send", args: { text: "hello" }, detachDelivery: true, epoch: "box:1" }));
    const [write] = await w.q("select id, effect_key, digest from core.writes where workspace_id = $1 and task_id = $2", [w.ws, a.task]);
    // As the migration carries a write made before it existed: raw-call digest unknown, prepared digest preserved.
    await w.q("delete from core.write_ops where workspace_id = $1 and write_id = $2", [w.ws, write.id]);
    await w.q(
      `insert into core.write_ops (workspace_id, item, epoch, digest, ordinal, step_key, prepared, write_id, legacy)
       values ($1, $2, 'pre-upgrade', $3, 1, $4, $3, $5, true)`,
      [w.ws, a.item, write.digest, write.effect_key, write.id],
    );
    results.push(await a.tool("mcp:box:2:r1", { connection: "chat", tool: "send", args: { text: "hello" }, detachDelivery: true, epoch: "box:2" }));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
  expect(vendor.calls).toHaveLength(1);
  expect(await rows(w, task)).toEqual([{ state: "delivered" }]);
  const item = (await w.q("select work_item from core.attempts where task_id = $1", [task]))[0].work_item;
  expect(await w.q("select legacy, epoch from core.write_ops where workspace_id = $1 and item = $2 order by epoch", [w.ws, item])).toEqual([
    { legacy: false, epoch: "0:box:2" },
    { legacy: true, epoch: "pre-upgrade" },
  ]);
});
