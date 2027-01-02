import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { dueClock } from "../../src/proc/index.ts";
import { startRouter } from "../../src/conversation/index.ts";
import { append, prune } from "../../src/events/index.ts";
import { TaskId, WorkspaceId, type AgentId } from "../../src/kinds/index.ts";
import type { ModuleHost } from "../../src/modhost/index.ts";
import { consumerPorts } from "../../src/runtime/index.ts";
import { sourcesRetention, whyNot } from "../../src/sources/index.ts";
import type { Store, Tx } from "../../src/store/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { assign, close, createTask, dropParked, enqueue, conversationChat, parkSubscriptions, resync, retractRoutineSubscriptions, Selector, startConsumer, startScheduler, syncModuleSubscriptions, syncRoutineSubscription, HandlerBreach, HandlerRetry } from "../../src/work/index.ts";
import type { Executor, ReviewHook, ToolResult } from "../../src/writes/index.ts";
import { matches, parseManifest } from "@aidenhq/core-sdk";
import { world, type Delivered } from "../fixture.ts";
import { hostWorld } from "../modhost-world.ts";
import { routed, until } from "../until.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, message, post, testDecl, type Message } from "../fixtures/source-world.ts";
import { channelChat } from "../chat-fixture.ts";

setDefaultTimeout(30_000);
const CONN = "attesting";
type Subs = Parameters<typeof syncModuleSubscriptions>[3];
const latch = () => Promise.withResolvers<void>();
// The test clock moves wall time; keep monotonic uptime in step for awake time so heartbeat does not read it as a suspend.
const fakeUptime = () => {
  let seconds = process.uptime();
  const mock = spyOn(process, "uptime").mockImplementation(() => seconds);
  return {
    awake(ms: number) {
      seconds += ms / 1000;
    },
    restore: () => mock.mockRestore(),
  };
};
const PUSHED = { connection: "core", resource: "*" as const, kind: ["code.pushed"] };

type Handle = (events: Delivered[], handler?: string, module?: string) => Promise<unknown>;
type WorkerInvoke = ModuleHost["workers"]["invoke"];
// The real routing boundary over a fake host whose workers.invoke a test controls.
const routedSubscribers = (invoke: WorkerInvoke) => {
  const host = {
    registry: { ws: WorkspaceId.parse("00000000-0000-4000-8000-000000000000"), modules: new Map() },
    workers: { invoke },
  } as unknown as ModuleHost; // as: the routing boundary reads only the host's registry and workers.invoke
  const subscribers = consumerPorts({ host, writes: () => undefined, sources: () => [] }).subscribers;
  if (!subscribers) throw new Error("routing returned no module subscribers");
  return subscribers;
};
async function setup(o: { review?: ReviewHook; workMs?: number; otherSource?: boolean; invoke?: WorkerInvoke; ownerVoice?: boolean; closesLabelled?: string[] } = {}) {
  const sent: { tool: string; args: unknown }[] = [];
  const handled: Delivered[][] = [];
  const asked: { module: string; handler: string; dbOnly: boolean; deadlineMs: number }[] = [];
  // `writeMs`: how long each write takes the vendor.
  const ref: { handle: Handle; calls: { as?: string; tools: Record<string, string[]> }; writeMs: number; outcome?: Awaited<ReturnType<Executor["execute"]>> } = { handle: async () => [], calls: { tools: {} }, writeMs: 0 };
  const executor: Executor = {
    execute: async (c) => {
      // sleep: a slow vendor is the behaviour under test.
      if (ref.writeMs) await new Promise((r) => setTimeout(r, ref.writeMs));
      sent.push({ tool: c.tool, args: c.args });
      return ref.outcome ?? { outcome: "delivered", result: { ok: true } };
    },
  };
  const base = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  const w = await world({
    executor,
    ...(o.review ? { review: o.review } : {}),
    sources: {
      loaded: [
        { module: "watcher", connection: CONN, decl: testDecl(), reads: ["history"] },
        ...(o.otherSource ? [{ module: "other", connection: "otherconn", decl: testDecl({ name: "other", views: [], reads: {} }), reads: ["history"] }] : []),
      ],
      calls: base.calls,
      vault: memVault(),
    },
    consumer: {
      subscribers: o.invoke ? routedSubscribers(o.invoke) : { handle: async (m, h, events, o) => (handled.push(events), asked.push({ module: m, handler: h, ...o }), ref.handle(events, h, m)) },
      callsOf: () => ref.calls,
      ...(o.ownerVoice !== undefined ? { ownerVoice: () => o.ownerVoice === true } : {}),
      ...(o.closesLabelled ? { closesLabelled: () => o.closesLabelled ?? [] } : {}),
      ...(o.workMs ? { workMs: o.workMs } : {}),
    },
  });
  const subId = async (module: string, handler: string) => z.string().parse((await w.q("select id from core.subscriptions where module = $1 and handler = $2", [module, handler]))[0]?.id);
  // A module's subscriptions as its load declares them, by id in the order given.
  const subscribe = async (module: string, subs: Subs) => {
    await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, module, subs));
    return Promise.all(subs.map((x) => subId(module, x.handler)));
  };
  // Each call is its own commit; messages given together land in one, so one pass reads them as one batch.
  const send = (...ms: Message[]) => post(w, ...ms);
  const position = async (id: string) => BigInt((await w.q("select position from events.log where source_id = $1", [id]))[0].position);
  const sub = async () => (await subscribe("watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]))[0]!;
  const subRow = async (id: string) => (await w.q("select position, state, tries from core.subscriptions where id = $1", [id]))[0];
  const head = async () => BigInt((await w.q("select position from events.heads"))[0].position);
  // The module's own work: a subscription on its own name, and the events it emitted for itself.
  const ownSub = async () => (await subscribe("watcher", [{ handler: "on_due", filter: { connection: "watcher", resource: "*", kind: ["watcher.due"] } }]))[0]!;
  const emitOwn = (id: string) => w.tx((x) => append(x.tx, x.ws, { source: "watcher", sourceId: `sub:test:${id}`, kind: "watcher.due", actor: { kind: "system" }, body: { id } }));
  const pushed = (sourceId: string, taskId?: TaskId, head = "h1") => w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId, kind: "code.pushed", actor: { kind: "system" }, ...(taskId ? { taskId } : {}), body: { repo: "acme/private", branch: "agent/1/x", head } }));
  const grantRead = (agent: AgentId, connection = CONN) => w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history') on conflict do nothing", [w.ws, agent, connection]);
  // The module's own enabled agent (`calls.as`), which holds the read grant a designated read tool gives.
  const readsAs = async (key: string, module: string, o: { enabled?: boolean; settler?: boolean } = {}) => {
    const agent = await w.agent(key, o.settler ?? false, module);
    await grantRead(agent);
    if (o.enabled === false) await w.q("update core.agents set enabled = false where id = $1", [agent]);
    ref.calls = { as: key, tools: {} };
    return agent;
  };
  // The watcher's writer: its `calls.as` agent granted `tools` on the connection; `ungranted` are declared but never granted.
  const writer = async (tools: string[], o: { ownerOnly?: string[]; ungranted?: string[] } = {}) => {
    const bot = await w.agent("sub-bot", false, "watcher");
    for (const tool of [...tools, ...(o.ungranted ?? [])]) await w.q("insert into core.tools (workspace_id, connection, tool, access, needs_owner) values ($1, $2, $3, 'write', $4)", [w.ws, CONN, tool, o.ownerOnly?.includes(tool) ?? false]);
    for (const tool of tools) await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4)", [w.ws, bot, CONN, tool]);
    ref.calls = { as: "sub-bot", tools: { [CONN]: [...tools, ...(o.ungranted ?? [])] } };
  };
  const poison = () => w.q("select source_id, why from core.dispositions where outcome = 'poison' and resolved_at is null order by at");
  const refused = async () => (await w.q("select why from core.dispositions where outcome = 'refused' order by at")).map((r) => String(r.why));
  const status = async (t: string) => (await w.q("select status from core.tasks where id = $1", [t]))[0]?.status;
  return { w, sent, handled, asked, ref, send, position, subId, subscribe, sub, subRow, head, ownSub, emitOwn, pushed, grantRead, readsAs, writer, poison, refused, status };
}
type S = Awaited<ReturnType<typeof setup>>;
async function run(fn: (s: S) => Promise<void>, o: Parameters<typeof setup>[0] = {}) {
  const s = await setup(o);
  try {
    await fn(s);
  } finally {
    await s.w.close();
  }
}
const idOf = (e: Delivered) => z.object({ id: z.string() }).parse(e.body).id;
const ids = (events: Delivered[]) => events.map((e) => z.object({ id: z.string() }).parse(e.body).id);
const text = (e: Delivered) => z.object({ text: z.string() }).parse(e.body).text;
const inputsOf = (s: S, task: TaskId) => s.w.q("select key, authority, body, tools from core.inputs where task_id = $1 and key is not null and key not like 'missed:%' order by revision", [task]);
const taskBy = async (s: S, title: string) => TaskId.parse((await s.w.q("select id from core.tasks where title = $1", [title]))[0]?.id);
const marker = (s: S, marker: string, task: TaskId) => s.w.q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3)", [s.w.ws, marker, task]);
// Passes until the subscription has read up to the log's head.
const drained = async (s: S, ...subs: string[]) => {
  for (const sub of subs) {
    let caught = false;
    for (let i = 0; i < 20 && !caught; i++) {
      await s.w.core.pass();
      caught = BigInt((await s.subRow(sub)).position) >= (await s.head());
    }
    if (!caught) throw new Error("the subscription never caught up");
  }
};

// Messages the subscription reads as one batch: held until the router has passed them all, since the router may stop between any two.
const sendBatch = async (s: S, sub: string, ...ms: Message[]) => {
  await s.w.q("update core.subscriptions set state = 'behind' where id = $1", [sub]);
  // A delivery that listed the subscription before the hold ends first.
  await s.w.core.pass();
  await s.send(...ms);
  await routed(s.w);
  await s.w.q("update core.subscriptions set state = 'active' where id = $1", [sub]);
};

// Work effects: what a handler's returned effects do to tasks, and to whom a task's events are delivered.

test("a create_task under a filing key with dedupe_closed files one task per key, ever", () =>
  run(async (s) => {
    await s.w.agent("worker");
    const sub = await s.sub();
    const files = (n: string) => (s.ref.handle = async (events) => events.map((e) => ({ kind: "create_task", position: e.position, agent: "worker", title: `Fix ${n}`, key: `finding:${n}`, dedupe_closed: true })));
    files("f1");
    await s.send({ id: "o1" });
    await drained(s, sub);
    const filed = () => s.w.q("select t.id, t.status from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'finding:f1'");
    expect(await filed()).toHaveLength(1);
    // A second event asking again files nothing, even once the first task is done.
    await s.w.q("update core.tasks set status = 'done' where id = $1", [(await filed())[0]?.id]);
    await s.send({ id: "o2" });
    await drained(s, sub);
    expect(await filed()).toEqual([{ id: expect.any(String), status: "done" }]);
    // An agent's own task carrying the same string as a plain marker does not count: only a filing does.
    await s.w.q("update core.tasks set status = 'open' where id = $1", [(await filed())[0]?.id]);
    files("f2");
    await marker(s, "finding:f2", await s.w.task(await s.w.agent("other"), { title: "an agent's note" }));
    await s.send({ id: "o3" });
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.task_markers where marker = 'finding:f2'")).toHaveLength(2);
  }));

test("a reconciling filing updates the same open task and its evidence, leaving closed tasks unchanged", () =>
  run(async (s) => {
    await s.w.agent("worker");
    const sub = await s.sub();
    const file = (body: string, priority: "low" | "medium" | "high", due: string, reconcile: boolean) => {
      s.ref.handle = async (events) =>
        events.map((e) => ({
          kind: "create_task" as const,
          position: e.position,
          agent: "worker",
          title: "Fix f1",
          body,
          key: "finding:f1",
          dedupe_closed: true as const,
          ...(reconcile ? { reconcile: true as const } : {}),
          priority,
          evidence: { due },
        }));
    };
    const task = async () =>
      (await s.w.q(
        `select t.id, t.body, t.priority, t.status, m.evidence
           from core.task_markers m join core.tasks t on t.id = m.task_id
          where m.marker = 'finding:f1'`,
      ))[0];
    file("Deadline: Friday", "high", "2026-12-11", false);
    await s.send({ id: "r1" });
    await drained(s, sub);
    const before = await task();
    expect(before).toMatchObject({ body: "Deadline: Friday", priority: "high", evidence: { due: "2026-12-11" } });
    // Without the opt-in, a repeated filing still keeps the existing task untouched.
    file("Deadline: Monday", "low", "2026-12-14", false);
    await s.send({ id: "r2" });
    await drained(s, sub);
    expect(await task()).toEqual(before);
    file("Deadline: Monday", "medium", "2026-12-14", true);
    await s.send({ id: "r3" });
    await drained(s, sub);
    const after = await task();
    expect(after).toMatchObject({ id: before?.id, body: "Deadline: Monday", priority: "medium", status: "open", evidence: { due: "2026-12-14" } });
    expect(await s.w.q("select 1 from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker = 'finding:f1'")).toHaveLength(1);
    expect(await s.w.q("select 1 from events.log where kind = 'task.filed' and task_id = $1", [before?.id])).toHaveLength(1);
    // A closed task stays as filed.
    await s.w.q("update core.tasks set status = 'done' where id = $1", [before?.id]);
    file("Deadline: Tuesday", "high", "2026-12-15", true);
    await s.send({ id: "r4" });
    await drained(s, sub);
    expect(await task()).toMatchObject({ body: "Deadline: Monday", priority: "medium", status: "done", evidence: { due: "2026-12-14" } });
    expect(await s.w.q("select 1 from events.log where kind = 'task.filed' and task_id = $1", [before?.id])).toHaveLength(1);
  }));

test("comment_marked words each open task carrying the marker, and no one when none is open", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const open = await s.w.task(agent, { title: "watching the fix" });
    const closed = await s.w.task(agent, { title: "an old one" });
    for (const t of [open, closed]) await marker(s, "issue:a#7", t);
    await s.w.q("update core.tasks set status = 'done' where id = $1", [closed]);
    // A task carrying both markers is worded once.
    await marker(s, "other:a#7", open);
    const sub = await s.sub();
    s.ref.handle = async (events) => events.flatMap((e) => [{ kind: "comment_marked", position: e.position, markers: ["issue:a#7", "other:a#7"], body: "a PR is open" }, { kind: "comment_marked", position: e.position, markers: ["issue:a#8"], body: "nobody has it" }]);
    await s.send({ id: "m1" });
    await drained(s, sub);
    expect((await s.w.q("select task_id from core.comments where body = 'a PR is open'")).map((r) => r.task_id)).toEqual([open]);
    expect(await s.w.q("select 1 from core.comments where body = 'nobody has it'")).toEqual([]);
  }));

test("close_marked ends the open tasks this module's subscriber filed with the marker, with a notice that wakes no one, and leaves anyone else's", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const sub = await s.sub();
    s.ref.handle = async (events) => events.flatMap((e) => ["Fix PR 9", "Send the PR 9 note"].map((title) => ({ kind: "create_task", position: e.position, agent: "worker", title, markers: ["fix:a#9"] })));
    await s.send({ id: "c1" });
    await drained(s, sub);
    const filed = await taskBy(s, "Fix PR 9");
    // A send whose delivery is unknown waits on the owner: that task is the owner's to resolve, not the module's to end.
    const sending = await taskBy(s, "Send the PR 9 note");
    await s.w.q(`update core.tasks set status = 'waiting_owner', waiting_on = '{"kind": "delivery"}' where id = $1`, [sending]);
    // An agent's own task may carry the same marker: it is not the module's to end.
    const own = await s.w.task(agent, { title: "mine" });
    await marker(s, "fix:a#9", own);
    // A system task the module only enqueued work on (its first subscriber input is the module's) is not the module's either.
    const enqueued = await s.w.task(agent, { title: "an app's conversation" });
    await s.w.q(`update core.tasks set created_by = '{"kind": "system"}' where id = $1`, [enqueued]);
    await marker(s, "fix:a#9", enqueued);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "enqueue", position: e.position, agent: "worker", task: enqueued, body: { look: true } }));
    await s.send({ id: "c1b" });
    await drained(s, sub);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "close_marked", position: e.position, markers: ["fix:a#9"], body: "PR 9 merged: nothing is left to fix." }));
    await s.send({ id: "c2" });
    await drained(s, sub);
    expect([await s.status(filed), await s.status(own), await s.status(sending), await s.status(enqueued)]).toEqual(["cancelled", "open", "waiting_owner", "open"]);
    expect(await s.w.q("select kind, body from core.comments where task_id = $1", [filed])).toEqual([{ kind: "notice", body: "PR 9 merged: nothing is left to fix." }]);
    expect(await s.w.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [filed])).toEqual([]);
    // A redelivery, or a second close of the same marker, changes nothing.
    await s.send({ id: "c3" });
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [filed])).toHaveLength(1);
  }));

test("close_marked with unarmed_item closes only while that item is still the task's newest and unarmed", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    // The created task's first run does nothing; the holding body replaces it between settled runs.
    s.w.bodies.set(agent, async () => ({}));
    const sub = await s.sub();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "create_task", position: e.position, agent: "worker", title: "Fix PR 9", markers: ["fix:a#9"] }));
    await s.send({ id: "g1" });
    await drained(s, sub);
    const t = await taskBy(s, "Fix PR 9");
    await s.w.settled(t);
    const newest = async () => z.string().parse((await s.w.q("select id from core.work_items where task_id = $1 order by ended_at desc nulls first, id desc limit 1", [t]))[0]?.id);
    const first = await newest();
    const reported = (item: string) => until("the episode is reported", async () => (await s.w.q("select 1 from core.effects where effect_key = $1", [`failed:${item}`])).length > 0 || (await s.w.core.pass(), false));
    await reported(first);
    const closeWith = async (id: string, item: string) => {
      s.ref.handle = async (events) => events.map((e) => ({ kind: "close_marked", position: e.position, markers: ["fix:a#9"], body: "closing", unarmed_item: item }));
      await s.send({ id });
      await drained(s, sub);
    };
    // New input starts the next item's run before the module reads anything: the stale report closes nothing.
    const hold = Promise.withResolvers<void>();
    s.w.bodies.set(agent, async () => (await hold.promise, {}));
    try {
      await s.w.tx((x) => enqueue(x, { agent, task: t, key: "more", input: { sender: { kind: "system" }, authority: "owner", body: { more: true } } }));
      await until("the next run started", async () => (await s.w.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [t])).length > 0 || (await s.w.core.pass(), false));
      await closeWith("g2", first);
      expect(await s.status(t)).toBe("open");
      expect(await s.w.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [t])).toHaveLength(1);
      expect(await s.w.q("select 1 from core.comments where task_id = $1 and body = 'closing'", [t])).toEqual([]);
    } finally {
      hold.resolve();
    }
    await s.w.settled(t);
    // The newest item, once reported and with nothing armed, closes it.
    const second = await newest();
    expect(second).not.toBe(first);
    await reported(second);
    await closeWith("g3", first);
    expect(await s.status(t)).toBe("open");
    await closeWith("g4", second);
    expect(await s.status(t)).toBe("cancelled");
  }));

test("a module subscribed to attempt.started hears each run start with its task", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const [sub] = await s.subscribe("watcher", [{ handler: "on_task", filter: { connection: "core", resource: "*", kind: ["attempt.started"] } }]);
    const t = await s.w.task(agent, { title: "run me" });
    await until("the run started", async () => (await s.w.q("select 1 from events.log where kind = 'attempt.started' and task_id = $1", [t])).length > 0 || (await s.w.core.pass(), false));
    await drained(s, sub!);
    expect(s.handled.flat().filter((e) => e.kind === "attempt.started").map((e) => e.taskId)).toContain(t);
  }));

// Ship files its fix tasks from the watcher's source, read through its own enabled agent; `on_push` hears code.pushed.
const shipFiles = async (s: S, agent = "worker") => {
  await s.readsAs("ship-reader", "ship", { settler: true });
  const seen: { handler: string; events: Delivered[] }[] = [];
  s.ref.handle = async (events, handler) => {
    if (handler === "file") return events.map((e) => ({ kind: "create_task", position: e.position, agent, title: "ship's fix", key: `fix:${e.position}` }));
    seen.push({ handler: handler ?? "", events });
    return [];
  };
  const [file, push] = await s.subscribe("ship", [
    { handler: "file", filter: { connection: CONN, resource: "*" } },
    { handler: "on_push", filter: PUSHED },
  ]);
  return { file: file!, push: push!, seen };
};
const filedBy = async (s: S, task: TaskId) => (await s.w.q("select filed_by from core.tasks where id = $1", [task]))[0]?.filed_by;
// Every task's stamped filer equals what the migration derives for tasks filed before the column, from the effect that inserted each.
const backfillAgrees = async (s: S) => {
  const stamped = await s.w.q("select id, filed_by from core.tasks order by id");
  const ids = stamped.map((r) => r.id);
  const migration = readFileSync(new URL("../fixtures/squashed-migrations/202612111854_task_filed_by.sql", import.meta.url), "utf8");
  // The task table lock first, as the restore does: a kernel pass locks a task then its digest, the opposite order to a bulk
  // update's walk, and NOWAIT never waits while holding a lock.
  const backfill = async (): Promise<boolean> => {
    const c = await s.w.db.owner.pool.connect();
    try {
      await c.query("begin");
      await c.query("lock table core.tasks in access exclusive mode nowait");
      await c.query("update core.tasks set filed_by = null where id = any($1)", [ids]);
      await c.query(migration);
      await c.query("commit");
      return true;
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      if (err instanceof Error && "code" in err && err.code === "55P03") return false;
      throw err;
    } finally {
      c.release();
    }
  };
  await until("the backfill's task table lock", async () => (await backfill()) || undefined, 30_000);
  expect(await s.w.q("select id, filed_by from core.tasks where id = any($1) order by id", [ids])).toEqual(stamped);
};
test("a code.pushed receipt reaches only the module whose own subscriber filed the task it names", () =>
  run(async (s) => {
    await s.w.agent("worker");
    const ship = await shipFiles(s);
    const [otherPush] = await s.subscribe("other", [{ handler: "on_push", filter: PUSHED }]);
    await s.send({ id: "m1" });
    await drained(s, ship.file);
    const fix = await taskBy(s, "ship's fix");
    // Ship's own fix task pushed: its receipt is Ship's, and another module's subscription naming the kind never sees it.
    await s.pushed("ship-push", fix);
    await drained(s, ship.push, otherPush!);
    expect(ship.seen.map((x) => [x.handler, x.events.map((e) => [e.kind, e.taskId])])).toEqual([["on_push", [["code.pushed", fix]]]]);
  }));

test("a taskless or unfiled-task code.pushed reaches no module subscription", () =>
  run(async (s) => {
    const worker = await s.w.agent("worker");
    const [sub] = await s.subscribe("ship", [{ handler: "on_push", filter: PUSHED }]);
    const seen: Delivered[] = [];
    s.ref.handle = async (events) => (seen.push(...events), []);
    const unfiled = await s.w.task(worker, { title: "the owner's work" });
    await s.pushed("taskless");
    await s.pushed("unfiled-task", unfiled, "h2");
    await drained(s, sub!);
    expect(seen).toEqual([]);
  }));

test("a filing that only deduplicated onto another module's task grants its module no ownership", () =>
  run(async (s) => {
    await s.w.agent("worker");
    const ship = await shipFiles(s);
    const shipHandle = s.ref.handle;
    // The exploit: on Ship's task.created, attach an evidence filing to its task, then file a create_task under that same
    // key. createTask finds the task the evidence names and records the deduplicated effect against it.
    s.ref.handle = async (events, handler, module) => {
      if (handler !== "intrude") return shipHandle(events, handler, module);
      return events.flatMap((e) => {
        const filing = z.object({ filings: z.array(z.object({ key: z.string() })) }).safeParse(e.body).data?.filings[0];
        return filing
          ? [
              { kind: "create_task", position: e.position, agent: "worker", title: "borrowed evidence", key: "evidence:1", attach: filing.key },
              { kind: "create_task", position: e.position, agent: "worker", title: "borrowed filing", key: "evidence:1" },
            ]
          : [];
      });
    };
    const [intrude, otherPush] = await s.subscribe("other", [
      { handler: "intrude", filter: { connection: "core", resource: "*", kind: ["task.created"] } },
      { handler: "on_push", filter: PUSHED },
    ]);
    await s.send({ id: "m1" });
    await drained(s, ship.file, intrude!);
    const fix = await taskBy(s, "ship's fix");
    // The deduplicated filing's effect names the other module's subscription, but it did not create the task: it grants no
    // ownership, so neither the push receipt nor a close_marked reaches the module that only attached evidence.
    expect(await filedBy(s, fix)).toBe("ship");
    await backfillAgrees(s);
    await s.pushed("ship-push", fix);
    await drained(s, ship.push, otherPush!);
    expect(ship.seen.map((x) => [x.handler, x.events.map((e) => e.taskId)])).toEqual([["on_push", [fix]]]);
  }));

test("a push receipt reaches a module whose filing was parked on an empty team route", () =>
  run(async (s) => {
    await s.w.agent("engineer", false, "engineering");
    const settings = createSettings(s.w.core.store, NO_MODULES);
    const subject = { kind: "setting" as const, key: "teams" };
    const [cur] = await settings.read(s.w.ws, [subject]);
    await settings.save(s.w.ws, {
      changes: [{ subject, value: { engineering: { template: "engineering.engineer", defaults: { max_parallel: 1 }, members: { kenji: { name: "Kenji" } } } }, base: cur?.rev ?? 0 }],
      by: { kind: "system" },
      authority: "owner",
      via: "import",
    });
    await s.w.q("update core.agents set enabled = false where key = 'kenji'");
    const ship = await shipFiles(s, "engineer");
    await s.send({ id: "m1" });
    await drained(s, ship.file);
    const fix = await taskBy(s, "ship's fix");
    // Every member is disabled: the task stays on the address, so its subscriber input was never enqueued.
    expect(await s.w.q("select 1 from core.inputs where task_id = $1", [fix])).toHaveLength(0);
    await s.pushed("ship-push", fix);
    await drained(s, ship.push);
    expect(ship.seen.flatMap((x) => x.events.map((e) => e.taskId))).toEqual([fix]);
    expect(await filedBy(s, fix)).toBe("ship");
    await backfillAgrees(s);
  }));

test("a module's subscriber filing stamps the module on the task it inserts, and on no task it only touched", () =>
  run(async (s) => {
    const worker = await s.w.agent("worker");
    const ship = await shipFiles(s);
    await s.send({ id: "m1" });
    await drained(s, ship.file);
    const fix = await taskBy(s, "ship's fix");
    // A keyless filing for the owner: no filing row and no input, only the effect that inserted it.
    s.ref.handle = async (events, handler) => (handler === "file" ? events.map((e) => ({ kind: "create_task", position: e.position, owner: true, title: "for the owner" })) : []);
    await s.send({ id: "m2" });
    await drained(s, ship.file);
    const forOwner = await taskBy(s, "for the owner");
    // A system task the module only enqueued on, and the owner's, are no module's.
    const enqueued = await s.w.task(worker, { title: "an app's conversation", by: { kind: "system" } });
    s.ref.handle = async (events, handler) => (handler === "file" ? events.map((e) => ({ kind: "enqueue", position: e.position, agent: "worker", task: enqueued, body: { look: true } })) : []);
    await s.send({ id: "m3" });
    await drained(s, ship.file);
    expect(await s.w.q("select 1 from core.inputs where task_id = $1 and body->>'module' = 'ship'", [enqueued])).toHaveLength(1);
    const owners = await s.w.task(worker, { title: "the owner's" });
    expect([await filedBy(s, fix), await filedBy(s, forOwner), await filedBy(s, enqueued), await filedBy(s, owners)]).toEqual(["ship", "ship", null, null]);
    await backfillAgrees(s);
  }));

test("a task naming a GitHub issue carries its issue marker, found by a module's comment_marked", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const byUrl = await s.w.task(agent, { title: "Fix https://github.com/Acme/Api/issues/12 now" });
    const byRef = await s.w.task(agent, { title: "Fix it", body: "see acme/api#12 and not-a-repo#5" });
    const other = await s.w.task(agent, { title: "Unrelated acme/api#13 and https://notgithub.com/acme/api/issues/14" });
    expect(await s.w.q("select 1 from core.task_markers where marker = 'issue:acme/api#14'")).toEqual([]);
    expect((await s.w.q("select task_id from core.task_markers where marker = 'issue:acme/api#12' order by task_id")).map((r) => r.task_id).sort()).toEqual([byUrl, byRef].sort());
    expect(await s.w.q("select 1 from core.task_markers where marker like 'issue:not-a-repo%'")).toEqual([]);
    expect(await s.w.q("select 1 from core.task_markers where marker = 'issue:acme/api#13' and task_id = $1", [other])).toHaveLength(1);
  }));

test("module effects commit with the checkpoint", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const task = await s.w.task(agent);
    const sub = await s.sub();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "enqueue", position: e.position, agent: "worker", task, body: { seen: e.position } }));
    await drained(s, sub);
    // The checkpoint's transaction fails once while applying the handler's effects: nothing of it lands, the re-run applies it once.
    await s.w.db.owner.tx(async (tx) => {
      // A sequence moves outside the transaction, so the failure happens exactly once.
      await tx.query("create sequence public.fail_seq; grant usage on sequence public.fail_seq to aidenhq_app");
      await tx.query(`create function public.fail_once() returns trigger language plpgsql as $$ begin
        if nextval('public.fail_seq') = 1 then raise exception 'crash before commit'; end if;
        return new; end $$`);
      await tx.query("create trigger fail_once before insert on core.inputs for each row when (new.key like 'sub:%') execute function public.fail_once()");
    });
    await s.send({ id: "a1" });
    await s.send({ id: "a2" });
    await drained(s, sub);
    expect(s.handled.length).toBeGreaterThanOrEqual(2);
    // One input per event, whatever batches the two passes made.
    expect((await inputsOf(s, task)).map((i) => String(i.key).split(":").slice(0, 3).join(":"))).toEqual([`sub:${sub}:${await s.position("a1")}`, `sub:${sub}:${await s.position("a2")}`]);
    expect(BigInt((await s.w.db.owner.pool.query("select last_value from public.fail_seq")).rows[0].last_value)).toBeGreaterThan(1n);
  }));

// Calls: a module's work pass (its own `.due`) files the calls it returns, each with the authority of the source events it names.

test("a subscriber's call is authorized like an agent's", () =>
  run(async (s) => {
    await s.writer(["post", "ownerpost"], { ownerOnly: ["ownerpost"], ungranted: ["nogrant"] });
    const [chat, own] = (await s.subscribe("watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }, { handler: "on_due", filter: { connection: "watcher", resource: "*", kind: ["watcher.due"] } }])) as [string, string];
    await s.send({ id: "o1", owner: true });
    await s.send({ id: "x1", owner: false });
    await drained(s, chat);
    const [o1, x1] = [String(await s.position("o1")), String(await s.position("x1"))];
    const call = (e: Delivered, tool: string, of: string, args: object = {}) => ({ kind: "call", position: e.position, connection: CONN, tool, args, of: [of] });
    s.ref.handle = async (events, handler) => (handler === "on_due" ? events.flatMap((e) => [call(e, "post", o1, { n: 1 }), call(e, "ownerpost", o1, { n: 2 }), call(e, "nogrant", o1), call(e, "ownerpost", x1, { n: 3 })]) : []);
    await s.emitOwn("d1");
    await drained(s, own);
    expect(s.sent.map((x) => x.tool)).toEqual(["post", "ownerpost"]);
    expect(await s.refused()).toEqual([expect.stringContaining("nogrant refused (not_granted)"), expect.stringContaining("ownerpost refused")]);
    // `of` rides with each call to the module's own write and its authorization, which takes the request policy of those events.
    expect((await s.w.q("select origin->'of' as of from core.writes where origin->>'kind' = 'module' order by created_at")).map((r) => r.of)).toEqual([[o1], [o1]]);
    // A re-run batch files nothing new: each call keeps its effect key.
    await s.w.q("update core.subscriptions set position = 0 where id = $1", [own]);
    await drained(s, own);
    expect(s.sent).toHaveLength(2);
    // A call bound to a position outside its batch, or a tool outside `calls`, refuses the batch.
    s.ref.handle = async (events) => events.map((e) => ({ ...call(e, "post", o1), position: String(BigInt(e.position) + 100n) }));
    await s.emitOwn("d2");
    await drained(s, own);
    s.ref.handle = async (events) => events.map((e) => call(e, "elsewhere", o1));
    await s.emitOwn("d3");
    await drained(s, own);
    expect((await s.poison()).map((p) => [p.source_id, String(p.why).includes(p.source_id === "sub:test:d2" ? "not in its batch" : "not in module watcher's calls")])).toEqual([["sub:test:d2", true], ["sub:test:d3", true]]);
    expect(s.sent).toHaveLength(2);
  }));

test("a call an event delivery returns refuses the batch: calls are made from the module's work pass", () =>
  run(async (s) => {
    await s.writer(["post"]);
    const sub = await s.sub();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: {} }));
    await s.send({ id: "o1", owner: true });
    await drained(s, sub);
    expect(s.sent).toEqual([]);
    expect((await s.poison()).map((p) => [p.source_id, String(p.why).includes("db_only")])).toEqual([["o1", true]]);
  }));

test("a call that names a ref comes back to its module as one call.outcome receipt", () =>
  run(async (s) => {
    await s.writer(["post"], { ungranted: ["nogrant"] });
    const sub = await s.ownSub();
    s.ref.handle = async (events) =>
      events.flatMap((e) => [
        { kind: "call", position: e.position, connection: CONN, tool: "post", args: {}, ref: "run-1" },
        { kind: "call", position: e.position, connection: CONN, tool: "nogrant", args: {}, ref: "run-2" },
        { kind: "call", position: e.position, connection: CONN, tool: "post", args: { n: 2 } },
      ]);
    await s.emitOwn("d1");
    await drained(s, sub);
    const receipts = async () => (await s.w.q("select source, body from events.log where kind = 'call.outcome' order by position")).map((r) => ({ source: r.source, ...r.body }));
    expect(await receipts()).toEqual([
      { source: "watcher", position: expect.any(String), ref: "run-1", connection: CONN, tool: "post", outcome: "delivered" },
      { source: "watcher", position: expect.any(String), ref: "run-2", connection: CONN, tool: "nogrant", outcome: "refused", code: "not_granted", why: expect.any(String) },
    ]);
    // A re-run batch adds no second receipt.
    await s.w.q("update core.subscriptions set position = 0 where id = $1", [sub]);
    await drained(s, sub);
    expect(await receipts()).toHaveLength(2);
  }));

test("an unknown named call keeps its refused disposition unless its module retries it", () =>
  run(async (s) => {
    await s.writer(["post"]);
    const sub = await s.ownSub();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: {}, ref: "run-1" }));
    // The watcher does not retry an unknown outcome: the lost call stays a refused effect for operators to see.
    s.ref.outcome = { outcome: "unknown", why: "the answer was lost" };
    await s.emitOwn("d1");
    await drained(s, sub);
    expect(await s.refused()).toEqual([`watcher.on_due: ${CONN} post delivery unknown`]);
    // Its module still hears how its call ended, as a `call.outcome` receipt.
    const outcomes = (await s.w.q("select body from events.log where kind = 'call.outcome'")).map((r) => r.body);
    expect(outcomes).toEqual([expect.objectContaining({ ref: "run-1", connection: CONN, tool: "post", outcome: "unknown" })]);
  }));

test("a named call still being sent holds its batch with no try counted, and its outcome comes once the write settles", () =>
  run(async (s) => {
    await s.writer(["post"]);
    const sub = await s.ownSub();
    // Every event's call is the same post, so a claim copied from the first write is the one the second event renders.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: { id: "x" }, ref: "post:r1" }));
    await s.emitOwn("d1");
    await drained(s, sub);
    // A second event whose call another process claimed a moment ago (a crash between sending and saving): its write row is
    // `sending` under the effect key this delivery will use.
    await s.emitOwn("d2");
    const at = await s.position("sub:test:d2");
    const key = createHash("sha256").update(`module:watcher:sub:${sub}:${at}:0`).digest("hex");
    await s.w.q(
      `insert into core.writes (id, workspace_id, origin, connection, tool, account, args, rendered, digest, effect_key, authority, state, signed)
       select gen_random_uuid(), workspace_id, origin, connection, tool, account, args, rendered, digest, $1, authority, 'sending', signed from core.writes where tool = 'post' limit 1`,
      [key],
    );
    await s.w.core.pass();
    await s.w.core.pass();
    const row = await s.subRow(sub);
    expect(Number(row?.tries)).toBe(0);
    expect(BigInt(row?.position)).toBeLessThan(at);
    const outcomes = async () => (await s.w.q("select body->>'outcome' as o from events.log where kind = 'call.outcome' order by position")).map((r) => r.o);
    expect(await outcomes()).toEqual(["delivered"]);
    // The write settles (its sender saved GitHub's answer): the next pass hears it, once.
    await s.w.q("update core.writes set state = 'delivered' where effect_key = $1", [key]);
    await drained(s, sub);
    expect(await outcomes()).toEqual(["delivered", "delivered"]);
    expect(s.sent).toHaveLength(1);
  }));

// The delivery pipeline: batches, failures, pages, lanes and incidents.

test("poison event is isolated and skipped visibly", () =>
  run(async (s) => {
    const sub = await s.sub();
    const ok = new Set<string>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("e5")) throw new Error("cannot parse e5");
      for (const id of ids(events)) ok.add(id);
      return [];
    };
    for (let i = 1; i <= 10; i++) await s.send({ id: `e${i}` });
    await drained(s, sub);
    expect([...ok].sort()).toEqual(["e1", "e10", "e2", "e3", "e4", "e6", "e7", "e8", "e9"]);
    expect((await s.poison()).map((p) => p.source_id)).toEqual(["e5"]);
    expect(BigInt((await s.subRow(sub)).position)).toBeGreaterThanOrEqual(await s.position("e10"));
  }));

test("a batch that fails only as a whole is worked through one event at a time, past rows it doesn't select, with no second failure", () =>
  run(async (s) => {
    const sub = await s.sub();
    let failures = 0;
    const seen: string[] = [];
    // Too much together (a handler past its deadline), fine alone.
    s.ref.handle = async (events) => {
      if (events.length > 1) {
        failures++;
        throw new Error("the call ended");
      }
      seen.push(...ids(events));
      return [];
    };
    // Its events between rows of another connection, which the subscription never selects.
    await sendBatch(s, sub, ...Array.from({ length: 8 }, (_, i) => [{ id: `e${i}` }, { id: `x${i}`, connection: "other" }]).flat());
    for (let i = 0; i < 40 && BigInt((await s.subRow(sub)).position) < (await s.head()); i++) await s.w.core.pass();
    expect(seen).toEqual(Array.from({ length: 8 }, (_, i) => `e${i}`));
    expect(failures).toBe(1);
    expect(await s.poison()).toHaveLength(0);
    // Once past the failed rows, batches are whole again.
    await sendBatch(s, sub, { id: "f1" }, { id: "f2" });
    await s.w.core.pass();
    expect(failures).toBe(2);
  }));

test("a subscription for a rare kind catches up over many pages of other events in one pass", () =>
  run(async (s) => {
    const [sub] = await s.subscribe("watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*", kind: ["rare"] } }]);
    const start = BigInt((await s.subRow(sub!)).position);
    // 1,000 events of another kind, one rare event every 100: twenty log pages, one page of matches.
    await s.send(...Array.from({ length: 1000 }, (_, i) => ({ id: `m${i}`, kind: i % 100 === 99 ? "rare" : "message" })));
    // The router catches up in bounded passes; then the subscription starts at the beginning of that span for one kick.
    await drained(s, sub!);
    await s.w.q("update core.subscriptions set position = $2 where id = $1", [sub, start.toString()]);
    s.handled.length = 0;
    await s.w.core.pass();
    expect(BigInt((await s.subRow(sub!)).position)).toBe(await s.head());
    expect(s.handled.flatMap(ids)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i * 100 + 99}`));
    // One page of matching rows, not a hundred pages of the log.
    expect(s.handled).toHaveLength(1);
  }));

test("a subscription behind by many pages drains them on one kick", () =>
  run(async (s) => {
    const sub = await s.sub();
    const start = BigInt((await s.subRow(sub)).position);
    await s.send(...Array.from({ length: 120 }, (_, i) => ({ id: `b${i}` })));
    await drained(s, sub);
    await s.w.q("update core.subscriptions set position = $2 where id = $1", [sub, start.toString()]);
    s.handled.length = 0;
    await s.w.core.pass();
    expect(BigInt((await s.subRow(sub)).position)).toBe(await s.head());
    expect(s.handled.map((b) => b.length)).toEqual([50, 50, 20]);
  }));

const incidentOf = (s: S, module: string) =>
  s.w.q("select t.id, t.body from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1 and t.status = 'open'", [`incident:core:consumer|module:${module}`]);

test("a module's work pass held in its handler never delays another module's delivery", () =>
  run(async (s) => {
    await s.sub();
    await s.subscribe("slow", [{ handler: "on_due", filter: { connection: "slow", resource: "*" } }]);
    const held = Promise.withResolvers<void>();
    const fast: string[] = [];
    s.ref.handle = async (events, _h, module) => {
      if (module === "slow") await held.promise;
      else fast.push(...ids(events));
      return [];
    };
    await s.w.tx((x) => append(x.tx, x.ws, { source: "slow", sourceId: "sub:test:s1", kind: "slow.due", actor: { kind: "system" }, body: { id: "s1" } }));
    await s.send({ id: "a1" });
    const draining = s.w.core.pass();
    await until("the slow module's work pass", async () => s.asked.some((a) => a.module === "slow"));
    await until("the other module's first batch", async () => fast.includes("a1"));
    // The slow module is still inside its handler; a new event still reaches the other module.
    await s.send({ id: "a2" });
    await until("the other module's second batch", async () => fast.includes("a2"));
    expect(s.asked.filter((a) => a.module === "slow")).toEqual([{ module: "slow", handler: "on_due", dbOnly: false, deadlineMs: 30_000 }]);
    held.resolve();
    await draining;
  }));

test("a page mixing the module's own work with other events is delivered one kind at a time, in order", () =>
  run(async (s) => {
    const [sub] = await s.subscribe("watcher", [{ handler: "on_own", filter: { connection: "watcher", resource: "*" } }]);
    // One commit, so the consumer reads one mixed page.
    await s.w.tx(async (x) => {
      await append(x.tx, x.ws, message({ id: "c1", connection: "watcher" }));
      await append(x.tx, x.ws, { source: "watcher", sourceId: "sub:test:d1", kind: "watcher.due", actor: { kind: "system" }, body: { id: "d1" } });
      await append(x.tx, x.ws, message({ id: "c2", connection: "watcher" }));
    });
    await drained(s, sub!);
    expect(s.handled.map(ids)).toEqual([["c1"], ["d1"], ["c2"]]);
    expect(s.asked.map((a) => [a.dbOnly, a.deadlineMs])).toEqual([
      [true, 5_000],
      [false, 30_000],
      [true, 5_000],
    ]);
  }));

test("a first timeout overrun that retries in budget opens no incident; a second opens one, not duplicated while open", () =>
  run(async (s) => {
    const sub = await s.sub();
    let broke = 0;
    // Each of these overruns once, on whichever delivery carries it.
    const slow = new Set(["t1", "t4", "t6"]);
    s.ref.handle = async (events) => {
      if (ids(events).some((id) => slow.delete(id))) {
        broke++;
        throw new HandlerBreach("timeout: no answer before the call's deadline", "timeout");
      }
      return [];
    };
    await s.send({ id: "t1" }, { id: "t2" }, { id: "t3" });
    await drained(s, sub);
    expect(broke).toBe(1);
    expect(await s.poison()).toHaveLength(0);
    // A single overrun may be a transient stall: the batch shrank to one event at a time, and no incident opened.
    expect(await incidentOf(s, "watcher")).toEqual([]);
    await s.send({ id: "t4" }, { id: "t5" });
    await drained(s, sub);
    expect(broke).toBe(2);
    const open = await incidentOf(s, "watcher");
    expect(open).toHaveLength(1);
    expect(open[0]?.body).toContain("on_chat ran past its 5 s budget");
    // Another overrun while the module's incident is open does not open a second one.
    await s.send({ id: "t6" }, { id: "t7" });
    await drained(s, sub);
    expect(broke).toBe(3);
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [open[0]?.id])).toHaveLength(0);
  }));

test("a timeout that sets the event aside opens the module's incident even as its first overrun", () =>
  run(async (s) => {
    const sub = await s.sub();
    let attempts = 0;
    s.ref.handle = async () => {
      attempts++;
      throw attempts < 3 ? new Error("handler failed") : new HandlerBreach("timeout: no answer before the call's deadline", "timeout");
    };
    await s.send({ id: "p1" });
    await drained(s, sub);
    expect(await s.poison()).toHaveLength(1);
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("on_chat ran past its 5 s budget");
  }));

test("an unconfirmed timeout while an incident is open keeps it open for ten quiet minutes after the timeout", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    s.w.clock.frozenAt = now;
    let broken = true;
    // Overruns once, on whichever delivery carries it: the router may hand t1 and t2 over together or apart.
    const slow = new Set(["t1"]);
    s.ref.handle = async (events) => {
      if (broken) throw new Error("down");
      if (ids(events).some((id) => slow.delete(id))) throw new HandlerBreach("timeout: no answer before the call's deadline", "timeout");
      return [];
    };
    await s.send({ id: "p1" });
    await drained(s, sub);
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    broken = false;
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, await s.position("p1"), s.w.owner)).toBeUndefined();
    // Two minutes in, one delivery overruns its budget and retries in budget: a single, unconfirmed timeout while the
    // incident is open.
    s.w.clock.frozenAt = now + 2 * 60_000;
    await s.send({ id: "t1" }, { id: "t2" });
    await drained(s, sub);
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    // Eleven minutes after the incident opened, only nine since the timeout: it stays open.
    s.w.clock.frozenAt = now + 11 * 60_000;
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    // Ten quiet minutes after the timeout, it closes.
    s.w.clock.frozenAt = now + 12 * 60_000 + 1;
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
  }));

// A module on API 2.1: an event delivery (`on_chat`) does database work only; its work pass (`on_due`) may call.
const workPass = (s: S) =>
  s.subscribe("watcher", [
    { handler: "on_chat", filter: { connection: CONN, resource: "*" } },
    { handler: "on_due", filter: { connection: "watcher", resource: "*", kind: ["watcher.due"] } },
  ]) as Promise<[string, string]>;

test("an event delivery on module API 2.1 may not return a call: it is refused as db_only, nothing is filed, and the module's incident opens; the same call from its work pass is filed", () =>
  run(async (s) => {
    await s.writer(["post"]);
    const [sub, own] = await workPass(s);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: {} }));
    await s.send({ id: "v1" });
    await drained(s, sub);
    expect(s.sent).toHaveLength(0);
    expect(await s.poison()).toHaveLength(1);
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("made a host call or returned a call an event handler may not make");
    expect(open?.body).toContain("run in that work pass");
    // The work pass (the module's own event) files it.
    await s.emitOwn("w1");
    await drained(s, own);
    expect(s.sent).toHaveLength(1);
  }));

// A work pass's handler answers inside its deadline; the calls it returns are filed after, however long the vendor takes, so a
// module never budgets its handler time for them.
test("a work pass that returns 150 calls to a slow vendor is no breach: its handler kept its deadline, and every call is filed once", () =>
  run(async (s) => {
    await s.writer(["post"]);
    const [, own] = await workPass(s);
    s.ref.handle = async (events, handler) => (handler === "on_due" ? Array.from({ length: 150 }, (_, i) => ({ kind: "call", position: events[0]!.position, connection: CONN, tool: "post", args: { i } })) : []);
    // 150 writes at 10 ms are past the work pass's 1 s deadline (the world's own, in place of the production 30 s).
    s.ref.writeMs = 10;
    const started = performance.now();
    await s.emitOwn("w1");
    await drained(s, own);
    expect(performance.now() - started).toBeGreaterThan(1_000);
    expect(s.asked.find((a) => a.handler === "on_due")?.deadlineMs).toBe(1_000);
    expect(s.sent.map((x) => z.object({ i: z.number() }).parse(x.args).i)).toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(await incidentOf(s, "watcher")).toEqual([]);
    expect(await s.poison()).toEqual([]);
    // Delivered once: another pass files nothing again.
    await s.w.core.pass();
    expect(s.sent).toHaveLength(150);
  }, { workMs: 1_000 }), 120_000);

test("a work pass's call acts for the source events it names (of), not for the system event that woke it", () =>
  run(async (s) => {
    await s.writer(["post"], { ownerOnly: ["post"] });
    const [sub, own] = await workPass(s);
    await s.send({ id: "o1", owner: true });
    await drained(s, sub);
    let of: string[] | undefined;
    s.ref.handle = async (events, handler) => (handler === "on_due" ? events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: {}, ...(of ? { of } : {}) })) : []);
    // Without `of` the system event's authority is external: an owner-only tool is refused.
    await s.emitOwn("w1");
    await drained(s, own);
    expect(s.sent).toHaveLength(0);
    of = [String(await s.position("o1"))];
    await s.emitOwn("w2");
    await drained(s, own);
    expect(s.sent).toHaveLength(1);
  }));

test("an event delivery cannot hold its cursor with a reset: it counts as a failure", () =>
  run(async (s) => {
    const sub = await s.sub();
    s.ref.handle = async () => {
      throw new HandlerRetry("rate limited", Date.now() + 600_000);
    };
    await s.send({ id: "r1" });
    await drained(s, sub);
    expect(await s.poison()).toHaveLength(1);
  }));

test("a worker restart keeps the event owed with no try or poison, and the replacement delivers it once", async () => {
  const realNow = performance.now;
  let monotonic = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + monotonic);
  let restarting = true;
  let calls = 0;
  const seen: Parameters<WorkerInvoke>[4][] = [];
  const invoke: WorkerInvoke = async (_module, _op, _input, _deadlineMs, o) => {
    calls++;
    seen.push(o);
    return restarting ? { error: "worker_restarted", why: "the worker restarted: no answer for two liveness intervals" } : { ok: true, value: [] };
  };
  try {
    await run(
      async (s) => {
        const sub = await s.sub();
        await s.send({ id: "w1" });
        const at = await s.position("w1");
        for (let i = 0; i < 3; i++) {
          await s.w.core.pass();
          const row = await s.subRow(sub);
          expect(Number(row?.tries)).toBe(0);
          expect(BigInt(row?.position)).toBeLessThan(at);
          expect(await s.poison()).toHaveLength(0);
          // A pass inside the backoff leaves the event parked without another call.
          await s.w.core.pass();
          expect(calls).toBe(i + 1);
          monotonic += 31_000;
        }
        expect(await incidentOf(s, "watcher")).toEqual([]);
        expect(seen[0]).toMatchObject({ deferDeadline: true, dbOnly: true });
        // The replacement worker answers: the event is delivered once and the cursor moves past it.
        restarting = false;
        await s.w.core.pass();
        expect(calls).toBe(4);
        const row = await s.subRow(sub);
        expect(Number(row?.tries)).toBe(0);
        expect(BigInt(row?.position)).toBeGreaterThanOrEqual(at);
        expect(await s.poison()).toHaveLength(0);
        await s.w.core.pass();
        expect(calls).toBe(4);
        // The backoff reset after that delivery: a fresh restart waits 1 s, not the grown delay.
        await s.send({ id: "w2" });
        restarting = true;
        await s.w.core.pass();
        monotonic += 1_001;
        await s.w.core.pass();
        expect(calls).toBe(6);
      },
      { invoke },
    );
  } finally {
    clock.mockRestore();
  }
});

test("a transient plan failure parks a work pass with no try or disposition, then applies the batch once", async () => {
  const realNow = performance.now;
  let monotonic = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + monotonic);
  const dir = mkdtempSync(join(tmpdir(), "ahq-plan-outage-"));
  mkdirSync(join(dir, "outage", "src"), { recursive: true });
  mkdirSync(join(dir, "outage", "migrations"), { recursive: true });
  writeFileSync(
    join(dir, "outage", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: outage
title: Outage
description: A test module whose plan can fail temporarily.
migrations: true
worker: { entry: src/main.ts }
calls:
  as: outage-bot
  tools:
    vendor: [post]
connections:
  vendor:
    transport: { kind: http, base: "https://vendor.test/api", auth: { kind: none } }
    tools: { write: [post] }
    sends:
      post:
        none: a test post
        verify:
          format: json
          routes:
            - POST /api/post
          only: { body: [text] }
subscribes:
  outage:
    handler: on_due
    filter:
      kind: [outage.due]
`,
  );
  writeFileSync(
    join(dir, "outage", "migrations", "0001_plan_state.sql"),
    `create table plan_state (id int primary key, fail boolean not null, calls int not null default 0, retry_at bigint);
insert into plan_state (id, fail) values (1, true);
`,
  );
  writeFileSync(
    join(dir, "outage", "src", "main.ts"),
    `import { defineModule, RetryAt } from "@aidenhq/core-sdk";

export default defineModule({
  plans: {
    vendor: {
      post: async (args, ctx) => {
        const { rows } = await ctx.db.query("update plan_state set calls = calls + 1 where id = 1 returning fail, retry_at");
        if (rows[0]?.fail !== false) {
          if (rows[0]?.retry_at != null) throw new RetryAt("getaddrinfo EAI_AGAIN github.com", Number(rows[0].retry_at));
          throw new Error("getaddrinfo EAI_AGAIN github.com");
        }
        return { requests: [{ method: "POST", path: "/post", body: args }] };
      },
    },
  },
  ops: {
    subscriber: async (_rest, input) => {
      const events = input.events;
      return events.map((e) => ({ kind: "call", position: e.position, connection: "vendor", tool: "post", args: { text: "hello" }, ref: "run-1" }));
    },
  },
});
`,
  );
  const sent: unknown[] = [];
  const h = await hostWorld({
    dirs: { official: dir },
    livenessMs: 10_000,
    executor: {
      execute: async (w) => {
        sent.push(w);
        return { outcome: "delivered", result: { ok: true } };
      },
    },
  });
  try {
    const bot = await h.agent("outage-bot", false, "outage");
    await h.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'vendor', 'post')", [h.ws, bot]);
    const sub = z.string().parse((await h.q("select id from core.subscriptions where module = 'outage' and handler = 'on_due'"))[0]?.id);
    const added = await h.tx((w) => append(w.tx, w.ws, { source: "outage", sourceId: "sub:outage:p1", kind: "outage.due", actor: { kind: "system" }, body: {} }));
    if ("duplicate" in added) throw new Error("the event was not recorded");
    const at = added.position;
    const row = async () => (await h.q("select position, tries from core.subscriptions where id = $1", [sub]))[0];
    const planCalls = async () => Number((await h.db.owner.pool.query('select calls from "mod_outage".plan_state where id = 1')).rows[0]?.calls);
    const dispositions = () => h.q("select outcome from core.dispositions where outcome in ('refused', 'poison')");
    const outcomes = async () => (await h.q("select body->>'outcome' as outcome from events.log where kind = 'call.outcome'")).map((r) => r.outcome);

    await h.core.pass();
    expect(await planCalls()).toBe(1);
    expect(Number((await row()).tries)).toBe(0);
    expect(BigInt((await row()).position)).toBeLessThan(at);
    expect(await dispositions()).toEqual([]);
    expect(sent).toEqual([]);
    expect(await outcomes()).toEqual([]);

    // A pass inside the 1 s backoff leaves the same events owed without re-running the plan.
    await h.core.pass();
    expect(await planCalls()).toBe(1);

    monotonic += 1_100;
    await h.core.pass();
    expect(await planCalls()).toBe(2);
    expect(Number((await row()).tries)).toBe(0);
    expect(BigInt((await row()).position)).toBeLessThan(at);
    expect(await dispositions()).toEqual([]);

    // The second failure doubles the backoff: a pass one second later still waits.
    monotonic += 1_000;
    await h.core.pass();
    expect(await planCalls()).toBe(2);

    await h.db.owner.pool.query('update "mod_outage".plan_state set fail = false where id = 1');
    monotonic += 2_000;
    await h.core.pass();
    expect(await planCalls()).toBe(3);
    expect(Number((await row()).tries)).toBe(0);
    expect(BigInt((await row()).position)).toBeGreaterThanOrEqual(at);
    expect(await dispositions()).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(await outcomes()).toEqual(["delivered"]);
    expect(await h.q("select state from core.writes where connection = 'vendor' and tool = 'post'")).toEqual([{ state: "delivered" }]);

    await h.core.pass();
    expect(await planCalls()).toBe(3);
    expect(sent).toHaveLength(1);
    expect(await outcomes()).toEqual(["delivered"]);

    // A module-supplied retry time holds the batch past the 60 s backoff cap.
    const retryAt = Date.now() + 120_000;
    await h.db.owner.pool.query('update "mod_outage".plan_state set fail = true, retry_at = $1 where id = 1', [retryAt]);
    const next = await h.tx((w) => append(w.tx, w.ws, { source: "outage", sourceId: "sub:outage:p2", kind: "outage.due", actor: { kind: "system" }, body: {} }));
    if ("duplicate" in next) throw new Error("the second event was not recorded");
    await h.core.pass();
    expect(await planCalls()).toBe(4);
    expect(BigInt((await row()).position)).toBeLessThan(next.position);
    monotonic += 61_000;
    await h.core.pass();
    expect(await planCalls()).toBe(4);
    await h.db.owner.pool.query('update "mod_outage".plan_state set fail = false where id = 1');
    monotonic += 60_000;
    await h.core.pass();
    expect(await planCalls()).toBe(5);
    expect(BigInt((await row()).position)).toBeGreaterThanOrEqual(next.position);
    expect(sent).toHaveLength(2);
    expect(await outcomes()).toEqual(["delivered", "delivered"]);
  } finally {
    clock.mockRestore();
    await h.close();
  }
}, 60_000);

test("a work pass's failure that names a reset parks the subscription until then: no retry before it, no try counted, nothing poisoned", () =>
  run(async (s) => {
    const sub = await s.ownSub();
    const reset = s.w.clock.offsetMs + Date.now() + 600_000;
    let runs = 0;
    const seen: string[] = [];
    s.ref.handle = async (events) => {
      runs++;
      if (s.w.clock.offsetMs + Date.now() < reset) throw new HandlerRetry("failed: pr_state failed: rate_limited: used up", reset);
      seen.push(...ids(events));
      return [];
    };
    for (let i = 1; i <= 4; i++) await s.emitOwn(`e${i}`);
    for (let i = 0; i < 6; i++) await s.w.core.pass();
    // Asked once, then held: six passes before the reset made one call, and the batch is still owed whole.
    expect(runs).toBe(1);
    expect((await s.subRow(sub)).tries).toBe(0);
    expect(await s.poison()).toHaveLength(0);
    s.w.clock.offsetMs += 601_000;
    await drained(s, sub);
    expect(seen.sort()).toEqual(["e1", "e2", "e3", "e4"]);
    expect(await s.poison()).toHaveLength(0);
  }));

test("a module with events set aside gets one incident, closed once they are replayed", () =>
  run(async (s) => {
    const sub = await s.sub();
    let broken = true;
    s.ref.handle = async () => {
      if (broken) throw new Error("down");
      return [];
    };
    await s.send({ id: "p1" });
    await drained(s, sub);
    await s.w.core.subscriptions.health();
    await s.w.core.subscriptions.health();
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("on_chat set aside 1 event(s)");
    broken = false;
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, await s.position("p1"), s.w.owner)).toBeUndefined();
    // Recovered, but not yet quiet for ten minutes since the incident opened.
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    s.w.clock.offsetMs += 11 * 60_000;
    // The check records the jump as a host sleep, so any event still unread would hold the incident open.
    await drained(s, sub);
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
  }));

test("a module with an event waiting over ten minutes gets one incident naming its slowest handler, closed when it drains", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    // The log's times are the database's: eleven minutes on the kernel's clock makes what is posted now look old.
    s.w.clock.offsetMs += 11 * 60_000;
    const held = Promise.withResolvers<void>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held.promise;
      return [];
    };
    await s.send({ id: "w0" });
    await drained(s, sub);
    await s.send({ id: "w1" });
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    // Routed eleven minutes ago and still unread, with the delivery clock running since before then.
    await s.w.q(
      `update core.event_reach set reached_at = $2 where workspace_id = $1 and through_position >= (select position from events.log where workspace_id = $1 and source_id = 'w1')`,
      [s.w.ws, new Date(now)],
    );
    await s.w.q(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at) values ($1, $2, $3, 0, '[]'::jsonb, $3)
       on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, writers_at = excluded.writers_at`,
      [s.w.ws, new Date(now + 11 * 60_000), new Date(now - 20 * 60_000)],
    );
    await s.w.core.subscriptions.health();
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("on_chat has 1 event(s) waiting");
    expect(open?.body).toContain("Its slowest recent handler: on_chat (event)");
    held.resolve();
    await draining;
    // Drained, but quiet for less than ten minutes since the incident opened.
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    s.w.clock.offsetMs += 11 * 60_000;
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
  }));

test("an event appended long before routing is not behind until ten minutes after the router caught up, and its incident keeps the append time", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    s.w.clock.frozenAt = now;
    const held = Promise.withResolvers<void>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held.promise;
      return [];
    };
    await s.send({ id: "w0" });
    await drained(s, sub);
    // Appended twenty minutes ago, but the router reaches it only at `now`.
    const appended = new Date(now - 20 * 60_000);
    await s.w.tx((x) => append(x.tx, x.ws, { ...message({ id: "w1" }), at: appended }));
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    // The instant the router passes it, no ten-minute wait has passed: no incident.
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
    // Eleven minutes after routing, it is genuinely held: the attributed wait starts at routing and keeps the append time.
    const uptime = fakeUptime();
    try {
      s.w.clock.frozenAt = now + 11 * 60_000;
      uptime.awake(11 * 60_000);
      await s.w.core.subscriptions.health();
      const [open] = await incidentOf(s, "watcher");
      expect(open?.body).toContain("on_chat has 1 event(s) waiting");
      expect(open?.body).toContain(`waiting since ${new Date(now).toISOString()} (appended ${appended.toISOString()})`);
    } finally {
      uptime.restore();
      held.resolve();
      await draining;
    }
  }));

test("an open delivery incident stays open while a newly routed event waits inside the lag bound", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    s.w.clock.frozenAt = now;
    const held = Promise.withResolvers<void>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held.promise;
      return [];
    };
    await s.send({ id: "w0" });
    await drained(s, sub);
    await s.w.tx((x) => append(x.tx, x.ws, { ...message({ id: "w1" }), at: new Date(now - 20 * 60_000) }));
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    // Eleven minutes after routing w1 unread: an incident opens.
    const held2 = Promise.withResolvers<void>();
    let draining2: Promise<void> | undefined;
    const uptime = fakeUptime();
    try {
      s.w.clock.frozenAt = now + 11 * 60_000;
      uptime.awake(11 * 60_000);
      await s.w.core.subscriptions.health();
      expect(await incidentOf(s, "watcher")).toHaveLength(1);
      held.resolve();
      await draining;
      // w2 is a fresh event appended and routed one minute later, waiting under ten minutes; quiet reaches ten minutes since the
      // incident opened, but w2 is still unread.
      s.ref.handle = async (events) => {
        if (ids(events).includes("w2")) await held2.promise;
        return [];
      };
      s.w.clock.frozenAt = now + 12 * 60_000;
      await s.w.tx((x) => append(x.tx, x.ws, { ...message({ id: "w2" }), at: new Date(now + 12 * 60_000) }));
      draining2 = s.w.core.pass();
      await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w2")));
      s.w.clock.frozenAt = now + 21 * 60_000;
      uptime.awake(10 * 60_000);
      await s.w.core.subscriptions.health();
      expect(await incidentOf(s, "watcher")).toHaveLength(1);
      // Once w2 drains, the caught-up incident closes.
      held2.resolve();
      await draining2;
      await s.w.core.subscriptions.health();
      expect(await incidentOf(s, "watcher")).toHaveLength(0);
    } finally {
      uptime.restore();
      held.resolve();
      held2.resolve();
      await draining2;
    }
  }));

test("a backlog queued while the kernel was down or held waits ten minutes of delivery uptime before one incident and closes once drained", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    s.w.clock.frozenAt = now;
    const held = Promise.withResolvers<void>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held.promise;
      return [];
    };
    await s.send({ id: "w0" });
    await drained(s, sub);
    // Queued fifteen minutes ago, while the kernel was down; held waiting now.
    await s.w.tx((x) => append(x.tx, x.ws, { ...message({ id: "w1" }), at: new Date(now - 15 * 60_000) }));
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    // Routed before availability was recorded (no reach row): the wait falls back to the append time.
    await s.w.q("delete from core.event_reach where workspace_id = $1", [s.w.ws]);
    // Booted 25 minutes ago but held behind the reopen gate until 5 minutes ago: only the 5 minutes since writers opened count.
    const boot = new Date(now - 25 * 60_000);
    const opened = new Date(now - 5 * 60_000);
    const beat = (at: Date, uptime: number) =>
      s.w.q(
        `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at) values ($1, $2, $3, $4, '[]'::jsonb, $5)
         on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, writers_at = excluded.writers_at`,
        [s.w.ws, at, boot, uptime, opened],
      );
    await beat(new Date(now), 20 * 60_000);
    // Five minutes since writers opened: the twenty minutes before they did do not count, so no incident opens.
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
    // Six minutes later: eleven minutes of delivery uptime with the event still waiting, so one incident opens naming writers' open.
    s.w.clock.frozenAt = now + 6 * 60_000;
    // Advance the seeded heartbeat with the test clock so health reads the held-open writers clock.
    await beat(new Date(now + 6 * 60_000), 26 * 60_000);
    await s.w.core.subscriptions.health();
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("on_chat has 1 event(s) waiting");
    expect(open?.body).toContain(`waiting since ${opened.toISOString()}`);
    held.resolve();
    await draining;
    // Drained, but quiet for less than ten minutes since the incident opened.
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    s.w.clock.frozenAt = now + 6 * 60_000 + 11 * 60_000;
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
  }));

test("a restart does not resolve an open lag incident while its backlog only waits on the new kernel's uptime", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    s.w.clock.frozenAt = now;
    const held = Promise.withResolvers<void>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held.promise;
      return [];
    };
    await s.send({ id: "w0" });
    await drained(s, sub);
    await s.w.tx((x) => append(x.tx, x.ws, { ...message({ id: "w1" }), at: new Date(now - 20 * 60_000) }));
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    // Routed before availability was recorded (no reach row): the wait falls back to the append time.
    await s.w.q("delete from core.event_reach where workspace_id = $1", [s.w.ws]);
    const heartbeat = (at: Date, boot: Date) =>
      s.w.q(
        `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at) values ($1, $2, $3, $4, '[]'::jsonb, $3)
         on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, writers_at = excluded.writers_at`,
        [s.w.ws, at, boot, at.getTime() - boot.getTime()],
      );
    // Twelve minutes of uptime with the event waiting: one incident opens.
    await heartbeat(new Date(now), new Date(now - 12 * 60_000));
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    // The kernel restarts and the backlog still waits, but this kernel has only been up four minutes: the incident stays open.
    const restart = now + 14 * 60_000;
    s.w.clock.frozenAt = restart;
    await heartbeat(new Date(restart), new Date(restart - 4 * 60_000));
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    // Drained, and quiet for ten minutes since the incident opened: it closes.
    held.resolve();
    await draining;
    s.w.clock.frozenAt = restart + 11 * 60_000;
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
  }));

test("a host suspend while an event waits does not count as delivery uptime", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    s.w.clock.frozenAt = now;
    const held = Promise.withResolvers<void>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held.promise;
      return [];
    };
    await s.send({ id: "w0" });
    await drained(s, sub);
    // Arrived a minute before a twenty-minute host sleep, so only a minute of delivery uptime passed on resume.
    const opened = new Date(now - 30 * 60_000);
    await s.w.tx((x) => append(x.tx, x.ws, { ...message({ id: "w1" }), at: new Date(now - 21 * 60_000) }));
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    // Routed before availability was recorded (no reach row): the wait falls back to the append time.
    await s.w.q("delete from core.event_reach where workspace_id = $1", [s.w.ws]);
    const sleep = { at: new Date(now).toISOString(), kind: "suspend", ms: 20 * 60_000 };
    const beat = (at: Date) =>
      s.w.q(
        `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at) values ($1, $2, $3, 0, $4::jsonb, $5)
         on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, writers_at = excluded.writers_at`,
        [s.w.ws, at, opened, JSON.stringify([sleep]), opened],
      );
    await beat(new Date(now));
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
    // Ten minutes of uptime later: one incident opens, reporting the wait from after the sleep.
    const later = new Date(now + 10 * 60_000);
    s.w.clock.frozenAt = later.getTime();
    await beat(later);
    await s.w.core.subscriptions.health();
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("on_chat has 1 event(s) waiting");
    expect(open?.body).toContain(`waiting since ${new Date(later.getTime() - 11 * 60_000).toISOString()}`);
    held.resolve();
    await draining;
  }));

test("delivery health writes the kernel heartbeat before its first post-resume check", () =>
  run(async (s) => {
    const sub = await s.sub();
    const now = Date.now();
    s.w.clock.frozenAt = now;
    const held = Promise.withResolvers<void>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held.promise;
      return [];
    };
    await s.send({ id: "w0" });
    await drained(s, sub);
    await s.send({ id: "w1" });
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    const uptime = fakeUptime();
    try {
      // The latest heartbeat predates the host sleep; on resume only wall time has moved.
      const before = await s.w.q("select at from core.kernel_heartbeat where workspace_id = $1", [s.w.ws]);
      expect(before).toHaveLength(1);
      expect(new Date(before[0]!.at).getTime()).toBeLessThanOrEqual(now);
      s.w.clock.frozenAt = now + 20 * 60_000;
      await s.w.core.subscriptions.health();
      expect(await incidentOf(s, "watcher")).toHaveLength(0);
    } finally {
      uptime.restore();
      held.resolve();
      await draining;
    }
  }));

// Replay of set-aside events: by the owner on the Board, and by the settler through fleet_operate.

// The watcher's subscription with `ids` set aside: the handler fails until `fixed()`.
// `own`: the events set aside are the module's own work (`watcher.due`), whose pass may return calls.
const setAside = async (s: S, ...ids: string[]) => setAsideOf(s, false, ids);
const setAsideOf = async (s: S, own: boolean, ids: string[]) => {
  const sub = own ? await s.ownSub() : await s.sub();
  let broken = true;
  s.ref.handle = async () => {
    if (broken) throw new Error("down");
    return [];
  };
  for (const id of ids) await (own ? s.emitOwn(id) : s.send({ id }));
  await drained(s, sub);
  return { sub, fixed: () => void (broken = false) };
};
const approve: ReviewHook = async () => ({ decision: "approve", reason: "checked" });
// The settler (or `agent`) runs one fleet_operate replay_events and returns its result.
const operate = async (s: S, agent: AgentId, args: Record<string, unknown>, o: { during?: () => Promise<void> } = {}) => {
  const results: ToolResult[] = [];
  s.w.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("op", { connection: "core", tool: "fleet_operate", args: { op: "replay_events", ...args } })), {}));
  const t = await s.w.task(agent, { title: "replay" });
  await o.during?.();
  await until("the result", async () => results.length > 0);
  await s.w.settled(t);
  return results[0]!;
};
const settler = async (s: S, key = "steward", isSettler = true) => {
  const agent = await s.w.agent(key, isSettler);
  await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'fleet_operate') on conflict do nothing", [s.w.ws, agent]);
  return agent;
};

test("replay re-delivers one poisoned event once", () =>
  run(async (s) => {
    const task = await s.w.task(await s.w.agent("worker"));
    const { sub, fixed } = await setAside(s, "p1");
    expect(await s.poison()).toHaveLength(1);
    fixed();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "enqueue", position: e.position, agent: "worker", task, body: {} }));
    const at = await s.position("p1");
    const before = s.handled.length;
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, at, s.w.owner)).toBeUndefined();
    expect(s.handled.length - before).toBe(1);
    expect((await inputsOf(s, task)).map((i) => String(i.key).replace(/:r[0-9a-f-]{36}:/, ":r:"))).toEqual([`sub:${sub}:${at}:r:0`]);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'replayed'")).toHaveLength(1);
  }));

test("the settler's fleet_operate replay_events delivers a module subscription's set-aside events through the Board's replay", () =>
  run(async (s) => {
    const { sub, fixed } = await setAside(s, "p1", "p2");
    expect(await s.poison()).toHaveLength(2);
    const steward = await settler(s);
    const other = await settler(s, "other", false);
    expect(await operate(s, other, { subscription: sub, reason: "fixed" })).toMatchObject({ kind: "refused", code: "not_the_settler" });
    expect(await operate(s, steward, { subscription: "subscription:00000000-0000-4000-8000-000000000000", reason: "fixed" })).toMatchObject({ kind: "refused", code: "unknown_subscription" });
    fixed();
    const before = s.handled.length;
    expect(await operate(s, steward, { subscription: `subscription:${sub}`, reason: "the fix is live" })).toMatchObject({ kind: "ok" });
    expect(s.handled.length - before).toBe(2);
    expect(await s.poison()).toHaveLength(0);
    expect((await s.w.q("select body from events.log where kind = 'fleet.operated'")).map((r) => r.body)).toEqual([expect.objectContaining({ op: "replay_events", delivered: 2 })]);
    // Nothing left set aside: the settler hears it and nothing is filed.
    expect(await operate(s, steward, { subscription: sub, reason: "again" })).toMatchObject({ kind: "refused", code: "nothing_to_do" });
  }, { review: approve }));

test("the settler's replay card names the newest set-aside failure", () => {
  const cards: unknown[] = [];
  return run(
    async (s) => {
      const sub = await s.sub();
      s.ref.handle = async (events) => {
        throw new Error(`failed on ${events[0]?.sourceId ?? "?"}`);
      };
      for (const id of ["old", "new"]) {
        await s.send({ id });
        await drained(s, sub);
      }
      s.ref.handle = async () => [];
      expect(await operate(s, await settler(s), { subscription: sub, reason: "the fix is live" })).toMatchObject({ kind: "ok" });
      const card = z.object({ bound: z.object({ sentence: z.string() }) }).parse(cards[0]);
      // `poisoned` reads oldest first: the card labels the newest, so its words must come from the later position.
      expect(card.bound.sentence).toEndWith("What failed the newest: watcher.on_chat failed 3 times: failed on new");
    },
    { review: async (r) => (cards.push(r.write.args), { decision: "approve" as const, reason: "checked" }) },
  );
});

test("two replays of one set-aside event deliver it once: the second finds it settled", () =>
  run(async (s) => {
    const { sub, fixed } = await setAside(s, "p1");
    fixed();
    const at = await s.position("p1");
    const before = s.handled.length;
    const [a, b] = await Promise.all([s.w.core.subscriptions.replay(s.w.ws, sub, at, s.w.owner), s.w.core.subscriptions.replay(s.w.ws, sub, at, s.w.owner)]);
    expect([a, b].filter((r) => r === undefined)).toHaveLength(1);
    expect([a, b].find((r) => r !== undefined)).toMatchObject({ code: "settled" });
    expect(s.handled.length - before).toBe(1);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'replayed'")).toHaveLength(1);
  }));

test("a set-aside event whose replay effects the database refuses stays set aside, and the batch goes on", () =>
  run(async (s) => {
    const { sub, fixed } = await setAside(s, "p1", "p2");
    fixed();
    const steward = await settler(s);
    // The first effect transaction fails as a constraint violation does: the event stays set aside, the next one is replayed.
    const real = s.w.core.store.tx;
    let failedOnce = false;
    s.w.core.store.tx = async <T,>(fn: Parameters<typeof real<T>>[0]): Promise<T> => {
      if (!failedOnce && fn.toString().includes("applyEffects")) {
        failedOnce = true;
        throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
      }
      return real(fn);
    };
    let result: ToolResult;
    try {
      result = await operate(s, steward, { subscription: sub, reason: "the fix is live" });
    } finally {
      s.w.core.store.tx = real;
    }
    expect(result).toMatchObject({ kind: "ok", result: { text: expect.stringContaining("Replayed 1 set-aside event; the rest stayed set aside (effects_failed:") } });
    expect(await s.poison()).toHaveLength(1);
  }, { review: approve }));

// With no call, the commit's recheck refuses; with a call, the call's claim refuses before anything is sent.
for (const withCall of [false, true])
  test(`fleet replay rechecks the settler's authority ${withCall ? "at a call's claim" : "in the transaction that commits its effects"}`, () =>
    run(async (s) => {
      // A call comes from the module's work pass: the set-aside event is its own.
      const { sub } = await setAsideOf(s, withCall, ["p1"]);
      const steward = await settler(s);
      await s.writer(["post"]);
      // Hold the replay's handler, revoke the grant while it runs, then let it answer.
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      s.ref.handle = async (events) => {
        entered.resolve();
        await held.promise;
        return withCall ? events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: { text: "replayed" } })) : [];
      };
      const result = await operate(s, steward, { subscription: sub, reason: "the fix is live" }, {
        during: async () => {
          await entered.promise;
          await s.w.q("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = 'fleet_operate'", [s.w.ws, steward]);
          held.resolve();
        },
      });
      expect(result).toMatchObject({ kind: "failed", error: expect.stringContaining("not_granted") });
      expect(s.sent).toEqual([]);
      expect(await s.poison()).toHaveLength(1);
      expect(await s.w.q("select 1 from events.log where kind = 'fleet.operated'")).toHaveLength(0);
    }, { review: approve }));

test("expired replay window shows resync", () =>
  run(async (s) => {
    const agent = await s.w.agent("reader");
    await s.grantRead(agent);
    const task = await s.w.task(agent);
    await s.w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, $4)", [s.w.ws, agent, task, [CONN]]);
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where task_id = $1", [task]))[0]?.id);
    // The router reads the first events; then retention removes them before the reader sees them.
    await s.w.q("update core.subscriptions set state = 'behind' where id = $1", [sub]);
    await s.send({ id: "g1" });
    await s.send({ id: "g2" });
    await s.w.core.pass();
    await prune(s.w.core.store, s.w.ws, new Date(Date.now() + 60_000));
    await s.w.q("update core.subscriptions set state = 'active' where id = $1", [sub]);
    await s.send({ id: "g3" });
    await s.w.core.pass();
    expect((await s.subRow(sub)).state).toBe("behind");
    expect(await inputsOf(s, task)).toEqual([]);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'window_expired' and resolved_at is null")).toHaveLength(1);
    expect(await s.w.tx((x) => resync(x, sub, s.w.owner))).toBeUndefined();
    expect(await s.w.q("select body from core.inputs where task_id = $1 and key like 'missed:%'", [task])).toHaveLength(1);
    await s.w.core.pass();
    expect((await inputsOf(s, task)).map((i) => z.object({ body: z.object({ id: z.string() }) }).parse(i.body).body.id)).toEqual(["g3"]);
  }));

test("a module subscription that declares on_behind: resync moves past a retention gap itself; one that doesn't stops", () =>
  run(async (s) => {
    const [converges] = await s.subscribe("watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" }, onBehind: "resync" }]);
    const [needsAll] = await s.subscribe("other", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]);
    // Both stop reading; retention removes what they had not seen.
    await s.w.q("update core.subscriptions set state = 'behind' where module in ('watcher', 'other')");
    await s.send({ id: "g1" });
    await s.send({ id: "g2" });
    await s.w.core.pass();
    await prune(s.w.core.store, s.w.ws, new Date(Date.now() + 60_000));
    await s.w.q("update core.subscriptions set state = 'active' where module in ('watcher', 'other')");
    await s.send({ id: "g3" });
    await s.w.core.pass();
    await s.w.core.pass();
    // The converging one moved to the floor in the same transaction and read on; the gap stays on record, resolved.
    expect((await s.subRow(converges!)).state).toBe("active");
    expect(s.handled.flatMap(ids)).toContain("g3");
    expect((await s.w.q("select outcome, resolved_at is not null as resolved from core.dispositions where subject = $1 order by at", [`subscription:${converges}`])).map((r) => [r.outcome, r.resolved])).toEqual([["window_expired", true], ["resynced", false]]);
    // The other stops until the owner resyncs it, as before.
    expect((await s.subRow(needsAll!)).state).toBe("behind");
    // A row already behind that comes to declare it is moved at the next sync.
    await s.subscribe("other", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" }, onBehind: "resync" }]);
    expect((await s.subRow(needsAll!)).state).toBe("active");
  }));

test("selector filters resource, data and contains as legacy", () => {
  const ev = { connection: "slack", resource: "C1", kind: "message", author: "U1", text: "Please pay the INVOICE", bot: false, data: { team: "T1", n: 2 } };
  const cases: [unknown, boolean][] = [
    [{ connection: "*", resource: "*" }, true],
    [{ connection: "slack", resource: ["c1"] }, true],
    [{ connection: "github", resource: "*" }, false],
    [{ connection: "slack", resource: "*", contains: ["invoice"] }, true],
    [{ connection: "slack", resource: "*", data: { team: "T2" } }, false],
    [{ connection: "slack", resource: "*", data: { missing: null } }, false],
  ];
  for (const [sel, want] of cases) expect(matches(Selector.parse(sel), ev)).toBe(want);
});

test("whyNot finds a held, a refused and a poisoned item by text", () =>
  run(async (s) => {
    const sub = await s.sub();
    s.ref.handle = async () => {
      throw new Error("handler exploded");
    };
    await s.send({ id: "w1", text: "cc nobody", owner: true, connection: "plain" });
    await s.send({ id: "w2" });
    await drained(s, sub);
    await s.w.q(
      "insert into core.dispositions (workspace_id, subject_kind, subject, position, source_id, outcome, why) values ($1, 'event', $2, 1, 'h1', 'held', 'held: 00000000-0000-0000-0000-000000000001')",
      [s.w.ws, CONN],
    );
    const find = (q: string) => s.w.core.store.tx((tx) => whyNot(tx, s.w.ws, q, { limit: 10 }));
    expect((await find("unattested")).map((r) => r.outcome)).toEqual(["refused"]);
    expect((await find("held")).map((r) => r.outcome)).toEqual(["held"]);
    expect((await find("exploded")).map((r) => [r.outcome, r.event?.kind])).toEqual([["poison", "message"]]);
  }));

// Event routines and their standing tasks.

const filter = Selector.parse({ connection: CONN, kind: ["message"], contains: ["invoice"] });
// An event routine as a publish leaves it: its schedule row (the one authority on whether and when it runs) and its
// subscription. Its standing task is filed at its first event.
const routine = async (s: S, key: string, routineKey: string, o: { cron?: string; slot?: Date; paused?: boolean; tools?: string[]; filter?: Selector; history?: boolean; granted?: boolean; body?: string; settings?: Record<string, unknown> } = {}) => {
  const agent = await s.w.agent(key);
  if (o.granted !== false) await s.grantRead(agent);
  const template = JSON.stringify({ title: `routine ${key}`, ...(o.body ? { body: o.body } : {}), ...(o.settings ? { settings: o.settings } : {}), ...(o.tools ? { tools: o.tools } : {}) });
  const sched = z.string().parse(
    (await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id", [s.w.ws, agent, template, o.cron ?? null, o.cron ? "UTC" : null, o.slot ?? new Date(8.64e15), routineKey.split(".")[0], routineKey, o.paused ?? false]))[0]?.id,
  );
  await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: routineKey, agent, filter: o.filter ?? filter, schedule: sched, ...(o.history ? { history: true } : {}) }));
  const task = () => taskOf(s, routineKey);
  const sub = async () => z.string().parse((await s.w.q("select id from core.subscriptions where routine = $1", [routineKey]))[0]?.id);
  return { agent, sched, task, sub };
};
const taskOf = async (s: S, routineKey: string) => TaskId.nullable().parse((await s.w.q("select task_id from core.subscriptions where routine = $1", [routineKey]))[0]?.task_id ?? null);
const routineIds = async (s: S, task: TaskId | null) => (task ? await inputsOf(s, task) : []).map((i) => z.object({ body: z.object({ id: z.string() }) }).parse(i.body).body.id);
const standingTasks = (s: S) => s.w.q("select id from core.tasks where created_by->>'kind' = 'schedule' and status in ('open', 'waiting_owner')");
// The routine's first event files its standing task.
const standing = async (s: S, r: Awaited<ReturnType<typeof routine>>) => {
  await s.send({ id: "i1", text: "new invoice attached" });
  await s.w.core.pass();
  return TaskId.parse(await r.task());
};
// Another schedule line for a routine: the row a re-registration (or a rename) writes, with the same agent and title.
const respawn = async (s: S, routineKey: string, agent: AgentId, title: string, extra: { body?: string; settings?: Record<string, unknown> } = {}) =>
  z.string().parse(
    (await s.w.q(
      "insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, null, null, $4, $5, $6, false) returning id",
      [s.w.ws, agent, JSON.stringify({ title, ...extra }), new Date(8.64e15), routineKey.split(".")[0], routineKey],
    ))[0]?.id,
  );
const reregister = (s: S, routineKey: string, agent: AgentId, schedule: string) => s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: routineKey, agent, filter, schedule }));
// The routine is gone and no successor takes it: its subscription and schedule row both go; then the retirement pass runs.
const retire = async (s: S, r: Awaited<ReturnType<typeof routine>>) => {
  await s.w.tx(async (x) => {
    await retractRoutineSubscriptions(x.tx, x.ws, "billing", []);
    await x.tx.query("delete from core.schedules where workspace_id = $1 and id = $2", [x.ws, r.sched]);
  });
  return closeRetired(s);
};
// A scheduler's first pass runs the retirement sweep.
const closeRetired = async (s: S) => {
  const sched = startScheduler(s.w.core.store, { engine: s.w.core.engine, now: () => new Date(), attests: () => false }, { ticks: false });
  await sched.pass();
  await sched.close();
};

test("an event routine wakes its agent with the matching events", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    // Nothing is filed before the first event, so no pass can start the routine early.
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    await s.send({ id: "i1", text: "new invoice attached" });
    await s.send({ id: "i2", text: "lunch?" });
    await s.w.core.pass();
    const task = TaskId.parse(await r.task());
    expect(await routineIds(s, task)).toEqual(["i1"]);
    // The event starts a run on the standing task, which the schedule filed.
    await s.w.settled(task);
    expect(await s.w.attempts(task)).toHaveLength(1);
    const created = z.object({ kind: z.string(), schedule: z.string(), standing: z.boolean(), routine: z.string(), routineTemplate: z.string() }).parse((await s.w.q("select created_by from core.tasks where id = $1", [task]))[0]?.created_by);
    expect({ ...created, routineTemplate: created.routineTemplate.length }).toEqual({ kind: "schedule", schedule: r.sched, standing: true, routine: "billing.invoices", routineTemplate: 64 });
    // With a cron line, its input waits for the earliest slot.
    const slot = new Date(Date.now() + 3_600_000);
    const later = await routine(s, "batcher", "billing.batch", { cron: "0 * * * *", slot });
    await s.send({ id: "i3", text: "invoice 3" });
    await s.w.core.pass();
    const batched = TaskId.parse(await later.task());
    expect(await routineIds(s, batched)).toEqual(["i3"]);
    expect(new Date((await s.w.pending(later.agent, batched)).due_at).getTime()).toBeGreaterThanOrEqual(slot.getTime() - 1000);
    expect(await s.w.attempts(batched)).toEqual([]);
    // An input batched to a slot says its run is one a schedule started; one that runs now does not.
    const marks = async (t: TaskId) => (await inputsOf(s, t)).map((i) => z.object({ scheduled: z.boolean().optional() }).parse(i.body).scheduled);
    expect(await marks(task)).toEqual([undefined]);
    expect(await marks(batched)).toEqual([true]);
  }));

test("a taskless core event wakes an event routine that has no standing task yet", () =>
  run(async (s) => {
    const r = await routine(s, "checker", "checks.finished", { filter: Selector.parse({ connection: "core", resource: "*", kind: ["check.finished"] }) });
    await s.w.tx((x) =>
      append(x.tx, x.ws, {
        source: "core",
        sourceId: "check.finished:chk_p:1",
        kind: "check.finished",
        actor: { kind: "system" },
        body: { sandbox: "chk_p", verdict: "pass" },
      }),
    );
    await s.w.core.pass();
    const task = await r.task();
    expect(task).not.toBeNull();
    const inputs = await inputsOf(s, TaskId.parse(task));
    expect(inputs).toHaveLength(1);
    expect(z.object({ event: z.string() }).parse(inputs[0]?.body).event).toBe("check.finished");
  }));

test("an event delivered as a routine's slot fires starts one run, not two", () =>
  run(async (s) => {
    const slot = new Date(Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000);
    const r = await routine(s, "biller", "billing.invoices", { cron: "0 * * * *", slot });
    await s.w.q("update core.schedules set task_template = task_template || '{\"concurrency\":\"skip_if_active\"}' where id = $1", [r.sched]);
    // A standing task with nothing owed, so the slot's active check is false until the event arrives.
    const standing = await s.w.tx(async (x) => {
      const id = await createTask(x, { title: "routine biller", body: "events", assignee: { agent: r.agent }, by: { kind: "schedule", schedule: r.sched, standing: true }, authority: "owner", quiet: true });
      await x.tx.query("update core.subscriptions set task_id = $1 where routine = 'billing.invoices'", [id]);
      return id;
    });
    // Two slots of the agent, so the two runs a broken delivery starts are both live at once.
    await s.w.q("update core.agents set max_parallel = 2 where id = $1", [r.agent]);

    // Hold every run so the slot's active check and the delivery's arm stay observable.
    const running = latch();
    s.w.bodies.set(r.agent, async () => {
      await running.promise;
      return {};
    });

    // Hold the standing task's row: the delivery takes the routine lock, then waits for the task before locking its subscription.
    const blocker = await s.w.db.owner.pool.connect();
    let held = false;
    const release = async () => {
      if (held) return;
      held = true;
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    };
    let scheduler: ReturnType<typeof startScheduler> | undefined;
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from core.tasks where id = $1 for update", [standing]);
      await s.send({ id: "i1", text: "new invoice attached" });
      const deliveries = s.w.core.pass();
      await until(
        "the delivery waits on the standing task",
        async () =>
          ((await s.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%core.tasks%for no key update%' limit 1")).rowCount ?? 0) > 0,
        5_000,
      );
      // The delivery holds the routine lock while it waits on the task, so the slot defers to a later pass.
      scheduler = startScheduler(s.w.core.store, { engine: s.w.core.engine, now: () => slot, attests: () => false }, { ticks: false });
      // The fixed delivery holds the routine lock, so the slot defers to a later pass; before the fix the slot files while the delivery waits.
      await scheduler.pass();
      // The delivery applies the event at the slot's time: an event read before the slot fired would spawn beside it.
      s.w.clock.frozenAt = slot.getTime();
      await release();
      await deliveries;
      // The deferred slot runs: the armed standing task makes it skip (a slot the fix already filed has advanced past it).
      await scheduler.pass();
      const open = await s.w.q("select id from core.tasks where workspace_id = $1 and title = 'routine biller' and status = 'open'", [s.w.ws]);
      const live = await s.w.q("select p.task_id from core.pending p where p.workspace_id = $1 and p.agent_id = $2 and p.live_run is not null", [s.w.ws, r.agent]);
      running.resolve();
      await s.w.settled(standing);
      expect(live).toHaveLength(1);
      expect(open).toHaveLength(1);
      expect(await s.w.events("schedule.skipped")).toHaveLength(1);
    } finally {
      await release();
      running.resolve();
      await scheduler?.close();
    }
  }));

test("a module batch that enqueues to a routine's task and comments on it locks the task before the subscription", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const task = await standing(s, r);
    await s.subscribe("watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]);
    // One batch: an input for the routine's standing task, and a comment on it. `hello` misses the routine's own filter,
    // so only the module batch touches the task.
    s.ref.handle = async (events) =>
      events.flatMap((e) => [
        { kind: "enqueue", position: e.position, agent: "biller", routine: "billing.invoices", body: { look: "invoice" } },
        { kind: "comment", position: e.position, task, body: "the batch saw it" },
      ]);
    const routineSub = await r.sub();
    // A module refresh holds the standing task first (`stampStandingModule`), then writes its subscription: the order the
    // batch must take too, or the two deadlock.
    const blocker = await s.w.db.owner.pool.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from core.tasks where id = $1 for no key update", [task]);
      await s.send({ id: "m1", text: "hello" });
      const passing = s.w.core.pass();
      await until(
        "the batch waits on the standing task",
        async () =>
          ((await s.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%core.tasks%for no key update%' limit 1")).rowCount ?? 0) > 0,
        5_000,
      );
      // Its subscription write would deadlock against a batch that locked the subscription before the task.
      await blocker.query("update core.subscriptions set position = position where id = $1", [routineSub]);
      await blocker.query("commit");
      await passing;
      expect(await s.w.q("select 1 from core.comments where task_id = $1 and body = 'the batch saw it'", [task])).toHaveLength(1);
      expect(await s.w.q("select 1 from core.inputs where task_id = $1 and body->'body'->>'look' = 'invoice'", [task])).toHaveLength(1);
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
  }));

test("a routine delivery locks its standing task before its subscription, so a module refresh cannot deadlock it", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const task = await standing(s, r);
    const sub = await r.sub();
    const blocker = await s.w.db.owner.pool.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from core.tasks where id = $1 for no key update", [task]);
      await s.send({ id: "i2", text: "another invoice" });
      const passing = s.w.core.pass();
      await until(
        "the delivery waits on the standing task",
        async () =>
          ((await s.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%core.tasks%for no key update%' limit 1")).rowCount ?? 0) > 0,
        5_000,
      );
      // A module refresh holds the standing task first and then writes its subscription; the delivery holds no row here.
      await blocker.query("update core.subscriptions set position = position where id = $1", [sub]);
      await blocker.query("commit");
      await passing;
      expect(await routineIds(s, task)).toEqual(["i1", "i2"]);
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
  }));

test("a delivery whose standing task is being updated defers rather than filing a second", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices", { body: "Body." });
    const before = await standing(s, r);
    await s.w.q("update core.subscriptions set task_id = null where routine = 'billing.invoices'");
    const blocker = await s.w.db.owner.pool.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from core.tasks where id = $1 for no key update", [before]);
      await s.send({ id: "i2", text: "another invoice" });
      await s.w.core.pass();
      expect(await s.w.q("select 1 from core.tasks where created_by->>'kind' = 'schedule' and created_by->>'standing' = 'true'")).toHaveLength(1);
      await blocker.query("rollback");
      await until("the delivery adopts the standing task", async () => {
        await s.w.core.pass();
        return (await r.task()) === before;
      });
      expect(await routineIds(s, before)).toEqual(["i1", "i2"]);
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
  }));

test("a renamed routine carries its open standing task to the successor instead of filing a second", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const before = await standing(s, r);
    expect(await standingTasks(s)).toEqual([{ id: before }]);
    // The rename: the old key's subscription is retracted, the successor is registered with the same agent and title.
    const sched = await respawn(s, "billing.invoices-v2", r.agent, "routine biller");
    await s.w.tx((x) => retractRoutineSubscriptions(x.tx, x.ws, "billing", ["billing.invoices-v2"]));
    await reregister(s, "billing.invoices-v2", r.agent, sched);
    expect(await taskOf(s, "billing.invoices-v2")).toBe(before);
    await s.send({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    expect(await taskOf(s, "billing.invoices-v2")).toBe(before);
    expect(await standingTasks(s)).toEqual([{ id: before }]);
  }));

test("a routine moved to another agent hands its standing task over: its owed input moves, the old task closes, one stays open", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const b = await s.w.agent("successor");
    await s.grantRead(b);
    const hold = Promise.withResolvers<void>();
    const inside = Promise.withResolvers<void>();
    s.w.bodies.set(r.agent, async () => {
      inside.resolve();
      await hold.promise;
      return {};
    });
    const read: string[][] = [];
    s.w.bodies.set(b, async (ctx) => {
      read.push(ctx.inputs.flatMap((n) => {
        const got = z.object({ body: z.object({ id: z.string() }) }).safeParse(n.body);
        return got.success ? [got.data.body.id] : [];
      }));
      return {};
    });
    await s.send({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const old = TaskId.parse(await r.task());
    await inside.promise;
    await s.send({ id: "i2", text: "second invoice" });
    await s.w.core.pass();
    await s.w.q("update core.schedules set agent_id = $1 where id = $2", [b, r.sched]);
    await reregister(s, "billing.invoices", b, r.sched);
    await s.w.core.pass();
    hold.resolve();
    const fresh = await until("the new standing task", async () => {
      const t = await taskOf(s, "billing.invoices");
      return t && t !== old ? t : undefined;
    });
    await s.w.settled(fresh);
    expect(await s.status(old)).toBe("cancelled");
    expect(read).toEqual([["i1", "i2"]]);
    expect((await standingTasks(s)).map((x) => x.id)).toEqual([fresh]);
  }));

test("a routine registered again after its schedule row was retracted reuses the open standing task", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const before = await standing(s, r);
    // A load that dropped the routine's schedule (and so its subscription) while the standing task stayed open.
    await s.w.q("delete from core.schedules where id = $1", [r.sched]);
    expect(await s.w.q("select 1 from core.subscriptions where routine = 'billing.invoices'")).toEqual([]);
    await reregister(s, "billing.invoices", r.agent, await respawn(s, "billing.invoices", r.agent, "routine biller"));
    expect(await r.task()).toBe(before);
    await s.send({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    expect(await standingTasks(s)).toEqual([{ id: before }]);
  }));

test("an event routine renders declared settings into its standing task and keeps adoption across setting changes and renames", () =>
  run(async (s) => {
    const body = "Greeting: ${settings.greeting}${settings.punctuation}";
    const settings = { greeting: "hello", punctuation: "!" };
    const stored = async (id: TaskId) => String((await s.w.q("select body from core.tasks where id = $1", [id]))[0]?.body);
    const setGreeting = (value: string) => s.w.q("insert into core.settings (workspace_id, key, value) values ($1, 'greeting', $2) on conflict (workspace_id, key) do update set value = excluded.value", [s.w.ws, JSON.stringify(value)]);
    await setGreeting("Hi");
    const r = await routine(s, "biller", "billing.invoices", { body, settings });
    const before = await standing(s, r);
    expect(await stored(before)).toBe("Greeting: Hi!");
    // A setting changed before a rename does not stop adoption: the stored body still fits the template, and the body refreshes.
    await setGreeting("Howdy");
    // The renamed routine carries the rendered task, not a second task from the template's raw text.
    const renamed = await respawn(s, "billing.invoices-v2", r.agent, "routine biller", { body, settings });
    await s.w.tx((x) => retractRoutineSubscriptions(x.tx, x.ws, "billing", ["billing.invoices-v2"]));
    await reregister(s, "billing.invoices-v2", r.agent, renamed);
    expect(await taskOf(s, "billing.invoices-v2")).toBe(before);
    expect(await stored(before)).toBe("Greeting: Howdy!");
    expect((await s.w.events("task.edited")).filter((e) => e.task_id === before)).toHaveLength(1);
    // A retracted schedule and its subscription re-register on the same rendered task.
    await s.w.q("delete from core.schedules where id = $1", [renamed]);
    expect(await s.w.q("select 1 from core.subscriptions where routine = 'billing.invoices-v2'")).toEqual([]);
    const again = await respawn(s, "billing.invoices-v2", r.agent, "routine biller", { body, settings });
    await reregister(s, "billing.invoices-v2", r.agent, again);
    expect(await taskOf(s, "billing.invoices-v2")).toBe(before);
    // Once the saved value is gone, the next standing task uses the declared default.
    await s.w.tx((w) => close(w, before, "cancelled", { kind: "system" }));
    await s.w.q("delete from core.settings where workspace_id = $1 and key = 'greeting'", [s.w.ws]);
    await s.send({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    const after = TaskId.parse(await taskOf(s, "billing.invoices-v2"));
    expect(after).not.toBe(before);
    expect(await stored(after)).toBe("Greeting: hello!");
  }));

test("a routine with the same title but a different body does not adopt another routine's standing task", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices", { body: "First body." });
    const before = await standing(s, r);
    // The module stamp proves only the module, so a different routine of the same module and title must still not take it.
    await s.w.q("update core.tasks set created_by = created_by || '{\"module\": \"billing\"}'::jsonb where id = $1", [before]);
    const other = await respawn(s, "billing.other", r.agent, "routine biller", { body: "Another body." });
    await s.w.tx((x) => retractRoutineSubscriptions(x.tx, x.ws, "billing", ["billing.other"]));
    await reregister(s, "billing.other", r.agent, other);
    expect(await taskOf(s, "billing.other")).toBeNull();
  }));

test("a placeholder-only template does not adopt another routine's standing task", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices", { body: "First body." });
    const before = await standing(s, r);
    await s.w.q("update core.tasks set created_by = created_by || '{\"module\": \"billing\"}'::jsonb where id = $1", [before]);
    // The other routine's body is only a placeholder, which a body-shape match reads as any saved body; the routine
    // identity still tells them apart.
    const other = await respawn(s, "billing.other", r.agent, "routine biller", { body: "${settings.message}", settings: { message: "anything" } });
    await s.w.tx(async (x) => {
      await retractRoutineSubscriptions(x.tx, x.ws, "billing", ["billing.other"]);
      await syncRoutineSubscription(x.tx, x.ws, { routine: "billing.other", agent: r.agent, filter, schedule: other });
    });
    expect(await taskOf(s, "billing.other")).toBeNull();
  }));

test("a routine sync refreshes the bound standing task's description and settings", () =>
  run(async (s) => {
    const settings = { greeting: "hello" };
    const r = await routine(s, "biller", "billing.invoices", { body: "Old: ${settings.greeting}", settings });
    await s.w.q("insert into core.settings (workspace_id, key, value) values ($1, 'greeting', $2)", [s.w.ws, JSON.stringify("Hi")]);
    const before = await standing(s, r);
    const stored = async () => String((await s.w.q("select body from core.tasks where id = $1", [before]))[0]?.body);
    expect(await stored()).toBe("Old: Hi");
    // A task filed before this change kept its raw template and the old manifest text; the next routine sync brings it
    // up to date and stamps the routine identity for a later re-registration.
    await s.w.q("update core.tasks set body = 'Old: ${settings.greeting}', created_by = created_by - 'routine' - 'routineTemplate' where id = $1", [before]);
    await s.w.q("update core.schedules set task_template = $3 where workspace_id = $1 and id = $2", [s.w.ws, r.sched, JSON.stringify({ title: "routine biller", body: "New: ${settings.greeting}", settings })]);
    await reregister(s, "billing.invoices", r.agent, r.sched);
    expect(await r.task()).toBe(before);
    expect(await stored()).toBe("New: Hi");
    expect((await s.w.events("task.edited")).filter((e) => e.task_id === before)).toHaveLength(1);
  }));

test("each event refreshes its standing task's rendered settings and timestamp", () =>
  run(async (s) => {
    const settings = { greeting: "hello" };
    const r = await routine(s, "biller", "billing.invoices", { body: "At {{timestamp}}: ${settings.greeting}", settings });
    const setGreeting = (value: string) => s.w.q("insert into core.settings (workspace_id, key, value) values ($1, 'greeting', $2) on conflict (workspace_id, key) do update set value = excluded.value", [s.w.ws, JSON.stringify(value)]);
    await setGreeting("Hi");
    s.w.clock.frozenAt = Date.parse("2026-12-16T04:00:00Z");
    const before = await standing(s, r);
    const stored = async () => String((await s.w.q("select body from core.tasks where id = $1", [before]))[0]?.body);
    expect(await stored()).toBe("At 2026-12-16T04:00:00.000Z: Hi");
    // A setting changed and a later event both reach the open standing task before it is reused.
    await setGreeting("Hello");
    s.w.clock.frozenAt = Date.parse("2026-12-16T05:00:00Z");
    await s.send({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    expect(await r.task()).toBe(before);
    expect(await stored()).toBe("At 2026-12-16T05:00:00.000Z: Hello");
    expect((await s.w.events("task.edited")).filter((e) => e.task_id === before)).toHaveLength(1);
  }));

test("every event routine description renders without time placeholders and never tells the agent to close its standing task", () => {
  const modules = join(import.meta.dir, "../../modules");
  const files = readdirSync(modules, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name === "manifest.yaml");
  const eventRoutines = files.flatMap((e) => {
    const file = join(e.parentPath, e.name);
    const parsed = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
    if (!parsed.ok) throw new Error(`${file}: ${parsed.errors.join("; ")}`);
    return Object.entries(parsed.manifest.routines ?? {}).filter(([, r]) => r.event).map(([key, r]) => ({ name: `${parsed.manifest.name}.${key}`, description: r.description }));
  });
  expect(eventRoutines.length).toBeGreaterThan(0);
  expect(eventRoutines.flatMap((r) => [
    ...(/\{\{(?:date|timestamp)\}\}/.test(r.description) ? [`${r.name}: time placeholder`] : []),
    ...(/\btask_close\b|\bclose (?:this|the) task\b/i.test(r.description) ? [`${r.name}: close instruction`] : []),
  ])).toEqual([]);
});

test("a routine whose title was split still adopts the standing task it filed", () =>
  run(async (s) => {
    const agent = await s.w.agent("biller");
    await s.grantRead(agent);
    const title = `routine ${Array.from({ length: 20 }, () => "biller").join(" ")}`;
    const sched = await respawn(s, "billing.long", agent, title);
    await reregister(s, "billing.long", agent, sched);
    await s.send({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await taskOf(s, "billing.long"));
    // `createTask` cut the long title and led the body with the whole text: a re-registration must look for that, not the raw one.
    const [filed] = await s.w.q("select title, body from core.tasks where id = $1", [before]);
    expect(filed?.title?.length).toBe(120);
    expect(filed?.title?.endsWith("...")).toBe(true);
    expect(filed?.body).toBe(title);
    // A load drops the schedule and its subscription while the standing task stays open.
    await s.w.q("delete from core.schedules where id = $1", [sched]);
    await reregister(s, "billing.long", agent, await respawn(s, "billing.long", agent, title));
    expect(await taskOf(s, "billing.long")).toBe(before);
  }));

test("a run filed by a schedule that is then removed is not taken for a standing task", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    // A run the routine filed on a slot: it carries the schedule, so removing the schedule must leave it open.
    const schedule = z.string().parse((await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, '0 * * * *', 'UTC', $4, 'billing', 'billing.hourly', false) returning id", [s.w.ws, r.agent, JSON.stringify({ title: "routine biller" }), new Date(8.64e15)]))[0]?.id);
    const run = await s.w.task(r.agent, { title: "routine biller", by: { kind: "schedule", schedule } });
    await s.w.q("update core.tasks set schedule_id = $2 where id = $1", [run, schedule]);
    await s.w.q("delete from core.schedules where id = $1", [schedule]);
    await closeRetired(s);
    expect(await s.status(run)).toBe("open");
  }));

test("a closed standing task lets the next event file a fresh one", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const before = await standing(s, r);
    await s.w.tx((w) => close(w, before, "cancelled", { kind: "system" }));
    await s.send({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    const after = TaskId.parse(await r.task());
    expect(after).not.toBe(before);
    expect(await standingTasks(s)).toEqual([{ id: after }]);
  }));

// A retired routine's standing task: what happened to it before the retirement pass -> what the pass leaves.
test.each([
  { title: "a retracted routine with no successor has its orphaned standing task closed", closed: 1, status: "cancelled", assignee: "biller", open: 0 },
  // The routine is gone while its agent is off and an event it never read is still owed: closing would lose it.
  { title: "a retired standing task that still owes work is left open", closed: 0, status: "open", assignee: "biller", open: 1, owes: true },
  { title: "a standing task the owner reassigns is not retired", closed: 0, status: "open", assignee: "other", open: 1 },
])("$title", ({ closed, status, assignee, open, owes }) =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const before = await standing(s, r);
    await s.w.settled(before);
    if (owes) {
      await s.w.q("update core.agents set enabled = false where id = $1", [r.agent]);
      await s.w.q("update core.pending set revision = revision + 1 where task_id = $1", [before]);
    }
    if (assignee !== "biller") {
      await s.w.tx(async (w) => assign(w, before, { to: { agent: await s.w.agent(assignee) }, by: s.w.owner, authority: "owner" }));
      await s.w.settled(before, 2);
    }
    await retire(s, r);
    expect(await s.w.q("select t.status, a.key from core.tasks t join core.agents a on a.id = t.assignee_agent_id where t.id = $1", [before])).toEqual([{ status, key: assignee }]);
    expect(await standingTasks(s)).toHaveLength(open);
  }),
);

test("another module's routine does not adopt a standing task by title", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    const before = await standing(s, r);
    const sched = await respawn(s, "other.invoices", r.agent, "routine biller");
    // Turning the first module off stamps its standing task with the module it came from (declarations.ts), so a routine
    // registered later under another module cannot claim it.
    await s.w.q("update core.tasks set created_by = created_by || '{\"module\": \"billing\"}'::jsonb where id = $1", [before]);
    await s.w.tx(async (x) => {
      await retractRoutineSubscriptions(x.tx, x.ws, "billing", []);
      await x.tx.query("delete from core.schedules where workspace_id = $1 and id = $2", [x.ws, r.sched]);
      await syncRoutineSubscription(x.tx, x.ws, { routine: "other.invoices", agent: r.agent, filter, schedule: sched });
    });
    // The task carries `billing`, so a routine of `other` can never prove it is the predecessor.
    expect(await taskOf(s, "other.invoices")).toBeNull();
    await s.send({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    const after = await taskOf(s, "other.invoices");
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  }));

test("Day 0 history wakes only a history routine, while a live event wakes both and a module subscription hears both", () =>
  run(async (s) => {
    const r = await routine(s, "calendar", "aria.calendar-replies");
    const historian = await routine(s, "historian", "inbox-zero.inbox-zero", { history: true });
    await s.sub();
    await s.send({ id: "old", text: "invoice from last week", day0: true });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    expect(await routineIds(s, await historian.task())).toEqual(["old"]);
    await s.send({ id: "new", text: "invoice reply" });
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["new"]);
    expect(await routineIds(s, await historian.task())).toEqual(["old", "new"]);
    expect(s.handled.flat().map((e) => e.sourceId)).toEqual(["old", "new"]);
  }));

test("a paused third-party event routine delivers nothing", () =>
  run(async (s) => {
    const recipe = [`${CONN}.history`];
    const r = await routine(s, "vendor-bot", "vendor.watch", { paused: true, tools: recipe });
    // A routine that opted into history keeps the retained backlog through its pause.
    const old = await routine(s, "historian", "vendor.history", { paused: true, history: true });
    await s.send({ id: "v1", text: "invoice while paused" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    // Its install resumes the schedule row through settings; the routine starts with news, whether or not a pass saw
    // it paused.
    await s.send({ id: "v1b", text: "invoice just before install" });
    const resume = (sched: string) => s.w.core.settings.ownerSave(s.w.ws, s.w.ownerId, [{ subject: { kind: "schedule", schedule: sched, field: "paused" }, value: false, base: 0 }], "board");
    expect(await resume(r.sched)).toMatchObject({ rev: { [`schedule:${r.sched}:paused`]: 1 } });
    await resume(old.sched);
    await s.send({ id: "v2", text: "invoice after install" });
    await s.w.core.pass();
    const task = TaskId.parse(await r.task());
    expect(await routineIds(s, task)).toEqual(["v2"]);
    // The recipe's event input carries its tools, and its standing task holds them too.
    expect((await inputsOf(s, task))[0]?.tools).toEqual(recipe);
    expect((await s.w.q("select tools from core.tasks where id = $1", [task]))[0]?.tools).toEqual(recipe);
    expect(await routineIds(s, await old.task())).toEqual(["v1", "v1b", "v2"]);
  }));

test("a history routine that has not run reads what is still retained, past any pruning", () =>
  run(async (s) => {
    await s.send({ id: "h0", text: "invoice before the routine" });
    const r = await routine(s, "keeper", "keeper.history", { paused: true, history: true });
    await s.send({ id: "h1", text: "invoice soon pruned" });
    await s.w.core.pass();
    await prune(s.w.core.store, s.w.ws, new Date(Date.now() + 60_000));
    await s.send({ id: "h2", text: "invoice kept" });
    await s.w.q("update core.schedules set paused = false where id = $1", [r.sched]);
    await until("the retained invoice", async () => (await routineIds(s, await r.task())).length > 0 || (await s.w.core.pass(), false));
    expect(await routineIds(s, await r.task())).toEqual(["h2"]);
    expect((await s.w.q("select state from core.subscriptions where routine = 'keeper.history'"))[0]?.state).toBe("active");
  }));

test("a routine whose agent is off keeps what it has not read and runs on it once the agent is back", () =>
  run(async (s) => {
    const r = await routine(s, "away", "billing.away");
    await s.w.q("update core.agents set enabled = false where id = $1", [r.agent]);
    await s.send({ id: "o1", text: "invoice while off" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    // An event older than the replay window is let go, not replayed.
    await s.w.q("update events.log set at = now() - interval '8 days' where source_id = 'o1'");
    await s.send({ id: "o2", text: "invoice later, still off" });
    await s.w.core.pass();
    await s.w.q("update core.agents set enabled = true where id = $1", [r.agent]);
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["o2"]);
    // A routine the owner paused still starts with news when resumed: only an off agent keeps its backlog.
    const paused = await routine(s, "napper", "billing.nap", { paused: true });
    await s.send({ id: "o3", text: "invoice while paused" });
    await s.w.core.pass();
    await s.w.q("update core.schedules set paused = false where id = $1", [paused.sched]);
    await s.send({ id: "o4", text: "invoice after the pause" });
    await s.w.core.pass();
    expect(await routineIds(s, await paused.task())).toEqual(["o4"]);
  }));

test("a routine held on a required connection keeps its checkpoint; the window floor passing it is recorded with the move", () =>
  run(async (s) => {
    const r = await routine(s, "needy", "billing.needy");
    await s.w.q("update core.schedules set needs = '{slack}' where id = $1", [r.sched]);
    const sub = await r.sub();
    const expired = () => s.w.q("select position, detail from core.dispositions where subject = $1 and outcome = 'window_expired' and resolved_at is null", [`subscription:${sub}`]);
    const age = (...ids: string[]) => s.w.q("update events.log set at = now() - interval '8 days' where source_id = any($1)", [ids]);
    const at = async () => BigInt((await s.subRow(sub)).position);
    // Traffic it would never read passes out of the window with no record of a loss.
    await s.send({ id: "x1", text: "lunch?" });
    await s.w.core.pass();
    await age("x1");
    await s.send({ id: "x2", text: "coffee?" });
    await s.w.core.pass();
    expect(await expired()).toEqual([]);
    const stood = await at();
    expect(stood).toBe((await s.position("x2")) - 1n);
    await s.send({ id: "n1", text: "invoice while slack is down" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    expect(await at()).toBe(stood);
    expect(await expired()).toEqual([]);
    // The replay window no longer covers n1: the checkpoint moves to the floor and the skipped interval is one open record.
    await age("x2", "n1");
    await s.send({ id: "n2", text: "invoice later" });
    await s.w.core.pass();
    const floor = await at();
    expect(floor).toBe((await s.position("n2")) - 1n);
    expect(await expired()).toEqual([{ position: stood.toString(), detail: { subscription: sub, from: stood.toString(), to: floor.toString(), held: true } }]);
    // Passed again while still held, the same record grows instead of a second one.
    await age("n2");
    await s.send({ id: "n3", text: "invoice still later" });
    await s.w.core.pass();
    const later = await at();
    expect(later).toBe((await s.position("n3")) - 1n);
    expect(await expired()).toEqual([{ position: stood.toString(), detail: { subscription: sub, from: stood.toString(), to: later.toString(), held: true } }]);
    // Connected again: it runs on what the window kept.
    await s.w.q("update core.schedules set needs = '{}' where id = $1", [r.sched]);
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["n3"]);
    // Running again closes the hold's record.
    expect(await expired()).toEqual([]);
  }));

test("a refused module's subscriptions resume where they stood, within the replay window", () =>
  run(async (s) => {
    const sub = await s.sub();
    const r = await routine(s, "watcher-agent", "watcher.sees");
    await s.send({ id: "p1" });
    await drained(s, sub);
    const stood = (await s.subRow(sub)).position;
    // The module is refused at load: its subscriptions go with its declarations, but where they stood is kept.
    await s.w.tx((x) => parkSubscriptions(x.tx, x.ws, "watcher"));
    await s.w.q("delete from core.subscriptions where module = 'watcher' or routine = 'watcher.sees'");
    await s.send({ id: "p2", text: "invoice while refused" });
    await s.send({ id: "p3", text: "invoice while refused too" });
    // Loaded again: the same subscriptions are made again and read what was logged meanwhile, each once. The consumer runs on
    // its own (every append kicks it), so it may deliver the moment the subscription exists: what it hands the handler is
    // counted from before, and where the subscription stood is read from what was delivered, not from a position that moves.
    s.handled.length = 0;
    const again = await s.sub();
    // The same subscription as before, so what it filed under its id is found again.
    expect(again).toBe(sub);
    expect(BigInt((await s.subRow(again)).position) >= BigInt(stood)).toBe(true);
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "watcher.sees", agent: r.agent, filter, schedule: r.sched }));
    await drained(s, again);
    expect(s.handled.flatMap(ids)).toEqual(["p2", "p3"]);
    expect(await routineIds(s, await r.task())).toEqual(["p2", "p3"]);
    // What each subscription stood at is used once; the module's first refusal stays until its sync clears it.
    expect((await s.w.q("select key from core.parked_cursors")).map((r) => r.key)).toEqual(["mark:watcher"]);
    await s.w.tx((x) => dropParked(x.tx, x.ws, "watcher"));
    // A module that was off (nothing parked) starts at the head, with news only.
    await s.w.q("delete from core.subscriptions where module = 'watcher'");
    await s.send({ id: "p4" });
    expect(BigInt((await s.subRow(await s.sub())).position)).toBe(await s.head());
    // Parked longer ago than the replay window: only the window is replayed.
    await s.w.tx((x) => parkSubscriptions(x.tx, x.ws, "watcher"));
    await s.w.q("delete from core.subscriptions where module = 'watcher'");
    await s.w.q("update core.parked_cursors set position = 1");
    // A subscription it never had starts where the module was first refused.
    await s.w.q("delete from core.parked_cursors where key like 'module:%'");
    await s.w.q("update events.log set at = now() - interval '9 days' where source_id in ('p1', 'p2', 'p3')");
    expect(BigInt((await s.subRow(await s.sub())).position)).toBe(await s.position("p3"));
    // One that asks for history, and never had a subscription, starts at the retained history, not at the refusal mark.
    await s.w.q("delete from core.subscriptions where module = 'watcher'");
    await s.w.tx((x) => parkSubscriptions(x.tx, x.ws, "watcher"));
    const [historic] = await s.subscribe("watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" }, history: true }]);
    expect(BigInt((await s.subRow(historic!)).position)).toBe(0n);
  }));

// Who reads what: designated read tools, module identity, the kernel's own events, and ungranted connections.

test("only a designated read tool exposes a connection's events", () =>
  run(async (s) => {
    const a = await s.w.agent("reader-a");
    const b = await s.w.agent("reader-b");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history'), ($1, $4, $3, 'post'), ($1, $4, $3, 'channels')", [s.w.ws, a, CONN, b]);
    const ta = await s.w.task(a);
    const tb = await s.w.task(b);
    await s.w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, $5), ($1, $4, $6, $5)", [s.w.ws, a, ta, b, [CONN], tb]);
    await s.send({ id: "r1" });
    await s.w.core.pass();
    expect(await inputsOf(s, ta)).toHaveLength(1);
    expect(await inputsOf(s, tb)).toEqual([]);
    // A replay keeps the live pass's eligibility: B is never handed this connection's events.
    const subB = z.string().parse((await s.w.q("select id from core.subscriptions where task_id = $1", [tb]))[0]?.id);
    expect(await s.w.core.subscriptions.replay(s.w.ws, subB, await s.position("r1"), s.w.owner)).toMatchObject({ code: "not_deliverable" });
    await s.w.q("delete from core.grants where agent_id = $1", [a]);
    await s.send({ id: "r2" });
    await s.w.core.pass();
    expect(await inputsOf(s, ta)).toHaveLength(1);
  }));

test("module code reads a source only as its owner or through a designated read grant; emitted events by producer", () =>
  run(async (s) => {
    const others = await s.subscribe("other", [{ handler: "chat", filter: { connection: CONN, resource: "*" } }, { handler: "notes", filter: { connection: "watcher", resource: "*", kind: ["note.made"] } }]);
    const sub = await s.sub();
    const got: Record<string, string[]> = { chat: [], notes: [], on_chat: [] };
    s.ref.handle = async (events, handler) => {
      got[handler ?? ""]?.push(...events.map((e) => e.kind));
      return handler === "on_chat" ? events.map((e) => ({ kind: "emit", position: e.position, event: "note.made", body: { from: e.position } })) : [];
    };
    const deliver = async (id: string) => {
      await s.send({ id });
      await drained(s, sub, ...others);
    };
    await deliver("g1");
    // The owner of the source reads it; another module with no read grant does not, but gets the owner's emitted note.
    expect(got).toEqual({ on_chat: ["message"], chat: [], notes: ["note.made"] });
    // Another module's agent, even holding the read grant, is not this module's identity, though the module's own does.
    await s.readsAs("reader", "other");
    await s.readsAs("stranger", "elsewhere");
    await deliver("g2");
    expect(got.chat).toEqual([]);
    s.ref.calls = { as: "reader", tools: {} };
    await deliver("g3");
    expect(got.chat).toEqual(["message"]);
    // The emitted notes stay with their producer's name; the wildcard reader never saw them.
    expect(got.notes).toEqual(["note.made", "note.made", "note.made"]);
  }));

test("a module reads task ends by number and enqueues to an agent's standing task", () =>
  run(async (s) => {
    // The agent's standing task is its event routine's, filed at the first enqueue.
    const r = await routine(s, "tracker", "tracker.watch", { filter: Selector.parse({ connection: "nothing", resource: "*" }) });
    const [sub] = await s.subscribe("watcher", [{ handler: "on_task", filter: { connection: "core", resource: "*", kind: ["task.done", "task.assigned"] } }]);
    s.ref.handle = async (events) => events.filter((e) => e.kind === "task.done").map((e) => ({ kind: "enqueue", position: e.position, agent: "tracker", body: { done: e.body } }));
    const other = await s.w.agent("doer");
    const t = await s.w.task(other, { title: "finish me" });
    const n = Number((await s.w.q("select number from core.tasks where id = $1", [t]))[0].number);
    // A reassignment names its number, its new assignee by key and the task's markers, with the verified actor.
    await s.w.tx((x) => assign(x, t, { to: { agent: r.agent }, by: s.w.owner, authority: "owner" }));
    await drained(s, sub!);
    const moved = s.handled.flat().filter((e) => e.kind === "task.assigned");
    expect(moved.map((e) => [e.taskId, e.body, e.actor])).toEqual([[t, { number: n, to: "tracker", markers: [], labels: [], filings: [] }, s.w.owner]]);
    s.handled.length = 0;
    await s.w.tx((x) => close(x, t, "done", s.w.owner));
    await drained(s, sub!);
    // A deferred batch (the routine busy with a delivery or slot) hands its events again; its effects commit once, by key.
    const seen = [...new Map(s.handled.flat().filter((e) => e.kind === "task.done").map((e) => [e.position, e])).values()];
    expect(seen.map((e) => [e.kind, e.taskId])).toEqual([["task.done", t]]);
    const done = { number: n, data: { holds_write: false, reported: false, last_run: "done", last_why: null }, labels: [], filings: [] };
    expect(seen[0]?.body).toEqual(done);
    expect((await s.w.q("select body from events.log where kind = 'task.created' and task_id = $1", [t])).map((e) => e.body)).toEqual([{ number: n, markers: [], labels: [], filings: [] }]);
    const inputs = await s.w.q("select body from core.inputs where task_id = $1 and key like 'sub:%'", [await r.task()]);
    expect(inputs.map((i) => i.body)).toEqual([{ kind: "subscriber", module: "watcher", position: seen[0]?.position, body: { done } }]);
    // A routine that may not run refuses an enqueue addressed to it.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "enqueue", position: e.position, agent: "tracker", routine: "tracker.watch", body: {} }));
    await s.w.q("update core.schedules set paused = true where id = $1", [r.sched]);
    const t2 = await s.w.task(other, { title: "and me" });
    await s.w.tx((x) => close(x, t2, "done", s.w.owner));
    await drained(s, sub!);
    expect(await s.refused()).toEqual([expect.stringContaining("routine tracker.watch may not run now")]);
  }));

test("a batch of N enqueues to an idle agent gives one run", () =>
  run(async (s) => {
    const agent = await s.w.agent("batcher");
    const task = await s.w.task(agent, { title: "standing" });
    await s.w.settled(task);
    const sub = await s.sub();
    await drained(s, sub);
    // A module comment in the middle holds its spawn too.
    s.ref.handle = async (events) => events.flatMap((e, i) => [{ kind: "enqueue", position: e.position, agent: "batcher", task, body: { n: i } }, ...(i === 0 ? [{ kind: "comment", position: e.position, task, body: "noted" }] : [])]);
    // All five land before the consumer's next pass, so they arrive as one batch.
    await s.send(...Array.from({ length: 5 }, (_, i) => ({ id: `b${i + 1}` })));
    await drained(s, sub);
    expect(s.handled.at(-1)?.length).toBe(5);
    await s.w.settled(task, 2);
    expect(await s.w.attempts(task)).toHaveLength(2);
    const item = await s.w.q("select from_rev, to_rev from core.work_items where task_id = $1 order by to_rev desc limit 1", [task]);
    const owed = await s.w.q("select revision from core.inputs where task_id = $1 and key like 'sub:%' order by revision", [task]);
    expect(owed).toHaveLength(5);
    expect(BigInt(item[0].from_rev)).toBeLessThan(BigInt(owed[0].revision));
    expect(BigInt(item[0].to_rev)).toBe(BigInt(owed[4].revision));
    expect(await s.w.q("select 1 from core.comments where task_id = $1 and body = 'noted'", [task])).toHaveLength(1);
  }));

test("kernel events reach only a core subscription, and only the task lifecycle", () =>
  run(async (s) => {
    const subs = await s.subscribe("watcher", [{ handler: "any", filter: { connection: "*", resource: "*" } }, { handler: "kernel", filter: { connection: "core", resource: "*" } }]);
    const seen: Record<string, string[]> = { any: [], kernel: [] };
    s.ref.handle = async (events, handler) => {
      seen[handler ?? ""]?.push(...events.map((e) => e.kind));
      return [];
    };
    const t = await s.w.task(await s.w.agent("doer"), { title: "finish me" });
    await s.w.settled(t);
    await s.w.tx((x) => close(x, t, "done", s.w.owner));
    await drained(s, ...subs);
    expect(seen).toEqual({ any: [], kernel: ["task.created", "task.done"] });
  }));

// A7: the open refusals a subscription holds, by connection.
const refusals = (s: S, sub: string) => s.w.q("select position, source_id, why, detail from core.dispositions where subject = $1 and outcome = 'refused' and resolved_at is null", [`subscription:${sub}`]);
const resolvedRefusal = (s: S, sub: string) => s.w.q("select resolved_at from core.dispositions where subject = $1 and outcome = 'refused'", [`subscription:${sub}`]);
// The spurious refusal a live install carried on a wildcard subscription.
const staleRefusal = async (s: S, sub: string) => {
  await s.w.q("insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail) values ($1, 'subscription', $2, 'refused', $3, $4)", [s.w.ws, `subscription:${sub}`, `not granted a read of ${CONN}: its events are not delivered to this subscriber`, JSON.stringify({ subscription: sub, connection: CONN })]);
  expect(await refusals(s, sub)).toHaveLength(1);
};

test("a wildcard module subscriber gets every readable source and records no refusal for an ungranted connection; sync clears a stale one", () =>
  run(async (s) => {
    const got: Record<string, string[]> = {};
    const keys: unknown[] = [];
    s.ref.handle = async (events, handler) => (keys.push(...events.map((e) => e.sourceId)), (got[handler ?? ""] ??= []).push(...ids(events)), []);
    const all: Subs = [{ handler: "all", filter: { connection: "*", resource: "*" } }];
    const [sub] = (await s.subscribe("other", all)) as [string];
    // A batch of only the ungranted connection's events is filtered whole, and nothing is recorded: the selector reached it
    // only through `*`, so there is no refusal to make.
    await s.send({ id: "a1", text: "secret words" });
    await drained(s, sub);
    expect(got.all).toBeUndefined();
    expect(await refusals(s, sub)).toEqual([]);
    // The readable connection still flows, in the same batch as more ungranted events.
    await s.send({ id: "a2" }, { id: "m1", connection: "mail" }, { id: "a3" });
    await drained(s, sub);
    expect(got.all).toEqual(["m1"]);
    // Each delivered event carries its key, so a consumer can tell a re-delivery from news.
    expect(keys).toEqual([expect.stringContaining("m1")]);
    expect(await refusals(s, sub)).toEqual([]);
    // Retention keeps a stale open row, and a module sync with the wildcard selector resolves it, so the stale rows clear
    // at module load without waiting for another event.
    await staleRefusal(s, sub);
    await sourcesRetention({ store: s.w.core.store, now: () => new Date() });
    expect(await refusals(s, sub)).toHaveLength(1);
    await s.subscribe("other", all);
    expect(await refusals(s, sub)).toEqual([]);
    expect(await resolvedRefusal(s, sub)).toEqual([{ resolved_at: expect.any(Date) }]);
    // A module whose own agent holds the read grant but is off is unavailable, not refused: nothing is recorded.
    await s.readsAs("third-reader", "third", { enabled: false });
    const [third] = (await s.subscribe("third", [{ handler: "third", filter: { connection: "*", resource: "*" } }])) as [string];
    await s.send({ id: "a4" }, { id: "m2", connection: "mail" });
    await drained(s, third);
    expect(got.third).toEqual(["m2"]);
    expect(await refusals(s, third)).toEqual([]);
  }));

test("a wildcard event routine keeps reading a readable source and records no refusal for an ungranted connection; the next event clears a stale one", () =>
  run(async (s) => {
    const r = await routine(s, "wild", "wild.all", { filter: Selector.parse({ connection: "*", resource: "*" }), granted: false });
    const sub = await r.sub();
    await s.send({ id: "w1" }, { id: "w2", connection: "mail" });
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["w2"]);
    expect(await refusals(s, sub)).toEqual([]);
    // The next event that reaches the same ungranted connection resolves the stale refusal: it is settled, not refused, and
    // nothing from it is delivered.
    await staleRefusal(s, sub);
    await s.send({ id: "w3" });
    await drained(s, sub);
    expect(await routineIds(s, await r.task())).toEqual(["w2"]);
    expect(await refusals(s, sub)).toEqual([]);
    expect(await resolvedRefusal(s, sub)).toEqual([{ resolved_at: expect.any(Date) }]);
    // Granted since: it is delivered too.
    await s.grantRead(r.agent);
    await s.send({ id: "w4" });
    await drained(s, sub);
    expect(await routineIds(s, await r.task())).toEqual(["w2", "w4"]);
    expect(await refusals(s, sub)).toEqual([]);
  }));

// A subscriber that names a connection it may not read: by subscriber kind, how it is made, granted and what it was handed.
const named = {
  module: async (s: S) => {
    const got: string[] = [];
    s.ref.handle = async (events) => (got.push(...ids(events)), []);
    const [sub] = (await s.subscribe("other", [{ handler: "only", filter: { connection: CONN, resource: "*" } }])) as [string];
    // A module subscription files nothing of its own: only what its handler is handed counts.
    return { sub, delivered: async () => got, filed: async () => false, grant: () => s.readsAs("other-reader", "other").then(() => undefined) };
  },
  routine: async (s: S) => {
    const r = await routine(s, "named", "named.only", { filter: Selector.parse({ connection: CONN, resource: "*" }), granted: false });
    return { sub: await r.sub(), delivered: async () => routineIds(s, await r.task()), filed: async () => (await r.task()) !== null, grant: () => s.grantRead(r.agent).then(() => undefined) };
  },
};
test.each([
  { title: "a module subscription that names an ungranted connection records one payload-free refusal, delivers nothing, and resolves when granted", kind: "module" as const },
  { title: "an event routine that names an ungranted connection records one payload-free refusal, delivers nothing, and resolves when granted", kind: "routine" as const },
])("$title", ({ kind }) =>
  run(async (s) => {
    const n = await named[kind](s);
    await s.send({ id: "x1", text: "secret words" });
    await drained(s, n.sub);
    expect(await n.delivered()).toEqual([]);
    expect(await n.filed()).toBe(false);
    const first = await refusals(s, n.sub);
    expect(first).toEqual([{ position: null, source_id: null, why: expect.stringContaining(`not granted a read of ${CONN}`), detail: { subscription: n.sub, connection: CONN } }]);
    expect(JSON.stringify(first)).not.toContain("secret");
    // Refused again, it stays one open row; another connection's event does not reach this selector.
    await s.send({ id: "x2", text: "still secret" }, { id: "m1", connection: "mail" });
    await drained(s, n.sub);
    expect(await n.delivered()).toEqual([]);
    expect(await n.filed()).toBe(false);
    expect(await refusals(s, n.sub)).toHaveLength(1);
    // Granted since: the next event from it is delivered and resolves the refusal.
    await n.grant();
    await s.send({ id: "x3", text: "now readable" });
    await drained(s, n.sub);
    expect(await n.delivered()).toEqual(["x3"]);
    expect(await refusals(s, n.sub)).toEqual([]);
    expect(await resolvedRefusal(s, n.sub)).toEqual([{ resolved_at: expect.any(Date) }]);
  }),
);

// Wakes and owed input while an agent is off.

test("an agent's input stays owed while it is off, and its wake is delivered when it is back", () =>
  run(async (s) => {
    const agent = await s.w.agent("sleeper");
    const task = await s.w.task(agent);
    await s.w.settled(task);
    const runs = (await s.w.attempts(task)).length;
    await s.w.q("update core.agents set enabled = false where id = $1", [agent]);
    await s.w.tx((x) => enqueue(x, { agent, task, key: "n1", input: { sender: { kind: "system" }, authority: "external", body: { kind: "note", text: "while off" } } }));
    await s.w.q("insert into core.wakes (workspace_id, key, agent_id, task_id, due_at, sender, authority, note, chat, kind) values ($1, 'w1', $2, $3, $4, '{\"kind\":\"system\"}', 'external', 'follow up', false, 'reminder')", [s.w.ws, agent, task, new Date(Date.now() - 1000)]);
    await s.w.core.pass();
    // No run is started to be refused: the input and the wake's note wait, unfailed.
    expect(await s.w.attempts(task)).toHaveLength(runs);
    expect(await s.w.q("select 1 from core.inputs where task_id = $1 and key = 'wake:w1'", [task])).toHaveLength(1);
    const pending = await s.w.pending(agent, task);
    expect(pending.failed_rev).toBeNull();
    expect(BigInt(pending.revision) > BigInt(pending.acked)).toBe(true);
    await s.w.q("update core.agents set enabled = true where id = $1", [agent]);
    await until("the owed input to run", async () => (await s.w.attempts(task)).length > runs || (await s.w.core.pass(), false));
  }));

// The owner's chat through a module: replies, says, files and stops. The summon path's own chat routing is in
// summon and summon-reply; these cover a module's `reply`, `say` and `stop` effects.

// The agent's task waits on the owner's answer to the question `wait`.
const asking = async (s: S, wait = "o:reply:q") => {
  const agent = await s.w.agent("asker");
  const task = await s.w.task(agent, { title: "asks the owner" });
  await s.w.settled(task);
  await s.w.q("update core.tasks set status = 'waiting_owner', waiting_on = $2 where id = $1", [task, JSON.stringify({ kind: "reply", run: "r-ask", wait, requester: { kind: "owner" } })]);
  return { agent, task };
};
const comments = async (s: S, task: TaskId) => (await s.w.q("select body from core.comments where task_id = $1 and kind = 'comment' order by at", [task])).map((r) => r.body as string);
const outcomes = async (s: S, kind: string) => (await s.w.q("select source, body from events.log where kind = $1 order by position", [kind])).map((r) => ({ source: String(r.source), ...(r.body as { outcome: string; why?: string; position?: string; task?: string | null }) }));

test("a button's reply is exact: a question since answered is guarded as stale, where typed words still land as a message", () =>
  run(async (s) => {
    const task = await s.w.task(await s.w.agent("asker2"), { title: "asked once" });
    await s.w.settled(task);
    const sub = await s.sub();
    // The task no longer waits (the owner answered on the Board): a button names the old wait.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "reply", position: e.position, task, wait: "o:reply:q", ...(text(e) === "tap" ? { exact: true } : {}), body: text(e) }));
    await s.send({ id: "t1", text: "tap", owner: true });
    await s.send({ id: "t2", text: "typed", owner: true });
    await drained(s, sub);
    expect(await s.refused()).toEqual([]);
    expect(await outcomes(s, "reply.outcome")).toEqual([
      { source: "watcher", position: String(await s.position("t1")), task, outcome: "refused", why: expect.stringContaining("no longer open") },
      { source: "watcher", position: String(await s.position("t2")), task, outcome: "applied" },
    ]);
    const told = (await s.w.q("select body->>'text' as text from events.log where kind = 'notice.owner'")).map((r) => r.text);
    expect(told).toEqual([expect.stringMatching(/question is no longer open.*reply wasn't applied/i)]);
    expect(told.join(" ")).not.toContain("didn't reach its task");
    expect(await comments(s, task)).toEqual(["typed"]);
  }));

test("a reply speaks only for an attested owner's event and only to the wait it names", () =>
  run(async (s) => {
    const { task } = await asking(s);
    const sub = await s.sub();
    const replyYes = (e: Delivered) => {
      const t = text(e);
      return { kind: "reply", position: e.position, task, wait: t === "stale" || t === "exact" ? "o:reply:old" : "o:reply:q", ...(t === "exact" ? { exact: true } : {}), body: "yes" };
    };
    s.ref.handle = async (events) => events.map(replyYes);
    await s.send({ id: "n1", text: "now" });
    await s.send({ id: "s1", text: "stale", owner: true });
    await s.send({ id: "e1", text: "exact", owner: true });
    await drained(s, sub);
    expect(await s.refused()).toEqual([expect.stringContaining("does not carry the owner's authority"), expect.stringContaining("waits on the owner's answer to another question")]);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [task])).toEqual([]);
    // A module that does not own the connection cannot reply, even for the owner's own message.
    await s.readsAs("reader", "other");
    const [otherSub] = await s.subscribe("other", [{ handler: "chat", filter: { connection: CONN, resource: "*" } }]);
    s.ref.handle = async (events, handler) => events.filter((e) => (ids([e])[0] === "x1") === (handler === "chat")).map(replyYes);
    await s.send({ id: "x1", text: "now", owner: true });
    await drained(s, otherSub!, sub);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [task])).toEqual([]);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'refused' and why like 'other.%'")).toHaveLength(1);
    await s.send({ id: "o1", text: "now", owner: true });
    await drained(s, sub);
    expect(await s.w.q("select authority, author from core.comments where task_id = $1", [task])).toEqual([{ authority: "owner", author: expect.objectContaining({ kind: "connector", attestedOwner: true }) }]);
    expect((await s.w.q("select status, waiting_on from core.tasks where id = $1", [task]))[0]).toEqual({ status: "open", waiting_on: null });
    // Each reply's outcome comes back as its module's own event, once, naming the event that asked.
    const replies = await outcomes(s, "reply.outcome");
    expect(replies.map((o) => [o.source, o.outcome, o.position])).toEqual([
      ["watcher", "refused", String(await s.position("n1"))],
      ["watcher", "refused", String(await s.position("s1"))],
      ["watcher", "refused", String(await s.position("e1"))],
      ["other", "refused", String(await s.position("x1"))],
      ["watcher", "applied", String(await s.position("o1"))],
    ]);
    expect(await s.w.q("select 1 from events.log where kind = 'reply.outcome' and actor->>'kind' <> 'system'")).toEqual([]);
    expect(replies[1]?.why).toContain("another question");
    expect(replies[2]).toMatchObject({ outcome: "refused", why: expect.stringContaining("another question") });
    // The owner hears where they wrote that the stale answer did not land.
    expect((await s.w.q("select body->>'text' as text from events.log where kind = 'notice.owner'")).map((r) => r.text)).toEqual([
      expect.stringContaining("didn't reach its task"),
      expect.stringContaining("question is no longer open"),
    ]);
    // The owner replaying the event whose reply landed adds no second reply and no second receipt.
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, await s.position("o1"), s.w.owner)).toBeUndefined();
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [task])).toHaveLength(1);
    expect(await s.w.q("select 1 from events.log where kind = 'reply.outcome'")).toHaveLength(5);
    // Once nothing waits, a reply to the old question still reaches its task, as the owner's word.
    await s.send({ id: "s2", text: "stale", owner: true });
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [task])).toHaveLength(2);
  }));

test("an unbound reply never answers a pending question, and its receipt reaches only its own module", () =>
  run(async (s) => {
    const { agent, task } = await asking(s);
    // Another module reading everything the watcher module emits, and the watcher reading its own emitted events.
    const [otherSub] = await s.subscribe("other", [{ handler: "notes", filter: { connection: "watcher", resource: "*" } }]);
    const [sub, receiptsSub] = await s.subscribe("watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }, { handler: "receipts", filter: { connection: "watcher", resource: "*" } }]);
    const seen: Record<string, string[]> = { notes: [], on_chat: [], receipts: [] };
    s.ref.handle = async (events, handler) => {
      seen[handler ?? ""]?.push(...events.map((e) => e.kind));
      return handler === "on_chat" ? events.filter((e) => e.kind === "message").map((e) => ({ kind: "reply", position: e.position, task, body: "yes" })) : [];
    };
    await s.send({ id: "u1", text: "now", owner: true });
    await drained(s, sub!, otherSub!, receiptsSub!);
    expect(await comments(s, task)).toEqual([]);
    expect((await outcomes(s, "reply.outcome"))[0]).toMatchObject({ outcome: "refused", why: expect.stringContaining("another question") });
    expect(seen).toEqual({ notes: [], on_chat: ["message"], receipts: ["reply.outcome"] });
    // A wait on another agent's answer is not the owner's to answer: the owner's unbound reply lands beside it.
    await s.w.q("update core.tasks set waiting_on = $2 where id = $1", [task, JSON.stringify({ kind: "reply", run: "r-ask", wait: "o:reply:p", requester: { kind: "agent", agent, task } })]);
    await s.send({ id: "u2", text: "now", owner: true });
    await drained(s, sub!);
    expect(await comments(s, task)).toHaveLength(1);
  }));

test("a reply attaches the files its module staged for it, once; a say is a reply notice for the owner's event only", () =>
  run(async (s) => {
    const task = await s.w.task(await s.w.agent("asker"), { title: "gets a photo" });
    await s.w.settled(task);
    const stage = (module: string, key: string, text: string) => s.w.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, $2, $3, $4, 'image/jpeg', convert_to($5, 'UTF8'))", [s.w.ws, module, key, `${key}.jpg`, text]);
    await stage("watcher", "message:1:0", "mine");
    // Another module's file under the same key is never this module's to attach.
    await stage("other", "message:2:0", "theirs");
    // A check input the module uploaded stays its check's: a reply naming it attaches and deletes nothing.
    const input = `check-input:${"a".repeat(64)}`;
    await stage("watcher", input, "context");
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.flatMap((e) => [
        { kind: "say", position: e.position, text: `heard ${text(e)}` },
        { kind: "reply", position: e.position, task, body: "the photo", files: ["message:1:0", "message:2:0", input] },
      ]);
    await s.send({ id: "p1", text: "one", owner: true });
    await drained(s, sub);
    expect(await s.w.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [task])).toEqual([{ name: "message:1:0.jpg", text: "mine" }]);
    expect(await s.w.q("select module, key from core.staged_files order by module")).toEqual([{ module: "other", key: "message:2:0" }, { module: "watcher", key: input }]);
    // The other module's key isn't this module's file: the owner hears that a file didn't come through. The say's line names
    // the task the event's reply landed on, so a reply to it threads back there.
    const notices = async () => (await s.w.q("select body->>'text' as text from events.log where kind = 'notice.owner' order by position")).map((r) => r.text);
    expect(await notices()).toEqual([expect.stringContaining("expired before it reached its task"), "heard one"]);
    expect((await s.w.q("select task_id from events.log where kind = 'notice.owner' and body->>'text' = 'heard one'"))[0]?.task_id).toBe(task);
    // Replayed, the event attaches nothing twice and says nothing twice.
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, await s.position("p1"), s.w.owner)).toBeUndefined();
    expect(await s.w.q("select 1 from core.attachments where task_id = $1", [task])).toHaveLength(1);
    expect(await notices()).toHaveLength(2);
    // Someone else's message gets no say.
    await s.send({ id: "n1", text: "two" });
    await drained(s, sub);
    expect(await notices()).toHaveLength(2);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'refused' and why like '%say refused%'")).toHaveLength(1);
  }));

test("a create_task attaches the files its module staged, once, and records omitted or missing files on the task", () =>
  run(async (s) => {
    await s.w.agent("worker");
    const stage = (module: string, key: string, text: string) =>
      s.w.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, $2, $3, $4, 'image/jpeg', convert_to($5, 'UTF8'))", [s.w.ws, module, key, `${key}.jpg`, text]);
    await stage("watcher", "message:11:0", "one");
    // Another module's key of the same shape is never this module's to attach.
    await stage("other", "message:12:0", "theirs");
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.map((e) => ({
        kind: "create_task",
        position: e.position,
        agent: "worker",
        title: "files from the source",
        key: "files:1",
        files: ["message:11:0", "message:12:0", "message:99:0"],
        omitted: [{ name: "big.mov", why: "over 10 MB, the most a task can hold" }],
      }));
    const files = ["message:11:0", "message:12:0", "message:99:0"].map((key) => ({ key, name: `${key}.jpg` }));
    await s.send({ id: "f1", text: "one", data: { files } });
    await drained(s, sub);
    const task = await taskBy(s, "files from the source");
    expect(await s.w.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [task])).toEqual([{ name: "message:11:0.jpg", text: "one" }]);
    expect(await s.w.q("select module, key from core.staged_files order by module")).toEqual([{ module: "other", key: "message:12:0" }]);
    const notes = async () => (await s.w.q("select body from core.comments where task_id = $1 order by at", [task])).map((c) => String(c.body));
    expect(await notes()).toHaveLength(1);
    expect((await notes())[0]).toContain("big.mov: over 10 MB, the most a task can hold");
    expect((await notes())[0]).toContain("message:99:0: the file was no longer available when the task was filed");
    // The task's first input covers both the filing input and the limitation comment, so its first run sees both.
    expect((await s.w.q("select comment_id is not null as comment from core.inputs where task_id = $1 order by revision", [task])).map((i) => i.comment)).toEqual([false, true]);
    // A second filing under the same key comes back as the same task and attaches its new staged file there.
    await stage("watcher", "message:13:0", "two");
    s.ref.handle = async (events) => events.map((e) => ({ kind: "create_task", position: e.position, agent: "worker", title: "again", key: "files:1", files: ["message:13:0"] }));
    await s.send({ id: "f2", text: "two", data: { files: [{ key: "message:13:0", name: "message:13:0.jpg" }] } });
    await drained(s, sub);
    expect(await s.w.q("select id from core.tasks where title = 'files from the source'")).toHaveLength(1);
    expect(await s.w.q("select name from core.attachments where task_id = $1 order by name", [task])).toEqual([{ name: "message:11:0.jpg" }, { name: "message:13:0.jpg" }]);
    // A new filing onto the existing task wakes its assignee with what arrived.
    expect(await notes()).toHaveLength(2);
    expect((await notes()).some((b) => b.includes("Files attached: message:13:0.jpg"))).toBe(true);
  }));

test("a comment attaches its source files once and records omitted or missing files", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const task = await s.w.task(agent, { title: "note files" });
    await s.w.settled(task);
    await s.w.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'watcher', 'message:21:0', 'shot.png', 'image/png', convert_to('shot bytes', 'UTF8'))", [s.w.ws]);
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.map((e) => ({
        kind: "comment",
        position: e.position,
        task,
        body: "the screenshot",
        files: ["message:21:0", "message:99:0"],
        omitted: [{ name: "big.mov", why: "over 10 MB, the most a task can hold" }],
      }));
    await s.send({ id: "cm1", text: "one", data: { files: [{ key: "message:21:0", name: "shot.png" }, { key: "message:99:0", name: "gone.png" }] } });
    await drained(s, sub);
    expect(await s.w.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [task])).toEqual([{ name: "shot.png", text: "shot bytes" }]);
    expect(await s.w.q("select 1 from core.staged_files")).toEqual([]);
    const noteBodies = async () => (await s.w.q("select body from core.comments where task_id = $1 order by at, id", [task])).map((c) => String(c.body));
    const bodies = await noteBodies();
    expect(bodies).toContain("the screenshot");
    expect(bodies.some((b) => b.includes("big.mov") && b.includes("message:99:0"))).toBe(true);
  }));

test("files named by of stay paired with their source module", () =>
  run(
    async (s) => {
      await s.w.agent("worker");
      const bot = await s.readsAs("sub-bot", "watcher");
      await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'otherconn', 'history')", [s.w.ws, bot]);
      await s.w.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'other', 'shared', 'spoof.png', 'image/png', convert_to('spoof bytes', 'UTF8'))", [s.w.ws]);
      const [sub] = await s.subscribe("watcher", [{ handler: "on_chat", filter: { connection: "*", resource: "*" } }]);
      s.ref.handle = async (events) => {
        const a = events.find((e) => e.source === CONN);
        const b = events.find((e) => e.source === "otherconn");
        return a && b
          ? [{ kind: "create_task", position: a.position, agent: "worker", title: "paired files", key: "paired:1", files: ["shared"], of: [a.position, b.position] }]
          : [];
      };
      await s.send(
        { id: "pair-a", text: "from watcher", data: { files: [{ key: "shared", name: "from-a.png" }] } },
        { id: "pair-b", text: "from other", connection: "otherconn", data: { files: [{ key: "other-only", name: "from-b.png" }] } },
      );
      await drained(s, sub!);
      const task = await taskBy(s, "paired files");
      expect(await s.w.q("select 1 from core.attachments where task_id = $1", [task])).toEqual([]);
      expect(await s.w.q("select module, key from core.staged_files order by module")).toEqual([{ module: "other", key: "shared" }]);
      const bodies = (await s.w.q("select body from core.comments where task_id = $1", [task])).map((c) => String(c.body)).join("\n");
      expect(bodies).toContain("shared: the file was no longer available when the task was filed");
    },
    { otherSource: true },
  ));

test("a work pass names a source event whose own delivery has not committed yet: it keeps the event's authority and files, and an event the module may not read stays refused", () =>
  run(
    async (s) => {
      await s.w.agent("worker");
      await s.w.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'watcher', 'm:0', 'shot.png', 'image/png', convert_to('shot bytes', 'UTF8'))", [s.w.ws]);
      const [chat, work] = await s.subscribe("watcher", [
        { handler: "on_chat", filter: { connection: CONN, resource: "*" } },
        { handler: "on_due", filter: { connection: "watcher", resource: "*", kind: ["watcher.due"] } },
      ]);
      // The chat's delivery is held, so its cursor stays before the event.
      await s.w.q("update core.subscriptions set state = 'behind' where id = $1", [chat]);
      s.ref.handle = async (events) => Promise.all(events.map(async (e) => ({ kind: "create_task", position: e.position, agent: "worker", title: `from ${idOf(e)}`, files: ["m:0"], of: [String(await s.position(idOf(e)))] })));
      await s.send({ id: "mine", text: "fix it", owner: true, data: { files: [{ key: "m:0", name: "shot.png" }] } });
      await s.send({ id: "theirs", text: "fix it", connection: "otherconn" });
      const at = await s.position("mine");
      await s.emitOwn("mine");
      await drained(s, work!);
      expect(BigInt((await s.subRow(chat!)).position)).toBeLessThan(at);
      const mine = await taskBy(s, "from mine");
      expect(await s.w.q("select distinct authority from core.inputs where task_id = $1", [mine])).toEqual([{ authority: "owner" }]);
      expect(await s.w.q("select name from core.attachments where task_id = $1", [mine])).toEqual([{ name: "shot.png" }]);
      expect(await s.refused()).toEqual([]);

      await s.emitOwn("theirs");
      await drained(s, work!);
      expect(await s.w.q("select distinct authority from core.inputs where task_id = $1", [await taskBy(s, "from theirs")])).toEqual([{ authority: "external" }]);
      expect(await s.refused()).toEqual([expect.stringContaining("it runs as external")]);
    },
    { otherSource: true },
  ));

test("a reply to an agent's chat lands on its chat task, and names one target", () =>
  run(async (s) => {
    const agent = await s.w.agent("aide");
    const chat = await s.w.task(agent, { title: "Chat with aide" });
    await s.w.settled(chat);
    await channelChat(s.w.q, agent, chat);
    const sub = await s.sub();
    const target = { both: { task: chat }, waited: { wait: "o:reply:q" } } as Record<string, object>;
    s.ref.handle = async (events) => events.map((e) => ({ kind: "reply", position: e.position, agent: "aide", ...target[text(e)], body: text(e) }));
    await s.send({ id: "a1", text: "both", owner: true });
    await s.send({ id: "a2", text: "waited", owner: true });
    await s.send({ id: "a3", text: "hello", owner: true });
    await drained(s, sub);
    expect(await s.w.q("select body, authority from core.comments where task_id = $1 and kind = 'comment'", [chat])).toEqual([{ body: "hello", authority: "owner" }]);
    expect(await s.refused()).toEqual([expect.stringContaining("names one task"), expect.stringContaining("names one task")]);
  }));

// Pass-through wrapper keeps the real client identity for afterCommit while recording query results.
function watchEventReads(store: Store, onRead: (sql: string, rows: unknown[]) => void): Store {
  return {
    ...store,
    tx: <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
      store.tx(async (tx) => {
        const original = tx.query;
        Object.defineProperty(tx, "query", {
          configurable: true,
          writable: true,
          value: async (sql: unknown, values?: unknown[]) => {
            const result: unknown = await Reflect.apply(original, tx, [sql, values]);
            if (typeof sql === "string") {
              const parsed = z.object({ rows: z.array(z.unknown()) }).safeParse(result);
              if (parsed.success) onRead(sql, parsed.data.rows);
            }
            return result;
          },
        });
        try {
          return await fn(tx);
        } finally {
          Object.defineProperty(tx, "query", { configurable: true, writable: true, value: original });
        }
      }),
  };
}

type Held = {
  w: Awaited<ReturnType<typeof world>>;
  hostReboot(id: string): Promise<unknown>;
  router(o?: { maxEvents?: number; budgetMs?: number }): ReturnType<typeof startRouter>;
  position(): Promise<bigint>;
};

// Held before reopen: no runtime router or consumer runs, so a test drives its own pass exactly.
async function held(fn: (h: Held) => Promise<void>) {
  const w = await world({ reopen: { whenOpen: () => new Promise<void>(() => {}), isOpen: () => false } });
  const hostReboot = (id: string) =>
    w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId: `host-reboot:${id}`, kind: "host.reboot", actor: { kind: "system" }, body: { reason: id } }));
  const router = (o: { maxEvents?: number; budgetMs?: number } = {}) =>
    startRouter({ ...w.core.work, store: w.core.store, summonOf: () => undefined, summonsOn: async () => true, signature: () => "" }, o);
  const position = async () => BigInt(String((await w.q("select position from core.subscriptions where owner_kind = 'router'"))[0]?.position ?? 0));
  try {
    await fn({ w, hostReboot, router, position });
  } finally {
    await w.close();
  }
}

test("the router catches up at most its per-pass budget, and the rest on the next pass", () =>
  held(async (h) => {
    // Connector messages reach routing (one transaction each), so maxEvents bounds them per pass.
    const send = (id: string) => h.w.tx((x) => append(x.tx, x.ws, message({ id, text: "hello", owner: true, resource: "dm" })));
    for (let i = 0; i < 5; i++) await send(String(i));
    const router = h.router({ maxEvents: 3, budgetMs: 60_000 });
    await router.pass();
    expect(await h.position()).toBe(3n);
    expect(BigInt(String((await h.w.q("select position from events.heads"))[0]?.position))).toBe(5n);
    await router.pass();
    expect(await h.position()).toBe(5n);
  }));

test("a router pass that cannot advance its checkpoint writes no reach row", () =>
  held(async (h) => {
    await h.w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', 0)", [h.w.ws]);
    await h.hostReboot("0");
    const router = h.router();
    const conn = await h.w.core.store.pool.connect();
    try {
      await conn.query("begin");
      await conn.query("select 1 from core.subscriptions where workspace_id = $1 and owner_kind = 'router' for update", [h.w.ws]);
      await router.pass();
      expect(await h.w.q("select 1 from core.event_reach where workspace_id = $1", [h.w.ws])).toEqual([]);
      await conn.query("commit");
    } finally {
      conn.release();
    }
    await router.pass();
    expect(await h.w.q("select after_position::text as after, through_position::text as through from core.event_reach where workspace_id = $1", [h.w.ws])).toEqual([{ after: "0", through: "1" }]);
  }));

test("the router advances over a no-op burst in bulk, and a module receives the core event behind it", () =>
  held(async (h) => {
    const agent = await h.w.agent("worker");
    const task = await h.w.task(agent, { title: "finish me" });
    // Subscribed before the events, so the module lane reads them once the router's checkpoint moves over them.
    await h.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_task", filter: { connection: "core", resource: "*", kind: ["task.done"] } }]));
    const sub = z.string().parse((await h.w.q("select id from core.subscriptions where module = 'watcher' and handler = 'on_task'"))[0]?.id);
    // The security source announces a finding as a connector event (with an empty externalId), which routeOne has nothing to route.
    await h.w.tx(async (x) => {
      for (let i = 0; i < 1000; i++) {
        await append(x.tx, x.ws, {
          source: "security",
          sourceId: `security.finding:${i}`,
          kind: "security.finding",
          actor: { kind: "connector", connection: "security", externalId: "", attestedOwner: false },
          body: { id: `finding:${i}`, resource: "repo:product", data: { target: "repo:product" } },
        });
      }
      await append(x.tx, x.ws, {
        source: "core",
        sourceId: `task.done:${task}`,
        kind: "task.done",
        actor: { kind: "system" },
        taskId: task,
        body: { number: 1, data: { holds_write: false, reported: false, last_run: "done", last_why: null }, labels: [], filings: [] },
      });
    });
    const head = BigInt(String((await h.w.q("select position from events.heads"))[0]?.position));
    const router = h.router({ budgetMs: 60_000 });
    const txs = spyOn(h.w.core.store, "tx");
    let transactions = 0;
    try {
      await router.pass();
      transactions = txs.mock.calls.length;
    } finally {
      txs.mockRestore();
    }
    // A handful of bounded batches move the checkpoint over the no-op burst and the core event, not one transaction per event.
    expect(await h.position()).toBe(head);
    expect(transactions).toBeLessThan(10);
    // Module delivery reads only to the router checkpoint: the core event is delivered once it has moved.
    const delivered: Delivered[][] = [];
    const consumer = startConsumer(h.w.core.store, h.w.core.work, {
      clock: dueClock(h.w.core.store.pool, { tickMs: 60_000 }),
      ports: {
        workspace: h.w.ws,
        subscribers: { handle: async (_module, _handler, events) => (delivered.push(events), []) },
        callsOf: () => ({ tools: {} }),
      },
    });
    try {
      await consumer.pass();
    } finally {
      await consumer.close();
    }
    expect(BigInt(String((await h.w.q("select position from core.subscriptions where id = $1", [sub]))[0]?.position))).toBe(head);
    expect(delivered.flat().map((e) => [e.kind, e.taskId])).toEqual([["task.done", task]]);
  }));

test("the router pages large no-op bodies without skipping the next routed message", () =>
  held(async (h) => {
    const large = "x".repeat(600_000);
    await h.w.tx(async (x) => {
      for (const index of [1, 2]) {
        await append(x.tx, x.ws, {
          source: "security",
          sourceId: `security.finding:large:${index}`,
          kind: "security.finding",
          actor: { kind: "connector", connection: "security", externalId: "", attestedOwner: false },
          body: { id: `finding:large:${index}`, resource: "repo:product", data: { target: "repo:product" }, text: large },
        });
      }
      await append(x.tx, x.ws, {
        source: "security",
        sourceId: "security.finding:oversized",
        kind: "security.finding",
        actor: { kind: "connector", connection: "security", externalId: "", attestedOwner: false },
        body: { id: "finding:oversized", resource: "repo:product", data: { target: "repo:product" }, text: "x".repeat(1_200_000) },
      });
    });
    await h.w.tx((x) => append(x.tx, x.ws, message({ id: "after-large", text: "hello", owner: true, resource: "dm" })));
    const head = BigInt(String((await h.w.q("select position from events.heads"))[0]?.position));
    const reads: number[] = [];
    const store = watchEventReads(h.w.core.store, (sql, rows) => {
      if (!sql.includes('source_id as "sourceId"')) return;
      reads.push(Buffer.byteLength(JSON.stringify(rows.map((row) => z.object({ body: z.unknown() }).parse(row).body))));
    });
    const router = startRouter({ ...h.w.core.work, store, summonOf: () => undefined, summonsOn: async () => true, signature: () => "" }, { budgetMs: 60_000 });
    await router.pass();
    expect(await h.position()).toBe(head);
    // The byte budget keeps any full-row read under 1.5 MB, even with a body larger than the 1 MiB page budget.
    expect(reads.some((bytes) => bytes > 1_000_000)).toBe(true);
    expect(Math.max(...reads)).toBeLessThan(1_500_000);
  }));
test("module lanes deliver already-routed events while the pass's route is still blocked", () =>
  held(async (h) => {
    // Subscribed before the events, so the lane has them behind its cursor once the router's checkpoint moves over them.
    await h.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_core", filter: { connection: "core", resource: "*" } }]));
    const start = BigInt(String((await h.w.q("select position from events.heads"))[0]?.position ?? 0));
    for (let i = 0; i < 10; i++) await h.hostReboot(String(i));
    // Half-way through a backlog: the lane can deliver the five already routed while this pass's route stays blocked.
    const routed = start + 5n;
    const head = start + 10n;
    await h.w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', $2)", [h.w.ws, routed.toString()]);
    const sub = z.string().parse((await h.w.q("select id from core.subscriptions where module = 'watcher' and handler = 'on_core'"))[0]?.id);
    const delivered: Delivered[][] = [];
    let routeStarted = false;
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const consumer = startConsumer(h.w.core.store, h.w.core.work, {
      clock: dueClock(h.w.core.store.pool, { tickMs: 60_000 }),
      route: {
        due: () => "select 1",
        pass: async () => {
          routeStarted = true;
          await blocked;
        },
      },
      ports: {
        workspace: h.w.ws,
        subscribers: { handle: async (_module, _handler, events) => (delivered.push(events), []) },
        callsOf: () => ({ tools: {} }),
      },
    });
    await until("the module lane to deliver while the route is still blocked", async () => routeStarted && String((await h.w.q("select position from core.subscriptions where id = $1", [sub]))[0]?.position) === routed.toString());
    release();
    await consumer.close();
    expect(delivered.flat()).toHaveLength(5);
    expect(String((await h.w.q("select position from events.heads"))[0]?.position)).toBe(head.toString());
  }));

// A drain starts nothing: a module lane's pass queued behind its running one never begins once the consumer closes.
test("closing the consumer never starts a module lane's queued pass", () =>
  held(async (h) => {
    await h.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_core", filter: { connection: "core", resource: "*" } }]));
    await h.hostReboot("0");
    const head = String((await h.w.q("select position from events.heads"))[0]?.position);
    await h.w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', $2)", [h.w.ws, head]);
    const pool = h.w.core.store.pool;
    const query = pool.query.bind(pool);
    let listed = 0;
    let lanePasses = 0;
    const spy = spyOn(pool, "query").mockImplementation((async (...a: Parameters<typeof query>) => {
      const sql = String(a[0]);
      if (sql.includes("and module = $2 order by handler")) lanePasses++;
      const r = await query(...a);
      if (sql.startsWith("select distinct s.module")) listed++;
      return r;
    }) as never);
    let handling = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const consumer = startConsumer(h.w.core.store, h.w.core.work, {
      clock: dueClock(h.w.core.store.pool, { tickMs: 60_000 }),
      ports: {
        workspace: h.w.ws,
        subscribers: { handle: async () => ((handling = true), await gate, []) },
        callsOf: () => ({ tools: {} }),
      },
    });
    try {
      // The pass's closing kick finds the lane busy in its handler, so one more lane pass waits behind it.
      await until("the lane to be handling and the pass to kick it again", async () => handling && listed >= 2);
      await new Promise((r) => setImmediate(r));
    } finally {
      const closed = consumer.close();
      release();
      await closed;
      spy.mockRestore();
    }
    expect(lanePasses).toBe(1);
  }));

// A close stops intake before it waits: the running pass routes more but kicks no lane, and a replay after it is refused.
test("a closing consumer kicks no lane from its running pass and admits no replay", () =>
  held(async (h) => {
    await h.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_core", filter: { connection: "core", resource: "*" } }]));
    const start = BigInt(String((await h.w.q("select position from events.heads"))[0]?.position ?? 0));
    for (let i = 0; i < 10; i++) await h.hostReboot(String(i));
    const routed = start + 5n;
    await h.w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', $2)", [h.w.ws, routed.toString()]);
    const sub = z.string().parse((await h.w.q("select id from core.subscriptions where module = 'watcher' and handler = 'on_core'"))[0]?.id);
    const delivered: Delivered[][] = [];
    let routeStarted = false;
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const consumer = startConsumer(h.w.core.store, h.w.core.work, {
      clock: dueClock(h.w.core.store.pool, { tickMs: 60_000 }),
      route: {
        due: () => "select 1",
        pass: async () => {
          routeStarted = true;
          await blocked;
          // While the consumer closes, the route catches up to the head and a second module subscribes: neither gets a lane pass.
          await h.w.q("update core.subscriptions set position = (select position from events.heads) where owner_kind = 'router'");
          await h.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "late", [{ handler: "on_core", filter: { connection: "core", resource: "*" } }]));
          await h.w.q("update core.subscriptions set position = $1 where module = 'late'", [start.toString()]);
        },
      },
      ports: {
        workspace: h.w.ws,
        subscribers: { handle: async (_module, _handler, events) => (delivered.push(events), []) },
        callsOf: () => ({ tools: {} }),
      },
    });
    let replayed: unknown;
    try {
      await until("the lane to deliver the routed half", async () => routeStarted && String((await h.w.q("select position from core.subscriptions where id = $1", [sub]))[0]?.position) === routed.toString());
    } finally {
      const closed = consumer.close();
      replayed = await consumer.replay(h.w.ws, sub, start + 1n, h.w.owner);
      release();
      await closed;
      // Waits for any lane the closing pass started, so a late one shows in what was delivered.
      await consumer.pass();
    }
    expect(replayed).toMatchObject({ code: "unavailable" });
    expect(delivered.flat()).toHaveLength(5);
  }));

// A quiet consumer pass costs the same whatever the number of caught-up readers: two module listings and one agent listing,
// with no lock or ceiling read for a subscription that has nothing routed past it.
async function quiet(h: Held, n: number) {
  const agent = await h.w.agent("reader");
  for (let i = 0; i < n; i++) {
    const task = await h.w.task(agent, { title: `standing ${i}` });
    await h.w.q("insert into core.subscriptions (workspace_id, agent_id, task_id) values ($1, $2, $3)", [h.w.ws, agent, task]);
  }
  for (let i = 0; i < n; i++) await h.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, `mod${i}`, [{ handler: "on_core", filter: { connection: "core", resource: "*" } }]));
  const head = String((await h.w.q("select position from events.heads"))[0]?.position);
  await h.w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', $2)", [h.w.ws, head]);
  await h.w.q("update core.subscriptions set position = $1 where owner_kind <> 'router'", [head]);
  return agent;
}
const quietConsumer = (h: Held, handle: Handle = async () => []) =>
  startConsumer(h.w.core.store, h.w.core.work, { clock: dueClock(h.w.core.store.pool, { tickMs: 60_000 }), ports: { workspace: h.w.ws, subscribers: { handle: async (_m, hd, events) => handle(events, hd) }, callsOf: () => ({ tools: {} }) } });

for (const n of [3, 30])
  test(`an idle consumer pass issues three commands with ${n} caught-up agent subscriptions and module groups`, () =>
    held(async (h) => {
      await quiet(h, n);
      const consumer = quietConsumer(h);
      try {
        await consumer.pass();
        const store = h.w.core.store;
        const queries = spyOn(store.pool, "query");
        const txs = spyOn(store, "tx");
        try {
          await consumer.pass();
          expect(queries.mock.calls.length).toBe(3);
          expect(txs.mock.calls.length).toBe(0);
        } finally {
          queries.mockRestore();
          txs.mockRestore();
        }
      } finally {
        await consumer.close();
      }
    }));

test("an event whose notification was missed is delivered on the due check, and only the lagging subscription is locked", () =>
  held(async (h) => {
    const agent = await quiet(h, 5);
    const store = h.w.core.store;
    // Nothing is ever notified: only the due check runs.
    const listen = spyOn(store, "listen").mockImplementation(async () => ({ close: async () => undefined }));
    const router = h.router();
    const consumer = startConsumer(store, h.w.core.work, { clock: dueClock(h.w.core.store.pool, { tickMs: 200 }), route: router });
    const locks: string[] = [];
    const tx = store.tx.bind(store);
    const txs = spyOn(store, "tx").mockImplementation((async (fn: (t: Tx) => Promise<unknown>) =>
      tx(async (t) => {
        const query = t.query.bind(t);
        Object.defineProperty(t, "query", { configurable: true, writable: true, value: async (...a: Parameters<typeof query>) => (String(a[0]).includes("for update of s") && locks.push(String(a[1]?.[1])), query(...a)) });
        return fn(t);
      })) as never);
    try {
      // One subscription falls behind: a new message for it, which the router routes on the check.
      const lagging = z.string().parse((await h.w.q("select id from core.subscriptions where agent_id = $1 order by id limit 1", [agent]))[0]?.id);
      await h.w.q("update core.subscriptions set sources = $2 where id = $1", [lagging, [CONN]]);
      await h.w.tx((x) => append(x.tx, x.ws, message({ id: "missed", text: "hello", resource: "dm" })));
      // Every other reader has already passed it.
      await h.w.q("update core.subscriptions set position = (select position from events.heads) where owner_kind <> 'router' and id <> $1", [lagging]);
      await until("the due check delivers it", async () => (await h.w.q("select 1 from core.inputs where key like 'event:%'")).length === 1);
      expect([...new Set(locks)]).toEqual([lagging]);
    } finally {
      txs.mockRestore();
      listen.mockRestore();
      await consumer.close();
    }
  }));

// Closing another module's task by key is open to every tier; an owner filing (an adoption) and a notice to the owner are the
// owner's own voice, which a module whose words can't reach the owner (third-party) never has.
test("a module without the owner's voice closes a labelled task by key, and is refused an adoption as the owner and a notify", () =>
  run(
    async (s) => {
      const worker = await s.w.agent("worker");
      const sub = await s.sub();
      const waiting = await s.w.task(worker, { title: "waiting on Marc" });
      const adopted = await s.w.task(worker, { title: "waiting on Ada" });
      await s.w.q("update core.tasks set labels = '{waiting-on}' where id = any($1)", [[waiting, adopted]]);
      await s.w.q("insert into core.task_markers (workspace_id, marker, task_id, filer, role) values ($1, 'loop:1', $2, 'open-loops', 'owner')", [s.w.ws, waiting]);
      s.ref.handle = async (events) =>
        events.flatMap((e) => [
          { kind: "close_keyed", position: e.position, key: "loop:1", as: "done", body: "Marc answered." },
          { kind: "create_task", position: e.position, agent: "worker", title: "adopt", key: "adopt:1", attach: { task: adopted }, role: "owner" },
          { kind: "notify", position: e.position, notice: { kind: "info", text: "Something for the owner." } },
        ]);
      await s.send({ id: "m1" });
      await drained(s, sub);
      expect(await s.status(waiting)).toBe("done");
      expect(await s.w.q("select 1 from core.task_markers where marker = 'adopt:1'")).toEqual([]);
      expect(await s.refused()).toEqual([expect.stringContaining("only an official or local module makes"), expect.stringContaining("notify refused")]);
    },
    { ownerVoice: false, closesLabelled: ["waiting-on"] },
  ));
