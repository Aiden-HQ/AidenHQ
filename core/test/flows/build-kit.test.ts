import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentId } from "../../src/kinds/index.ts";
import { kitFiles, netPolicy, type KitKind } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// Every build kit, served under a new name and written unchanged as a local module, loads and runs its own step.
// (`app` waits for the apps platform port and `service` for its published test image; the proposal path for
// phase 6's code.propose_module.)

const worlds: HostWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});
const hub = join(import.meta.dir, "../../modules/library-hub");
const fail = (why: string): never => {
  throw new Error(why);
};

// The kit as the builder gets it, written into a fresh local root under its new name.
function local(kind: KitKind, name: string): string {
  const k = kitFiles(hub, kind, name);
  if ("refused" in k) return fail(k.refused);
  const root = mkdtempSync(join(tmpdir(), "ahq-kit-"));
  for (const f of k.files) {
    mkdirSync(dirname(join(root, name, f.path)), { recursive: true });
    writeFileSync(join(root, name, f.path), f.text);
  }
  return root;
}
// The agents a recipe runs as, standing in for chief-of-staff.
function chief(): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-chief-"));
  const dir = join(root, "chief-of-staff");
  for (const key of ["chief-of-staff", "assistant"]) {
    mkdirSync(join(dir, "agents", key), { recursive: true });
    writeFileSync(join(dir, "agents", key, "AGENTS.md"), `${key}, a stand-in.\n`);
  }
  writeFileSync(join(dir, "manifest.yaml"), "protocol: 2\nname: chief-of-staff\ntitle: Chief of staff\ndescription: Stand-in.\nagents:\n  chief-of-staff: { name: Aiden }\n  assistant: { name: Researcher }\n");
  return root;
}

async function start(kind: KitKind, name: string, o: Partial<Parameters<typeof hostWorld>[0]> = {}) {
  const w = await hostWorld({ livenessMs: 20_000, dirs: { official: chief(), local: local(kind, name) }, ...o });
  worlds.push(w);
  if (!w.host.registry.modules.has(name)) fail(`${name} did not load: ${JSON.stringify([...w.host.registry.refused])}`);
  expect(w.host.registry.modules.get(name)?.tier).toBe("local");
  return w;
}
const agentOf = async (w: HostWorld, key: string): Promise<AgentId> => (await w.q("select id from core.agents where key = $1", [key]))[0]?.id ?? fail(`no agent ${key}`);
async function call(w: HostWorld, agent: AgentId, c: { connection: string; tool: string; args: unknown }): Promise<ToolResult> {
  let result: ToolResult | undefined;
  w.bodies.set(agent, async (a) => ((result = await a.tool(c.tool, c)), {}));
  await w.task(agent);
  return until(`${c.connection}.${c.tool} to answer`, async () => result, 20_000);
}
// Past a schedule's first slot, so one pass files its run.
async function runRoutine(w: HostWorld, key: string) {
  const at = new Date(String((await w.q("select next_at from core.schedules where key = $1", [key]))[0]?.next_at ?? fail(`no schedule ${key}`))).getTime();
  w.clock.offsetMs = at + 60_000 - Date.now();
  await w.core.pass();
}

test("the feature kit makes a worker write", async () => {
  const w = await start("feature", "my-notes");
  const bot = await agentOf(w, "my-notes-bot");
  expect(await w.q("select skills from core.agents where key = 'my-notes-bot'")).toEqual([{ skills: ["my-notes.my-notes-howto"] }]);
  expect(await call(w, bot, { connection: "my-notes", tool: "kit_note", args: { text: "first" } })).toMatchObject({ kind: "ok" });
}, 60_000);

test("the agent kit runs its routine", async () => {
  const w = await start("agent", "summary");
  const bot = await agentOf(w, "summary-bot");
  let ran = 0;
  w.bodies.set(bot, async () => (ran++, { close: "done" }));
  await runRoutine(w, "summary.summary-daily");
  await until("the routine's run", async () => ran > 0 || undefined, 20_000);
}, 60_000);

test("the recipe kit runs held to its uses", async () => {
  const w = await start("recipe", "digest");
  const [s] = await w.q("select task_template from core.schedules where key = 'digest.digest-digest'");
  expect(s?.task_template.tools).toEqual(["core.notify", "core.task_list"]);
}, 60_000);

test("the connection kit lists and calls the vendor's tools", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" } }, { name: "create_note", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
  const w = await start("connection", "notes-vendor", { net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }), settings: { get: (_m, key) => (key === "notes-vendor-url" ? vendor.url : undefined) } });
  await w.host.refresh();
  expect((await w.q("select tool, access from core.tools where connection = 'notes-vendor' order by tool")).map((r) => [r.tool, r.access])).toEqual([["create_note", "write"], ["search", "read"]]);
  const agent = await w.agent("reader");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'notes-vendor', 'search')", [w.ws, agent]);
  expect(await call(w, agent, { connection: "notes-vendor", tool: "search", args: {} })).toMatchObject({ kind: "ok" });
  expect(vendor.calls.map((c) => c.name)).toEqual(["search"]);
}, 60_000);

test("a name YAML would read as a boolean or null is still a module's name", async () => {
  for (const name of ["true", "null"]) {
    const w = await start("recipe", name);
    expect(w.host.registry.modules.get(name)?.manifest.name).toBe(name);
  }
}, 60_000);
