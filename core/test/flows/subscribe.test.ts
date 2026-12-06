import { expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { append, prune } from "../../src/events/index.ts";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { whyNot } from "../../src/sources/index.ts";
import { close, matches, resync, Selector, syncModuleSubscriptions, syncRoutineSubscription, type Delivered } from "../../src/work/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { world } from "../fixture.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../sources-fixture.ts";

setDefaultTimeout(30_000);
const CONN = "attesting";

type Handle = (events: Delivered[], handler?: string) => Promise<unknown>;
async function setup() {
  const sent: { tool: string; args: unknown }[] = [];
  const executor: Executor = { execute: async (c) => (sent.push({ tool: c.tool, args: c.args }), { outcome: "delivered", result: { ok: true } }) };
  const handled: Delivered[][] = [];
  const ref: { handle: Handle; calls: { as?: string; tools: Record<string, string[]> } } = { handle: async () => [], calls: { tools: {} } };
  const base = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  const w = await world({
    executor,
    sources: { loaded: [{ module: "watcher", connection: CONN, decl: testDecl(), reads: ["history"] }], calls: base.calls, vault: memVault() },
    consumer: {
      subscribers: { handle: async (_m, h, events) => (handled.push(events), ref.handle(events, h)) },
      callsOf: () => ref.calls,
    },
  });
  const post = (m: { id: string; text?: string; owner?: boolean; connection?: string }) =>
    w.tx((x) => {
      const connection = m.connection ?? CONN;
      const body = { id: m.id, kind: "message", resource: "C1", text: m.text ?? m.id, author: m.owner ? "UOWNER" : "U9", connection, ...(m.owner === undefined ? {} : { from_owner: m.owner }) };
      return append(x.tx, x.ws, { source: connection, sourceId: m.id, kind: "message", actor: { kind: "connector", connection, externalId: body.author, attestedOwner: m.owner === true && connection === CONN }, body });
    });
  const position = async (id: string) => BigInt((await w.q("select position from events.log where source_id = $1", [id]))[0].position);
  const sub = async () => {
    await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]));
    return z.string().parse((await w.q("select id from core.subscriptions where module = 'watcher'"))[0]?.id);
  };
  const subRow = async (id: string) => (await w.q("select position, state, tries from core.subscriptions where id = $1", [id]))[0];
  const head = async () => BigInt((await w.q("select position from events.heads"))[0].position);
  return { w, sent, handled, ref, post, position, sub, subRow, head };
}
type S = Awaited<ReturnType<typeof setup>>;
async function run(fn: (s: S) => Promise<void>) {
  const s = await setup();
  try {
    await fn(s);
  } finally {
    await s.w.close();
  }
}
const ids = (events: Delivered[]) => events.map((e) => z.object({ id: z.string() }).parse(e.body).id);
const inputsOf = (s: S, task: TaskId) => s.w.q("select key, authority, body, tools from core.inputs where task_id = $1 and key is not null and key not like 'missed:%' order by revision", [task]);
// Passes until the subscription has read up to the log's head.
const drained = async (s: S, sub: string) => {
  for (let i = 0; i < 20; i++) {
    await s.w.core.pass();
    if (BigInt((await s.subRow(sub)).position) >= (await s.head())) return;
  }
  throw new Error("the subscription never caught up");
};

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
    await s.post({ id: "a1" });
    await s.post({ id: "a2" });
    await drained(s, sub);
    expect(s.handled.length).toBeGreaterThanOrEqual(2);
    const inputs = await inputsOf(s, task);
    // One input per event, whatever batches the two passes made.
    expect(inputs.map((i) => String(i.key).split(":").slice(0, 3).join(":"))).toEqual([`sub:${sub}:${await s.position("a1")}`, `sub:${sub}:${await s.position("a2")}`]);
    expect(BigInt((await s.w.db.owner.pool.query("select last_value from public.fail_seq")).rows[0].last_value)).toBeGreaterThan(1n);
  }));

test("a subscriber's call is authorized like an agent's", () =>
  run(async (s) => {
    const bot = await s.w.agent("sub-bot", false, "watcher");
    await s.w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, 'post', 'write'), ($1, $2, 'nogrant', 'write')", [s.w.ws, CONN]);
    await s.w.q("insert into core.tools (workspace_id, connection, tool, access, needs_owner) values ($1, $2, 'ownerpost', 'write', true)", [s.w.ws, CONN]);
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'post'), ($1, $2, $3, 'ownerpost')", [s.w.ws, bot, CONN]);
    s.ref.calls = { as: "sub-bot", tools: { [CONN]: ["post", "ownerpost", "nogrant"] } };
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.flatMap((e) => {
        const id = z.object({ id: z.string() }).parse(e.body).id;
        if (id === "o1") return [{ kind: "call", position: e.position, connection: CONN, tool: "post", args: { n: 1 } }, { kind: "call", position: e.position, connection: CONN, tool: "ownerpost", args: { n: 2 } }, { kind: "call", position: e.position, connection: CONN, tool: "nogrant", args: {} }];
        return [{ kind: "call", position: e.position, connection: CONN, tool: "ownerpost", args: { n: 3 } }];
      });
    await s.post({ id: "o1", owner: true });
    await s.post({ id: "x1", owner: false });
    await drained(s, sub);
    expect(s.sent.map((x) => x.tool)).toEqual(["post", "ownerpost"]);
    const refused = await s.w.q("select why from core.dispositions where outcome = 'refused' order by at");
    expect(refused.map((r) => String(r.why))).toEqual([expect.stringContaining("nogrant refused (not_granted)"), expect.stringContaining("ownerpost refused")]);
    // A re-run batch files nothing new: each call keeps its effect key.
    await s.w.q("update core.subscriptions set position = 0 where id = $1", [sub]);
    await drained(s, sub);
    expect(s.sent).toHaveLength(2);
    // A call bound to a position outside its batch, or a tool outside `calls`, refuses the batch.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: String(BigInt(e.position) + 100n), connection: CONN, tool: "post", args: {} }));
    await s.post({ id: "o2", owner: true });
    await drained(s, sub);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "elsewhere", args: {} }));
    await s.post({ id: "o3", owner: true });
    await drained(s, sub);
    const poison = await s.w.q("select source_id, why from core.dispositions where outcome = 'poison' order by at");
    expect(poison.map((p) => [p.source_id, String(p.why).includes(p.source_id === "o2" ? "not in its batch" : "not in module watcher's calls")])).toEqual([["o2", true], ["o3", true]]);
    expect(s.sent).toHaveLength(2);
  }));

test("poison event is isolated and skipped visibly", () =>
  run(async (s) => {
    const sub = await s.sub();
    const ok = new Set<string>();
    s.ref.handle = async (events) => {
      if (ids(events).includes("e5")) throw new Error("cannot parse e5");
      for (const id of ids(events)) ok.add(id);
      return [];
    };
    for (let i = 1; i <= 10; i++) await s.post({ id: `e${i}` });
    await drained(s, sub);
    expect([...ok].sort()).toEqual(["e1", "e10", "e2", "e3", "e4", "e6", "e7", "e8", "e9"]);
    const poison = await s.w.q("select position, source_id, why from core.dispositions where outcome = 'poison'");
    expect(poison).toHaveLength(1);
    expect(poison[0]?.source_id).toBe("e5");
    expect(BigInt((await s.subRow(sub)).position)).toBeGreaterThanOrEqual(await s.position("e10"));
  }));

test("replay re-delivers one poisoned event once", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const task = await s.w.task(agent);
    const sub = await s.sub();
    let broken = true;
    s.ref.handle = async (events) => {
      if (broken) throw new Error("down");
      return events.map((e) => ({ kind: "enqueue", position: e.position, agent: "worker", task, body: {} }));
    };
    await s.post({ id: "p1" });
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison'")).toHaveLength(1);
    broken = false;
    const at = await s.position("p1");
    const before = s.handled.length;
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, at, s.w.owner)).toBeUndefined();
    expect(s.handled.length - before).toBe(1);
    expect((await inputsOf(s, task)).map((i) => String(i.key).replace(/:r[0-9a-f-]{36}:/, ":r:"))).toEqual([`sub:${sub}:${at}:r:0`]);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'replayed'")).toHaveLength(1);
  }));

test("expired replay window shows resync", () =>
  run(async (s) => {
    const agent = await s.w.agent("reader");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, agent, CONN]);
    const task = await s.w.task(agent);
    await s.w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, $4)", [s.w.ws, agent, task, [CONN]]);
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where task_id = $1", [task]))[0]?.id);
    // The router reads the first events; then retention removes them before the reader sees them.
    await s.w.q("update core.subscriptions set state = 'behind' where id = $1", [sub]);
    await s.post({ id: "g1" });
    await s.post({ id: "g2" });
    await s.w.core.pass();
    await prune(s.w.core.store, s.w.ws, new Date(Date.now() + 60_000));
    await s.w.q("update core.subscriptions set state = 'active' where id = $1", [sub]);
    await s.post({ id: "g3" });
    await s.w.core.pass();
    expect((await s.subRow(sub)).state).toBe("behind");
    expect(await inputsOf(s, task)).toEqual([]);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'window_expired' and resolved_at is null")).toHaveLength(1);
    expect(await s.w.tx((x) => resync(x, sub, s.w.owner))).toBeUndefined();
    const missed = await s.w.q("select body from core.inputs where task_id = $1 and key like 'missed:%'", [task]);
    expect(missed).toHaveLength(1);
    await s.w.core.pass();
    expect((await inputsOf(s, task)).map((i) => z.object({ body: z.object({ id: z.string() }) }).parse(i.body).body.id)).toEqual(["g3"]);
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
    await s.post({ id: "w1", text: "cc nobody", owner: true, connection: "plain" });
    await s.post({ id: "w2" });
    await drained(s, sub);
    await s.w.q(
      "insert into core.dispositions (workspace_id, subject_kind, subject, position, source_id, outcome, why) values ($1, 'event', $2, 1, 'h1', 'held', 'held: 00000000-0000-0000-0000-000000000001')",
      [s.w.ws, CONN],
    );
    const find = (q: string) => s.w.core.store.tx((tx) => whyNot(tx, s.w.ws, q, { limit: 10 }));
    expect((await find("unattested")).map((r) => r.outcome)).toEqual(["refused"]);
    expect((await find("held")).map((r) => r.outcome)).toEqual(["held"]);
    expect((await find("exploded")).map((r) => r.outcome)).toEqual(["poison"]);
    expect((await find("exploded"))[0]?.event?.kind).toBe("message");
  }));

const routineTask = async (s: S, key: string): Promise<{ agent: AgentId; task: TaskId }> => {
  const agent = await s.w.agent(key);
  await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, agent, CONN]);
  return { agent, task: await s.w.task(agent, { title: `routine ${key}` }) };
};
const filter = Selector.parse({ connection: CONN, kind: ["message"], contains: ["invoice"] });
const routineIds = async (s: S, task: TaskId) => (await inputsOf(s, task)).map((i) => z.object({ body: z.object({ id: z.string() }) }).parse(i.body).body.id);

test("an event routine wakes its agent with the matching events", () =>
  run(async (s) => {
    const r = await routineTask(s, "biller");
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "billing.invoices", agent: r.agent, task: r.task, filter, paused: false }));
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.post({ id: "i2", text: "lunch?" });
    await s.w.core.pass();
    expect(await routineIds(s, r.task)).toEqual(["i1"]);
    // With schedules, its input waits for the schedule's next slot.
    const later = await routineTask(s, "batcher");
    const slot = new Date(Date.now() + 3_600_000);
    const sched = (await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{\"title\":\"b\"}', '0 * * * *', 'UTC', $3) returning id", [s.w.ws, later.agent, slot]))[0].id;
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "billing.batch", agent: later.agent, task: later.task, filter, paused: false, schedule: sched }));
    await s.post({ id: "i3", text: "invoice 3" });
    await s.w.core.pass();
    expect(await routineIds(s, later.task)).toEqual(["i3"]);
    const pending = await s.w.pending(later.agent, later.task);
    expect(new Date(pending.due_at).getTime()).toBeGreaterThanOrEqual(slot.getTime() - 1000);
  }));

test("a paused third-party event routine delivers nothing", () =>
  run(async (s) => {
    const r = await routineTask(s, "vendor-bot");
    const recipe = [`${CONN}.history`];
    await s.w.q("update core.tasks set tools = $2 where id = $1", [r.task, [`${CONN}.history`, `${CONN}.post`]]);
    const sync = (paused: boolean) => s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "vendor.watch", agent: r.agent, task: r.task, filter, paused, tools: recipe }));
    await sync(true);
    await s.post({ id: "v1", text: "invoice while paused" });
    await s.w.core.pass();
    expect(await routineIds(s, r.task)).toEqual([]);
    await sync(false);
    await s.post({ id: "v2", text: "invoice after install" });
    await s.w.core.pass();
    expect(await routineIds(s, r.task)).toEqual(["v2"]);
    // The recipe's event input carries its tools: the work item's scope is the intersection with the task's.
    expect((await inputsOf(s, r.task))[0]?.tools).toEqual(recipe);
  }));

test("only a designated read tool exposes a connection's events", () =>
  run(async (s) => {
    const a = await s.w.agent("reader-a");
    const b = await s.w.agent("reader-b");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history'), ($1, $4, $3, 'post'), ($1, $4, $3, 'channels')", [s.w.ws, a, CONN, b]);
    const ta = await s.w.task(a);
    const tb = await s.w.task(b);
    await s.w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, $5), ($1, $4, $6, $5)", [s.w.ws, a, ta, b, [CONN], tb]);
    await s.post({ id: "r1" });
    await s.w.core.pass();
    expect((await inputsOf(s, ta)).length).toBe(1);
    expect(await inputsOf(s, tb)).toEqual([]);
    // A replay keeps the live pass's eligibility: B is never handed this connection's events.
    const subB = z.string().parse((await s.w.q("select id from core.subscriptions where task_id = $1", [tb]))[0]?.id);
    expect(await s.w.core.subscriptions.replay(s.w.ws, subB, await s.position("r1"), s.w.owner)).toMatchObject({ code: "not_deliverable" });
    await s.w.q("delete from core.grants where agent_id = $1", [a]);
    await s.post({ id: "r2" });
    await s.w.core.pass();
    expect((await inputsOf(s, ta)).length).toBe(1);
  }));

test("a module reads task ends by number and enqueues to an agent's standing task", () =>
  run(async (s) => {
    const agent = await s.w.agent("tracker");
    const standing = await s.w.task(agent, { title: "standing" });
    // The standing task comes through the supported path: the agent's event routine.
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "tracker.watch", agent, task: standing, filter: { connection: "nothing", resource: "*" }, paused: false }));
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_task", filter: { connection: "core", resource: "*", kind: ["task.done"] } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher'"))[0]?.id);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "enqueue", position: e.position, agent: "tracker", body: { done: e.body } }));
    const other = await s.w.agent("doer");
    const t = await s.w.task(other, { title: "finish me" });
    await s.w.tx((x) => close(x, t, "done", s.w.owner));
    await drained(s, sub);
    const seen = s.handled.flat();
    expect(seen.map((e) => [e.kind, e.taskId])).toEqual([["task.done", t]]);
    const number = Number((await s.w.q("select number from core.tasks where id = $1", [t]))[0].number);
    expect(seen[0]?.body).toEqual({ number });
    const created = await s.w.q("select body from events.log where kind = 'task.created' and task_id = $1", [t]);
    expect(created.map((e) => e.body)).toEqual([{ number, markers: [] }]);
    const inputs = await s.w.q("select body from core.inputs where task_id = $1 and key like 'sub:%'", [standing]);
    expect(inputs.map((i) => i.body)).toEqual([{ kind: "subscriber", module: "watcher", position: seen[0]?.position, body: { done: { number } } }]);
  }));

test("a batch of N enqueues to an idle agent gives one run", () =>
  run(async (s) => {
    const agent = await s.w.agent("batcher");
    const task = await s.w.task(agent, { title: "standing" });
    await s.w.settled(task);
    const sub = await s.sub();
    await drained(s, sub);
    // A module comment in the middle holds its spawn too.
    s.ref.handle = async (events) => events.flatMap((e, i) => [{ kind: "enqueue", position: e.position, agent: "batcher", task, body: {} }, ...(i === 0 ? [{ kind: "comment", position: e.position, task, body: "noted" }] : [])]);
    // All five land before the consumer's next pass, so they arrive as one batch.
    await s.w.tx(async (x) => {
      for (let i = 1; i <= 5; i++) {
        const body = { id: `b${i}`, kind: "message", resource: "C1", text: `b${i}`, author: "U9", connection: CONN };
        await append(x.tx, x.ws, { source: CONN, sourceId: `b${i}`, kind: "message", actor: { kind: "connector", connection: CONN, externalId: "U9", attestedOwner: false }, body });
      }
    });
    await drained(s, sub);
    expect(s.handled.at(-1)?.length).toBe(5);
    await s.w.settled(task, 2);
    const attempts = await s.w.attempts(task);
    expect(attempts).toHaveLength(2);
    const item = await s.w.q("select from_rev, to_rev from core.work_items where task_id = $1 order by to_rev desc limit 1", [task]);
    const owed = await s.w.q("select revision from core.inputs where task_id = $1 and key like 'sub:%' order by revision", [task]);
    expect(owed).toHaveLength(5);
    expect(BigInt(item[0].from_rev)).toBeLessThan(BigInt(owed[0].revision));
    expect(BigInt(item[0].to_rev)).toBe(BigInt(owed[4].revision));
    expect(await s.w.q("select 1 from core.comments where task_id = $1 and body = 'noted'", [task])).toHaveLength(1);
  }));

test("kernel events reach only a core subscription, and only the task lifecycle", () =>
  run(async (s) => {
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "any", filter: { connection: "*", resource: "*" } }, { handler: "kernel", filter: { connection: "core", resource: "*" } }]));
    const ids = await s.w.q("select id from core.subscriptions where module = 'watcher'");
    const seen: Record<string, string[]> = { any: [], kernel: [] };
    s.ref.handle = async (events, handler) => {
      seen[handler ?? ""]?.push(...events.map((e) => e.kind));
      return [];
    };
    const agent = await s.w.agent("doer");
    const t = await s.w.task(agent, { title: "finish me" });
    await s.w.settled(t);
    await s.w.tx((x) => close(x, t, "done", s.w.owner));
    for (const r of ids) await drained(s, z.string().parse(r.id));
    expect(seen.any).toEqual([]);
    expect(seen.kernel).toEqual(["task.created", "task.done"]);
  }));

test("a reply speaks only for an attested owner's event and only to the wait it names", () =>
  run(async (s) => {
    const agent = await s.w.agent("asker");
    const task = await s.w.task(agent, { title: "asks the owner" });
    await s.w.settled(task);
    const waiting = { kind: "reply", run: "r-ask", wait: "o:reply:q", requester: { kind: "owner" } };
    await s.w.q("update core.tasks set status = 'waiting_owner', waiting_on = $2 where id = $1", [task, JSON.stringify(waiting)]);
    const sub = await s.sub();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "reply", position: e.position, task, wait: (e.body as { text: string }).text === "stale" ? "o:reply:old" : "o:reply:q", body: "yes" }));
    await s.post({ id: "n1", text: "now" });
    await s.post({ id: "s1", text: "stale", owner: true });
    await drained(s, sub);
    const refused = await s.w.q("select why from core.dispositions where outcome = 'refused' order by at");
    expect(refused.map((r) => String(r.why))).toEqual([expect.stringContaining("does not carry the owner's authority"), expect.stringContaining("no longer waits on o:reply:old")]);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [task])).toEqual([]);
    await s.post({ id: "o1", text: "now", owner: true });
    await drained(s, sub);
    const said = await s.w.q("select authority, author from core.comments where task_id = $1", [task]);
    expect(said).toEqual([{ authority: "owner", author: expect.objectContaining({ kind: "connector", attestedOwner: true }) }]);
    expect((await s.w.q("select status, waiting_on from core.tasks where id = $1", [task]))[0]).toEqual({ status: "open", waiting_on: null });
  }));

test("module code reads a source only as its owner or through a designated read grant; emitted events by producer", () =>
  run(async (s) => {
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "chat", filter: { connection: CONN, resource: "*" } }, { handler: "notes", filter: { connection: "watcher", resource: "*", kind: ["note.made"] } }]));
    const sub = await s.sub();
    const ids = (await s.w.q("select id from core.subscriptions where module = 'other'")).map((r) => z.string().parse(r.id));
    const got: Record<string, string[]> = { chat: [], notes: [], on_chat: [] };
    s.ref.handle = async (events, handler) => {
      got[handler ?? ""]?.push(...events.map((e) => e.kind));
      return handler === "on_chat" ? events.map((e) => ({ kind: "emit", position: e.position, event: "note.made", body: { from: e.position } })) : [];
    };
    await s.post({ id: "g1" });
    await drained(s, sub);
    for (const id of ids) await drained(s, id);
    // The owner of the source reads it; another module with no read grant does not, but gets the owner's emitted note.
    expect(got).toEqual({ on_chat: ["message"], chat: [], notes: ["note.made"] });
    const reader = await s.w.agent("reader");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, reader, CONN]);
    s.ref.calls = { as: "reader", tools: {} };
    await s.post({ id: "g2" });
    await drained(s, sub);
    for (const id of ids) await drained(s, id);
    expect(got.chat).toEqual(["message"]);
  }));
