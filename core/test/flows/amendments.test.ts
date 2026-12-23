import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { effectKey } from "../../src/engine/index.ts";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import { billedCall, PolicyRefused, releaseUnstarted, reserveKeyed, settle, stampGeneration, type Limits } from "../../src/policy/index.ts";
import { openStore, type Store } from "../../src/store/index.ts";
import { assign, close, comment, createTask, retry, startScheduler, type AttemptCtx } from "../../src/work/index.ts";
import type { Executor, ReviewHook, SendGate, ToolResult } from "../../src/writes/index.ts";
import { withDb } from "../harness.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

let w: World | undefined;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const c of cleanups.splice(0).reverse()) await c();
});
const DAY = 86_400_000;
const latch = () => Promise.withResolvers<void>();
const Out = z.object({ say: z.string() });

// ---- Spend: billedCall, the task cap, keyed reservations, install-wide limits, stamp and release.

// A workspace with one agent running one attempt on each of `tasks` open tasks.
async function spendFixture(store: Store, tasks = 1) {
  const ws = WorkspaceId.parse(randomUUID());
  const agent = AgentId.parse(randomUUID());
  const refs: AttemptRef[] = [];
  await store.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    await tx.query("insert into core.agents (workspace_id, id, key, name, model) values ($1, $2, 'a', 'A', 'm')", [ws, agent]);
    for (let n = 1; n <= tasks; n++) {
      const task = TaskId.parse(randomUUID());
      const attempt = AttemptId.parse(randomUUID());
      const item = `work:${agent}:${task}:1`;
      await tx.query(
        "insert into core.tasks (workspace_id, id, number, title, assignee_agent_id, created_by, created_authority) values ($1, $2, $3, 't', $4, '{\"kind\":\"system\"}', 'owner')",
        [ws, task, n, agent],
      );
      await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [ws, item, agent, task]);
      await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, 'k', $5, 'owner', 1)", [ws, attempt, agent, task, item]);
      refs.push({ ws, agent, task, attempt, fence: 1, authority: "owner" });
    }
  });
  return { ws, refs };
}
const deps = (store: Store, limits: Limits = { dayUsd: 1, monthUsd: 100 }): Parameters<typeof billedCall>[3] => ({ store, limits: () => limits, effectKey });
const paid = (usd: number, onCall: () => void = () => {}) => async () => (onCall(), { value: { say: "hi" }, receipt: { model: "m", costUsd: usd, tokens: {} } });
const spendDb = async () => {
  const db = await withDb();
  cleanups.push(() => db.drop());
  return db;
};
const settledRows = async (store: Store, ws: WorkspaceId) =>
  (await store.pool.query("select status, usd::float8 as usd, attempt_id from core.ledger where workspace_id = $1 order by at", [ws])).rows;

test("billedCall reserves and settles like ModelStep", async () => {
  const db = await spendDb();
  const a = openStore(db.url);
  const b = openStore(db.url);
  cleanups.push(() => Promise.all([a.close(), b.close()]));
  const f = await spendFixture(db.store);
  const ref = f.refs[0];
  if (!ref) throw new Error("no attempt");
  await db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 0.7)", [f.ws]));
  let calls = 0;
  const gate = latch();
  const race = (store: Store, step: string) => gate.promise.then(() => billedCall(ref, step, { schema: Out, estimateUsd: 0.2, call: paid(0.2, () => calls++) }, deps(store)));
  const both = Promise.allSettled([race(a, "review#a"), race(b, "review#b")]);
  gate.resolve();
  const out = await both;
  // No lock orders the two (ADR 0032): one or both pass, and a refused one is refused by the limit.
  expect(calls).toBeGreaterThanOrEqual(1);
  for (const o of out) if (o.status === "rejected") expect(o.reason).toBeInstanceOf(PolicyRefused);
  // A rerun of the settled step replays its stored output and buys nothing.
  const done = out.findIndex((o) => o.status === "fulfilled");
  const before = calls;
  expect(await billedCall(ref, done === 0 ? "review#a" : "review#b", { schema: Out, estimateUsd: 0.2, call: paid(0.2, () => calls++) }, deps(db.store))).toEqual({ say: "hi" });
  expect(calls).toBe(before);
});

test("task cap refuses past task_usd", async () => {
  const db = await spendDb();
  const f = await spendFixture(db.store, 2);
  const [mine, other] = f.refs;
  if (!mine || !other) throw new Error("no attempts");
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 0.05 };
  await db.store.tx((tx) =>
    tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, at) values ($1, $2, 'old', 'old', 'settled', 0.04, now() - interval '1 day')", [f.ws, mine.attempt]),
  );
  let calls = 0;
  const call = paid(0.02, () => calls++);
  const refused = billedCall(mine, "model#1", { schema: Out, estimateUsd: 0.02, call }, deps(db.store, limits));
  await expect(refused).rejects.toMatchObject({ code: "task_limit", message: expect.stringContaining("come to $0.04 of $0.05 (settings.task_usd)") });
  expect(calls).toBe(0);
  // Another task in the same workspace has its own cap.
  expect(await billedCall(other, "model#1", { schema: Out, estimateUsd: 0.02, call }, deps(db.store, limits))).toEqual({ say: "hi" });
  // A standing task counts from the start of the owner's day: yesterday's spend is not today's.
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  expect(await billedCall(mine, "model#2", { schema: Out, estimateUsd: 0.02, taskSince: today, call }, deps(db.store, limits))).toEqual({ say: "hi" });
  expect(calls).toBe(2);
});

test("the task cap fails the attempt and parks it: the owner's own task lists it under Needs you, with no page", async () => {
  w = await world({ limits: { dayUsd: 100, monthUsd: 1000, taskUsd: 0.05 } });
  const a = await w.agent("a");
  let calls = 0;
  w.bodies.set(a, async (ctx) => {
    await ctx.model("model#1", { schema: Out, estimateUsd: 0.06, call: paid(0.06, () => calls++) });
    return { reply: "never" };
  });
  const task = await w.task(a);
  await w.settled(task);
  const [run] = await w.attempts(task);
  expect(run?.state).toBe("failed");
  expect(run?.why).toContain("Task spend cap reached");
  expect(calls).toBe(0);
  expect((await w.events("notice.owner")).filter((e) => e.task_id === task)).toHaveLength(0);
  expect((await w.pending(a, task)).failed_rev).toBe("1");
});

test("keyed reservation bills once", async () => {
  const db = await spendDb();
  const f = await spendFixture(db.store);
  const ref = f.refs[0];
  if (!ref) throw new Error("no attempt");
  const limits = { dayUsd: 1, monthUsd: 100 };
  const keyed = (key: string, usd: number) => db.store.tx((tx) => reserveKeyed(tx, f.ws, { key, component: "search", estimateUsd: usd }, limits));
  expect(await keyed("embed:big", 1.5)).toMatchObject({ kind: "refused", code: "spend_limit" });
  // Only the fresh claimant calls the provider; a racing or later caller gets the recorded row.
  let provider = 0;
  const embed = async (key: string) => {
    const r = await keyed(key, 0.1);
    if ("fresh" in r && r.fresh) provider += 1;
    return r;
  };
  const go = latch();
  const [first, second] = await Promise.all([go.promise.then(() => embed("embed:q:1")), go.promise.then(() => embed("embed:q:1")), go.resolve()]);
  expect(provider).toBe(1);
  expect(second && "id" in second && first && "id" in first && second.id === first.id).toBe(true);
  if (!first || !("id" in first)) throw new Error("no reservation");
  await db.store.tx((tx) => settle(tx, { ws: f.ws, id: first.id }, { model: "e", costUsd: 0.05, tokens: {} }));
  await db.store.tx((tx) => settle(tx, { ws: f.ws, id: first.id }, { model: "e", costUsd: 0.07, tokens: {} }));
  expect(await settledRows(db.store, f.ws)).toEqual([{ status: "settled", usd: 0.05, attempt_id: null }]);
  expect(await embed("embed:q:1")).toMatchObject({ fresh: false, status: "settled" });
  expect(provider).toBe(1);
  // The keyed path and a model call race for the last room. The cap is approximate (no lock, ADR 0032):
  // at least one gets through, and the overshoot is at most the other's estimate.
  await db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 0.75)", [f.ws]));
  let calls = 0;
  const gate = latch();
  const both = Promise.allSettled([
    gate.promise.then(() => keyed("embed:q:2", 0.15)),
    gate.promise.then(() => billedCall(ref, "model#1", { schema: Out, estimateUsd: 0.15, call: paid(0.15, () => calls++) }, deps(db.store, limits))),
  ]);
  gate.resolve();
  const [k, m] = await both;
  const keyedWon = k?.status === "fulfilled" && "fresh" in k.value && k.value.fresh;
  const through = [keyedWon, m?.status === "fulfilled"].filter(Boolean).length;
  expect(through).toBeGreaterThanOrEqual(1);
  expect(calls).toBe(m?.status === "fulfilled" ? 1 : 0);
  const held = await db.store.pool.query<{ usd: number }>(
    "select coalesce(sum(case when status = 'reserved' then reserved_usd when status = 'estimated' then 0 else cost_usd end), 0)::float8 usd from core.spend where workspace_id = $1",
    [f.ws],
  );
  expect(held.rows[0]?.usd ?? 0).toBeLessThanOrEqual(limits.dayUsd + 0.15 + 1e-9);
  // Once the race is over, the shared cap binds both paths.
  expect(await keyed("embed:q:3", 0.15)).toMatchObject({ kind: "refused", code: "spend_limit" });
  await expect(billedCall(ref, "model#2", { schema: Out, estimateUsd: 0.15, call: paid(0.15) }, deps(db.store, limits))).rejects.toMatchObject({ code: "spend_limit" });
});

test("the spend limit is one cap across workspaces", async () => {
  const db = await spendDb();
  const one = await spendFixture(db.store);
  const two = await spendFixture(db.store);
  const [r1, r2] = [one.refs[0], two.refs[0]];
  if (!r1 || !r2) throw new Error("no attempts");
  const limits = { dayUsd: 1, monthUsd: 100 };
  expect(await billedCall(r1, "model#1", { schema: Out, estimateUsd: 0.6, call: paid(0.6) }, deps(db.store, limits))).toEqual({ say: "hi" });
  await expect(billedCall(r2, "model#1", { schema: Out, estimateUsd: 0.6, call: paid(0.6) }, deps(db.store, limits))).rejects.toMatchObject({ code: "spend_limit" });
});

test("an unstarted call costs nothing; a stamp names only its own try", async () => {
  const db = await spendDb();
  const f = await spendFixture(db.store);
  const ref = f.refs[0];
  if (!ref) throw new Error("no attempt");
  const d = deps(db.store, { dayUsd: 1, monthUsd: 100 });
  let first = "";
  // A refused call before any generation: its reservation settles at 0, and the retry still fits the whole limit.
  const refusedCall = async (_s: AbortSignal, _k: string, id: string): Promise<never> => {
    first = id;
    await db.store.tx((tx) => releaseUnstarted(tx, { ws: f.ws, id }));
    throw new Error("402 payment required");
  };
  await expect(billedCall(ref, "model#1", { schema: Out, estimateUsd: 0.9, call: refusedCall }, d)).rejects.toThrow("402");
  const ok = async (_s: AbortSignal, _k: string, id: string) => {
    // A late callback from the abandoned try stamps nothing on this try's row.
    await db.store.tx((tx) => stampGeneration(tx, { ws: f.ws, id: first }, "gen-old"));
    await db.store.tx((tx) => stampGeneration(tx, { ws: f.ws, id }, "gen-new"));
    return { value: { say: "hi" }, receipt: { model: "m", costUsd: 0.9, generationId: "gen-new", tokens: {} } };
  };
  expect(await billedCall(ref, "model#1", { schema: Out, estimateUsd: 0.9, call: ok }, d)).toEqual({ say: "hi" });
  const rows = (await db.store.pool.query("select status, cost_usd::float8 as usd, generation_id from core.spend where workspace_id = $1 order by try", [f.ws])).rows;
  expect(rows).toEqual([
    { status: "settled", usd: 0, generation_id: null },
    { status: "settled", usd: 0.9, generation_id: "gen-new" },
  ]);
});

// ---- Finish: reply, child.done and the own-task close in one transaction; the failure reply.

const inputsOf = (agent: AgentId, task: TaskId) => w?.q("select body, comment_id from core.inputs where agent_id = $1 and task_id = $2 order by revision", [agent, task]) ?? Promise.resolve([]);

test("finish commits reply, notice and close together", async () => {
  w = await world();
  const parent = await w.agent("parent");
  const child = await w.agent("child");
  const other = await w.agent("other");
  const kids: TaskId[] = [];
  w.bodies.set(parent, async (ctx) => {
    if (ctx.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) kids.push(await ctx.createTask("kid", { title: "child work", assignee: { agent: child } }));
    return {};
  });
  const gate = latch();
  const replies: Record<string, { reply?: string; close?: "done"; unfinished?: { why: string; code: "failed"; cause: "failed" } }> = { "child work": { reply: "answer", close: "done" }, second: { reply: "late", close: "done" } };
  w.bodies.set(child, async (ctx) => {
    const title = z.string().parse((await w?.q("select title from core.tasks where id = $1", [ctx.task]))?.[0]?.title);
    if (title === "second") await gate.promise;
    return replies[title] ?? {};
  });
  const ptask = await w.task(parent);
  const kid = await until("the child task", async () => kids[0]);
  await w.settled(kid);
  expect((await w.q("select body from core.comments where task_id = $1", [kid])).map((r) => r.body)).toEqual(["answer"]);
  expect((await w.q("select status from core.tasks where id = $1", [kid]))[0].status).toBe("done");
  const told = (await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.done");
  expect(told).toEqual([{ body: { kind: "child.done", child: kid, number: expect.any(Number), status: "done", reply: "answer" }, comment_id: null }]);

  // Reassigned before finish: no reply, no child.done, no close.
  const kid2 = await w.tx((x) => createTask(x, { title: "second", assignee: { agent: child }, parent: ptask, by: { kind: "agent", agent: parent, attempt: AttemptId.parse("x") }, authority: "owner" }));
  await until("the child's run", async () => (await w?.attempts(kid2))?.length === 1);
  await w.tx((x) => assign(x, kid2, { to: { agent: other }, by: w?.owner ?? { kind: "system" }, authority: "owner" }));
  gate.resolve();
  await until("the child's run ends", async () => (await w?.attempts(kid2))?.find((r) => r.agent_id === child && r.state !== "running"));
  expect(await w.q("select 1 from core.comments where task_id = $1 and body = 'late'", [kid2])).toEqual([]);
  expect((await w.q("select status from core.tasks where id = $1", [kid2]))[0].status).toBe("open");
  expect((await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.done")).toHaveLength(1);

  // A child that ends with no reply tells nobody.
  const kid3 = await w.tx((x) => createTask(x, { title: "third", assignee: { agent: child }, parent: ptask, by: { kind: "agent", agent: parent, attempt: AttemptId.parse("x") }, authority: "owner" }));
  await w.settled(kid3);
  expect((await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.done")).toHaveLength(1);

  // A child that stops without finishing tells its requester it failed, even when it posted nothing.
  replies.fourth = { unfinished: { why: "its box timed out", code: "failed" as const, cause: "failed" } };
  const kid4 = await w.tx((x) => createTask(x, { title: "fourth", assignee: { agent: child }, parent: ptask, by: { kind: "agent", agent: parent, attempt: AttemptId.parse("x") }, authority: "owner" }));
  await w.settled(kid4);
  const failed = (await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.failed");
  expect(failed.map((r) => ({ kind: r.body.kind, child: r.body.child, why: r.body.why }))).toEqual([{ kind: "child.failed", child: kid4, why: "its box timed out" }]);
  expect((await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.done")).toHaveLength(1);
});

// A parent's task files a child for `first`; each row scripts the child's runs and what the parent is told.
type ChildRow = { name: string; attempts?: number; script: (a: { first: AgentId; second: AgentId }) => void; drive: (kid: TaskId, ptask: TaskId, second: AgentId, parent: AgentId) => Promise<void>; told: (kid: TaskId, ptask: TaskId, parent: AgentId, seen: unknown[][]) => Promise<void> };
const drive = (kid: TaskId, n: number) => async () => {
  await w?.tx((x) => comment(x, kid, { body: "go on", by: w?.owner ?? { kind: "system" } }));
  await w?.settled(kid, n);
};
const childRows: ChildRow[] = [
  {
    name: "progress replies wake the requester once, when the child closes, carrying the earlier ones",
    script: ({ first }) => {
      let runs = 0;
      w?.bodies.set(first, async () => (++runs < 4 ? { reply: `progress ${runs}` } : { reply: "final", close: "done" }));
    },
    drive: async (kid, ptask) => {
      for (const n of [2, 3]) await drive(kid, n)();
      // Three progress replies, and the scheduler's sweep starts nothing for them.
      await w?.core.pass();
      expect((await w?.attempts(ptask))?.length).toBe(1);
      await w?.tx((x) => comment(x, kid, { body: "finish", by: w?.owner ?? { kind: "system" } }));
      await w?.settled(ptask, 2);
      await w?.core.pass();
      expect((await w?.attempts(ptask))?.length).toBe(2);
    },
    told: async (kid, _ptask, _parent, seen) => {
      const told = seen[1]?.filter((b) => z.object({ child: z.literal(kid) }).safeParse(b).success);
      expect(told).toEqual([{ kind: "child.done", child: kid, number: expect.any(Number), status: "done", reply: "final", earlier: ["progress 1", "progress 2", "progress 3"] }]);
    },
  },
  {
    name: "earlier replies reach the requester when the next run fails, once for the whole parked episode",
    attempts: 1,
    script: ({ first }) => {
      let runs = 0;
      w?.bodies.set(first, async () => {
        if (++runs === 1) return { reply: "the answer so far" };
        if (runs === 2) return { unfinished: { why: "its box timed out", code: "failed" as const, cause: "failed" as const } };
        throw new Error("boom");
      });
    },
    drive: async (kid, ptask, _second, parent) => {
      await drive(kid, 2)();
      // The failure and the answer posted while the child stayed open reach the requester at once.
      const told = (await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.failed");
      expect(told.map((r) => r.body)).toMatchObject([{ child: kid, why: "its box timed out", earlier: ["the answer so far"] }]);
      // New input runs the same parked item again; it fails again (through `end`, its body threw): the episode was already told.
      await drive(kid, 3)();
    },
    told: async (kid, ptask, parent) => {
      const failed = (await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.failed");
      expect(failed.map((r) => r.body)).toMatchObject([{ kind: "child.failed", child: kid, why: "its box timed out", earlier: ["the answer so far"] }]);
      expect((await w?.attempts(kid))?.at(-1)).toMatchObject({ state: "failed", why: "boom" });
    },
  },
  {
    name: "silent notes reach the requester with the close",
    script: ({ first }) => {
      let runs = 0;
      w?.bodies.set(first, async () => (++runs === 1 ? { note: "a silent note" } : { reply: "final", close: "done" }));
    },
    drive: async (kid) => drive(kid, 2)(),
    told: async (kid, ptask, parent) => {
      const told = (await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.done");
      expect(told.at(-1)?.body).toMatchObject({ kind: "child.done", child: kid, reply: "final", earlier: ["a silent note"] });
    },
  },
  {
    name: "a close carries a previous assignee's replies",
    script: ({ first, second }) => {
      w?.bodies.set(first, async () => ({ reply: "first answer" }));
      w?.bodies.set(second, async () => ({ reply: "second answer", close: "done" }));
    },
    drive: async (kid, _ptask, second) => {
      await w?.tx((x) => assign(x, kid, { to: { agent: second }, by: w?.owner ?? { kind: "system" }, authority: "owner" }));
      await w?.settled(kid, 2);
    },
    told: async (kid, ptask, parent) => {
      const told = (await inputsOf(parent, ptask)).filter((r) => r.body.kind === "child.done");
      expect(told.at(-1)?.body).toMatchObject({ kind: "child.done", child: kid, reply: "second answer", earlier: ["first answer"] });
    },
  },
];

test.each(childRows)("child reply routing: $name", async (row) => {
  w = await world(row.attempts ? { attempts: row.attempts } : {});
  const [parent, first, second] = [await w.agent("parent"), await w.agent("first"), await w.agent("second")];
  const kids: TaskId[] = [];
  const seen: unknown[][] = [];
  w.bodies.set(parent, async (ctx) => {
    seen.push(ctx.inputs.map((n) => n.body));
    if (ctx.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success)) kids.push(await ctx.createTask("kid", { title: "watch it", assignee: { agent: first } }));
    return {};
  });
  row.script({ first, second });
  const ptask = await w.task(parent);
  const kid = await until("the child task", async () => kids[0]);
  await w.settled(kid);
  await row.drive(kid, ptask, second, parent);
  await row.told(kid, ptask, parent, seen);
});

test("failed reply only after the last retry", async () => {
  w = await world({ attempts: 2, failedReply: async () => "That didn't work; I'll need another go." });
  const a = await w.agent("a");
  const tries = new Map<string, number>();
  w.bodies.set(a, async (ctx) => {
    const n = (tries.get(ctx.task) ?? 0) + 1;
    tries.set(ctx.task, n);
    const title = (await w?.q("select title from core.tasks where id = $1", [ctx.task]))?.[0]?.title;
    if (title === "always" || n === 1) throw new Error("boom");
    return {};
  });
  const recovers = await w.task(a, { title: "once" });
  await w.settled(recovers);
  expect((await w.attempts(recovers))[0]?.state).toBe("done");
  expect(await w.q("select 1 from core.comments where task_id = $1", [recovers])).toEqual([]);
  const fails = await w.task(a, { title: "always" });
  await w.settled(fails);
  expect((await w.attempts(fails))[0]?.state).toBe("failed");
  expect((await w.q("select body from core.comments where task_id = $1", [fails])).map((r) => r.body)).toEqual(["That didn't work; I'll need another go."]);
});

// ---- Notice and close.

test("notice wakes no one", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  let target: TaskId | undefined;
  w.bodies.set(a, async (ctx) => {
    if (!target) return {};
    await ctx.notice("ack", "On it", target);
    await ctx.notice("ack", "On it", target);
    return {};
  });
  w.bodies.set(b, async () => ({}));
  const btask = await w.task(b, { title: "b's work" });
  const standing = await w.task(b, { title: "b's standing task" });
  await w.settled(btask);
  await w.settled(standing);
  // A wildcard subscriber sees every event: a notice must give it nothing.
  await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id) values ($1, $2, $3)", [w.ws, b, standing]);
  await w.core.pass();
  target = btask;
  const before = (await w.q("select count(*)::int as n from core.inputs where agent_id = $1", [b]))[0].n;
  const atask = await w.task(a);
  await w.settled(atask);
  await w.core.pass();
  const notices = await w.q("select id, body, kind from core.comments where task_id = $1", [btask]);
  expect(notices.map((r) => [r.body, r.kind])).toEqual([["On it", "notice"]]);
  expect(await w.q("select 1 from events.log where body->>'comment' = $1", [notices[0]?.id])).toEqual([]);
  const afterInputs = await w.q("select body from core.inputs where agent_id = $1 order by at", [b]);
  // Only A's own attempt events could reach the wildcard subscriber; none names the notice.
  expect(afterInputs.slice(before).every((r) => JSON.stringify(r.body).includes(notices[0]?.id) === false)).toBe(true);
  expect((await w.attempts(btask)).length).toBe(1);
});

test("close of another task", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const gate = latch();
  w.bodies.set(b, async () => (await gate.promise, {}));
  const target = await w.task(b);
  await until("b's run", async () => (await w?.attempts(target))?.length === 1);
  w.bodies.set(a, async (ctx) => {
    await ctx.close("target", target, "done");
    await ctx.close("target", target, "done");
    return {};
  });
  const atask = await w.task(a);
  await w.settled(atask);
  gate.resolve();
  expect((await w.q("select status from core.tasks where id = $1", [target]))[0].status).toBe("done");
  expect((await w.attempts(target))[0]?.state).toBe("superseded");
  expect((await w.events("task.done")).filter((e) => e.task_id === target)).toHaveLength(1);
  // The step's effect key: the same close, run again after the owner reopened the task, changes nothing.
  await w.tx((x) => comment(x, target, { body: "reopen", by: w?.owner ?? { kind: "system" } }));
  const [run] = await w.attempts(atask);
  const item = (await w.q("select work_item from core.attempts where id = $1", [run?.id]))[0].work_item;
  await w.tx((x) => close(x, target, "done", { kind: "agent", agent: a, attempt: AttemptId.parse(run?.id) }, { key: effectKey(item, "close:target"), item }));
  expect((await w.q("select status from core.tasks where id = $1", [target]))[0].status).toBe("open");
});

test("two attempts closing each other's tasks never deadlock", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const tasks: Record<string, TaskId> = {};
  const go = latch();
  const body = (other: string) => async (ctx: AttemptCtx) => {
    await go.promise;
    const t = tasks[other];
    if (t) await ctx.close("other", t, "cancelled");
    return {};
  };
  w.bodies.set(a, body("b"));
  w.bodies.set(b, body("a"));
  tasks.a = await w.task(a);
  tasks.b = await w.task(b);
  await until("both runs", async () => (await w?.q("select 1 from core.attempts where state = 'running'"))?.length === 2);
  go.resolve();
  await w.settled(tasks.a);
  await w.settled(tasks.b);
  const runs = await w.q("select state, why from core.attempts order by started_at");
  expect(runs.some((r) => r.state === "failed")).toBe(false);
  const statuses = (await w.q("select status from core.tasks where id = any($1)", [[tasks.a, tasks.b]])).map((r) => r.status).sort();
  expect(statuses).toEqual(["cancelled", "open"]);
});

test("a close racing the target's own finish never deadlocks", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const go = latch();
  w.bodies.set(b, async () => (await go.promise, { reply: "finished" }));
  const target = await w.task(b);
  await until("b's run", async () => (await w?.attempts(target))?.length === 1);
  w.bodies.set(a, async (ctx) => {
    go.resolve();
    await ctx.close("target", target, "done");
    return {};
  });
  const atask = await w.task(a);
  await w.settled(atask);
  await w.settled(target);
  expect((await w.attempts(atask))[0]?.state).toBe("done");
  expect((await w.q("select status from core.tasks where id = $1", [target]))[0].status).toBe("done");
  expect((await w.attempts(target))[0]?.state).not.toBe("failed");
});

// ---- Writes: detached delivery, the review ref, the gate.

type Answer = Awaited<ReturnType<Executor["execute"]>>;
async function writer(o: { access: "write" | "destructive"; answer?: Answer; review?: ReviewHook; gate?: SendGate; attempts?: number }) {
  const calls: unknown[] = [];
  const executor: Executor = { execute: async (c) => (calls.push(c.args), o.answer ?? { outcome: "delivered", result: { id: "m1" } }) };
  w = await world({ executor, ...(o.review ? { review: o.review } : {}), ...(o.gate ? { gate: o.gate } : {}), ...(o.attempts ? { attempts: o.attempts } : {}) });
  const agent = await w.agent("mailer");
  for (const [tool, access] of [["send", o.access], ["drop", "destructive"]]) {
    await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', $2, $3)", [w.ws, tool, access]);
    await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', $3)", [w.ws, agent, tool]);
  }
  return { calls, agent, world: w };
}

test("a detached call's unknown delivery keeps the write, makes no confirm task and leaves it to the owner's word", async () => {
  const { agent, calls, world: x } = await writer({ access: "write", answer: { outcome: "unknown", why: "socket hang up" } });
  const results: ToolResult[] = [];
  x.bodies.set(agent, async (ctx) => {
    // A run woken to settle the write its checks could not confirm only looks: it never sends again.
    if (ctx.inputs.some((i) => z.object({ kind: z.literal("write.unresolved") }).safeParse(i.body).success)) return {};
    results.push(await ctx.tool("send", { connection: "chat", tool: "send", args: { text: "hi" }, detachDecision: true }));
    return { reply: "told the owner" };
  });
  const task = await x.task(agent);
  await x.settled(task);
  expect((await x.attempts(task))[0]?.state).toBe("done");
  const [write] = await x.q("select * from core.writes where task_id = $1", [task]);
  expect(results).toEqual([{ kind: "unknown" }]);
  expect(write.wait_task).toBeNull();
  expect(write.state).toBe("unknown");
  expect(await x.q("select 1 from core.tasks where parent_id = $1 or status = 'waiting_owner'", [task])).toEqual([]);
  const [item] = await x.q("select work_item from core.attempts where task_id = $1", [task]);
  expect(write.effect_key).toBe(effectKey(item.work_item, "send"));
  expect(calls).toHaveLength(1);

  expect(await x.tx((t) => x.core.writes.resolveUnknown(t.tx, t.ws, write.id, "delivered", { user: x.ownerId }))).toEqual({ id: write.id });
  expect(await x.tx((t) => x.core.writes.resolveUnknown(t.tx, t.ws, write.id, "delivered", { user: x.ownerId }))).toMatchObject({ code: "not_unknown" });
  expect(calls).toHaveLength(1);
});

test("review hook gets the current attempt", async () => {
  const seen: AttemptRef[] = [];
  let failing = true;
  const review: ReviewHook = async (r) => {
    seen.push(r.ref);
    if (failing) throw new Error("reviewer down");
    return { decision: "approve", reason: "fine" };
  };
  const { agent, calls, world: x } = await writer({ access: "destructive", review, attempts: 1 });
  x.bodies.set(agent, async (ctx) => (await ctx.tool("drop", { connection: "chat", tool: "drop", args: { what: "x" } }), {}));
  const task = await x.task(agent);
  await x.settled(task);
  const [first] = await x.attempts(task);
  expect(first?.state).toBe("failed");
  failing = false;
  await x.tx((t) => retry(t, agent, task, x.owner));
  x.clock.offsetMs += 61_000;
  await x.core.pass();
  await x.settled(task, 2);
  const second = (await x.attempts(task))[1];
  expect(seen.map((r) => r.attempt)).toEqual([first?.id, second?.id]);
  expect(seen[1]?.fence).toBeGreaterThan(0);
  expect((await x.q("select attempt_id from core.writes where task_id = $1", [task]))[0].attempt_id).toBe(first?.id);
  expect(calls).toHaveLength(1);
});

test("gate escalates before sending", async () => {
  const gated: string[] = [];
  const gate: SendGate = async (_tx, _ws, write) => (gated.push(write.tool), "escalate");
  const review: ReviewHook = async (r) => ({ decision: z.object({ owner: z.boolean().optional() }).parse(r.write.args).owner ? "escalate" : "approve", reason: "checked" });
  const { agent, calls, world: x } = await writer({ access: "write", gate, review });
  const results = new Map<string, ToolResult>();
  x.bodies.set(agent, async (ctx) => {
    const title = (await x.q("select title from core.tasks where id = $1", [ctx.task]))[0].title;
    const call = title === "unreviewed" ? { tool: "send", args: { text: "a" } } : title === "detached" ? { tool: "send", args: { text: "b" } } : title === "owner" ? { tool: "drop", args: { owner: true } } : { tool: "drop", args: {} };
    results.set(title, await ctx.tool("w", { connection: "chat", ...call, detachDecision: title === "detached" }));
    return {};
  });
  const pendingDecision = (task: TaskId) => until("a pending decision", async () => (await x.q("select * from core.decisions where state = 'pending' and write_id in (select id from core.writes where task_id = $1)", [task]))[0]);

  // An unreviewed write and a reviewer-approved write each wait for the owner; the vendor hears nothing.
  const unreviewed = await x.task(agent, { title: "unreviewed" });
  const approved = await x.task(agent, { title: "approved" });
  await pendingDecision(unreviewed);
  const dec = await pendingDecision(approved);
  expect((await x.q("select status from core.tasks where id = $1", [approved]))[0].status).toBe("waiting_owner");
  expect(calls).toHaveLength(0);
  expect(gated.sort()).toEqual(["drop", "send"]);
  // The owner's approval sends it, and the gate is not asked again.
  await x.tx((t) => x.core.writes.decide(t.tx, t.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: x.ownerId }, via: "board" }));
  await x.settled(approved);
  expect(calls).toHaveLength(1);
  expect(gated).toHaveLength(2);

  // A write the owner approved at review never meets the gate.
  const owner = await x.task(agent, { title: "owner" });
  const odec = await pendingDecision(owner);
  await x.tx((t) => x.core.writes.decide(t.tx, t.ws, odec.id, { digest: odec.digest, decision: "approve", by: { user: x.ownerId }, via: "board" }));
  await x.settled(owner);
  expect(calls).toHaveLength(2);
  expect(gated).toHaveLength(2);

  // Detached: a delivery: self-task holds the decision and the step returns at once.
  const detached = await x.task(agent, { title: "detached" });
  await x.settled(detached);
  const [dw] = await x.q("select * from core.writes where task_id = $1", [detached]);
  const [held] = await x.q("select number, status, waiting_on from core.tasks where id = $1", [dw.wait_task]);
  expect(results.get("detached")).toEqual({ kind: "refused", code: "awaiting_owner", why: `chat.send; followed up on task ${held.number}` });
  expect(held).toMatchObject({ status: "waiting_owner", waiting_on: { kind: "decision", write: dw.id } });
  expect(dw.state).toBe("awaiting_decision");
  expect((await x.q("select status from core.tasks where id = $1", [detached]))[0].status).toBe("open");
  expect(calls).toHaveLength(2);
});

// ---- Spawning: max_parallel, markers and due.

test("max_parallel holds spawns", async () => {
  w = await world();
  const a = await w.agent("a");
  await w.q("update core.agents set max_parallel = 2 where id = $1", [a]);
  const release = new Map<string, () => void>();
  w.bodies.set(a, async (ctx) => {
    const { promise, resolve } = latch();
    release.set(ctx.task, resolve);
    await promise;
    return {};
  });
  // Every held body is released however the test ends, so teardown never waits on one.
  try {
    const x = w;
    const stores = [0, 1, 2].map(() => openStore(x.db.url));
    cleanups.push(() => Promise.all(stores.map((s) => s.close())));
    const go = latch();
    const filed = stores.map((s, i) =>
      go.promise.then(() =>
        s.tx((tx) =>
          createTask({ tx, ws: x.ws, engine: x.core.engine, now: () => new Date(), attests: () => false }, { title: `t${i}`, assignee: { agent: a }, by: { kind: "connector", connection: `c${i}`, externalId: "U", attestedOwner: false }, authority: "external" }),
        ),
      ),
    );
    go.resolve();
    const passes = Promise.all([x.core.pass(), x.core.pass()]);
    const tasks = await Promise.all(filed);
    await passes;
    await until("two runs", async () => release.size === 2);
    await x.core.pass();
    const live = await x.q("select task_id from core.pending where agent_id = $1 and live_run is not null", [a]);
    expect(live).toHaveLength(2);
    const held = tasks.find((t) => !live.some((r) => r.task_id === t));
    if (!held) throw new Error("no held task");
    expect(await x.pending(a, held)).toMatchObject({ live_run: null, revision: "1", acked: "0" });
    expect(release.size).toBe(2);
    // One finishes: P3 hands its slot to the held row in the same transaction.
    const first = [...release.keys()][0];
    release.get(first ?? "")?.();
    await until("the held row runs", async () => release.has(held));
    for (const r of release.values()) r();
    for (const t of tasks) await x.settled(t);
    expect((await x.q("select state from core.attempts where agent_id = $1", [a])).map((r) => r.state)).toEqual(["done", "done", "done"]);
  } finally {
    for (const r of release.values()) r();
  }
});

test("enqueues race the same agent's tool writes without deadlock", async () => {
  const { agent, calls, world: x } = await writer({ access: "write" });
  await x.q("update core.agents set max_parallel = 2 where id = $1", [agent]);
  x.bodies.set(agent, async (ctx) => {
    for (let i = 0; i < 5; i++) await ctx.tool(`send#${i}`, { connection: "chat", tool: "send", args: { i } });
    return {};
  });
  const tasks = await Promise.all(Array.from({ length: 8 }, (_, i) => x.task(agent, { title: `t${i}` })));
  for (const t of tasks) await until(`task ${t} settles`, async () => (await x.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [t])).length > 0, 30_000);
  expect((await x.q("select state from core.attempts")).every((r) => r.state === "done")).toBe(true);
  expect(calls).toHaveLength(40);
});

test("new tasks carry markers and a due time", async () => {
  w = await world();
  const a = await w.agent("a");
  const x = w;
  const due = new Date(Date.now() + 3_600_000);
  const task = await x.tx((t) => createTask(t, { title: "remind", assignee: { agent: a }, by: x.owner, authority: "owner", due, markers: ["source:slack:C1:1.2", "source:slack:C1:1.2"] }));
  expect(await x.q("select marker from core.task_markers where task_id = $1", [task])).toEqual([{ marker: "source:slack:C1:1.2" }]);
  await x.core.pass();
  expect(await x.attempts(task)).toEqual([]);
  expect(new Date((await x.pending(a, task)).due_at).getTime()).toBe(due.getTime());
});

test("an owner comment's input names its comment", async () => {
  w = await world();
  const a = await w.agent("a");
  const x = w;
  const task = await x.task(a);
  await x.settled(task);
  const id = await x.tx((t) => comment(t, task, { body: "and this", by: x.owner }));
  const inputs = await x.q("select comment_id from core.inputs where task_id = $1 order by revision", [task]);
  expect(inputs.map((r) => r.comment_id)).toEqual([null, id]);
});

// ---- Retention keeps unsettled writes.

test("retention keeps a write whose delivery is unknown", async () => {
  const { agent, world: x } = await writer({ access: "write", answer: { outcome: "unknown", why: "socket hang up" } });
  // A run woken to settle the write only looks: it never sends again.
  x.bodies.set(agent, async (ctx) => (ctx.inputs.some((i) => z.object({ kind: z.literal("write.unresolved") }).safeParse(i.body).success) ? {} : (await ctx.tool("send", { connection: "chat", tool: "send", args: { text: "hi" } }), {})));
  const task = await x.task(agent);
  const write = await until("an unknown write", async () => (await x.q("select * from core.writes where task_id = $1 and state = 'unknown'", [task]))[0]);
  await x.tx((t) => close(t, task, "cancelled", x.owner));
  const s = startScheduler(x.core.store, { engine: x.core.engine, now: () => new Date(Date.now() + 63 * DAY), attests: () => false });
  await x.q("update core.work_items set ended_at = now() - interval '63 days' where task_id = $1", [task]);
  await s.retention();
  await s.close();
  expect((await x.q("select state from core.writes where id = $1", [write.id]))[0]?.state).toBe("unknown");
  expect(await x.q("select 1 from core.attempts where id = $1", [write.attempt_id])).toHaveLength(1);
  expect(await x.tx((t) => x.core.writes.resolveUnknown(t.tx, t.ws, write.id, "failed", { user: x.ownerId }))).toEqual({ id: write.id });
});

test("the hourly retention runs beside the scheduler's passes, and a close waits for it", async () => {
  w = await world();
  const x = w;
  const started = latch();
  const gate = latch();
  let passes = 0;
  const s = startScheduler(
    x.core.store,
    { engine: x.core.engine, now: () => new Date(), attests: () => false },
    { ticks: false, backstopMs: 20, due: async () => void passes++, retain: async () => (started.resolve(), gate.promise) },
  );
  let closed = false;
  let closing: Promise<void> | undefined;
  try {
    await started.promise;
    const before = passes;
    await until("passes go on while retention runs", async () => passes > before + 2, 5_000);
    closing = s.close().then(() => void (closed = true));
    // A whole core pass is far longer than a close that didn't wait for retention would take.
    await x.core.pass();
    expect(closed).toBe(false);
  } finally {
    gate.resolve();
    await (closing ?? s.close());
  }
});

test("retention drops a finished item's model outputs after 30 days and keeps the rest of its record to 62", async () => {
  w = await world();
  const a = await w.agent("a");
  const x = w;
  const tasks = [await x.task(a), await x.task(a)];
  for (const t of tasks) await x.settled(t);
  const items = (await x.q("select id, task_id from core.work_items where task_id = any($1) order by task_id", [tasks])).map((r) => ({ id: String(r.id), task: String(r.task_id) }));
  const [old, recent] = [items.find((i) => i.task === tasks[0])?.id ?? "", items.find((i) => i.task === tasks[1])?.id ?? ""];
  for (const id of [old, recent]) await x.q("insert into core.model_outputs (workspace_id, work_item, step, output) values ($1, $2, 'm', '{}')", [x.ws, id]);
  await x.q("update core.work_items set ended_at = now() - interval '40 days', state = 'done' where id = $1", [old]);
  await x.q("update core.work_items set ended_at = now() - interval '20 days', state = 'done' where id = $1", [recent]);
  const s = startScheduler(x.core.store, { engine: x.core.engine, now: () => new Date(), attests: () => false });
  await s.retention();
  await s.close();
  expect((await x.q("select work_item from core.model_outputs where work_item = any($1)", [[old, recent]])).map((r) => r.work_item)).toEqual([recent]);
  // The item and its attempts stay until the record's own window.
  expect(await x.q("select 1 from core.attempts where work_item = $1", [old])).not.toHaveLength(0);
});

test("an own-task close waits while newer input is owed", async () => {
  w = await world();
  const a = await w.agent("a");
  const x = w;
  const gate = latch();
  const seen: number[] = [];
  w.bodies.set(a, async (ctx) => {
    seen.push(ctx.inputs.length);
    if (seen.length === 1) await gate.promise;
    return { close: "done" };
  });
  const task = await x.task(a);
  await until("the first run", async () => seen.length === 1);
  await x.tx((t) => comment(t, task, { body: "one more thing", by: x.owner }));
  gate.resolve();
  await x.settled(task, 2);
  // The first run's close gave way to the comment; the second run, which read it, closed the task.
  expect(seen).toEqual([1, 1]);
  expect((await x.q("select status from core.tasks where id = $1", [task]))[0].status).toBe("done");
  expect((await x.attempts(task)).map((r) => r.state)).toEqual(["done", "done"]);
});

test("a held decision: its self-task sends after approval, it outlives the parent's run, and it expires on its own", async () => {
  const gate: SendGate = async () => "escalate";
  const { agent, calls, world: x } = await writer({ access: "write", gate });
  const results = new Map<string, ToolResult>();
  x.bodies.set(agent, async (ctx) => {
    const made = ctx.inputs.flatMap((n) => {
      const d = z.object({ kind: z.literal("decision.made"), write: z.string(), decision: z.string() }).safeParse(n.body);
      return d.success ? [d.data] : [];
    })[0];
    if (made) {
      if (made.decision === "approve") results.set(`resume:${made.write}`, await ctx.tool("resume", { resume: z.uuid().brand<"WriteId">().parse(made.write) }));
      return {};
    }
    const title = (await x.q("select title from core.tasks where id = $1", [ctx.task]))[0].title;
    results.set(title, await ctx.tool("w", { connection: "chat", tool: "send", args: { text: title }, detachDecision: true }));
    return {};
  });
  const other = await x.agent("other");
  const chat = await x.task(agent, { title: "chat" });
  await x.settled(chat);
  const [write] = await x.q("select * from core.writes where task_id = $1", [chat]);
  const [dec] = await x.q("select * from core.decisions where write_id = $1", [write.id]);
  expect(dec.task_id).toBe(write.wait_task);
  // Reassigning the chat task does not cancel the decision its self-task holds.
  await x.tx((t) => assign(t, chat, { to: { agent: other }, by: x.owner, authority: "owner" }));
  expect((await x.q("select state from core.decisions where id = $1", [dec.id]))[0].state).toBe("pending");
  await x.tx((t) => x.core.writes.decide(t.tx, t.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: x.ownerId }, via: "board" }));
  await until("the self-task sends", async () => results.get(`resume:${write.id}`));
  expect(results.get(`resume:${write.id}`)).toEqual({ kind: "ok", result: { id: "m1" } });
  expect(calls).toEqual([{ text: "chat" }]);
  expect((await x.q("select state, effect_key from core.writes where id = $1", [write.id]))[0]).toEqual({ state: "delivered", effect_key: write.effect_key });

  // With no owner action, the next held decision expires at its deadline and its self-task hears so.
  const second = await x.task(agent, { title: "second" });
  await x.settled(second);
  const [w2] = await x.q("select * from core.writes where task_id = $1", [second]);
  await x.q("update core.decisions set expires_at = now() - interval '1 second' where write_id = $1", [w2.id]);
  await x.core.writes.reconcileSends();
  expect((await x.q("select state from core.decisions where write_id = $1", [w2.id]))[0].state).toBe("expired");
  await x.settled(w2.wait_task);
  expect((await x.q("select body from core.inputs where task_id = $1", [w2.wait_task])).map((r) => r.body)).toEqual([{ kind: "decision.made", write: w2.id, decision: "expired" }]);
  expect(calls).toHaveLength(1);
});

test("a destructive chat write the reviewer escalates is held, never parks the chat", async () => {
  const { agent, calls, world: x } = await writer({ access: "write", review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const results: ToolResult[] = [];
  x.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("drop", { connection: "chat", tool: "drop", args: {}, detachDecision: true })), {}));
  const task = await x.task(agent);
  await x.settled(task);
  expect((await x.attempts(task))[0]?.state).toBe("done");
  const [write] = await x.q("select * from core.writes where task_id = $1", [task]);
  const [held] = await x.q("select number, status from core.tasks where id = $1", [write.wait_task]);
  expect(results).toEqual([{ kind: "refused", code: "awaiting_owner", why: `chat.drop; followed up on task ${held.number}` }]);
  expect(held.status).toBe("waiting_owner");
  expect((await x.q("select status from core.tasks where id = $1", [task]))[0].status).toBe("open");
  expect(calls).toHaveLength(0);
});

test("resume holds a held write to the rules it was recorded under and to the self-task's grant", async () => {
  const gate: SendGate = async () => "escalate";
  const { agent, calls, world: x } = await writer({ access: "write", gate });
  const resumed: ToolResult[] = [];
  x.bodies.set(agent, async (ctx) => {
    const made = ctx.inputs.flatMap((n) => {
      const d = z.object({ kind: z.literal("decision.made"), write: z.string() }).safeParse(n.body);
      return d.success ? [d.data.write] : [];
    })[0];
    if (made) resumed.push(await ctx.tool("resume", { resume: z.uuid().brand<"WriteId">().parse(made) }));
    else await ctx.tool("w", { connection: "chat", tool: "send", args: { text: "x" }, detachDecision: true });
    return {};
  });
  const approve = async (task: TaskId) => {
    const [write] = await x.q("select * from core.writes where task_id = $1", [task]);
    const [dec] = await x.q("select * from core.decisions where write_id = $1", [write.id]);
    await x.tx((t) => x.core.writes.decide(t.tx, t.ws, dec.id, { digest: dec.digest, decision: "approve", by: { user: x.ownerId }, via: "board" }));
    return write;
  };
  // The tool started signing while the decision was pending: the old request is not sent under the new rule.
  const one = await x.task(agent, { title: "one" });
  await x.settled(one);
  await x.q("update core.tools set signs = 'text' where tool = 'send'");
  const w1 = await approve(one);
  await until("the resume", async () => resumed.length === 1);
  expect(resumed[0]).toMatchObject({ kind: "refused", code: "policy_changed" });
  await x.q("update core.tools set signs = null where tool = 'send'");
  // A revoked grant withholds even the result of a write already settled.
  const two = await x.task(agent, { title: "two" });
  await x.settled(two);
  await x.q("delete from core.grants where agent_id = $1 and tool = 'send'", [agent]);
  await approve(two);
  await until("the second resume", async () => resumed.length === 2);
  expect(resumed[1]).toMatchObject({ kind: "refused", code: "not_granted" });
  expect(calls).toHaveLength(0);
  expect((await x.q("select state from core.writes where id = $1", [w1.id]))[0].state).toBe("intent");
});

test("a self-task's resume while the owner has not decided sends nothing and says so", async () => {
  const gate: SendGate = async () => "escalate";
  const { agent, calls, world: x } = await writer({ access: "write", gate });
  const resumed: ToolResult[] = [];
  x.bodies.set(agent, async (ctx) => {
    const [held] = await x.q("select id from core.writes where wait_task = $1", [ctx.task]);
    if (held) resumed.push(await ctx.tool("resume", { resume: z.uuid().brand<"WriteId">().parse(held.id) }));
    else await ctx.tool("w", { connection: "chat", tool: "send", args: { text: "x" }, detachDecision: true });
    return {};
  });
  const task = await x.task(agent, { title: "chat" });
  await x.settled(task);
  const [write] = await x.q("select * from core.writes where task_id = $1", [task]);
  expect(write.state).toBe("awaiting_decision");
  // Something other than the owner's decision wakes the self-task, and its agent tries to send the held write.
  await x.tx((t) => comment(t, write.wait_task, { body: "any news?", by: x.owner }));
  await until("the resume", async () => resumed.length === 1);
  expect(resumed[0]).toMatchObject({ kind: "refused", code: "awaiting_owner" });
  expect(calls).toEqual([]);
  expect((await x.q("select state from core.decisions where write_id = $1", [write.id]))[0].state).toBe("pending");
});

test("a task's cap counts the spend retention pruned", async () => {
  w = await world({ limits: { dayUsd: 100, monthUsd: 1000, taskUsd: 0.05 } });
  const a = await w.agent("a");
  const x = w;
  let calls = 0;
  w.bodies.set(a, async (ctx) => {
    await ctx.model(`model#${ctx.inputs.length}-${calls}`, { schema: Out, estimateUsd: 0.03, call: paid(0.03, () => calls++) });
    return {};
  });
  const task = await x.task(a);
  await x.settled(task);
  const s = startScheduler(x.core.store, { engine: x.core.engine, now: () => new Date(Date.now() + 63 * DAY), attests: () => false });
  await s.retention();
  await s.close();
  expect(await x.q("select 1 from core.spend where attempt_id is not null")).toEqual([]);
  expect((await x.q("select usd::float8 as usd from core.task_spend_pruned where task_id = $1", [task]))[0].usd).toBe(0.03);
  // $0.03 pruned plus a $0.03 estimate is past the $0.05 cap only if the pruned spend still counts.
  await x.tx((t) => comment(t, task, { body: "once more", by: x.owner }));
  // Retention removed the first attempt's row, so the new one is the only attempt left.
  await x.settled(task, 1);
  expect((await x.attempts(task)).at(-1)?.why).toContain("Task spend cap reached");
  expect(calls).toBe(1);
});
