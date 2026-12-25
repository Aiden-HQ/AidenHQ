import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AgentId, AttemptId, TaskId } from "../../src/kinds/index.ts";
import { consentOf, type LoadedModule, type ModuleHostOpts } from "../../src/modhost/index.ts";
import { lockDeclarations, tryLockRoutine, type Tx } from "../../src/store/index.ts";
import { parseManifest } from "@aidenhq/core-sdk";
import { append } from "../../src/events/index.ts";
import { installCodeTools } from "../../src/sandbox/index.ts";
import type { Subject } from "../../src/settings/index.ts";
import { runAfterSetup } from "../../src/work/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { linuxTest } from "../gates.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const kit = join(import.meta.dir, "../../modules/library-hub/kits/feature");
const decl = join(fixtures, "decl");
// A root holding copies of the named fixture modules, so the loader sees only them.
function root(mods: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-mods-"));
  for (const [name, from] of Object.entries(mods)) cpSync(from, join(dir, name), { recursive: true });
  return dir;
}
const world = (dirs: Partial<ModuleHostOpts["dirs"]>) => hostWorld({ dirs: { official: root({}), ...dirs } });
const mod = (x: HostWorld, name: string): LoadedModule => x.host.registry.modules.get(name) ?? fail(`${name} did not load: ${x.host.registry.refused.get(name) ?? "absent"}`);
const uses = (m: LoadedModule["manifest"]) => m.recipe ?? fail(`${m.name} is no recipe`);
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

// The owner's own save through settings, the way the Board makes it.
async function ownerSave(x: HostWorld, subject: Subject, value: unknown) {
  const rev = (await x.core.settings.read(x.ws, [subject]))[0]?.rev ?? 0;
  const r = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject, value, base: rev }], "board");
  if ("kind" in r) throw new Error(r.why);
}

// The peer contributes to the kit's point only while the kit is on (`kit.notes?`).
function optionalPeer(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-peer-"));
  cpSync(join(decl, "peer"), dir, { recursive: true });
  const f = join(dir, "manifest.yaml");
  writeFileSync(f, readFileSync(f, "utf8").replace("  kit.notes:", "  kit.notes?:"));
  return dir;
}

describe("an optional contribution follows its point owner's admission", () => {
  test("it is adopted when the owner publishes after the contributor, and the owner's schema still decides", async () => {
    const x = await world({ local: root({ kit, peer: optionalPeer() }) });
    h = x;
    const bound = { bound: { connection: "kit", account: "default" } };
    const read = async () => ((await x.host.workers.invoke("kit", "tool:kit.kit_points", {}, 10_000, bound)) as { value: { contributor: string; id: string }[] }).value.map((r) => `${r.contributor}/${r.id}`);
    // Owner first (the loader prefers it): present.
    expect(await read()).toEqual(["kit/hello", "peer/world"]);
    // The contributor published while the owner was absent: its row is missing, until the owner publishes.
    await x.q("delete from core.module_contributions where contributor = 'peer'");
    expect(await read()).toEqual(["kit/hello"]);
    const m = mod(x, "kit");
    expect(await x.host.publish({ ...m })).toEqual({ ok: true });
    expect(await read()).toEqual(["kit/hello", "peer/world"]);
    // A schema that refuses the adopted entry refuses the owner's revision, naming both modules.
    await x.q("delete from core.module_contributions where contributor = 'peer'");
    const schemaDir = mkdtempSync(join(tmpdir(), "ahq-kit-"));
    cpSync(kit, schemaDir, { recursive: true });
    writeFileSync(join(schemaDir, "points/notes.json"), JSON.stringify({ type: "object", properties: { text: { type: "string", maxLength: 18 } } }));
    expect(await x.host.publish({ ...m, dir: schemaDir })).toEqual({ refused: expect.stringMatching(/kit\.notes.*schema refuses module peer's contribution world/) });
    expect(await x.q("select 1 from core.module_contributions where contributor = 'peer'")).toEqual([]);
    // An owner that ends unadmitted leaves no contribution to it.
    await x.q("insert into core.module_contributions (workspace_id, point, contributor, id, entry) values ($1, 'kit.notes', 'peer', 'world', '{}')", [x.ws]);
    await ownerSave(x, { kind: "module", module: "kit" }, { on: false });
    await x.host.converge();
    expect(await x.q("select 1 from core.module_contributions where point like 'kit.%'")).toEqual([]);
  }, 120_000);
});

// Tests that only add to one world share it (each says what it leaves); the rest boot their own.
describe("on a world with the kit and its peer", () => {
  let h: HostWorld;
  beforeAll(async () => {
    h = await world({ local: root({ kit, peer: join(decl, "peer") }) });
  }, 90_000);
  afterAll(async () => {
    await h?.close();
  });

  test("a contribution reaches only its point's module, and a bad one names its contributor", async () => {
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

  test("a skill naming an unreachable tool refuses its agent", async () => {
    const m = mod(h, "kit");
    const kitBot = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
    const r = await h.host.publish({ ...m, manifest: { ...m.manifest, agents: { "kit-bot": { ...kitBot, connections: { kit: ["kit_note"] } } } } });
    expect(r).toEqual({ refused: "agent kit-bot lists skill kit.kit-howto, which calls kit.kit_list: grant kit-bot that tool under connections, or drop the skill" });
    expect(await grantsOf(h, "kit-bot")).toEqual(["kit.kit_list", "kit.kit_note", "kit.kit_points"]);
  }, 60_000);

  test("a reload never overwrites a save", async () => {
    const kitBot = await agentId(h, "kit-bot");
    await ownerSave(h, { kind: "agent", agent: kitBot, field: "models" }, { openrouter: { model: "owner/pick", effort: "low" } });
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

  test("an instance's title and description override survive a module republish, and reset restores the module's", async () => {
    const bot = await agentId(h, "kit-bot");
    const m = mod(h, "kit");
    const decl0 = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
    const text = async () => (await h.q("select title, description from core.agents where id = $1", [bot]))?.[0];
    const publish = async (title: string, description: string) => expect(await h.host.publish({ ...m, manifest: { ...m.manifest, agents: { "kit-bot": { ...decl0, title, description } } } })).toEqual({ ok: true });
    await publish("Module role", "Module routing text.");
    expect(await text()).toEqual({ title: "Module role", description: "Module routing text." });
    const save = (field: "title" | "description", value: unknown) => ownerSave(h, { kind: "agent", agent: bot, field }, value);
    await save("description", "  Routes the instance's billing mail.  ");
    await save("title", "Billing triager");
    expect(await text()).toEqual({ title: "Billing triager", description: "Routes the instance's billing mail." });
    // A new module revision with new text leaves the overrides alone.
    await publish("Module role 2", "Module routing text 2.");
    expect(await text()).toEqual({ title: "Billing triager", description: "Routes the instance's billing mail." });
    // Refused: blank, several lines, too long.
    for (const [field, value] of [["description", "two\nlines"], ["title", "x".repeat(201)], ["description", "x".repeat(1001)]] as const) await expect(save(field, value)).rejects.toThrow();
    // Reset (a null save) restores the module's newest text.
    for (const field of ["title", "description"] as const) await save(field, null);
    expect(await text()).toEqual({ title: "Module role 2", description: "Module routing text 2." });
  }, 60_000);

  test("a module's calls.as agent must hold every tool its calls list", async () => {
    const m = mod(h, "kit");
    const kitBot = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
    const withCalls = (calls: { as: string; tools: Record<string, string[]> }) => h.host.publish({ ...m, manifest: { ...m.manifest, calls, agents: { "kit-bot": { ...kitBot, connections: { kit: ["kit_list"] } } } } });
    expect(await withCalls({ as: "kit-bot", tools: { kit: ["kit_list", "kit_note"] } })).toEqual({ refused: "calls.tools.kit lists kit_note, which agent kit-bot (calls.as) is not granted: grant it under the agent's connections" });
    expect(await withCalls({ as: "kit-bot", tools: { kit: ["kit_list"] } })).toEqual({ ok: true });
  }, 60_000);

  test("a failed reload leaves the previous revision whole", async () => {
    const m = mod(h, "kit");
    const before = await rows(h);
    // A new tool on a connection the peer owns: refused, and nothing of it is visible.
    const peerConn = mod(h, "peer").manifest.connections?.peer ?? fail("no peer connection");
    const clash = await h.host.publish({ ...m, manifest: { ...m.manifest, connections: { ...m.manifest.connections, peer: { ...peerConn, tools: { ...peerConn.tools, read: ["peer_read", "kit_extra"] } } } } });
    expect(clash).toEqual({ refused: "connection peer belongs to module peer" });
    // The core's own coding connection is never a module's.
    const code = await h.host.publish({ ...m, manifest: { ...m.manifest, connections: { ...m.manifest.connections, code: { ...peerConn, tools: { read: [], write: ["publish"], destructive: [] } } } } });
    expect(code).toEqual({ refused: "connection code is the core's own" });
    // A late failure (an agent key the install owns) rolls back every row the revision had written.
    await h.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'hand-made', 'Hand', 'role:default')", [h.ws]);
    const kitBot = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
    const late = await h.host.publish({ ...m, manifest: { ...m.manifest, connections: { kit: { ...(m.manifest.connections?.kit ?? fail("no kit")), tools: { read: ["kit_list"], write: ["kit_note"], destructive: [] } } }, agents: { "kit-bot": kitBot, "hand-made": { name: "Taken" } } } });
    expect(late).toEqual({ refused: "agent hand-made belongs to the install, not a module" });
    expect(await rows(h)).toEqual(before);
    // An owner-paused schedule that stays declared keeps its pause; a dropped routine's schedule goes.
    const [s] = await h.q("select id from core.schedules where key = 'kit.kit-daily'");
    await ownerSave(h, { kind: "schedule", schedule: String(s?.id), field: "paused" }, true);
    expect(await h.host.publish(m)).toEqual({ ok: true });
    expect((await h.q("select paused from core.schedules where key = 'kit.kit-daily'"))[0]?.paused).toBe(true);
    expect(await h.host.publish({ ...m, manifest: { ...m.manifest, routines: {} } })).toEqual({ ok: true });
    expect(await h.q("select 1 from core.schedules where key = 'kit.kit-daily'")).toHaveLength(0);
  }, 60_000);


});

describe("on a world with the kit's routine and a clock", () => {
  let h: HostWorld;
  beforeAll(async () => {
    h = await world({ local: root({ kit }) });
  }, 90_000);
  afterAll(async () => {
    await h?.close();
  });
  afterEach(() => {
    h.clock.offsetMs = 0;
  });

  test("needs holds a routine until its connection connects, and after_connect runs once", async () => {
    const m = mod(h, "kit");
    const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
    const revision = { ...m, manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, schedules: [{ schedule: "0 * * * *", timezone: "UTC" }], needs: ["kit"], after_connect: "kit" } } } };
    await h.q("update core.connections set status = 'needs_connect' where name = 'kit'");
    expect(await h.host.publish(revision)).toEqual({ ok: true });
    const base = (await h.q("select title from core.tasks where title = 'Kit daily note'")).length;
    const tasks = async () => ((await h.q("select title from core.tasks where title = 'Kit daily note'")).length - base);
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

  linuxTest("after_setup runs once when Get started finishes, and a third-party routine starts unpaused unless it says paused", async () => {
    const m = mod(h, "kit");
    const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
    expect(await h.host.publish({ ...m, manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, after_setup: true } } } })).toEqual({ ok: true });
    const filed = async () => (await h.q("select 1 from core.tasks where title = 'Kit daily note'")).length;
    const base = await filed();
    expect(await h.tx((w) => runAfterSetup(w))).toBe(1);
    expect(await h.tx((w) => runAfterSetup(w))).toBe(0);
    expect(await filed()).toBe(base + 1);
    // As a third-party module the routine runs as an official one's does; its own `status: paused` still holds it.
    expect(await h.host.publish({ ...m, tier: "third-party", manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, schedules: [{ schedule: "0 * * * *" }] } } } })).toEqual({ ok: true });
    expect((await h.q("select paused from core.schedules where key = 'kit.kit-daily'"))[0]?.paused).toBe(false);
    h.clock.offsetMs = await pastSlot(h, "kit.kit-daily");
    await h.core.pass();
    expect(await filed()).toBe(base + 2);
    expect(await h.host.publish({ ...m, tier: "third-party", manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, status: "paused", schedules: [{ schedule: "0 * * * *" }] } } } })).toEqual({ ok: true });
    expect((await h.q("select paused from core.schedules where key = 'kit.kit-daily'"))[0]?.paused).toBe(true);
  }, 60_000);

  test("a routine in the install's timezone moves when the timezone changes", async () => {
    const x = h;
    const m = mod(x, "kit");
    const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
    expect(await x.host.publish({ ...m, manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, schedules: [{ schedule: "0 9 * * *", timezone: "${settings.timezone}" }] } } } })).toEqual({ ok: true });
    const slot = async () => (await x.q("select tz, next_at from core.schedules where key = 'kit.kit-daily'"))[0];
    const before = await slot();
    expect(before?.tz).toBe("UTC");
    const rev = Number((await x.q("select rev from core.subject_revs where subject_key = 'setting:timezone'"))[0]?.rev ?? 0);
    const r = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "timezone" }, value: "Asia/Tokyo", base: rev }], "board");
    if ("kind" in r) throw new Error(r.why);
    await until("the routine follows the timezone", async () => (await slot())?.tz === "Asia/Tokyo");
    const after = await slot();
    // 09:00 in Tokyo is 00:00 UTC, so the next slot moves by nine hours (modulo a day).
    const diffH = ((new Date(String(before?.next_at)).getTime() - new Date(String(after?.next_at)).getTime()) / 3_600_000 + 48) % 24;
    expect(diffH).toBe(9);
  }, 60_000);
});

// Third-party module code runs only in the Linux sandbox.
linuxTest("a new module adds an agent, a tool, a setting and a routine with no kernel change", async () => {
  // From a directory the kernel has never seen, as a third-party module in its own sandboxed worker.
  h = await world({ thirdParty: [join(root({ kit }), "kit")] });
  const m = mod(h, "kit");
  expect(m.tier).toBe("third-party");
  const [agent] = await h.q("select name, module, handbook, skills, enabled from core.agents where key = 'kit-bot'");
  expect(agent).toMatchObject({ name: "Kit", module: "kit", skills: ["kit.kit-howto"], enabled: true });
  expect(String(agent?.handbook)).toContain("You keep the kit's notes");
  expect(h.host.skills().get("kit.kit-howto")?.summary).toBe("How the kit's notes are kept.");
  expect(await grantsOf(h, "kit-bot")).toEqual(["kit.kit_list", "kit.kit_note", "kit.kit_points"]);
  expect(m.manifest.settings?.kitkey_greeting).toMatchObject({ default: "hello" });
  const [s] = await h.q("select cron, tz, next_at, paused from core.schedules where key = 'kit.kit-daily'");
  expect(s).toMatchObject({ cron: "0 9 * * 1-5", tz: "UTC", paused: false });
  const next = new Date(String(s?.next_at));
  expect([next.getUTCHours(), next.getUTCMinutes()]).toEqual([9, 0]);
  expect([1, 2, 3, 4, 5]).toContain(next.getUTCDay());
  // Its own tool answers from its own worker.
  expect(await h.host.workers.invoke("kit", "tool:kit.kit_list", {}, 10_000, { bound: { connection: "kit", account: "default" } })).toEqual({ ok: true, value: ["first note"] });
}, 120_000);


// Third-party module code runs only in the Linux sandbox.
linuxTest("a local module has every power an official one has", async () => {
  const official = await world({ official: root({ kit }) });
  const asOfficial = await rows(official);
  await official.close();
  h = await world({ local: root({ kit }) });
  expect(mod(h, "kit").tier).toBe("local");
  expect(await rows(h)).toEqual(asOfficial);
  expect(asOfficial.agents).toHaveLength(1);
  expect(asOfficial.schedules).toHaveLength(1);
  // As a third-party module nothing differs either: the same agents, grants, routines and prompts.
  const third = await h.host.publish({ ...mod(h, "kit"), tier: "third-party" });
  expect(third).toEqual({ ok: true });
  expect(await rows(h)).toEqual(asOfficial);
}, 60_000);


test("a recipe run is held to its uses on every route", async () => {
  h = await world({ local: root({ kit, peer: join(decl, "peer"), "kit-recipe": join(decl, "kit-recipe") }) });
  const x = h;
  const [s] = await h.q("select task_template, needs from core.schedules where key = 'kit-recipe.kit-digest'");
  expect(s?.task_template.tools).toEqual(["core.task_create", "kit.kit_list", "web.fetch", "web.search"]);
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
    // The kit's own daily routine is due on the same pass; only the recipe's digest (and what it files) is under test.
    if (a.task === other || (await x.q("select 1 from core.tasks where id = $1 and title = 'Kit daily note'", [a.task])).length) return {};
    if (child === undefined) {
      results.list = await a.tool("list", { connection: "kit", tool: "kit_list", args: {} });
      results.digest = await note(a);
      child = await a.createTask("child", { title: "child", assignee: { agent: bot } });
      if (other) await a.comment("poke", "look again", other);
    } else results.child = await note(a);
    return { close: "done" };
  });
  // The peer may run more than once before the recipe pokes it; the run that carries the recipe's comment is the recipe's.
  h.bodies.set(peer, async (a) => {
    results[JSON.stringify(a.inputs).includes("look again") ? "other2" : "other1"] = await note(a);
    return {};
  });
  // The recipe agent asked for it, so its comment starts the peer's work.
  other = await h.task(peer, { title: "other", by: { kind: "agent", agent: bot, attempt: AttemptId.parse("earlier") } });
  await until("the other task's first run", async () => "other1" in results, 30_000);
  h.clock.offsetMs = await pastSlot(h, "kit-recipe.kit-digest");
  await h.core.pass();
  await until("the digest, its child and the poked task ran", async () => "digest" in results && "child" in results && "other2" in results, 30_000);
  const refused = { kind: "refused", code: "not_granted" };
  // Unscoped, the peer's call passes the grant check (no executor is wired here, so the write itself fails).
  expect(results.other1).not.toMatchObject(refused);
  expect(results.digest).toMatchObject(refused);
  expect(results.child).toMatchObject(refused);
  expect(results.other2).toMatchObject(refused);
  expect(results.list).toEqual({ kind: "ok", result: ["first note"], account: "default" });
  expect((await h.q("select tools from core.tasks where id = $1", [child]))[0]?.tools).toEqual(["core.task_create", "kit.kit_list", "web.fetch", "web.search"]);
  // `write` expands as a grant does, to the write tools the agent holds.
  const recipe = mod(h, "kit-recipe");
  // The event block gives the recipe an agent subscription: the route an open standing task can be adopted from.
  const digest = recipe.manifest.routines?.["kit-digest"] ?? fail("no kit-digest routine");
  const asEvent = (manifest: typeof recipe.manifest) => ({ ...manifest, routines: { ...manifest.routines, "kit-digest": { ...digest, event: { connection: "kit", resource: "*" as const } } } });
  expect(await h.host.publish({ ...recipe, manifest: asEvent({ ...recipe.manifest, recipe: { ...uses(recipe.manifest), uses: { kit: "write" } } }) })).toEqual({ ok: true });
  const [w] = await h.q("select task_template from core.schedules where key = 'kit-recipe.kit-digest'");
  expect(w?.task_template.tools).toEqual(["kit.kit_list", "kit.kit_note", "kit.kit_points", "web.fetch", "web.search"]);
  // A same-title standing task an earlier routine left has no tools of its own; the recipe's subscription adopted it, so
  // the narrowing gives it the recipe's scope whole rather than an empty intersection.
  await h.tx(async (x) => {
    const adopted = TaskId.parse(
      (
        await x.tx.query(
          `insert into core.tasks (workspace_id, number, title, body, assignee_agent_id, created_by, created_authority, status, tools)
           values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 'Kit digest', '', $2, $3::jsonb, 'owner', 'open', null) returning id`,
          [x.ws, bot, JSON.stringify({ kind: "schedule", schedule: "00000000-0000-0000-0000-000000000001", standing: true })],
        )
      ).rows[0]?.id,
    );
    await x.tx.query("update core.subscriptions set task_id = $3 where workspace_id = $1 and routine = $2", [x.ws, "kit-recipe.kit-digest", adopted]);
  });
  // A revision that narrows its uses narrows the recipe's open runs too.
  await h.q("update core.tasks set status = 'open' where workspace_id = $1 and created_by->>'kind' = 'schedule'", [h.ws]);
  const { web_search: _web, ...plain } = uses(recipe.manifest);
  expect(await h.host.publish({ ...recipe, manifest: asEvent({ ...recipe.manifest, recipe: { ...plain, uses: { kit: ["kit_list"] } } }) })).toEqual({ ok: true });
  const open = await h.q("select tools from core.tasks where workspace_id = $1 and created_by->>'kind' = 'schedule' and title = 'Kit digest'", [h.ws]);
  expect(open).toHaveLength(2);
  for (const t of open) expect(t.tools).toEqual(["kit.kit_list"]);
}, 60_000);


test("a module publish never deadlocks with a run ending on its routine's task, nor with the routine's delivery", async () => {
  h = await world({ local: root({ kit, "kit-recipe": join(decl, "kit-recipe") }) });
  const x = h;
  const recipe = mod(x, "kit-recipe");
  const digest = recipe.manifest.routines?.["kit-digest"] ?? fail("no kit-digest routine");
  const as = (description: string) => ({ ...recipe, manifest: { ...recipe.manifest, routines: { "kit-digest": { ...digest, description, event: { connection: "kit", resource: "*" as const } } } } });
  expect(await x.host.publish(as("First."))).toEqual({ ok: true });
  const [s] = await x.q("select id, agent_id from core.schedules where key = 'kit-recipe.kit-digest'");
  const file = async (n: number, by: Record<string, unknown>) =>
    TaskId.parse(
      (await x.q(
        `insert into core.tasks (workspace_id, number, title, body, assignee_agent_id, created_by, created_authority, status) values ($1, $2, 'Kit digest', 'First.', $3, $4::jsonb, 'owner', 'open') returning id`,
        [x.ws, n, s?.agent_id, JSON.stringify({ kind: "schedule", schedule: s?.id, ...by })],
      ))[0]?.id,
    );
  const filed = await file(901, {});
  const standing = await file(902, { standing: true });
  await x.q("update core.subscriptions set task_id = $1 where routine = 'kit-recipe.kit-digest'", [standing]);
  // Another transaction holds something of the routine's, then takes the event head while the publish waits for it.
  const beside = async (text: string, hold: (tx: Tx) => Promise<unknown>, then?: (tx: Tx) => Promise<unknown>) => {
    const other = await x.db.owner.pool.connect();
    try {
      await other.query("begin");
      const pid = z.number().parse((await other.query("select pg_backend_pid() as pid")).rows[0]?.pid);
      await hold(other);
      // Settled at once, so a deadlock here is this test's failure, not an unhandled rejection.
      const published = x.host.publish(as(text)).catch((err: unknown) => ({ failed: String(err) }));
      await until("the publish waits", async () => (await x.db.owner.pool.query("select 1 from pg_locks where not granted and $1 = any(pg_blocking_pids(pid))", [pid])).rows.length > 0, 20_000);
      await then?.(other);
      await other.query("select 1 from events.heads where workspace_id = $1 for update", [x.ws]);
      await other.query("commit");
      expect(await published).toEqual({ ok: true });
    } finally {
      await other.query("rollback").catch(() => undefined);
      other.release();
    }
    expect((await x.q("select body from core.tasks where id = $1", [standing]))[0]?.body).toContain(text);
  };
  await beside("Second.", (tx) => tx.query("select 1 from core.tasks where id = $1 for no key update", [filed]));
  await beside(
    "Third.",
    // The kernel's own delivery of the last publish's event may hold the routine for a moment.
    (tx) => until("the routine is free", () => tryLockRoutine(tx, x.ws, "kit-recipe", "kit-recipe.kit-digest"), 20_000),
    (tx) => tx.query("select 1 from core.subscriptions where routine = 'kit-recipe.kit-digest' for update"),
  );
}, 60_000);


// Third-party module code runs only in the Linux sandbox.
linuxTest("a third-party agent is seeded as an official one is, coding tools and peer writes included, and a saved grant survives a reload", async () => {
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) });
  // The core's own coding tools, as a kernel with computers installs them.
  const ws = h.ws;
  await h.db.owner.tx((t) => installCodeTools(t, ws));
  const m = mod(h, "kit");
  const kitBot = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
  const wide = { ...m, manifest: { ...m.manifest, agents: { "kit-bot": { ...kitBot, connections: { kit: "write" as const, peer: "write" as const, code: ["code_session", "publish"] } } } } };
  const all = ["code.code_session", "code.publish", "kit.kit_list", "kit.kit_note", "kit.kit_points", "peer.peer_points", "peer.peer_read", "peer.peer_write"];
  expect(await h.host.publish(wide)).toEqual({ ok: true });
  expect(await grantsOf(h, "kit-bot")).toEqual(all);
  expect(await h.host.publish({ ...wide, tier: "third-party" })).toEqual({ ok: true });
  expect(await grantsOf(h, "kit-bot")).toEqual(all);
  // The owner's saved grant, a write included, stays through a reload of the third-party revision.
  const bot = await agentId(h, "kit-bot");
  await ownerSave(h, { kind: "grant", agent: bot, connection: "peer" }, ["peer_read", "peer_write"]);
  expect(await h.host.publish({ ...wide, tier: "third-party" })).toEqual({ ok: true });
  expect(await grantsOf(h, "kit-bot")).toEqual(all.filter((t) => t !== "peer.peer_points"));
}, 60_000);

linuxTest("a third-party routine may run as another module's agent", async () => {
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) });
  const m = mod(h, "kit");
  const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
  expect(await h.host.publish({ ...m, tier: "third-party", manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, agent: "peer-bot" } } } })).toEqual({ ok: true });
  expect((await h.q("select a.key from core.schedules s join core.agents a on a.id = s.agent_id where s.key = 'kit.kit-daily'"))[0]?.key).toBe("peer-bot");
}, 60_000);

// A third-party consumer publishes before its provider when the provider's agent reports to the consumer's (a cycle the
// optional `peer?` cannot order the right way). Its `calls.as` agent still keeps the read the provider's manifest adds.
test("a calls.as agent keeps a read from a manifest whose owner publishes later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-later-"));
  const write = (name: string, yaml: string, files: Record<string, string> = {}) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), yaml);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, dirname(path)), { recursive: true });
      writeFileSync(join(dir, name, path), text);
    }
  };
  const head = (name: string) => ["protocol: 2", "version: 1.0.0", "core: ^3.0.0", `name: ${name}`, `title: ${name}`, `description: ${name} test module.`, ""].join("\n");
  write("consumer", head("consumer") + [
    "agents:",
    "  consumer-bot:",
    "    name: Consumer",
    "    connections:",
    '      "peer?": read',
    "calls: { as: consumer-bot, tools: { peer: [peer_read] } }",
    "",
  ].join("\n"), { "agents/consumer-bot/AGENTS.md": "# Consumer\n\nReads the peer once it loads.\n" });
  write("provider", head("provider") + [
    "connections:",
    "  peer:",
    "    transport: { kind: mcp, url: https://peer.invalid/mcp, auth: { kind: none } }",
    "    tools: { read: [peer_read], write: [], destructive: [] }",
    "agents:",
    "  provider-bot:",
    "    name: Provider",
    "    reports_to: consumer-bot",
    "",
  ].join("\n"), { "agents/provider-bot/AGENTS.md": "# Provider\n\nProvides the peer read.\n" });
  h = await world({ thirdParty: [join(dir, "consumer"), join(dir, "provider")] });
  expect(Object.fromEntries(h.host.registry.refused)).toEqual({});
  expect(await grantsOf(h, "consumer-bot")).toEqual(["peer.peer_read"]);
}, 60_000);


test("every agent searches and reads the web unless its declaration turns it off", async () => {
  const pair = mkdtempSync(join(tmpdir(), "ahq-web-"));
  writeFileSync(
    join(pair, "manifest.yaml"),
    ["protocol: 2", "version: 1.0.0", "core: ^3.0.0", "name: pair", "title: Pair", "description: One agent with the web, one without.", "agents:", "  open-bot: { name: Open }", "  closed-bot: { name: Closed, web_search: disabled }", ""].join("\n"),
  );
  for (const a of ["open-bot", "closed-bot"]) {
    mkdirSync(join(pair, "agents", a), { recursive: true });
    writeFileSync(join(pair, "agents", a, "AGENTS.md"), "You test the web grant.\n");
  }
  h = await world({ official: root({ "model-tools": join(import.meta.dir, "../../modules/model-tools"), pair }) });
  expect(await grantsOf(h, "open-bot")).toEqual(["web.fetch", "web.search"]);
  expect(await grantsOf(h, "closed-bot")).toEqual([]);
  // The web prompt reaches the agents that hold the tools.
  expect((await h.q("select applies from core.module_prompts where module = 'model-tools' and id = 'web'"))[0]?.applies).toEqual({ when: { tools_any: ["web.search", "web.fetch"] } });
}, 60_000);

test("a subscribes block that stops parsing refuses its module loudly, as any manifest error does", async () => {
  const dir = root({ kit });
  const file = join(dir, "kit", "manifest.yaml");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, `${original}subscribes:\n  kit: { handler: on_note, filter: { resource: "*", kind: [note] } }\n  core: { handler: on_task, filter: { resource: "*", kind: [task.done] } }\n`);
  h = await world({ local: dir });
  const x = h;
  const rows = () => x.q("select id, handler, filter, position from core.subscriptions where module = 'kit' order by handler");
  await x.q("update core.subscriptions set position = 42 where module = 'kit'");
  const before = await rows();
  expect(before.map((r) => [r.handler, r.filter])).toEqual([
    ["on_note", { connection: "kit", resource: "*", kind: ["note"] }],
    ["on_task", { connection: "core", resource: "*", kind: ["task.done"] }],
  ]);
  // The next start reads a block with an entry that no longer parses (a filter value of the wrong type): the manifest is
  // refused with its reason.
  writeFileSync(file, `${original}subscribes:\n  kit: { handler: on_note, filter: { resource: 5 } }\n  core: { handler: on_task, filter: { resource: "*", kind: [task.created] } }\n`);
  const second = await x.restart();
  try {
    const [m] = await x.q("select state, why from core.modules where name = 'kit'");
    expect(m?.state).toBe("refused");
    expect(String(m?.why)).toContain("subscribes.kit.filter.resource");
  } finally {
    await second.close();
  }
}, 60_000);

test("a label its recorded owner drops is free for the module that claims it in the same load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-labels-"));
  for (const name of ["aboard", "zintake"]) mkdirSync(join(dir, name), { recursive: true });
  const manifest = (name: string, label: string | null) =>
    [
      "protocol: 2",
      "version: 1.0.0",
      "core: ^3.0.0",
      `name: ${name}`,
      `title: ${name}`,
      "description: A module that declares one label.",
      ...(label ? ["labels:", `  - { name: ${label}, color: "#${name === "aboard" ? "111111" : "222222"}" }`] : []),
      "",
    ].join("\n");
  writeFileSync(join(dir, "aboard", "manifest.yaml"), manifest("aboard", null));
  writeFileSync(join(dir, "zintake", "manifest.yaml"), manifest("zintake", "shared"));
  h = await world({ local: dir });
  const x = h;
  expect(await x.q("select name, module, color from core.module_labels where name = 'shared'")).toEqual([{ name: "shared", module: "zintake", color: "#222222" }]);
  // The next load moves it: zintake drops the label and aboard, which publishes first, claims it.
  writeFileSync(join(dir, "aboard", "manifest.yaml"), manifest("aboard", "shared"));
  writeFileSync(join(dir, "zintake", "manifest.yaml"), manifest("zintake", null));
  const second = await x.restart();
  try {
    const host = second.modules;
    if (!host) throw new Error("the module host did not start");
    expect(host.registry.refused.get("aboard")).toBeUndefined();
    expect(host.registry.modules.has("aboard")).toBe(true);
    expect(host.registry.modules.has("zintake")).toBe(true);
    expect(await x.q("select name, module, color from core.module_labels where name = 'shared'")).toEqual([{ name: "shared", module: "aboard", color: "#111111" }]);
  } finally {
    await second.close();
  }
  // An owner that is in this load and still declares the label keeps it: the later publisher is refused.
  writeFileSync(join(dir, "zintake", "manifest.yaml"), manifest("zintake", "shared"));
  const third = await x.restart();
  try {
    const host = third.modules;
    if (!host) throw new Error("the module host did not start");
    expect(host.registry.modules.has("aboard")).toBe(true);
    expect(host.registry.refused.get("zintake")).toBe("label shared belongs to module aboard");
    expect(await x.q("select name, module, color from core.module_labels where name = 'shared'")).toEqual([{ name: "shared", module: "aboard", color: "#111111" }]);
  } finally {
    await third.close();
  }
}, 90_000);

test("a routine's event block is its agent's subscription (a bare resource is a one-item list), bound to its schedule and retracted with the routine", async () => {
  const dir = root({ kit });
  const file = join(dir, "kit", "manifest.yaml");
  // The same block twice: one names its resource bare, the other is a wildcard.
  const events = `  kit-events:\n    title: Kit notes arrived\n    agent: kit-bot\n    description: Read the new notes.\n    event: { connection: kit, resource: "*", kind: note }\n  kit-events-bare:\n    title: Kit note r1 arrived\n    agent: kit-bot\n    description: Read the new notes.\n    event: { connection: kit, resource: r1, kind: note }\nprompts:\n`;
  writeFileSync(file, readFileSync(file, "utf8").replace("prompts:\n", events));
  h = await world({ local: dir });
  const x = h;
  const [bare] = await x.q("select filter from core.subscriptions where routine = 'kit.kit-events-bare'");
  expect(bare?.filter).toEqual({ connection: "kit", resource: ["r1"], kind: ["note"] });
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

test("a routine's standing task takes a changed template unless it was hand-edited", async () => {
  const dir = root({ kit });
  const file = join(dir, "kit", "manifest.yaml");
  const events = `  kit-events:\n    title: Kit notes arrived\n    agent: kit-bot\n    description: Read the new notes.\n    event: { connection: kit, resource: "*", kind: note }\nprompts:\n`;
  writeFileSync(file, readFileSync(file, "utf8").replace("prompts:\n", events));
  h = await world({ local: dir });
  const x = h;
  const bot = await agentId(x, "kit-bot");
  const seen: string[] = [];
  x.bodies.set(bot, async (a) => {
    seen.push(String((await x.q("select body from core.tasks where id = $1", [a.task]))[0]?.body));
    return {};
  });
  const post = (id: string) => x.tx((w) => append(w.tx, w.ws, { source: "kit", sourceId: id, kind: "note", actor: { kind: "connector", connection: "kit", externalId: "u1", attestedOwner: false }, body: { id, kind: "note", resource: "r1", connection: "kit" } }));
  await post("n1");
  await x.core.pass();
  const task = TaskId.parse(await until("the standing task", async () => (await x.q("select task_id from core.subscriptions where routine = 'kit.kit-events'"))[0]?.task_id ?? undefined));
  await x.settled(task);
  expect(seen).toEqual(["Read the new notes."]);
  const m = mod(x, "kit");
  const ev = m.manifest.routines?.["kit-events"] ?? fail("no kit-events");
  const publish = async (title: string, description: string) =>
    expect(await x.host.publish({ ...m, manifest: { ...m.manifest, routines: { ...m.manifest.routines, "kit-events": { ...ev, title, description } } } })).toEqual({ ok: true });
  // The open task moves to the new title and body, and its next run reads them.
  await publish("Kit notes changed", "Read the changed notes.");
  expect((await x.q("select title, body from core.tasks where id = $1", [task]))[0]).toEqual({ title: "Kit notes changed", body: "Read the changed notes." });
  expect(await x.q("select 1 from events.log where task_id = $1 and kind = 'task.edited'", [task])).toHaveLength(1);
  await post("n2");
  await x.core.pass();
  await x.settled(task, 2);
  expect(seen).toEqual(["Read the new notes.", "Read the changed notes."]);
  // A hand-edited body is not overwritten by a later republish.
  await x.q("update core.tasks set body = 'Owner edited this.' where id = $1", [task]);
  await publish("Kit notes third", "Read the third notes.");
  expect((await x.q("select title, body from core.tasks where id = $1", [task]))[0]).toEqual({ title: "Kit notes changed", body: "Owner edited this." });
}, 60_000);


test("a paused or unconnected routine files nothing", async () => {
  h = await world({ local: root({ kit }) });
  const m = mod(h, "kit");
  const routine = m.manifest.routines?.["kit-daily"] ?? fail("no routine");
  expect(await h.host.publish({ ...m, manifest: { ...m.manifest, routines: { "kit-daily": { ...routine, status: "paused", schedules: [{ schedule: "0 * * * *" }] } } } })).toEqual({ ok: true });
  h.clock.offsetMs = await pastSlot(h, "kit.kit-daily");
  const before = (await h.q("select 1 from core.tasks")).length;
  await h.core.pass();
  expect(await h.q("select 1 from core.tasks")).toHaveLength(before);
}, 60_000);

test("a local module's agent_skills reach another module's agent and go when it stops listing them, and re-pinning it to a commit this install never placed changes them again", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ahq-repin-"));
  const repoDir = join(scratch, "instance");
  mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@x.test", "-c", "commit.gpgsign=false", ...args], { env: { PATH: process.env.PATH ?? "", HOME: scratch, GIT_CONFIG_NOSYSTEM: "1" } });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
    return p.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  const commit = (listed: boolean, note = "") => {
    const base = "modules/library";
    mkdirSync(join(repoDir, base, "skills/owner-taste"), { recursive: true });
    writeFileSync(join(repoDir, base, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: library\ntitle: Library\ndescription: The agents' own skills.\n${listed ? "agent_skills:\n  kit-bot: [library.owner-taste]\n" : ""}`);
    writeFileSync(join(repoDir, base, "skills/owner-taste/SKILL.md"), `---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.${note}\n`);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "library");
    return git("rev-parse", "HEAD");
  };
  const pins = join(scratch, "pins");
  const fetch = { cacheDir: join(scratch, "cache") };
  // False while the instance repository can't be reached or isn't known yet.
  let known = true;
  const pinAt = async (sha: string) => {
    // The digest the owner approved, from a fetch of its own: the host then has to fetch the commit itself.
    const got = await (h ?? fail("no world")).host.localDigest("library", sha, repoDir);
    if ("refused" in got) throw new Error(got.refused);
    rmSync(join(pins, "local"), { recursive: true, force: true });
    const cur = (await h?.core.settings.read(h.ws, [{ kind: "module", module: "library" }]))?.[0];
    await h?.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "module", module: "library" }, value: { on: true, source: { repo: "acme/instance", path: "modules/library", sha, digest: got.digest } }, base: cur?.rev ?? 0 }], "board");
    await h?.host.converge();
  };
  const skills = async () => (await (h ?? fail("no world")).q("select skills from core.agents where key = 'kit-bot'"))[0]?.skills;
  // The library starts from a folder of the install that lists a skill for kit's agent.
  const folder = join(scratch, "local");
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(folder, "library", rel)), { recursive: true });
    writeFileSync(join(folder, "library", rel), text);
  };
  const manifest = (listed: boolean) => `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: library\ntitle: Library\ndescription: The agents' own skills.\n${listed ? "agent_skills:\n  kit-bot: [library.owner-taste]\n" : ""}`;
  write("manifest.yaml", manifest(true));
  write("skills/owner-taste/SKILL.md", "---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.\n");
  h = await hostWorld({ dirs: { official: root({ kit }), local: folder }, pins: { root: pins, fetch, instance: (repo) => (known && repo === "acme/instance" ? { url: repoDir } : undefined) } });
  expect(await skills()).toEqual(["kit.kit-howto", "library.owner-taste"]);
  // Every later revision is a pin to a commit never placed here; the first drops the entry.
  await pinAt(commit(false));
  expect(await skills()).toEqual(["kit.kit-howto"]);
  await pinAt(commit(true));
  expect(await skills()).toEqual(["kit.kit-howto", "library.owner-taste"]);
  // The next commit drops the entry; kit never republishes.
  await pinAt(commit(false));
  expect(await skills()).toEqual(["kit.kit-howto"]);
  // A pin naming another repository is not fetched: the module keeps its running revision.
  const other = commit(true);
  const cur = (await h.core.settings.read(h.ws, [{ kind: "module", module: "library" }]))[0];
  const digest = (await h.q("select source from core.modules where name = 'library'"))[0]?.source?.digest;
  await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "module", module: "library" }, value: { on: true, source: { repo: "evil/other", path: "modules/library", sha: other, digest } }, base: cur?.rev ?? 0 }], "board");
  await h.host.converge();
  expect(await skills()).toEqual(["kit.kit-howto"]);
  // A pin whose repository can't be had yet is tried again by the next pass, with no new change to wake it.
  known = false;
  await pinAt(commit(true, " Later."));
  expect(await skills()).toEqual(["kit.kit-howto"]);
  expect((await h.host.converge()).retry).toBe(true);
  known = true;
  expect(await h.host.converge()).toEqual({ changed: ["library"], retry: false });
  expect(await skills()).toEqual(["kit.kit-howto", "library.owner-taste"]);
}, 120_000);

test("a module agent's internal flag is written from its declaration and cleared when the declaration drops it", async () => {
  const x = await world({ local: root({ kit, peer: join(decl, "peer") }) });
  try {
    const peer = mod(x, "peer");
    const bot = peer.manifest.agents?.["peer-bot"] ?? fail("no agent");
    const internal = async () => (await x.q("select internal from core.agents where key = 'peer-bot'"))[0]?.internal;
    expect(await x.host.publish({ ...peer, manifest: { ...peer.manifest, agents: { "peer-bot": { ...bot, internal: true } } } })).toEqual({ ok: true });
    expect(await internal()).toBe(true);
    expect(await x.host.publish({ ...peer, manifest: peer.manifest })).toEqual({ ok: true });
    expect(await internal()).toBe(false);
  } finally {
    await x.close();
  }
}, 60_000);

test("only a required need holds a routine or a recipe: an optional one is never waited on, its provider on or off", async () => {
  const x = await world({ local: root({ kit, peer: join(decl, "peer"), "kit-recipe": join(decl, "kit-recipe") }) });
  try {
    const peerModule = mod(x, "peer");
    const kitModule = mod(x, "kit");
    const recipe = mod(x, "kit-recipe");
    const routine = kitModule.manifest.routines?.["kit-daily"] ?? fail("no routine");
    const needs = async (key: string) => (await x.q("select needs from core.schedules where key = $1", [key]))[0]?.needs;
    expect(await x.host.publish({ ...kitModule, manifest: { ...kitModule.manifest, routines: { "kit-daily": { ...routine, needs: ["kit", "peer?"] } } } })).toEqual({ ok: true });
    expect(await x.host.publish({ ...recipe, manifest: { ...recipe.manifest, recipe: { ...uses(recipe.manifest), needs: ["kit", "peer?"] } } })).toEqual({ ok: true });
    expect(await needs("kit.kit-daily")).toEqual(["kit"]);
    expect(await needs("kit-recipe.kit-digest")).toEqual(["kit"]);
    // Peer drops its connection and publishes it again while the host runs: neither waits on it.
    expect(await x.host.publish({ ...peerModule, manifest: { ...peerModule.manifest, connections: {} } })).toEqual({ ok: true });
    expect(await needs("kit.kit-daily")).toEqual(["kit"]);
    expect(await x.host.publish(peerModule)).toEqual({ ok: true });
    expect(await needs("kit.kit-daily")).toEqual(["kit"]);
    expect(await needs("kit-recipe.kit-digest")).toEqual(["kit"]);
  } finally {
    await x.close();
  }
}, 60_000);

test("a saved grant list keeps its owner's decisions and still gets a tool the manifest adds later", async () => {
  h = await world({ local: root({ kit }) });
  const x = h;
  const bot = await agentId(x, "kit-bot");
  const subject: Subject = { kind: "grant", agent: bot, connection: "kit" };
  const m = mod(x, "kit");
  const decl = m.manifest.agents?.["kit-bot"] ?? fail("no agent");
  const declaring = (kitGrant: "write" | string[]) => ({ ...m, manifest: { ...m.manifest, agents: { "kit-bot": { ...decl, connections: { kit: kitGrant } } } } });
  // The manifest first gives two tools; the owner narrows them to one.
  expect(await x.host.publish(declaring(["kit_list", "kit_note"]))).toEqual({ ok: true });
  const before = await grantsOf(x, "kit-bot");
  expect(before).toEqual(["kit.kit_list", "kit.kit_note"]);
  await ownerSave(x, subject, ["kit_list"]);
  // Reloaded unchanged, the saved list stands.
  expect(await x.host.publish(declaring(["kit_list", "kit_note"]))).toEqual({ ok: true });
  expect(await grantsOf(x, "kit-bot")).toEqual(["kit.kit_list"]);
  // The manifest adds kit_points: new to the owner, so it comes; kit_note was left out on purpose and stays out.
  expect(await x.host.publish(declaring(["kit_list", "kit_note", "kit_points"]))).toEqual({ ok: true });
  expect(await grantsOf(x, "kit-bot")).toEqual(["kit.kit_list", "kit.kit_points"]);
}, 60_000);

/** A kit copy with the internal engine agent's handbook, for a calls move from kit-bot to kit-engine. */
function kitWithEngine(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-kit-engine-"));
  cpSync(kit, dir, { recursive: true });
  mkdirSync(join(dir, "agents", "kit-engine"), { recursive: true });
  writeFileSync(join(dir, "agents", "kit-engine", "AGENTS.md"), "The kit engine.\n");
  return dir;
}

test("moving a module's calls carries the owner's disable and grant restrictions to the new agent, once", async () => {
  h = await world({ local: root({ kit: kitWithEngine() }) });
  const x = h;
  const m = mod(x, "kit");
  const bot = m.manifest.agents?.["kit-bot"] ?? fail("no kit-bot");
  const old = {
    ...m,
    manifest: {
      ...m.manifest,
      calls: { as: "kit-bot", tools: { kit: ["kit_list", "kit_note"] } },
      agents: { "kit-bot": { ...bot, connections: { kit: ["kit_list", "kit_note", "kit_points"] } } },
    },
  };
  expect(await x.host.publish(old)).toEqual({ ok: true });
  const botId = await agentId(x, "kit-bot");
  await ownerSave(x, { kind: "agent", agent: botId, field: "enabled" }, false);
  await ownerSave(x, { kind: "grant", agent: botId, connection: "kit" }, ["kit_list"]);
  const next = {
    ...m,
    manifest: {
      ...m.manifest,
      calls: { as: "kit-engine", migrate_from: "kit-bot", tools: { kit: ["kit_list", "kit_note"] } },
      agents: {
        "kit-bot": { ...bot, connections: { kit: ["kit_list"] } },
        "kit-engine": { name: "Kit engine", internal: true, connections: { kit: ["kit_list", "kit_note"] } },
      },
    },
  };
  expect(await x.host.publish(next)).toEqual({ ok: true });
  expect((await x.q("select enabled from core.agents where key = 'kit-engine'"))[0]?.enabled).toBe(false);
  expect(await grantsOf(x, "kit-engine")).toEqual(["kit.kit_list"]);
  expect(await grantsOf(x, "kit-bot")).toEqual(["kit.kit_list"]);
  // The migration runs once: later owner choices on the new agent stand through another publish.
  const engineId = await agentId(x, "kit-engine");
  await ownerSave(x, { kind: "agent", agent: engineId, field: "enabled" }, true);
  await ownerSave(x, { kind: "grant", agent: engineId, connection: "kit" }, ["kit_list", "kit_note"]);
  expect(await x.host.publish(next)).toEqual({ ok: true });
  expect((await x.q("select enabled from core.agents where key = 'kit-engine'"))[0]?.enabled).toBe(true);
  expect(await grantsOf(x, "kit-engine")).toEqual(["kit.kit_list", "kit.kit_note"]);
}, 60_000);

test("moving calls off an agent revokes its old engine tools even from a saved grant list, keeping other choices", async () => {
  h = await world({ local: root({ kit: kitWithEngine() }) });
  const x = h;
  const m = mod(x, "kit");
  const bot = m.manifest.agents?.["kit-bot"] ?? fail("no kit-bot");
  const old = {
    ...m,
    manifest: {
      ...m.manifest,
      calls: { as: "kit-bot", tools: { kit: ["kit_list", "kit_note"] } },
      agents: { "kit-bot": { ...bot, connections: { kit: ["kit_list", "kit_note", "kit_points"] } } },
    },
  };
  expect(await x.host.publish(old)).toEqual({ ok: true });
  await ownerSave(x, { kind: "grant", agent: await agentId(x, "kit-bot"), connection: "kit" }, ["kit_list", "kit_note", "kit_points"]);
  const next = {
    ...m,
    manifest: {
      ...m.manifest,
      calls: { as: "kit-engine", migrate_from: "kit-bot", tools: { kit: ["kit_list", "kit_note"] } },
      agents: {
        "kit-bot": { ...bot, connections: { kit: ["kit_list"] } },
        "kit-engine": { name: "Kit engine", internal: true, connections: { kit: ["kit_list", "kit_note"] } },
      },
    },
  };
  expect(await x.host.publish(next)).toEqual({ ok: true });
  expect(await grantsOf(x, "kit-bot")).toEqual(["kit.kit_list", "kit.kit_points"]);
  expect(await grantsOf(x, "kit-engine")).toEqual(["kit.kit_list", "kit.kit_note"]);
}, 60_000);

test("a tool a revision stops declaring takes its grants with it, a saved one included, and the owner's other choices stand", async () => {
  h = await world({ local: root({ kit }) });
  const x = h;
  const bot = await agentId(x, "kit-bot");
  const subject: Subject = { kind: "grant", agent: bot, connection: "kit" };
  const m = mod(x, "kit");
  const kitConn = m.manifest.connections?.["kit"] ?? fail("no kit connection");
  // The owner keeps the note tool and drops one read.
  await ownerSave(x, subject, ["kit_list", "kit_note"]);
  const rev = (await x.core.settings.read(x.ws, [subject]))[0]?.rev ?? 0;
  const { kit_note: _gone, ...sends } = kitConn.sends;
  const dropped = { ...m, manifest: { ...m.manifest, connections: { kit: { ...kitConn, tools: { ...kitConn.tools, write: [] }, sends } } } };
  expect(await x.host.publish(dropped)).toEqual({ ok: true });
  expect(await grantsOf(x, "kit-bot")).toEqual(["kit.kit_list"]);
  // The subject moved, so a save made against the list before the retirement is refused as changed.
  expect((await x.core.settings.read(x.ws, [subject]))[0]?.rev ?? 0).toBeGreaterThan(rev);
  // The tool coming back starts ungranted for the owner's saved list.
  expect(await x.host.publish(m)).toEqual({ ok: true });
  expect(await grantsOf(x, "kit-bot")).toEqual(["kit.kit_list"]);
}, 60_000);

test("two modules claiming one name get the same winner at boot and turned on live: the more trusted tier, whatever the publish order", async () => {
  // Each pair is an official module and a local one that claim the same name; the official one requires the other, so the
  // local module publishes first.
  const kinds: Record<string, string[]> = {
    conn: ["connections:", "  clash_conn:", "    transport: { kind: worker }", "    tools: { read: [clash_read], write: [], destructive: [] }"],
    agent: ["agents:", "  clash-agent:", "    name: Clash"],
    setting: ["settings:", "  clash_setting:", "    title: Clash", "    default: 1"],
    label: ["labels:", '  - { name: clash, color: "#111111" }'],
  };
  const official = mkdtempSync(join(tmpdir(), "ahq-clash-official-"));
  const local = mkdtempSync(join(tmpdir(), "ahq-clash-local-"));
  const put = (dir: string, name: string, lines: string[], requires?: string) => {
    mkdirSync(join(dir, name, "agents", "clash-agent"), { recursive: true });
    writeFileSync(join(dir, name, "agents", "clash-agent", "AGENTS.md"), "# Clash\n");
    writeFileSync(join(dir, name, "manifest.yaml"), ["protocol: 2", "version: 1.0.0", "core: ^3.0.0", `name: ${name}`, `title: ${name}`, "description: A module that claims a name another module claims.", ...(requires ? [`requires: [${requires}]`] : []), ...lines, ""].join("\n"));
  };
  for (const [kind, lines] of Object.entries(kinds)) {
    put(local, `a-${kind}`, lines);
    put(official, `z-${kind}`, lines, `a-${kind}`);
  }
  // A winner refused for another reason (the core's own connection name) frees the name it won.
  put(local, "a-doomed", ["labels:", '  - { name: doomed, color: "#111111" }']);
  put(official, "z-doomed", ["labels:", '  - { name: doomed, color: "#222222" }', "connections:", "  core:", "    transport: { kind: worker }", "    tools: { read: [doom_read], write: [], destructive: [] }"]);
  const winners = (x: HostWorld) => Object.fromEntries(Object.keys(kinds).map((k) => [k, x.host.registry.modules.has(`z-${k}`) && !x.host.registry.modules.has(`a-${k}`) ? "official" : x.host.registry.modules.has(`a-${k}`) && !x.host.registry.modules.has(`z-${k}`) ? "local" : "both"]));
  const all = { conn: "official", agent: "official", setting: "official", label: "official" };
  h = await world({ official, local });
  expect(winners(h)).toEqual(all);
  const doomed = (x: HostWorld) => [x.host.registry.modules.has("a-doomed"), x.host.registry.refused.get("z-doomed")];
  expect(doomed(h)).toEqual([true, "connection core is the core's own"]);
  // Turned off, then on again in one pass: the same winners.
  const names = [...Object.keys(kinds), "doomed"].flatMap((k) => [`a-${k}`, `z-${k}`]);
  // Each turn is one settings revision, so one pass sees every claimant.
  const turn = async (x: HostWorld, on: boolean) => {
    const subjects = names.map((module) => ({ kind: "module" as const, module }));
    const cur = await x.core.settings.read(x.ws, subjects);
    const r = await x.core.settings.ownerSave(x.ws, x.ownerId, subjects.map((subject, i) => ({ subject, value: { on }, base: cur[i]?.rev ?? 0 })), "board");
    if ("kind" in r) throw new Error(r.why);
    await x.host.converge();
  };
  await turn(h, false);
  expect(names.filter((n) => h?.host.registry.modules.has(n))).toEqual([]);
  // `requires` here only orders the publishes: a refused module would hold back the one that requires it.
  await h.q("update core.modules set state = 'loaded', why = null where name like 'a-%'");
  await turn(h, true);
  expect(winners(h)).toEqual(all);
  expect(doomed(h)).toEqual([true, "connection core is the core's own"]);
}, 120_000);

test("a module whose webhook path another module holds is refused; the load and the boot go on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-hooks-"));
  const src = join(fixtures, "sources", "pusher");
  const manifest = (name: string, path: string) =>
    readFileSync(join(src, "manifest.yaml"), "utf8")
      .replace("name: pusher", `name: ${name}`)
      .replace("pusher:\n    transport", `${name}:\n    transport`)
      .replace("pushed: { connection: pusher }", `${name}_src: { connection: ${name}, webhook: { path: ${path}, verify: { scheme: hmac-sha256, header: x-sig, secret: s } } }`);
  for (const name of ["aaa", "bbb"]) {
    cpSync(src, join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), manifest(name, "/shared/hook"));
  }
  h = await world({ local: dir });
  const host = h.host;
  expect(host.registry.modules.has("aaa")).toBe(true);
  expect(host.registry.refused.get("bbb")).toBe("webhook /shared/hook belongs to module aaa: give the webhook another path");
}, 60_000);

// A prompt reaches other modules' agents only when its selector picks agents out: non-empty `tools` or `tools_any`, or a
// `key`, `module` or `settler` field. Anything else is narrowed at load to the module's own agents, for every tier, never refused.
test("a prompt that selects no agent reaches only its own module's agents; one that selects stays as written", async () => {
  h = await world({ local: root({ kit, peer: join(decl, "peer") }) });
  const m = mod(h, "kit");
  type When = NonNullable<NonNullable<typeof m.manifest.prompts>[number]["when"]>;
  const narrowed: [string, { when?: When; unless?: When }, When][] = [
    ["none", {}, { fields: { module: "kit" } }],
    ["empty", { when: {} }, { fields: { module: "kit" } }],
    ["profile", { when: { fields: { profile: "crew" } } }, { fields: { profile: "crew", module: "kit" } }],
    ["no-tools", { when: { tools: [] } }, { tools: [], fields: { module: "kit" } }],
    ["no-modules", { when: { modules: [] } }, { modules: [], fields: { module: "kit" } }],
    ["modules", { when: { modules: ["tasks"] } }, { modules: ["tasks"], fields: { module: "kit" } }],
    ["enabled", { when: { fields: { enabled: true } } }, { fields: { enabled: true, module: "kit" } }],
    ["model", { when: { fields: { model: "x" } } }, { fields: { model: "x", module: "kit" } }],
    ["unless-only", { unless: { fields: { key: "kit-bot" } } }, { fields: { module: "kit" } }],
  ];
  const kept: [string, When][] = [
    ["any-tool", { tools_any: ["kit.kit_list"] }],
    ["tool", { tools: ["kit.kit_list"] }],
    ["key", { fields: { key: "peer-bot" } }],
    ["settler", { fields: { settler: true } }],
    ["module-and-tool", { modules: ["peer"], tools: ["kit.kit_list"] }],
  ];
  const prompts = [...narrowed.map(([id, sel]) => ({ id, text: "Be brief.", ...sel })), ...kept.map(([id, when]) => ({ id, text: "Be brief.", when }))];
  for (const tier of ["local", "third-party"] as const) {
    // Third-party module code runs only in the Linux sandbox; the declarations are the same for every tier.
    if (tier === "third-party" && process.platform !== "linux") continue;
    expect(await h.host.publish({ ...m, tier, manifest: { ...m.manifest, prompts } })).toEqual({ ok: true });
    const stored = new Map((await h.q("select id, applies from core.module_prompts where module = 'kit'")).map((r) => [String(r.id), r.applies]));
    for (const [id, sel, when] of narrowed) expect([id, stored.get(id)]).toEqual([id, { when, ...(sel.unless ? { unless: sel.unless } : {}) }]);
    for (const [id, when] of kept) expect([id, stored.get(id)]).toEqual([id, { when }]);
  }
}, 60_000);

test("the shipped modules hold no prompt that selects no agent (text every agent needs lives in core/prompts/rules.md)", () => {
  const modules = join(import.meta.dir, "../../modules");
  const selectorless: string[] = [];
  for (const name of readdirSync(modules)) {
    const file = join(modules, name, "manifest.yaml");
    if (!existsSync(file)) continue;
    const y: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
    const prompts = typeof y === "object" && y !== null && "prompts" in y && Array.isArray(y.prompts) ? y.prompts : [];
    for (const p of prompts) {
      const w = (p?.when ?? {}) as { tools?: unknown[]; tools_any?: unknown[]; fields?: Record<string, unknown> };
      const selects = Boolean(w.tools?.length) || Boolean(w.tools_any?.length) || Object.keys(w.fields ?? {}).some((f) => ["key", "module", "settler"].includes(f));
      if (!selects) selectorless.push(`${name}.${String(p?.id)}`);
    }
  }
  expect(selectorless).toEqual([]);
  expect(readFileSync(join(import.meta.dir, "../../prompts/rules.md"), "utf8")).toContain("attorney-client privileged");
});

// The install preview is the publish itself, rolled back: what it shows is what the real publish grants.
test("effective access equals the grants the real install writes, and the preview changes nothing", async () => {
  h = await world({ local: root({ peer: optionalPeer() }) });
  // A candidate whose agent holds one tool by list, gets a companion with it, and gains a peer's default grant.
  const cand = mkdtempSync(join(tmpdir(), "ahq-cand-"));
  cpSync(kit, join(cand, "kit"), { recursive: true });
  const file = join(cand, "kit", "manifest.yaml");
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .replace('tools: { read: [kit_list, kit_points], write: [kit_note], destructive: [] }', "tools: { read: [kit_list, kit_points], write: [kit_note], destructive: [], companions: { kit_note: [kit_points] } }")
      .replace('      "kit": write', "      \"kit\": [kit_list, kit_note]\n      \"peer\": read")
      .concat("default_grants:\n  - { id: peer-writes, tools: [peer.peer_write], when: { fields: { key: kit-bot } } }\n"),
  );
  const snapshot = async () => ({
    grants: await h!.q("select agent_id, connection, tool from core.grants order by 1, 2, 3"),
    agents: await h!.q("select key, module from core.agents order by 1"),
    connections: await h!.q("select name, status, problem from core.connections order by 1"),
    head: await h!.q("select position from events.heads"),
    notices: await h!.q("select count(*)::int as n from events.log where kind = 'notice.owner'"),
  });
  const before = await snapshot();
  const got = await h.host.consent(join(cand, "kit"), "local");
  if (!("access" in got)) throw new Error(JSON.stringify(got));
  expect(await snapshot()).toEqual(before);
  const shown = got.access.agents.find((a) => a.agent === "kit-bot") ?? fail(`kit-bot not shown: ${JSON.stringify(got.access)}`);
  expect(shown.before).toEqual([]);
  expect(shown.after.map((t) => `${t.tool}:${t.access}`)).toEqual(["kit.kit_list:read", "kit.kit_note:write", "kit.kit_points:read", "peer.peer_points:read", "peer.peer_read:read", "peer.peer_write:write"]);
  expect(got.consent.lines.map((l) => l.text)).toContain("Kit can read and change peer (writes with peer_write)");
  // The real install (a load that finds the candidate) grants exactly that.
  await h.close();
  h = await world({ local: root({ peer: optionalPeer(), kit: join(cand, "kit") }) });
  expect(await grantsOf(h, "kit-bot")).toEqual(shown.after.map((t) => t.tool));

  // An owner's saved choice keeps a proposed tool off, and the preview of a revision names it.
  const bot = await agentId(h, "kit-bot");
  await ownerSave(h, { kind: "grant", agent: bot, connection: "peer" }, ["peer_points", "peer_read"]);
  const again = await h.host.consent(join(cand, "kit"), "local");
  if (!("access" in again)) throw new Error(JSON.stringify(again));
  const kb = again.access.agents.find((a) => a.agent === "kit-bot") ?? fail("kit-bot not shown");
  expect(kb.after.map((t) => t.tool)).not.toContain("peer.peer_write");
  expect(kb.proposed).toContain("peer.peer_write");
  expect(again.consent.lines.map((l) => l.text)).toContain("Kit asks for peer: peer_write; your saved choice keeps it off");
}, 90_000);

test("a preview that can't have the declarations lock answers busy within about two seconds", async () => {
  h = await world({ local: root({ kit }) });
  const x = h;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let locked = () => {};
  const isLocked = new Promise<void>((r) => (locked = r));
  const holder = x.core.store.tx(async (tx) => {
    await lockDeclarations(tx, x.ws);
    locked();
    await held;
  });
  await isLocked;
  const t0 = Date.now();
  const got = await x.host.consent(mod(x, "kit").dir, "local");
  const took = Date.now() - t0;
  release();
  await holder;
  expect(got).toMatchObject({ busy: expect.any(String) });
  expect(took).toBeLessThan(4_000);
}, 30_000);

test("consent lines name the destructive tools that skip review", () => {
  const man = { protocol: 2 as const, version: "1.0.0", core: "^3.0.0", name: "x", title: "X", description: "d" };
  const parsed = parseManifest({ ...man, connections: { x: { transport: { kind: "http", base: "https://x.test", auth: { kind: "none" } }, tools: { read: [], write: [], destructive: ["wipe", "purge"], review: { wipe: "none" }, gated: ["purge"] }, sends: { wipe: { none: "test wipes carry no words" }, purge: { none: "test purges carry no words", recheck: true } } } } }, "third-party");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  expect(consentOf(parsed.manifest).lines.map((l) => l.text)).toContain("Changes x without review: wipe, purge");
});
