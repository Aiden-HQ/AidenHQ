import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, TaskId } from "../../src/kinds/index.ts";
import { writeHome, type LoadedModule, type ModuleDirs, type Seed } from "../../src/modhost/index.ts";
import { append } from "../../src/events/index.ts";
import { installCodeTools } from "../../src/sandbox/index.ts";
import { runAfterSetup } from "../../src/work/index.ts";
import { fixtures, hostWorld, linux, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const kit = join(fixtures, "kit");
const decl = join(fixtures, "decl");
// A root holding copies of the named fixture modules, so the loader sees only them.
function root(mods: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-mods-"));
  for (const [name, from] of Object.entries(mods)) cpSync(from, join(dir, name), { recursive: true });
  return dir;
}
const world = (dirs: Partial<ModuleDirs>, o: { seed?: Seed } = {}) => hostWorld({ dirs: { official: root({}), ...dirs }, ...o });
const mod = (x: HostWorld, name: string): LoadedModule => x.host.registry.modules.get(name) ?? fail(`${name} did not load: ${x.host.registry.refused.get(name) ?? "absent"}`);
// The clock offset that lands `hours` hourly slots after now, at half past, so a pass crosses exactly that many slots.
// The clock offset that puts the core half an hour past the schedule's stored first slot, plus `later` hours: measured
// from the slot the loader wrote, so the real clock rolling over an hour never shifts a step.
async function pastSlot(x: HostWorld, key: string, later = 0): Promise<number> {
  const at = new Date(String((await x.q("select next_at from core.schedules where key = $1", [key]))[0]?.next_at)).getTime();
  return at + 1_800_000 + later * 3_600_000 - Date.now();
}
const fail = (why: string): never => {
  throw new Error(why);
};
const agentId = async (x: HostWorld, key: string) => AgentId.parse((await x.q("select id from core.agents where key = $1", [key]))[0]?.id);
const grantsOf = async (x: HostWorld, key: string) =>
  (await x.q("select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.id = g.agent_id where a.key = $1 order by 1", [key])).map((r) => r.t);
// The declared rows of a load, without ids or times, for comparing two loads.
async function rows(x: HostWorld) {
  return {
    agents: await x.q("select key, name, model, module, enabled, handbook, skills, max_parallel from core.agents where module is not null order by key"),
    grants: await x.q("select a.key, g.connection, g.tool from core.grants g join core.agents a on a.id = g.agent_id order by 1, 2, 3"),
    tools: await x.q("select connection, tool, access, signs from core.tools order by 1, 2"),
    schedules: await x.q("select s.key, a.key as agent, s.task_template, s.cron, s.tz, s.needs, s.paused from core.schedules s join core.agents a on a.id = s.agent_id order by 1"),
    prompts: await x.q("select module, id, text, applies, first from core.module_prompts order by 1, 2"),
    labels: await x.q("select name, module, color from core.module_labels order by 1"),
    contributions: await x.q("select point, contributor, id, entry from core.module_contributions order by 1, 3"),
  };
}

test("a new module adds an agent, a tool, a setting and a routine with no kernel change", async () => {
  if (!linux) return console.log("declarations: third-party module code runs only in the Linux sandbox; skipped on", process.platform);
  // From a directory the kernel has never seen, as a third-party module in its own sandboxed worker.
  h = await world({ thirdParty: [join(root({ kit }), "kit")] });
  const m = mod(h, "kit");
  expect(m.tier).toBe("third-party");
  const [agent] = await h.q("select name, module, handbook, skills, enabled from core.agents where key = 'kit-bot'");
  expect(agent).toMatchObject({ name: "Kit", module: "kit", skills: ["kit.kit-howto"], enabled: true });
  expect(String(agent?.handbook)).toContain("You keep the kit's notes");
  expect(h.host.skills().get("kit.kit-howto")?.summary).toBe("How the kit's notes are kept.");
  expect(await grantsOf(h, "kit-bot")).toEqual(["kit.kit_list", "kit.kit_note", "kit.kit_points"]);
  expect(m.manifest.settings?.kit_greeting).toMatchObject({ default: "hello" });
  const [s] = await h.q("select cron, tz, next_at, paused from core.schedules where key = 'kit.kit-daily'");
  expect(s).toMatchObject({ cron: "0 9 * * 1-5", tz: "UTC", paused: true });
  const next = new Date(String(s?.next_at));
  expect([next.getUTCHours(), next.getUTCMinutes()]).toEqual([9, 0]);
  expect([1, 2, 3, 4, 5]).toContain(next.getUTCDay());
  // Its own tool answers from its own worker.
  expect(await h.host.workers.invoke("kit", "tool:kit.kit_list", {}, 10_000, { bound: { connection: "kit", account: "default" } })).toEqual({ ok: true, value: ["first note"] });
}, 120_000);

test("a local module has every power an official one has", async () => {
  const official = await world({ official: root({ kit }) });
  const asOfficial = await rows(official);
  await official.close();
  h = await world({ local: root({ kit }) });
  expect(mod(h, "kit").tier).toBe("local");
  expect(await rows(h)).toEqual(asOfficial);
  expect(asOfficial.agents).toHaveLength(1);
  expect(asOfficial.schedules).toHaveLength(1);
  // As a third-party module only the routine's start differs: paused until its install resumes it.
  const third = await h.host.publish({ ...mod(h, "kit"), tier: "third-party" });
  expect(third).toEqual({ ok: true });
  const after = await rows(h);
  expect({ ...after, schedules: [] }).toEqual({ ...asOfficial, schedules: [] });
  expect(after.schedules[0]).toMatchObject({ ...asOfficial.schedules[0], paused: true });
}, 60_000);

// A stand-in for phase 5's seedDefault: an owner-saved subject is kept, anything else is written.
function ownerSaves() {
  const saved = new Set<string>();
  const key = (s: Parameters<Seed>[2]) => JSON.stringify(s);
  const seed: Seed = async (tx, ws, s, value) => (saved.has(key(s)) ? "kept" : writeHome(tx, ws, s, value));
  return { seed, save: (s: Parameters<Seed>[2]) => saved.add(key(s)) };
}

test("a reload never overwrites a save", async () => {
  const owner = ownerSaves();
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) }, { seed: owner.seed });
  const kitBot = await agentId(h, "kit-bot");
  owner.save({ kind: "agent", agent: kitBot, field: "models" });
  await h.q("update core.agents set models = $1 where id = $2", [JSON.stringify({ openrouter: { model: "owner/pick", effort: "low" } }), kitBot]);
  const m = mod(h, "kit");
  const peer = mod(h, "peer");
  const pick = { openrouter: { model: "manifest/new", effort: "high" } };
  for (const [x, key] of [[m, "kit-bot"], [peer, "peer-bot"]] as const) {
    const a = x.manifest.agents?.[key] ?? fail("no agent");
    expect(await h.host.publish({ ...x, manifest: { ...x.manifest, agents: { [key]: { ...a, models: pick } } } })).toEqual({ ok: true });
  }
  const models = Object.fromEntries((await h.q("select key, models from core.agents where module is not null")).map((r) => [r.key, r.models]));
  expect(models["kit-bot"]).toEqual({ openrouter: { model: "owner/pick", effort: "low" } });
  expect(models["peer-bot"]).toEqual(pick);
}, 60_000);

test("needs holds a routine until its connection connects, and after_connect runs once", async () => {
  h = await world({ local: root({ kit }) });
  const m = mod(h, "kit");
  const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
  const revision = { ...m, manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, schedules: [{ schedule: "0 * * * *", timezone: "UTC" }], needs: ["kit"], after_connect: "kit" } } } };
  await h.q("update core.connections set status = 'needs_connect' where name = 'kit'");
  expect(await h.host.publish(revision)).toEqual({ ok: true });
  const tasks = async () => (await h?.q("select title from core.tasks where title = 'Kit daily note'"))?.length ?? 0;
  // A slot passes while kit is not connected: no task, and no after_connect run.
  const first = await pastSlot(h, "kit.kit-daily");
  h.clock.offsetMs = first;
  await h.core.pass();
  expect(await tasks()).toBe(0);
  // Connected: its first run follows at once, then the next slot files one.
  await h.q("update core.connections set status = 'connected' where name = 'kit'");
  await h.core.pass();
  expect(await tasks()).toBe(1);
  await h.core.pass();
  expect(await tasks()).toBe(1);
  h.clock.offsetMs = first + 3_600_000;
  await h.core.pass();
  expect(await tasks()).toBe(2);
  // Disconnected and connected again: after_connect never runs a second time.
  await h.q("update core.connections set status = 'needs_connect' where name = 'kit'");
  await h.q("update core.connections set status = 'connected' where name = 'kit'");
  await h.core.pass();
  expect(await tasks()).toBe(2);
}, 60_000);

test("after_setup runs once when Get started finishes, and a third-party routine starts paused", async () => {
  h = await world({ local: root({ kit }) });
  const m = mod(h, "kit");
  const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
  expect(await h.host.publish({ ...m, manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, after_setup: true } } } })).toEqual({ ok: true });
  expect(await h.tx((w) => runAfterSetup(w))).toBe(1);
  expect(await h.tx((w) => runAfterSetup(w))).toBe(0);
  expect(await h.q("select 1 from core.tasks where title = 'Kit daily note'")).toHaveLength(1);
  // As a third-party module the routine is paused: nothing files until its install resumes it.
  expect(await h.host.publish({ ...m, tier: "third-party", manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, schedules: [{ schedule: "0 * * * *" }] } } } })).toEqual({ ok: true });
  expect((await h.q("select paused from core.schedules where key = 'kit.kit-daily'"))[0]?.paused).toBe(true);
  h.clock.offsetMs = await pastSlot(h, "kit.kit-daily");
  await h.core.pass();
  expect(await h.q("select 1 from core.tasks where title = 'Kit daily note'")).toHaveLength(1);
}, 60_000);

test("a recipe run is held to its uses on every route", async () => {
  h = await world({ local: root({ kit, peer: join(decl, "peer"), "kit-recipe": join(decl, "kit-recipe") }) });
  const [s] = await h.q("select task_template, needs from core.schedules where key = 'kit-recipe.kit-digest'");
  expect(s?.task_template.tools).toEqual(["core.task_create", "kit.kit_list", "web.search"]);
  expect(s?.needs).toEqual(["kit"]);
  const bot = await agentId(h, "kit-bot");
  const peer = await agentId(h, "peer-bot");
  await h.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'kit', 'kit_note')", [h.ws, peer]);
  // Both agents hold kit_note, but the recipe's run, the task it creates and the task it comments on never reach it.
  const results: Record<string, unknown> = {};
  const note = (a: Parameters<Parameters<HostWorld["bodies"]["set"]>[1]>[0]) => a.tool("note", { connection: "kit", tool: "kit_note", args: { text: "x" } });
  let child: TaskId | undefined;
  let other: TaskId | undefined;
  h.bodies.set(bot, async (a) => {
    if (a.task === other) return {};
    if (child === undefined) {
      results.list = await a.tool("list", { connection: "kit", tool: "kit_list", args: {} });
      results.digest = await note(a);
      child = await a.createTask("child", { title: "child", assignee: { agent: bot } });
      if (other) await a.comment("poke", "look again", other);
    } else results.child = await note(a);
    return { close: "done" };
  });
  let otherRuns = 0;
  h.bodies.set(peer, async (a) => {
    results[`other${++otherRuns}`] = await note(a);
    return {};
  });
  other = await h.task(peer, { title: "other" });
  await until("the other task's first run", async () => "other1" in results);
  h.clock.offsetMs = await pastSlot(h, "kit-recipe.kit-digest");
  await h.core.pass();
  await until("the digest, its child and the poked task ran", async () => "digest" in results && "child" in results && "other2" in results);
  const refused = { kind: "refused", code: "not_granted" };
  // Unscoped, the peer's call passes the grant check (no executor is wired here, so the write itself fails).
  expect(results.other1).not.toMatchObject(refused);
  expect(results.digest).toMatchObject(refused);
  expect(results.child).toMatchObject(refused);
  expect(results.other2).toMatchObject(refused);
  expect(results.list).toEqual({ kind: "ok", result: ["first note"] });
  expect((await h.q("select tools from core.tasks where id = $1", [child]))[0]?.tools).toEqual(["core.task_create", "kit.kit_list", "web.search"]);
  // `write` expands as a grant does, to the write tools the agent holds.
  const recipe = mod(h, "kit-recipe");
  expect(await h.host.publish({ ...recipe, manifest: { ...recipe.manifest, uses: { kit: "write" } } })).toEqual({ ok: true });
  const [w] = await h.q("select task_template from core.schedules where key = 'kit-recipe.kit-digest'");
  expect(w?.task_template.tools).toEqual(["kit.kit_list", "kit.kit_note", "kit.kit_points", "web.search"]);
  // A revision that narrows its uses narrows the recipe's open runs too.
  await h.q("update core.tasks set status = 'open' where workspace_id = $1 and created_by->>'kind' = 'schedule'", [h.ws]);
  const { web_search: _web, ...plain } = recipe.manifest;
  expect(await h.host.publish({ ...recipe, manifest: { ...plain, uses: { kit: ["kit_list"] } } })).toEqual({ ok: true });
  const open = await h.q("select tools from core.tasks where workspace_id = $1 and created_by->>'kind' = 'schedule'", [h.ws]);
  expect(open.map((t) => t.tools)).toEqual([["kit.kit_list"]]);
}, 60_000);

test("a paused or unconnected routine files nothing", async () => {
  h = await world({ local: root({ kit }) });
  const m = mod(h, "kit");
  const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
  expect(await h.host.publish({ ...m, manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, status: "paused", schedules: [{ schedule: "0 * * * *" }] } } } })).toEqual({ ok: true });
  h.clock.offsetMs = await pastSlot(h, "kit.kit-daily");
  await h.core.pass();
  expect(await h.q("select 1 from core.tasks")).toHaveLength(0);
}, 60_000);

test("a switched-off module's routine files nothing and keeps its row", async () => {
  h = await world({ local: root({ kit }) });
  const x = h;
  await x.db.owner.tx((tx) => tx.query("update core.modules set enabled = false where workspace_id = $1 and name = 'kit'", [x.ws]));
  await x.host.reconcile();
  x.clock.offsetMs = await pastSlot(x, "kit.kit-daily");
  await x.core.pass();
  expect(await x.q("select 1 from core.tasks")).toHaveLength(0);
  await x.db.owner.tx((tx) => tx.query("update core.modules set enabled = true where workspace_id = $1 and name = 'kit'", [x.ws]));
  await x.host.reconcile();
  x.clock.offsetMs = await pastSlot(x, "kit.kit-daily");
  await x.core.pass();
  expect(await x.q("select 1 from core.tasks")).toHaveLength(1);
}, 60_000);

test("a switched-off module's agents stop and its connections refuse", async () => {
  h = await world({ local: root({ kit }) });
  const x = h;
  const bot = await agentId(x, "kit-bot");
  const other = await x.agent("other");
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'kit', 'kit_list')", [x.ws, other]);
  const seen: unknown[] = [];
  x.bodies.set(other, async (ctx) => (seen.push(await ctx.tool("list", { connection: "kit", tool: "kit_list", args: {} })), {}));
  await x.db.owner.tx((tx) => tx.query("update core.modules set enabled = false where workspace_id = $1 and name = 'kit'", [x.ws]));
  await x.host.reconcile();
  await x.settled(await x.task(other));
  expect(seen[0]).toMatchObject({ kind: "refused", code: "not_granted" });
  // Its agent keeps `enabled` (a settings value) and is refused while the module is off.
  expect((await x.q("select enabled from core.agents where id = $1", [bot]))[0]?.enabled).toBe(true);
  const task = await x.task(bot);
  await x.settled(task);
  expect(x.calls.get(bot) ?? 0).toBe(0);
}, 60_000);

test("a module refused for a switched-off dependency loads when the dependency is switched on", async () => {
  h = await hostWorld({ dirs: { official: root({}), local: root({ kit, peer: join(decl, "peer") }) }, off: ["kit"] });
  const x = h;
  expect(x.host.loaded()).not.toContain("peer");
  const turn = async (name: string, on: boolean) => {
    await x.db.owner.tx((tx) => tx.query("update core.modules set enabled = $3 where workspace_id = $1 and name = $2", [x.ws, name, on]));
    await x.host.reconcile();
  };
  await turn("kit", true);
  expect(x.host.loaded()).toEqual(expect.arrayContaining(["kit", "peer"]));
  // Parked, then switched off while its dependency returns: switching it on publishes it.
  await turn("kit", false);
  await turn("peer", false);
  await turn("peer", true);
  expect(x.host.loaded()).not.toContain("peer");
  await turn("peer", false);
  await turn("kit", true);
  await turn("peer", true);
  expect(x.host.loaded()).toEqual(expect.arrayContaining(["kit", "peer"]));
}, 60_000);

test("a contribution reaches only its point's module, and a bad one names its contributor", async () => {
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) });
  const bound = (c: string) => ({ bound: { connection: c, account: "default" } });
  const read = await h.host.workers.invoke("kit", "tool:kit.kit_points", {}, 10_000, bound("kit"));
  expect(read).toEqual({
    ok: true,
    value: [
      { contributor: "kit", id: "hello", entry: { id: "hello", text: "Hello from the kit" } },
      // The entry's own `contributor` field is data: the row is stamped with the module that loaded it.
      { contributor: "peer", id: "world", entry: { id: "world", text: "Hello from the peer", contributor: "kit" } },
    ],
  });
  // Another module can't read the kit's point.
  expect(await h.host.workers.invoke("peer", "tool:peer.peer_points", {}, 10_000, bound("peer"))).toMatchObject({ why: expect.stringContaining("points.read is not declared by module peer") });
  const peer = mod(h, "peer");
  const bad = await h.host.publish({ ...peer, manifest: { ...peer.manifest, contributes: { "kit.notes": [{ id: "world" }] } } });
  expect(bad).toEqual({ refused: expect.stringContaining("module peer's contribution world to kit.notes is refused: text") });
  const dup = await h.host.publish({ ...peer, manifest: { ...peer.manifest, contributes: { "kit.notes": [{ id: "hello", text: "mine now" }] } } });
  expect(dup).toEqual({ refused: expect.stringContaining("contribution hello to kit.notes is already module kit's") });
  // A point's new schema must still take what others contribute.
  const schemaDir = mkdtempSync(join(tmpdir(), "ahq-kit-"));
  cpSync(kit, schemaDir, { recursive: true });
  writeFileSync(join(schemaDir, "points/notes.json"), JSON.stringify({ type: "object", properties: { text: { type: "string", maxLength: 18 } } }));
  const m = mod(h, "kit");
  expect(await h.host.publish({ ...m, dir: schemaDir })).toEqual({ refused: expect.stringContaining("refuses module peer's contribution world") });
}, 60_000);

test("a failed reload leaves the previous revision whole", async () => {
  const owner = ownerSaves();
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) }, { seed: owner.seed });
  const m = mod(h, "kit");
  const before = await rows(h);
  // A new tool on a connection the peer owns: refused, and nothing of it is visible.
  const peerConn = mod(h, "peer").manifest.connections?.peer ?? fail("no peer connection");
  const clash = await h.host.publish({ ...m, manifest: { ...m.manifest, connections: { ...m.manifest.connections, peer: { ...peerConn, tools: { ...peerConn.tools, read: ["peer_read", "kit_extra"] } } } } });
  expect(clash).toEqual({ refused: "connection peer belongs to module peer" });
  // The core's own coding connection is never a module's.
  const code = await h.host.publish({ ...m, manifest: { ...m.manifest, connections: { ...m.manifest.connections, code: { ...peerConn, tools: { read: [], write: ["push_reviewed"], destructive: [] } } } } });
  expect(code).toEqual({ refused: "connection code is the core's own" });
  // A late failure (an agent key the install owns) rolls back every row the revision had written.
  await h.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'hand-made', 'Hand', 'role:default')", [h.ws]);
  const kitBot = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
  const late = await h.host.publish({ ...m, manifest: { ...m.manifest, connections: { kit: { ...(m.manifest.connections?.kit ?? fail("no kit")), tools: { read: ["kit_list"], write: ["kit_note"], destructive: [] } } }, agents: { "kit-bot": kitBot, "hand-made": { name: "Taken" } } } });
  expect(late).toEqual({ refused: "agent hand-made belongs to the install, not a module" });
  expect(await rows(h)).toEqual(before);
  // An owner-paused schedule that stays declared keeps its pause; a dropped routine's schedule goes.
  const [s] = await h.q("select id from core.schedules where key = 'kit.kit-daily'");
  owner.save({ kind: "schedule", schedule: String(s?.id), field: "paused" });
  await h.q("update core.schedules set paused = true where key = 'kit.kit-daily'");
  expect(await h.host.publish(m)).toEqual({ ok: true });
  expect((await h.q("select paused from core.schedules where key = 'kit.kit-daily'"))[0]?.paused).toBe(true);
  expect(await h.host.publish({ ...m, manifest: { ...m.manifest, routines: {} } })).toEqual({ ok: true });
  expect(await h.q("select 1 from core.schedules where key = 'kit.kit-daily'")).toHaveLength(0);
}, 60_000);

test("the untrusted ceiling holds after expansion", async () => {
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) });
  // The core's own coding tools, as a kernel with computers installs them.
  const ws = h.ws;
  await h.db.owner.tx((t) => installCodeTools(t, ws));
  const m = mod(h, "kit");
  const kitBot = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
  const wide = { ...m, manifest: { ...m.manifest, agents: { "kit-bot": { ...kitBot, connections: { kit: "write" as const, peer: "write" as const, code: ["code_session", "push"] } } } } };
  expect(await h.host.publish(wide)).toEqual({ ok: true });
  expect(await grantsOf(h, "kit-bot")).toEqual(["code.code_session", "code.push", "kit.kit_list", "kit.kit_note", "kit.kit_points", "peer.peer_points", "peer.peer_read", "peer.peer_write"]);
  // As a third-party module: writes only on its own connection, reads elsewhere, never the coding tools.
  expect(await h.host.publish({ ...wide, tier: "third-party" })).toEqual({ ok: true });
  expect(await grantsOf(h, "kit-bot")).toEqual(["kit.kit_list", "kit.kit_note", "kit.kit_points", "peer.peer_points", "peer.peer_read"]);
  // A grant the owner saved, on a tool the peer later makes a write, still stays under the ceiling.
  const owner = ownerSaves();
  await h.close();
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) }, { seed: owner.seed });
  const bot = await agentId(h, "kit-bot");
  owner.save({ kind: "grant", agent: bot, connection: "peer" });
  await h.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'peer', 'peer_read')", [h.ws, bot]);
  const k = mod(h, "kit");
  const kb = k.manifest.agents?.["kit-bot"] ?? fail("no agent");
  expect(await h.host.publish({ ...k, tier: "third-party", manifest: { ...k.manifest, agents: { "kit-bot": { ...kb, connections: { kit: "write", peer: "read" } } } } })).toEqual({ ok: true });
  expect(await grantsOf(h, "kit-bot")).toContain("peer.peer_read");
  const p = mod(h, "peer");
  const pc = p.manifest.connections?.peer ?? fail("no peer connection");
  const moved = { ...pc, tools: { read: ["peer_points"], write: ["peer_write", "peer_read"], destructive: [] }, sends: { ...pc.sends, peer_read: { none: "a test write with no words for people" } } };
  expect(await h.host.publish({ ...p, manifest: { ...p.manifest, connections: { peer: moved } } })).toEqual({ ok: true });
  expect(await grantsOf(h, "kit-bot")).not.toContain("peer.peer_read");
}, 60_000);

test("a skill naming an unreachable tool refuses its agent", async () => {
  h = await world({ local: root({ kit }) });
  const m = mod(h, "kit");
  const kitBot = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
  const r = await h.host.publish({ ...m, manifest: { ...m.manifest, agents: { "kit-bot": { ...kitBot, connections: { kit: ["kit_note"] } } } } });
  expect(r).toEqual({ refused: "agent kit-bot lists skill kit.kit-howto, which calls kit.kit_list: grant kit-bot that tool under connections, or drop the skill" });
  expect(await grantsOf(h, "kit-bot")).toEqual(["kit.kit_list", "kit.kit_note", "kit.kit_points"]);
}, 60_000);

test("a routine's event block is its agent's subscription, bound to its schedule and retracted with the routine", async () => {
  const dir = root({ kit });
  const file = join(dir, "kit", "manifest.yaml");
  const events = `  kit-events:\n    title: Kit notes arrived\n    agent: kit-bot\n    description: Read the new notes.\n    event: { connection: kit, resource: "*", kind: note }\nprompts:\n`;
  writeFileSync(file, readFileSync(file, "utf8").replace("prompts:\n", events));
  h = await world({ local: dir });
  const x = h;
  const sched = (await x.q("select id from core.schedules where key = 'kit.kit-events'"))[0]?.id;
  const [sub] = await x.q("select s.task_id, s.schedule_id, s.filter, a.key from core.subscriptions s join core.agents a on a.id = s.agent_id where s.routine = 'kit.kit-events'");
  expect(sub).toEqual({ task_id: null, schedule_id: sched, filter: { connection: "kit", resource: "*", kind: ["note"] }, key: "kit-bot" });
  const post = (id: string, kind: string) => x.tx((w) => append(w.tx, w.ws, { source: "kit", sourceId: id, kind, actor: { kind: "connector", connection: "kit", externalId: "u1", attestedOwner: false }, body: { id, kind, resource: "r1", connection: "kit" } }));
  await post("n1", "note");
  await post("o1", "other");
  const task = await until("the standing task", async () => (await x.q("select task_id from core.subscriptions where routine = 'kit.kit-events'"))[0]?.task_id ?? undefined);
  await until("the note's run", async () => (await x.q("select 1 from core.attempts where task_id = $1", [task])).length === 1);
  expect((await x.q("select body from core.inputs where task_id = $1 and key like 'event:%'", [task])).map((r) => r.body.body.id)).toEqual(["n1"]);
  // A republish keeps the subscription and its standing task.
  const m = mod(x, "kit");
  expect(await x.host.publish(m)).toEqual({ ok: true });
  expect((await x.q("select task_id from core.subscriptions where routine = 'kit.kit-events'"))[0]?.task_id).toBe(task);
  // A revision without the routine keeps no subscription.
  const { "kit-events": _gone, ...routines } = m.manifest.routines ?? {};
  expect(await x.host.publish({ ...m, manifest: { ...m.manifest, routines } })).toEqual({ ok: true });
  expect(await x.q("select 1 from core.subscriptions where routine = 'kit.kit-events'")).toEqual([]);
}, 60_000);

test("a subscribes block that stops parsing keeps its subscriptions and their checkpoints, loudly", async () => {
  const dir = root({ kit });
  const file = join(dir, "kit", "manifest.yaml");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, `${original}subscribes:\n  kit: { handler: on_note, filter: { resource: "*", kind: [note] } }\n  core: { handler: on_task, filter: { resource: "*", kind: [task.done] } }\n`);
  h = await world({ local: dir });
  const x = h;
  const rows = () => x.q("select id, handler, filter, position, state from core.subscriptions where module = 'kit' order by handler");
  await x.q("update core.subscriptions set position = 42 where module = 'kit'");
  const before = await rows();
  expect(before.map((r) => [r.handler, r.filter])).toEqual([
    ["on_note", { connection: "kit", resource: "*", kind: ["note"] }],
    ["on_task", { connection: "core", resource: "*", kind: ["task.done"] }],
  ]);
  // The next start reads a block with one entry that no longer parses (a filter value of the wrong type) beside a
  // changed valid one: the whole block is left as it was.
  writeFileSync(file, `${original}subscribes:\n  kit: { handler: on_note, filter: { resource: 5 } }\n  core: { handler: on_task, filter: { resource: "*", kind: [task.created] } }\n`);
  const logged: string[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  const second = await x.restart().finally(() => (console.error = error));
  try {
    expect(await rows()).toEqual(before);
    expect(logged.some((l) => l.includes("module kit's subscribes block does not parse"))).toBe(true);
  } finally {
    await second.close();
  }
}, 60_000);
