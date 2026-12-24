import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { z } from "zod";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { enqueue, syncModuleSubscriptions } from "../../src/work/index.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../fixtures/source-world.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

setDefaultTimeout(30_000);

// The kernel's one due check (src/proc/due.ts), with the backstop off: each kind of timed work is made due with no NOTIFY (rows
// written by hand, the clock moved), so only the check can find it.
const HOUR = 3_600_000;
const YEARLY = "0 3 1 1 *";
const DAY0 = Date.UTC(2026, 5, 10, 12);
let w: HostWorld;
let worker: AgentId;
let ended: TaskId;
const handled: string[] = [];
const vendor = fakeVendor({ cursor: "time", overlapMs: HOUR, now: () => new Date(w.clock.frozenAt ?? 0) });
const empty = () => mkdtempSync(join(tmpdir(), "ahq-none-"));

beforeAll(async () => {
  w = await hostWorld({
    dirs: { official: empty() },
    dueClock: { tickMs: 50, backstopMs: 24 * HOUR },
    moduleTicks: true,
    search: {},
    sources: { loaded: [{ module: "test", connection: "test", decl: testDecl({ cursor: "time", overlapMs: HOUR, historyDays: 0 }) }], calls: vendor.calls, vault: memVault() },
    sourceNeeds: { bulkIngest: async () => true, enabled: async () => ({ features: ["intake"], appSources: [] }) },
    consumer: { subscribers: { handle: async (_m, _h, events) => (handled.push(...events.map((e) => e.sourceId)), []) }, callsOf: () => ({ tools: {} }) },
  });
  w.clock.frozenAt = DAY0;
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
  for (const c of ["test", "later"]) await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, 'test', '{}', $3)", [w.ws, c, c === "test" ? "connected" : "needs_connect"]);
  worker = await w.agent("worker");
  ended = await w.task(worker);
  await w.settled(ended);
}, 120_000);
afterAll(async () => {
  await w.close();
});

const at = (ms = 0) => new Date((w.clock.frozenAt ?? 0) + ms);
const has = async (sql: string, params: unknown[] = []) => (await w.q(sql, params)).length > 0;
/** Moves the clock an hour, past what was made due in that hour. */
const later = () => void (w.clock.frozenAt = (w.clock.frozenAt ?? 0) + HOUR);
/** An event written with no NOTIFY. */
const quietEvent = async (id: string, when = new Date()) =>
  String((await w.q(
    `with up as (update events.heads set position = position + 1 where workspace_id = $1 returning position)
     insert into events.log (workspace_id, position, source, source_id, kind, actor, body, at) select $1, position, 'core', $2, 'deploy.settled', '{"kind":"system"}', '{}', $3 from up returning position`,
    [w.ws, id, when],
  ))[0]?.position);
const schedule = async (key: string, o: { cron?: string; next?: Date; afterConnect?: string } = {}) =>
  z.string().parse((await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, after_connect) values ($1, $2, $3, $4, 'UTC', $5, 't', $6, $7) returning id", [w.ws, worker, JSON.stringify({ title: key }), o.cron ?? null, o.next ?? new Date(8.64e15), key, o.afterConnect ?? null]))[0]?.id);
const caughtUp = (table: string, position: string) => has(`select 1 from ${table} where position >= $1`, [position]);

/** One case a kind (or the kinds one arrangement makes due): what makes it due, and the sign that it ran. */
type Case = { kinds: string[]; due: () => Promise<() => Promise<boolean>> };
const cases: Case[] = [
  {
    kinds: ["engine/claims"],
    due: async () => {
      const id = (await w.q("select task_id from absurd.spawn_task('runs', 'attempt', '{}', '{\"max_attempts\":1}')"))[0]?.task_id;
      return () => has("select 1 from absurd.t_runs where task_id = $1 and attempts > 0", [id]);
    },
  },
  {
    kinds: ["scheduler/wakes"],
    due: async () => {
      await w.q("insert into core.wakes (workspace_id, key, agent_id, task_id, due_at, sender, authority, note) values ($1, 'soon', $2, $3, $4, '{\"kind\":\"system\"}', 'owner', 'look again')", [w.ws, worker, ended, at(HOUR)]);
      later();
      return async () => !(await has("select 1 from core.wakes"));
    },
  },
  {
    kinds: ["scheduler/due"],
    due: async () => {
      const task = await w.task(worker);
      await w.settled(task);
      await w.tx((x) => enqueue(x, { agent: worker, task, due: at(HOUR), key: "later", input: { sender: w.owner, authority: "owner", body: "now" } }));
      later();
      return async () => (await w.attempts(task)).length === 2;
    },
  },
  {
    kinds: ["scheduler/rebalance"],
    due: async () => {
      await w.agent("eng", false, "m");
      const [busy, free] = [await w.agent("kenji", false, "m"), await w.agent("amara", false, "m")];
      await w.q("update core.agents set template = 'eng' where id = any($1)", [[busy, free]]);
      await w.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'teams', $2)", [w.ws, JSON.stringify({ engineering: { template: "m.eng", members: { kenji: { name: "Kenji" }, amara: { name: "Amara" } } } })]);
      const hold = Promise.withResolvers<void>();
      w.bodies.set(busy, async () => (await hold.promise, {}));
      await w.task(busy);
      const behind = await w.task(busy);
      await w.q("insert into core.team_routes (workspace_id, task_id, member) values ($1, $2, $3)", [w.ws, behind, busy]);
      return async () => (await has("select 1 from core.tasks where id = $1 and assignee_agent_id = $2", [behind, free])) && (hold.resolve(), true);
    },
  },
  {
    kinds: ["scheduler/handoffs"],
    due: async () => {
      const former = await w.task(await w.agent("former"));
      await w.settled(former);
      const id = (await w.q("insert into core.subscriptions (workspace_id, agent_id, routine, schedule_id, position, handoff_from) values ($1, $2, 't.moved', $3, (select position from events.heads), $4) returning id", [w.ws, worker, await schedule("t.moved"), former]))[0]?.id;
      return () => has("select 1 from core.subscriptions where id = $1 and handoff_from is null", [id]);
    },
  },
  {
    kinds: ["scheduler/orphans"],
    due: async () => {
      const agent = await w.agent("killed");
      const hold = Promise.withResolvers<void>();
      w.bodies.set(agent, async () => (await hold.promise, {}));
      const task = await w.task(agent);
      await until("the run starts", async () => (await w.calls.get(agent)) === 1);
      await w.db.owner.pool.query("update absurd.t_runs set state = 'failed' where task_id = (select live_run::uuid from core.pending where task_id = $1)", [task]);
      return async () => (await has("select 1 from core.attempts where task_id = $1 and state = 'failed'", [task])) && (hold.resolve(), true);
    },
  },
  {
    kinds: ["scheduler/unarmed"],
    due: async () => {
      await w.q("insert into core.unarmed_checks (workspace_id, task_id) values ($1, $2)", [w.ws, ended]);
      return async () => !(await has("select 1 from core.unarmed_checks"));
    },
  },
  {
    kinds: ["scheduler/ticks"],
    due: async () => {
      await w.q("insert into core.module_ticks (workspace_id, module, name, cron, tz, next_at) values ($1, 'test', 'beat', $2, 'UTC', $3)", [w.ws, YEARLY, at(HOUR)]);
      later();
      return () => has("select 1 from events.log where kind = 'test.tick'");
    },
  },
  {
    kinds: ["scheduler/sources"],
    due: async () => {
      await w.core.sources?.connect(w.ws, "test", "acct");
      const scope = async () => (await w.q("select runs, live_run, state from core.source_scopes where scope = 'c1'"))[0];
      const idle = await until("the scope is idle", async () => ((s) => (s?.state === "live" && s.live_run === null ? s : undefined))(await scope()));
      later();
      return async () => Number((await scope())?.runs) > Number(idle.runs);
    },
  },
  {
    kinds: ["scheduler/sources"],
    due: async () => {
      await until("no pass runs", () => has("select 1 from core.source_scopes where scope = 'c1' and live_run is null"));
      await w.q("update core.source_scopes set live_run = 'dead', live_until = now() - interval '1 second' where scope = 'c1'");
      return () => has("select 1 from core.source_scopes where scope = 'c1' and live_run is distinct from 'dead'");
    },
  },
  {
    kinds: ["scheduler.schedules/schedules"],
    due: async () => {
      await schedule("t.slot", { cron: YEARLY, next: at(HOUR) });
      later();
      return () => has("select 1 from core.tasks where title = 't.slot'");
    },
  },
  {
    kinds: ["scheduler.schedules/owed"],
    due: async () => {
      await schedule("t.connected", { afterConnect: "later" });
      await w.q("update core.connections set status = 'connected' where name = 'later'");
      return () => has("select 1 from core.tasks where title = 't.connected'");
    },
  },
  {
    kinds: ["consumer/routed modules", "consumer/route", "consumer/agents", "consumer/modules", "notify/intake", "search/index"],
    due: async () => {
      const task = await w.task(await w.agent("reader"));
      await w.settled(task);
      await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "test", [{ handler: "on_core", filter: { connection: "core", resource: "*" } }]));
      await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, kinds, position) select $1, assignee_agent_id, id, '{deploy.settled}', (select position from events.heads) from core.tasks where id = $2", [w.ws, task]);
      const position = await quietEvent("quiet");
      return async () => handled.includes("quiet") && (await has("select 1 from core.inputs where key = $1 and task_id = $2", [`event:${position}`, task])) && (await caughtUp("core.notice_cursor", position)) && (await caughtUp("core.task_search_cursor", position));
    },
  },
  {
    // A held routine's checkpoint moves only once the replay window has passed its next event.
    kinds: ["consumer/agents"],
    due: async () => {
      const off = await w.agent("off");
      await w.q("update core.agents set enabled = false where id = $1", [off]);
      const id = await schedule("t.held");
      await w.q("update core.schedules set agent_id = $2 where id = $1", [id, off]);
      await w.q("insert into core.subscriptions (workspace_id, agent_id, routine, schedule_id, kinds, position) values ($1, $2, 't.held', $3, '{deploy.settled}', (select position from events.heads))", [w.ws, off, id]);
      const position = await quietEvent("old");
      await w.db.owner.pool.query("update events.log set at = now() - interval '8 days' where position <= $1", [position]);
      return () => has("select 1 from core.subscriptions where routine = 't.held' and position >= $1", [position]);
    },
  },
  {
    kinds: ["notify/questions"],
    due: async () => {
      await w.q("insert into core.owner_questions (workspace_id, id, module, key, task_id, text, options, expires_at) values ($1, $2, 'test', 'late', $3, 'Here?', '{Yes}', now() - interval '1 second')", [w.ws, randomUUID(), ended]);
      return () => has("select 1 from core.owner_questions where key = 'late' and state = 'expired'");
    },
  },
  {
    kinds: ["notify/ended questions"],
    due: async () => {
      const id = randomUUID();
      await w.q("insert into core.notices (workspace_id, source, kind, text, dedupe_key, state) values ($1, $2, 'decision', 'Here?', $2, 'delivered')", [w.ws, `core:question:${id}`]);
      await w.q("insert into core.owner_questions (workspace_id, id, module, key, task_id, text, options, state, ended_at, expires_at) values ($1, $2, 'test', 'over', $3, 'Here?', '{Yes}', 'withdrawn', now(), now())", [w.ws, id, ended]);
      return () => has("select 1 from core.owner_questions where key = 'over' and settled_at is not null");
    },
  },
  {
    kinds: ["notify/delivery"],
    due: async () => {
      await w.q("insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, next_at) values ($1, 'core:n', 'alert', 'n', 'n', 'queued', $2)", [w.ws, at(HOUR)]);
      later();
      return () => has("select 1 from core.notices where source = 'core:n' and (attempts > 0 or state <> 'queued')");
    },
  },
  {
    kinds: ["notify/digest"],
    due: async () => {
      w.clock.frozenAt = DAY0 + 48 * HOUR;
      return () => has("select 1 from core.notice_cursor where digest_date = '2026-06-12'");
    },
  },
];
// These need a model: their flows, on the check alone, are in task-search.test.ts.
const ELSEWHERE = ["search-embed/embed", "search-summary/summarise"];

for (const c of cases)
  test(`the due check finds ${c.kinds.join(", ")}`, async () => {
    const ran = await c.due();
    await until(`${c.kinds.join(", ")} runs`, ran);
  });

test("every kind of timed work the kernel runs has its case here", () => {
  expect([...new Set([...cases.flatMap((c) => c.kinds), ...ELSEWHERE])].sort()).toEqual([...new Set([...w.core.timedWork(), "search-summary/summarise"])].sort());
});

test("an idle kernel stays under 30 database statements a second, with tasks waiting for a first model and a routine held", async () => {
  // Every statement the kernel sends to this world's own database.
  const sent = { calls: 0, checks: 0 };
  let database = "";
  const query = pg.Client.prototype.query;
  const spy = spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    if (this.database === database) {
      sent.calls++;
      if (z.object({ name: z.string().startsWith("due_") }).safeParse(args[0]).success) sent.checks++;
    }
    return Reflect.apply(query, this, args);
  });
  const idle = await hostWorld({ dirs: { official: empty() }, moduleTicks: true, search: {}, modelWorked: (ws) => `${ws} is null` });
  try {
    database = new URL(idle.db.url).pathname.slice(1);
    const agent = await idle.agent("waiting");
    for (let i = 0; i < 10; i++) await idle.task(agent);
    await idle.q("insert into core.subscriptions (workspace_id, agent_id, routine, history) values ($1, $2, 't.history', true)", [idle.ws, agent]);
    // The start's own work is over once a check finds nothing to pass for: what one more check costs is what idling costs.
    const checksLater = async (n: number) => {
      const from = { ...sent };
      return until(`${n} more checks`, async () => sent.checks >= from.checks + n && { calls: sent.calls - from.calls, checks: sent.checks - from.checks }, 20_000);
    };
    await until("the start is over", async () => ((c) => c.calls / c.checks < 30)(await checksLater(1)));
    const quiet = await checksLater(5);
    expect(quiet.calls / quiet.checks).toBeLessThan(30);
  } finally {
    spy.mockRestore();
    await idle.close();
  }
});
