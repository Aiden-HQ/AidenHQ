import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { z } from "zod";
import { AttemptId, TaskId, type Actor, type AgentId } from "../../src/kinds/index.ts";
import { block, close, comment, createTask, retry, Selector, startScheduler, stop, unarmedSql, waitOn, type AttemptCtx, type WorkDeps } from "../../src/work/index.ts";

import { PolicyRefused } from "../../src/policy/index.ts";
import { fileVault } from "../file-vault.ts";
import { lockNumbering } from "../../src/store/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

// Work left open with nothing armed is told once to whoever asked: the asking agent as an input, the filing module as an event only it
// reads, the owner as a "Needs you" line with no page. One report per episode (the task's newest work item), whoever observes it:
// the run's end, a dependency's close or the safety net.

let w: World;
afterEach(async () => w?.close());
const Kind = z.object({ kind: z.string() });
const as = (agent: AgentId): Actor => ({ kind: "agent", agent, attempt: AttemptId.parse(randomUUID()) });
const deps = (): WorkDeps => ({ engine: w.core.engine, now: () => new Date(), attests: () => false });
const inputKinds = async (agent: AgentId, task: TaskId, want: string[]) => (await w.q("select body from core.inputs where agent_id = $1 and task_id = $2 order by revision", [agent, task])).map((r) => Kind.parse(r.body).kind).filter((k) => want.includes(k));
const told = (agent: AgentId, task: TaskId) => inputKinds(agent, task, ["child.unarmed"]);
const heard = (agent: AgentId, task: TaskId) => inputKinds(agent, task, ["child.unarmed", "child.failed"]);
const claims = async () => w.q("select effect_key, result from core.effects where kind = 'episode'");
const UNARMED_EVENT = "task.unarmed";
const episodeKey = (item: string) => `failed:${item}`;
const LEGACY_FLEET_LOG_MIGRATION = readFileSync(new URL("../../migrations/202612141627_legacy_fleet_issues_log_standing.sql", import.meta.url), "utf8");
// A scheduler's first pass runs the requested checks and the hourly safety net; closing it waits for both.
const quiet = async () => {
  await w.core.pass();
  const s = startScheduler(w.core.store, deps(), { ticks: false });
  await s.pass();
  await s.close();
};

async function family() {
  const parent = await w.agent("parent");
  const child = await w.agent("child");
  w.bodies.set(parent, async () => ({}));
  w.bodies.set(child, async () => ({}));
  const ptask = await w.task(parent);
  await w.settled(ptask);
  return { parent, child, ptask };
}

// Module-filed tasks and their `task.unarmed` subscribers.
const filedFor = async (agent: AgentId, key: string, module: string) =>
  w.tx((x) => createTask(x, { title: key, assignee: { agent }, by: { kind: "system" }, authority: "owner", effect: { key, item: `sub:${module}` }, input: { key, body: { kind: "subscriber", module, position: "1" } }, filedBy: module }));
const subscribe = async (...modules: string[]) => {
  const filter = Selector.parse({ connection: "core", kind: [UNARMED_EVENT] });
  for (const m of modules) await w.q("insert into core.subscriptions (workspace_id, owner_kind, module, handler, filter) values ($1, 'module', $2, 'on_unarmed', $3)", [w.ws, m, JSON.stringify(filter)]);
};
const settled = async (settler: AgentId) => (await w.q("select 1 from core.tasks where assignee_agent_id = $1", [settler])).length;
// What the subscriber's close_marked guard rereads: the event's item is the one the predicate still returns (idle, or parked).
const guarded = async (task: TaskId, item: string) =>
  (await w.q(`select 1 from (${unarmedSql("$1", "$2", true)} union all ${unarmedSql("$1", "$2", true, true)}) u where u.item = $3`, [w.ws, task, item])).length;

test("a run that ends with nothing armed tells its requester once; the safety net finds the same episode and says nothing more", async () => {
  w = await world();
  const f = await family();
  const kid = await w.tx((x) => createTask(x, { title: "kid", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner" }));
  await w.settled(kid);
  await until("the requester is told", async () => (await told(f.parent, f.ptask)).length === 1);
  await quiet();
  await quiet();
  expect(await told(f.parent, f.ptask)).toHaveLength(1);
  const item = String((await w.q("select id from core.work_items where task_id = $1", [kid]))[0]?.id);
  // The child's episode is claimed once (the parent's own may be too: it is a different item).
  expect((await claims()).filter((c) => c.effect_key === episodeKey(item))).toHaveLength(1);
});

test("a retried execution of an already-reported item does not tell its requester again", async () => {
  w = await world({ attempts: 1 });
  const f = await family();
  w.bodies.set(f.child, async () => {
    throw new Error("poison");
  });
  const kid = await w.tx((x) => createTask(x, { title: "kid", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner" }));
  await w.settled(kid);
  await until("the requester is told", async () => (await heard(f.parent, f.ptask)).length === 1);
  await w.tx((x) => retry(x, f.child, kid, w.owner));
  await w.settled(kid, 2);
  await quiet();
  await quiet();
  expect(await heard(f.parent, f.ptask)).toHaveLength(1);
}, 30_000);

test("the same item failed through both paths (a run that did not finish, then a thrown error) is reported once", async () => {
  w = await world({ attempts: 1 });
  const f = await family();
  let runs = 0;
  w.bodies.set(f.child, async () => {
    if (runs++ === 0) return { unfinished: { why: "stuck", code: "failed" as const, cause: "failed" as const } };
    throw new Error("poison");
  });
  const kid = await w.tx((x) => createTask(x, { title: "kid", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner" }));
  await w.settled(kid);
  await until("the requester is told", async () => (await heard(f.parent, f.ptask)).length === 1);
  await w.tx((x) => retry(x, f.child, kid, w.owner));
  await w.settled(kid, 2);
  expect((await w.attempts(kid)).map((a) => a.state)).toEqual(["failed", "failed"]);
  await quiet();
  expect(await heard(f.parent, f.ptask)).toHaveLength(1);
}, 30_000);

test("a failure whose message is spend_limit still notifies the owner; only a real spend-limit outcome is suppressed", async () => {
  w = await world({ attempts: 1 });
  const a = await w.agent("a");
  const other = await w.agent("other");
  w.bodies.set(a, async () => {
    throw new Error("spend_limit");
  });
  // Filed by an agent with no live parent, so the parked failure routes to the owner.
  const task = await w.tx((x) => createTask(x, { title: "Misleading failure", assignee: { agent: a }, by: as(other), authority: "owner" }));
  await w.settled(task);
  expect(await w.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "spend_limit", code: "error" }]);
  const told = await w.events("notice.owner");
  expect(told).toHaveLength(1);
  expect(told[0]?.task_id).toBe(task);
  expect(z.object({ text: z.string() }).parse(told[0]?.body).text).toContain("a's run failed: spend_limit");
}, 30_000);

test("a standing task (a self-filed log) whose newest run is done is not unarmed; an ordinary self-filed task still is", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async () => ({}));
  const log = await w.tx((x) => createTask(x, { title: "Red team log", body: "log", assignee: { agent: a }, by: as(a), authority: "owner", standing: true }));
  const plain = await w.tx((x) => createTask(x, { title: "one-off", body: "do it", assignee: { agent: a }, by: as(a), authority: "owner" }));
  await w.settled(log);
  await w.settled(plain);
  const found = async (task: TaskId) => (await w.q(`select 1 from (${unarmedSql("$1", "$2", false)}) u`, [w.ws, task])).length;
  expect((await w.q("select created_by->>'standing' as standing from core.tasks where id = $1", [log]))[0]?.standing).toBe("true");
  expect(await found(log)).toBe(0);
  expect(await found(plain)).toBe(1);
});

test("the legacy Fleet issues log migration marks an open self-filed source:fleet-issues-log task standing and leaves others alone", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async () => ({}));
  const legacy = await w.tx((x) => createTask(x, { title: "Fleet issues", body: "log", assignee: { agent: a }, by: as(a), authority: "owner", markers: ["source:fleet-issues-log"] }));
  const plain = await w.tx((x) => createTask(x, { title: "one-off", body: "do it", assignee: { agent: a }, by: as(a), authority: "owner", markers: ["source:other-log"] }));
  const closed = await w.tx((x) => createTask(x, { title: "Old Fleet issues", body: "log", assignee: { agent: a }, by: as(a), authority: "owner", markers: ["source:fleet-issues-log"] }));
  await w.tx((x) => close(x, closed, "cancelled", w.owner));
  await w.settled(legacy);
  await w.settled(plain);
  const found = async (task: TaskId) => (await w.q(`select 1 from (${unarmedSql("$1", "$2", false)}) u`, [w.ws, task])).length;
  const standing = async (task: TaskId) => (await w.q("select created_by->>'standing' as standing from core.tasks where id = $1", [task]))[0]?.standing;
  expect(await found(legacy)).toBe(1);
  await w.db.owner.pool.query(LEGACY_FLEET_LOG_MIGRATION);
  await w.db.owner.pool.query(LEGACY_FLEET_LOG_MIGRATION);
  expect(await standing(legacy)).toBe("true");
  expect(await standing(closed)).toBeNull();
  expect(await standing(plain)).toBeNull();
  expect(await found(legacy)).toBe(0);
  expect(await found(plain)).toBe(1);
});

test("a routine's schedule standing mark does not exempt its orphaned feed task from the unarmed detector", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async () => ({}));
  const feed = await w.tx((x) => createTask(x, { title: "feed", body: "run", assignee: { agent: a }, by: { kind: "schedule", schedule: "s1", standing: true }, authority: "owner" }));
  await w.settled(feed);
  expect((await w.q("select created_by->>'standing' as standing from core.tasks where id = $1", [feed]))[0]?.standing).toBe("true");
  const found = async (task: TaskId) => (await w.q(`select 1 from (${unarmedSql("$1", "$2", false)}) u`, [w.ws, task])).length;
  // No subscription row: its routine is gone, so the former feed task is ordinary work with nothing armed.
  expect(await found(feed)).toBe(1);
});

test("a standing child (a log) does not hold its parent unarmed; an ordinary open child does", async () => {
  w = await world();
  const f = await family();
  const log = await w.tx((x) => createTask(x, { title: "log", body: "log", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner", standing: true }));
  await w.settled(log);
  const found = async (task: TaskId) => (await w.q(`select 1 from (${unarmedSql("$1", "$2", false)}) u`, [w.ws, task])).length;
  expect(await found(f.ptask)).toBe(1);
  await w.tx((x) => createTask(x, { title: "kid", body: "do it", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner", hold: true }));
  expect(await found(f.ptask)).toBe(0);
});

test("a report already made under the episode key (a parked failure's) is the report: nothing more is said", async () => {
  w = await world();
  const f = await family();
  const kid = await w.tx((x) => createTask(x, { title: "kid", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner", hold: true }));
  const item = `work:${f.child}:${kid}:1`;
  await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state, ended_at) values ($1, $2, $3, $4, 0, 1, 'k', 'done', now())", [w.ws, item, f.child, kid]);
  await w.q("insert into core.effects (workspace_id, effect_key, work_item, kind) values ($1, $2, $3, 'episode')", [w.ws, episodeKey(item), item]);
  await quiet();
  expect(await told(f.parent, f.ptask)).toHaveLength(0);
});

test("a stopped item and a task that never ran are not reported; a timed wake and an open blocker arm a task", async () => {
  w = await world();
  const blocker = await w.tx((x) => createTask(x, { title: "blocker", assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
  const timed = await w.agent("timed");
  const blocked = await w.agent("blocked");
  const stopper = await w.agent("stopper");
  const plain = await w.agent("plain");
  const hold = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  w.bodies.set(timed, async (ctx) => (await ctx.wake("w", { due: new Date(Date.now() + 3_600_000), note: "later" }), {}));
  w.bodies.set(blocked, async (ctx) => (await ctx.act("block", async (x, by) => block(x, ctx.task, [blocker], { actor: by.actor, authority: by.authority })), {}));
  w.bodies.set(stopper, async () => (running.resolve(), await hold.promise, {}));
  w.bodies.set(plain, async () => ({}));
  const t1 = await w.task(timed);
  const t2 = await w.task(blocked);
  const t3 = await w.task(stopper);
  // Never ran: a task with an empty request starts nothing.
  const t4 = await w.tx((x) => createTask(x, { title: "empty", body: "", assignee: { agent: plain }, by: w.owner, authority: "owner", needsRequest: true }));
  await running.promise;
  await w.tx((x) => stop(x, t3, w.owner));
  hold.resolve();
  await Promise.all([t1, t2].map((t) => w.settled(t)));
  await w.settled(t3);
  await quiet();
  expect(await claims()).toEqual([]);
  expect(await w.q("select 1 from core.unarmed_checks")).toEqual([]);
  // The plain run of the same shape is reported, so the checks above can fail.
  const t5 = await w.task(plain);
  await w.settled(t5);
  await quiet();
  expect(await claims()).toHaveLength(1);
  expect(t4).toBeDefined();
});

test("a module-filed task is told to its filing module as an event only that module reads; unsubscribed, the settler hears", async () => {
  w = await world();
  const a = await w.agent("a");
  const settler = await w.agent("steward", true);
  w.bodies.set(a, async () => ({}));
  w.bodies.set(settler, async () => ({}));
  await subscribe("ship", "other");
  const t1 = await filedFor(a, "k1", "ship");
  await w.settled(t1);
  await until("the event", async () => (await w.events(UNARMED_EVENT)).length === 1);
  await quiet();
  const [e] = await w.events(UNARMED_EVENT);
  expect(e?.body).toMatchObject({ module: "ship", agent: a });
  // Told to the module, not the settler.
  expect((await w.q("select 1 from core.inputs where agent_id = $1", [settler])).length).toBe(0);
  // A filing module that reads no such event: the settler is told.
  const t2 = await filedFor(a, "k2", "nobody");
  await w.settled(t2);
  await until("the settler is told", async () => (await settled(settler)) === 1);
  expect(await w.events(UNARMED_EVENT)).toHaveLength(1);
});

test("the owner's own task that ends with nothing armed is told with no page, and a child's close asks for the check of what it was holding up", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async () => ({}));
  const mine = await w.task(a);
  await w.settled(mine);
  await quiet();
  expect(await w.events("notice.owner")).toHaveLength(0);
  expect((await claims())[0]?.result).toMatchObject({ to: "owner" });
  // A parent whose only child closes with no delivery to it: found by the same check right after the close.
  const f = await family();
  const kid = await w.tx((x) => createTask(x, { title: "kid", assignee: { user: w.ownerId }, parent: f.ptask, by: as(f.parent), authority: "owner" }));
  await w.tx((x) => stop(x, f.ptask, w.owner));
  await w.tx((x) => close(x, kid, "cancelled", w.owner));
  await w.settled(f.ptask, 2);
  await quiet();
  // The close delivered its result to the parent (armed again) and the check it asked for was run and cleared.
  expect((await w.q("select 1 from core.unarmed_checks")).length).toBe(0);
  expect(await told(f.parent, f.ptask)).toHaveLength(0);
  expect((await w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.done'", [f.ptask])).length).toBe(1);
});

test("a parked failure goes to the filing module as task.unarmed under the episode claim; the settler hears nothing, and an unsubscribed module's still goes to the settler", async () => {
  w = await world({ attempts: 1 });
  const a = await w.agent("a");
  const settler = await w.agent("steward", true);
  w.bodies.set(a, async () => {
    throw new Error("poison");
  });
  w.bodies.set(settler, async () => ({}));
  await subscribe("ship");
  const t1 = await filedFor(a, "k1", "ship");
  await w.settled(t1);
  await until("the event", async () => (await w.events(UNARMED_EVENT)).length === 1);
  await quiet();
  await quiet();
  const [e] = await w.events(UNARMED_EVENT);
  expect(e?.body).toMatchObject({ module: "ship", agent: a, why: "parked", reason: expect.stringContaining("poison") });
  const item = String((e?.body as { item: string }).item);
  expect(await w.events(UNARMED_EVENT)).toHaveLength(1);
  expect(await settled(settler)).toBe(0);
  expect((await claims()).filter((c) => c.effect_key === episodeKey(item))).toHaveLength(1);
  expect(await guarded(t1, item)).toBe(1);
  // A module that reads nothing: the settler is told, as before.
  const t2 = await filedFor(a, "k2", "nobody");
  await w.settled(t2);
  await until("the settler is told", async () => (await settled(settler)) === 1);
  expect(await w.events(UNARMED_EVENT)).toHaveLength(1);
});

test("a settler's own task that fails and parks is settled by the settler, never paged to the owner", async () => {
  w = await world({ attempts: 1 });
  const steward = await w.agent("steward", true);
  let target: TaskId | undefined;
  w.bodies.set(steward, async (ctx) => {
    if (ctx.task === target) throw new Error("harness 503");
    return {};
  });
  const monitor = await w.tx((x) =>
    createTask(x, { title: "Fleet Ops: check", assignee: { agent: steward }, by: as(steward), authority: "owner", inserted: (task) => (target = task) }),
  );
  await w.settled(monitor);
  const input = await until("the settler is told of the failure", async () => (await w.q("select body from core.inputs where agent_id = $1 and body->>'kind' = 'child.failed'", [steward]))[0]?.body);
  expect(await w.events("notice.owner")).toHaveLength(0);
  expect(input).toMatchObject({ kind: "child.failed", child: monitor, why: expect.stringContaining("harness 503") });
});

test("a retried execution of an already-reported item is reported again to its filing module", async () => {
  w = await world({ attempts: 1 });
  const a = await w.agent("a");
  const settler = await w.agent("steward", true);
  w.bodies.set(a, async () => {
    throw new Error("poison");
  });
  w.bodies.set(settler, async () => ({}));
  await subscribe("ship");
  const t = await filedFor(a, "k-retry", "ship");
  await w.settled(t);
  await until("the first report", async () => (await w.events(UNARMED_EVENT)).length === 1);
  const [first] = await w.events(UNARMED_EVENT);
  const item = String((first?.body as { item: string }).item);
  // The owner retries the parked item: the second execution parks again on the same work item.
  await w.tx((x) => retry(x, a, t, w.owner));
  await w.settled(t, 2);
  await until("the retry's report", async () => (await w.events(UNARMED_EVENT)).length === 2);
  const events = await w.events(UNARMED_EVENT);
  expect(events.map((e) => (e.body as { item: string }).item)).toEqual([item, item]);
  expect(events[0]?.source_id).not.toBe(events[1]?.source_id);
  expect((await claims()).filter((c) => c.effect_key === episodeKey(item))).toHaveLength(1);
  expect(await settled(settler)).toBe(0);
}, 30_000);

test("a refusal that parks the item goes to the filing module once, and the owner is still told of the install's limit", async () => {
  w = await world();
  const a = await w.agent("a");
  const settler = await w.agent("steward", true);
  w.bodies.set(a, async () => {
    throw new PolicyRefused("spend_limit", "limit");
  });
  w.bodies.set(settler, async () => ({}));
  await subscribe("ship");
  const t1 = await filedFor(a, "k1", "ship");
  await w.settled(t1);
  await until("the event", async () => (await w.events(UNARMED_EVENT)).length === 1);
  await quiet();
  const [e] = await w.events(UNARMED_EVENT);
  expect(e?.body).toMatchObject({ module: "ship", agent: a, why: "refused", reason: "spend_limit" });
  expect(await w.events(UNARMED_EVENT)).toHaveLength(1);
  expect(await settled(settler)).toBe(0);
  expect(await guarded(t1, String((e?.body as { item: string }).item))).toBe(1);
  expect((await w.events("notice.owner")).length).toBeGreaterThan(0);
});

test("a task waiting on the owner, a typed wait or an open owner task is armed: the module is never told it is unarmed", async () => {
  w = await world();
  const waiter = await w.agent("waiter");
  const blocked = await w.agent("blocked");
  const blocker = await w.tx((x) => createTask(x, { title: "owner's", assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
  w.bodies.set(waiter, async (ctx) => (await ctx.act("wait", async (x) => waitOn(x, ctx.task, { kind: "reply", wait: "o:reply:q", requester: { kind: "owner" } })), {}));
  w.bodies.set(blocked, async (ctx) => (await ctx.act("block", async (x, by) => block(x, ctx.task, [blocker], { actor: by.actor, authority: by.authority })), {}));
  await subscribe("ship");
  const t1 = await filedFor(waiter, "k1", "ship");
  const t2 = await filedFor(blocked, "k2", "ship");
  await Promise.all([t1, t2].map((t) => w.settled(t)));
  await quiet();
  await quiet();
  expect(await w.events(UNARMED_EVENT)).toHaveLength(0);
  expect(await w.q("select status from core.tasks where id = $1", [t1])).toEqual([{ status: "waiting_owner" }]);
});

test("a parked failure's report carries no more authority than the task was filed with, though the run that failed held the owner's", async () => {
  w = await world({ attempts: 1 });
  const f = await family();
  let runs = 0;
  w.bodies.set(f.child, async () => (runs++ === 0 ? {} : { unfinished: { why: "stuck", code: "failed" as const, cause: "failed" as const } }));
  const kid = await w.tx((x) => createTask(x, { title: "kid", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "external" }));
  await w.settled(kid);
  await until("the first episode is told", async () => (await heard(f.parent, f.ptask)).length === 1);
  // The owner's word starts a run that holds the owner's authority alone; the task was still filed from outside.
  await w.tx((x) => comment(x, kid, { body: "go on", by: w.owner }));
  await w.settled(kid, 2);
  await until("the failure is told", async () => (await heard(f.parent, f.ptask)).length === 2);
  expect((await w.q("select authority from core.attempts where task_id = $1 order by started_at", [kid])).map((r) => r.authority)).toEqual(["external", "owner"]);
  const told = await w.q("select authority from core.inputs where agent_id = $1 and task_id = $2 and body->>'kind' in ('child.unarmed', 'child.failed') order by revision", [f.parent, f.ptask]);
  expect(told.map((r) => r.authority)).toEqual(["external", "external"]);
}, 30_000);

test("unsettled settler-bound tasks file digests naming every one, and a second sweep files none", async () => {
  w = await world();
  const a = await w.agent("a");
  const steward = await w.agent("steward", true);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  w.bodies.set(a, async () => ({}));
  // Hold the settler's runs so a generation cannot finish and start the next while the pass is still appending.
  w.bodies.set(steward, async () => {
    await gate;
    return {};
  });
  const made: TaskId[] = [];
  for (let i = 0; i < 10; i++) made.push(await w.tx((x) => createTask(x, { title: `stalled routine ${i}`, assignee: { agent: a }, by: { kind: "system" }, authority: "owner" })));
  try {
    await Promise.all(made.map((t) => w.settled(t)));
    const digests = () => w.q("select t.id, t.body from core.tasks t join core.effects e on e.workspace_id = t.workspace_id and e.ref_id = t.id::text where e.kind = 'create_task' and e.effect_key like 'settle-digest:%' order by t.number");
    await quiet();
    const first = await digests();
    // One open digest gathers the pass; a run already active takes the next generation for what arrives after it started.
    // Generations can interleave while a settler run is active, but every item is named once and the pass still batches.
    expect(first.length).toBeGreaterThanOrEqual(1);
    expect(first.length).toBeLessThan(made.length);
    const bodies = first.map((d) => String(d.body)).join("\n");
    for (const t of made) {
      const [row] = await w.q("select number, title from core.tasks where id = $1", [t]);
      const line = `#${String(row?.number)} ${String(row?.title)}`;
      expect(bodies.split(line)).toHaveLength(2);
    }
    expect(await w.q("select count(*)::int as n from core.tasks where assignee_agent_id = $1", [steward])).toEqual([{ n: first.length }]);
    await quiet();
    expect(await digests()).toHaveLength(first.length);
  } finally {
    release();
  }
  await until("the settler's digest runs finish", async () => (await w.q("select 1 from core.attempts x join core.tasks t on t.id = x.task_id where t.assignee_agent_id = $1 and x.state = 'running'", [steward])).length === 0);
});

// A check that found no digest before it took the numbering lock never waits on a digest row after it: a digest a moment ago
// reopened and row-locked by one that then asks for the number would otherwise deadlock with it.
test("a digest that appears while a check waits for the numbering lock never deadlocks the check", async () => {
  w = await world();
  const a = await w.agent("a");
  const steward = await w.agent("steward", true);
  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  w.bodies.set(a, async () => {
    await gate;
    return {};
  });
  w.bodies.set(steward, async () => ({}));
  const digest = await w.tx((x) => createTask(x, { title: "Unarmed tasks need settling", assignee: { agent: steward }, by: { kind: "system" }, authority: "external", effect: { key: `settle-digest:${steward}:1`, item: steward } }));
  await w.settled(digest);
  await w.tx((x) => close(x, digest, "done", w.owner));
  const stalled = await w.tx((x) => createTask(x, { title: "stalled routine", assignee: { agent: a }, by: { kind: "system" }, authority: "owner" }));
  await until("the run starts", async () => (await w.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [stalled])).length > 0);
  // Sessions queued for an advisory lock in this test's database (pg_locks needs no privilege to read other sessions).
  const numberingWaits = async () => z.coerce.number().parse((await w.q("select count(*) as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())"))[0]?.n);
  let numbering: pg.PoolClient | undefined;
  let other: pg.PoolClient | undefined;
  try {
    numbering = await w.core.store.pool.connect();
    other = await w.core.store.pool.connect();
    await numbering.query("begin");
    await lockNumbering(numbering, w.ws);
    // The run ends with nothing armed: its check finds no open digest and queues behind the numbering lock.
    finish();
    await until("the check waits for the numbering lock", async () => (await numberingWaits()) > 0);
    await w.q("update core.tasks set status = 'open' where id = $1", [digest]);
    // Another writer takes the digest's row, then asks for the number: the order every task update uses.
    await other.query("begin");
    await other.query("select 1 from core.tasks where id = $1 for no key update", [digest]);
    const numbered = other.query("select pg_advisory_xact_lock(hashtext('core.tasks.number:' || $1))", [w.ws]);
    await until("the writer waits for the numbering lock", async () => (await numberingWaits()) > 1);
    await numbering.query("commit");
    await numbered;
    await other.query("commit");
  } finally {
    finish();
    await numbering?.query("rollback").catch(() => undefined);
    await other?.query("rollback").catch(() => undefined);
    numbering?.release();
    other?.release();
  }
  // The check went through on its first try: the digest it did not lock is untouched and the item opened the next generation (a
  // check that deadlocked and ran again would have found the reopened digest and appended to it).
  const [row] = await w.q("select number from core.tasks where id = $1", [stalled]);
  const line = `#${String(row?.number)} stalled routine`;
  const next = await until("the stalled task is in a digest", async () => (await w.q("select e.effect_key from core.tasks t join core.effects e on e.ref_id = t.id::text where e.kind = 'create_task' and e.effect_key like 'settle-digest:%' and t.body like $1", [`%${line}%`]))[0]);
  expect(next.effect_key).toBe(`settle-digest:${steward}:2`);
  expect(z.string().parse((await w.q("select body from core.tasks where id = $1", [digest]))[0]?.body)).not.toContain(line);
});

test("a closed digest lets a later pass file a new one for its new items", async () => {
  w = await world();
  const a = await w.agent("a");
  const steward = await w.agent("steward", true);
  w.bodies.set(a, async () => ({}));
  w.bodies.set(steward, async () => ({}));
  const first = await w.tx((x) => createTask(x, { title: "first stalled routine", assignee: { agent: a }, by: { kind: "system" }, authority: "owner" }));
  await w.settled(first);
  await quiet();
  const digests = () => w.q("select t.id, t.body, t.status from core.tasks t join core.effects e on e.workspace_id = t.workspace_id and e.ref_id = t.id::text where e.kind = 'create_task' and e.effect_key like 'settle-digest:%' order by t.number");
  const [closed] = await digests();
  await w.tx((x) => close(x, TaskId.parse(closed?.id), "done", w.owner));
  const late = await w.tx((x) => createTask(x, { title: "late stalled routine", assignee: { agent: a }, by: { kind: "system" }, authority: "owner" }));
  await w.settled(late);
  await quiet();
  const all = await digests();
  expect(all).toHaveLength(2);
  const open = all.find((d) => d.status === "open");
  expect(String(open?.body)).toContain("late stalled routine");
  expect(await w.q("select effect_key from core.effects where kind = 'create_task' and effect_key like $1 order by effect_key", [`settle-digest:${steward}:%`])).toEqual([
    { effect_key: `settle-digest:${steward}:1` },
    { effect_key: `settle-digest:${steward}:2` },
  ]);
});

test("a settler notice task's failed run files no notice task and records the failure on the notice", async () => {
  w = await world({ attempts: 1 });
  const a = await w.agent("a");
  const steward = await w.agent("steward", true);
  w.bodies.set(a, async () => {
    throw new Error("harness 403");
  });
  w.bodies.set(steward, async () => ({}));
  const noticeTask = await w.tx((x) =>
    createTask(x, { title: "A delegated task has nothing to move it", assignee: { agent: a }, by: { kind: "system" }, authority: "external", effect: { key: `settle:${randomUUID()}:${randomUUID()}`, item: `episode:${randomUUID()}` } }),
  );
  await w.settled(noticeTask);
  await quiet();
  await quiet();
  expect(await w.q("select 1 from core.tasks where title = 'A delegated task failed'")).toEqual([]);
  expect(await w.q("select count(*)::int as n from core.tasks where assignee_agent_id = $1", [steward])).toEqual([{ n: 0 }]);
  const recorded = await w.q("select body from core.comments where task_id = $1 and kind = 'notice'", [noticeTask]);
  expect(recorded).toHaveLength(1);
  expect(String(recorded[0]?.body)).toContain("No further notice task was filed");
});

test("a settler notice task's spend-limit refusal files no notice task either", async () => {
  w = await world();
  const a = await w.agent("a");
  const steward = await w.agent("steward", true);
  w.bodies.set(a, async () => {
    throw new PolicyRefused("spend_limit", "limit");
  });
  w.bodies.set(steward, async () => ({}));
  const noticeTask = await w.tx((x) =>
    createTask(x, { title: "A delegated task has nothing to move it", assignee: { agent: a }, by: { kind: "system" }, authority: "external", effect: { key: `settle:${randomUUID()}:${randomUUID()}`, item: `episode:${randomUUID()}` } }),
  );
  await w.settled(noticeTask);
  await quiet();
  await quiet();
  expect(await w.q("select 1 from core.tasks where title = 'A delegated task was refused'")).toEqual([]);
  expect(await w.q("select count(*)::int as n from core.tasks where assignee_agent_id = $1", [steward])).toEqual([{ n: 0 }]);
  const recorded = await w.q("select body from core.comments where task_id = $1 and kind = 'notice'", [noticeTask]);
  expect(recorded).toHaveLength(1);
  expect(String(recorded[0]?.body)).toContain("No further notice task was filed");
});

test("a child filed while the check waits on the numbering lock keeps its parent armed", async () => {
  w = await world();
  const f = await family();
  let born!: () => void;
  let release!: () => void;
  const created = new Promise<void>((r) => (born = r));
  const gate = new Promise<void>((r) => (release = r));
  // The child's filing takes the numbering lock and holds it until this transaction commits, so a check that reads before the
  // lock is granted cannot see it.
  const filing = w.tx(async (x) => {
    await createTask(x, { title: "kid", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner" });
    born();
    await gate;
  });
  await created;
  // A scheduler pass runs the unarmed checks; it must block on the child's numbering lock, then read again once it commits.
  const scheduler = startScheduler(w.core.store, deps(), { ticks: false });
  const passing = scheduler.pass();
  await until("the check waits for the child's numbering lock", async () => (await w.q("select 1 from pg_locks where locktype = 'advisory' and not granted limit 1")).length === 1);
  release();
  await filing;
  await passing;
  await scheduler.close();
  await quiet();
  expect(await w.q("select 1 from core.effects where effect_key like 'failed:%' and ref_id = $1::text", [f.ptask])).toEqual([]);
  expect((await w.q("select status from core.tasks where id = $1", [f.ptask]))[0]?.status).toBe("open");
}, 30_000);

test("a digest appended while the settler's run is active files the next generation instead", async () => {
  w = await world();
  const a = await w.agent("a");
  const steward = await w.agent("steward", true);
  let releaseRun!: () => void;
  const runGate = new Promise<void>((r) => (releaseRun = r));
  w.bodies.set(a, async () => ({}));
  // Hold the settler's digest run open so the next item arrives after it read the body but before it closes the task.
  w.bodies.set(steward, async () => {
    await runGate;
    return {};
  });
  const digests = () => w.q("select t.id, t.body, t.status from core.tasks t join core.effects e on e.workspace_id = t.workspace_id and e.ref_id = t.id::text where e.kind = 'create_task' and e.effect_key like 'settle-digest:%' order by t.number");
  const first = await w.tx((x) => createTask(x, { title: "first stalled routine", assignee: { agent: a }, by: { kind: "system" }, authority: "owner" }));
  await w.settled(first);
  await quiet();
  const [gen1] = await digests();
  expect(gen1).toBeTruthy();
  const all = await (async () => {
    try {
      await until("the settler's digest run is active", async () => (await w.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [gen1?.id])).length === 1);
      const second = await w.tx((x) => createTask(x, { title: "second stalled routine", assignee: { agent: a }, by: { kind: "system" }, authority: "owner" }));
      await w.settled(second);
      await quiet();
      return await digests();
    } finally {
      releaseRun();
    }
  })();
  expect(all).toHaveLength(2);
  expect(String(all[0]?.body)).not.toContain("second stalled routine");
  expect(String(all[1]?.body)).toContain("second stalled routine");
  await until("the settler's runs finish", async () => (await w.q("select 1 from core.attempts where task_id = any($1::uuid[]) and state = 'running'", [all.map((d) => d.id)])).length === 0);
}, 30_000);

test("a module that said it holds no waits does not hold up a report while its worker can't answer", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-waitless-"));
  mkdirSync(join(root, "idle", "src"), { recursive: true });
  writeFileSync(join(root, "idle", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: idle\ntitle: Idle\ndescription: A module that holds no waits.\nworker: { entry: src/main.ts }\nconnections:\n  idle:\n    transport: { kind: worker }\n    tools: { read: [spin] }\n");
  writeFileSync(join(root, "idle", "src", "main.ts"), "export default { tools: { idle: { spin: () => { for (;;); } } } };\n");
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-waitless-vault-")));
  await vault.put("agent_token_key", "k".repeat(48));
  w = await world({ modules: { dirs: { official: root }, runDir: mkdtempSync(join(tmpdir(), "ahq-waitless-run-")), vault, livenessMs: 60_000, credentials: { headers: async () => undefined } } });
  const host = w.core.modules;
  if (!host) throw new Error("the world has no module host");
  const f = await family();
  const child = async () => w.settled(await w.tx((x) => createTask(x, { title: "kid", assignee: { agent: f.child }, parent: f.ptask, by: as(f.parent), authority: "owner" })));
  await child();
  await until("the requester is told", async () => (await told(f.parent, f.ptask)).length === 1);
  // Its worker's event loop held by a tool that never returns: it answers nothing until the host stops it.
  void host.workers.invoke("idle", "tool:idle.spin", {}, 60_000);
  await child();
  await until("the requester is told again", async () => (await told(f.parent, f.ptask)).length === 2, 5_000);
}, 30_000);
