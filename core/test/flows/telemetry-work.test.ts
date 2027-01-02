import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { append } from "../../src/events/index.ts";
import { type Actor, AttemptId, type TaskId } from "../../src/kinds/index.ts";
import { Batch, type TelemetryEvent } from "../../src/kinds/telemetry.ts";
import { startTelemetry } from "../../src/lifecycle/index.ts";
import { waitOn } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// Product telemetry's daily rollups of owner interactions, work quality and apps, through the exporter's entry: rows and log
// entries as their writers record them, then one pass against a capturing receiver. Synthetic data, with private-looking values
// in every free-text place, none of which may leave.

const fresh = sharedWorld(() => world());
const INSTALL = "5b0e8f7c-2d1a-4c3b-8e9f-0a1b2c3d4e5f";
const ENV = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 28, host_kind: "server", exposure: "public", install_age_days: 3, tz_offset_min: 240 } as const;
const DAY = 86_400_000;
const TODAY = new Date().toISOString().slice(0, 10);
const T0 = Date.parse(`${TODAY}T06:00:00Z`);
const YESTERDAY = new Date(T0 - DAY).toISOString().slice(0, 10);
const at = (hhmm: string) => new Date(`${YESTERDAY}T${hhmm}:00Z`);
const SECRETS = ["Acme merger", "123-45-6789", "payroll-hunter2", "db password hunter2", "U0PRIVATE", "acme-bot", "ceo@acme.example"];

function exporter(w: World, recipe: (m: string) => boolean = () => false) {
  const bodies: string[] = [];
  const t = startTelemetry({
    store: w.core.store,
    ws: w.ws,
    view: { get: () => undefined },
    host: async () => ({ install_id: INSTALL, off: false, off_reason: null, since: null, env: ENV }),
    release: "core-2026.12.13.1",
    fetch: (async (_u: string | URL | Request, init?: RequestInit) => (bodies.push(String(init?.body)), new Response("{}", { status: 200 }))) as typeof fetch,
    now: () => T0 + 2 * 3_600_000,
    random: () => 0,
    recipe,
  });
  return { run: () => t.run(), bodies, events: () => bodies.flatMap((b) => Batch.parse(JSON.parse(b)).events) };
}

const log = (w: World, e: { source?: string; kind: string; at: Date; actor?: Actor; task?: TaskId; body?: unknown; sourceId?: string }) =>
  w.core.store.tx((tx) => append(tx, w.ws, { source: e.source ?? "core", sourceId: e.sourceId ?? `${e.kind}:${randomUUID()}`, kind: e.kind, actor: e.actor ?? { kind: "system" }, at: e.at, ...(e.task ? { taskId: e.task } : {}), body: e.body ?? {} }));
const one = <K extends TelemetryEvent["kind"]>(es: TelemetryEvent[], kind: K) => es.find((e): e is Extract<TelemetryEvent, { kind: K }> => e.kind === kind && "day" in e && e.day === YESTERDAY);

test("a closed day's owner asks, approvals, chat replies, work outcomes, routines and apps leave as codes and counts only", async () => {
  const w = await fresh();
  for (const [name, tier] of [["slack", "official"], ["apps-platform", "official"], ["acme-bot", "local"], ["standup-draft", "official"]] as const)
    await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, $3, 'd', 'loaded') on conflict do nothing", [w.ws, name, tier]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'slack', 'slack', '{}', 'connected')", [w.ws]);
  const slackOwner: Actor = { kind: "connector", connection: "slack", externalId: "U0PRIVATE", attestedOwner: true };
  const agent = await w.agent("helper");
  const task = await w.task(agent, { title: "Acme merger plan", body: "ceo@acme.example SSN 123-45-6789" });

  // An ask answered on Slack after 20 minutes, a delivery wait (not an ask), and an ask still open.
  await log(w, { kind: "task.waiting_owner", at: at("10:00"), task, body: { on: "reply" } });
  await log(w, { kind: "task.replied", at: at("10:20"), task, actor: slackOwner });
  await log(w, { kind: "task.waiting_owner", at: at("12:00"), task, body: { on: "delivery" } });
  await log(w, { kind: "task.waiting_owner", at: at("13:00"), task, body: { on: "reply" } });

  // A write the reviewer escalated and the owner approved on the Board after 5 minutes; another the reviewer refused.
  const write = randomUUID();
  const decision = randomUUID();
  await w.q("insert into core.writes (workspace_id, id, connection, tool, args, digest, effect_key, authority, state, origin) values ($1, $2, 'slack', 'send', '{\"text\":\"db password hunter2\"}', 'd', $3, 'owner', 'delivered', '{\"kind\":\"system\"}')", [w.ws, write, `k:${write}`]);
  await w.q("insert into core.decisions (workspace_id, id, task_id, write_id, origin_key, digest, state, via, reason, expires_at) values ($1, $2, $3, $4, 'o', 'd', 'approved', 'board', 'Acme merger', now() + interval '1 day')", [w.ws, decision, task, write]);
  await log(w, { kind: "decision.opened", sourceId: `decision.opened:${decision}`, at: at("09:00"), task, body: { write, reason: "Acme merger", by: "reviewer" } });
  await log(w, { kind: "decision.made", sourceId: `decision.made:${decision}`, at: at("09:05"), task, actor: w.owner, body: { decision: "approve", via: "board" } });
  await log(w, { kind: "write.delivered", at: at("09:06"), task });
  await log(w, { kind: "write.refused", at: at("09:30"), task, body: { by: "reviewer" } });
  await log(w, { kind: "write.refused", at: at("09:31"), task });

  // Reopened by the owner and by an agent.
  await log(w, { kind: "task.reopened", at: at("14:00"), task, actor: w.owner });
  await log(w, { kind: "task.reopened", at: at("14:10"), task, actor: { kind: "agent", agent, attempt: AttemptId.parse("a1") } });

  // Routine slots: three passed while paused, one for a reason an older release wrote as text only, one filed 10 minutes late.
  await log(w, { kind: "schedule.skipped", at: at("08:00"), body: { schedule: randomUUID(), slot: at("08:00").toISOString(), slots: 3, why: "needs acme-bot connected", code: "paused" } });
  await log(w, { kind: "schedule.skipped", at: at("08:01"), body: { schedule: randomUUID(), slot: at("08:01").toISOString(), why: "the routine is paused" } });
  await log(w, { kind: "schedule.late", at: at("08:10"), body: { schedule: randomUUID(), slot: at("08:00").toISOString(), late_s: 600 } });

  // A chat on Slack: the owner writes twice, the agent replies 2 minutes after the first.
  await w.q("update core.tasks set chat_agent = $3 where workspace_id = $1 and id = $2", [w.ws, task, agent]);
  for (const [author, hhmm, body] of [[slackOwner, "11:00", "Acme merger?"], [slackOwner, "11:01", "123-45-6789"], [{ kind: "agent", agent, attempt: "chat-run" }, "11:02", "on it"]] as const)
    await w.q("insert into core.comments (workspace_id, task_id, author, authority, body, at) values ($1, $2, $3, 'owner', $4, $5)", [w.ws, task, JSON.stringify(author), body, at(hhmm)]);
  // The reply's notice as the notice intake records it (source `<event source>:<key>`, the key the chat reply's run gives it),
  // delivered. The intake itself runs with a module host (notify.test.ts).
  await w.q("insert into core.notices (workspace_id, source, task_id, kind, text, dedupe_key, state, created_at) values ($1, 'core:chat.reply:chat-run', $2, 'reply', 'on it, Acme merger', 'h', 'delivered', $3)", [w.ws, task, at("11:02")]);
  // A notice made the day before, settled since: the day's rollup reports the day before's notices.
  await w.q("insert into core.notices (workspace_id, source, task_id, kind, text, dedupe_key, state, created_at) values ($1, 'core:earlier', $2, 'decision', 'Acme merger', 'h2', 'unknown', $3)", [w.ws, task, new Date(at("11:00").getTime() - DAY)]);

  // The apps platform: an app failed its health and came back after 7 minutes; a new app served healthy for the first time.
  await log(w, { source: "apps-platform", kind: "app.deploying", at: at("15:00"), body: { app: "payroll-hunter2" } });
  await log(w, { source: "apps-platform", kind: "app.deployed", at: at("15:01"), body: { app: "payroll-hunter2", gen: 1, image: "x", first: true } });
  await log(w, { source: "apps-platform", kind: "app.incident", at: at("16:00"), body: { app: "payroll-hunter2", kind: "unhealthy", detail: "db password hunter2" } });
  await log(w, { source: "apps-platform", kind: "app.recovered", at: at("16:07"), body: { app: "payroll-hunter2", down_s: 420, opened_at: at("16:00").toISOString() } });

  const x = exporter(w, (m) => m === "standup-draft");
  await x.run();
  const es = x.events();
  const owner = one(es, "owner.daily");
  const work = one(es, "work.daily");
  const apps = one(es, "apps.daily");

  expect(owner?.asks).toMatchObject({ opened: 2, answered: 1, unanswered_15m: 2, via: { slack: 1 } });
  // 20 minutes: the 30-minute bucket.
  expect(owner?.asks.wait_s).toEqual([0, 0, 0, 1, 0, 0, 0, 0, 0]);
  expect(owner?.approvals).toMatchObject({ opened: 1, approved: 1, rejected: 0, unanswered_15m: 0, via: { board: 1 } });
  expect(owner?.replies.slack).toMatchObject({ messages: 1, replied: 1, unanswered_15m: 0, delivered: 1, delivery_unknown: 0 });
  expect(owner?.notices).toEqual({ decision: { unknown: 1 } });

  expect(work?.reopened).toEqual({ owner: 1, agent: 1 });
  expect(work?.writes).toEqual({ delivered: 1, refused: 2 });
  expect(work?.review).toEqual({ blocked: 1, escalated: 1, overridden: 1, upheld: 0 });
  expect(work?.held).toBe(1);
  expect(work?.routines).toMatchObject({ late: 1, skipped: { paused: 3, other: 1 } });
  // The newest day carries the snapshot.
  expect(work?.stranded).toMatchObject({ cycles: 0 });
  expect(work?.estimates).toMatchObject({ open: 0, zeroed_7d: 0 });

  expect(apps).toMatchObject({ deploys: 1, healthy: 1, first_serves: 1, failures: { unhealthy: 1 }, outages: 1, recoveries: 1 });
  expect(apps?.recovery_s[2]).toBe(1);

  const text = x.bodies.join("\n");
  for (const s of SECRETS) expect(text).not.toContain(s);
  for (const id of [task, agent, write, decision]) expect(text).not.toContain(id);
});

test("a wait on the owner records which kind it is, so only asks count as asks", async () => {
  const w = await fresh();
  const agent = await w.agent("asker");
  const task = await w.task(agent);
  await w.tx((x) => waitOn(x, task, { kind: "reply", wait: "w1", requester: { kind: "owner" } }));
  const [e] = await w.events("task.waiting_owner");
  expect(e?.body).toEqual({ on: "reply" });
});

test("an install with no apps platform sends no apps rollup, and a day before consent is never counted", async () => {
  const w = await fresh();
  const agent = await w.agent("quiet");
  const task = await w.task(agent);
  await log(w, { kind: "task.reopened", at: at("10:00"), task, actor: w.owner });
  // Consent began at noon yesterday: the reopen before it is not this install's to count.
  await w.q("insert into core.telemetry (workspace_id, install_id, position, usage_through, cut_at) values ($1, $2, 0, $3::date - 1, $4)", [w.ws, INSTALL, YESTERDAY, at("12:00")]);
  const x = exporter(w);
  await x.run();
  const es = x.events();
  expect(es.some((e) => e.kind === "apps.daily")).toBe(false);
  expect(one(es, "work.daily")?.reopened).toEqual({});
});

test("the scheduler says why a slot passed in a fixed code, and how late a slot it filed late was", async () => {
  const w = await fresh();
  const agent = await w.agent("routine-runner");
  // Slots due by the fixture's clock; one pass of the core files or passes them.
  const now = Date.now() + w.clock.offsetMs;
  const add = (title: string, agoMs: number, paused: boolean) =>
    w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, paused) values ($1, $2, $3, '0 0 1 1 *', 'UTC', $4, $5)", [w.ws, agent, JSON.stringify({ title }), new Date(now - agoMs), paused]);
  await add("paused sweep", 60_000, true);
  await add("late sweep", 10 * 60_000, false);
  await w.core.pass();
  const [skipped] = await w.events("schedule.skipped");
  expect(skipped?.body).toMatchObject({ code: "paused", slots: 1 });
  const [late] = await w.events("schedule.late");
  expect(late?.body.late_s).toBeGreaterThanOrEqual(600);
});

test("delivered alerts and decisions go by cause, on the day the write delivered them; a day-old queue is counted", async () => {
  const w = await fresh();
  const agent = await w.agent("pager");
  const task = await w.task(agent);
  let n = 0;
  const notice = async (source: string, kind: string, state: string, made: string, delivered?: string) => {
    let write: string | null = null;
    if (delivered) {
      write = randomUUID();
      await w.q("insert into core.writes (workspace_id, id, connection, tool, args, digest, effect_key, authority, state, origin, updated_at) values ($1, $2, 'slack', 'send', '{}', 'd', $4, 'owner', 'delivered', '{\"kind\":\"system\"}', $3)", [w.ws, write, at(delivered), write]);
    }
    await w.q("insert into core.notices (workspace_id, source, task_id, kind, text, dedupe_key, state, write_id, created_at) values ($1, $2, $3, $4, 'Acme merger', $5, $6, $7, $8)", [w.ws, source, task, kind, `h${n++}`, state, write, at(made)]);
  };
  await notice("core:spend-limit:day:x", "alert", "delivered", "09:00", "09:01");
  await notice("core:spend-limit:day:y", "alert", "delivered", "09:05", "09:06");
  await notice("core:decision:abc:2026", "decision", "delivered", "10:00", "10:01");
  await notice(`core:${"a".repeat(64)}`, "alert", "delivered", "10:02", "10:03");
  await notice("core:notice:updater:1", "alert", "delivered", "10:04", "10:05");
  await notice("acme-bot:source-notice:payroll-hunter2", "alert", "delivered", "10:06", "10:07");
  // News is no page; a queued one is not delivered.
  await notice("core:chat.reply:r", "reply", "delivered", "10:08", "10:09");
  await notice("core:quota:x", "alert", "queued", "05:00");

  const x = exporter(w);
  await x.run();
  const owner = one(x.events(), "owner.daily");
  expect(owner?.pages).toEqual({ spend_limit: 2, write: 1, agent: 1, update: 1, other: 1 });
  expect(owner?.queued_over_24h).toBe(1);
  for (const s of SECRETS) expect(x.bodies.join("")).not.toContain(s);
});

test("work whose run failed ends by itself or by a person, from who acted; one still stopped is open, never healed", async () => {
  const w = await fresh();
  const agent = await w.agent("stopper");
  const other: Actor = { kind: "agent", agent, attempt: AttemptId.parse("a1") };
  const failed = (code: string) => JSON.stringify({ kind: "failed", code, why: "Acme merger" });
  /** One piece of work: its runs (when each ended, and how), then how the work itself ended. */
  const work = async (n: number, runs: [string, string][], end: { at: string; as: "done" | "abandoned" } | null, rev = 1) => {
    const task = await w.task(agent, { title: "Acme merger plan" });
    const item = `work:stops:${n}`;
    await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state, ended_at) values ($1, $2, $3, $4, 0, $5, $2, $6, $7)", [w.ws, item, agent, task, rev, end?.as ?? "open", end ? at(end.at) : null]);
    for (const [i, [hhmm, code]] of runs.entries())
      await w.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, outcome, started_at, ended_at) values ($1, $2, $3, $4, $2, $5, 'owner', $6, $7, $8::timestamptz - interval '1 minute', $8)", [
        w.ws, `${item}:${i}`, agent, task, item, code === "done" ? "done" : "failed", code === "done" ? null : failed(code), at(hhmm),
      ]);
    return { task, item };
  };
  const retry = (task: TaskId, hhmm: string, actor: Actor) => log(w, { kind: "attempt.retry", at: at(hhmm), task, actor });
  const words = (task: TaskId, hhmm: string) =>
    w.q("insert into core.inputs (workspace_id, agent_id, task_id, revision, sender, authority, body, at) values ($1, $2, $3, 2, $4, 'owner', '{}', $5)", [w.ws, agent, task, JSON.stringify(w.owner), at(hhmm)]);
  const told = (item: string) => w.q("insert into core.effects (workspace_id, effect_key, work_item, kind, result) values ($1, 'failed:' || $2, $2, 'episode', jsonb_build_object('to', 'owner'))", [w.ws, item]);

  // Resumed by itself after 20 minutes, twice failed; an agent's Retry; and work the owner wrote on while it was coming back anyway.
  await work(1, [["10:00", "provider"], ["10:10", "lost"], ["10:20", "done"]], { at: "10:20", as: "done" });
  const byAgent = await work(2, [["10:00", "error"], ["10:20", "done"]], { at: "10:20", as: "done" });
  await retry(byAgent.task, "10:10", other);
  const ahead = await work(3, [["10:00", "lost"], ["10:20", "done"]], { at: "10:20", as: "done" }, 2);
  await words(ahead.task, "10:05");
  // The owner pressed Retry; wrote on work that had stopped; closed it.
  const pressed = await work(4, [["10:00", "error"], ["13:00", "done"]], { at: "13:00", as: "done" });
  await retry(pressed.task, "12:50", w.owner);
  const said = await work(5, [["10:00", "no_reply"], ["13:00", "done"]], { at: "13:00", as: "done" }, 2);
  await told(said.item);
  await words(said.task, "12:50");
  // Told to the filing module, whose claim the next run released.
  const filed = await work(10, [["10:00", "no_reply"], ["13:00", "done"]], { at: "13:00", as: "done" }, 2);
  await log(w, { kind: "task.unarmed", at: at("10:00"), task: filed.task, body: { item: filed.item, why: "parked" } });
  await words(filed.task, "12:50");
  const closed = await work(6, [["10:00", "timeout"]], { at: "13:00", as: "abandoned" });
  await log(w, { kind: "task.cancelled", at: at("13:00"), task: closed.task, actor: w.owner });
  // Retried by itself before anyone was told: at the second try, and at the first.
  await work(13, [["10:00", "no_reply"], ["10:10", "tool_loop"], ["10:20", "done"]], { at: "10:20", as: "done" });
  await work(14, [["10:00", "timeout"], ["10:20", "done"]], { at: "10:20", as: "done" });
  // Not stops: the owner's own limit, and work that never failed.
  await work(7, [["10:00", "spend_limit"], ["10:20", "done"]], { at: "10:20", as: "done" });
  await work(8, [["10:20", "done"]], { at: "10:20", as: "done" });
  // Stopped for twenty days, past the event log's look-back, then picked up again.
  const long = await work(12, [["10:00", "error"], ["13:00", "done"]], { at: "13:00", as: "done" });
  await w.q("update core.attempts set ended_at = ended_at - interval '20 days', started_at = started_at - interval '20 days' where workspace_id = $1 and id = $2", [w.ws, `${long.item}:0`]);
  // Still stopped: open. One at the owner's limit is not.
  for (const [n, code] of [[9, "error"], [11, "spend_limit"]] as const) {
    const left = await work(n, [["10:00", code]], null);
    await w.q("update core.pending set item = $3, failed_rev = revision, live_run = null where workspace_id = $1 and task_id = $2", [w.ws, left.task, left.item]);
  }

  const x = exporter(w);
  await x.run();
  const stops = one(x.events(), "work.daily")?.stops;
  // 20 minutes: the 30-minute bucket; 3 hours: the 4-hour one.
  expect(stops).toEqual({ itself: { n: 6, s: [0, 0, 0, 5, 0, 0, 0, 0, 1] }, person: { n: 4, s: [0, 0, 0, 0, 0, 4, 0, 0, 0] }, retried: 1, continued: 2, open: 1, silent: [1, 1, 0, 0, 0], told: 1 });
  for (const s of SECRETS) expect(x.bodies.join("")).not.toContain(s);
});
