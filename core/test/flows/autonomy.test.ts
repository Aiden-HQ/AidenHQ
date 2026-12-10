import { afterEach, expect, test } from "bun:test";
import { gateOf, type Change } from "../../src/settings/index.ts";
import type { Executor, ReviewHook, SendGate, ToolResult } from "../../src/writes/index.ts";
import { WriteId, type AgentId, type TaskId } from "../../src/kinds/index.ts";
import { until } from "../until.ts";
import { settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

let w: SettingsWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
const set = (key: string, value: unknown, base: number): Change => ({ subject: { kind: "setting", key }, value, base });

// A world with a vendor `chat` connection (`send` reversible, `drop` destructive), a scripted reviewer and an executor
// that records every call.
async function open(o: { verdict?: "approve" | "reject" | "escalate"; onReview?: () => Promise<void>; gate?: SendGate } = {}) {
  const calls: unknown[] = [];
  const executor: Executor = { execute: async (c) => (calls.push(c.args), { outcome: "delivered", result: { ok: true } }) };
  const reviewed: string[] = [];
  const review: ReviewHook = async (r) => {
    reviewed.push(r.write.tool);
    await o.onReview?.();
    return { decision: o.verdict ?? "approve", reason: "looks fine" };
  };
  const x = (w = await settingsWorld({ executor, review, ...(o.gate ? { gate: o.gate } : {}) }));
  const agent = await x.agent("mailer");
  await x.tool("chat", "send", "write");
  await x.tool("chat", "drop", "destructive");
  await x.grantTools(agent, "chat", ["send", "drop"]);
  return { x, agent, calls, reviewed };
}
const autonomy = async (x: SettingsWorld, v: string) => {
  const r = await x.s.ownerSave(x.ws, x.ownerId, [set("autonomy", v, await x.rev("setting:autonomy"))], "board");
  if ("kind" in r) throw new Error(r.why);
};
async function write(x: SettingsWorld, agent: AgentId, tool: "send" | "drop", detach = false) {
  const results: ToolResult[] = [];
  x.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("w", { connection: "chat", tool, args: { text: "hi" }, detachDelivery: detach })), { reply: "done" }));
  const task = await x.task(agent);
  return { task, results };
}
const pending = (x: SettingsWorld, task: TaskId) =>
  until("a pending decision", async () => (await x.q("select d.* from core.decisions d join core.writes w on w.id = d.write_id where d.state = 'pending' and (w.task_id = $1 or w.wait_task is not null)", [task]))[0]);

test("gateOf follows the table", () => {
  expect(gateOf("write", "full")).toBe("run");
  expect(gateOf("destructive", "full")).toBe("review");
  expect(gateOf("write", "tier0")).toBe("run");
  expect(gateOf("destructive", "tier0")).toBe("review_then_owner");
  expect(gateOf("write", "off")).toBe("review_then_owner");
  expect(gateOf("destructive", "off")).toBe("review_then_owner");
});

test("autonomy off sends a reversible write to the owner after the reviewer", async () => {
  const { x, agent, calls, reviewed } = await open();
  await autonomy(x, "off");
  const { task } = await write(x, agent, "send");
  const dec = await pending(x, task);
  expect(reviewed).toEqual(["send"]);
  expect(calls).toEqual([]);
  await x.tx((t) => x.core.writes.decide(t.tx, t.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: x.ownerId }, via: "board" }));
  await x.settled(task);
  expect(calls).toHaveLength(1);
});

test("autonomy off: a reviewer reject is final", async () => {
  const { x, agent, calls } = await open({ verdict: "reject" });
  await autonomy(x, "off");
  const { task, results } = await write(x, agent, "send");
  await x.settled(task);
  expect(results[0]).toMatchObject({ kind: "refused", code: "rejected" });
  expect(await x.q("select * from core.decisions")).toEqual([]);
  expect(calls).toEqual([]);
});

test("tier0 runs reversible writes and holds destructive ones for the owner", async () => {
  const { x, agent, calls, reviewed } = await open();
  await autonomy(x, "tier0");
  const send = await write(x, agent, "send");
  await x.settled(send.task);
  expect(calls).toHaveLength(1);
  expect(reviewed).toEqual([]);
  const drop = await write(x, agent, "drop");
  await pending(x, drop.task);
  expect(reviewed).toEqual(["drop"]);
  expect(calls).toHaveLength(1);
});

test("a reversible write filed at full waits after autonomy drops", async () => {
  // The owner lowers autonomy after the intent is recorded, just before the claim: the claim's own transaction reads it.
  const hold: { lower: boolean; x?: SettingsWorld } = { lower: false };
  const gate: SendGate = async (tx, ws, wr) => {
    const x = hold.x;
    if (!x) throw new Error("no world");
    if (hold.lower) {
      hold.lower = false;
      await autonomy(x, "off");
    }
    return x.s.gate(tx, ws, wr);
  };
  const { x, agent, calls } = await open({ gate });
  hold.x = x;
  hold.lower = true;
  const { task } = await write(x, agent, "send");
  const dec = await pending(x, task);
  expect(dec.reason).toContain("autonomy");
  expect(calls).toEqual([]);
  // From owner chat (detached) the call answers at once and a self-task holds the decision.
  const chat = await write(x, agent, "send", true);
  await x.settled(chat.task);
  expect(JSON.stringify(chat.results[0])).toContain("awaiting_owner");
  const [held] = await x.q("select t.status, t.waiting_on from core.writes x join core.tasks t on t.id = x.wait_task where x.task_id = $1", [chat.task]);
  expect(held).toMatchObject({ status: "waiting_owner", waiting_on: { kind: "decision" } });
  expect(calls).toEqual([]);
});

test("autonomy off re-gates an approved write before it is sent", async () => {
  // The reviewer approves a destructive write at full; before the claim (a restart resumes here the same way) the owner
  // saves off. The claim's recheck sends it to the owner; the vendor hears nothing until the owner approves.
  let x: SettingsWorld | undefined;
  const opened = await open({ onReview: async () => x && autonomy(x, "off") });
  x = opened.x;
  const { task } = await write(x, opened.agent, "drop");
  const dec = await pending(x, task);
  expect(dec.reason).toContain("autonomy");
  expect(opened.calls).toEqual([]);
  const ws = x.ws;
  const owner = x.ownerId;
  await x.tx((t) => opened.x.core.writes.decide(t.tx, ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: owner }, via: "board" }));
  await x.settled(task);
  expect(opened.calls).toHaveLength(1);
});

test("an agent cannot lower autonomy's guard", async () => {
  const { x, agent } = await open();
  await x.grantTools(agent, "core", ["change_authority"]);
  x.bodies.set(agent, async (ctx) => (await ctx.tool("c", { connection: "core", tool: "change_authority", args: { changes: [set("autonomy", "full", 0)] } }), {}));
  const task = await x.task(agent);
  await pending(x, task);
  expect(await x.q("select * from core.revisions")).toEqual([]);
});

test("max_parallel holds admission and a raised cap starts the held row", async () => {
  const { x, agent } = await open();
  const cap = { kind: "agent" as const, agent, field: "max_parallel" as const };
  await x.s.ownerSave(x.ws, x.ownerId, [{ subject: cap, value: 2, base: 0 }], "board");
  const gate = Promise.withResolvers<void>();
  x.bodies.set(agent, async () => (await gate.promise, {}));
  const tasks = await Promise.all([x.task(agent), x.task(agent), x.task(agent)]);
  await until("two running", async () => (await x.q("select count(*)::int as n from core.attempts where agent_id = $1 and state = 'running'", [agent]))[0].n === 2);
  const held = await x.q("select task_id from core.pending where agent_id = $1 and live_run is null and revision > acked", [agent]);
  expect(held).toHaveLength(1);
  await x.s.ownerSave(x.ws, x.ownerId, [{ subject: cap, value: 3, base: 1 }], "board");
  await x.core.pass();
  await until("three running", async () => (await x.q("select count(*)::int as n from core.attempts where agent_id = $1 and state = 'running'", [agent]))[0].n === 3);
  gate.resolve();
  for (const t of tasks) await x.settled(t);
});

// An attempt the owned loop left suspended on its own write's decision is resumed by the box body through the write record:
// a delivered send is its result, and an unknown one goes to a self-task, as a detached call's does.
for (const lost of [false, true]) {
  test(`an attempt's own approved write resumes through the write record${lost ? ", its unknown delivery recorded and left unknown" : ""}`, async () => {
    const calls: unknown[] = [];
    const executor: Executor = { execute: async (c) => (calls.push(c.args), lost ? { outcome: "unknown", why: "socket hang up" } : { outcome: "delivered", result: { ok: true } }) };
    const x = (w = await settingsWorld({ executor, review: async () => ({ decision: "approve", reason: "looks fine" }) }));
    const agent = await x.agent("mailer");
    await x.tool("chat", "send", "write");
    await x.grantTools(agent, "chat", ["send"]);
    await autonomy(x, "off");
    const results: ToolResult[] = [];
    let id: WriteId | undefined;
    x.bodies.set(agent, async (ctx) => {
      if (!id) return (await ctx.tool("w", { connection: "chat", tool: "send", args: { text: "hi" } }), { reply: "done" });
      results.push(await ctx.tool("resume", { resume: id }));
      return { reply: "done" };
    });
    const task = await x.task(agent);
    const dec = await pending(x, task);
    const [held] = await x.q("select id, wait_task from core.writes where task_id = $1", [task]);
    expect(held?.wait_task).toBeNull();
    id = WriteId.parse(held?.id);
    // The attempt is parked on the decision before it is approved: it then resumes through the write record, never past it.
    await until("the attempt is parked on the decision", async () => (await x.q("select 1 from absurd.t_runs where state = 'sleeping'")).length > 0 || undefined);
    await x.tx((t) => x.core.writes.decide(t.tx, t.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: x.ownerId }, via: "board" }));
    await x.settled(task);
    expect(calls).toHaveLength(1);
    const [after] = await x.q("select state, wait_task from core.writes where id = $1", [id]);
    if (lost) {
      expect(results[0]).toEqual({ kind: "unknown" });
      expect(after?.state).toBe("unknown");
      expect(after?.wait_task).toBeNull();
    } else {
      expect(results[0]).toMatchObject({ kind: "ok" });
      expect(after?.state).toBe("delivered");
    }
  });
}
