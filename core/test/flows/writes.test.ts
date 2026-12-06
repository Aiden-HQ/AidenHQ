import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { effectKey } from "../../src/engine/index.ts";
import { AttemptId, UserId, type AgentId, type TaskId } from "../../src/kinds/index.ts";
import { comment, assign, type AttemptCtx } from "../../src/work/index.ts";
import { createHash } from "node:crypto";
import { canonical, type Decider, type Executor, type ReviewHook, type ToolPorts, type ToolResult } from "../../src/writes/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

let w: World;
afterEach(async () => w?.close());

type Answer = Awaited<ReturnType<Executor["execute"]>>;
// A fake vendor that records every call it receives, raw, and answers as told.
function vendor(answer: (args: unknown) => Promise<Answer> = async () => ({ outcome: "delivered", result: { id: "m1" } })) {
  const calls: unknown[] = [];
  const executor: Executor = { execute: async (c) => (calls.push(c.args), answer(c.args)) };
  return { calls, executor };
}

async function setup(o: { access: "write" | "destructive"; signs?: string; review?: ReviewHook; execute?: Parameters<typeof vendor>[0]; tools?: ToolPorts }) {
  const v = vendor(o.execute);
  let reviews = 0;
  const seen: Parameters<ReviewHook>[0][] = [];
  const review: ReviewHook = async (r) => (reviews++, seen.push(r), o.review ? o.review(r) : { decision: "approve", reason: "fine" });
  w = await world({ executor: v.executor, review, systemTools: [{ tool: "summon.react" }], ...(o.tools ? { tools: o.tools } : {}) });
  const agent = await w.agent("mailer");
  await w.q("insert into core.tools (workspace_id, connection, tool, access, signs) values ($1, 'chat', 'send', $2, $3)", [w.ws, o.access, o.signs ?? null]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a: AttemptCtx) => {
    results.push(await a.tool("send", { connection: "chat", tool: "send", args: { text: "hello there" } }));
    await a.step("after-send", async () => void (await w.mark("after-send")));
    return {};
  });
  const task = await w.task(agent);
  return { v, agent, task, results, seen, reviews: () => reviews };
}
const writes = (task: TaskId) => w.q("select * from core.writes where task_id = $1", [task]);
const decisionOf = (task: TaskId) => until("a pending decision", async () => (await w.q("select * from core.decisions where task_id = $1", [task]))[0]);
const decide = (id: string, b: { digest: string; decision: "approve" | "reject"; by?: Decider }) =>
  w.tx((x) => w.core.writes.decide(x.tx, x.ws, id, { via: "board", by: b.by ?? { user: w.ownerId }, ...b }));
const done = (task: TaskId) => until("the attempt to end", async () => (await w.attempts(task)).find((r) => r.state !== "running"));

test("signature appended in code", async () => {
  const first = await setup({ access: "write", signs: "text" });
  const { v, task } = first;
  await done(task);
  const [row] = await writes(task);
  expect(z.object({ text: z.string() }).parse(row.args).text).toBe("hello there\n\nSent by mailer from [AidenHQ](https://aidenhq.ai)");
  expect(v.calls).toEqual([row.args]);

  w.bodies.set(first.agent, async (a) => (first.results.push(await a.tool("send", { connection: "chat", tool: "send", args: { text: "  " } })), {}));
  const t2 = await w.task(first.agent);
  await done(t2);
  expect(first.results.at(-1)).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(await writes(t2)).toEqual([]);
});

test("reversible write files no decision", async () => {
  const { v, task, reviews } = await setup({ access: "write", review: async () => ({ decision: "escalate", reason: "never asked" }) });
  await done(task);
  expect(reviews()).toBe(0);
  expect(await w.q("select 1 from core.decisions")).toEqual([]);
  expect(v.calls).toHaveLength(1);
});

test("destructive write waits for the owner, then runs once", async () => {
  const { v, task, results } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  expect((await w.q("select status, waiting_on from core.tasks where id = $1", [task]))[0]).toMatchObject({ status: "waiting_owner", waiting_on: { kind: "decision" } });
  expect(await decide(dec.id, { digest: "not-the-digest", decision: "approve" })).toMatchObject({ code: "digest_mismatch" });
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve" })).toEqual({ id: dec.id, state: "approved" });
  await done(task);
  expect(v.calls).toHaveLength(1);
  expect((await writes(task))[0].state).toBe("delivered");
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }]);
  // A decision belongs to the owner: a member and a revoked device are refused.
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve" })).toMatchObject({ code: "not_pending" });
});

test("only the owner decides", async () => {
  const { task } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  const member = (await w.q("insert into core.users (workspace_id, email, name, role) values ($1, 'm@x.test', 'M', 'member') returning id", [w.ws]))[0].id;
  const device = (await w.q("insert into core.devices (workspace_id, user_id, name, key_hash, revoked_at) values ($1, $2, 'old phone', 'h', now()) returning id", [w.ws, w.ownerId]))[0].id;
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve", by: { user: UserId.parse(member) } })).toMatchObject({ code: "not_owner" });
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve", by: { device } })).toMatchObject({ code: "not_owner" });
  expect((await decisionOf(task)).state).toBe("pending");
});

test("decision and resume commit together", async () => {
  const { v, task } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  await expect(
    w.tx(async (x) => {
      await w.core.writes.decide(x.tx, x.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: w.ownerId }, via: "board" });
      throw new Error("rolled back");
    }),
  ).rejects.toThrow("rolled back");
  await Bun.sleep(300);
  expect((await decisionOf(task)).state).toBe("pending");
  expect(v.calls).toHaveLength(0);
  expect((await w.attempts(task))[0].state).toBe("running");
});

test("ordinary comment never resumes a decision wait", async () => {
  const { v, agent, task } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  const before = (await w.pending(agent, task)).revision;
  await w.tx((x) => comment(x, task, { body: "go ahead", by: w.owner }));
  await Bun.sleep(300);
  expect((await w.q("select status from core.tasks where id = $1", [task]))[0].status).toBe("waiting_owner");
  expect(BigInt((await w.pending(agent, task)).revision)).toBe(BigInt(before) + 1n);
  expect(v.calls).toHaveLength(0);
  await decide(dec.id, { digest: dec.digest, decision: "approve" });
  await done(task);
  expect(v.calls).toHaveLength(1);
});

test("an unknown delivery is resolved only by the owner", async () => {
  const { v, task } = await setup({ access: "write", execute: async () => Promise.reject(new Error("socket hang up")) });
  const row = await until("an unknown write", async () => (await writes(task)).find((r) => r.state === "unknown"));
  await w.tx((x) => comment(x, task, { body: "did it send?", by: w.owner }));
  await Bun.sleep(300);
  expect(await w.marks("after-send")).toBe(0);
  expect(await w.tx((x) => w.core.writes.resolveUnknown(x.tx, x.ws, row.id, "delivered", { user: w.ownerId }))).toEqual({ id: row.id });
  await until("the dependent step", async () => (await w.marks("after-send")) === 1);
  expect(v.calls).toHaveLength(1);
  expect((await writes(task))[0].outcome).toEqual({ resolvedBy: "owner" });
});

test("an executor's unknown is recorded, never retried", async () => {
  const { v, task } = await setup({ access: "write", execute: async () => ({ outcome: "unknown", why: "timed out after sending" }) });
  await until("an unknown write", async () => (await writes(task)).find((r) => r.state === "unknown"));
  await Bun.sleep(500);
  expect(v.calls).toHaveLength(1);
  expect(await w.marks("after-send")).toBe(0);
  expect(await w.events("write.unknown")).toHaveLength(1);
});

test("the digest covers the rendered request", async () => {
  const tools: ToolPorts = {
    prepare: async (_ref, c) => ({ args: c.args, account: "work" }),
    render: async (_ref, c) => ({ rendered: { method: "POST", path: "/send", body: c.args } }),
    read: async () => ({ kind: "ok", result: null }),
  };
  const { task, seen } = await setup({ access: "destructive", tools });
  await done(task);
  const [row] = await writes(task);
  const digest = (o: unknown) => createHash("sha256").update(canonical(o)).digest("hex");
  expect(row.digest).toBe(digest({ connection: "chat", tool: "send", account: "work", args: row.args, rendered: row.rendered }));
  expect(row.digest).not.toBe(digest({ connection: "chat", tool: "send", account: "work", args: row.args }));
  expect(seen[0]?.write).toMatchObject({ account: "work", rendered: { method: "POST", path: "/send" } });
});

test("a system write runs once and refuses tools off the allow-list", async () => {
  const { v } = await setup({ access: "write" });
  const react = { run: "summon:1", name: "eyes", connection: "chat", tool: "summon.react", args: { emoji: "eyes" } };
  const before = v.calls.length;
  expect(await w.core.writes.systemWrite(w.ws, react)).toMatchObject({ kind: "ok" });
  expect(await w.core.writes.systemWrite(w.ws, react)).toMatchObject({ kind: "ok" });
  expect(v.calls.length - before).toBe(1);
  expect(await w.core.writes.systemWrite(w.ws, { ...react, name: "post", tool: "send" })).toMatchObject({ kind: "refused", code: "not_allowed" });
  expect(v.calls.length - before).toBe(1);
});

test("an owner write needs an owner session and records owner authority", async () => {
  const { v } = await setup({ access: "write" });
  const create = { key: "setup:slack:create-app", connection: "chat", tool: "apps.create", args: { manifest: "{}" } };
  const member = (await w.q("insert into core.users (workspace_id, email, name, role) values ($1, 'm@x.test', 'M', 'member') returning id", [w.ws]))[0].id;
  expect(await w.core.writes.ownerWrite(w.ws, { ...create, user: UserId.parse(member) })).toMatchObject({ kind: "refused", code: "not_owner" });
  expect(v.calls).toHaveLength(0);
  expect(await w.core.writes.ownerWrite(w.ws, { ...create, user: w.ownerId })).toMatchObject({ kind: "ok" });
  const [row] = await w.q("select authority, origin, state from core.writes where tool = 'apps.create'");
  expect(row).toEqual({ authority: "owner", origin: { kind: "owner", user: w.ownerId }, state: "delivered" });
  expect(v.calls).toHaveLength(1);
});

test("expired approval is refused at decide", async () => {
  const { v, task, results } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  await w.q("update core.decisions set expires_at = now() - interval '1 second' where id = $1", [dec.id]);
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve" })).toMatchObject({ code: "expired" });
  expect((await decisionOf(task)).state).toBe("expired");
  expect((await writes(task))[0].state).toBe("cancelled");
  expect(await w.events("notice.owner")).toHaveLength(1);
  await done(task);
  expect(results).toEqual([{ kind: "refused", code: "expired", why: expect.any(String) }]);
  expect(v.calls).toHaveLength(0);
});

test("decision transitions are conditional", async () => {
  const { v, task } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  expect(await decide(dec.id, { digest: dec.digest, decision: "reject" })).toEqual({ id: dec.id, state: "rejected" });
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve" })).toMatchObject({ code: "not_pending" });
  await done(task);
  expect(v.calls).toHaveLength(0);
});

test("a decision racing a reassignment never deadlocks and never sends", async () => {
  const { v, task, agent } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  const other: AgentId = await w.agent("other");
  const [decided] = await Promise.all([
    decide(dec.id, { digest: dec.digest, decision: "approve" }),
    w.tx((x) => assign(x, task, { to: { agent: other }, by: w.owner, authority: "owner" })),
  ]);
  const state = (await w.q("select state from core.decisions where id = $1", [dec.id]))[0].state;
  // Whichever commits first wins; the other changes nothing.
  if ("code" in decided) expect([decided.code, state]).toEqual(["not_pending", "cancelled"]);
  else expect(state).toBe("approved");
  await until("the old run to stop", async () => (await w.attempts(task)).find((r) => r.agent_id === agent && r.state !== "running"));
  await Bun.sleep(300);
  expect(v.calls).toHaveLength(0);
});

test("a recent claim from another attempt of the item is left to its sender", async () => {
  const { v, agent } = await setup({ access: "write" });
  const task = await w.task(agent, { title: "replayed" });
  await done(task);
  const item = `work:${agent}:${task}:9`;
  const [older, newer] = [crypto.randomUUID(), crypto.randomUUID()];
  await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [w.ws, item, agent, task]);
  for (const [id, state] of [[older, "superseded"], [newer, "running"]])
    await w.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence) values ($1, $2, $3, $4, $2, $5, 'owner', $6, 1)", [w.ws, id, agent, task, item, state]);
  await w.q("update core.pending set live_run = $3 where agent_id = $1 and task_id = $2", [agent, task, newer]);
  const call = { connection: "chat", tool: "send", args: { text: "once" } };
  const digest = createHash("sha256").update(canonical({ connection: call.connection, tool: call.tool, args: call.args })).digest("hex");
  await w.q(
    "insert into core.writes (workspace_id, attempt_id, claimed_by, task_id, agent_id, connection, tool, args, digest, effect_key, authority, state) values ($1, $2, $2, $3, $4, 'chat', 'send', $5, $6, $7, 'owner', 'sending')",
    [w.ws, older, task, agent, JSON.stringify(call.args), digest, effectKey(item, "send")],
  );
  const before = v.calls.length;
  const step = journalStep();
  const tool = w.core.writes.toolStep({ ws: w.ws, agent, task, attempt: AttemptId.parse(newer), fence: 1, authority: "owner", item, runId: newer, origKey: item, agentName: "mailer", inputs: [], step, waitFor: async () => "expired" });
  expect(await tool("send", call)).toMatchObject({ kind: "refused", code: "in_flight" });
  expect((await w.q("select state from core.writes where effect_key = $1", [effectKey(item, "send")]))[0].state).toBe("sending");
  expect(v.calls.length).toBe(before);
});

const journalStep =
  () =>
  async <T>(_name: string, fn: () => Promise<T>): Promise<T> =>
    fn();
