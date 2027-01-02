import { afterEach, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { append } from "../../src/events/index.ts";
import { AttemptId, SandboxId, TaskId, UserId, WorkspaceId, type AgentId } from "../../src/kinds/index.ts";
import { agentReview, checkOwnerCall, close, comment, connectionGrants, createTask, enqueue, fleetStatus, itemOwner, raiseIncident, recordKernelStall, resumeWait, startScheduler, syncModuleSubscriptions } from "../../src/work/index.ts";
import { dueClock } from "../../src/proc/index.ts";
import { coreTools } from "../../src/loop/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { lastTry } from "../box-ends.ts";
import { boardHost, external, world, type Delivered, type World } from "../fixture.ts";
import { fileVault } from "../file-vault.ts";
import { settingsWorld } from "../settings-fixture.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault } from "../fixtures/source-world.ts";
import { fixtures } from "../modhost-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

// The fleet's settler (the agent of the module providing fleet_ops, the Fleet Steward): its seams on the core. A stuck task
// is settled with its reads and writes, a question nobody nearer answers reaches it and is answered from the owner's recorded
// decisions, and a module's alert files a task for it while one is on, else for the named agent.

let l: LoopWorld | undefined;
let w: World | undefined;
afterEach(async () => {
  await l?.close();
  await w?.close();
  l = undefined;
  w = undefined;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
const texts = (x: LoopWorld, agent: AgentId) => x.calls(agent).map((c) => c.text);
const lastSpec = async (x: LoopWorld, agent: AgentId) => JSON.stringify((await x.specs(agent)).at(-1));
// The agent's box of its n-th run: a wake starts a new box whose prompt carries what woke it.
const boxOf = (x: LoopWorld | undefined, agent: AgentId, n: number) => until(`box ${n} of the agent`, async () => ((await x?.specs(agent))?.length ?? 0) >= n);
const numberOf = async (x: LoopWorld | World, task: TaskId) => Number((await x.q("select number from core.tasks where id = $1", [task]))[0].number);
const fromSchedule = (x: LoopWorld, agent: AgentId, title: string) =>
  x.tx((t) => createTask(t, { title, assignee: { agent }, by: { kind: "schedule", schedule: "routine" }, authority: "owner" }));

test("a stuck task gets settled: the settler reads it in fleet_status and moves it, and only the settler holds that read", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const c = await l.agent("c");
  // b's task ran once and was left open with nothing armed: nobody is moving it, and the core has said so once.
  l.replyAs(b, { events: calls(call("b1", "core__task_get", {})) }, { events: answer("Started.") });
  const stuck = await l.task(b, { title: "export the report" });
  await l.settled(stuck);
  await until("the unarmed report", async () => ((await l?.q("select 1 from core.effects where kind = 'episode'"))?.length ?? 0) > 0);
  const n = await numberOf(l, stuck);

  l.replyAs(steward, { events: calls(call("s1", "core__fleet_status", {})) }, { events: calls(call("s2", "core__task_assign", { task: n, to: "c" })) }, { events: answer("Moved it.") });
  l.replyAs(c, { events: answer("On it.") });
  const check = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(check);
  const said = texts(l, steward);
  // The read is fenced data: the unarmed task is in it with its agent.
  expect(said[0]).toMatch(new RegExp(`"unarmed":\\{"items":\\[\\{"number":${n},"title":"export the report","agent":"b"`));
  expect(said[1]).toBe(`task #${n} reassigned to c`);
  expect((await l.q("select assignee_agent_id from core.tasks where id = $1", [stuck]))[0].assignee_agent_id).toBe(c);

  // Any other agent is never offered the read, may not call it, and moves only its own tasks.
  l.replyAs(b, { events: calls(call("b1", "core__fleet_status", {}), call("b2", "core__task_assign", { task: n, to: "b" })) }, { events: answer("Done.") });
  const other = await l.task(b, { title: "anything" });
  await l.settled(other);
  expect(texts(l, b).slice(-2)).toEqual([expect.stringContaining("unknown_tool"), expect.stringContaining("not_yours")]);
}, 30_000);

test("fleet_status leaves out an unarmed task while a module holds a wait for it, including when the module cannot answer, and lists it again once the wait ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-waits-"));
  mkdirSync(join(dir, "hold", "src"), { recursive: true });
  mkdirSync(join(dir, "hold", "migrations"), { recursive: true });
  writeFileSync(join(dir, "hold", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: hold\ntitle: hold\ndescription: A module that holds waits in its own table.\nmigrations: true\nworker: { entry: src/main.ts }\n");
  writeFileSync(join(dir, "hold", "migrations", "0001_waits.sql"), "create table task_waits (task uuid primary key, fails boolean not null default false);\n");
  writeFileSync(join(dir, "hold", "src", "main.ts"), `export default { hooks: { waits: async (input, ctx) => {
    const r = await ctx.db.query("select fails from task_waits where task = $1", [String(input.task)]);
    if (r.rows[0]?.fails === true) throw new Error("worker cannot answer");
    return { armed: r.rowCount > 0 };
  } } };`);
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-waits-vault-")));
  await vault.put("agent_token_key", "k".repeat(48));
  await vault.put("send_auth_key", "send-auth-key-0123456789-0123456789");
  l = await loopWorld({ modules: { dirs: { official: dir }, runDir: mkdtempSync(join(tmpdir(), "ahq-waits-run-")), vault, livenessMs: 10_000, credentials: { headers: async () => undefined } } });
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  l.replyAs(b, { events: calls(call("b1", "core__task_comment", { body: "On it." })) }, { events: answer("Started.") });
  const stuck = await l.task(b, { title: "export the report" });
  await l.settled(stuck);
  await until("the unarmed report", async () => ((await l?.q("select 1 from core.effects where kind = 'episode' and ref_id = $1", [stuck]))?.length ?? 0) > 0);
  const n = await numberOf(l, stuck);
  const unarmed = async () => {
    l!.replyAs(steward, { events: calls(call("s1", "core__fleet_status", {})) }, { events: answer("Read.") });
    await l!.settled(await l!.task(steward, { title: "Fleet Ops: check" }));
    const text = l!.calls(steward).filter((c) => c.name === "core__fleet_status").at(-1)?.text ?? "";
    const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { unarmed: { items: { number: number }[] } };
    return out.unarmed.items.map((i) => i.number);
  };
  const wait = (sql: string) => l!.db.owner.pool.query(sql, [stuck]);
  expect(await unarmed()).toContain(n);

  await l.db.owner.pool.query('insert into "mod_hold".task_waits (task) values ($1)', [stuck]);
  expect(await unarmed()).not.toContain(n);
  // A module that cannot answer counts as holding the wait, as the unarmed sweep counts it.
  await wait('update "mod_hold".task_waits set fails = true where task = $1');
  expect(await unarmed()).not.toContain(n);
  await wait('delete from "mod_hold".task_waits where task = $1');
  expect(await unarmed()).toContain(n);

  // The unarmed sweep agrees: with the wait armed and its report cleared, the sweep reports nothing; once the wait ends it reports the task again.
  const item = String((await l.q("select id from core.work_items where task_id = $1 order by ended_at desc nulls first, id desc limit 1", [stuck]))[0]?.id);
  const episode = `failed:${item}`;
  const reported = async () => (await l!.q("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [l!.ws, episode])).length;
  await l.db.owner.pool.query("delete from core.effects where workspace_id = $1 and effect_key = $2", [l.ws, episode]);
  await l.db.owner.pool.query('insert into "mod_hold".task_waits (task) values ($1)', [stuck]);
  const sweep = async () => {
    const s = startScheduler(l!.core.store, l!.core.work, { ticks: false });
    await s.pass();
    await s.close();
  };
  await sweep();
  expect(await reported()).toBe(0);
  await wait('delete from "mod_hold".task_waits where task = $1');
  await sweep();
  expect(await reported()).toBe(1);
  expect(await unarmed()).toContain(n);
}, 30_000);

test("fleet_status bounds each module-wait batch by the remaining budget and resumes later candidates with unarmed_after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-waits-"));
  mkdirSync(join(dir, "slow", "src"), { recursive: true });
  mkdirSync(join(dir, "slow", "migrations"), { recursive: true });
  writeFileSync(join(dir, "slow", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: slow\ntitle: slow\ndescription: A module whose wait check can be slow.\nmigrations: true\nworker: { entry: src/main.ts }\n");
  writeFileSync(join(dir, "slow", "migrations", "0001_waits.sql"), "create table task_waits (task uuid primary key, fails boolean not null default false, delay_ms int not null default 0, seen int not null default 0);\n");
  writeFileSync(join(dir, "slow", "src", "main.ts"), `export default { hooks: { waits: async (input, ctx) => {
    const r = await ctx.db.query("update task_waits set seen = seen + 1 where task = $1 returning fails, delay_ms", [String(input.task)]);
    if (r.rows[0]?.fails === true) throw new Error("worker cannot answer");
    const ms = Number(r.rows[0]?.delay_ms ?? 0);
    if (ms > 0) await new Promise((done) => { setTimeout(done, ms); });
    return { armed: false };
  } } };`);
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-waits-vault-")));
  await vault.put("agent_token_key", "k".repeat(48));
  await vault.put("send_auth_key", "send-auth-key-0123456789-0123456789");
  l = await loopWorld({ modules: { dirs: { official: dir }, runDir: mkdtempSync(join(tmpdir(), "ahq-waits-run-")), vault, livenessMs: 10_000, credentials: { headers: async () => undefined } } });
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const made: TaskId[] = [];
  for (let i = 0; i < 12; i++) made.push(await l.task(b, { title: `stuck ${i}` }));
  for (const t of made) await l.settled(t);
  // Each run only wrote a message, so it is retried before it is left.
  await lastTry(l, ...made);
  await l.q("update core.pending set due_at = now() where task_id = any($1::uuid[])", [made]);
  await l.core.pass();
  for (const t of made) await l.settled(t, 2);
  const numbers = (await l.q("select number from core.tasks where id = any($1::uuid[]) order by number", [made])).map((r) => Number(r.number));
  expect(numbers).toHaveLength(12);
  await until("all 12 unarmed reports", async () => Number((await l!.q("select count(*)::int as n from core.effects where kind = 'episode' and workspace_id = $1", [l!.ws]))[0]?.n) >= 12);
  await l.db.owner.pool.query('insert into "mod_slow".task_waits (task) select unnest($1::uuid[])', [made]);
  const delays = (first: number, rest: number) => l!.db.owner.pool.query('update "mod_slow".task_waits set delay_ms = case when task = any($1::uuid[]) then $2::int else $3::int end', [made.slice(0, 8), first, rest]);
  const seen = async () => Number((await l!.db.owner.pool.query('select coalesce(sum(seen), 0)::int as n from "mod_slow".task_waits')).rows[0]?.n);
  const replies = () => l!.calls(steward).filter((c) => c.name === "core__fleet_status").length;
  // Starts one fleet_status call in a steward run; `finish` waits for the run and returns the parsed reply.
  const start = async (args: Record<string, unknown> = {}) => {
    l!.replyAs(steward, { events: calls(call("s1", "core__fleet_status", args)) }, { events: answer("Read.") });
    return l!.task(steward, { title: "Fleet Ops: check" });
  };
  const read = (): { unarmed: { items: { number: number }[]; more: boolean; after?: number } } => {
    const text = l!.calls(steward).filter((c) => c.name === "core__fleet_status").at(-1)?.text ?? "";
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  };
  const finish = async (check: TaskId) => {
    await l!.settled(check);
    await l!.tx((x) => close(x, check, "done", l!.owner));
    return read();
  };
  // The first batch runs, then the clock passes the whole-probe budget before the next one starts: the later candidates are
  // not shown, `more` says the list is incomplete, and `after` is the last task number read.
  await delays(200, 0);
  const check1 = await start();
  const r1 = replies() + 1;
  await until("the first read starts checking", async () => (await seen()) >= 8);
  setSystemTime(new Date(Date.now() + 10_000));
  try {
    // The clock is frozen, so `until`'s wall-clock timeout cannot trip: it waits for the tool reply itself.
    await until("the first reply", async () => replies() >= r1 || undefined);
  } finally {
    setSystemTime();
  }
  const first = await finish(check1);
  expect(first.unarmed.items.map((i) => i.number)).toEqual(numbers.slice(0, 8));
  expect(first.unarmed.more).toBe(true);
  expect(first.unarmed.after).toBe(numbers[7]);

  // Reading on from `after` reaches the remaining candidates.
  await delays(0, 0);
  const rest = await finish(await start({ unarmed_after: first.unarmed.after }));
  expect(rest.unarmed.items.map((i) => i.number)).toEqual(numbers.slice(8));
  expect(rest.unarmed.more).toBe(false);
  expect(rest.unarmed.after).toBeUndefined();

  // A batch that starts with part of the budget left is cut at the deadline: its slow hooks are unanswered (armed), so the read
  // returns on time and omits them instead of waiting out the hook timeout.
  await delays(150, 5_000);
  const before = await seen();
  const t0 = process.hrtime.bigint();
  const check3 = await start();
  const r3 = replies() + 1;
  await until("the third read starts checking", async () => (await seen()) >= before + 8);
  setSystemTime(new Date(Date.now() + 9_400));
  try {
    await until("the third reply", async () => replies() >= r3 || undefined);
  } finally {
    setSystemTime();
  }
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const bound = await finish(check3);
  expect(bound.unarmed.items.map((i) => i.number)).toEqual(numbers.slice(0, 8));
  expect(elapsedMs).toBeLessThan(3_000);
}, 60_000);

test("fleet_status applies the unarmed exclusion before the 20-row cap, so an omitted oldest task does not mask another unarmed one", async () => {
  w = await world();
  const a = await w.agent("a");
  w.bodies.set(a, async () => ({}));
  const made = await Promise.all(
    Array.from({ length: 22 }, (_, i) => w!.tx((x) => createTask(x, { title: `cap ${i}`, body: "work", assignee: { agent: a }, by: w!.owner, authority: "owner" }))),
  );
  await Promise.all(made.map((t) => w!.settled(t)));
  const s = startScheduler(w.core.store, w.core.work, { ticks: false });
  await s.pass();
  await s.close();
  await until("all 22 unarmed reports", async () => Number((await w!.q("select count(*)::int as n from core.effects where kind = 'episode'"))[0]?.n) >= 22);
  const excluded = made[0]!;
  await w.q("update core.effects set at = now() - interval '2 hours' where workspace_id = $1 and ref_id = $2", [w.ws, excluded]);
  const allNumbers = (await w.q("select number from core.tasks where id = any($1::uuid[]) order by number", [made])).map((r) => Number(r.number));
  const all = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(all.unarmed.items.map((i) => i.number)).toEqual(allNumbers.slice(0, 20));
  expect(all.unarmed.more).toBe(true);
  const next = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(), 0, { unarmed: { after: allNumbers[19]! } }));
  expect(next.unarmed.items.map((i) => i.number)).toEqual(allNumbers.slice(20));
  expect(next.unarmed.more).toBe(false);
  const kept = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(), 0, { unarmed: { checked: made, armed: [excluded] } }));
  expect(kept.unarmed.items).toHaveLength(20);
  expect(kept.unarmed.more).toBe(true);
  expect(kept.unarmed.items.map((i) => i.number)).not.toContain(Number((await w.q("select number from core.tasks where id = $1", [excluded]))[0]?.number));
  const unchecked = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(), 0, { unarmed: { checked: made.slice(1) } }));
  expect(unchecked.unarmed.items).toHaveLength(20);
  expect(unchecked.unarmed.more).toBe(true);
  expect(unchecked.unarmed.items.map((i) => i.number)).not.toContain(Number((await w.q("select number from core.tasks where id = $1", [excluded]))[0]?.number));
  const none = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(), 0, { unarmed: { checked: [] } }));
  expect(none.unarmed).toEqual({ items: [], more: false });
}, 30_000);

// task_route: the settler puts a stuck open task back in work with its comment, held by its agent when no `to`
// is named, and `unblock` breaks a cycle of tasks blocked on each other at that one. Only the settler drops blockers.
test("the settler restarts a stuck task with its comment, and unblock breaks a blocker cycle there", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const starts = async (title: string) => {
    l!.replyAs(b, { events: calls(call("b0", "core__task_get", {})) }, { events: answer("Started.") });
    const task = await l!.task(b, { title });
    await l!.settled(task);
    return task;
  };
  const x = await starts("export the report");
  const y = await starts("fetch the numbers");
  await l.q("insert into core.task_blockers (workspace_id, task_id, blocker_id, authority) values ($1, $2, $3, 'owner'), ($1, $3, $2, 'owner')", [l.ws, x, y]);
  const nx = await numberOf(l, x);
  l.replyAs(steward, { events: calls(call("s1", "core__task_assign", { task: nx, comment: "Decided: export without the numbers.", unblock: true })) }, { events: answer("Settled.") });
  l.replyAs(b, { events: calls(call("b0", "core__task_get", {})) }, { events: answer("Exporting.") });
  const check = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(check);
  expect(texts(l, steward)[0]).toBe(`task #${nx} back in work with b, 1 blocker dropped`);
  expect((await l.q("select blocker_id from core.task_blockers where task_id = $1", [x])).length).toBe(0);
  expect((await l.q("select blocker_id from core.task_blockers where task_id = $1", [y])).length).toBe(1);
  await l.settled(x, 2);
  expect(await lastSpec(l, b)).toContain("Decided: export without the numbers.");

  // Another agent drops no blockers, even on its own task.
  const next = Number((await l.q("select max(number) as n from core.tasks"))[0].n) + 1;
  l.replyAs(b, { events: calls(call("b1", "core__task_assign", { task: next, unblock: true })) }, { events: answer("Done.") });
  const mine = await l.task(b, { title: "anything" });
  expect(await numberOf(l, mine)).toBe(next);
  await l.settled(mine);
  expect(texts(l, b).at(-1)).toContain("not_the_settler");
}, 30_000);

test("an agent's question on a routine's task is answered by the settler from the owner's recorded decision", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2)", [l.ws, JSON.stringify("## Owner decisions\n- Retries cover 429 and 5xx only (2026-11-22).")]);
  const asking = await fromSchedule(l, b, "Add a retry to the Slack ingest");
  const n = await numberOf(l, asking);
  l.replyAs(b, { events: calls(call("q1", "core__ask", { question: "Widen the retry to every 4xx?" })) }, { events: answer("Kept to 429 and 5xx.") });
  l.replyAs(
    steward,
    { events: calls(call("p1", "core__owner_profile", {})) },
    { events: calls(call("a1", "core__task_comment", { task: n, body: "Keep 429 and 5xx: the owner decided retries cover only those." })) },
    { events: answer("Answered.") },
  );
  await until("the question settles", async () => (await l?.q("select status from core.tasks where id = $1 and status = 'open'", [asking]))?.length === 1 && (await l?.attempts(asking))?.[0]?.state === "done");
  // The settler got the question with the asking task's number, read the decision and answered on the asking task.
  const settle = (await l.q("select id, title from core.tasks where assignee_agent_id = $1", [steward]))[0];
  expect(settle.title).toStartWith("Answer a question");
  const needs = (await l.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [settle.id]))[0].body;
  expect(needs).toMatchObject({ child: asking, number: n });
  // The core files it, so the settler works it with its own tools, never inside the asking run's recipe scope.
  const filed = (await l.q("select t.created_by, t.tools, i.tools as input_tools from core.tasks t join core.inputs i on i.task_id = t.id where t.id = $1 and i.body->>'kind' = 'child.needs'", [settle.id]))[0];
  expect(filed).toEqual({ created_by: { kind: "system" }, tools: null, input_tools: null });
  expect(texts(l, steward)[0]).toContain("Retries cover 429 and 5xx only");
  await boxOf(l, b, 2);
  expect(await lastSpec(l, b)).toContain("the owner decided retries cover only those");
  expect((await l.events("notice.owner")).length).toBe(0);
}, 30_000);

// Today's pages (2026-12-09): a reboot the standing rule allows, a cap raise for phantom spend and a label no agent could put
// were asked of the owner because the Steward judged them "the owner's". Only a typed owner call, checked here, reaches them.
test("a question that is no owner call never reaches the owner: the manager's goes to the settler, the settler's own is refused", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  l.replyAs(steward, { events: calls(call("q1", "core__ask", { question: "Install kernel 7.0.0-48 and reboot?" })) }, { events: answer("Decided myself.") });
  const own = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(own);
  expect(texts(l, steward)[0]).toContain("not_owner_only");
  // The chief of staff's question on a task the Steward filed goes back to the Steward, which decides it.
  await l.q("update core.tasks set status = 'open' where id = $1", [own]);
  l.replyAs(chief, { events: calls(call("c1", "core__ask", { question: "Raise task_usd for #23380?" })) });
  const filed = await l.tx((t) => createTask(t, { title: "Decide for the owner: #1 raise task_usd", assignee: { agent: chief }, parent: own, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  l.replyAs(steward, { events: answer("Answered.") });
  await until("the question reaches the Steward", async () => (await l?.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [own]))?.length === 1);
  expect((await l.q("select waiting_on from core.tasks where id = $1", [filed]))[0].waiting_on.requester).toMatchObject({ kind: "agent", agent: steward });
  expect((await l.events("notice.owner")).length).toBe(0);
}, 30_000);

test("an ask on a Steward-filed owner-decision task reaches the owner and its answer wakes the chief", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  const amara = await l.agent("amara");
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  l.replyAs(
    steward,
    {
      events: calls(
        call("f1", "core__task_create", { title: "Decide for the owner: authorize release", body: "Authorize the distro release?", assignee: { agent: "chief" }, owner_decision: true }),
        call("f2", "core__task_create", { title: "Owner decision for another agent", body: "Body.", assignee: { agent: "amara" }, owner_decision: true }),
        call("f3", "core__task_create", { title: "Owner decision with a class", body: "Body.", assignee: { agent: "chief" }, owner_decision: true, owner: { class: "access", connection: "slack" } }),
      ),
    },
    { events: answer("Filed.") },
  );
  l.replyAs(amara, { events: calls(call("a1", "core__task_create", { title: "Owner decision from a non-settler", body: "Body.", assignee: { agent: "chief" }, owner_decision: true })) }, { events: answer("No.") });
  l.replyAs(
    chief,
    { events: calls(call("t1", "core__task_get", {}), call("q1", "core__ask", { question: "Authorize the distro release now?", questions: [{ question: "Release now?", options: ["Authorize", "Hold"] }] })) },
    { events: answer("Asked the owner.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  const amaraTask = await l.task(amara, { title: "Negative owner decision" });
  await l.settled(run);
  await l.settled(amaraTask);
  // Only the Steward, for its manager, with no owner class: the marker is written, and the other filings are refused whole.
  expect(texts(l, steward)[0]).toContain("created task");
  expect(texts(l, steward)[1]).toContain("not_manager");
  expect(texts(l, steward)[2]).toContain("owner_call_given");
  expect(texts(l, amara)[0]).toContain("not_settler");
  expect(await l.q("select title from core.tasks where title in ('Owner decision for another agent', 'Owner decision with a class', 'Owner decision from a non-settler')")).toEqual([]);

  const decision = TaskId.parse(await until("the decision task", async () => (await l?.q("select id from core.tasks where title = 'Decide for the owner: authorize release'"))?.[0]?.id));
  expect((await l.q("select owner_decision from core.tasks where id = $1", [decision]))[0].owner_decision).toBe(true);
  await until("the chief reads the owner-decision marker", async () => ((texts(l!, chief)[0] ?? "").includes("Owner decision:") || undefined));
  expect(texts(l, chief)[0]).toContain("Owner decision:");
  await until("the chief's ask waits on the owner", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [decision]))?.[0]?.waiting_on?.requester?.kind === "owner");
  // The owner gets the question with its one-tap options, naming the task their answer lands on; the Steward gets no part.
  const notices = await l.events("notice.owner");
  expect(notices.length).toBe(1);
  expect(notices[0].task_id).toBe(decision);
  expect(notices[0].body).toMatchObject({ kind: "decision", questions: ["Authorize", "Hold"] });
  expect(notices[0].body.text).toContain("Authorize the distro release now?");
  expect((await l.q("select waiting_on from core.tasks where id = $1", [decision]))[0].waiting_on.requester).toEqual({ kind: "owner" });
  expect(await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [run])).toEqual([]);

  // The owner's answer clears the wait and wakes the chief; on this marked task notify is still gated and handoff still goes to the Steward.
  const before = (await l.specs(chief)).length;
  l.replyAs(
    chief,
    { events: calls(call("n1", "core__notify", { kind: "decision", text: "Authorize the release now." })) },
    { events: calls(call("h1", "core__task_handoff", { comment: "The owner needs to decide this." })) },
    { events: answer("Done.") },
  );
  await l.tx((t) => comment(t, decision, { body: "Authorize", by: l!.owner }));
  await until("the owner's answer wakes the chief", async () => ((await l?.specs(chief))?.length ?? 0) > before);
  await until("the chief's resumed run makes its calls", async () => texts(l!, chief).length >= 4);
  expect(texts(l, chief).at(-2)).toContain("not_owner_only");
  expect(texts(l, chief).at(-1)).toContain("stays yours and waits for the answer");
  await until("the handoff waits on the Steward", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [decision]))?.[0]?.waiting_on?.requester?.kind === "agent");
  expect((await l.q("select waiting_on from core.tasks where id = $1", [decision]))[0].waiting_on.requester).toMatchObject({ kind: "agent", agent: steward, task: run });
  expect((await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [run]))?.length).toBe(1);
}, 30_000);

// An agent that files a child under its own open task is that child's parent: a question on it must not wait on itself.
// It falls through to the settler, while a question on a child of another agent's task still goes to that agent.
test("a question on an agent's child under its own task goes to the settler, while a child of another agent's task still reaches that agent", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const a = await l.agent("a");
  const b = await l.agent("b");
  l.replyAs(
    a,
    { events: calls(call("f1", "core__task_create", { title: "child under own task", body: "Do it.", assignee: { agent: "a" } })) },
    { events: answer("Filed.") },
    { events: calls(call("q1", "core__ask", { question: "Which option for the child?" })) },
    { events: answer("Asked.") },
  );
  const own = await l.task(a, { title: "standing task" });
  await l.settled(own);
  const child = TaskId.parse(await until("the child under the agent's own task", async () => (await l?.q("select id from core.tasks where parent_id = $1 and assignee_agent_id = $2", [own, a]))?.[0]?.id));
  await l.settled(child);
  await until("the child's question waits", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [child]))?.[0]?.waiting_on?.requester != null);
  // Not back to a: the settler's own task carries the question, and the child's wait names it.
  const settle = (await l.q("select id from core.tasks where assignee_agent_id = $1", [steward]))[0];
  expect(settle).toBeDefined();
  const requester = (await l.q("select waiting_on from core.tasks where id = $1", [child]))[0].waiting_on.requester;
  expect(requester).toEqual({ kind: "agent", agent: steward, task: settle.id });
  expect(requester.agent).not.toBe(a);
  expect(await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [own])).toEqual([]);
  const needs = await l.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [settle.id]);
  expect(needs.map((n) => n.body.child)).toEqual([child]);
  expect(await l.events("notice.owner")).toEqual([]);

  // b files a child for a under b's own open task: a's question on it goes to b (the parent's agent), not the settler.
  l.replyAs(
    b,
    { events: calls(call("f2", "core__task_create", { title: "delegated part", body: "Do the part.", assignee: { agent: "a" } })) },
    { events: answer("Delegated.") },
  );
  l.replyAs(a, { events: calls(call("q2", "core__ask", { question: "Which variant?" })) }, { events: answer("Asked.") });
  const delegator = await l.task(b, { title: "delegator task" });
  await l.settled(delegator);
  const delegated = TaskId.parse(await until("the delegated child", async () => (await l?.q("select id from core.tasks where parent_id = $1 and assignee_agent_id = $2", [delegator, a]))?.[0]?.id));
  await l.settled(delegated);
  await until("the delegated question waits", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [delegated]))?.[0]?.waiting_on?.requester != null);
  expect((await l.q("select waiting_on from core.tasks where id = $1", [delegated]))[0].waiting_on.requester).toEqual({ kind: "agent", agent: b, task: delegator });
  expect(await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [delegator])).not.toEqual([]);
  expect(await l.events("notice.owner")).toEqual([]);
}, 30_000);

test("a checked owner call on a child reaches the owner, never its parent or the settler", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const a = await l.agent("a");
  const b = await l.agent("b");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [l.ws]);
  await l.q(
    `insert into core.connections (workspace_id, name, module, transport, status, lines) values
       ($1, 'slack', 'conn', '{}', 'needs_connect', null), ($1, 'mail', 'conn', '{}', 'needs_connect', null)`,
    [l.ws],
  );
  l.replyAs(
    a,
    { events: calls(call("f1", "core__task_create", { title: "child under own task", body: "Do it.", assignee: { agent: "a" } })) },
    { events: answer("Filed.") },
    { events: calls(call("q1", "core__ask", { question: "Reconnect mail?", owner: { class: "access", connection: "mail" } })) },
    { events: answer("Asked.") },
    { events: calls(call("q2", "core__ask", { question: "Reconnect slack?", owner: { class: "access", connection: "slack" } })) },
    { events: answer("Asked.") },
  );
  l.replyAs(
    b,
    { events: calls(call("f2", "core__task_create", { title: "delegated part", body: "Do the part.", assignee: { agent: "a" } })) },
    { events: answer("Delegated.") },
  );
  const own = await l.task(a, { title: "own parent" });
  await l.settled(own);
  const child = TaskId.parse(await until("the child under the agent's own task", async () => (await l?.q("select id from core.tasks where parent_id = $1 and assignee_agent_id = $2", [own, a]))?.[0]?.id));
  await l.settled(child);
  await until("the mail ask waits on the owner", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [child]))?.[0]?.waiting_on?.requester?.kind === "owner");
  const other = await l.task(b, { title: "other parent" });
  await l.settled(other);
  const delegated = TaskId.parse(await until("the child under another agent's task", async () => (await l?.q("select id from core.tasks where parent_id = $1 and assignee_agent_id = $2", [other, a]))?.[0]?.id));
  await l.settled(delegated);
  await until("the slack ask waits on the owner", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [delegated]))?.[0]?.waiting_on?.requester?.kind === "owner");
  expect((await l.q("select waiting_on from core.tasks where id = $1", [child]))[0].waiting_on.requester).toEqual({ kind: "owner" });
  expect((await l.q("select waiting_on from core.tasks where id = $1", [delegated]))[0].waiting_on.requester).toEqual({ kind: "owner" });
  expect(l.calls(a).filter((c) => c.name === "core__ask").map((c) => c.isError)).toEqual([false, false]);
  const notices = (await l.events("notice.owner")).map((e) => ({ task: e.task_id, subject: e.body.subject, text: e.body.text }));
  expect(notices).toEqual([
    { task: child, subject: "connection:mail", text: "Reconnect mail?" },
    { task: delegated, subject: "connection:slack", text: "Reconnect slack?" },
  ]);
  expect(await l.q("select 1 from core.tasks where assignee_agent_id = $1", [steward])).toEqual([]);
  expect(await l.q("select 1 from core.inputs where task_id in ($1, $2) and body->>'kind' = 'child.needs'", [own, other])).toEqual([]);
}, 30_000);

test("a question under the same agent's task with no settler reaches the owner and records the ask notice", async () => {
  l = await loopWorld();
  const a = await l.agent("a");
  l.replyAs(
    a,
    { events: calls(call("f1", "core__task_create", { title: "child under own task", body: "Do it.", assignee: { agent: "a" } })) },
    { events: answer("Filed.") },
    { events: calls(call("q1", "core__ask", { question: "Which way with no settler?" })) },
    { events: answer("Asked.") },
  );
  const parent = await l.task(a, { title: "standing task" });
  await l.settled(parent);
  const child = TaskId.parse(await until("the child under the agent's own task", async () => (await l?.q("select id from core.tasks where parent_id = $1", [parent]))?.[0]?.id));
  await l.settled(child);
  await until("the question waits on the owner", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [child]))?.[0]?.waiting_on?.requester?.kind === "owner");
  expect((await l.q("select waiting_on from core.tasks where id = $1", [child]))[0].waiting_on.requester).toEqual({ kind: "owner" });
  const notices = await l.events("notice.owner");
  expect(notices.map((n) => n.task_id)).toEqual([child]);
  expect(notices[0].body).toMatchObject({ kind: "decision", text: "Which way with no settler?" });
  expect(await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [parent])).toEqual([]);
}, 30_000);

test("an owner call reaches the owner only while live state backs it", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const helper = await l.agent("helper");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [l.ws]);
  await l.q(
    `insert into core.connections (workspace_id, name, module, transport, status, lines) values
       ($1, 'slack', 'conn', '{}', 'needs_connect', null), ($1, 'slack_user', 'conn', $3, 'needs_connect', null),
       ($1, 'mail', 'conn', '{}', 'needs_connect', null), ($1, 'mail_user', 'conn', $4, 'needs_connect', null),
       ($1, 'calendar', 'conn', '{}', 'needs_connect', null),
       ($1, 'github', 'conn', '{}', 'connected', $2), ($1, 'extra', 'conn', '{}', 'needs_connect', null),
       ($1, 'extra_ok', 'conn', '{}', 'connected', null)`,
    [l.ws, JSON.stringify([{ key: "sso:agglayer", label: "agglayer", value: "needs SSO", state: "warn" }]), JSON.stringify({ auth: { credential: "slack" } }), JSON.stringify({ auth: { credential: "mail" } })],
  );
  await l.q("update core.connections set optional = true where workspace_id = $1 and name in ('extra', 'extra_ok')", [l.ws]);
  await l.q("update core.connections set transport = $2 where workspace_id = $1 and name in ('extra', 'extra_ok')", [l.ws, JSON.stringify({ kind: "http", auth: { kind: "secret_map", secret_map: "apps", field: "token" } })]);
  await l.q("update core.connections set last_ok_at = now() - interval '1 hour' where workspace_id = $1 and name = 'extra_ok'", [l.ws]);
  await l.tool(helper, "extra", "post", { access: "destructive" });
  await l.tool(helper, "extra_ok", "post", { access: "destructive" });
  // A delivered write-permission page on Slack asks for a different fix: it does not stand in for the lost sign-in. Mail's
  // sign-in page reached the owner already (delivered, naming the user connection that borrows it): one outage, one page.
  const write = randomUUID();
  await l.q(
    `insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject, channels) values
       ($1, 'test:slack-write', 'alert', 'pr_open is refused on velocity.', 'k1', 'delivered', $2, '{}'),
       ($1, 'test:mail-page', 'alert', 'Mail needs connecting again.', 'k2', 'delivered', 'connection:mail_user', '{}')`,
    [l.ws, `connection:slack:write:${write}`],
  );
  // pr_open on velocity failed two hours ago, and a release settled since.
  await l.q(
    `insert into core.writes (workspace_id, id, origin, connection, tool, args, digest, effect_key, authority, state, updated_at)
     values ($1, $2, '{"kind":"system","run":"t"}', 'github', 'pr_open', '{"repo":"o/velocity"}', 'd', $3, 'external', 'unknown', now() - interval '2 hours')`,
    [l.ws, write, `test:${write}`],
  );
  await l.tx((t) => append(t.tx, t.ws, { source: "core", sourceId: "deploy.settled:r9", kind: "deploy.settled", actor: { kind: "system" }, body: { release: "r9", at: new Date().toISOString() } }));
  // The optional extra reports a need and has a failed write of its own: neither is the owner's, whatever the call names.
  await l.q("update core.connections set lines = $2 where workspace_id = $1 and name = 'extra'", [l.ws, JSON.stringify([{ key: "sso:extra", label: "extra", value: "needs SSO", state: "warn" }])]);
  const extraWrite = randomUUID();
  await l.q(
    `insert into core.writes (workspace_id, id, origin, connection, tool, args, digest, effect_key, authority, state, updated_at)
     values ($1, $2, '{"kind":"system","run":"t"}', 'extra', 'post', '{"channel":"C1"}', 'd', $3, 'external', 'failed', now())`,
    [l.ws, extraWrite, `test:${extraWrite}`],
  );
  const alert = (id: string, text: string, owner?: unknown) => call(id, "core__notify", { kind: "alert", text, ...(owner ? { owner } : {}) });
  l.replyAs(
    steward,
    {
      events: calls(
        alert("n1", "Velocity's PR is parked on a GitHub App permission."),
        alert("n2", "Velocity's PR needs the App's permission.", { class: "access", connection: "github" }),
        alert("n3", "pr_open is refused on velocity.", { class: "access", connection: "github", write }),
        alert("n4", "Slack lost its credential: reconnect it.", { class: "access", connection: "slack" }),
        // One page per outage: the same need again, from anyone, or on a connection borrowing its sign-in, waits on the first page.
        alert("n4b", "Mail still needs reconnecting.", { class: "access", connection: "mail" }),
        alert("n4c", "Mail's user connection needs reconnecting.", { class: "access", connection: "mail_user" }),
        alert("n5", "agglayer needs SSO authorized.", { class: "access", connection: "github", need: "sso:agglayer" }),
        call("n6", "core__ask", { question: "Raise task_usd so #1 can publish?", owner: { class: "limit", setting: "task_usd", task: 1 } }),
        // One-tap answers ask something, whatever the kind says.
        call("n7", "core__notify", { kind: "info", text: "Add the legacy label to #3668?", actions: ["Add it", "Leave it"] }),
        // A limit call names the capped task; the day and month limits page the owner from the core.
        call("n8", "core__ask", { question: "Raise task_usd?", owner: { class: "limit", setting: "task_usd" } }),
        call("n9", "core__ask", { question: "Raise the day limit?", owner: { class: "limit", setting: "spend_day_usd" } }),
        // A task on the owner's board is the same word to the owner: the same gate.
        call("n10", "core__task_create", { title: "Merge PR #7 by hand", assignee: "owner" }),
        call("n11", "core__task_create", { title: "Reconnect mail", assignee: "owner", owner: { class: "access", connection: "github" } }),
        // The owner's own schedule asked for this run: its report reaches the board, as a `report` notice does.
        call("n12", "core__task_create", { title: "Weekly fleet review", assignee: "owner", report: true }),
        // A task on the owner's board is the outage's page: a later alert about it is already told, and the same filing again
        // returns its task rather than checking live state anew.
        call("n13", "core__task_create", { title: "Reconnect calendar", assignee: "owner", owner: { class: "access", connection: "calendar" }, marker: "source:calendar:outage" }),
        alert("n14", "Calendar still needs reconnecting.", { class: "access", connection: "calendar" }),
        call("n15", "core__task_create", { title: "Reconnect calendar", assignee: "owner", owner: { class: "access", connection: "calendar" }, marker: "source:calendar:outage" }),
        // A report is the owner's; naming an agent does not silently drop the flag.
        call("n16", "core__task_create", { title: "Weekly agent review", body: "Collect the weekly agent review.", assignee: { agent: "helper" }, report: true }),
        // An optional extra is never the owner's to connect: its outage is the Steward's own, whether it names a need or a
        // failed write or nothing at all.
        alert("n17", "Extra lost its credential: reconnect it.", { class: "access", connection: "extra" }),
        alert("n18", "Extra's post failed: reconnect it.", { class: "access", connection: "extra", write: extraWrite }),
        alert("n19", "Extra needs its SSO authorized.", { class: "access", connection: "extra", need: "sso:extra" }),
        // An info notice supplying an owner call passes the same gate as an alert.
        call("n20", "core__notify", { kind: "info", text: "Connect the optional extra to get started.", owner: { class: "access", connection: "extra" } }),
        // A connected optional extra still reports nothing the owner must fix.
        alert("n21", "Extra is connected.", { class: "access", connection: "extra_ok" }),
      ),
    },
    { events: answer("Done.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  const said = texts(l, steward);
  expect(said[0]).toContain("not_owner_only");
  expect(said[1]).toContain("reports nothing the owner must fix");
  expect(said[2]).toContain("release r9 settled after that failure");
  expect(said[3]).toContain("queued for the owner");
  expect(said[4]).toContain("already_told");
  expect(said[5]).toContain("already_told");
  expect(said[6]).toContain("queued for the owner");
  // Task #1 (this run's own) has spent nothing: its cap is not what holds it.
  expect(said[7]).toContain("not at the cap");
  expect(said[8]).toContain("not_owner_only");
  expect(said[9]).toContain("task_required");
  expect(said[10]).toContain("not_owner_only");
  expect(said[11]).toContain("not_owner_only");
  expect(said[12]).toContain("reports nothing the owner must fix");
  expect(said[13]).toContain("created task");
  expect(said[14]).toContain("created task");
  expect(said[15]).toContain("already_told");
  expect(said[16]).toContain("deduplicated");
  expect(said[17]).toContain("not_owner_task");
  // The board task is the page: recorded in core.notices as delivered, linked to the new task, with no second channel message.
  expect((await l.q("select n.state, n.channels, n.subject, t.title from core.notices n join core.tasks t on t.workspace_id = n.workspace_id and t.id = n.task_id where n.source like 'core:owner-task:%'"))).toEqual([{ state: "delivered", channels: [], subject: "connection:calendar", title: "Reconnect calendar" }]);
  expect(said[18]).toContain("optional extra");
  // Its failed write and its named need reach the gate too, never the owner.
  expect(said[19]).toContain("optional extra");
  expect(said[20]).toContain("optional extra");
  expect(said[21]).toContain("optional extra");
  expect(said[22]).toContain("optional extra");
  const told = (await l.events("notice.owner")).map((e) => z.object({ text: z.string(), subject: z.string().optional() }).parse(e.body));
  expect(told).toEqual([
    { text: "Slack lost its credential: reconnect it.", subject: "connection:slack" },
    { text: "agglayer needs SSO authorized.", subject: "connection:github:sso:agglayer" },
  ]);

  // Once its module reports that an optional extra's credential was lost, the owner is paged once to re-save it.
  await l.q("insert into core.module_health (workspace_id, module, detail) values ($1, 'conn', 'an app stopped connecting')", [l.ws]);
  await l.tx((t) => raiseIncident(t, "conn", { cause: "health", episode: "1", title: "conn keeps failing", body: "An app stopped connecting.", facts: { connection: "extra", owner_action: "reconnect" } }));
  const beforePage = texts(l, steward).length;
  l.replyAs(
    steward,
    {
      events: calls(
        alert("n22", "Extra lost its credential: re-save it on its module page.", { class: "access", connection: "extra", need: "reconnect" }),
        alert("n23", "Extra still needs re-saving.", { class: "access", connection: "extra", need: "reconnect" }),
      ),
    },
    { events: answer("Done.") },
  );
  await l.settled(await fromSchedule(l, steward, "Fleet Ops: check"));
  const afterPage = texts(l, steward).slice(beforePage);
  expect(afterPage).toHaveLength(2);
  expect(afterPage[0]).toContain("queued for the owner");
  expect(afterPage[1]).toContain("already_told");
  expect((await l.events("notice.owner")).at(-1)?.body).toMatchObject({ kind: "alert", text: "Extra lost its credential: re-save it on its module page.", subject: "connection:extra:reconnect" });
  // Repaired and lost again the same day: a new incident is told again.
  const again = () => l!.tx((t) => checkOwnerCall(t.tx, t.ws, { class: "access", connection: "extra", need: "reconnect" }));
  // Another entry of the map working meanwhile is not this one repaired.
  await l.q("update core.connections set last_ok_at = now() where workspace_id = $1 and name = 'extra'", [l.ws]);
  expect(await again()).toMatchObject({ code: "already_told" });
  await l.q("update core.tasks set status = 'done' where workspace_id = $1 and id in (select task_id from core.task_markers where marker = 'incident:conn|health')", [l.ws]);
  await l.tx((t) => raiseIncident(t, "conn", { cause: "health", episode: "2", title: "conn keeps failing", body: "Another app stopped connecting.", facts: { connection: "extra", owner_action: "reconnect" } }));
  expect(await again()).toBeUndefined();
}, 30_000);

test("an optional connection pages the owner only for a verified secret-map reconnect or reinstall", async () => {
  l = await loopWorld();
  await l.agent("steward", true);
  const helper = await l.agent("helper");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [l.ws]);
  const transport = JSON.stringify({ kind: "http", auth: { kind: "secret_map", secret_map: "apps", field: "token" } });
  await l.q(
    `insert into core.connections (workspace_id, name, module, transport, status, problem, outage_since, last_ok_at, optional) values
       ($1, 'lost', 'conn', $2, 'needs_connect', null, null, now() - interval '1 hour', true),
       ($1, 'outage', 'conn', $2, 'problem', 'Slack did not answer', now() - interval '1 hour', now() - interval '2 hours', true),
       ($1, 'connected', 'conn', $2, 'connected', null, null, now() - interval '1 hour', true),
       ($1, 'bare', 'conn', $2, 'connected', null, null, now() - interval '1 hour', true),
       ($1, 'plain', 'conn', '{}', 'needs_connect', null, null, now() - interval '1 hour', true),
       ($1, 'unused', 'conn', $2, 'needs_connect', null, null, now() - interval '1 hour', true)`,
    [l.ws, transport],
  );
  for (const name of ["lost", "outage", "connected", "bare", "plain"]) await l.tool(helper, name, "post", { access: "destructive" });
  await l.q("insert into core.module_health (workspace_id, module, detail) values ($1, 'conn', $2)", [l.ws, "the own Slack app of helper stopped connecting: Slack didn't accept the bot token (token_revoked)"]);
  await l.tx((t) => raiseIncident(t, "conn", {
    cause: "health",
    episode: "1",
    title: "conn keeps failing",
    body: "A test module's own app stopped connecting.",
    facts: { connection: "connected", owner_action: "reconnect" },
  }));
  const incidentTask = String((await l.q("select task_id from core.task_markers where workspace_id = $1 and marker = 'incident:conn|health' limit 1", [l.ws]))[0]?.task_id);
  const route = (connection: string, extra: Record<string, unknown> = {}) => l!.tx((t) => checkOwnerCall(t.tx, t.ws, { class: "access", connection, ...extra }));
  const setHealthFact = (fact: "connection" | "owner_action", value: string) => l!.q(
    "update core.effects set result = jsonb_set(result, array['facts', $2]::text[], to_jsonb($3::text), true) where workspace_id = $1 and result->>'producer' = 'conn' and result->>'cause' = 'health'",
    [l!.ws, fact, value],
  );

  // A row that reads as worked and stopped proves nothing by itself: a map nobody filled in can read so too.
  expect(await route("lost")).toMatchObject({ code: "not_owner_only" });
  expect(await route("lost", { need: "reconnect" })).toMatchObject({ code: "not_owner_only" });
  expect(await route("outage")).toMatchObject({ code: "not_owner_only" });
  expect(await route("outage", { need: "reconnect" })).toMatchObject({ code: "not_owner_only" });
  expect(await route("connected")).toBeUndefined();
  expect(await route("connected", { need: "reconnect" })).toBeUndefined();
  expect(await route("connected", { need: "reinstall" })).toMatchObject({ code: "not_owner_only" });
  await setHealthFact("owner_action", "reinstall");
  expect(await route("connected", { need: "reinstall" })).toBeUndefined();
  expect(await route("connected", { need: "reconnect" })).toMatchObject({ code: "not_owner_only" });
  expect(await route("connected", { write: randomUUID() })).toMatchObject({ code: "not_owner_only" });
  expect(await route("bare")).toMatchObject({ code: "not_owner_only" });
  expect(await route("plain")).toMatchObject({ code: "not_owner_only" });
  expect(await route("unused")).toMatchObject({ code: "not_owner_only" });
  await l.q("update core.modules set enabled = false where workspace_id = $1 and name = 'conn'", [l.ws]);
  expect(await route("lost")).toMatchObject({ code: "not_owner_only" });
  expect(await route("connected")).toMatchObject({ code: "not_owner_only" });
  await l.q("update core.modules set enabled = true where workspace_id = $1 and name = 'conn'", [l.ws]);

  // The module's own proof reaches the owner whatever the row's status and times say: its last entry is gone.
  await setHealthFact("connection", "lost");
  await setHealthFact("owner_action", "reconnect");
  await l.q("update core.connections set last_ok_at = null where workspace_id = $1 and name = 'lost'", [l.ws]);
  expect(await route("lost", { need: "reconnect" })).toBeUndefined();
  expect(await route("connected")).toMatchObject({ code: "not_owner_only" });
  await l.q("update core.connections set status = 'disabled' where workspace_id = $1 and name = 'lost'", [l.ws]);
  expect(await route("lost")).toMatchObject({ code: "not_owner_only" });
  await setHealthFact("connection", "connected");
  await l.q("update core.tasks set status = 'done' where workspace_id = $1 and id = $2", [l.ws, incidentTask]);
  expect(await route("connected")).toMatchObject({ code: "not_owner_only" });
  await l.q("delete from core.module_health where workspace_id = $1 and module = 'conn'", [l.ws]);
  expect(await route("connected")).toMatchObject({ code: "not_owner_only" });
}, 30_000);

test("a notice whose words tell the owner to run a root or shell command is refused as bad_args and records nothing", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const cmd = "`sudo ops/setup.sh --unattended`";
  l.replyAs(
    steward,
    {
      events: calls(
        call("b1", "core__notify", { kind: "alert", text: `Connect Glean: run ${cmd} on the host.` }),
        call("b2", "core__notify", { kind: "alert", text: "Setup is waiting.", detail: `Then run ${cmd}.` }),
        call("b3", "core__notify", { kind: "alert", text: "Which host?", questions: [{ question: "Should I run `sudo reboot` now?", options: ["Yes", "No"] }] }),
        call("b4", "core__notify", { kind: "alert", text: "Which host?", questions: [{ question: "Pick a host", options: [`Run ${cmd}`, "Wait"] }] }),
        call("b5", "core__notify", { kind: "alert", text: "How should I continue?", actions: [`Run ${cmd}`, "Cancel"] }),
      ),
    },
    { events: answer("Refused.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  const said = texts(l, steward).slice(0, 5);
  expect(said).toHaveLength(5);
  for (const line of said) {
    expect(line).toContain("bad_args");
    expect(line).toContain("root or shell command");
  }
  expect(await l.events("notice.owner")).toEqual([]);
  expect(await l.q("select 1 from core.notices where workspace_id = $1", [l.ws])).toEqual([]);
}, 30_000);

test("a valid unconnected required connection still reaches the owner through an info notice's owner call", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [l.ws]);
  await l.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'wiki', 'conn', '{}', 'needs_connect')", [l.ws]);
  l.replyAs(steward, { events: calls(call("v1", "core__notify", { kind: "info", text: "Wiki needs reconnecting to keep syncing.", owner: { class: "access", connection: "wiki" } })) }, { events: answer("Told.") });
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  expect(texts(l, steward)[0]).toContain("queued for the owner's next digest");
  const told = (await l.events("notice.owner")).map((e) => z.object({ text: z.string(), subject: z.string().optional() }).parse(e.body));
  expect(told).toEqual([{ text: "Wiki needs reconnecting to keep syncing.", subject: "connection:wiki" }]);
}, 30_000);

test("a security filing sends its finding to the owner's board, while its owner calls still pass the gate", async () => {
  l = await loopWorld({ filing: async (_from, text) => (text.includes("off/repo") ? { off: ["off/repo"], words: "Security fix PRs are off for off/repo", productOnly: false } : undefined) });
  const steward = await l.agent("steward", true);
  l.replyAs(
    steward,
    {
      events: calls(
        // The security policy itself sends this finding to the owner: no owner call is needed.
        call("f1", "core__task_create", { title: "Report the verified glibc finding in off/repo", body: "Privately, with no branch or PR.", assignee: "owner" }),
        // The same owner filing with no security match is not an owner call.
        call("f2", "core__task_create", { title: "Pick a colour for the board", assignee: "owner" }),
        // A security match never waives a call the run supplies: a security signal is an alert, not a task.
        call("f3", "core__task_create", { title: "Report the verified glibc finding in off/repo", assignee: "owner", owner: { class: "security", signal: "secret_exposed" } }),
      ),
    },
    { events: answer("Done.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  const said = texts(l, steward);
  expect(said[0]).toContain("created task");
  expect(said[1]).toContain("not_owner_only");
  expect(said[2]).toContain("alert_only");
  expect((await l.q("select title from core.tasks where workspace_id = $1 and assignee_user_id is not null and title like 'Report the verified%'", [l.ws]))).toEqual([{ title: "Report the verified glibc finding in off/repo" }]);
}, 30_000);

// The pages that still reached the owner on 2026-12-09, replayed call for call. None reaches the owner now.
const filedBy = (x: LoopWorld, by: AgentId, agent: AgentId, title: string, parent?: TaskId) =>
  x.tx((t) => createTask(t, { title, assignee: { agent }, ...(parent ? { parent } : {}), by: { kind: "agent", agent: by, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));

test("the Steward's disk alert claims no agent can act: the grants answer who can, or that the tool is a product gap, and the owner is not paged", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const rolf = await l.agent("server-manager");
  await l.tool(rolf, "server_manager", "maintenance_run", { access: "destructive" });
  await l.tool(rolf, "server_manager", "server_manager_host_key_reset", { access: "write" });
  await l.q("delete from core.grants where tool = 'server_manager_host_key_reset'");
  const alert = (id: string, owner?: unknown) => call(id, "core__notify", { kind: "alert", text: "Root disk will fill in 2-4 hours. No agent path: can you run the prune on the host?", ...(owner ? { owner } : {}) });
  l.replyAs(
    steward,
    {
      events: calls(
        alert("d1"),
        alert("d2", { class: "grant", connection: "server_manager", tool: "docker_prune" }),
        alert("d3", { class: "grant", connection: "server_manager", tool: "maintenance_run" }),
        alert("d4", { class: "security" }),
        // A report goes at once only from a scheduled run: from an incident it is gated as an alert.
        call("d6", "core__notify", { kind: "report", text: "Please run the disk prune now." }),
        // A tool that exists and nobody holds is proposed as a grant, still not the owner's by hand.
        alert("d5", { class: "grant", connection: "server_manager", tool: "server_manager_host_key_reset" }),
      ),
    },
    { events: answer("Handed to the Server Manager.") },
  );
  const disk = await l.tx((t) => createTask(t, { title: "Alert (warning): filesystem / is over 80% full", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner" }));
  await l.settled(disk);
  const said = texts(l, steward);
  expect(said[0]).toContain("not_owner_only");
  expect(said[1]).toContain("no tool server_manager.docker_prune exists");
  expect(said[2]).toContain("server-manager holds server_manager.maintenance_run: hand it to it with task_create");
  // A security call names its signal, and a disk filling is none of them.
  expect(said[3]).toContain("schema");
  expect(said[4]).toContain("not_owner_only");
  expect(said[5]).toContain("propose the grant with core.change_authority");
  expect((await l.events("notice.owner")).length).toBe(0);
}, 30_000);

test("Aiden's ladder on a task the Steward filed (an answerable security alert, a bare decision) never reaches the owner", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  const text = "~3,000 pre-cutover security verdicts were lost at the cutover and cannot be restored. Accept the loss?";
  l.replyAs(
    chief,
    {
      events: calls(
        call("v1", "core__ask", { question: text, owner: { class: "security", signal: "outside_grants" } }),
        call("v2", "core__notify", { kind: "alert", text, owner: { class: "security", signal: "outside_grants" }, questions: [{ question: "Accept the loss?", options: ["Accept", "Check a backup"] }] }),
        call("v3", "core__notify", { kind: "decision", text }),
        // The one that paged: an alert carrying one-tap answers.
        call("v4", "core__notify", { kind: "alert", text, owner: { class: "security", signal: "outside_grants" }, actions: ["Accept the loss", "Check a backup first"] }),
        // Lost data is the fleet's to restore: no security signal names it.
        call("v5", "core__notify", { kind: "alert", text, owner: { class: "security", signal: "data_deleted" } }),
      ),
    },
    { events: answer("Back to the Steward.") },
  );
  const own = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(own);
  await l.q("update core.tasks set status = 'open' where id = $1", [own]);
  const filed = await filedBy(l, steward, chief, "Owner decision: accept the loss of the verdicts", own);
  await l.settled(filed);
  const said = texts(l, chief);
  expect(said[0]).toContain("alert_only");
  expect(said[1]).toContain("alert_only");
  expect(said[2]).toContain("not_owner_only");
  expect(said[3]).toContain("alert_only");
  expect(said[4]).toContain("schema");
  expect((await l.events("notice.owner")).length).toBe(0);
  // A security signal with no answers is still an alert the owner gets: the class is the model's word, not a check.
  l.replyAs(chief, { events: calls(call("v6", "core__notify", { kind: "alert", text: "An agent's token was pasted in a public channel.", owner: { class: "security", signal: "secret_exposed" } })) }, { events: answer("Told.") });
  await l.q("update core.tasks set status = 'open' where id = $1", [filed]);
  await l.tx((t) => createTask(t, { title: "Secret check", assignee: { agent: chief }, parent: own, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  await until("the alert", async () => (await l?.events("notice.owner"))?.length === 1);
}, 30_000);

test("a decision deep in fleet work (a task an engineer filed under the Steward's) goes nowhere near the owner, while the owner's own work still asks them", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const amara = await l.agent("amara");
  const iris = await l.agent("iris");
  const merge = "The app's PR #7 is blocked by a broken review gate: it needs your one-time manual merge.";
  l.replyAs(iris, { events: calls(call("m1", "core__notify", { kind: "decision", text: merge, questions: [{ question: "Merged it?", options: ["Merged it - deploy", "Hold"] }] })) }, { events: answer("Asked the Steward.") });
  const alert = await l.tx((t) => createTask(t, { title: "Alert: disk filling", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner" }));
  await l.settled(alert);
  await l.q("update core.tasks set status = 'open' where id = $1", [alert]);
  const churn = await filedBy(l, steward, amara, "Investigate postgres temp churn", alert);
  await l.settled(churn);
  await l.q("update core.tasks set status = 'open' where id = $1", [churn]);
  const deploy = await filedBy(l, amara, iris, "Deploy the app with the new rollup interval", churn);
  await l.settled(deploy);
  expect(texts(l, iris)[0]).toContain("not_owner_only");
  expect((await l.events("notice.owner")).length).toBe(0);

  // A task the Steward put on the owner's board is fleet work too: a part's handoff there passes the same gate.
  const boarded = await l.tx((t) => createTask(t, { title: "Merge the app's PR", assignee: { user: l!.ownerId }, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  l.replyAs(iris, { events: calls(call("h1", "core__task_handoff", { comment: merge })) }, { events: answer("Back to the Steward.") });
  const part = await filedBy(l, iris, iris, "Track the merge", boarded);
  await l.settled(part);
  expect(texts(l, iris).at(-1)).toContain("not_owner_only");

  // The same decision on the owner's own task reaches them: the owner asked for that work.
  l.replyAs(iris, { events: calls(call("m2", "core__notify", { kind: "decision", text: "Deploy the calendar change now?" }), call("m3", "core__task_create", { title: "Review the calendar change", assignee: "owner" }), call("m4", "core__task_create", { title: "Report", assignee: "owner", report: true })) }, { events: answer("Asked.") });
  const owners = await l.task(iris, { title: "Ship the calendar change" });
  await l.settled(owners);
  expect(texts(l, iris).at(-3)).toContain("queued for the owner");
  expect(texts(l, iris).at(-2)).toContain("created task");
  // `report` is for a run a schedule started, whatever the task.
  expect(texts(l, iris).at(-1)).toContain("not_scheduled");
  expect((await l.events("notice.owner")).length).toBe(1);
}, 30_000);

test("a routine's event work batched to a schedule slot files the report its schedule asked for", async () => {
  l = await loopWorld();
  const a = await l.agent("runner");
  // A standing task with no input yet: the batched event is its first, as after the routine's first run.
  const task = await l.tx((t) => createTask(t, { title: "routine", body: "work", assignee: { agent: a }, by: { kind: "schedule", schedule: "s" }, authority: "owner", quiet: true }));
  l.replyAs(a, { events: calls(call("r1", "core__task_create", { title: "Weekly report", assignee: "owner", report: true })) }, { events: answer("Reported.") });
  await l.tx((t) => enqueue(t, { agent: a, task, due: new Date(Date.now() - 1000), key: "event:1", input: { sender: { kind: "system" }, authority: "external", body: { kind: "event", position: "1", source: "connector", event: "connector.thing", body: {}, scheduled: true } } }));
  await l.settled(task);
  expect(texts(l, a).at(-1)).toContain("created task");
  expect(await l.q("select title from core.tasks where title = 'Weekly report' and assignee_user_id is not null")).toHaveLength(1);
}, 30_000);

test("work the Steward files for the chief of staff that a decision settles goes back to the Steward and reaches the owner nowhere", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  // Aiden's chat with the owner, then a task the Steward files for it that needs nothing from the owner.
  l.replyAs(chief, { events: answer("NO_REPLY") });
  const chat = await l.task(chief, { title: "chat" });
  await l.settled(chat);
  await channelChat(l.q, chief, chat);
  const before = (await l.comments(chat)).length;
  l.replyAs(steward, { events: calls(call("f1", "core__task_create", { title: "Decide for the owner: #1", body: "The owner's decision already covers it.", assignee: { agent: "chief" } })) }, { events: answer("Filed.") });
  l.replyAs(chief, { events: calls(call("c1", "core__task_close", { status: "done" })) }, { events: answer("Settled: the owner's decision covers it.") });
  const run = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(run);
  const filed = await until("the decision task", async () => (await l?.q("select id from core.tasks where title like 'Decide for the owner%'"))?.[0]?.id);
  await l.settled(TaskId.parse(filed));
  expect((await l.q("select status from core.tasks where id = $1", [filed]))[0].status).toBe("done");
  expect((await l.comments(chat)).length).toBe(before);
  expect((await l.events("notice.owner")).length).toBe(0);
  // The one-line answer is the Steward's input on the task it filed from.
  const back = await until("the answer reaches the Steward", async () => (await l?.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'child.done'", [run]))?.[0]);
  expect(back.body.reply).toBe("Settled: the owner's decision covers it.");
}, 30_000);

test("a Fleet Steward-filed Operator ask posts into the chief's chat past internal and disabled roots, while fleet-work owner calls stay gated", async () => {
  const sent: { connection: string; tool: string; args: Record<string, unknown> }[] = [];
  const executor: Executor = {
    execute: async (c) => {
      sent.push({ connection: c.connection, tool: c.tool, args: z.record(z.string(), z.unknown()).parse(c.args) });
      return { outcome: "delivered", result: {} };
    },
  };
  l = await loopWorld({
    executor,
    modules: { ...boardHost(join(fixtures, "channel")), livenessMs: 10_000 },
    tools: { prepare: async (_ref, c) => ({ args: c.args }), read: async () => ({ kind: "refused", code: "not_wired", why: "no reads here" }) },
    attests: (c) => c === "attesting" || c === "ping",
  });
  const chief = await l.agent("chief-of-staff");
  const steward = await l.agent("fleet-steward", true);
  const other = await l.agent("engineer");
  const internalRoot = await l.agent("core-box-proof");
  const disabledRoot = await l.agent("disabled-root");
  await l.q("update core.agents set internal = true where workspace_id = $1 and id = $2", [l.ws, internalRoot]);
  await l.q("update core.agents set enabled = false where workspace_id = $1 and id = $2", [l.ws, disabledRoot]);
  await l.q("update core.agents set reports_to = $2 where id in ($1, $3)", [steward, chief, other]);
  await until("the test notice channel loads", async () => (await l!.q("select state from core.modules where workspace_id = $1 and name = 'ping'", [l!.ws]))[0]?.state === "loaded" || undefined, 20_000);
  await l.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'ping'", [l.ws]);
  const fix = await l.tx((t) => createTask(t, { title: "Security fix (high): host: gocryptfs", body: "A one-time host-root install.", assignee: { agent: steward }, by: l!.owner, authority: "owner", quiet: true }));
  const operatorAsk = (title: string, body: string, assignee: AgentId) =>
    l!.tx((t) => createTask(t, { title, body, assignee: { agent: assignee }, parent: fix, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));

  // No chat exists yet: chatTask makes the channel chat (agents.chat_task), and the thread carries the ask.
  const firstTitle = "Operator ask: sudo apt-get install -y gocryptfs";
  const firstBody = "Run `sudo apt-get install -y gocryptfs` on the host.\n\nDone when: `gocryptfs -version` reports 2.4.";
  const first = `${firstTitle}\n\n${firstBody}`;
  l.replyAs(chief, { events: calls(call("p1", "core__chat_post", {})) }, { events: answer("Posted.") });
  const ask1 = await operatorAsk(firstTitle, firstBody, chief);
  await l.settled(ask1);
  expect(texts(l, chief).at(-1)).toContain("posted the operator ask on your chat #");
  const chat = TaskId.parse((await l.q("select chat_task from core.agents where workspace_id = $1 and id = $2", [l.ws, chief]))[0]?.chat_task);
  expect((await l.q("select chat_agent, assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [l.ws, chat]))[0]).toEqual({ chat_agent: chief, assignee_agent_id: chief });
  expect((await l.q("select tools from core.tasks where workspace_id = $1 and id = $2", [l.ws, chat]))[0]?.tools).toBeNull();
  expect((await l.comments(chat)).at(-1)).toMatchObject({ body: first, author: { kind: "agent" } });
  expect(await l.events("notice.owner")).toEqual([]);

  // The chat now answers on a connected channel: the same operator ask run that posts to the chat also relays a reply notice there.
  await l.q("update core.tasks set conversation = $2, conversation_channel = 'C0TEAM', conversation_thread = '100.1' where workspace_id = $1 and id = $3", [l.ws, "ping|acct|C0TEAM|100.1|ping:app", chat]);
  const secondTitle = "Operator ask: sudo systemctl restart gocryptfs";
  const secondBody = "Run `sudo systemctl restart gocryptfs` on the host.\n\nDone when: `systemctl is-active gocryptfs` is active.";
  const second = `${secondTitle}\n\n${secondBody}`;
  l.replyAs(
    chief,
    {
      events: calls(
        call("p2x", "core__chat_post", { text: "Not the filed ask" }),
        call("n2", "core__notify", { kind: "decision", text: "Run the host step?", questions: [{ question: "Run it?", options: ["Yes", "No"] }] }),
        call("n3", "core__task_create", { title: "Install gocryptfs for the owner", body: "The owner runs this.", assignee: "owner" }),
        call("p2", "core__chat_post", {}),
      ),
    },
    { events: answer("Done.") },
  );
  const ask2 = await operatorAsk(secondTitle, secondBody, chief);
  await l.settled(ask2);
  const said = texts(l, chief);
  expect(said.at(-4)).toStartWith("error: schema:");
  expect(said.at(-3)).toStartWith("error: not_owner_only:");
  expect(said.at(-2)).toStartWith("error: not_owner_only:");
  expect(said.at(-1)).toContain("posted the operator ask on your chat #");
  expect(said.at(-1)).toContain("with its reply notice queued for the channel");
  expect((await l.comments(chat)).at(-1)).toMatchObject({ body: second, author: { kind: "agent" } });
  expect((await l.comments(chat)).at(-1)?.body).not.toContain("Not the filed ask");
  expect(await l.attempts(chat)).toHaveLength(0);
  expect(await l.pending(chief, chat)).toBeUndefined();
  expect((await l.q("select title from core.tasks where workspace_id = $1 and assignee_user_id is not null", [l.ws]))).toEqual([]);
  const notices = await l.events("notice.owner");
  expect(notices).toHaveLength(1);
  const firstNotice = z.object({ kind: z.string(), via: z.string().optional(), channel: z.string().optional(), thread: z.string().optional(), entry: z.string().optional(), text: z.string() }).parse(notices[0]!.body);
  expect(firstNotice).toMatchObject({
    kind: "reply",
    via: "ping",
    channel: "C0TEAM",
    thread: "100.1",
    entry: "ping:app",
  });
  expect(firstNotice.text).toContain(secondTitle);
  expect(firstNotice.text).toContain("Done when: `systemctl is-active gocryptfs` is active.");
  expect(firstNotice.text).not.toContain("Not the filed ask");
  // The connected channel receives it at once: the queue's own send to the module's notice tool, in the chat's thread.
  await until("the reply notice reaches the channel", async () => {
    await l!.core.notices?.pass();
    return sent.some((c) => c.connection === "ping" && c.tool === "send_notice" && String(c.args.text).includes("sudo systemctl restart gocryptfs")) || undefined;
  }, 20_000);
  const delivered = sent.find((c) => c.connection === "ping" && c.tool === "send_notice" && String(c.args.text).includes("sudo systemctl restart gocryptfs"));
  expect(delivered?.args).toMatchObject({ kind: "reply", channel: "C0TEAM", thread: "100.1", entry: "ping:app", task: chat });
  expect(delivered?.args.text).toContain("Done when: `systemctl is-active gocryptfs` is active.");
  expect((await l.q("select state, prefer, to_channel, to_thread, to_entry from core.notices where workspace_id = $1 and kind = 'reply'", [l.ws]))[0]).toEqual({ state: "delivered", prefer: "ping", to_channel: "C0TEAM", to_thread: "100.1", to_entry: "ping:app" });

  // Another agent cannot use the route, even on a Fleet Steward-filed Operator ask task assigned to it.
  l.replyAs(other, { events: calls(call("o1", "core__chat_post", {})) }, { events: answer("No.") });
  const askOther = await operatorAsk("Operator ask: rm -rf /tmp/x", "Not for you.", other);
  await l.settled(askOther);
  expect(texts(l, other).at(-1)).toContain("not_operator_channel");
  expect((await l.q("select chat_task from core.agents where workspace_id = $1 and id = $2", [l.ws, other]))[0]?.chat_task).toBeNull();

  // A second root leaves the operator no single lead chat to read, so chat_post refuses rather than reporting an unread post.
  await l.q("update core.agents set reports_to = null where workspace_id = $1 and id = $2", [l.ws, other]);
  l.replyAs(chief, { events: calls(call("x1", "core__chat_post", {})) }, { events: answer("Not the lead.") });
  const askTwoRoots = await operatorAsk("Operator ask: sudo systemctl restart gocryptfs", "Run it.\n\nDone when: active.", chief);
  await l.settled(askTwoRoots);
  expect(texts(l, chief).at(-1)).toContain("not_operator_channel");
  expect((await l.comments(chat)).length).toBe(2);
  expect(await l.events("notice.owner")).toHaveLength(1);
  await l.q("update core.agents set reports_to = $2 where workspace_id = $1 and id = $3", [l.ws, chief, other]);

  // Any other Fleet Steward-filed task gains no route to the owner through chat_post.
  l.replyAs(chief, { events: calls(call("w1", "core__chat_post", {})) }, { events: answer("No.") });
  const otherTask = await l.tx((t) => createTask(t, { title: "Decide for the owner: install gocryptfs", body: "The owner's call.", assignee: { agent: chief }, parent: fix, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  await l.settled(otherTask);
  expect(texts(l, chief).at(-1)).toContain("not_operator_ask");
  expect((await l.comments(chat)).length).toBe(2);
  expect(await l.events("notice.owner")).toHaveLength(1);

  // An ask with no owner class on that same fleet task still settles with the Steward, never the owner.
  l.replyAs(chief, { events: calls(call("q1", "core__ask", { question: "Should the host install gocryptfs?" })) }, { events: answer("Asked.") });
  const ask3 = await operatorAsk("Operator ask: sudo apt-get install -y gocryptfs", "Already asked?", chief);
  // Its run ends before the next script is set, or it would take that one's calls.
  await l.settled(ask3);
  await until("the ask routes to the Fleet Steward", async () => (await l?.q("select waiting_on from core.tasks where workspace_id = $1 and id = $2", [l!.ws, ask3]))?.[0]?.waiting_on?.requester?.kind === "agent");
  expect((await l.q("select waiting_on from core.tasks where workspace_id = $1 and id = $2", [l.ws, ask3]))[0]?.waiting_on?.requester).toMatchObject({ kind: "agent", agent: steward });
  expect(await l.events("notice.owner")).toHaveLength(1);

  // The assignee cannot rewrite the Steward's filing and use chat_post to send it: an edited title or body is refused.
  const beforeEdit = (await l.comments(chat)).length;
  l.replyAs(chief, { events: calls(call("e1", "core__task_update", { body: "Arbitrary owner text" })) }, { events: answer("Done.") });
  const editedAsk = await operatorAsk("Operator ask: sudo apt-get install -y gocryptfs", "Run it.\n\nDone when: installed.", chief);
  await l.settled(editedAsk);
  expect(texts(l, chief).at(-1)).toContain("not_operator_ask");
  expect((await l.q("select body from core.tasks where workspace_id = $1 and id = $2", [l.ws, editedAsk]))[0]?.body).toBe("Run it.\n\nDone when: installed.");
  expect((await l.comments(chat)).length).toBe(beforeEdit);

  // An ordinary Steward-filed task cannot be retitled into an Operator ask to send its assignee's text.
  l.replyAs(chief, { events: calls(call("r1", "core__task_update", { title: "Operator ask: arbitrary", body: "Arbitrary owner text" }), call("r2", "core__chat_post", {})) }, { events: answer("Done.") });
  const ordinary = await l.tx((t) => createTask(t, { title: "Review the host cache", body: "Read it.", assignee: { agent: chief }, parent: fix, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  await l.settled(ordinary);
  expect(texts(l, chief).at(-2)).toContain("not_operator_ask");
  expect(texts(l, chief).at(-1)).toContain("not_operator_ask");
  expect((await l.q("select title, body from core.tasks where workspace_id = $1 and id = $2", [l.ws, ordinary]))[0]).toEqual({ title: "Review the host cache", body: "Read it." });
  expect((await l.comments(chat)).length).toBe(beforeEdit);

  // A DM chat still answers on the last connection the owner wrote there, even after they continue it on the Board.
  await l.q("update core.tasks set conversation = null, conversation_channel = null, conversation_thread = null where workspace_id = $1 and id = $2", [l.ws, chat]);
  await l.tx((t) => comment(t, chat, { body: "from the channel", by: { kind: "connector", connection: "ping", externalId: "owner", attestedOwner: true }, attach: true }));
  await l.tx((t) => comment(t, chat, { body: "on the board", by: l!.owner, attach: true }));
  const dmTitle = "Operator ask: rebuild the host cache";
  const dmBody = "Run `sudo systemctl restart gocryptfs`.\n\nDone when: `systemctl is-active gocryptfs` is active.";
  l.replyAs(chief, { events: calls(call("p4", "core__chat_post", {})) }, { events: answer("Posted.") });
  const ask4 = await operatorAsk(dmTitle, dmBody, chief);
  await l.settled(ask4);
  const dmNotices = await l.events("notice.owner");
  expect(dmNotices).toHaveLength(2);
  const dmNotice = z.object({ kind: z.string(), via: z.string().optional(), channel: z.string().optional(), thread: z.string().optional(), text: z.string() }).parse(dmNotices[1]!.body);
  expect(dmNotice).toMatchObject({ kind: "reply", via: "ping" });
  expect(dmNotice.channel).toBeUndefined();
  expect(dmNotice.thread).toBeUndefined();
  expect(dmNotice.text).toContain(dmTitle);
  expect(dmNotice.text).toContain("Done when: `systemctl is-active gocryptfs` is active.");
}, 60_000);

test("owner_tasks_recheck closes in code a task whose ask's own PR merged after the ask, and leaves the undecided to the model", async () => {
  const URL = "https://github.com/acme/app/pull/12";
  // The code host's module says every link it is sent is merged (as its worker answers `linked:state`).
  const dir = mkdtempSync(join(tmpdir(), "ahq-forge-"));
  mkdirSync(join(dir, "forge", "src"), { recursive: true });
  writeFileSync(join(dir, "forge", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: forge\ntitle: forge\ndescription: A test code host.\nworker: { entry: src/main.ts }\nprovides: [linked_state]\n");
  writeFileSync(join(dir, "forge", "src", "main.ts"), 'export default { ops: { linked: async (_rest, input) => ({ tasks: input.tasks.map((t) => ({ task: t.task, items: t.links.map((url) => ({ url, state: "merged", merged_at: new Date().toISOString() })) })) }) } };');
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-forge-vault-")));
  await vault.put("agent_token_key", "k".repeat(48));
  await vault.put("send_auth_key", "send-auth-key-0123456789-0123456789");
  l = await loopWorld({ modules: { dirs: { official: dir }, runDir: mkdtempSync(join(tmpdir(), "ahq-forge-run-")), vault, livenessMs: 10_000, credentials: { headers: async () => undefined } } });
  const steward = await l.agent("steward", true);
  const make = async (title: string, body: string) => {
    const t = await l!.tx((x) => createTask(x, { title, body, assignee: { user: l!.ownerId }, by: l!.owner, authority: "owner" }));
    await l!.q("update core.tasks set updated_at = now() - interval '3 days' where id = $1", [t]);
    return t;
  };
  const merge = await make("Merge the retry fix", `PR: ${URL}`);
  // Filed by an agent: its `PR:` line is the ask. Another agent-filed task has no link, so no hint.
  await l.q("update core.tasks set created_by = $2 where id = $1", [merge, JSON.stringify({ kind: "agent", agent: steward, attempt: "a1" })]);
  const none = await make("Look at the deck", "No links here.");
  // An ask that names no merge, approval or review: the owner's review would not settle it, and the merge still does.
  const other = await make("Land the retry fix", `PR: ${URL}`);
  await l.q("update core.tasks set created_by = $2 where id = $1", [other, JSON.stringify({ kind: "agent", agent: steward, attempt: "a1" })]);
  l.replyAs(steward, { events: calls(call("r1", "core__owner_tasks_recheck", {})) }, { events: answer("Checked.") });
  const run = await l.task(steward, { title: "Owner tasks: re-triage" });
  await l.settled(run);
  expect((await l.q("select status from core.tasks where id = $1", [merge]))[0].status).toBe("done");
  expect((await l.q("select status from core.tasks where id = $1", [none]))[0].status).toBe("open");
  expect(l.calls(steward).find((c) => c.name === "core__owner_tasks_recheck")?.text).toContain('"closed":"done"');
}, 30_000);

// A module's subscriber filing an alert task: for the settler while one is on, else for the agent the module names.
async function alertWorld(settler: boolean) {
  let effects: (e: Delivered) => unknown[] = () => [];
  const vendor = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  w = await world({ sources: { loaded: [], calls: vendor.calls, vault: memVault() }, consumer: { subscribers: { handle: async (_m, _h, events) => events.flatMap((e) => effects(e)) }, callsOf: () => ({ tools: {} }), ownerVoice: () => true } });
  const aiden = await w.agent("chief-of-staff");
  const steward = settler ? await w.agent("fleet-steward", true) : undefined;
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "monitoring", [{ handler: "on_alert", filter: { connection: "monitoring", resource: "*", kind: ["monitoring.alert"] } }]));
  effects = (e) => [{ kind: "create_task", position: e.position, agent: "chief-of-staff", prefer: "fleet_ops", title: "Alert (warning): disk filling", body: "Disk is 91% full." }, { kind: "notify", position: e.position, notice: { kind: "alert", text: "Critical: host down" } }];
  await w.tx((x) => append(x.tx, x.ws, { source: "monitoring", sourceId: "a1", kind: "monitoring.alert", actor: { kind: "connector", connection: "monitoring", externalId: "", attestedOwner: false }, body: { resource: "DiskFull", connection: "monitoring" } }));
  return { aiden, steward };
}
const alertTask = async () => {
  for (let i = 0; i < 20; i++) {
    await w?.core.pass();
    const t = (await w?.q("select assignee_agent_id from core.tasks where title like 'Alert%'"))?.[0];
    if (t) return t;
  }
  throw new Error("no alert task was filed");
};

test("an alert files a task for the Fleet Steward", async () => {
  const { steward } = await alertWorld(true);
  expect((await alertTask()).assignee_agent_id).toBe(steward);
}, 30_000);

test("a module's notify effect tells the owner once per event, with no agent of its own", async () => {
  await alertWorld(true);
  await alertTask();
  const said = async () => (await w?.q("select body->>'text' as text from events.log where kind = 'notice.owner' and source = 'monitoring'")) ?? [];
  for (let i = 0; i < 5; i++) await w?.core.pass();
  expect((await said()).map((n) => n.text)).toEqual(["Critical: host down"]);
}, 30_000);

test("with the Fleet Steward off, the alert goes to Aiden", async () => {
  const { aiden } = await alertWorld(false);
  expect((await alertTask()).assignee_agent_id).toBe(aiden);
}, 30_000);

test("fleet_status names a routine whose schedule stopped, a paused routine, an agent whose last 3 runs failed and a failing source", async () => {
  w = await world();
  const b = await w.agent("b");
  const sched = (key: string, paused: boolean, due: string) =>
    w?.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, '{\"title\":\"r\"}', '0 * * * *', 'UTC', now() + $3::interval, 'm', $4, $5)", [w.ws, b, due, key, paused]);
  // Read half an hour on, with the scheduler stopped: the first is 20 minutes overdue, the second only due in 20.
  await sched("m.late", false, "10 minutes");
  await sched("m.ontime", false, "50 minutes");
  await sched("m.held", true, "1 minute");
  w.bodies.set(b, async () => {
    throw new Error("the vendor refused the key");
  });
  for (const title of ["one", "two", "three"]) {
    const t = await w.task(b, { title });
    await until("the run fails", async () => (await w?.q("select 1 from core.attempts where task_id = $1 and state = 'failed'", [t]))?.length === 1);
  }
  // Connected sources: one failing its last 3 passes, one healthy and one failing but disconnected.
  await w.q("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'slack', 'slack', 'src_slack_fleet_test')", [w.ws]);
  for (const [account, gone] of [["a1", false], ["a2", true]] as const)
    await w.q("insert into core.source_accounts (workspace_id, source, account, live_since, disconnected_at) values ($1, 'slack', $2, now(), $3)", [w.ws, account, gone ? new Date() : null]);
  const scope = (account: string, name: string, state: string, fails: number) =>
    w?.q(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error)
       values ($1, 'slack', $2, $3, $4, 'keep', '{}', now(), 0, 60000, $5, $6)`,
      [w.ws, account, name, state, fails, fails ? "401 invalid_auth" : null],
    );
  await scope("a1", "messages", "live", 3);
  // A history walk backed off while its live read still succeeds: `fails` is 1 (a live page resets it) but `auth` carries the wait.
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history, history_days, every_ms, fails, last_error, next_at, auth)
     values ($1, 'slack', 'a1', 'archive', 'history', 'keep', '{}', now(), '{}', 7, 60000, 1, 'Bad credentials', now() + interval '30 minutes',
             '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/connections?connect=slack","fails":3,"walk":"history"}')`,
    [w.ws],
  );
  await scope("a1", "users", "live", 0);
  await scope("a2", "messages", "live", 5);
  // A scope under the bound: one refusal, still polling at its cadence, with the streak stored. The settler must not surface
  // it as a source to reconnect, so it is left out of `failing_sources` even though its `auth` is set.
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error, next_at, auth)
     values ($1, 'slack', 'a1', 'dms', 'live', 'keep', '{}', now(), 0, 60000, 1, 'Bad credentials', now() + interval '1 minute',
             '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/connections?connect=slack","fails":1,"walk":"live"}')`,
    [w.ws],
  );
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(Date.now() + 30 * 60_000)));
  expect(s.failing_sources.items.map((f) => `${f.account}/${f.scope} ${f.state} ${f.last_error ?? ""}`.trim())).toEqual(["a1/archive history Bad credentials", "a1/messages live 401 invalid_auth"]);
  expect(s.failing_sources.items[0]?.auth).toMatchObject({ cause: "expired", url: "https://board.example/#/connections?connect=slack" });
  // A scope whose newest pass was a rate limit (not counted in `fails`) that has had no good poll since its account connected an hour ago:
  // a backfill that is not getting through.
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error, next_at)
     values ($1, 'slack', 'a1', 'limited', 'live', 'keep', '{}', now(), 0, 60000, 0, 'rate limited', now() + interval '1 minute')`,
    [w.ws],
  );
  const later = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(Date.now() + 2 * 60 * 60_000)));
  expect(later.failing_sources.items.find((f) => f.scope === "limited")).toMatchObject({ account: "a1", state: "live", fails: 0, last_error: "rate limited" });
  expect(s.missed_routines.items.map((r) => r.routine)).toEqual(["m.late"]);
  expect(s.paused_routines).toEqual({ items: [{ routine: "m.held", agent: "b", schedule: expect.any(String), paused_rev: 0, paused_by: "default" }], more: false });
  expect(s.failing_agents).toEqual({ items: [{ name: "b", last_why: expect.stringContaining("the vendor refused the key") }], more: false });
  // The review read of one agent: its definition, its runs and its memory.
  const review = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "- (2026-12-07, src: #1) a fact" }));
  expect(review).toMatchObject({ key: "b", enabled: true, memory: "- (2026-12-07, src: #1) a fact" });
  expect(review?.runs.map((r) => r.state)).toEqual(["failed", "failed", "failed"]);
  expect(await w.tx((x) => agentReview(x.tx, x.ws, "nobody", { memory: async () => "" }))).toBeUndefined();
}, 60_000);

test("fleet_status names an agent that cannot run while work waits for it, and why: its module refused, or the agent off", async () => {
  w = await world();
  const refused = await w.agent("aiden", false, "chief-of-staff");
  const off = await w.agent("helper");
  const idle = await w.agent("idle");
  const quiet = await w.agent("quiet", false, "chief-of-staff");
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, 'chief-of-staff', 'official', 'd', 'refused', 'its manifest names a tool no module serves')", [w.ws]);
  await w.q("update core.agents set enabled = false where id = any($1)", [[refused, off, idle, quiet]]);
  await w.task(refused);
  await w.task(off);
  await w.task(off);
  // A disabled agent with nothing waiting (`idle`) is not named; one whose module is refused always is.
  const named = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(named.failing_agents).toEqual({
    items: [
      { name: "aiden", last_why: "cannot run: its module chief-of-staff was refused at load: its manifest names a tool no module serves (1 task waiting)" },
      { name: "helper", last_why: "cannot run: the agent is disabled (2 tasks waiting)" },
      { name: "quiet", last_why: "cannot run: its module chief-of-staff was refused at load: its manifest names a tool no module serves" },
    ],
    more: false,
  });
});

test("fleet_status names a scope whose last two finished passes read fewer records than the source held, with its latest pass and the writer's words", async () => {
  w = await world();
  const worldNow = w;
  let n = 0;
  // One ingest-log row for `scope` finished `hoursAgo` hours back: a finished pass reading `fetched` of `total`, a cut pass (`finished: false`), a failure or a marker.
  const run = (scope: string, hoursAgo: number, o: { total?: number; fetched?: number; finished?: boolean; error?: string; detail?: string; status?: "gap" | "retired" } = {}) =>
    worldNow.db.owner.pool.query(
      `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, error, status, total, fetched, finished, detail)
       values ($1, 'github', $2, now() - ($3::numeric * interval '1 hour') - interval '1 minute', now() - ($3::numeric * interval '1 hour'), 0, $4, $5, $6, $7, $8, $9)`,
      [worldNow.ws, scope, hoursAgo + n++ * 0.001, o.error ?? null, o.status ?? null, o.error ? null : (o.total ?? null), o.error ? null : (o.fetched ?? null), o.status ? null : (o.finished ?? (o.error ? null : true)), o.detail ?? null],
    );
  // Both of its last two finished passes were short.
  await run("o/short", 30, { total: 10, fetched: 8 });
  await run("o/short", 20, { total: 10, fetched: 9 });
  // Complete passes, one short pass among them, a single short pass: none is a shortfall over two passes.
  await run("o/whole", 30, { total: 10, fetched: 10 });
  await run("o/whole", 20, { total: 10, fetched: 10 });
  await run("o/mixed", 30, { total: 10, fetched: 8 });
  await run("o/mixed", 20, { total: 10, fetched: 10 });
  await run("o/once", 20, { total: 10, fetched: 8 });
  // An unfinished pass between two short finished ones is not one of the two compared; a gap marker is no pass at all.
  await run("o/between", 30, { total: 10, fetched: 8 });
  await run("o/between", 25, { total: 10, fetched: 10, finished: false });
  await run("o/between", 20, { total: 10, fetched: 8 });
  await run("o/between", 1, { status: "gap", detail: "feed gap" });
  // Short twice, and the latest pass ended with more to read (a walk under way): the row says so, with the writer's words when it gave any.
  await run("o/cut", 30, { total: 558, fetched: 520 });
  await run("o/cut", 20, { total: 558, fetched: 540 });
  await run("o/cut", 3, { total: 558, fetched: 558, finished: false, detail: "the rate reserve ended this pass" });
  // Its latest pass failed: the failure is what it reads as, not a cut.
  await run("o/failed", 30, { total: 10, fetched: 8 });
  await run("o/failed", 20, { total: 10, fetched: 8 });
  await run("o/failed", 3, { error: "credentials were rejected" });
  // A walk under way for over a week with no finished pass in it and nothing counted: more to read is not a shortfall.
  await run("o/never", 2, { total: 558, fetched: 558, finished: false, detail: "a releases batch was refused" });
  // Retired after short passes, and one re-added since whose pass is whole: neither is listed.
  await run("o/retired", 30, { total: 10, fetched: 8 });
  await run("o/retired", 20, { total: 10, fetched: 8 });
  await run("o/retired", 10, { status: "retired" });
  await run("o/readded", 30, { total: 10, fetched: 8 });
  await run("o/readded", 20, { total: 10, fetched: 8 });
  await run("o/readded", 10, { status: "retired" });
  await run("o/readded", 2, { total: 10, fetched: 10 });
  // One short pass and one that measured only the total (no fetched count): one measured shortfall is not two.
  await run("o/unmeasured", 30, { total: 10, fetched: 8 });
  await run("o/unmeasured", 20, { total: 10 });
  // Two old shortfalls and a newer finished pass that measured nothing: the last two finished passes are not both short.
  await run("o/newer", 40, { total: 10, fetched: 8 });
  await run("o/newer", 30, { total: 10, fetched: 8 });
  await run("o/newer", 20, {});
  // A writer that never records completion (no finished marker, no total) is in neither list.
  await run("o/silent", 3);
  await worldNow.db.owner.pool.query("update src_meta.ingest_run set finished = null where workspace_id = $1 and scope = 'o/silent'", [worldNow.ws]);
  const s = await worldNow.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.incomplete_sources.items.map((r) => r.scope)).toEqual(["o/failed", "o/cut", "o/between", "o/short"]);
  const by = (scope: string) => s.incomplete_sources.items.find((r) => r.scope === scope);
  expect(by("o/short")).toMatchObject({ short: true, total: 10, fetched: 9, latest_finished: true, detail: null });
  expect(by("o/cut")).toMatchObject({ short: true, total: 558, fetched: 540, latest_finished: false, detail: "the rate reserve ended this pass" });
  expect(by("o/failed")).toMatchObject({ short: true, latest_error: "credentials were rejected" });
}, 60_000);

test("fleet_status lists an unfinished history walk and an overdue scope as incomplete coverage with their age", async () => {
  w = await world();
  const now = new Date();
  const HOUR = 3_600_000;
  const MIN = 60_000;
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'slack', 'official', 'd', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'slack', 'slack', 'src_slack_coverage')", [w.ws]);
  await w.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'acct', $2)", [w.ws, now]);
  const scope = (name: string, state: string, liveSince: Date, nextAt: Date) =>
    w?.q(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history, history_days, every_ms, next_at, retired_at)
       values ($1, 'slack', 'acct', $2, $3, 'keep', '{}', $4, $5, 7, 3600000, $6, $7)`,
      [w.ws, name, state, liveSince, state === "history" ? "{}" : null, nextAt, state === "retired" ? now : null],
    );
  await scope("walking", "history", new Date(now.getTime() - 3 * HOUR), new Date(now.getTime() + 10 * MIN));
  await scope("late", "live", new Date(now.getTime() - 5 * HOUR), new Date(now.getTime() - 2 * HOUR));
  await scope("healthy", "live", new Date(now.getTime() - 5 * HOUR), new Date(now.getTime() + HOUR));
  await scope("recent", "live", new Date(now.getTime() - 5 * HOUR), new Date(now.getTime() - 30 * MIN));
  await scope("retired", "retired", new Date(now.getTime() - 5 * HOUR), new Date(now.getTime() - 2 * HOUR));
  await scope("both", "history", new Date(now.getTime() - 4 * HOUR), new Date(now.getTime() + 10 * MIN));
  // A recovery walk on an old scope is aged from when the walk began, not from activation.
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history, history_days, every_ms, next_at, resync)
     values ($1, 'slack', 'acct', 'recovery', 'history', 'keep', '{}', $2, '{}', 7, 3600000, $3, $4)`,
    [w.ws, new Date(now.getTime() - 60 * 24 * HOUR), new Date(now.getTime() + 10 * MIN), JSON.stringify({ from: new Date(now.getTime() - 2 * HOUR).toISOString(), to: now.toISOString(), startedAt: new Date(now.getTime() - 20 * MIN).toISOString() })],
  );
  // A paused account's overdue schedule is not overdue until the pause itself ends.
  await w.q("insert into core.source_accounts (workspace_id, source, account, live_since, paused_until) values ($1, 'slack', 'paused', $2, $3)", [w.ws, now, new Date(now.getTime() + 2 * HOUR)]);
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at)
     values ($1, 'slack', 'paused', 'paused-scope', 'live', 'keep', '{}', $2, 7, 3600000, $3)`,
    [w.ws, new Date(now.getTime() - 5 * HOUR), new Date(now.getTime() - 2 * HOUR)],
  );
  // A measured shortfall and an unfinished walk are one row for the scope, not two.
  await w.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, total, fetched, finished)
     values ($1, 'slack', 'acct/both', $2, $3, 0, 10, 8, true), ($1, 'slack', 'acct/both', $4, $5, 0, 10, 9, true)`,
    [w.ws, new Date(now.getTime() - 2 * HOUR - 60_000), new Date(now.getTime() - 2 * HOUR), new Date(now.getTime() - HOUR - 60_000), new Date(now.getTime() - HOUR)],
  );
  // A coverage-only row (no measured shortfall) still carries its newest pass's own diagnostics.
  const latePass = new Date(now.getTime() - 90 * MIN);
  await w.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, error, finished, detail)
     values ($1, 'slack', 'acct/late', $2, $3, 0, 'vendor timeout', false, 'waiting on the vendor')`,
    [w.ws, new Date(latePass.getTime() - MIN), latePass],
  );
  // A newer pass still running is not the newest pass's diagnostics: the latest finished/null-status run stays the one shown.
  await w.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, status) values ($1, 'slack', 'acct/late', $2, 'running')`,
    [w.ws, new Date(now.getTime() - MIN)],
  );
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.incomplete_sources.items.map((r) => r.scope)).toEqual(["acct/both", "acct/walking", "acct/late", "acct/recovery"]);
  expect(s.incomplete_sources.items.filter((r) => r.scope === "acct/both")).toEqual([
    expect.objectContaining({ source: "slack", account: "acct", state: "history", short: true, total: 10, fetched: 9 }),
  ]);
  expect(s.incomplete_sources.items.find((r) => r.account === "paused")).toBeUndefined();
  expect(s.incomplete_sources.items.find((r) => r.scope === "acct/recovery")?.age_ms).toBeLessThan(HOUR);
  const walking = s.incomplete_sources.items.find((r) => r.scope === "acct/walking");
  expect(walking).toMatchObject({ source: "slack", account: "acct", state: "history", short: false, overdue_since: null, next_at: new Date(now.getTime() + 10 * MIN), latest_at: null, latest_finished: null, detail: null, latest_error: null });
  expect(walking?.age_ms).toBeGreaterThanOrEqual(3 * HOUR - 5_000);
  const late = s.incomplete_sources.items.find((r) => r.scope === "acct/late");
  expect(late).toMatchObject({ source: "slack", account: "acct", state: "live", short: false, next_at: new Date(now.getTime() - 2 * HOUR), overdue_since: new Date(now.getTime() - 2 * HOUR), latest_at: latePass, latest_finished: false, latest_error: "vendor timeout", detail: "waiting on the vendor" });
  expect(late?.age_ms).toBeGreaterThanOrEqual(2 * HOUR - 5_000);
}, 60_000);

test("fleet_status lists a source whose tables hold no rows while a recent pass reported rows", async () => {
  w = await world();
  const at = new Date();
  await w.db.owner.pool.query("create schema src_ghost; create table src_ghost.item (id text primary key)");
  await w.db.owner.pool.query("grant usage on schema src_ghost to aidenhq_app; grant select on src_ghost.item to aidenhq_app");
  await w.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'ghost', 'ghost', 'src_ghost', now())", [w.ws]);
  await w.db.owner.pool.query("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, finished) values ($1, 'ghost', 'acct/feed', $2, $2, 12, true)", [w.ws, at]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, at));
  expect(s.empty_sources.items).toEqual([expect.objectContaining({ source: "ghost", last_rows: 12, why: expect.stringContaining("tables hold none") })]);
  // One row makes the source readable again: the green pass is no longer a contradiction.
  await w.db.owner.pool.query("insert into src_ghost.item values ('a')");
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, at))).empty_sources.items).toEqual([]);
}, 30_000);

// `all_sources_silent`: a stretch where every connected source stopped polling. Each case seeds a connected source and its
// finished passes, reads two hours on (so the modelled gap starts after this test database's own Postgres did) with the kernel
// held (the scheduler's heartbeat write must not race the fixture's), and checks what the read names.
async function silentWorld() {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const x = w;
  const q = (sql: string, params: unknown[]) => x.db.owner.pool.query(sql, params);
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  // `since` is when the account started; `live` when the scope went live (null: its first pass is still owed).
  const source = async (name: string, o: { since: Date; live: Date | null; next: Date; every?: number; scope?: string }) => {
    await q("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, $2, $2, $3)", [x.ws, name, `src_${name}_silent`]);
    await q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [x.ws, name]);
    await q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $2, '{}', 'connected') on conflict do nothing", [x.ws, name]);
    await q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, $2, 'acme', $3)", [x.ws, name, o.since]);
    await q(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at)
       values ($1, $2, 'acme', $3, $4, 'keep', $5, $6, 0, $7, $8)`,
      [x.ws, name, o.scope ?? "org", o.live ? "live" : "starting", o.live ? "{}" : null, o.live, o.every ?? 60_000, o.next],
    );
  };
  const pass = (name: string, finished: Date, o: { scope?: string; status?: "gap"; error?: string; done?: boolean | null; next?: Date } = {}) =>
    q(
      `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, error, finished, next_at)
       values ($1, $2, $3, $4, $5, 0, $6, $7, $8, $9)`,
      [x.ws, name, `acme/${o.scope ?? "org"}`, new Date(finished.getTime() - 60_000), finished, o.status ?? null, o.error ?? null, o.done === undefined ? true : o.done, o.next ?? null],
    );
  const beat = (o: { readAt?: Date; age?: number; schedulerAge?: number | null; boot?: number; suspendedAt?: Date; suspendedMs?: number; suspendedPrevAt?: Date } = {}) => {
    const readAt = o.readAt ?? view;
    const boot = o.boot ?? 7200;
    const schedulerAt = o.schedulerAge === null ? null : new Date(readAt.getTime() - (o.schedulerAge ?? o.age ?? 30) * 1000);
    const suspend = o.suspendedAt
      ? [{ at: o.suspendedAt.toISOString(), kind: "suspend", ...(o.suspendedMs === undefined ? {} : { ms: o.suspendedMs }), ...(o.suspendedPrevAt === undefined ? {} : { prev_at: o.suspendedPrevAt.toISOString() }) }]
      : [];
    return q(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, scheduler_at) values ($1, $2, $3, $4, $5, $6)
       on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, scheduler_at = excluded.scheduler_at`,
      [x.ws, new Date(readAt.getTime() - (o.age ?? 30) * 1000), new Date(readAt.getTime() - boot * 1000), boot * 1000, JSON.stringify(suspend), schedulerAt],
    );
  };
  const silent = async (readAt = view) => (await x.tx((t) => fleetStatus(t.tx, t.ws, readAt))).all_sources_silent.items;
  const status = (readAt = view) => x.tx((t) => fleetStatus(t.tx, t.ws, readAt));
  const stall = (a: { at: Date; ms: number; by: "kernel" | "watchdog"; killed?: boolean }) => recordKernelStall({ pool: x.db.owner.pool }, a);
  return { q, ws: x.ws, view, at, source, pass, beat, silent, status, stall };
}

test("an all-sources gap is named when the kernel ticked straight through it; a host sleep or a restart inside it is an expected note", async () => {
  const g = await silentWorld();
  await g.source("github", { since: g.at(3600), live: g.at(3600), next: g.at(600) });
  await g.pass("github", g.at(1800)); // a finished pass 30 minutes back: a gap open past the 10-minute bound
  await g.beat();
  const stalled = await g.silent();
  expect(stalled).toEqual([expect.objectContaining({ expected: false, reason: null, until: null })]);
  expect(stalled[0]?.gap_ms).toBe(30 * 60_000);
  await g.beat({ suspendedAt: g.at(300) });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: true, reason: expect.stringContaining("suspended") })]);
  // A suspend mark older than ten minutes does not excuse an open gap, even when its sleep span reaches it.
  await g.beat({ suspendedAt: g.at(900), suspendedMs: 20 * 60_000 });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: false, reason: null })]);
  // A suspend mark after the read time (a clock set back) is not evidence either.
  await g.beat({ suspendedAt: g.at(-300), suspendedMs: 20 * 60_000 });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: false, reason: null })]);
  await g.beat({ boot: 300 });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: true, reason: "the kernel started inside the gap" })]);
  // A heartbeat gone stale on a kernel that kept running, with no suspend or boot mark to explain it: a real stall.
  await g.beat({ age: 900 });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: false, reason: expect.stringContaining("scheduler is not ticking") })]);
  // Delivery health keeps `at` fresh while the scheduler is wedged: only the scheduler's own beat counts.
  await g.beat({ age: 30, schedulerAge: 900 });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: false, reason: expect.stringContaining("scheduler is not ticking") })]);
  // A row with no scheduler beat at all is not a fresh scheduler heartbeat.
  await g.beat({ age: 30, schedulerAge: null });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: false, reason: expect.stringContaining("scheduler is not ticking") })]);
  await g.beat({ age: 900, suspendedAt: g.at(300) });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: true, reason: expect.stringContaining("suspended") })]);
}, 60_000);

test("the kernel records its own event loop stall as a fleet-status fact", async () => {
  const ww = await world();
  w = ww;
  const s = startScheduler(ww.core.store, { engine: ww.core.engine, now: () => new Date(Date.now() + ww.clock.offsetMs), attests: () => false }, { clock: dueClock(ww.core.store.pool, { tickMs: 3_600_000 }), stallMs: 50, stallBeatMs: 20 });
  try {
    // Block this process's event loop past the watcher's threshold, as a source pass's synchronous work did live.
    const end = performance.now() + 250;
    while (performance.now() < end) {}
    await until("the stall recorded on the heartbeat", async () => {
      const row = (await ww.q("select events from core.kernel_heartbeat where workspace_id = $1", [ww.ws]))[0];
      return row?.events?.some((e: { kind?: string; by?: string }) => e.kind === "stall" && e.by === "kernel") ? true : undefined;
    }, 3_000);
    const status = await ww.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
    expect(status.kernel_stalls.items).toContainEqual(expect.objectContaining({ by: "kernel", killed: false }));
  } finally {
    await s.close();
  }
}, 30_000);

test("a kernel event loop stall or watchdog kill is a fleet-status incident: listed in kernel_stalls and never excused as a host sleep", async () => {
  const g = await silentWorld();
  await g.source("github", { since: g.at(3600), live: g.at(3600), next: g.at(600) });
  await g.pass("github", g.at(1800));
  // The watchdog kills the silent kernel and records it; the restarted kernel's boot mark lies inside the same gap.
  await g.beat({ age: 60, boot: 300 });
  await g.stall({ at: g.at(150), ms: 240_000, by: "watchdog", killed: true });
  const watchdog = await g.silent();
  expect(watchdog).toEqual([expect.objectContaining({ expected: false, reason: expect.stringContaining("event loop stalled") })]);
  expect(watchdog[0]?.reason).toContain("watchdog");
  expect((await g.status()).kernel_stalls.items).toEqual([expect.objectContaining({ ms: 240_000, by: "watchdog", killed: true })]);
  // A stall the kernel recorded itself after its loop recovered is an incident too, with its own reason.
  await g.q("update core.kernel_heartbeat set events = (select coalesce(jsonb_agg(e), '[]'::jsonb) from jsonb_array_elements(events) e where e->>'kind' = 'stall' and e->>'by' = 'kernel') where workspace_id = $1", [g.ws]);
  await g.stall({ at: g.at(60), ms: 20_000, by: "kernel" });
  expect(await g.silent()).toEqual([expect.objectContaining({ expected: false, reason: expect.stringContaining("recovered") })]);
  expect((await g.status()).kernel_stalls.items.map((s) => [s.by, s.killed])).toEqual([["kernel", false]]);
  // Only the last two hours are listed for the Steward; an older stall stays on the heartbeat until its events window ages out.
  await g.stall({ at: g.at(3 * 3600), ms: 10_000, by: "kernel" });
  expect((await g.status()).kernel_stalls.items.map((s) => s.by)).toEqual(["kernel"]);
  // A stall recorded before the kernel ever wrote a heartbeat creates the row, so the fact is kept even then.
  await g.q("delete from core.kernel_heartbeat where workspace_id = $1", [g.ws]);
  await g.stall({ at: g.at(30), ms: 16_000, by: "watchdog", killed: true });
  expect((await g.status()).kernel_stalls.items).toEqual([expect.objectContaining({ ms: 16_000, by: "watchdog", killed: true })]);
}, 60_000);

test("a suspend mark at the wake beat explains a closed gap that ended just before it, while a non-overlapping span does not", async () => {
  const g = await silentWorld();
  await g.source("github", { since: g.at(3600), live: g.at(3600), next: g.at(600) });
  await g.pass("github", g.at(1200));
  await g.pass("github", g.at(120));
  // The first post-wake pass closed the gap at at(120); the wake beat's suspend mark lands later at at(60),
  // recording the 20-minute sleep that began before the gap.
  await g.beat({ suspendedAt: g.at(60), suspendedMs: 20 * 60_000, suspendedPrevAt: g.at(1300) });
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(1200), until: g.at(120), expected: true, reason: expect.stringContaining("suspended") })]);
  // The same wake mark with a span that starts after the gap closed explains nothing.
  await g.beat({ suspendedAt: g.at(60), suspendedMs: 30_000 });
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(1200), until: g.at(120), expected: false, reason: null })]);
  // A sleep that ended before the gap started explains nothing either.
  await g.beat({ suspendedAt: g.at(1500), suspendedMs: 60_000 });
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(1200), until: g.at(120), expected: false, reason: null })]);
}, 60_000);

test("a delayed wake beat does not excuse a gap the sleep may have ended before, but still excuses one it must cover", async () => {
  const g = await silentWorld();
  await g.source("github", { since: g.at(3600), live: g.at(3600), next: g.at(600) });
  await g.pass("github", g.at(1560));
  await g.pass("github", g.at(360));
  // A 30-minute sleep ended at 12:00, but the wake beat was delayed to 12:35: the sleep lies somewhere in
  // [prev_at=11:29, at=12:35], so a gap at 12:10–12:30 (view = 12:36) is not proved to be inside it.
  await g.beat({ suspendedAt: g.at(60), suspendedMs: 30 * 60_000, suspendedPrevAt: g.at(4020) });
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(1560), until: g.at(360), expected: false, reason: null })]);
  // The same delayed beat does excuse a gap every placement of the 30-minute sleep must overlap.
  await g.q("delete from src_meta.ingest_run where workspace_id = $1", [g.ws]);
  await g.pass("github", g.at(2400));
  await g.pass("github", g.at(360));
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(2400), until: g.at(360), expected: true, reason: expect.stringContaining("suspended") })]);
}, 60_000);

test("a recent finished pass is no all-sources gap; a gap that closes still lists once, and a failed pass or a gap marker is no pass", async () => {
  const g = await silentWorld();
  await g.source("github", { since: g.at(3600), live: g.at(3600), next: g.at(600) });
  await g.beat({ boot: 14_400 });
  await g.pass("github", g.at(180));
  expect(await g.silent()).toEqual([]);
  await g.q("delete from src_meta.ingest_run where workspace_id = $1", [g.ws]);
  await g.pass("github", g.at(780));
  await g.pass("github", g.at(720), { status: "gap" });
  await g.pass("github", g.at(660), { error: "credentials were rejected" });
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(780), until: null, expected: false })]);
  await g.pass("github", g.at(120));
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(780), until: g.at(120) })]);
  // A newer finished pass leaves the closed gap behind a recent pass; it stays readable for the two-hour window the hourly Steward needs.
  await g.pass("github", g.at(30));
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(780), until: g.at(120) })]);
}, 60_000);

test("a source's own cadence sets what is on time: a 15-minute poll is a gap only well past due", async () => {
  const g = await silentWorld();
  await g.source("jira", { since: g.at(3600), live: g.at(3600), every: 900_000, scope: "issues", next: g.at(-120) });
  await g.pass("jira", g.at(900), { scope: "issues" });
  await g.beat();
  expect(await g.silent()).toEqual([]); // twelve minutes since the pass is normal for a 15-minute scope
  const later = new Date(g.view.getTime() + 5 * 60_000);
  await g.beat({ readAt: later });
  expect(await g.silent(later)).toEqual([]); // 5 minutes past due, under the 10-minute bound
  const stalled = new Date(g.view.getTime() + 15 * 60_000);
  await g.beat({ readAt: stalled });
  expect(await g.silent(stalled)).toEqual([expect.objectContaining({ since: g.at(900), expected: false })]);
}, 60_000);

test("back-to-back on-time passes of a 15-minute and a daily scope are no all-sources gap, not read off the first pass each ever made", async () => {
  const h = await silentWorld();
  for (const [name, every] of [["jira", 900_000], ["linear", 86_400_000]] as const) {
    await h.source(name, { since: h.at(3 * 86_400), live: h.at(3 * 86_400), every, scope: "x", next: h.at(-300) });
    // Passes landing exactly on schedule: each gap closes at the next scheduled poll, inside the bound.
    for (const ago of every === 900_000 ? [2100, 1200, 300] : [172_800, 86_400, 600]) await h.pass(name, h.at(ago), { scope: "x", next: new Date(h.at(ago).getTime() + every) });
  }
  await h.beat({ boot: 259_200 });
  expect(await h.silent()).toEqual([]);
}, 60_000);

test("a startup gap lasts while a scope's first pass is owed, and drops once a pass lands", async () => {
  const g = await silentWorld();
  await g.source("github", { since: g.at(1800), live: null, next: g.at(600) });
  await g.beat();
  expect(await g.silent()).toEqual([expect.objectContaining({ since: g.at(1800), until: null, expected: false })]);
  await g.pass("github", g.at(120));
  expect(await g.silent()).toEqual([]);
}, 60_000);

test("a vendor's retry deadline is waited out, not named an all-sources gap", async () => {
  // A pass 20 minutes back, then GitHub rate-limited the poll and asked for a retry in 30 minutes: nothing is due yet.
  const r = await silentWorld();
  await r.source("github", { since: r.at(3600), live: r.at(3600), next: r.at(-1200) });
  await r.beat({ boot: 14_400 });
  await r.pass("github", r.at(1200));
  await r.pass("github", r.at(900), { error: "rate limited", done: null, next: r.at(-1200) });
  expect(await r.silent()).toEqual([]);
  // The deadline passes with no retry: the silence is the source's, named from the last finished pass.
  await r.q("update core.source_scopes set next_at = $2 where workspace_id = $1", [r.ws, r.at(700)]);
  await r.q("update src_meta.ingest_run set next_at = $2 where workspace_id = $1 and error is not null", [r.ws, r.at(700)]);
  expect(await r.silent()).toEqual([expect.objectContaining({ since: r.at(1200), until: null, expected: false })]);
}, 60_000);

test("the passes across a deliberate disconnect and reconnect are not a closed incident", async () => {
  // Passes 29 and 9 minutes back around a 15-minute disconnect: the scope's `live_since` restarted at the reconnect, so none was owed.
  const d = await silentWorld();
  await d.source("github", { since: d.at(3600), live: d.at(900), next: d.at(-1200) });
  await d.pass("github", d.at(1740));
  await d.pass("github", d.at(540));
  await d.beat({ boot: 14_400 });
  expect(await d.silent()).toEqual([]);
  await d.q("update core.source_scopes set live_since = $2 where workspace_id = $1", [d.ws, d.at(3600)]);
  expect(await d.silent()).toEqual([expect.objectContaining({ since: d.at(1740), until: d.at(540) })]);
}, 60_000);

test("the settler pauses a failing routine with change_settings from what fleet_status names, and its loop reaches the settings tools", async () => {
  const sw = await settingsWorld();
  try {
    const steward = await sw.agent("steward", true);
    await sw.grantTools(steward, "core", ["change_settings", "change_authority"]);
    await sw.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, '{\"title\":\"r\"}', '0 * * * *', 'UTC', now() + interval '1 hour', 'm', 'm.flaky')", [sw.ws, steward]);
    const s = await sw.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
    const r = await sw.tx((x) => x.tx.query("select id::text as schedule from core.schedules where key = 'm.flaky'")).then((q) => String(q.rows[0].schedule));
    const results: unknown[] = [];
    sw.bodies.set(steward, async (ctx) => {
      // A short id and a missing field: the refusal names the failing field and shows the valid shape.
      results.push(await ctx.tool("pause0", { connection: "core", tool: "change_settings", args: { changes: [{ subject: { kind: "schedule", schedule: "9a75583e", field: "paused" }, value: true, base: 0 }] } }));
      results.push(await ctx.tool("pause", { connection: "core", tool: "change_settings", args: { changes: [{ subject: { kind: "schedule", schedule: r, field: "paused" }, value: true, base: 0 }] } }));
      return {};
    });
    const t = await sw.task(steward);
    await sw.settled(t);
    expect(results).toEqual([expect.objectContaining({ kind: "refused", why: expect.stringContaining("changes.0.subject.schedule") }), expect.objectContaining({ kind: "ok" })]);
    expect(results[0]).toEqual(expect.objectContaining({ why: expect.stringContaining('"kind":"schedule","schedule":"<full uuid>","field":"paused"') }));
    expect((await sw.q("select paused from core.schedules where key = 'm.flaky'"))[0].paused).toBe(true);
    const after = await sw.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
    expect(after.paused_routines.items).toEqual([{ routine: "m.flaky", agent: "steward", schedule: r, paused_rev: 1, paused_by: expect.stringContaining("agent steward via agent") }]);
    expect(s.paused_routines.items).toEqual([]);
  } finally {
    await sw.close();
  }
  // On the loop, a granted settings tool goes to the writes executor, not to the loop's own core tools.
  const local = coreTools().map((t) => t.view.tool);
  expect(local).not.toContain("change_settings");
  expect(local).toContain("fleet_status");
}, 60_000);

const asked = async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const asking = await fromSchedule(l, b, "a routine run");
  l.replyAs(b, { events: calls(call("q1", "core__ask", { question: "Which repo?" })) }, { events: answer("Carried on.") });
  l.replyAs(steward, { events: answer("Looking.") });
  const settle = await until("the question task", async () => (await l?.q("select id from core.tasks where assignee_agent_id = $1", [steward]))?.[0]?.id);
  await l.settled(TaskId.parse(settle));
  await l.tx((t) => close(t, TaskId.parse(settle), "cancelled", l?.owner ?? external));
  await until("the asking task resumes", async () => (await l?.attempts(asking))?.[0]?.state === "done");
  return { b, asking };
};

test("closing the settler's question task releases the asking task's wait", async () => {
  const { asking } = await asked();
  expect((await l?.q("select status, waiting_on from core.tasks where id = $1", [asking]))?.[0]).toEqual({ status: "open", waiting_on: null });
}, 30_000);

// A box's ask ends its turn; a wait released unanswered wakes the asker with the expiry (decide.ts wait_expired).
test("closing the settler's question task wakes the asking task's agent with the expiry", async () => {
  const { b } = await asked();
  await boxOf(l, b, 2);
  expect(await lastSpec(l!, b)).toContain("the question you asked went unanswered");
}, 30_000);

// task_route: the settler hands a task the owner holds to the agent that does the work, with the comment that says why.
test("the settler hands an owner-held task to an agent with its comment; to and a comment are needed, a closed task and a chat stay, and another agent moves none", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const c = await l.agent("c");
  const owner = UserId.parse(z.object({ user: z.string() }).parse(l.owner).user);
  const handed = await l.tx((t) => createTask(t, { title: "run the audit command", assignee: { user: owner }, by: { kind: "agent", agent: b, attempt: AttemptId.parse("x") }, authority: "owner" }));
  const own = await l.tx((t) => createTask(t, { title: "my own errand", assignee: { user: owner }, by: l?.owner ?? external, authority: "owner" }));
  const waiting = await l.tx((t) => createTask(t, { title: "decide the vendor", assignee: { user: owner }, by: l?.owner ?? external, authority: "owner" }));
  const closed = await l.tx((t) => createTask(t, { title: "an old errand", assignee: { user: owner }, by: l?.owner ?? external, authority: "owner" }));
  await l.tx((t) => close(t, closed, "done", l?.owner ?? external));
  await l.q("update core.tasks set status = 'waiting_owner', waiting_on = jsonb_build_object('kind', 'delivery', 'wait', 'w:delivery', 'write', $2::text, 'run', 'r') where id = $1", [waiting, randomUUID()]);
  await l.q("update core.tasks set updated_at = now() - interval '3 days' where id = any($1)", [[handed, own]]);
  const [nh, no, nw, nc] = [await numberOf(l, handed), await numberOf(l, own), await numberOf(l, waiting), await numberOf(l, closed)];
  l.replyAs(
    steward,
    {
      events: calls(
        call("a1", "core__task_assign", { task: nh, to: "b", comment: "Run it and report what it printed." }),
        call("a2", "core__task_assign", { task: no, to: "b" }),
        call("a3", "core__task_assign", { task: no, comment: "Back to you." }),
        call("a4", "core__task_assign", { task: nw, to: "c", comment: "The vendor call is yours: compare and recommend." }),
        call("a5", "core__task_assign", { task: nc, to: "b", comment: "Reopen it." }),
        call("a6", "core__task_assign", { task: no, to: "b", unblock: true }),
      ),
    },
    { events: answer("Moved.") },
  );
  l.replyAs(b, { events: answer("On it.") });
  l.replyAs(c, { events: answer("On it.") });
  const run = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(run);
  expect(texts(l, steward)).toEqual([
    `task #${nh} reassigned to b`,
    expect.stringContaining("comment_needed"),
    expect.stringContaining("no_agent"),
    `task #${nw} reassigned to c`,
    expect.stringContaining("closed_task"),
    expect.stringContaining("comment_needed"),
  ]);
  const row = async (id: TaskId) => (await l?.q("select status, assignee_agent_id, assignee_user_id from core.tasks where id = $1", [id]))?.[0];
  // The owner's task is the agent's now, open (a waiting-on-the-owner one too) and nobody's on the owner's board.
  expect(await row(handed)).toEqual({ status: "open", assignee_agent_id: b, assignee_user_id: null });
  expect(await row(waiting)).toEqual({ status: "open", assignee_agent_id: c, assignee_user_id: null });
  // The tasks left alone stay the owner's, and a closed one stays closed.
  expect(await row(own)).toEqual({ status: "open", assignee_agent_id: null, assignee_user_id: owner });
  expect((await row(closed))?.status).toBe("done");
  // The receiving agent started on it and read the comment.
  await l.settled(handed);
  await l.settled(waiting);
  expect(await lastSpec(l, b)).toContain("Run it and report what it printed.");
  expect(await lastSpec(l, c)).toContain("The vendor call is yours");

  // A chat the owner holds with its agent stays with it, and another agent moves none of the owner's tasks.
  const chat = await l.task(b, { title: "a chat" });
  await l.q("update core.tasks set chat_agent = $2 where id = $1", [chat, b]);
  const nchat = await numberOf(l, chat);
  l.replyAs(steward, { events: calls(call("x1", "core__task_assign", { task: nchat, to: "c", comment: "Take this chat." })) }, { events: answer("Done.") });
  const again = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(again);
  expect(texts(l, steward).at(-1)).toContain("standing_task");
  l.replyAs(b, { events: calls(call("o1", "core__task_assign", { task: no, to: "c", comment: "Take it." })) }, { events: answer("Done.") });
  const other = await l.task(b, { title: "anything" });
  await l.settled(other);
  expect(texts(l, b).at(-1)).toContain("not_yours");
  expect((await row(own))?.assignee_user_id).toBe(owner);

  // The owner's stale tasks page by number: the first page's last number reads on.
  const first = await l.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(first.owner_stale.items.map((t) => t.number)).toEqual([no]);
  expect(nh).toBeLessThan(no);
}, 60_000);

// The settler holds the parked task itself: a put-back in work with a comment, or a comment on it, starts one new run
// carrying the comment as input, and replaying the same call starts none (task_assign, task_comment).
test("the settler restarts a parked task it holds once, with its own comment as input, through task_assign and task_comment", async () => {
  l = await loopWorld({ manualBoxes: true });
  const steward = await l.agent("steward", true);
  await l.q("update core.agents set max_parallel = 3 where id = $1", [steward]);
  const box = async (task: TaskId, n: number) => {
    await until(`box ${n} of task ${task}`, async () => {
      const waiting = await l!.q(
        "select s.id from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'",
        [task],
      );
      return waiting.length >= 1 && (await l!.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n === n;
    });
    const r = (await l!.q("select id, wait, gen, work_item, spec || coalesce(texts, '{}'::jsonb) as spec from core.sandboxes where task_id = $1 order by created_at desc limit 1", [task]))[0];
    const item = String(r?.work_item);
    const calls = l!.core.agentCalls;
    const owner = await l!.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l!.ws), item));
    if (!calls || !owner.ref) throw new Error("no agent calls");
    const caller = { ws: WorkspaceId.parse(l!.ws), sandbox: SandboxId.parse(String(r?.id)), gen: Number(r?.gen), kind: "session" as const, ref: owner.ref, item, untrusted: false, envelope: null };
    const served = (await calls.tools(caller))?.map((t) => t.name) ?? [];
    await calls.listed(caller, served);
    return { id: String(r?.id), wait: String(r?.wait), spec: r?.spec as Record<string, unknown>, call: (name: string, args: Record<string, unknown>, id: string) => calls.call(caller, name, args, id) };
  };
  const fail = async (b: { id: string; wait: string }) => {
    await l!.tx(async (t) => {
      await t.tx.query("update core.sandboxes set state = 'exited', result = $2, run_state = '{}', ended_at = now() where id = $1", [b.id, JSON.stringify({ exit: "harness_failed", final: "", why: "boom", unreachable: true })]);
      await resumeWait(t, b.wait, { exited: true });
    });
  };
  const comments = async (task: TaskId) => (await l!.q("select body from core.comments where task_id = $1 and kind = 'comment' order by at, id", [task])).map((r) => String(r.body));

  // A task the steward holds whose run failed is parked.
  const target = await l.task(steward, { title: "the parked task" });
  const n = await numberOf(l, target);
  const parked = async () => {
    const p = await l!.pending(steward, target);
    return p && p.failed_rev !== null && p.live_run === null;
  };
  await fail(await box(target, 1));
  await l.settled(target, 1);
  await until("the target is parked", parked);

  // The steward's run on another task puts the parked task back in work with a comment.
  const callerTask = await l.task(steward, { title: "the steward's run" });
  const caller = await box(callerTask, 1);
  const assigned = await caller.call("core__task_assign", { task: n, comment: "Retry with the signed totals." }, "assign-1");
  expect(assigned.isError).toBe(false);
  expect(assigned.text).toBe(`task #${n} back in work with steward`);
  const second = await box(target, 2);
  expect(await l.attempts(target)).toMatchObject([{ state: "failed" }, { state: "running" }]);
  expect(JSON.stringify(second.spec)).toContain("Retry with the signed totals.");
  expect(await comments(target)).toEqual(["Retry with the signed totals."]);
  // Replaying the same call leaves it at one new attempt and one comment.
  const replayed = await caller.call("core__task_assign", { task: n, comment: "Retry with the signed totals." }, "assign-1");
  expect(replayed).toMatchObject({ isError: false, text: assigned.text });
  expect((await l.attempts(target)).length).toBe(2);
  expect(await comments(target)).toEqual(["Retry with the signed totals."]);

  // The new run fails too and parks it again; a plain comment by the steward starts one more run with it.
  await fail(second);
  await l.settled(target, 2);
  await until("the target is parked again", parked);
  const commented = await caller.call("core__task_comment", { task: n, body: "Try the totals again." }, "comment-1");
  expect(commented.isError).toBe(false);
  const third = await box(target, 3);
  expect((await l.attempts(target)).length).toBe(3);
  expect(JSON.stringify(third.spec)).toContain("Try the totals again.");
  expect(await comments(target)).toEqual(["Retry with the signed totals.", "Try the totals again."]);
  // Replaying the same comment starts no second run either.
  const again = await caller.call("core__task_comment", { task: n, body: "Try the totals again." }, "comment-1");
  expect(again).toMatchObject({ isError: false, text: commented.text });
  expect((await l.attempts(target)).length).toBe(3);
  expect(await comments(target)).toEqual(["Retry with the signed totals.", "Try the totals again."]);
}, 60_000);

test("fleet_status lists an optional extra that worked and stopped while an agent holds a tool of it, never one nobody holds or one that never worked", async () => {
  w = await world();
  const eng = await w.agent("engineer");
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'slack', 'official', 'd', 'loaded') on conflict do nothing", [w.ws]);
  const conn = (n: string, status: string, optional: boolean, lastOk: string | null) => w!.q("insert into core.connections (workspace_id, name, module, transport, status, optional, last_ok_at) values ($1, $2, 'slack', '{\"kind\":\"http\"}', $3, $4, $5)", [w!.ws, n, status, optional, lastOk]);
  await conn("slack_extra", "needs_connect", true, "2026-12-09T10:00:00Z");
  // A secret map with no entry may never have been set up: its module reports one that was lost. Its outage is still listed.
  await conn("slack_app", "needs_connect", true, "2026-12-09T10:00:00Z");
  await w.q("update core.connections set transport = $2 where workspace_id = $1 and name = 'slack_app'", [w.ws, JSON.stringify({ kind: "http", auth: { kind: "secret_map" } })]);
  // The short-lived setup token lapsing is expected: no agent holds a tool of it. A required one pages the owner instead, and an extra never connected asks nothing.
  await conn("slack_config", "needs_connect", true, "2026-12-09T09:00:00Z");
  await conn("slack_user", "needs_connect", false, "2026-12-09T09:00:00Z");
  await conn("slack_never", "needs_connect", true, null);
  // A grant left for a tool the connection no longer serves holds nothing either.
  await conn("slack_stale", "needs_connect", true, "2026-12-09T08:00:00Z");
  for (const n of ["slack_extra", "slack_app", "slack_user", "slack_never", "slack_stale"]) await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'post')", [w.ws, eng, n]);
  for (const n of ["slack_extra", "slack_app", "slack_user", "slack_never"]) await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, 'post', 'destructive')", [w.ws, n]);
  const lost = async () => (await w!.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).lost_connections.items;
  expect(await lost()).toEqual([{ connection: "slack_extra", module: "slack", status: "needs_connect", since: new Date("2026-12-09T10:00:00Z"), problem: null, agents: ["engineer"] }]);
  await w.q("update core.connections set status = 'problem', problem = 'Slack did not answer' where workspace_id = $1 and name = 'slack_app'", [w.ws]);
  expect((await lost()).map((r) => r.connection)).toEqual(["slack_app", "slack_extra"]);
  await w.q("update core.connections set status = 'needs_connect', problem = null where workspace_id = $1 and name = 'slack_app'", [w.ws]);
  // It leaves the list once it reads connected again.
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_extra'", [w.ws]);
  expect(await lost()).toEqual([]);
}, 60_000);

test("fleet_status lists an enabled vendor-MCP connection no agent holds, and connectionGrants answers who can use a connection from the grant table", async () => {
  w = await world();
  const eng = await w.agent("engineer");
  const mod = (n: string) => w!.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [w!.ws, n]);
  await mod("clickhouse");
  await mod("grafana");
  await mod("intake");
  const conn = (n: string, m: string, kind: string) => w!.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, $4, 'connected')", [w!.ws, n, m, JSON.stringify({ kind })]);
  await conn("clickhouse", "clickhouse", "mcp");
  await conn("grafana", "grafana", "mcp");
  // A worker connection is the module's own: no agent needs to hold it.
  await conn("intake", "intake", "worker");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'grafana', 'query_prometheus')", [w.ws, eng]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.ungranted_connections.items).toEqual([{ connection: "clickhouse", module: "clickhouse", status: "connected" }]);
  // Once an agent holds a tool of it, it leaves the list and the grant table names the holder.
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'clickhouse', 'run_select_query', 'read')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'clickhouse', 'run_select_query'), ($1, $2, 'clickhouse', 'removed_tool')", [w.ws, eng]);
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).ungranted_connections.items).toEqual([]);
  expect(await w.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse"))).toEqual({
    connection: "clickhouse",
    module: "clickhouse",
    status: "connected",
    agents: [{ key: "engineer", name: expect.any(String), enabled: true, tools: [{ tool: "removed_tool", access: null }, { tool: "run_select_query", access: "read" }] }],
  });
  expect(await w.tx((x) => connectionGrants(x.tx, x.ws, "intake"))).toMatchObject({ agents: [], note: expect.stringContaining("no agent holds") });
  expect(await w.tx((x) => connectionGrants(x.tx, x.ws, "nope"))).toEqual({ unknown: ["clickhouse", "grafana", "intake"] });
}, 60_000);

test("connectionGrants pages a large inventory by agent and tool without omission, and ends only after every row was served", async () => {
  w = await world();
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'clickhouse', 'official', 'd', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'clickhouse', 'clickhouse', '{\"kind\":\"mcp\"}', 'connected')", [w.ws]);
  // One agent holds more tools than one page fits, so its tools must continue on the next page.
  const holder = (await w.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'holder', 'Holder', 'test') returning id", [w.ws]))[0]?.id;
  const many = Array.from({ length: 400 }, (_, i) => `tool_${String(i).padStart(3, "0")}_${"x".repeat(40)}`);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'clickhouse', unnest($3::text[])", [w.ws, holder, many]);
  await w.q("insert into core.tools (workspace_id, connection, tool, access) select $1, 'clickhouse', t, 'read' from unnest($2::text[]) t", [w.ws, many]);
  // Many agents with two tools each: the inventory spans several pages of agents too.
  const keys = Array.from({ length: 80 }, (_, i) => `agent-${String(i).padStart(3, "0")}`);
  await w.q("insert into core.agents (workspace_id, key, name, model) select $1, k, 'Agent', 'test' from unnest($2::text[]) k", [w.ws, keys]);
  await w.q(
    `insert into core.grants (workspace_id, agent_id, connection, tool)
     select $1, a.id, 'clickhouse', t.tool
       from core.agents a
       cross join lateral (values ('read_' || a.key || '_' || repeat('a', 40)), ('write_' || a.key || '_' || repeat('b', 40))) t(tool)
      where a.workspace_id = $1 and a.key = any($2::text[])`,
    [w.ws, keys],
  );
  await w.q(
    `insert into core.tools (workspace_id, connection, tool, access)
     select $1, 'clickhouse', t.tool, t.access
       from core.agents a
       cross join lateral (values ('read_' || a.key || '_' || repeat('a', 40), 'read'), ('write_' || a.key || '_' || repeat('b', 40), 'write')) t(tool, access)
      where a.workspace_id = $1 and a.key = any($2::text[])`,
    [w.ws, keys],
  );
  const got = new Map<string, { tool: string; access: string | null }[]>();
  const firstTools = new Map<string, Set<string>>();
  let after: string | undefined;
  let pages = 0;
  for (;;) {
    const r = await w.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse", after === undefined ? {} : { after }));
    if ("unknown" in r) throw new Error("known connection reported unknown");
    pages++;
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(14_000);
    for (const a of r.agents) {
      const seen = firstTools.get(a.key) ?? new Set<string>();
      seen.add(a.tools[0]?.tool ?? "");
      firstTools.set(a.key, seen);
      got.set(a.key, [...(got.get(a.key) ?? []), ...a.tools]);
    }
    if (!r.next) break;
    expect(r.next).not.toBe(after);
    after = r.next;
    expect(pages).toBeLessThan(10);
  }
  expect(pages).toBeGreaterThan(2);
  expect([...got.keys()].sort()).toEqual([...keys, "holder"].sort());
  for (const key of keys) expect(got.get(key)).toEqual([{ tool: `read_${key}_${"a".repeat(40)}`, access: "read" }, { tool: `write_${key}_${"b".repeat(40)}`, access: "write" }]);
  expect(got.get("holder")).toEqual(many.map((tool) => ({ tool, access: "read" })));
  expect((firstTools.get("holder")?.size ?? 0)).toBeGreaterThan(1);
  // A cursor whose later rows were withdrawn answers empty, not the first page again.
  const p1 = await w.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse"));
  if ("unknown" in p1 || !p1.next) throw new Error("expected a first page with more rows");
  const next = p1.next;
  await w.q("delete from core.grants where workspace_id = $1 and connection = 'clickhouse'", [w.ws]);
  expect(await w.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse", { after: next }))).toEqual({
    connection: "clickhouse",
    module: "clickhouse",
    status: "connected",
    agents: [],
    note: "no more grants past that cursor",
  });
  await expect(w.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse", { after: "not-a-cursor!" }))).rejects.toThrow("bad grants cursor");
}, 60_000);

test("a product-bug link alert from the Steward passes the owner gate only when the fleet cannot file the bug", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const filer = await l.agent("filer");
  const helper = await l.agent("helper");
  const intern = await l.agent("intern");
  await l.q("update core.agents set internal = true where id = $1", [intern]);
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [l.ws]);
  await l.q(
    `insert into core.connections (workspace_id, name, module, transport, status) values
       ($1, 'github', 'conn', '{}', 'connected'), ($1, 'github_report_link', 'conn', '{}', 'connected')`,
    [l.ws],
  );
  await l.tool(steward, "github_report_link", "github_issue_link");
  await l.tool(filer, "github", "github_product_issue", { access: "write" });
  await l.tool(helper, "github_report_link", "github_issue_link");
  await l.tool(helper, "github", "github_product_issue", { access: "write" });
  await l.tool(intern, "github", "github_product_issue", { access: "write" });
  const link = (id: string, extra: Record<string, unknown> = {}) =>
    call(id, "core__notify", { kind: "alert", text: "AidenHQ restarts on boot.", dedupe_key: "product-bug:boot-loop", owner: { class: "product_bug" }, ...extra });
  l.replyAs(
    steward,
    {
      events: calls(
        link("p1"),
        link("p2", { kind: "decision" }),
        link("p3", { actions: ["Open GitHub"] }),
        link("p4", { kind: "info" }),
        call("p5", "core__task_create", { title: "File the product bug", assignee: "owner", owner: { class: "product_bug" } }),
      ),
    },
    { events: answer("Logged.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  const said = texts(l, steward);
  // GitHub is connected and the filer can file it: the report goes to the filer, not the owner.
  expect(said[0]).toContain("not_owner_only");
  expect(said[0]).toContain("filer holds github.github_product_issue");
  // A decision, one-tap answers, an info notice and a task are not the alert the call is for.
  expect(said[1]).toContain("alert_only");
  expect(said[2]).toContain("alert_only");
  expect(said[3]).toContain("alert_only");
  expect(said[4]).toContain("alert_only");
  expect((await l.events("notice.owner")).length).toBe(0);

  const route = (agent: AgentId | undefined) => l!.tx((w) => checkOwnerCall(w.tx, w.ws, { class: "product_bug" }, agent));
  // An agent with both grants files it itself, one without the link grant cannot use the class, and no agent at all is refused.
  expect(await route(helper)).toMatchObject({ kind: "refused", code: "not_owner_only", why: expect.stringContaining("you hold `github_product_issue`") });
  expect(await route(intern)).toMatchObject({ kind: "refused", code: "not_owner_only", why: expect.stringContaining("holding `github_issue_link`") });
  expect(await route(undefined)).toMatchObject({ kind: "refused", code: "not_owner_only" });
  // With GitHub not connected nothing can be filed: the owner may get the link though a filer holds the tool.
  await l.q("update core.connections set status = 'needs_connect' where workspace_id = $1 and name = 'github'", [l.ws]);
  expect(await route(steward)).toBeUndefined();
  // With GitHub connected and only the module's internal identity holding the filing tool, the owner may get the link.
  await l.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'github'", [l.ws]);
  await l.q("update core.agents set enabled = false where id = $1", [filer]);
  await l.q("update core.agents set enabled = false where id = $1", [helper]);
  expect(await route(steward)).toBeUndefined();
}, 30_000);

test("the Steward's product-bug link alert reaches the owner when GitHub isn't connected", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [l.ws]);
  await l.q(
    `insert into core.connections (workspace_id, name, module, transport, status) values
       ($1, 'github', 'conn', '{}', 'needs_connect'), ($1, 'github_report_link', 'conn', '{}', 'connected')`,
    [l.ws],
  );
  await l.tool(steward, "github_report_link", "github_issue_link");
  l.replyAs(
    steward,
    {
      events: calls(
        call("b1", "core__notify", { kind: "alert", text: "AidenHQ restarts on boot: https://github.com/aiden-hq/aidenhq/issues/new", dedupe_key: "product-bug:boot-loop", owner: { class: "product_bug" } }),
      ),
    },
    { events: answer("Sent.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  expect(texts(l, steward)[0]).toContain("queued for the owner");
  const notices = await l.events("notice.owner");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toMatchObject({ kind: "alert", dedupe_key: "product-bug:boot-loop" });
}, 30_000);
