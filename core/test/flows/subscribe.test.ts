import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { append, prune } from "../../src/events/index.ts";
import { TaskId, type AgentId, type WorkspaceId } from "../../src/kinds/index.ts";
import type { Tx } from "../../src/store/index.ts";
import { sourcesRetention, whyNot } from "../../src/sources/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { assign, close, closeRetiredRoutineTasks, dropParked, enqueue, conversationChat, filerModule, matches, moduleOwnsEvent, parkSubscriptions, resync, retractRoutineSubscriptions, Selector, syncModuleSubscriptions, syncRoutineSubscription, wake, HandlerBreach, HandlerRetry, type Delivered } from "../../src/work/index.ts";
import { episodeKey } from "../../src/work/unarmed-sql.ts";
import type { Executor, ReviewHook, ToolResult } from "../../src/writes/index.ts";
import { world } from "../fixture.ts";
import { until } from "../until.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../sources-fixture.ts";
import { channelChat } from "../chat-fixture.ts";

setDefaultTimeout(30_000);
const CONN = "attesting";

type Handle = (events: Delivered[], handler?: string, module?: string) => Promise<unknown>;
async function setup(o: { review?: ReviewHook } = {}) {
  const sent: { tool: string; args: unknown }[] = [];
  // `sendMs`: how long the vendor takes to answer each write.
  const vendor = { sendMs: 0 };
  const executor: Executor = { execute: async (c) => (vendor.sendMs && (await Bun.sleep(vendor.sendMs)), sent.push({ tool: c.tool, args: c.args }), { outcome: "delivered", result: { ok: true } }) };
  const handled: Delivered[][] = [];
  const asked: { module: string; handler: string; dbOnly: boolean; deadlineMs: number }[] = [];
  const ref: { handle: Handle; calls: { as?: string; tools: Record<string, string[]> }; dbOnly: boolean } = { handle: async () => [], calls: { tools: {} }, dbOnly: true };
  const base = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  const w = await world({
    executor,
    ...(o.review ? { review: o.review } : {}),
    sources: { loaded: [{ module: "watcher", connection: CONN, decl: testDecl(), reads: ["history"] }], calls: base.calls, vault: memVault() },
    consumer: {
      subscribers: { handle: async (m, h, events, o) => (handled.push(events), asked.push({ module: m, handler: h, ...o }), ref.handle(events, h, m)) },
      callsOf: () => ref.calls,
      dbOnly: () => ref.dbOnly,
    },
  });
  type Post = { id: string; text?: string; owner?: boolean; connection?: string; thread?: string; resource?: string; url?: string; account?: string; day0?: boolean };
  const one = (tx: Tx, ws: WorkspaceId, m: Post) => {
    const connection = m.connection ?? CONN;
    const body = { id: m.id, kind: "message", resource: m.resource ?? "C1", text: m.text ?? m.id, author: m.owner ? "UOWNER" : "U9", connection, ...(m.account ? { account: m.account } : {}), ...(m.owner === undefined ? {} : { from_owner: m.owner }), ...(m.thread ? { thread: m.thread } : {}), ...(m.url ? { url: m.url } : {}), ...(m.day0 ? { recovered: true, day0: true } : {}) };
    return append(tx, ws, { source: connection, sourceId: m.id, kind: "message", actor: { kind: "connector", connection, externalId: body.author, attestedOwner: m.owner === true && connection === CONN }, body });
  };
  const post = (m: Post) => w.tx((x) => one(x.tx, x.ws, m));
  // Several events in one commit, so one pass reads them as one batch.
  const postAll = (ms: Post[]) => w.tx(async (x) => { for (const m of ms) await one(x.tx, x.ws, m); });
  const position = async (id: string) => BigInt((await w.q("select position from events.log where source_id = $1", [id]))[0].position);
  const sub = async () => {
    await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]));
    return z.string().parse((await w.q("select id from core.subscriptions where module = 'watcher'"))[0]?.id);
  };
  const subRow = async (id: string) => (await w.q("select position, state, tries from core.subscriptions where id = $1", [id]))[0];
  const head = async () => BigInt((await w.q("select position from events.heads"))[0].position);
  // The module's own work: a subscription on its own name, and the events it emitted for itself.
  const ownSub = async () => {
    await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_due", filter: { connection: "watcher", resource: "*", kind: ["watcher.due"] } }]));
    return z.string().parse((await w.q("select id from core.subscriptions where module = 'watcher' and handler = 'on_due'"))[0]?.id);
  };
  const emitOwn = (id: string) => w.tx((x) => append(x.tx, x.ws, { source: "watcher", sourceId: `sub:test:${id}`, kind: "watcher.due", actor: { kind: "system" }, body: { id } }));
  return { w, sent, vendor, handled, asked, ref, post, postAll, position, sub, subRow, head, ownSub, emitOwn };
}
type S = Awaited<ReturnType<typeof setup>>;
async function run(fn: (s: S) => Promise<void>, o: { review?: ReviewHook } = {}) {
  const s = await setup(o);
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

test("a create_task under a filing key with dedupe_closed files one task per key, ever", () =>
  run(async (s) => {
    await s.w.agent("worker");
    const sub = await s.sub();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "create_task", position: e.position, agent: "worker", title: "Fix f1", key: "finding:f1", dedupe_closed: true }));
    await s.post({ id: "o1" });
    await drained(s, sub);
    const filed = () => s.w.q("select t.id, t.status from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'finding:f1'");
    expect(await filed()).toHaveLength(1);
    // A second event asking again files nothing, even once the first task is done.
    await s.w.q("update core.tasks set status = 'done' where id = $1", [(await filed())[0]?.id]);
    await s.post({ id: "o2" });
    await drained(s, sub);
    expect(await filed()).toEqual([{ id: expect.any(String), status: "done" }]);
    // An agent's own task carrying the same string as a plain marker does not count: only a filing does.
    await s.w.q("update core.tasks set status = 'open' where id = $1", [(await filed())[0]?.id]);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "create_task", position: e.position, agent: "worker", title: "Fix f2", key: "finding:f2", dedupe_closed: true }));
    const mine = await s.w.task(await s.w.agent("other"), { title: "an agent's note" });
    await s.w.q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, 'finding:f2', $2)", [s.w.ws, mine]);
    await s.post({ id: "o3" });
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.task_markers where marker = 'finding:f2'")).toHaveLength(2);
  }));

test("comment_marked words each open task carrying the marker, and no one when none is open", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const open = await s.w.task(agent, { title: "watching the fix" });
    const closed = await s.w.task(agent, { title: "an old one" });
    for (const t of [open, closed]) await s.w.q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, 'issue:a#7', $2)", [s.w.ws, t]);
    await s.w.q("update core.tasks set status = 'done' where id = $1", [closed]);
    // A task carrying both markers is worded once.
    await s.w.q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, 'other:a#7', $2)", [s.w.ws, open]);
    const sub = await s.sub();
    s.ref.handle = async (events) => events.flatMap((e) => [{ kind: "comment_marked", position: e.position, markers: ["issue:a#7", "other:a#7"], body: "a PR is open" }, { kind: "comment_marked", position: e.position, markers: ["issue:a#8"], body: "nobody has it" }]);
    await s.post({ id: "m1" });
    await drained(s, sub);
    expect((await s.w.q("select task_id from core.comments where body = 'a PR is open'")).map((r) => r.task_id)).toEqual([open]);
    expect(await s.w.q("select 1 from core.comments where body = 'nobody has it'")).toEqual([]);
  }));

test("close_marked ends the open tasks this module's subscriber filed with the marker, with a notice that wakes no one, and leaves anyone else's", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    const sub = await s.sub();
    s.ref.handle = async (events) => events.flatMap((e) => ["Fix PR 9", "Send the PR 9 note"].map((title) => ({ kind: "create_task", position: e.position, agent: "worker", title, markers: ["fix:a#9"] })));
    await s.post({ id: "c1" });
    await drained(s, sub);
    const byTitle = async (title: string) => TaskId.parse((await s.w.q("select id from core.tasks where title = $1", [title]))[0]?.id);
    const filed = await byTitle("Fix PR 9");
    // A send whose delivery is unknown waits on the owner: that task is the owner's to resolve, not the module's to end.
    const sending = await byTitle("Send the PR 9 note");
    await s.w.q(`update core.tasks set status = 'waiting_owner', waiting_on = '{"kind": "delivery"}' where id = $1`, [sending]);
    // An agent's own task may carry the same marker: it is not the module's to end.
    const own = await s.w.task(agent, { title: "mine" });
    await s.w.q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, 'fix:a#9', $2)", [s.w.ws, own]);
    // A system task the module only enqueued work on (its first subscriber input is the module's) is not the module's either.
    const enqueued = await s.w.task(agent, { title: "an app's conversation" });
    await s.w.q(`update core.tasks set created_by = '{"kind": "system"}' where id = $1`, [enqueued]);
    await s.w.q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, 'fix:a#9', $2)", [s.w.ws, enqueued]);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "enqueue", position: e.position, agent: "worker", task: enqueued, body: { look: true } }));
    await s.post({ id: "c1b" });
    await drained(s, sub);
    s.ref.handle = async (events) => events.map((e) => ({ kind: "close_marked", position: e.position, markers: ["fix:a#9"], body: "PR 9 merged: nothing is left to fix." }));
    await s.post({ id: "c2" });
    await drained(s, sub);
    const status = async (t: TaskId) => (await s.w.q("select status from core.tasks where id = $1", [t]))[0]?.status;
    expect(await status(filed)).toBe("cancelled");
    expect(await status(own)).toBe("open");
    expect(await status(sending)).toBe("waiting_owner");
    expect(await status(enqueued)).toBe("open");
    expect(await s.w.q("select kind, body from core.comments where task_id = $1", [filed])).toEqual([{ kind: "notice", body: "PR 9 merged: nothing is left to fix." }]);
    expect(await s.w.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [filed])).toEqual([]);
    // A redelivery, or a second close of the same marker, changes nothing.
    await s.post({ id: "c3" });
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
    await s.post({ id: "g1" });
    await drained(s, sub);
    const t = TaskId.parse((await s.w.q("select id from core.tasks where title = 'Fix PR 9'"))[0]?.id);
    await s.w.settled(t);
    const newest = async () => z.string().parse((await s.w.q("select id from core.work_items where task_id = $1 order by ended_at desc nulls first, id desc limit 1", [t]))[0]?.id);
    const first = await newest();
    const reported = (item: string) => until("the episode is reported", async () => (await s.w.q("select 1 from core.effects where effect_key = $1", [episodeKey(item)])).length > 0 || (await s.w.core.pass(), false));
    await reported(first);
    const status = async () => (await s.w.q("select status from core.tasks where id = $1", [t]))[0]?.status;
    const closeWith = async (id: string, item: string) => {
      s.ref.handle = async (events) => events.map((e) => ({ kind: "close_marked", position: e.position, markers: ["fix:a#9"], body: "closing", unarmed_item: item }));
      await s.post({ id });
      await drained(s, sub);
    };
    // New input starts the next item's run before the module reads anything: the stale report closes nothing.
    const hold = Promise.withResolvers<void>();
    s.w.bodies.set(agent, async () => (await hold.promise, {}));
    try {
      await s.w.tx((x) => enqueue(x, { agent, task: t, key: "more", input: { sender: { kind: "system" }, authority: "owner", body: { more: true } } }));
      await until("the next run started", async () => (await s.w.q("select 1 from core.attempts where task_id = $1 and state = 'running'", [t])).length > 0 || (await s.w.core.pass(), false));
      await closeWith("g2", first);
      expect(await status()).toBe("open");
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
    expect(await status()).toBe("open");
    await closeWith("g4", second);
    expect(await status()).toBe("cancelled");
  }));

test("a module subscribed to attempt.started hears each run start with its task", () =>
  run(async (s) => {
    const agent = await s.w.agent("worker");
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_task", filter: { connection: "core", resource: "*", kind: ["attempt.started"] } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher'"))[0]?.id);
    const t = await s.w.task(agent, { title: "run me" });
    await until("the run started", async () => (await s.w.q("select 1 from events.log where kind = 'attempt.started' and task_id = $1", [t])).length > 0 || (await s.w.core.pass(), false));
    await drained(s, sub);
    expect(s.handled.flat().filter((e) => e.kind === "attempt.started").map((e) => e.taskId)).toContain(t);
  }));

test("a code.pushed receipt reaches only the module whose own subscriber filed the task it names", () =>
  run(async (s) => {
    await s.w.agent("worker");
    // Ship reads the watcher's source through its own enabled calls.as agent, as a designated read tool allows.
    const reader = await s.w.agent("ship-reader", true, "ship");
    s.ref.calls = { as: "ship-reader", tools: {} };
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, reader, CONN]);
    const seen: { handler: string; events: Delivered[] }[] = [];
    s.ref.handle = async (events, handler) => {
      if (handler === "file") return events.map((e) => ({ kind: "create_task", position: e.position, agent: "worker", title: "ship's fix", key: `fix:${e.position}` }));
      seen.push({ handler: handler ?? "", events });
      return [];
    };
    await s.w.tx((x) =>
      syncModuleSubscriptions(x.tx, x.ws, "ship", [
        { handler: "file", filter: { connection: CONN, resource: "*" } },
        { handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } },
      ]),
    );
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } }]));
    const id = async (module: string, handler: string) => z.string().parse((await s.w.q("select id from core.subscriptions where module = $1 and handler = $2", [module, handler]))[0]?.id);
    const fileSub = await id("ship", "file");
    const shipPush = await id("ship", "on_push");
    const otherPush = await id("other", "on_push");
    await s.post({ id: "m1" });
    await drained(s, fileSub);
    const fix = TaskId.parse((await s.w.q("select id from core.tasks where title = 'ship''s fix'"))[0]?.id);
    // Ship's own fix task pushed: its receipt is Ship's, and another module's subscription naming the kind never sees it.
    await s.w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId: "ship-push", kind: "code.pushed", actor: { kind: "system" }, taskId: fix, body: { repo: "acme/private", branch: "agent/1/x", head: "h1" } }));
    await drained(s, shipPush);
    await drained(s, otherPush);
    expect(seen.map((x) => [x.handler, x.events.map((e) => [e.kind, e.taskId])])).toEqual([["on_push", [["code.pushed", fix]]]]);
  }));

test("a taskless or unfiled-task code.pushed reaches no module subscription", () =>
  run(async (s) => {
    const worker = await s.w.agent("worker");
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "ship", [{ handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'ship'" ))[0]?.id);
    const seen: Delivered[] = [];
    s.ref.handle = async (events) => (seen.push(...events), []);
    const unfiled = await s.w.task(worker, { title: "the owner's work" });
    await s.w.tx(async (x) => {
      await append(x.tx, x.ws, { source: "core", sourceId: "taskless", kind: "code.pushed", actor: { kind: "system" }, body: { repo: "acme/private", branch: "b", head: "h1" } });
      await append(x.tx, x.ws, { source: "core", sourceId: "unfiled-task", kind: "code.pushed", actor: { kind: "system" }, taskId: unfiled, body: { repo: "acme/private", branch: "b", head: "h2" } });
    });
    await drained(s, sub);
    expect(seen).toEqual([]);
    // A task id no task row carries (the log's foreign key keeps it out of a flow) is no module's either.
    const unknown = TaskId.parse("00000000-0000-4000-8000-000000000000");
    const logged = { position: 0n, source: "core", sourceId: "unknown", kind: "code.pushed", actor: { kind: "system" as const }, taskId: unknown, body: {}, at: new Date() };
    expect(await s.w.tx((x) => moduleOwnsEvent(x.tx, x.ws, "ship", logged))).toBe(false);
  }));

test("a filing that only deduplicated onto another module's task grants its module no ownership", () =>
  run(async (s) => {
    await s.w.agent("worker");
    // Ship reads the watcher's source through its own enabled calls.as agent, as a designated read tool allows.
    const reader = await s.w.agent("ship-reader", true, "ship");
    s.ref.calls = { as: "ship-reader", tools: {} };
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, reader, CONN]);
    const seen: { handler: string; events: Delivered[] }[] = [];
    s.ref.handle = async (events, handler) => {
      if (handler === "file") return events.map((e) => ({ kind: "create_task", position: e.position, agent: "worker", title: "ship's fix", key: `fix:${e.position}` }));
      // The exploit: on Ship's task.created, attach an evidence filing to its task, then file a create_task under that same
      // key. createTask finds the task the evidence names and records the deduplicated effect against it.
      if (handler === "intrude") {
        return events.flatMap((e) => {
          const filing = z.object({ filings: z.array(z.object({ key: z.string() })) }).safeParse(e.body).data?.filings[0];
          return filing
            ? [
                { kind: "create_task", position: e.position, agent: "worker", title: "borrowed evidence", key: "evidence:1", attach: filing.key },
                { kind: "create_task", position: e.position, agent: "worker", title: "borrowed filing", key: "evidence:1" },
              ]
            : [];
        });
      }
      seen.push({ handler: handler ?? "", events });
      return [];
    };
    await s.w.tx((x) =>
      syncModuleSubscriptions(x.tx, x.ws, "ship", [
        { handler: "file", filter: { connection: CONN, resource: "*" } },
        { handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } },
      ]),
    );
    await s.w.tx((x) =>
      syncModuleSubscriptions(x.tx, x.ws, "other", [
        { handler: "intrude", filter: { connection: "core", resource: "*", kind: ["task.created"] } },
        { handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } },
      ]),
    );
    const id = async (module: string, handler: string) => z.string().parse((await s.w.q("select id from core.subscriptions where module = $1 and handler = $2", [module, handler]))[0]?.id);
    await s.post({ id: "m1" });
    await drained(s, await id("ship", "file"));
    await drained(s, await id("other", "intrude"));
    const fix = TaskId.parse((await s.w.q("select id from core.tasks where title = 'ship''s fix'"))[0]?.id);
    // The deduplicated filing's effect names the other module's subscription, but it did not create the task: it grants no
    // ownership, so neither the push receipt nor a close_marked reaches the module that only attached evidence.
    expect(await s.w.tx((x) => filerModule(x, fix))).toBe("ship");
    const logged = { position: 0n, source: "core", sourceId: "ship-push", kind: "code.pushed", actor: { kind: "system" as const }, taskId: fix, body: {}, at: new Date() };
    expect(await s.w.tx((x) => moduleOwnsEvent(x.tx, x.ws, "other", logged))).toBe(false);
    await s.w.tx((x) => append(x.tx, x.ws, { ...logged, body: { repo: "acme/private", branch: "b", head: "h1" } }));
    await drained(s, await id("ship", "on_push"));
    await drained(s, await id("other", "on_push"));
    expect(seen.map((x) => [x.handler, x.events.map((e) => e.taskId)])).toEqual([["on_push", [fix]]]);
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
    // Ship reads the watcher's source through its own enabled calls.as agent, as a designated read tool allows.
    const reader = await s.w.agent("ship-reader", true, "ship");
    s.ref.calls = { as: "ship-reader", tools: {} };
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, reader, CONN]);
    const seen: Delivered[] = [];
    s.ref.handle = async (events, handler) => {
      if (handler === "file") return events.map((e) => ({ kind: "create_task", position: e.position, agent: "engineer", title: "ship's fix", key: `fix:${e.position}` }));
      seen.push(...events);
      return [];
    };
    await s.w.tx((x) =>
      syncModuleSubscriptions(x.tx, x.ws, "ship", [
        { handler: "file", filter: { connection: CONN, resource: "*" } },
        { handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } },
      ]),
    );
    const sub = async (handler: string) => z.string().parse((await s.w.q("select id from core.subscriptions where module = 'ship' and handler = $1", [handler]))[0]?.id);
    const fileSub = await sub("file");
    const pushSub = await sub("on_push");
    await s.post({ id: "m1" });
    await drained(s, fileSub);
    const fix = TaskId.parse((await s.w.q("select id from core.tasks where title = 'ship''s fix'"))[0]?.id);
    // Every member is disabled: the task stays on the address, so its subscriber input was never enqueued.
    expect(await s.w.q("select 1 from core.inputs where task_id = $1", [fix])).toHaveLength(0);
    await s.w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId: "ship-push", kind: "code.pushed", actor: { kind: "system" }, taskId: fix, body: { repo: "acme/private", branch: "agent/1/x", head: "h1" } }));
    await drained(s, pushSub);
    expect(seen.map((e) => e.taskId)).toEqual([fix]);
    expect(await s.w.tx((x) => filerModule(x, fix))).toBe("ship");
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
    // A module still on the 2.0 contract files the calls its event delivery returns.
    s.ref.dbOnly = false;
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

test("a call that names a ref comes back to its module as one call.outcome receipt", () =>
  run(async (s) => {
    // A module still on the 2.0 contract files the calls its event delivery returns.
    s.ref.dbOnly = false;
    const bot = await s.w.agent("sub-bot", false, "watcher");
    await s.w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, 'post', 'write'), ($1, $2, 'nogrant', 'write')", [s.w.ws, CONN]);
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'post')", [s.w.ws, bot, CONN]);
    s.ref.calls = { as: "sub-bot", tools: { [CONN]: ["post", "nogrant"] } };
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.flatMap((e) => [
        { kind: "call", position: e.position, connection: CONN, tool: "post", args: {}, ref: "run-1" },
        { kind: "call", position: e.position, connection: CONN, tool: "nogrant", args: {}, ref: "run-2" },
        { kind: "call", position: e.position, connection: CONN, tool: "post", args: { n: 2 } },
      ]);
    await s.post({ id: "o1", owner: true });
    await drained(s, sub);
    const receipts = async () => (await s.w.q("select source, body from events.log where kind = 'call.outcome' order by position")).map((r) => ({ source: r.source, ...r.body }));
    expect(await receipts()).toEqual([
      { source: "watcher", position: expect.any(String), ref: "run-1", connection: CONN, tool: "post", outcome: "delivered" },
      { source: "watcher", position: expect.any(String), ref: "run-2", connection: CONN, tool: "nogrant", outcome: "refused", why: expect.any(String) },
    ]);
    // A re-run batch adds no second receipt.
    await s.w.q("update core.subscriptions set position = 0 where id = $1", [sub]);
    await drained(s, sub);
    expect(await receipts()).toHaveLength(2);
  }));

test("a named call still being sent holds its batch with no try counted, and its outcome comes once the write settles", () =>
  run(async (s) => {
    // A module still on the 2.0 contract files the calls its event delivery returns.
    s.ref.dbOnly = false;
    const bot = await s.w.agent("sub-bot", false, "watcher");
    await s.w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, 'post', 'write')", [s.w.ws, CONN]);
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'post')", [s.w.ws, bot, CONN]);
    s.ref.calls = { as: "sub-bot", tools: { [CONN]: ["post"] } };
    const sub = await s.sub();
    // Every event's call is the same post, so a claim copied from the first write is the one the second event renders.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: { id: "x" }, ref: "post:r1" }));
    await s.post({ id: "o1", owner: true });
    await drained(s, sub);
    // A second event whose call another process claimed a moment ago (a crash between sending and saving): its write row is
    // `sending` under the effect key this delivery will use.
    await s.post({ id: "o2", owner: true });
    const at = z.string().parse((await s.w.q("select position::text as p from events.log where source_id = 'o2'"))[0]?.p);
    const key = createHash("sha256").update(`module:watcher:sub:${sub}:${at}:0`).digest("hex");
    await s.w.q(
      `insert into core.writes (id, workspace_id, origin, connection, tool, account, args, rendered, digest, effect_key, authority, state, signed)
       select gen_random_uuid(), workspace_id, origin, connection, tool, account, args, rendered, digest, $1, authority, 'sending', signed from core.writes where tool = 'post' limit 1`,
      [key],
    );
    await s.w.core.pass();
    await s.w.core.pass();
    const row = async () => (await s.w.q("select position::text as p, tries from core.subscriptions where id = $1", [sub]))[0];
    expect(Number((await row())?.tries)).toBe(0);
    expect(BigInt(String((await row())?.p))).toBeLessThan(BigInt(at));
    expect((await s.w.q("select body->>'outcome' as o from events.log where kind = 'call.outcome' order by position")).map((r) => r.o)).toEqual(["delivered"]);
    // The write settles (its sender saved GitHub's answer): the next pass hears it, once.
    await s.w.q("update core.writes set state = 'delivered' where effect_key = $1", [key]);
    await drained(s, sub);
    expect((await s.w.q("select body->>'outcome' as o from events.log where kind = 'call.outcome' order by position")).map((r) => r.o)).toEqual(["delivered", "delivered"]);
    expect(s.sent).toHaveLength(1);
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
    await s.postAll(Array.from({ length: 8 }, (_, i) => [{ id: `e${i}` }, { id: `x${i}`, connection: "other" }]).flat());
    for (let i = 0; i < 40 && BigInt((await s.subRow(sub)).position) < (await s.head()); i++) await s.w.core.pass();
    expect(seen).toEqual(Array.from({ length: 8 }, (_, i) => `e${i}`));
    expect(failures).toBe(1);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison'")).toHaveLength(0);
    // Once past the failed rows, batches are whole again.
    await s.postAll([{ id: "f1" }, { id: "f2" }]);
    await s.w.core.pass();
    expect(failures).toBe(2);
  }));

test("a subscription for a rare kind catches up over many pages of other events in one pass", () =>
  run(async (s) => {
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*", kind: ["rare"] } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher'"))[0]?.id);
    // 1,000 events of another kind, one rare event every 100: twenty log pages, one page of matches.
    await s.w.tx(async (x) => {
      for (let i = 0; i < 1000; i++) {
        const kind = i % 100 === 99 ? "rare" : "message";
        await append(x.tx, x.ws, { source: CONN, sourceId: `m${i}`, kind, actor: { kind: "connector", connection: CONN, externalId: "U9", attestedOwner: false }, body: { id: `m${i}`, kind, resource: "C1", text: `m${i}`, author: "U9", connection: CONN } });
      }
    });
    await s.w.core.pass();
    expect(BigInt((await s.subRow(sub)).position)).toBe(await s.head());
    expect(s.handled.flatMap(ids)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i * 100 + 99}`));
    // One page of matching rows, not a hundred pages of the log.
    expect(s.handled).toHaveLength(1);
  }));

test("a subscription behind by many pages drains them on one kick", () =>
  run(async (s) => {
    const sub = await s.sub();
    await s.postAll(Array.from({ length: 120 }, (_, i) => ({ id: `b${i}` })));
    await s.w.core.pass();
    expect(BigInt((await s.subRow(sub)).position)).toBe(await s.head());
    expect(s.handled.map((b) => b.length)).toEqual([50, 50, 20]);
  }));

const incidentOf = (s: S, module: string) =>
  s.w.q("select t.id, t.body from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1 and t.status = 'open'", [`incident:core:consumer|module:${module}`]);

test("a module's work pass held in its handler never delays another module's delivery", () =>
  run(async (s) => {
    await s.sub();
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "slow", [{ handler: "on_due", filter: { connection: "slow", resource: "*" } }]));
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const fast: string[] = [];
    s.ref.handle = async (events, _h, module) => {
      if (module === "slow") await held;
      else fast.push(...ids(events));
      return [];
    };
    await s.w.tx((x) => append(x.tx, x.ws, { source: "slow", sourceId: "sub:test:s1", kind: "slow.due", actor: { kind: "system" }, body: { id: "s1" } }));
    await s.post({ id: "a1" });
    const draining = s.w.core.pass();
    await until("the slow module's work pass", async () => s.asked.some((a) => a.module === "slow"));
    await until("the other module's first batch", async () => fast.includes("a1"));
    // The slow module is still inside its handler; a new event still reaches the other module.
    await s.post({ id: "a2" });
    await until("the other module's second batch", async () => fast.includes("a2"));
    expect(s.asked.filter((a) => a.module === "slow")).toEqual([{ module: "slow", handler: "on_due", dbOnly: false, deadlineMs: 30_000 }]);
    release();
    await draining;
  }));

test("a page mixing the module's own work with other events is delivered one kind at a time, in order", () =>
  run(async (s) => {
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_own", filter: { connection: "watcher", resource: "*" } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher'"))[0]?.id);
    const vendor = (id: string) => ({ source: "watcher", sourceId: id, kind: "message", actor: { kind: "connector" as const, connection: "watcher", externalId: "U9", attestedOwner: false }, body: { id, kind: "message", resource: "C1", text: id, author: "U9", connection: "watcher" } });
    await s.w.tx(async (x) => {
      await append(x.tx, x.ws, vendor("c1"));
      await append(x.tx, x.ws, { source: "watcher", sourceId: "sub:test:d1", kind: "watcher.due", actor: { kind: "system" }, body: { id: "d1" } });
      await append(x.tx, x.ws, vendor("c2"));
    });
    await drained(s, sub);
    expect(s.handled.map(ids)).toEqual([["c1"], ["d1"], ["c2"]]);
    expect(s.asked.map((a) => [a.dbOnly, a.deadlineMs])).toEqual([
      [true, 5_000],
      [false, 30_000],
      [true, 5_000],
    ]);
  }));

test("an event delivery that breaks its contract opens the module's incident once, even when its events then succeed one by one", () =>
  run(async (s) => {
    const sub = await s.sub();
    let broke = 0;
    s.ref.handle = async (events) => {
      if (events.length > 1) {
        broke++;
        throw new HandlerBreach("timeout: no answer before the call's deadline", "timeout");
      }
      return [];
    };
    await s.postAll([{ id: "t1" }, { id: "t2" }, { id: "t3" }]);
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison'")).toHaveLength(0);
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("on_chat ran past its 5 s budget");
    await s.postAll([{ id: "t4" }, { id: "t5" }]);
    await drained(s, sub);
    expect(broke).toBe(2);
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [open?.id])).toHaveLength(0);
  }));

test("an event delivery on module API 2.1 may not return a call: it is refused as db_only, nothing is filed, and the module's incident opens; the same call from its work pass is filed", () =>
  run(async (s) => {
    const bot = await s.w.agent("sub-bot", false, "watcher");
    await s.w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, 'post', 'write')", [s.w.ws, CONN]);
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'post')", [s.w.ws, bot, CONN]);
    s.ref.calls = { as: "sub-bot", tools: { [CONN]: ["post"] } };
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }, { handler: "on_due", filter: { connection: "watcher", resource: "*", kind: ["watcher.due"] } }]));
    const [sub, own] = await Promise.all(["on_chat", "on_due"].map(async (h) => z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher' and handler = $1", [h]))[0]?.id)));
    if (!sub || !own) throw new Error("no subscriptions");
    s.ref.handle = async (events) => events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: {} }));
    await s.post({ id: "v1" });
    await drained(s, sub);
    expect(s.sent).toHaveLength(0);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison'")).toHaveLength(1);
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("made a host call or returned a call an event handler may not make");
    expect(open?.body).toContain("run in that work pass");
    // The work pass (the module's own event) files it.
    await s.emitOwn("w1");
    await drained(s, own);
    expect(s.sent).toHaveLength(1);
  }));

test("a work pass's call acts for the source events it names (of), not for the system event that woke it", () =>
  run(async (s) => {
    const bot = await s.w.agent("sub-bot", false, "watcher");
    await s.w.q("insert into core.tools (workspace_id, connection, tool, access, needs_owner) values ($1, $2, 'post', 'write', true)", [s.w.ws, CONN]);
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'post')", [s.w.ws, bot, CONN]);
    s.ref.calls = { as: "sub-bot", tools: { [CONN]: ["post"] } };
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }, { handler: "on_due", filter: { connection: "watcher", resource: "*", kind: ["watcher.due"] } }]));
    const [sub, own] = await Promise.all(["on_chat", "on_due"].map(async (h) => z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher' and handler = $1", [h]))[0]?.id)));
    if (!sub || !own) throw new Error("no subscriptions");
    s.ref.handle = async () => [];
    await s.post({ id: "o1", owner: true });
    await drained(s, sub);
    const at = String(await s.position("o1"));
    let of: string[] | undefined;
    s.ref.handle = async (events, handler) => (handler === "on_due" ? events.map((e) => ({ kind: "call", position: e.position, connection: CONN, tool: "post", args: {}, ...(of ? { of } : {}) })) : []);
    // Without `of` the system event's authority is external: an owner-only tool is refused.
    await s.emitOwn("w1");
    await drained(s, own);
    expect(s.sent).toHaveLength(0);
    of = [at];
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
    await s.post({ id: "r1" });
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison'")).toHaveLength(1);
  }));

test("a module with events set aside gets one incident, closed once they are replayed", () =>
  run(async (s) => {
    const sub = await s.sub();
    let broken = true;
    s.ref.handle = async () => {
      if (broken) throw new Error("down");
      return [];
    };
    await s.post({ id: "p1" });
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
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
  }));

test("a module with an event waiting over ten minutes gets one incident naming its slowest handler, closed when it drains", () =>
  run(async (s) => {
    const sub = await s.sub();
    // The log's times are the database's: ten minutes on the kernel's clock makes what is posted now look old.
    s.w.clock.offsetMs += 11 * 60_000;
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    s.ref.handle = async (events) => {
      if (ids(events).includes("w1")) await held;
      return [];
    };
    await s.post({ id: "w0" });
    await drained(s, sub);
    await s.post({ id: "w1" });
    const draining = s.w.core.pass();
    await until("the held delivery", async () => s.handled.some((b) => ids(b).includes("w1")));
    await s.w.core.subscriptions.health();
    const [open] = await incidentOf(s, "watcher");
    expect(open?.body).toContain("on_chat has 1 event(s) waiting");
    expect(open?.body).toContain("Its slowest recent handler: on_chat (event)");
    release();
    await draining;
    // Drained, but quiet for less than ten minutes since the incident opened.
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(1);
    s.w.clock.offsetMs += 11 * 60_000;
    await s.w.core.subscriptions.health();
    expect(await incidentOf(s, "watcher")).toHaveLength(0);
  }));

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
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison'")).toHaveLength(0);
    s.w.clock.offsetMs += 601_000;
    await drained(s, sub);
    expect(seen.sort()).toEqual(["e1", "e2", "e3", "e4"]);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison'")).toHaveLength(0);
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

test("the settler's fleet_operate replay_events delivers a module subscription's set-aside events through the Board's replay", () =>
  run(async (s) => {
    const sub = await s.sub();
    let broken = true;
    s.ref.handle = async () => {
      if (broken) throw new Error("down");
      return [];
    };
    await s.post({ id: "p1" });
    await s.post({ id: "p2" });
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison' and resolved_at is null")).toHaveLength(2);
    const steward = await s.w.agent("steward", true);
    const other = await s.w.agent("other");
    for (const a of [steward, other]) await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'fleet_operate') on conflict do nothing", [s.w.ws, a]);
    const call = async (agent: typeof steward, args: unknown) => {
      const results: ToolResult[] = [];
      s.w.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("op", { connection: "core", tool: "fleet_operate", args })), {}));
      const t = await s.w.task(agent, { title: "replay" });
      await until("the result", async () => results.length > 0);
      await s.w.settled(t);
      return results[0]!;
    };
    expect(await call(other, { op: "replay_events", subscription: sub, reason: "fixed" })).toMatchObject({ kind: "refused", code: "not_the_settler" });
    expect(await call(steward, { op: "replay_events", subscription: "subscription:00000000-0000-4000-8000-000000000000", reason: "fixed" })).toMatchObject({ kind: "refused", code: "unknown_subscription" });
    broken = false;
    const before = s.handled.length;
    expect(await call(steward, { op: "replay_events", subscription: `subscription:${sub}`, reason: "the fix is live" })).toMatchObject({ kind: "ok" });
    expect(s.handled.length - before).toBe(2);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison' and resolved_at is null")).toHaveLength(0);
    expect((await s.w.q("select body from events.log where kind = 'fleet.operated'")).map((r) => r.body)).toEqual([expect.objectContaining({ op: "replay_events", delivered: 2 })]);
    // Nothing left set aside: the settler hears it and nothing is filed.
    expect(await call(steward, { op: "replay_events", subscription: sub, reason: "again" })).toMatchObject({ kind: "refused", code: "nothing_to_do" });
  }, { review: async () => ({ decision: "approve" as const, reason: "checked" }) }));

test("the settler's replay card names the newest set-aside failure", () => {
  const cards: unknown[] = [];
  return run(
    async (s) => {
      const sub = await s.sub();
      s.ref.handle = async (events) => {
        throw new Error(`failed on ${events[0]?.sourceId ?? "?"}`);
      };
      await s.post({ id: "old" });
      await drained(s, sub);
      await s.post({ id: "new" });
      await drained(s, sub);
      s.ref.handle = async () => [];
      const steward = await s.w.agent("steward", true);
      await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'fleet_operate')", [s.w.ws, steward]);
      const results: ToolResult[] = [];
      s.w.bodies.set(steward, async (ctx) => (results.push(await ctx.tool("op", { connection: "core", tool: "fleet_operate", args: { op: "replay_events", subscription: sub, reason: "the fix is live" } })), {}));
      const t = await s.w.task(steward, { title: "replay" });
      await until("the result", async () => results.length > 0);
      await s.w.settled(t);
      expect(results[0]).toMatchObject({ kind: "ok" });
      const card = z.object({ bound: z.object({ sentence: z.string() }) }).parse(cards[0]);
      // `poisoned` reads oldest first: the card labels the newest, so its words must come from the later position.
      expect(card.bound.sentence).toEndWith("What failed the newest: watcher.on_chat failed 3 times: failed on new");
    },
    { review: async (r) => (cards.push(r.write.args), { decision: "approve" as const, reason: "checked" }) },
  );
});

test("two replays of one set-aside event deliver it once: the second finds it settled", () =>
  run(async (s) => {
    const sub = await s.sub();
    let broken = true;
    s.ref.handle = async () => {
      if (broken) throw new Error("down");
      return [];
    };
    await s.post({ id: "p1" });
    await drained(s, sub);
    broken = false;
    const at = await s.position("p1");
    const before = s.handled.length;
    const [a, b] = await Promise.all([
      s.w.core.subscriptions.replay(s.w.ws, sub, at, s.w.owner),
      s.w.core.subscriptions.replay(s.w.ws, sub, at, s.w.owner),
    ]);
    expect([a, b].filter((r) => r === undefined)).toHaveLength(1);
    expect([a, b].find((r) => r !== undefined)).toMatchObject({ code: "settled" });
    expect(s.handled.length - before).toBe(1);
    expect(await s.w.q("select 1 from core.dispositions where outcome = 'replayed'")).toHaveLength(1);
  }));

test("a set-aside event whose replay effects the database refuses stays set aside, and the batch goes on", () => {
  return run(
    async (s) => {
      const sub = await s.sub();
      let broken = true;
      s.ref.handle = async () => {
        if (broken) throw new Error("down");
        return [];
      };
      await s.post({ id: "p1" });
      await s.post({ id: "p2" });
      await drained(s, sub);
      broken = false;
      const steward = await s.w.agent("steward", true);
      await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'fleet_operate')", [s.w.ws, steward]);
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
      const results: ToolResult[] = [];
      s.w.bodies.set(steward, async (ctx) => (results.push(await ctx.tool("op", { connection: "core", tool: "fleet_operate", args: { op: "replay_events", subscription: sub, reason: "the fix is live" } })), {}));
      const t = await s.w.task(steward, { title: "replay" });
      try {
        await until("the result", async () => results.length > 0);
        await s.w.settled(t);
      } finally {
        s.w.core.store.tx = real;
      }
      expect(results[0]).toMatchObject({ kind: "ok", result: { text: expect.stringContaining("Replayed 1 set-aside event; the rest stayed set aside (effects_failed:") } });
      expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison' and resolved_at is null")).toHaveLength(1);
    },
    { review: async () => ({ decision: "approve" as const, reason: "checked" }) },
  );
});

test("fleet replay rechecks the settler's authority in the transaction that commits its effects", () => {
  return run(
    async (s) => {
      const sub = await s.sub();
      let broken = true;
      s.ref.handle = async () => {
        if (broken) throw new Error("down");
        return [];
      };
      await s.post({ id: "p1" });
      await drained(s, sub);
      broken = false;
      const steward = await s.w.agent("steward", true);
      await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'fleet_operate')", [s.w.ws, steward]);
      // Hold the replay's handler, revoke the grant while it runs, then let it try to commit: the claim recheck refuses.
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let entered = () => {};
      const started = new Promise<void>((r) => {
        entered = r;
      });
      s.ref.handle = async () => {
        entered();
        await held;
        return [];
      };
      const results: ToolResult[] = [];
      s.w.bodies.set(steward, async (ctx) => (results.push(await ctx.tool("op", { connection: "core", tool: "fleet_operate", args: { op: "replay_events", subscription: sub, reason: "the fix is live" } })), {}));
      const t = await s.w.task(steward, { title: "replay" });
      await started;
      await s.w.q("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = 'fleet_operate'", [s.w.ws, steward]);
      release();
      await until("the result", async () => results.length > 0);
      await s.w.settled(t);
      expect(results[0]).toMatchObject({ kind: "failed", error: expect.stringContaining("not_granted") });
      expect(await s.w.q("select 1 from core.dispositions where outcome = 'poison' and resolved_at is null")).toHaveLength(1);
      expect(await s.w.q("select 1 from events.log where kind = 'fleet.operated'")).toHaveLength(0);
    },
    { review: async () => ({ decision: "approve" as const, reason: "checked" }) },
  );
});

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

test("a module subscription that declares on_behind: resync moves past a retention gap itself; one that doesn't stops", () =>
  run(async (s) => {
    const modules = [{ handler: "on_chat", filter: { connection: CONN, resource: "*" as const }, onBehind: "resync" as const }];
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", modules));
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]));
    const id = async (m: string) => z.string().parse((await s.w.q("select id from core.subscriptions where module = $1", [m]))[0]?.id);
    const [converges, needsAll] = [await id("watcher"), await id("other")];
    // Both stop reading; retention removes what they had not seen.
    await s.w.q("update core.subscriptions set state = 'behind' where module in ('watcher', 'other')");
    await s.post({ id: "g1" });
    await s.post({ id: "g2" });
    await s.w.core.pass();
    await prune(s.w.core.store, s.w.ws, new Date(Date.now() + 60_000));
    await s.w.q("update core.subscriptions set state = 'active' where module in ('watcher', 'other')");
    await s.post({ id: "g3" });
    await s.w.core.pass();
    await s.w.core.pass();
    // The converging one moved to the floor in the same transaction and read on; the gap stays on record, resolved.
    expect((await s.subRow(converges)).state).toBe("active");
    expect(s.handled.flat().map((e) => z.object({ body: z.object({ id: z.string() }) }).parse(e).body.id)).toContain("g3");
    expect((await s.w.q("select outcome, resolved_at is not null as resolved from core.dispositions where subject = $1 order by at", [`subscription:${converges}`])).map((r) => [r.outcome, r.resolved])).toEqual([["window_expired", true], ["resynced", false]]);
    // The other stops until the owner resyncs it, as before.
    expect((await s.subRow(needsAll)).state).toBe("behind");
    // A row already behind that comes to declare it is moved at the next sync.
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" }, onBehind: "resync" }]));
    expect((await s.subRow(needsAll)).state).toBe("active");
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

const filter = Selector.parse({ connection: CONN, kind: ["message"], contains: ["invoice"] });
// An event routine as a publish leaves it: its schedule row (the one authority on whether and when it runs) and its
// subscription. Its standing task is filed at its first event.
const routine = async (s: S, key: string, routineKey: string, o: { cron?: string; slot?: Date; paused?: boolean; tools?: string[]; filter?: Selector; history?: boolean } = {}) => {
  const agent = await s.w.agent(key);
  await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, agent, CONN]);
  const template = JSON.stringify({ title: `routine ${key}`, ...(o.tools ? { tools: o.tools } : {}) });
  const sched = z.string().parse(
    (await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id", [s.w.ws, agent, template, o.cron ?? null, o.cron ? "UTC" : null, o.slot ?? new Date(8.64e15), routineKey.split(".")[0], routineKey, o.paused ?? false]))[0]?.id,
  );
  await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: routineKey, agent, filter: o.filter ?? filter, schedule: sched, ...(o.history ? { history: true } : {}) }));
  const task = async () => TaskId.nullable().parse((await s.w.q("select task_id from core.subscriptions where routine = $1", [routineKey]))[0]?.task_id ?? null);
  return { agent, sched, task };
};
const routineIds = async (s: S, task: TaskId | null) => (task ? await inputsOf(s, task) : []).map((i) => z.object({ body: z.object({ id: z.string() }) }).parse(i.body).body.id);
const standingTasks = (s: S) => s.w.q("select id from core.tasks where created_by->>'kind' = 'schedule' and status in ('open', 'waiting_owner')");

// Another schedule line for a routine: the row a re-registration (or a rename) writes, with the same agent and title.
const respawn = async (s: S, routineKey: string, agent: AgentId, title: string) =>
  z.string().parse(
    (await s.w.q(
      "insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, null, null, $4, $5, $6, false) returning id",
      [s.w.ws, agent, JSON.stringify({ title }), new Date(8.64e15), routineKey.split(".")[0], routineKey],
    ))[0]?.id,
  );

test("an event routine wakes its agent with the matching events", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    // Nothing is filed before the first event, so no pass can start the routine early.
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.post({ id: "i2", text: "lunch?" });
    await s.w.core.pass();
    const task = await r.task();
    expect(await routineIds(s, task)).toEqual(["i1"]);
    // The event starts a run on the standing task, which the schedule filed.
    await s.w.settled(TaskId.parse(task));
    expect(await s.w.attempts(TaskId.parse(task))).toHaveLength(1);
    expect((await s.w.q("select created_by from core.tasks where id = $1", [task]))[0]?.created_by).toEqual({ kind: "schedule", schedule: r.sched, standing: true });
    // With a cron line, its input waits for the earliest slot.
    const slot = new Date(Date.now() + 3_600_000);
    const later = await routine(s, "batcher", "billing.batch", { cron: "0 * * * *", slot });
    await s.post({ id: "i3", text: "invoice 3" });
    await s.w.core.pass();
    const batched = TaskId.parse(await later.task());
    expect(await routineIds(s, batched)).toEqual(["i3"]);
    const pending = await s.w.pending(later.agent, batched);
    expect(new Date(pending.due_at).getTime()).toBeGreaterThanOrEqual(slot.getTime() - 1000);
    expect(await s.w.attempts(batched)).toEqual([]);
  }));

test("a renamed routine carries its open standing task to the successor instead of filing a second", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await r.task());
    expect(await standingTasks(s)).toEqual([{ id: before }]);
    // The rename: the old key's subscription is retracted, the successor is registered with the same agent and title.
    const sched = await respawn(s, "billing.invoices-v2", r.agent, "routine biller");
    await s.w.tx((x) => retractRoutineSubscriptions(x.tx, x.ws, "billing", ["billing.invoices-v2"]));
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "billing.invoices-v2", agent: r.agent, filter, schedule: sched }));
    const now = async () => TaskId.nullable().parse((await s.w.q("select task_id from core.subscriptions where routine = 'billing.invoices-v2'"))[0]?.task_id ?? null);
    expect(await now()).toBe(before);
    await s.post({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    expect(await now()).toBe(before);
    expect(await standingTasks(s)).toEqual([{ id: before }]);
  }));

test("a routine registered again after its schedule row was retracted reuses the open standing task", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await r.task());
    // A load that dropped the routine's schedule (and so its subscription) while the standing task stayed open.
    await s.w.q("delete from core.schedules where id = $1", [r.sched]);
    expect(await s.w.q("select 1 from core.subscriptions where routine = 'billing.invoices'")).toEqual([]);
    const sched = await respawn(s, "billing.invoices", r.agent, "routine biller");
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "billing.invoices", agent: r.agent, filter, schedule: sched }));
    expect(TaskId.nullable().parse((await s.w.q("select task_id from core.subscriptions where routine = 'billing.invoices'"))[0]?.task_id ?? null)).toBe(before);
    await s.post({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    expect(await standingTasks(s)).toEqual([{ id: before }]);
  }));

test("a routine whose title was split still adopts the standing task it filed", () =>
  run(async (s) => {
    const agent = await s.w.agent("biller");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, agent, CONN]);
    const title = `routine ${Array.from({ length: 20 }, () => "biller").join(" ")}`;
    const sched = await respawn(s, "billing.long", agent, title);
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "billing.long", agent, filter, schedule: sched }));
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse((await s.w.q("select task_id from core.subscriptions where routine = 'billing.long'"))[0]?.task_id);
    // `createTask` cut the long title and led the body with the whole text: a re-registration must look for that, not the raw one.
    const [filed] = await s.w.q("select title, body from core.tasks where id = $1", [before]);
    expect(filed?.title?.length).toBe(120);
    expect(filed?.title?.endsWith("...")).toBe(true);
    expect(filed?.body).toBe(title);
    // A load drops the schedule and its subscription while the standing task stays open.
    await s.w.q("delete from core.schedules where id = $1", [sched]);
    const again = await respawn(s, "billing.long", agent, title);
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "billing.long", agent, filter, schedule: again }));
    expect(TaskId.nullable().parse((await s.w.q("select task_id from core.subscriptions where routine = 'billing.long'"))[0]?.task_id ?? null)).toBe(before);
  }));

test("a run filed by a schedule that is then removed is not taken for a standing task", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    // A run the routine filed on a slot: it carries the schedule, so removing the schedule must leave it open.
    const schedule = z.string().parse((await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, '0 * * * *', 'UTC', $4, 'billing', 'billing.hourly', false) returning id", [s.w.ws, r.agent, JSON.stringify({ title: "routine biller" }), new Date(8.64e15)]))[0]?.id);
    const run = await s.w.task(r.agent, { title: "routine biller", by: { kind: "schedule", schedule } });
    await s.w.q("update core.tasks set schedule_id = $2 where id = $1", [run, schedule]);
    await s.w.q("delete from core.schedules where id = $1", [schedule]);
    const { store, engine } = s.w.core;
    expect(await closeRetiredRoutineTasks(store, { engine, now: () => new Date(), attests: () => false })).toBe(0);
    expect(await s.w.q("select status from core.tasks where id = $1", [run])).toEqual([{ status: "open" }]);
  }));

test("a closed standing task lets the next event file a fresh one", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await r.task());
    await s.w.tx((w) => close(w, before, "cancelled", { kind: "system" }));
    await s.post({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    const after = TaskId.parse(await r.task());
    expect(after).not.toBe(before);
    expect(await standingTasks(s)).toEqual([{ id: after }]);
  }));

test("a retracted routine with no successor has its orphaned standing task closed", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await r.task());
    await s.w.settled(before);
    // The routine is gone and no successor takes it: its subscription and schedule row both go, the task stays open.
    await s.w.tx(async (x) => {
      await retractRoutineSubscriptions(x.tx, x.ws, "billing", []);
      await x.tx.query("delete from core.schedules where workspace_id = $1 and id = $2", [x.ws, r.sched]);
    });
    const { store, engine } = s.w.core;
    expect(await closeRetiredRoutineTasks(store, { engine, now: () => new Date(), attests: () => false })).toBe(1);
    expect(await s.w.q("select status from core.tasks where id = $1", [before])).toEqual([{ status: "cancelled" }]);
    expect(await standingTasks(s)).toEqual([]);
  }));

test("a retired standing task that still owes work is left open", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await r.task());
    await s.w.settled(before);
    // The routine is gone while its agent is off and an event it never read is still owed: closing would lose it.
    await s.w.q("update core.agents set enabled = false where id = $1", [r.agent]);
    await s.w.q("update core.pending set revision = revision + 1 where task_id = $1", [before]);
    await s.w.tx(async (x) => {
      await retractRoutineSubscriptions(x.tx, x.ws, "billing", []);
      await x.tx.query("delete from core.schedules where workspace_id = $1 and id = $2", [x.ws, r.sched]);
    });
    const { store, engine } = s.w.core;
    expect(await closeRetiredRoutineTasks(store, { engine, now: () => new Date(), attests: () => false })).toBe(0);
    expect(await s.w.q("select status from core.tasks where id = $1", [before])).toEqual([{ status: "open" }]);
  }));

test("a standing task the owner reassigns is not retired", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await r.task());
    await s.w.settled(before);
    const other = await s.w.agent("other");
    await s.w.tx((w) => assign(w, before, { to: { agent: other }, by: s.w.owner, authority: "owner" }));
    await s.w.settled(before, 2);
    await s.w.tx(async (x) => {
      await retractRoutineSubscriptions(x.tx, x.ws, "billing", []);
      await x.tx.query("delete from core.schedules where workspace_id = $1 and id = $2", [x.ws, r.sched]);
    });
    const { store, engine } = s.w.core;
    expect(await closeRetiredRoutineTasks(store, { engine, now: () => new Date(), attests: () => false })).toBe(0);
    expect(await s.w.q("select status, assignee_agent_id from core.tasks where id = $1", [before])).toEqual([{ status: "open", assignee_agent_id: other }]);
  }));

test("another module's routine does not adopt a standing task by title", () =>
  run(async (s) => {
    const r = await routine(s, "biller", "billing.invoices");
    await s.post({ id: "i1", text: "new invoice attached" });
    await s.w.core.pass();
    const before = TaskId.parse(await r.task());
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
    expect((await s.w.q("select task_id from core.subscriptions where routine = 'other.invoices'"))[0]?.task_id ?? null).toBeNull();
    await s.post({ id: "i2", text: "another invoice" });
    await s.w.core.pass();
    const after = TaskId.nullable().parse((await s.w.q("select task_id from core.subscriptions where routine = 'other.invoices'"))[0]?.task_id ?? null);
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  }));

test("Day 0 history never wakes an event routine, while a live event does and a module subscription still hears both", () =>
  run(async (s) => {
    const r = await routine(s, "calendar", "aria.calendar-replies");
    await s.sub();
    s.ref.handle = async () => [];
    await s.post({ id: "old", text: "invoice from last week", day0: true });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    await s.post({ id: "new", text: "invoice reply" });
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["new"]);
    expect(s.handled.flat().map((e) => e.sourceId)).toEqual(["old", "new"]);
  }));

test("a paused third-party event routine delivers nothing", () =>
  run(async (s) => {
    const recipe = [`${CONN}.history`];
    const r = await routine(s, "vendor-bot", "vendor.watch", { paused: true, tools: recipe });
    // A routine that opted into history keeps the retained backlog through its pause.
    const old = await routine(s, "historian", "vendor.history", { paused: true, history: true });
    await s.post({ id: "v1", text: "invoice while paused" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    // Its install resumes the schedule row through settings; the routine starts with news, whether or not a pass saw
    // it paused.
    await s.post({ id: "v1b", text: "invoice just before install" });
    const resume = (sched: string) => s.w.core.settings.ownerSave(s.w.ws, s.w.ownerId, [{ subject: { kind: "schedule", schedule: sched, field: "paused" }, value: false, base: 0 }], "board");
    expect(await resume(r.sched)).toMatchObject({ rev: { [`schedule:${r.sched}:paused`]: 1 } });
    await resume(old.sched);
    await s.post({ id: "v2", text: "invoice after install" });
    await s.w.core.pass();
    const task = await r.task();
    expect(await routineIds(s, task)).toEqual(["v2"]);
    // The recipe's event input carries its tools, and its standing task holds them too.
    expect((await inputsOf(s, TaskId.parse(task)))[0]?.tools).toEqual(recipe);
    expect((await s.w.q("select tools from core.tasks where id = $1", [task]))[0]?.tools).toEqual(recipe);
    expect(await routineIds(s, await old.task())).toEqual(["v1", "v1b", "v2"]);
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
    // The agent's standing task is its event routine's, filed at the first enqueue.
    const r = await routine(s, "tracker", "tracker.watch", { filter: Selector.parse({ connection: "nothing", resource: "*" }) });
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_task", filter: { connection: "core", resource: "*", kind: ["task.done", "task.assigned"] } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher'"))[0]?.id);
    s.ref.handle = async (events) => events.filter((e) => e.kind === "task.done").map((e) => ({ kind: "enqueue", position: e.position, agent: "tracker", body: { done: e.body } }));
    const other = await s.w.agent("doer");
    const t = await s.w.task(other, { title: "finish me" });
    // A reassignment names its number, its new assignee by key and the task's markers, with the verified actor.
    await s.w.tx((x) => assign(x, t, { to: { agent: r.agent }, by: s.w.owner, authority: "owner" }));
    await drained(s, sub);
    const moved = s.handled.flat().filter((e) => e.kind === "task.assigned");
    const n = Number((await s.w.q("select number from core.tasks where id = $1", [t]))[0].number);
    expect(moved.map((e) => [e.taskId, e.body, e.actor])).toEqual([[t, { number: n, to: "tracker", markers: [], labels: [], filings: [] }, s.w.owner]]);
    s.handled.length = 0;
    await s.w.tx((x) => close(x, t, "done", s.w.owner));
    await drained(s, sub);
    const seen = s.handled.flat().filter((e) => e.kind === "task.done");
    expect(seen.map((e) => [e.kind, e.taskId])).toEqual([["task.done", t]]);
    const number = Number((await s.w.q("select number from core.tasks where id = $1", [t]))[0].number);
    expect(seen[0]?.body).toEqual({ number, data: { holds_write: false, reported: false, last_run: "done", last_why: null }, labels: [], filings: [] });
    const created = await s.w.q("select body from events.log where kind = 'task.created' and task_id = $1", [t]);
    expect(created.map((e) => e.body)).toEqual([{ number, markers: [], labels: [], filings: [] }]);
    const inputs = await s.w.q("select body from core.inputs where task_id = $1 and key like 'sub:%'", [await r.task()]);
    expect(inputs.map((i) => i.body)).toEqual([{ kind: "subscriber", module: "watcher", position: seen[0]?.position, body: { done: { number, data: { holds_write: false, reported: false, last_run: "done", last_why: null }, labels: [], filings: [] } } }]);
    // A routine that may not run refuses an enqueue addressed to it.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "enqueue", position: e.position, agent: "tracker", routine: "tracker.watch", body: {} }));
    await s.w.q("update core.schedules set paused = true where id = $1", [r.sched]);
    const t2 = await s.w.task(other, { title: "and me" });
    await s.w.tx((x) => close(x, t2, "done", s.w.owner));
    await drained(s, sub);
    expect((await s.w.q("select why from core.dispositions where outcome = 'refused'")).map((d) => String(d.why))).toEqual([expect.stringContaining("routine tracker.watch may not run now")]);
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

test("a button's reply is exact: a question since answered refuses it, where typed words still land as a message", () =>
  run(async (s) => {
    const agent = await s.w.agent("asker2");
    const task = await s.w.task(agent, { title: "asked once" });
    await s.w.settled(task);
    const sub = await s.sub();
    // The task no longer waits (the owner answered on the Board): a button names the old wait.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "reply", position: e.position, task, wait: "o:reply:q", ...((e.body as { text: string }).text === "tap" ? { exact: true } : {}), body: (e.body as { text: string }).text }));
    await s.post({ id: "t1", text: "tap", owner: true });
    await s.post({ id: "t2", text: "typed", owner: true });
    await drained(s, sub);
    expect((await s.w.q("select why from core.dispositions where outcome = 'refused' order by at")).map((r) => String(r.why))).toEqual([expect.stringContaining("no longer open")]);
    expect((await s.w.q("select body from core.comments where task_id = $1 and kind = 'comment'", [task])).map((r) => r.body)).toEqual(["typed"]);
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
    expect(refused.map((r) => String(r.why))).toEqual([expect.stringContaining("does not carry the owner's authority"), expect.stringContaining("waits on the owner's answer to another question")]);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [task])).toEqual([]);
    // A module that does not own the connection cannot reply, even for the owner's own message.
    const reader = await s.w.agent("reader", false, "other");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, reader, CONN]);
    s.ref.calls = { as: "reader", tools: {} };
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "chat", filter: { connection: CONN, resource: "*" } }]));
    const otherSub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'other'"))[0]?.id);
    const handle = s.ref.handle;
    const id = (e: Delivered) => (e.body as { id: string }).id;
    s.ref.handle = async (events, handler) =>
      handler === "chat" ? events.filter((e) => id(e) === "x1").map((e) => ({ kind: "reply", position: e.position, task, wait: "o:reply:q", body: "yes" })) : handle(events.filter((e) => id(e) !== "x1"), handler);
    await s.post({ id: "x1", text: "now", owner: true });
    await drained(s, otherSub);
    await drained(s, sub);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [task])).toEqual([]);
    expect((await s.w.q("select why from core.dispositions where outcome = 'refused' and why like 'other.%'")).length).toBe(1);
    await s.post({ id: "o1", text: "now", owner: true });
    await drained(s, sub);
    const said = await s.w.q("select authority, author from core.comments where task_id = $1", [task]);
    expect(said).toEqual([{ authority: "owner", author: expect.objectContaining({ kind: "connector", attestedOwner: true }) }]);
    expect((await s.w.q("select status, waiting_on from core.tasks where id = $1", [task]))[0]).toEqual({ status: "open", waiting_on: null });
    // Each reply's outcome comes back as its module's own event, once, naming the event that asked.
    const outcomes = await s.w.q("select source, actor, body from events.log where kind = 'reply.outcome' order by position");
    expect(outcomes.map((o) => [o.source, o.body.outcome, o.body.position])).toEqual([
      ["watcher", "refused", String(await s.position("n1"))],
      ["watcher", "refused", String(await s.position("s1"))],
      ["other", "refused", String(await s.position("x1"))],
      ["watcher", "applied", String(await s.position("o1"))],
    ]);
    expect(outcomes.every((o) => o.actor.kind === "system")).toBe(true);
    expect(outcomes[1]?.body.why).toContain("another question");
    // The owner hears where they wrote that the stale answer did not land.
    expect((await s.w.q("select body->>'text' as text from events.log where kind = 'notice.owner'")).map((r) => r.text)).toEqual([expect.stringContaining("didn't reach its task")]);
    // The owner replaying the event whose reply landed adds no second reply and no second receipt.
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, await s.position("o1"), s.w.owner)).toBeUndefined();
    expect((await s.w.q("select 1 from core.comments where task_id = $1", [task])).length).toBe(1);
    expect((await s.w.q("select 1 from events.log where kind = 'reply.outcome'")).length).toBe(4);
    // Once nothing waits, a reply to the old question still reaches its task, as the owner's word.
    await s.post({ id: "s2", text: "stale", owner: true });
    await drained(s, sub);
    expect((await s.w.q("select 1 from core.comments where task_id = $1", [task])).length).toBe(2);
  }));

test("an unbound reply never answers a pending question, and its receipt reaches only its own module", () =>
  run(async (s) => {
    const agent = await s.w.agent("asker");
    const task = await s.w.task(agent, { title: "asks the owner" });
    await s.w.settled(task);
    await s.w.q("update core.tasks set status = 'waiting_owner', waiting_on = $2 where id = $1", [task, JSON.stringify({ kind: "reply", run: "r-ask", wait: "o:reply:q", requester: { kind: "owner" } })]);
    // Another module reading everything the watcher module emits.
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "notes", filter: { connection: "watcher", resource: "*" } }]));
    const otherSub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'other'"))[0]?.id);
    const sub = await s.sub();
    // The watcher module also reads its own emitted events.
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }, { handler: "receipts", filter: { connection: "watcher", resource: "*" } }]));
    const receiptsSub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'watcher' and handler = 'receipts'"))[0]?.id);
    const seen: Record<string, string[]> = { notes: [], on_chat: [], receipts: [] };
    s.ref.handle = async (events, handler) => {
      seen[handler ?? ""]?.push(...events.map((e) => e.kind));
      return handler === "on_chat" ? events.filter((e) => e.kind === "message").map((e) => ({ kind: "reply", position: e.position, task, body: "yes" })) : [];
    };
    await s.post({ id: "u1", text: "now", owner: true });
    await drained(s, sub);
    await drained(s, otherSub);
    await drained(s, receiptsSub);
    expect(await s.w.q("select 1 from core.comments where task_id = $1 and kind = 'comment'", [task])).toEqual([]);
    expect((await s.w.q("select body from events.log where kind = 'reply.outcome'"))[0]?.body).toMatchObject({ outcome: "refused", why: expect.stringContaining("another question") });
    expect(seen.on_chat).toEqual(["message"]);
    expect(seen.receipts).toEqual(["reply.outcome"]);
    expect(seen.notes).toEqual([]);
    // A wait on another agent's answer is not the owner's to answer: the owner's unbound reply lands beside it.
    await s.w.q("update core.tasks set waiting_on = $2 where id = $1", [task, JSON.stringify({ kind: "reply", run: "r-ask", wait: "o:reply:p", requester: { kind: "agent", agent: agent, task } })]);
    await s.post({ id: "u2", text: "now", owner: true });
    await drained(s, sub);
    expect((await s.w.q("select 1 from core.comments where task_id = $1 and kind = 'comment'", [task])).length).toBe(1);
  }));

test("a reply to an agent's chat lands on its chat task, and names one target", () =>
  run(async (s) => {
    const agent = await s.w.agent("aide");
    const chat = await s.w.task(agent, { title: "Chat with aide" });
    await s.w.settled(chat);
    await channelChat(s.w.q, agent, chat);
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.map((e) => {
        const text = (e.body as { text: string }).text;
        return text === "both" ? { kind: "reply", position: e.position, agent: "aide", task: chat, body: text } : text === "waited" ? { kind: "reply", position: e.position, agent: "aide", wait: "o:reply:q", body: text } : { kind: "reply", position: e.position, agent: "aide", body: text };
      });
    await s.post({ id: "a1", text: "both", owner: true });
    await s.post({ id: "a2", text: "waited", owner: true });
    await s.post({ id: "a3", text: "hello", owner: true });
    await drained(s, sub);
    expect(await s.w.q("select body, authority from core.comments where task_id = $1 and kind = 'comment'", [chat])).toEqual([{ body: "hello", authority: "owner" }]);
    expect((await s.w.q("select why from core.dispositions where outcome = 'refused'")).map((r) => String(r.why))).toEqual([expect.stringContaining("names one task"), expect.stringContaining("names one task")]);
  }));

test("each Slack thread its own chat and the DM its own, a second message reusing its thread's chat", () =>
  run(async (s) => {
    const agent = await s.w.agent("aide");
    const chat = await s.w.task(agent, { title: "Chat with aide" });
    await channelChat(s.w.q, agent, chat);
    const sub = await s.sub();
    // Each owner message lands on the chat for the conversation it came by: the effect names none, so the event's own body
    // supplies the account, channel, thread and link, as an unmigrated source's reply does.
    s.ref.handle = async (events) => events.map((e) => ({ kind: "reply", position: e.position, agent: "aide", body: (e.body as { text: string }).text }));
    await s.post({ id: "t1", text: "first thread", owner: true, thread: "100.1", url: "https://example.slack.com/archives/C1/p1001", account: "acct" });
    await s.post({ id: "t2", text: "second thread", owner: true, thread: "200.2", account: "acct" });
    await s.post({ id: "d1", text: "in the DM", owner: true, account: "acct" });
    await s.post({ id: "t3", text: "again in the first", owner: true, thread: "100.1", account: "acct" });
    for (let i = 0; i < 3 && BigInt((await s.subRow(sub)).position) < (await s.head()); i++) await drained(s, sub);
    // One chat per conversation: two for the threads, and the DM's own (the agent's `chat_task`).
    const chats = (await s.w.q("select id, conversation, conversation_channel, conversation_thread, conversation_url from core.tasks where chat_agent = $1 order by conversation nulls first", [agent])) as { id: string; conversation: string | null }[];
    expect(chats.map((c) => c.conversation)).toEqual([null, `${CONN}|acct|C1|100.1`, `${CONN}|acct|C1|200.2`]);
    expect(chats[0]!.id).toBe(chat);
    // Each thread chat names its channel, its thread root and a link back to the thread.
    expect(chats[1]).toMatchObject({ conversation_channel: "C1", conversation_thread: "100.1", conversation_url: expect.stringContaining("/archives/C1/p1001") });
    expect(chats[2]).toMatchObject({ conversation_channel: "C1", conversation_thread: "200.2" });
    // The second message in the first thread landed on that thread's own chat, not a fourth chat.
    const bodies = async (id: string) => (await s.w.q("select body from core.comments where task_id = $1 and kind = 'comment' order by at", [id])).map((r) => r.body as string);
    expect(await bodies(chats[1]!.id)).toEqual(["first thread", "again in the first"]);
    expect(await bodies(chats[2]!.id)).toEqual(["second thread"]);
    expect(await bodies(chat)).toEqual(["in the DM"]);
    expect((await s.w.q("select count(*)::int as n from core.tasks where chat_agent = $1", [agent]))[0]).toMatchObject({ n: 3 });
  }));

test("an owner's stop ends the live run on that agent's chat only, once, and its receipt reaches only its own module", () =>
  run(async (s) => {
    const agent = await s.w.agent("aide");
    const gate = Promise.withResolvers<void>();
    s.w.bodies.set(agent, async () => (await gate.promise, {}));
    const chat = await s.w.task(agent, { title: "Chat with aide" });
    await channelChat(s.w.q, agent, chat);
    await until("the chat's run is live", async () => (await s.w.attempts(chat)).length === 1);
    // Another module reading everything the watcher module emits, and the watcher reading its own receipts.
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "notes", filter: { connection: "watcher", resource: "*" } }]));
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }, { handler: "receipts", filter: { connection: "watcher", resource: "*" } }]));
    const subOf = async (m: string, h: string) => z.string().parse((await s.w.q("select id from core.subscriptions where module = $1 and handler = $2", [m, h]))[0]?.id);
    const [sub, otherSub, receiptsSub] = [await subOf("watcher", "on_chat"), await subOf("other", "notes"), await subOf("watcher", "receipts")];
    const seen: Record<string, string[]> = { notes: [], receipts: [] };
    s.ref.handle = async (events, handler) => {
      if (handler !== "on_chat") return (seen[handler ?? ""]?.push(...events.map((e) => e.kind)), []);
      return events.map((e) => ({ kind: "stop", position: e.position, agent: (e.body as { text: string }).text }));
    };
    // Not the owner's word, and an agent with no chat: both refused, and the run goes on.
    await s.post({ id: "t1", text: "aide" });
    await s.post({ id: "t2", text: "nobody", owner: true });
    await drained(s, sub);
    expect((await s.w.attempts(chat))[0]).toMatchObject({ state: "running" });
    await s.post({ id: "t3", text: "aide", owner: true });
    await drained(s, sub);
    expect((await s.w.attempts(chat))[0]).toMatchObject({ state: "superseded", why: "stopped by the owner" });
    gate.resolve();
    // With no live run left, a second stop is idle; a replay of the one that stopped stops nothing and adds no receipt.
    await s.post({ id: "t4", text: "aide", owner: true });
    await drained(s, sub);
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, await s.position("t3"), s.w.owner)).toBeUndefined();
    await drained(s, sub);
    await drained(s, otherSub);
    await drained(s, receiptsSub);
    const outcomes = await s.w.q("select source, body from events.log where kind = 'stop.outcome' order by position");
    expect(outcomes.map((o) => [o.source, o.body.outcome])).toEqual([["watcher", "refused"], ["watcher", "refused"], ["watcher", "stopped"], ["watcher", "idle"]]);
    expect(outcomes[0]?.body.why).toContain("does not carry the owner's authority");
    expect(outcomes[1]?.body.why).toContain("agent nobody has no chat");
    expect(seen.receipts).toEqual(["stop.outcome", "stop.outcome", "stop.outcome", "stop.outcome"]);
    expect(seen.notes).toEqual([]);
  }));

test("a stop batched after the owner's message stops the run that message starts; a reassigned chat is not the agent's", () =>
  run(async (s) => {
    const agent = await s.w.agent("aide");
    const gate = Promise.withResolvers<void>();
    s.w.bodies.set(agent, async () => (await gate.promise, {}));
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.map((e) => {
        const text = (e.body as { text: string }).text;
        return text === "/stop" ? { kind: "stop", position: e.position, agent: "aide" } : { kind: "reply", position: e.position, agent: "aide", body: text };
      });
    // Both in one batch: the message's run starts before the stop is applied, so the stop ends it.
    await s.postAll([{ id: "b1", text: "start something", owner: true }, { id: "b2", text: "/stop", owner: true }]);
    await drained(s, sub);
    expect(s.handled.some((b) => ids(b).join(",") === "b1,b2")).toBe(true);
    const chat = TaskId.parse((await s.w.q("select chat_task from core.agents where id = $1", [agent]))[0]?.chat_task);
    expect((await s.w.q("select body from events.log where kind = 'stop.outcome'")).map((r) => r.body.outcome)).toEqual(["stopped"]);
    // Stopped before it ran: no run is live, and none runs after.
    await s.w.core.pass();
    expect(await s.w.pending(agent, chat)).toMatchObject({ live_run: null });
    expect((await s.w.attempts(chat)).filter((a) => a.state === "running")).toEqual([]);
    gate.resolve();
    // The task moved to another agent (a chat no longer can; this is a pointer left from before): it stops nothing of the new assignee's.
    const other = await s.w.agent("other-aide");
    await s.w.q("update core.tasks set assignee_agent_id = $2, chat_agent = null where id = $1", [chat, other]);
    await s.post({ id: "b3", text: "/stop", owner: true });
    await drained(s, sub);
    expect((await s.w.q("select body from events.log where kind = 'stop.outcome' order by position")).map((r) => r.body.why ?? r.body.outcome)).toEqual(["stopped", expect.stringContaining("has no chat it is assigned")]);
  }));

test("a stop in a thread with no chat of its own stops nothing, never the DM's chat", () =>
  run(async (s) => {
    const agent = await s.w.agent("aide");
    // The DM's first turn runs a body that does nothing, installed before its task so the live one replaces it between settled runs.
    s.w.bodies.set(agent, async () => ({}));
    const dm = await s.w.task(agent, { title: "Chat with aide" });
    await s.w.settled(dm);
    await channelChat(s.w.q, agent, dm);
    // A live run on the DM's chat: a stop asked in an unrelated thread (no chat of its own) must leave it running.
    const gate = Promise.withResolvers<void>();
    s.w.bodies.set(agent, async () => (await gate.promise, {}));
    const sub = await s.sub();
    s.ref.handle = async (events) =>
      events.map((e) =>
        (e.body as { text: string }).text === "/stop"
          ? { kind: "stop", position: e.position, agent: "aide" }
          : { kind: "reply", position: e.position, agent: "aide", body: (e.body as { text: string }).text },
      );
    // A failed check below must still release the run: a held run keeps the world from closing, and the timeout would hide the failure.
    try {
      await s.post({ id: "s1", text: "start", owner: true });
      await drained(s, sub);
      // The run the reply started is claimed on its own, after the subscription has read the reply.
      await until("the DM's run is live", async () => (await s.w.attempts(dm)).some((a) => a.state === "running"));
      await s.post({ id: "s2", text: "/stop", owner: true, thread: "9.9" });
      await drained(s, sub);
      // The stop names no run in that thread, so it is idle; the DM's run was never touched.
      expect((await s.w.q("select body from events.log where kind = 'stop.outcome' order by position")).map((r) => r.body.outcome)).toEqual(["idle"]);
      expect((await s.w.attempts(dm)).some((a) => a.state === "running")).toBe(true);
    } finally {
      gate.resolve();
    }
  }));

test("a /stop written in a thread without a mention reaches the chat the bot mention opened, and answers as its entry", () =>
  run(async (s) => {
    const agent = await s.w.agent("aide");
    // The bot mention opened thread 5.1's chat through `slack:bot`: the chat's key carries that entry.
    const thread = { key: `${CONN}|acct|C1|5.1|slack:bot`, channel: "C1", thread: "5.1", url: "https://example.slack.com/archives/C1/p51" };
    const chat = await s.w.tx((x) => conversationChat(x, agent, s.w.owner, thread));
    if (!chat) throw new Error("the thread's chat was not made");
    const gate = Promise.withResolvers<void>();
    s.w.bodies.set(agent, async () => (await gate.promise, {}));
    await until("the thread chat's run is live", async () => (await s.w.attempts(chat)).length === 1);
    const sub = await s.sub();
    s.ref.handle = async (events) => events.map((e) => ({ kind: "stop", position: e.position, agent: "aide" }));
    // The owner's own /stop in that thread with no mention: Slack's event carries no entry, so its key has no `|slack:bot`.
    await s.post({ id: "x1", text: "/stop", owner: true, thread: "5.1", account: "acct" });
    await drained(s, sub);
    expect((await s.w.attempts(chat))[0]).toMatchObject({ state: "superseded", why: "stopped by the owner" });
    expect((await s.w.q("select body from events.log where kind = 'stop.outcome'")).map((r) => (r.body as { outcome: string }).outcome)).toEqual(["stopped"]);
    // The answer goes back in the thread, as the entry the chat was opened with (the bot the owner mentioned).
    const notice = (await s.w.q("select body from events.log where kind = 'notice.owner' and body->>'kind' = 'reply'"))[0]?.body as Record<string, unknown>;
    expect(notice).toMatchObject({ channel: "C1", thread: "5.1", entry: "slack:bot" });
    gate.resolve();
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
    // Another module's agent, even holding the read grant, is not this module's identity.
    const stranger = await s.w.agent("stranger", false, "elsewhere");
    const reader = await s.w.agent("reader", false, "other");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $4, 'history'), ($1, $3, $4, 'history')", [s.w.ws, stranger, reader, CONN]);
    s.ref.calls = { as: "stranger", tools: {} };
    await s.post({ id: "g2" });
    await drained(s, sub);
    for (const id of ids) await drained(s, id);
    expect(got.chat).toEqual([]);
    s.ref.calls = { as: "reader", tools: {} };
    await s.post({ id: "g3" });
    await drained(s, sub);
    for (const id of ids) await drained(s, id);
    expect(got.chat).toEqual(["message"]);
    // The emitted notes stay with their producer's name; the wildcard reader never saw them.
    expect(got.notes).toEqual(["note.made", "note.made", "note.made"]);
  }));

test("a history routine that has not run reads what is still retained, past any pruning", () =>
  run(async (s) => {
    await s.post({ id: "h0", text: "invoice before the routine" });
    const r = await routine(s, "keeper", "keeper.history", { paused: true, history: true });
    await s.post({ id: "h1", text: "invoice soon pruned" });
    await s.w.core.pass();
    await prune(s.w.core.store, s.w.ws, new Date(Date.now() + 60_000));
    await s.post({ id: "h2", text: "invoice kept" });
    await s.w.q("update core.schedules set paused = false where id = $1", [r.sched]);
    await until("the retained invoice", async () => (await routineIds(s, await r.task())).length > 0 || (await s.w.core.pass(), false));
    expect(await routineIds(s, await r.task())).toEqual(["h2"]);
    expect((await s.w.q("select state from core.subscriptions where routine = 'keeper.history'"))[0]?.state).toBe("active");
  }));

test("a reply attaches the files its module staged for it, once; a say is a reply notice for the owner's event only", () =>
  run(async (s) => {
    const agent = await s.w.agent("asker");
    const task = await s.w.task(agent, { title: "gets a photo" });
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
        { kind: "say", position: e.position, text: `heard ${String((e.body as { text: string }).text)}` },
        { kind: "reply", position: e.position, task, body: "the photo", files: ["message:1:0", "message:2:0", input] },
      ]);
    await s.post({ id: "p1", text: "one", owner: true });
    await drained(s, sub);
    expect(await s.w.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [task])).toEqual([{ name: "message:1:0.jpg", text: "mine" }]);
    expect(await s.w.q("select module, key from core.staged_files order by module")).toEqual([{ module: "other", key: "message:2:0" }, { module: "watcher", key: input }]);
    // The other module's key isn't this module's file: the owner hears that a file didn't come through.
    expect((await s.w.q("select body->>'text' as text from events.log where kind = 'notice.owner' order by position")).map((r) => r.text)).toEqual([expect.stringContaining("expired before it reached its task"), "heard one"]);
    // The line names the task the event's reply landed on, so a reply to it threads back there.
    expect((await s.w.q("select task_id from events.log where kind = 'notice.owner' and body->>'text' = 'heard one'"))[0]?.task_id).toBe(task);
    // Replayed, the event attaches nothing twice and says nothing twice.
    expect(await s.w.core.subscriptions.replay(s.w.ws, sub, await s.position("p1"), s.w.owner)).toBeUndefined();
    expect((await s.w.q("select 1 from core.attachments where task_id = $1", [task])).length).toBe(1);
    expect((await s.w.q("select 1 from events.log where kind = 'notice.owner'")).length).toBe(2);
    // Someone else's message gets no say.
    await s.post({ id: "n1", text: "two" });
    await drained(s, sub);
    expect((await s.w.q("select 1 from events.log where kind = 'notice.owner'")).length).toBe(2);
    expect((await s.w.q("select why from core.dispositions where outcome = 'refused' and why like '%say refused%'")).length).toBe(1);
  }));

test("a routine whose agent is off keeps what it has not read and runs on it once the agent is back", () =>
  run(async (s) => {
    const r = await routine(s, "away", "billing.away");
    await s.w.q("update core.agents set enabled = false where id = $1", [r.agent]);
    await s.post({ id: "o1", text: "invoice while off" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    // An event older than the replay window is let go, not replayed.
    await s.w.q("update events.log set at = now() - interval '8 days' where source_id = 'o1'");
    await s.post({ id: "o2", text: "invoice later, still off" });
    await s.w.core.pass();
    await s.w.q("update core.agents set enabled = true where id = $1", [r.agent]);
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["o2"]);
    // A routine the owner paused still starts with news when resumed: only an off agent keeps its backlog.
    const paused = await routine(s, "napper", "billing.nap", { paused: true });
    await s.post({ id: "o3", text: "invoice while paused" });
    await s.w.core.pass();
    await s.w.q("update core.schedules set paused = false where id = $1", [paused.sched]);
    await s.post({ id: "o4", text: "invoice after the pause" });
    await s.w.core.pass();
    expect(await routineIds(s, await paused.task())).toEqual(["o4"]);
  }));

test("an agent's input stays owed while it is off, and its wake is delivered when it is back", () =>
  run(async (s) => {
    const agent = await s.w.agent("sleeper");
    const task = await s.w.task(agent);
    await s.w.settled(task);
    const runs = (await s.w.attempts(task)).length;
    await s.w.q("update core.agents set enabled = false where id = $1", [agent]);
    await s.w.tx((x) => enqueue(x, { agent, task, key: "n1", input: { sender: { kind: "system" }, authority: "external", body: { kind: "note", text: "while off" } } }));
    await s.w.tx((x) => wake(x, { agent, task, due: new Date(Date.now() - 1000), note: "follow up", key: "w1", sender: { kind: "system" }, authority: "external" }));
    await s.w.core.pass();
    // No run is started to be refused: the input and the wake's note wait, unfailed.
    expect(await s.w.attempts(task)).toHaveLength(runs);
    expect((await s.w.q("select 1 from core.inputs where task_id = $1 and key = 'wake:w1'", [task])).length).toBe(1);
    const pending = await s.w.pending(agent, task);
    expect(pending.failed_rev).toBeNull();
    expect(BigInt(pending.revision) > BigInt(pending.acked)).toBe(true);
    await s.w.q("update core.agents set enabled = true where id = $1", [agent]);
    await until("the owed input to run", async () => (await s.w.attempts(task)).length > runs || (await s.w.core.pass(), false));
  }));

test("two concurrent wakes with one key: exactly one reports armed", () =>
  run(async (s) => {
    const agent = await s.w.agent("sleeper");
    // Two tasks, so the task-scoped lookup cannot see the other wake: only the key's unique constraint decides.
    const [one, two] = [await s.w.task(agent), await s.w.task(agent)];
    await s.w.settled(one);
    await s.w.settled(two);
    const due = new Date(Date.now() + 3_600_000);
    const set = (task: typeof one) => s.w.tx((x) => wake(x, { agent, task, due, note: "n", key: "same", sender: { kind: "system" }, authority: "external" }));
    const armed = await Promise.all([set(one), set(two)]);
    expect(armed.filter(Boolean)).toHaveLength(1);
    expect((await s.w.q("select 1 from core.wakes where key = 'same'")).length).toBe(1);
  }));

test("a refused module's subscriptions resume where they stood, within the replay window", () =>
  run(async (s) => {
    const sub = await s.sub();
    const r = await routine(s, "watcher-agent", "watcher.sees");
    await s.post({ id: "p1" });
    await drained(s, sub);
    const stood = (await s.subRow(sub)).position;
    // The module is refused at load: its subscriptions go with its declarations, but where they stood is kept.
    await s.w.tx((x) => parkSubscriptions(x.tx, x.ws, "watcher"));
    await s.w.q("delete from core.subscriptions where module = 'watcher' or routine = 'watcher.sees'");
    await s.post({ id: "p2", text: "invoice while refused" });
    await s.post({ id: "p3", text: "invoice while refused too" });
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
    await s.post({ id: "p4" });
    const fresh = await s.sub();
    expect(BigInt((await s.subRow(fresh)).position)).toBe(await s.head());
    // Parked longer ago than the replay window: only the window is replayed.
    await s.w.tx((x) => parkSubscriptions(x.tx, x.ws, "watcher"));
    await s.w.q("delete from core.subscriptions where module = 'watcher'");
    await s.w.q("update core.parked_cursors set position = 1");
    // A subscription it never had starts where the module was first refused.
    await s.w.q("delete from core.parked_cursors where key like 'module:%'");
    await s.w.q("update events.log set at = now() - interval '9 days' where source_id in ('p1', 'p2', 'p3')");
    const windowed = await s.sub();
    expect(BigInt((await s.subRow(windowed)).position)).toBe(await s.position("p3"));
    // One that asks for history, and never had a subscription, starts at the retained history, not at the refusal mark.
    await s.w.q("delete from core.subscriptions where module = 'watcher'");
    await s.w.tx((x) => parkSubscriptions(x.tx, x.ws, "watcher"));
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" }, history: true }]));
    expect(BigInt((await s.w.q("select position from core.subscriptions where module = 'watcher'"))[0]?.position)).toBe(0n);
  }));

// A7: the open refusals a subscription holds, by connection.
const refusals = (s: S, sub: string) => s.w.q("select position, source_id, why, detail from core.dispositions where subject = $1 and outcome = 'refused' and resolved_at is null", [`subscription:${sub}`]);
const resolvedRefusal = (s: S, sub: string) => s.w.q("select resolved_at from core.dispositions where subject = $1 and outcome = 'refused'", [`subscription:${sub}`]);

test("a wildcard module subscriber gets every readable source and records no refusal for an ungranted connection; sync clears a stale one", () =>
  run(async (s) => {
    const got: Record<string, string[]> = {};
    const keys: unknown[] = [];
    s.ref.handle = async (events, handler) => (keys.push(...events.map((e) => e.sourceId)), (got[handler ?? ""] ??= []).push(...ids(events)), []);
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "all", filter: { connection: "*", resource: "*" } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'other'"))[0]?.id);
    // A batch of only the ungranted connection's events is filtered whole, and nothing is recorded: the selector reached it
    // only through `*`, so there is no refusal to make.
    await s.post({ id: "a1", text: "secret words" });
    await drained(s, sub);
    expect(got.all).toBeUndefined();
    expect(await refusals(s, sub)).toEqual([]);
    // The readable connection still flows, in the same batch as more ungranted events.
    await s.postAll([{ id: "a2" }, { id: "m1", connection: "mail" }, { id: "a3" }]);
    await drained(s, sub);
    expect(got.all).toEqual(["m1"]);
    // Each delivered event carries its key, so a consumer can tell a re-delivery from news.
    expect(keys).toEqual([expect.stringContaining("m1")]);
    expect(await refusals(s, sub)).toEqual([]);
    // The spurious refusal the live install carried. Retention keeps an open row, and a module sync with the wildcard
    // selector resolves it, so the stale rows clear at module load without waiting for another event.
    await s.w.q("insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail) values ($1, 'subscription', $2, 'refused', $3, $4)", [s.w.ws, `subscription:${sub}`, `not granted a read of ${CONN}: its events are not delivered to this subscriber`, JSON.stringify({ subscription: sub, connection: CONN })]);
    expect(await refusals(s, sub)).toHaveLength(1);
    await sourcesRetention({ store: s.w.core.store, now: () => new Date() });
    expect(await refusals(s, sub)).toHaveLength(1);
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "all", filter: { connection: "*", resource: "*" } }]));
    expect(await refusals(s, sub)).toEqual([]);
    expect(await resolvedRefusal(s, sub)).toEqual([{ resolved_at: expect.any(Date) }]);
    // A module whose own agent holds the read grant but is off is unavailable, not refused: nothing is recorded.
    const reader = await s.w.agent("third-reader", false, "third");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, reader, CONN]);
    await s.w.q("update core.agents set enabled = false where id = $1", [reader]);
    s.ref.calls = { as: "third-reader", tools: {} };
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "third", [{ handler: "third", filter: { connection: "*", resource: "*" } }]));
    const third = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'third'"))[0]?.id);
    await s.postAll([{ id: "a4" }, { id: "m2", connection: "mail" }]);
    await drained(s, third);
    expect(got.third).toEqual(["m2"]);
    expect(await refusals(s, third)).toEqual([]);
  }));

test("a wildcard event routine keeps reading a readable source and records no refusal for an ungranted connection; the next event clears a stale one", () =>
  run(async (s) => {
    const r = await routine(s, "wild", "wild.all", { filter: Selector.parse({ connection: "*", resource: "*" }) });
    await s.w.q("delete from core.grants where agent_id = $1", [r.agent]);
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where routine = 'wild.all'"))[0]?.id);
    await s.postAll([{ id: "w1" }, { id: "w2", connection: "mail" }]);
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["w2"]);
    expect(await refusals(s, sub)).toEqual([]);
    // A spurious refusal on the wildcard subscription is resolved by the next event that reaches the same ungranted
    // connection: it is settled, not refused, and nothing from it is delivered.
    await s.w.q("insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail) values ($1, 'subscription', $2, 'refused', $3, $4)", [s.w.ws, `subscription:${sub}`, `not granted a read of ${CONN}: its events are not delivered to this subscriber`, JSON.stringify({ subscription: sub, connection: CONN })]);
    expect(await refusals(s, sub)).toHaveLength(1);
    await s.post({ id: "w3" });
    await drained(s, sub);
    expect(await routineIds(s, await r.task())).toEqual(["w2"]);
    expect(await refusals(s, sub)).toEqual([]);
    expect(await resolvedRefusal(s, sub)).toEqual([{ resolved_at: expect.any(Date) }]);
    // Granted since: it is delivered too.
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history') on conflict do nothing", [s.w.ws, r.agent, CONN]);
    await s.post({ id: "w4" });
    await drained(s, sub);
    expect(await routineIds(s, await r.task())).toEqual(["w2", "w4"]);
    expect(await refusals(s, sub)).toEqual([]);
  }));

test("a module subscription that names an ungranted connection records one payload-free refusal, delivers nothing, and resolves when granted", () =>
  run(async (s) => {
    const got: Record<string, string[]> = {};
    s.ref.handle = async (events, handler) => ((got[handler ?? ""] ??= []).push(...ids(events)), []);
    await s.w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "only", filter: { connection: CONN, resource: "*" } }]));
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where module = 'other'"))[0]?.id);
    await s.post({ id: "x1", text: "secret words" });
    await drained(s, sub);
    expect(got.only).toBeUndefined();
    const first = await refusals(s, sub);
    expect(first).toEqual([{ position: null, source_id: null, why: expect.stringContaining(`not granted a read of ${CONN}`), detail: { subscription: sub, connection: CONN } }]);
    expect(JSON.stringify(first)).not.toContain("secret");
    // Refused again, it stays one open row; another connection's event does not reach this selector.
    await s.postAll([{ id: "x2", text: "still secret" }, { id: "m1", connection: "mail" }]);
    await drained(s, sub);
    expect(got.only).toBeUndefined();
    expect(await refusals(s, sub)).toHaveLength(1);
    // Granted to the module's own enabled agent: the next event from it is delivered and resolves the refusal.
    const reader = await s.w.agent("other-reader", false, "other");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, reader, CONN]);
    s.ref.calls = { as: "other-reader", tools: {} };
    await s.post({ id: "x3", text: "now readable" });
    await drained(s, sub);
    expect(got.only).toEqual(["x3"]);
    expect(await refusals(s, sub)).toEqual([]);
    expect(await resolvedRefusal(s, sub)).toEqual([{ resolved_at: expect.any(Date) }]);
  }));

test("an event routine that names an ungranted connection records one payload-free refusal, delivers nothing, and resolves when granted", () =>
  run(async (s) => {
    const r = await routine(s, "named", "named.only", { filter: Selector.parse({ connection: CONN, resource: "*" }) });
    await s.w.q("delete from core.grants where agent_id = $1", [r.agent]);
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where routine = 'named.only'"))[0]?.id);
    await s.post({ id: "e1", text: "secret words" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    const first = await refusals(s, sub);
    expect(first).toEqual([{ position: null, source_id: null, why: expect.stringContaining(`not granted a read of ${CONN}`), detail: { subscription: sub, connection: CONN } }]);
    expect(JSON.stringify(first)).not.toContain("secret");
    // A second event moves the one open row's time but never makes a second row.
    await s.post({ id: "e2", text: "still secret" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    expect(await refusals(s, sub)).toHaveLength(1);
    // Granted since: the next event is delivered and resolves the refusal.
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'history')", [s.w.ws, r.agent, CONN]);
    await s.post({ id: "e3", text: "now readable" });
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["e3"]);
    expect(await refusals(s, sub)).toEqual([]);
    expect(await resolvedRefusal(s, sub)).toEqual([{ resolved_at: expect.any(Date) }]);
  }));

test("a routine held on a required connection keeps its checkpoint; the window floor passing it is recorded with the move", () =>
  run(async (s) => {
    const r = await routine(s, "needy", "billing.needy");
    await s.w.q("update core.schedules set needs = '{slack}' where id = $1", [r.sched]);
    const sub = z.string().parse((await s.w.q("select id from core.subscriptions where routine = 'billing.needy'"))[0]?.id);
    const expired = () => s.w.q("select position, detail from core.dispositions where subject = $1 and outcome = 'window_expired' and resolved_at is null", [`subscription:${sub}`]);
    // Traffic it would never read passes out of the window with no record of a loss.
    await s.post({ id: "x1", text: "lunch?" });
    await s.w.core.pass();
    await s.w.q("update events.log set at = now() - interval '8 days' where source_id = 'x1'");
    await s.post({ id: "x2", text: "coffee?" });
    await s.w.core.pass();
    expect(await expired()).toEqual([]);
    const stood = BigInt((await s.subRow(sub)).position);
    expect(stood).toBe((await s.position("x2")) - 1n);
    await s.post({ id: "n1", text: "invoice while slack is down" });
    await s.w.core.pass();
    expect(await r.task()).toBeNull();
    expect(BigInt((await s.subRow(sub)).position)).toBe(stood);
    expect(await expired()).toEqual([]);
    // The replay window no longer covers n1: the checkpoint moves to the floor and the skipped interval is one open record.
    await s.w.q("update events.log set at = now() - interval '8 days' where source_id in ('x2', 'n1')");
    await s.post({ id: "n2", text: "invoice later" });
    await s.w.core.pass();
    const floor = BigInt((await s.subRow(sub)).position);
    expect(floor).toBe((await s.position("n2")) - 1n);
    expect(await expired()).toEqual([{ position: stood.toString(), detail: { subscription: sub, from: stood.toString(), to: floor.toString(), held: true } }]);
    // Passed again while still held, the same record grows instead of a second one.
    await s.w.q("update events.log set at = now() - interval '8 days' where source_id = 'n2'");
    await s.post({ id: "n3", text: "invoice still later" });
    await s.w.core.pass();
    const later = BigInt((await s.subRow(sub)).position);
    expect(later).toBe((await s.position("n3")) - 1n);
    expect(await expired()).toEqual([{ position: stood.toString(), detail: { subscription: sub, from: stood.toString(), to: later.toString(), held: true } }]);
    // Connected again: it runs on what the window kept.
    await s.w.q("update core.schedules set needs = '{}' where id = $1", [r.sched]);
    await s.w.core.pass();
    expect(await routineIds(s, await r.task())).toEqual(["n3"]);
    // Running again closes the hold's record.
    expect(await expired()).toEqual([]);
  }));
