import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import type { AgentId } from "../../src/kinds/index.ts";
import { seedDefault } from "../../src/settings/index.ts";
import { close } from "../../src/work/index.ts";
import { boardModulesWorld, boardWorld, workerModule, type BoardWorld } from "../board-world.ts";
import { until } from "../until.ts";

const worlds: { close(): Promise<void> }[] = [];
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
  for (const x of worlds.splice(0).reverse()) await x.close();
});
const open = async () => {
  const x = await boardWorld();
  worlds.push(x);
  return x;
};
const openModules = async (...a: Parameters<typeof boardModulesWorld>) => {
  const x = await boardModulesWorld(...a);
  worlds.push(x);
  return x;
};

const Revs = z.object({ enabled: z.number(), max_parallel: z.number(), models: z.number() });
const Roster = z.object({ roster: z.array(z.object({ id: z.string(), key: z.string(), state: z.string(), revs: Revs }).loose()) });
const get = (x: Pick<BoardWorld, "call">, path: string, params: Record<string, string> = {}) => x.call("GET", path, { params });
const agentPage = (x: Pick<BoardWorld, "call">, key: string) => get(x, "/api/agents/:key", { key });
const grantsOf = async (x: Pick<BoardWorld, "call">, key: string, id: string) => z.object({ grants: z.array(z.object({ id: z.string() }).loose()) }).parse((await agentPage(x, key)).body).grants.filter((g) => g.id === id);

test("agent reads carry each field's and grant's revision, and pausing every agent is one settings batch", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  await x.agent("beta");
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, a]);
  // Never saved: every revision is 0.
  const before = Roster.parse((await get(x, "/api/agents")).body).roster;
  expect(before.map((r) => r.revs)).toEqual([
    { enabled: 0, max_parallel: 0, models: 0 },
    { enabled: 0, max_parallel: 0, models: 0 },
  ]);
  const saved = await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "agent", agent: a, field: "max_parallel" }, value: 3, base: 0 }, { subject: { kind: "grant", agent: a, connection: "chat" }, value: ["send"], base: 0 }] } });
  expect(saved.status).toBe(200);
  expect((await agentPage(x, "alpha")).body).toMatchObject({ profile: { revs: { enabled: 0, max_parallel: 1, models: 0 } }, grants: expect.arrayContaining([expect.objectContaining({ id: "chat", rev: 1 })]) });

  // Pause every agent: the roster's rows give each `enabled` base, and one save pauses them all.
  const rows = Roster.parse((await get(x, "/api/agents")).body).roster.filter((r) => r.state !== "paused");
  const pause = await x.call("POST", "/api/settings", { input: { changes: rows.map((r) => ({ subject: { kind: "agent", agent: r.id, field: "enabled" }, value: false, base: r.revs.enabled })) } });
  expect(pause.status).toBe(200);
  expect(await x.q("select count(*)::int as n from core.revisions where workspace_id = $1", [x.ws])).toEqual([{ n: 2 }]);
  const after = Roster.parse((await get(x, "/api/agents")).body).roster;
  expect(after.map((r) => [r.key, r.state, r.revs.enabled])).toEqual([
    ["alpha", "paused", 1],
    ["beta", "paused", 1],
  ]);
});

test("an agent's parallel jobs have no ceiling of 10", async () => {
  const x = await open();
  const a = await x.agent("gamma");
  const saved = await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "agent", agent: a, field: "max_parallel" }, value: 12, base: 0 }] } });
  expect(saved.status).toBe(200);
  expect(await x.q("select max_parallel from core.agents where id = $1", [a])).toEqual([{ max_parallel: 12 }]);
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "agent", agent: a, field: "max_parallel" }, value: 0, base: 1 }] } })).status).not.toBe(200);
});

test("the roster names the tasks an agent is on and last worked, its module's side, and a grant's seeded default", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  const task = String((await x.q("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 41, 'Plan the week', $2, '{\"kind\":\"system\"}', 'owner') returning id", [x.ws, a]))[0]?.id);
  const item = `w-${task}`;
  await x.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [x.ws, item, a, task]);
  await x.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-1', $2, $3, 'run-1', $4, 'owner', 1)", [x.ws, a, task, item]);
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'cal', 'list', 'read'), ($1, 'cal', 'move', 'write')", [x.ws]);
  await x.q("insert into core.grant_seeds (workspace_id, agent_id, connection, tools) values ($1, $2, 'cal', array['list'])", [x.ws, a]);
  const roster = (await get(x, "/api/agents")).body as { roster: { now: { identifier: string }[] }[] };
  expect(roster.roster[0]).toMatchObject({ own: true, module: null, now: [{ id: task, title: "Plan the week" }], lastTask: { id: task } });
  expect(roster.roster[0]?.now[0]?.identifier).toMatch(/41$/);
  expect(await grantsOf(x, "alpha", "cal")).toMatchObject([{ defaults: ["list"] }]);
});

test("an agent's title and description save through the Board's settings route and come back on its page with the module's default", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  const sub = (field: string) => ({ kind: "agent", agent: a, field });
  await x.tx((t) => seedDefault(t.tx, x.ws, { kind: "agent", agent: a, field: "description" }, "Module text."));
  const saved = await x.call("POST", "/api/settings", { input: { changes: [{ subject: sub("description"), value: "Routes billing mail.", base: 0 }] } });
  expect(saved.status).toBe(200);
  const refused = await x.call("POST", "/api/settings", { input: { changes: [{ subject: sub("title"), value: "two\nlines", base: 0 }] } });
  expect(refused.status).not.toBe(200);
  const page = z.object({ settings: z.array(z.object({ subject: z.object({ kind: z.string(), field: z.string().optional() }).loose() }).loose()) }).parse((await agentPage(x, "alpha")).body);
  expect(page.settings.find((r) => r.subject.kind === "agent" && r.subject.field === "description")).toMatchObject({ value: "Routes billing mail.", default: "Module text.", overridden: true, rev: 1 });
  expect(page.settings.some((r) => r.subject.kind === "agent" && r.subject.field === "title")).toBe(true);
});

test("seeding an unchanged default writes nothing", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  const sub = { kind: "agent" as const, agent: a, field: "description" as const };
  await x.tx((t) => seedDefault(t.tx, x.ws, sub, "Same text."));
  const stamp = async () => (await x.q("select xmin::text as v from core.subject_revs where workspace_id = $1 and seeded is not null", [x.ws])).map((r) => r.v);
  const first = await stamp();
  await x.tx((t) => seedDefault(t.tx, x.ws, sub, "Same text."));
  expect(await stamp()).toEqual(first);
  await x.tx((t) => seedDefault(t.tx, x.ws, sub, "New text."));
  expect(await stamp()).not.toEqual(first);
});

test("an agent's page lists every connection it could be granted, so the last grant removed can be given again", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'cal', 'official', 'd', 'loaded') on conflict do nothing", [x.ws]);
  await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'cal', 'cal', '{\"kind\":\"http\"}', 'connected')", [x.ws]);
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'cal', 'list', 'read'), ($1, 'cal', 'move', 'write')", [x.ws]);
  const grants = () => grantsOf(x, "alpha", "cal");
  // Never granted: its tools are still there to tick.
  expect(await grants()).toMatchObject([{ id: "cal", rev: 0, tools: [{ name: "list", granted: false }, { name: "move", granted: false }] }]);
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "grant", agent: a, connection: "cal" }, value: ["list"], base: 0 }] } })).status).toBe(200);
  expect(await grants()).toMatchObject([{ id: "cal", rev: 1, tools: [{ name: "list", granted: true }, { name: "move", granted: false }] }]);
  // Removing the last grant leaves the connection to edit.
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "grant", agent: a, connection: "cal" }, value: [], base: 1 }] } })).status).toBe(200);
  expect(await grants()).toMatchObject([{ id: "cal", rev: 2, tools: [{ name: "list", granted: false }, { name: "move", granted: false }] }]);
});

test("memory shows the live facts newest first, and the scorecard counts the week against the one before", async () => {
  const x = await open();
  const a = await x.agent("keeper");
  await x.q("insert into core.memory (workspace_id, agent_id, fact, src, day, at) values ($1, $2, 'Dana prefers mornings', '#12', '2026-12-01', now() - interval '2 hours'), ($1, $2, 'The repo is Aiden-HQ/AidenHQ', 'https://github.com/Aiden-HQ', '2026-12-02', now() - interval '1 hour')", [x.ws, a]);
  await x.q("insert into core.memory (workspace_id, agent_id, fact, src, forgotten_at) values ($1, $2, 'old fact', '#1', now())", [x.ws, a]);
  const mem = await get(x, "/api/agents/:key/memory", { key: "keeper" });
  expect(mem.body).toMatchObject({ facts: [{ fact: "The repo is Aiden-HQ/AidenHQ", date: "2026-12-02" }, { fact: "Dana prefers mornings", src: "#12" }] });
  expect(z.object({ updated: z.string() }).parse(mem.body).updated).toBeTruthy();
  expect((await get(x, "/api/agents/:key/memory", { key: "nobody" })).status).toBe(404);

  // Two tasks done this week, one the week before; spend this week and before.
  const done = [await x.task(a, { title: "Recent one" }), await x.task(a, { title: "Recent two" }), await x.task(a, { title: "Older" })];
  // The spend below needs an attempt: wait for one before closing the tasks cancels their queued runs.
  const attempt = await until("an attempt", async () => (await x.q("select id from core.attempts where agent_id = $1 limit 1", [a]))[0]?.id as string | undefined);
  for (const t of done) await x.tx((c) => close(c, t, "done", x.owner));
  await x.q("update events.log set at = now() - interval '9 days' where task_id = $1 and kind = 'task.done'", [done[2]]);
  // A later edit of a done task doesn't move it into this week.
  await x.q("update core.tasks set updated_at = now() where id = $1", [done[2]]);
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, reserved_usd, model, at) values ($1, $2, 's1', 'model:1', 'settled', 0.5, 0.6, 'm', now()), ($1, $2, 's2', 'model:2', 'settled', 0.25, 0.3, 'm', now() - interval '10 days')", [x.ws, attempt]);
  const scorecard = async () => z.object({ done: z.object({ count: z.number(), prior: z.number(), tasks: z.array(z.object({ title: z.string() })) }), cost: z.object({ usd: z.number(), prior: z.number(), perDone: z.number().nullable(), billed: z.boolean() }), daily: z.array(z.object({ done: z.number() })), window: z.object({ days: z.number() }) }).parse((await get(x, "/api/agents/:key/scorecard", { key: "keeper" })).body);
  const card = await scorecard();
  expect(card.done).toMatchObject({ count: 2, prior: 1 });
  expect(card.done.tasks.map((t) => t.title).sort()).toEqual(["Recent one", "Recent two"]);
  expect(card.cost).toEqual({ usd: 0.5, prior: 0.25, perDone: 0.25, billed: true });
  // A call settled at its reservation (the provider reported no cost) is an estimate, not billed: a receipt that happens
  // to equal its estimate is labelled an estimate too, never the reverse.
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, reserved_usd, model, at) values ($1, $2, 's3', 'model:3', 'settled', 0.1, 0.1, 'm', now())", [x.ws, attempt]);
  expect((await scorecard()).cost).toMatchObject({ billed: false });
  // A call closed at its estimate was never priced: no total counts it (the scorecard's 0.5 + 0.1 settled stays), and the run's
  // trace still lists it, labelled by its status.
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, reserved_usd, model, at) values ($1, $2, 's4', 'model:4', 'estimated', 0.9, 0.9, 'm', now())", [x.ws, attempt]);
  expect((await scorecard()).cost.usd).toBeCloseTo(0.6, 9);
  const trace = z.object({ usd: z.number(), ledger: z.array(z.object({ status: z.string(), usd: z.number() })) }).parse((await get(x, "/api/attempts/:id", { id: attempt })).body);
  expect(trace.usd).toBeCloseTo(0.85, 9);
  expect(trace.ledger.find((r) => r.status === "estimated")?.usd).toBeCloseTo(0.9, 9);
  expect(card.daily).toHaveLength(7);
  expect(card.daily.reduce((n, d) => n + d.done, 0)).toBe(2);
  expect(card.window.days).toBe(7);
});

test("pause and stop now pauses through settings and stops the running attempt through the one Stop", async () => {
  const x = await open();
  const a = await x.agent("runner");
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  x.bodies.set(a, async () => (await hold.promise, {}));
  const t = await x.task(a, { title: "Long job" });
  await until("the attempt running", async () => (await x.attempts(t)).find((r) => r.state === "running"));

  expect((await x.call("POST", "/api/agents/:key/stop", { params: { key: "runner" }, input: { base: 5 } })).status).toBe(409);
  const res = await x.call("POST", "/api/agents/:key/stop", { params: { key: "runner" }, input: { base: 0 } });
  expect(res).toMatchObject({ status: 200, body: { stopped: 1 } });
  // The one Stop: the run is superseded, not a failure, and its input stays owed for when the agent is back.
  expect((await x.attempts(t)).map((r) => [r.state, r.why])).toEqual([["superseded", "stopped by the owner"]]);
  // The engine run is cancelled, the item stays retryable and the agent reads as paused.
  const run = (await x.attempts(t))[0].id;
  expect(await x.q("select state from absurd.t_runs where task_id::text = $1", [run])).toEqual([{ state: "cancelled" }]);
  expect(await x.pending(a as AgentId, t)).toMatchObject({ live_run: null });
  expect((await agentPage(x, "runner")).body).toMatchObject({ profile: { state: "paused", revs: { enabled: 1 } } });
  // Stopping an agent already paused stops nothing more.
  expect(await x.call("POST", "/api/agents/:key/stop", { params: { key: "runner" }, input: { base: 1 } })).toMatchObject({ status: 200, body: { stopped: 0 } });
});

test("a module page's contents: its connections, routines and README", async () => {
  const x = await openModules({
    probe: { ...workerModule("probe", { probe_noop: "{}" }, { connection: "probe_api" }), files: { "README.md": "# Probe\n\nWhat it does." } },
    quiet: workerModule("quiet", { quiet_noop: "{}" }, { connection: "quiet_api" }),
  });
  const contents = async (name: string) => get(x, "/api/modules/:name/contents", { name });
  const routines = async () => (await contents("probe")).body as { routines: { waiting: string[] }[]; connections: unknown; readme: unknown };
  const a = await x.agent("prober", false, "probe");
  await x.q("update core.connections set status = 'problem', problem = 'token expired' where name = 'probe_api'");
  await x.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, $3, '0 9 * * *', 'UTC', now() + interval '1 hour', 'probe', 'probe.daily')", [x.ws, a, JSON.stringify({ title: "Daily sweep" })]);
  const got = (await contents("probe")).body;
  expect(got).toMatchObject({ connections: [{ name: "probe_api", status: "problem", problem: "token expired" }], readme: "# Probe\n\nWhat it does." });
  expect(got).toMatchObject({ routines: [{ key: "probe.daily", title: "Daily sweep", agent: { key: "prober" }, cron: "0 9 * * *", paused: false, revs: { paused: 0, cron: 0, tz: 0 } }] });
  // A routine whose connection is not connected says which, until it is.
  await x.q("update core.schedules set needs = '{probe_api}' where key = 'probe.daily'");
  expect((await routines()).routines[0]?.waiting).toEqual(["probe_api"]);
  expect(z.object({ schedules: z.array(z.object({ waiting: z.array(z.string()) })) }).parse((await x.call("GET", "/api/board")).body).schedules[0]?.waiting).toEqual(["probe_api"]);
  await x.q("update core.connections set status = 'connected', problem = null where name = 'probe_api'");
  expect((await routines()).routines[0]?.waiting).toEqual([]);
  // A module with no README has none to read, and no routines or agents of its own.
  expect((await contents("quiet")).body).toMatchObject({ routines: [], agents: [], readme: null });
  expect((await contents("nothing")).status).toBe(404);
});

test("an agent's page keeps its open tasks when finished ones are more recent", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  // One old open task, then more finished ones than the page holds.
  const by = `'{"kind":"system"}', 'owner'`;
  await x.q(`insert into core.tasks (workspace_id, number, title, status, assignee_agent_id, updated_at, created_by, created_authority) values ($1, 900, 'still open', 'open', $2, now() - interval '30 days', ${by})`, [x.ws, a]);
  await x.q(`insert into core.tasks (workspace_id, number, title, status, assignee_agent_id, updated_at, created_by, created_authority) select $1, 1000 + g, 'finished ' || g, 'done', $2, now() - make_interval(mins => g), ${by} from generate_series(1, 25) g`, [x.ws, a]);
  const tasks = z.object({ tasks: z.array(z.object({ status: z.string(), task: z.object({ title: z.string() }) }).loose()) }).parse((await agentPage(x, "alpha")).body).tasks;
  expect(tasks.filter((t) => t.status === "open").map((t) => t.task.title)).toContain("still open");
  expect(tasks.filter((t) => t.status === "done")).toHaveLength(20);
});

// A module with one agent, whose manifest says what it is on the team.
const crew = (name: string, agents: string, extra = "", requires: string[] = []) => ({
  ...workerModule(name, { [`${name}_noop`]: "{}" }, { requires, extra: `agents:\n${agents}${extra}` }),
  files: Object.fromEntries([...agents.matchAll(/^ {2}([a-z]+):$/gm)].map((m) => [`agents/${m[1]}/AGENTS.md`, "Handbook.\n"])),
});
const tess = "  tess:\n    name: Tess\n    title: Chases open loops.\n    description: Chases the people an open loop waits on.\n    teammate: { job: Chases loops, does: Chases what people owe you., sample: Chased Dana. }\n";

test("an off shipped module's teammate is listed from its manifest facts, not on the team, with the unconnected connections of its module and the ones it requires", async () => {
  const x = await openModules({
    chat: workerModule("chat", { chat_noop: "{}" }, { connection: "chat_api" }),
    loops: crew("loops", tess, "routines:\n  chase:\n    title: Chase\n    agent: tess\n    schedules:\n      - schedule: \"0 9 * * *\"\n    description: Chase the open loops.\n", ["chat"]),
  });
  await x.q("update core.connections set status = 'needs_connect' where name = 'chat_api'");
  // Turned off, the module leaves the registry and is offered from the catalogue the product ships.
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "module", module: "loops" }, value: { on: false }, base: 0 }] } })).status).toBe(200);
  await until("the module off", async () => ((await get(x, "/api/teammates")).body as { rows: { onTeam: boolean }[] }).rows.some((r) => !r.onTeam));
  expect((await get(x, "/api/teammates")).body).toMatchObject({ rows: [{ ref: "loops:tess", key: "tess", name: "Tess", job: "Chases loops", does: "Chases what people owe you.", sample: "Chased Dana.", module: "loops", onTeam: false, connections: ["chat_api"], face: null, staff: [] }] });
});

test("the board names who filed a task, and a malformed filer on an old task does not break the board", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  const by = (agent: string) => JSON.stringify({ kind: "agent", agent });
  await x.q("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 'filed by alpha', $2, $3, 'owner'), ($1, 2, 'filed by nobody', $2, $4, 'owner')", [x.ws, a, by(a), by("not-a-uuid")]);
  const board = z.object({ work: z.array(z.object({ title: z.string(), filedBy: z.string().nullable().optional() }).loose()) }).parse((await x.call("GET", "/api/board")).body);
  const filer = (title: string) => board.work.find((c) => c.title === title)?.filedBy;
  expect(filer("filed by alpha")).toBe("alpha");
  expect(filer("filed by nobody")).toBeNull();
});

test("Home's team and the assign picker list teammates as name and job; hidden staff never make the strip", async () => {
  const x = await openModules({
    crew: crew("crew", `  tess:\n    name: Tess\n    title: Chases open loops.\n    description: Chases the people an open loop waits on.\n    teammate: { job: Follow-up chaser, sample: Chased Dana., face: { hair: short } }\n  scanner:\n    name: Scanner\n    title: Scans.\n    description: Scans.\n`),
  });
  await x.agent("handmade");
  const home = z.object({ team: z.array(z.object({ agent: z.object({ key: z.string(), name: z.string() }), job: z.string(), face: z.unknown() })) }).parse((await x.call("GET", "/api/home")).body);
  expect(home.team.map((t) => [t.agent.key, t.job])).toEqual([["tess", "Follow-up chaser"]]);
  expect(home.team[0]?.face).toEqual({ kit: { hair: "short" } });
  const board = z.object({ assignees: z.array(z.object({ key: z.string(), name: z.string(), job: z.string().optional() })) }).parse((await x.call("GET", "/api/board")).body);
  expect(board.assignees.filter((a) => a.job).map((a) => a.job)).toEqual(["Follow-up chaser"]);
});
