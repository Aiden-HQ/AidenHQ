import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { comment, assign, type AttemptCtx } from "../../src/work/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

let w: World;
afterEach(async () => w?.close());

// A fake vendor that records every call it receives, raw, and answers as told.
function vendor(answer: (args: unknown) => Promise<{ ok: true; result: unknown } | { ok: false; error: string }> = async () => ({ ok: true, result: { id: "m1" } })) {
  const calls: unknown[] = [];
  return { calls, executor: { execute: async (c: { args: unknown }) => (calls.push(c.args), answer(c.args)) } };
}

async function setup(o: { access: "write" | "destructive"; signs?: string; review?: ReviewHook; execute?: Parameters<typeof vendor>[0] }) {
  const v = vendor(o.execute);
  let reviews = 0;
  const review: ReviewHook = async (r) => (reviews++, o.review ? o.review(r) : { decision: "approve", reason: "fine" });
  w = await world({ executor: v.executor, review });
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
  return { v, agent, task, results, reviews: () => reviews };
}
const writes = (task: TaskId) => w.q("select * from core.writes where task_id = $1", [task]);
const decisionOf = (task: TaskId) => until("a pending decision", async () => (await w.q("select * from core.decisions where task_id = $1", [task]))[0]);
const decide = (id: string, b: { digest: string; decision: "approve" | "reject"; by?: { user: string } | { device: string } }) =>
  w.tx((x) => w.core.writes.decide(x.tx, x.ws, id, { via: "board", by: b.by ?? { user: w.owner.user }, ...b }));
const done = (task: TaskId) => until("the attempt to end", async () => (await w.attempts(task)).find((r) => r.state !== "running"));

test("signature appended in code", async () => {
  const { v, task } = await setup({ access: "write", signs: "text" });
  await done(task);
  const [row] = await writes(task);
  expect(z.object({ text: z.string() }).parse(row.args).text).toBe("hello there\n\nSent by mailer from [AidenHQ](https://aidenhq.ai)");
  expect(v.calls).toEqual([row.args]);

  const empty = await setup({ access: "write", signs: "text" });
  w.bodies.set(empty.agent, async (a) => (empty.results.push(await a.tool("send", { connection: "chat", tool: "send", args: { text: "  " } })), {}));
  const t2 = await w.task(empty.agent);
  await done(t2);
  expect(empty.results.at(-1)).toMatchObject({ kind: "refused", code: "bad_args" });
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
  const device = (await w.q("insert into core.devices (workspace_id, user_id, name, key_hash, revoked_at) values ($1, $2, 'old phone', 'h', now()) returning id", [w.ws, w.owner.user]))[0].id;
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve", by: { user: member } })).toMatchObject({ code: "not_owner" });
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve", by: { device } })).toMatchObject({ code: "not_owner" });
  expect((await decisionOf(task)).state).toBe("pending");
});

test("decision and resume commit together", async () => {
  const { v, task } = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const dec = await decisionOf(task);
  await expect(
    w.tx(async (x) => {
      await w.core.writes.decide(x.tx, x.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: w.owner.user }, via: "board" });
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
  await w.tx((x) => comment(x, task, { body: "go ahead", by: w.owner, authority: "owner" }));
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
  // A decision elsewhere and an owner comment do not end this wait.
  const other = await setup({ access: "destructive", review: async () => ({ decision: "escalate", reason: "x" }) });
  void other;
  await w.tx((x) => comment(x, task, { body: "did it send?", by: w.owner, authority: "owner" }));
  await Bun.sleep(300);
  expect(await w.marks("after-send")).toBe(0);
  expect(await w.tx((x) => w.core.writes.resolveUnknown(x.tx, x.ws, row.id, "delivered", { user: w.owner.user }))).toEqual({ id: row.id });
  await until("the dependent step", async () => (await w.marks("after-send")) === 1);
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
  const other: AgentId = await w.agent("other");
  await w.tx((x) => assign(x, task, { to: { agent: other }, by: w.owner, authority: "owner" }));
  expect(await decide(dec.id, { digest: dec.digest, decision: "approve" })).toMatchObject({ code: "not_pending" });
  expect((await decisionOf(task)).state).toBe("cancelled");
  expect(v.calls).toHaveLength(0);
});
