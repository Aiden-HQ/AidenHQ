import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AgentPage, Agents, ModuleContents, Scorecard, Teammates, type BoardPorts } from "../../src/board/index.ts";
import type { AgentId, WorkspaceId } from "../../src/kinds/index.ts";
import type { LoadedModule, Registry } from "../../src/modhost/index.ts";
import { seedDefault } from "../../src/settings/index.ts";
import { close } from "../../src/work/index.ts";
import { boardWorld, type BoardWorld } from "../board-fixture.ts";
import { until } from "../until.ts";

let w: BoardWorld | undefined;
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
  await w?.close();
  w = undefined;
});
const open = async (ports?: BoardPorts) => (w = await boardWorld(ports ? { ports } : {}));

// The module host's registry as the Board reads it: one loaded module with its manifest's agents.
function registryOf(ws: WorkspaceId, mods: { name: string; dir?: string; agents: Record<string, { name: string; teammate?: unknown }> }[]): Registry {
  const modules = new Map(mods.map((m) => [m.name, { name: m.name, tier: "official", dir: m.dir ?? "/nonexistent", digest: "d", manifest: { agents: m.agents }, graphql: new Map() } as unknown as LoadedModule]));
  return { ws, modules, refused: new Map(), attests: () => false, ownerOf: () => undefined };
}
const moduleRow = (x: BoardWorld, name: string) => x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [x.ws, name]);

test("agent reads carry each field's and grant's revision, and pausing every agent is one settings batch", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  await x.agent("beta");
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, a]);
  // Never saved: every revision is 0.
  const before = Agents.parse((await x.call("GET", "/api/agents")).body).roster;
  expect(before.map((r) => r.revs)).toEqual([
    { enabled: 0, max_parallel: 0, models: 0 },
    { enabled: 0, max_parallel: 0, models: 0 },
  ]);
  const saved = await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "agent", agent: a, field: "max_parallel" }, value: 3, base: 0 }, { subject: { kind: "grant", agent: a, connection: "chat" }, value: ["send"], base: 0 }] } });
  expect(saved.status).toBe(200);
  const page = AgentPage.parse((await x.call("GET", "/api/agents/:key", { params: { key: "alpha" } })).body);
  expect(page.profile.revs).toEqual({ enabled: 0, max_parallel: 1, models: 0 });
  expect(page.grants.find((g) => g.id === "chat")).toMatchObject({ rev: 1 });

  // Pause every agent: the roster's rows give each `enabled` base, and one save pauses them all.
  const rows = Agents.parse((await x.call("GET", "/api/agents")).body).roster.filter((r) => r.state !== "paused");
  const pause = await x.call("POST", "/api/settings", { input: { changes: rows.map((r) => ({ subject: { kind: "agent", agent: r.id, field: "enabled" }, value: false, base: r.revs.enabled })) } });
  expect(pause.status).toBe(200);
  expect(await x.q("select count(*)::int as n from core.revisions where workspace_id = $1", [x.ws])).toEqual([{ n: 2 }]);
  const after = Agents.parse((await x.call("GET", "/api/agents")).body).roster;
  expect(after.map((r) => [r.key, r.state, r.revs.enabled])).toEqual([
    ["alpha", "paused", 1],
    ["beta", "paused", 1],
  ]);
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
  const row = Agents.parse((await x.call("GET", "/api/agents")).body).roster[0]!;
  expect(row).toMatchObject({ own: true, module: null, now: [{ id: task, title: "Plan the week" }], lastTask: { id: task } });
  expect(row.now[0]!.identifier).toMatch(/41$/);
  const page = AgentPage.parse((await x.call("GET", "/api/agents/:key", { params: { key: "alpha" } })).body);
  expect(page.grants.find((g) => g.id === "cal")?.defaults).toEqual(["list"]);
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
  const page = AgentPage.parse((await x.call("GET", "/api/agents/:key", { params: { key: "alpha" } })).body);
  expect(page.settings.find((r) => r.subject.kind === "agent" && r.subject.field === "description")).toMatchObject({ value: "Routes billing mail.", default: "Module text.", overridden: true, rev: 1 });
  expect(page.settings.some((r) => r.subject.kind === "agent" && r.subject.field === "title")).toBe(true);
});

test("an agent's page lists every connection it could be granted, so the last grant removed can be given again", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'cal', 'official', 'd', 'loaded') on conflict do nothing", [x.ws]);
  await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'cal', 'cal', '{\"kind\":\"http\"}', 'connected')", [x.ws]);
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'cal', 'list', 'read'), ($1, 'cal', 'move', 'write')", [x.ws]);
  const grants = async () => AgentPage.parse((await x.call("GET", "/api/agents/:key", { params: { key: "alpha" } })).body).grants.filter((g) => g.id === "cal");
  // Never granted: its tools are still there to tick.
  expect(await grants()).toMatchObject([{ id: "cal", rev: 0, tools: [{ name: "list", granted: false }, { name: "move", granted: false }] }]);
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "grant", agent: a, connection: "cal" }, value: ["list"], base: 0 }] } })).status).toBe(200);
  expect(await grants()).toMatchObject([{ id: "cal", rev: 1, tools: [{ name: "list", granted: true }, { name: "move", granted: false }] }]);
  // Removing the last grant leaves the connection to edit.
  expect((await x.call("POST", "/api/settings", { input: { changes: [{ subject: { kind: "grant", agent: a, connection: "cal" }, value: [], base: 1 }] } })).status).toBe(200);
  expect(await grants()).toMatchObject([{ id: "cal", rev: 2, tools: [{ name: "list", granted: false }, { name: "move", granted: false }] }]);
});

test("teammates come from manifests: the list, the roster's card, and start resumes their paused routines", async () => {
  let reg: Registry | undefined;
  let modelReady = false;
  const x = await open({ modules: { registry: () => reg }, status: { facts: async () => ({ model: { ready: modelReady, state: modelReady ? "ready" : "auth" }, reach: { set: false, transports: [] }, connected: ["probe_chat"] }) } });
  await moduleRow(x, "probe");
  const aide = await x.agent("aide", false, "probe");
  await x.agent("scan", false, "probe");
  await x.agent("shy", false, "probe");
  await x.q("update core.agents set enabled = false where key = 'shy'", []);
  reg = registryOf(x.ws, [
    {
      name: "probe",
      agents: {
        aide: { name: "Aide", teammate: { job: "Follow-up chaser", sample: "Chased Dana.", face: { hair: "bun", skin: 3 }, staff: ["scan"] } },
        scan: { name: "Scan" },
        shy: { name: "Shy", teammate: { job: "Quiet one" } },
        // A block that doesn't parse is no teammate, never an error.
        odd: { name: "Odd", teammate: { job: 7 } },
      },
    },
  ]);
  await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'probe_mail', 'probe', '{}', 'needs_connect'), ($1, 'probe_chat', 'probe', '{}', 'connected')", [x.ws]);
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'probe_chat', 'read', 'read')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe_chat', 'read')", [x.ws, aide]);
  // Hidden staff sorts first by key and holds a connected tool too: Get started still picks a teammate.
  const staff = await x.agent("aaa-staff", false, "probe");
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe_chat', 'read')", [x.ws, staff]);

  const list = Teammates.parse((await x.call("GET", "/api/teammates")).body);
  expect(list.rows).toEqual([
    { ref: "probe:aide", key: "aide", name: "Aide", job: "Follow-up chaser", sample: "Chased Dana.", module: "probe", onTeam: true, connections: ["probe_mail"], face: { kit: { hair: "bun", skin: 3 } }, staff: ["scan"] },
    { ref: "probe:shy", key: "shy", name: "Shy", job: "Quiet one", sample: "", module: "probe", onTeam: false, connections: ["probe_mail"], face: null, staff: [] },
  ]);
  // The same pick as Get started: the first enabled agent holding a tool on a connected source.
  expect(list.first).toBe("probe:aide");
  const roster = Agents.parse((await x.call("GET", "/api/agents")).body).roster;
  expect(roster.find((r) => r.key === "aide")?.teammate).toMatchObject({ job: "Follow-up chaser", staff: ["scan"] });
  expect(roster.find((r) => r.key === "scan")?.teammate).toBeNull();

  // Setting it up resumes its own and its staff's paused routines in its module, once; another module's stay paused.
  const scan = (await x.q("select id from core.agents where key = 'scan'", []))[0].id;
  const routine = (agent: string, module: string, key: string) =>
    x.q("insert into core.schedules (workspace_id, agent_id, task_template, next_at, module, key, paused) values ($1, $2, '{\"title\":\"r\"}', 'infinity', $3, $4, true)", [x.ws, agent, module, key]);
  await moduleRow(x, "other");
  await routine(aide, "probe", "probe.own");
  await routine(scan, "probe", "probe.staff");
  await routine(aide, "other", "other.elsewhere");
  // The teammate's own routine that declares a trial run: setting it up files that first look once, as a trial run task.
  // The staff's routine counts; another module's routine of the same agent does not.
  await x.q("update core.schedules set trial = true where workspace_id = $1 and key in ('probe.own', 'probe.staff', 'other.elsewhere')", [x.ws]);
  const looks = () => x.q("select m.marker from core.task_markers m where m.workspace_id = $1 and m.marker like 'run:trial:%' order by m.marker", [x.ws]);
  expect(await looks()).toEqual([]);
  const start = () => x.call("POST", "/api/teammates/:ref/start", { params: { ref: "probe:aide" } });
  // Without a model nothing resumes and no first look is owed: the owner is told to connect one.
  expect((await start()).body).toMatchObject({ code: "model_not_ready" });
  expect(await looks()).toEqual([]);
  expect(await x.q("select count(*)::int as n from core.schedules where workspace_id = $1 and (not paused or cardinality(owed) > 0)", [x.ws])).toEqual([{ n: 0 }]);
  modelReady = true;
  expect(await start()).toEqual({ status: 200, body: { resumed: 2 } });
  expect(await x.q("select key, paused from core.schedules where workspace_id = $1 order by key", [x.ws])).toEqual([
    { key: "other.elsewhere", paused: true },
    { key: "probe.own", paused: false },
    { key: "probe.staff", paused: false },
  ]);
  // Another module's routine of the same agent was never owed a trial.
  expect(await x.q("select owed from core.schedules where workspace_id = $1 and key = 'other.elsewhere'", [x.ws])).toEqual([{ owed: [] }]);
  const filed = [{ marker: "run:trial:probe.own" }, { marker: "run:trial:probe.staff" }];
  expect((await looks()).sort((a, b) => a.marker.localeCompare(b.marker))).toEqual(filed);
  expect(await start()).toEqual({ status: 200, body: { resumed: 0 } });
  // Once ever: a second start files no second first look.
  expect(await looks()).toHaveLength(2);
  // Its first look: running until its runs end; a failed run is run again once per press, and a finished one is left alone.
  const trial = async () => (await x.call("GET", "/api/teammates/:ref/trial", { params: { ref: "probe:aide" } })).body;
  const retry = async () => (await x.call("POST", "/api/teammates/:ref/retry", { params: { ref: "probe:aide" } })).body;
  expect(await trial()).toEqual({ state: "running", found: [] });
  expect(await retry()).toEqual({ retried: 0 });
  // The core runs each trial task too (spawned with the task): its own run ends first, so the run written here is the task's latest.
  const attempt = async (marker: string, state: string) => {
    await until(`${marker}'s own run ends`, async () =>
      (await x.q("select 1 from core.pending p join core.task_markers m on m.workspace_id = p.workspace_id and m.task_id = p.task_id where p.workspace_id = $1 and m.marker = $2 and (p.live_run is not null or p.revision > p.acked)", [x.ws, marker])).length === 0,
    );
    await x.q(
      `insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key)
       select m.workspace_id, m.marker, t.assignee_agent_id, t.id, 0, 1, m.marker from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id where m.workspace_id = $1 and m.marker = $2`,
      [x.ws, marker],
    );
    await x.q(
      `insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state)
       select m.workspace_id, 'att-' || m.marker, t.assignee_agent_id, t.id, m.marker, m.marker, 'owner', $3 from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id where m.workspace_id = $1 and m.marker = $2`,
      [x.ws, marker, state],
    );
  };
  await attempt("run:trial:probe.own", "done");
  await attempt("run:trial:probe.staff", "failed");
  expect(await trial()).toEqual({ state: "failed", found: [] });
  // Home reads the same look: the staff's failed run counts.
  expect(z.object({ getStarted: z.object({ teammate: z.object({ look: z.string() }) }) }).parse((await x.call("GET", "/api/home")).body).getStarted.teammate.look).toBe("failed");
  expect(await retry()).toEqual({ retried: 1 });
  expect(await retry()).toEqual({ retried: 0 });
  expect((await looks()).map((r) => r.marker)).toContain("run:trial:probe.staff:retry:1");
  expect(await trial()).toEqual({ state: "running", found: [] });
  await attempt("run:trial:probe.staff:retry:1", "done");
  expect(await trial()).toEqual({ state: "done", found: [] });
  expect((await x.call("GET", "/api/teammates/:ref/trial", { params: { ref: "probe:nobody" } })).status).toBe(404);
  expect((await x.call("POST", "/api/teammates/:ref/retry", { params: { ref: "probe:shy" } })).body).toMatchObject({ code: "not_on_team" });
  expect((await x.call("POST", "/api/teammates/:ref/start", { params: { ref: "probe:shy" } })).body).toMatchObject({ code: "not_on_team" });
  expect((await x.call("POST", "/api/teammates/:ref/start", { params: { ref: "probe:nobody" } })).status).toBe(404);
  expect((await x.call("POST", "/api/teammates/:ref/start", { params: { ref: "probe:aide" }, user: null })).status).toBe(403);

});

test("memory shows the live facts newest first, and the scorecard counts the week against the one before", async () => {
  const x = await open();
  const a = await x.agent("keeper");
  await x.q("insert into core.memory (workspace_id, agent_id, fact, src, day, at) values ($1, $2, 'Dana prefers mornings', '#12', '2026-12-01', now() - interval '2 hours'), ($1, $2, 'The repo is Aiden-HQ/AidenHQ', 'https://github.com/Aiden-HQ', '2026-12-02', now() - interval '1 hour')", [x.ws, a]);
  await x.q("insert into core.memory (workspace_id, agent_id, fact, src, forgotten_at) values ($1, $2, 'old fact', '#1', now())", [x.ws, a]);
  const mem = await x.call("GET", "/api/agents/:key/memory", { params: { key: "keeper" } });
  expect(mem.body).toMatchObject({ facts: [{ fact: "The repo is Aiden-HQ/AidenHQ", date: "2026-12-02" }, { fact: "Dana prefers mornings", src: "#12" }] });
  expect(z.object({ updated: z.string() }).parse(mem.body).updated).toBeTruthy();
  expect((await x.call("GET", "/api/agents/:key/memory", { params: { key: "nobody" } })).status).toBe(404);

  // Two tasks done this week, one the week before; spend this week and before.
  const done = [await x.task(a, { title: "Recent one" }), await x.task(a, { title: "Recent two" }), await x.task(a, { title: "Older" })];
  // The spend below needs an attempt: wait for one before closing the tasks cancels their queued runs.
  const attempt = await until("an attempt", async () => (await x.q("select id from core.attempts where agent_id = $1 limit 1", [a]))[0]?.id as string | undefined);
  for (const t of done) await x.tx((c) => close(c, t, "done", x.owner));
  await x.q("update events.log set at = now() - interval '9 days' where task_id = $1 and kind = 'task.done'", [done[2]]);
  // A later edit of a done task doesn't move it into this week.
  await x.q("update core.tasks set updated_at = now() where id = $1", [done[2]]);
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, reserved_usd, model, at) values ($1, $2, 's1', 'model:1', 'settled', 0.5, 0.6, 'm', now()), ($1, $2, 's2', 'model:2', 'settled', 0.25, 0.3, 'm', now() - interval '10 days')", [x.ws, attempt]);
  const card = Scorecard.parse((await x.call("GET", "/api/agents/:key/scorecard", { params: { key: "keeper" } })).body);
  expect(card.done).toMatchObject({ count: 2, prior: 1 });
  expect(card.done.tasks.map((t) => t.title).sort()).toEqual(["Recent one", "Recent two"]);
  expect(card.cost).toEqual({ usd: 0.5, prior: 0.25, perDone: 0.25, billed: true });
  // A call settled at its reservation (the provider reported no cost) is an estimate, not billed: a receipt that happens
  // to equal its estimate is labelled an estimate too, never the reverse.
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, reserved_usd, model, at) values ($1, $2, 's3', 'model:3', 'settled', 0.1, 0.1, 'm', now())", [x.ws, attempt]);
  expect(Scorecard.parse((await x.call("GET", "/api/agents/:key/scorecard", { params: { key: "keeper" } })).body).cost).toMatchObject({ billed: false });
  expect(card.daily).toHaveLength(7);
  expect(card.daily.reduce((n, d) => n + d.done, 0)).toBe(2);
  expect(card.window.days).toBe(7);
});

test("pause and stop now pauses through settings and settles the running attempt as a stopped failed run", async () => {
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
  expect((await x.attempts(t)).map((r) => [r.state, r.why])).toEqual([["failed", "stopped by the owner"]]);
  // The engine run is cancelled, the item stays retryable and the agent reads as paused.
  const run = (await x.attempts(t))[0].id;
  expect(await x.q("select state from absurd.t_runs where task_id::text = $1", [run])).toEqual([{ state: "cancelled" }]);
  expect(await x.pending(a as AgentId, t)).toMatchObject({ live_run: null });
  const profile = AgentPage.parse((await x.call("GET", "/api/agents/:key", { params: { key: "runner" } })).body).profile;
  expect([profile.state, profile.revs.enabled]).toEqual(["paused", 1]);
  // Stopping an agent already paused stops nothing more.
  expect(await x.call("POST", "/api/agents/:key/stop", { params: { key: "runner" }, input: { base: 1 } })).toMatchObject({ status: 200, body: { stopped: 0 } });
});

test("a module page's contents: its connections, routines and README", async () => {
  const dir = await mkdtemp(join(tmpdir(), "contents-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "README.md"), "# Probe\n\nWhat it does.");
  let reg: Registry | undefined;
  const x = await open({ modules: { registry: () => reg } });
  reg = registryOf(x.ws, [{ name: "probe", dir, agents: {} }]);
  await moduleRow(x, "probe");
  await moduleRow(x, "quiet");
  const a = await x.agent("prober", false, "probe");
  await x.q("insert into core.connections (workspace_id, name, module, transport, status, problem) values ($1, 'probe_api', 'probe', '{}', 'problem', 'token expired')", [x.ws]);
  await x.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, $3, '0 9 * * *', 'UTC', now() + interval '1 hour', 'probe', 'probe.daily')", [x.ws, a, JSON.stringify({ title: "Daily sweep" })]);
  const got = ModuleContents.parse((await x.call("GET", "/api/modules/:name/contents", { params: { name: "probe" } })).body);
  expect(got.connections).toEqual([{ name: "probe_api", status: "problem", problem: "token expired" }]);
  expect(got.routines).toMatchObject([{ key: "probe.daily", title: "Daily sweep", agent: { key: "prober" }, cron: "0 9 * * *", paused: false, revs: { paused: 0, cron: 0, tz: 0 } }]);
  // A routine whose connection is not connected says which, until it is.
  await x.q("update core.schedules set needs = '{probe_api}' where key = 'probe.daily'");
  expect(ModuleContents.parse((await x.call("GET", "/api/modules/:name/contents", { params: { name: "probe" } })).body).routines[0]?.waiting).toEqual(["probe_api"]);
  expect(z.object({ schedules: z.array(z.object({ waiting: z.array(z.string()) })) }).parse((await x.call("GET", "/api/board")).body).schedules[0]?.waiting).toEqual(["probe_api"]);
  await x.q("update core.connections set status = 'connected', problem = null where name = 'probe_api'");
  expect(ModuleContents.parse((await x.call("GET", "/api/modules/:name/contents", { params: { name: "probe" } })).body).routines[0]?.waiting).toEqual([]);
  expect(got.readme).toBe("# Probe\n\nWhat it does.");
  // A module not loaded here has no README to read.
  expect((await x.call("GET", "/api/modules/:name/contents", { params: { name: "quiet" } })).body).toEqual({ connections: [], routines: [], agents: [], readme: null });
  expect((await x.call("GET", "/api/modules/:name/contents", { params: { name: "nothing" } })).status).toBe(404);
});

test("an agent's page keeps its open tasks when finished ones are more recent", async () => {
  const x = await open();
  const a = await x.agent("alpha");
  // One old open task, then more finished ones than the page holds.
  const by = `'{"kind":"system"}', 'owner'`;
  await x.q(`insert into core.tasks (workspace_id, number, title, status, assignee_agent_id, updated_at, created_by, created_authority) values ($1, 900, 'still open', 'open', $2, now() - interval '30 days', ${by})`, [x.ws, a]);
  await x.q(`insert into core.tasks (workspace_id, number, title, status, assignee_agent_id, updated_at, created_by, created_authority) select $1, 1000 + g, 'finished ' || g, 'done', $2, now() - make_interval(mins => g), ${by} from generate_series(1, 25) g`, [x.ws, a]);
  const tasks = AgentPage.parse((await x.call("GET", "/api/agents/:key", { params: { key: "alpha" } })).body).tasks;
  expect(tasks.filter((t) => t.status === "open").map((t) => t.task.title)).toContain("still open");
  expect(tasks.filter((t) => t.status === "done")).toHaveLength(20);
});

test("an off shipped module's teammate is listed from its manifest facts, not on the team, with the unconnected connections of its module and the ones it requires", async () => {
  let reg: Registry | undefined;
  const facts = [{ name: "chat", title: "Chat", description: "d", needs: [], requires: [], connections: ["chat_api"], runs: false, agents: [] }, { name: "loops", title: "Loops", description: "d", needs: [], requires: ["chat"], connections: [], runs: true, agents: [{ key: "tess", name: "Tess", teammate: { job: "Chases loops", sample: "Chased Dana." } }, { key: "bad", name: "Bad", teammate: { job: 7 } }] }];
  const x = await open({ modules: { registry: () => reg, catalogue: () => facts } });
  reg = registryOf(x.ws, []);
  const list = Teammates.parse((await x.call("GET", "/api/teammates")).body);
  expect(list.rows).toEqual([{ ref: "loops:tess", key: "tess", name: "Tess", job: "Chases loops", sample: "Chased Dana.", module: "loops", onTeam: false, connections: ["chat_api"], face: null, staff: [] }]);
});
