import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { recordPolicy } from "../../src/policy/index.ts";
import type { Subject } from "../../src/settings/index.ts";
import { createTask } from "../../src/work/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { settingsWorld } from "../settings-fixture.ts";
import { until } from "../until.ts";

// `tools.owner_granted` (docs/design/work.md, "Tools the owner grants directly"): on the real module host, an official module whose
// tools run with no review and no hold in every autonomy mode, for an agent the owner granted them to directly, on the owner's
// own work, and for nothing else.

const manifest = (name: string, tools: string) => `protocol: 2
version: 1.0.0
core: ^3.0.0
name: ${name}
title: ${name}
description: A test module whose tools the owner grants directly.
worker: { entry: src/main.ts }
calls: { tools: { ${name}: [look] } }
connections:
  ${name}:
    transport: { kind: worker }
    tools: ${tools}
    sends:
      press: { none: "presses a button on the owner's own desk" }
      wipe: { none: "clears the owner's own desk" }
      note: { none: "writes a note nobody is sent" }
      restart: { none: "the owner's own page action" }
`;
const MAIN = `export default { tools: {
  desk: {
    look: async () => ({ saw: "a desk" }), press: async () => ({ pressed: true }), wipe: async () => ({ wiped: true }),
    note: async () => ({ noted: true }), restart: async () => ({ ok: true }),
    through: async (_args, ctx) => await ctx.tools.call("desk", "look", {}),
  },
} };
`;
const TOOLS = "{ read: [look, through], write: [press, note, restart], destructive: [wipe], owner_granted: [look, press, wipe], owner_only: [restart] }";

let h: HostWorld;
const reviewed: string[] = [];
beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-desk-"));
  const put = (tier: string, name: string, text: string, files: Record<string, string> = {}) => {
    for (const [f, body] of Object.entries({ "manifest.yaml": text, "src/main.ts": MAIN, ...files })) {
      mkdirSync(join(root, tier, name, f, ".."), { recursive: true });
      writeFileSync(join(root, tier, name, f), body);
    }
  };
  // Its own agent's `write` grant is a broad one: it never carries an owner-granted tool.
  put("official", "desk", `${manifest("desk", TOOLS)}agents:\n  clerk: { name: Clerk, connections: { desk: write } }\n`, { "agents/clerk/AGENTS.md": "Keep the desk.\n" });
  put("official", "greedy", `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: greedy\ntitle: Greedy\ndescription: Names an owner-granted tool in a grant.\nagents:\n  grabber: { name: Grabber, connections: { desk: [press] } }\n`, { "agents/grabber/AGENTS.md": "Grab.\n" });
  put("local", "copycat", manifest("copycat", TOOLS));
  h = await hostWorld({ dirs: { official: join(root, "official"), local: join(root, "local") }, review: async (r) => (reviewed.push(r.write.tool), { decision: "approve", reason: "fine" }) });
}, 90_000);
afterAll(async () => {
  await h?.close();
}, 30_000);
beforeEach(() => {
  reviewed.length = 0;
});

const save = async (subject: Subject, value: unknown) => {
  const base = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
  return h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base }], "board");
};
const grants = async (agent: AgentId) => (await h.q("select tool from core.grants where agent_id = $1 and connection = 'desk' order by tool", [agent])).map((r) => String(r.tool));
/** An agent the owner gave the desk's tools to on its page. */
async function granted(key: string, tools = ["look", "press", "through", "wipe"]) {
  const agent = await h.agent(key);
  expect(await save({ kind: "grant", agent, connection: "desk" }, tools)).toHaveProperty("revision");
  return agent;
}
/** The agent's one run makes these calls, on a task the owner filed unless `make` files it. */
async function run(agent: AgentId, tools: string[], make?: () => Promise<TaskId>) {
  let out: ToolResult[] | undefined;
  h.bodies.set(agent, async (a) => {
    const got: ToolResult[] = [];
    for (const tool of tools) got.push(await a.tool(tool, { connection: "desk", tool, args: {} }));
    out = got;
    return {};
  });
  const task = await (make ? make() : h.task(agent));
  const results = await until("the run's calls to answer", async () => out);
  return { task, results, codes: results.map((r) => (r.kind === "refused" ? r.code : r.kind)) };
}
const LIVE = ["look", "press", "wipe"];

for (const mode of ["off", "tier0", "full"] as const)
  test(`autonomy ${mode}: an owner-granted agent uses every such tool on owner work with no review and no card, and each write is recorded`, async () => {
    expect(await save({ kind: "setting", key: "autonomy" }, mode)).toHaveProperty("revision");
    try {
      const agent = await granted(`free-${mode}`);
      const r = await run(agent, LIVE);
      expect(r.codes).toEqual(["ok", "ok", "ok"]);
      expect(reviewed).toEqual([]);
      expect(await h.q("select 1 from core.decisions where task_id = $1", [r.task])).toEqual([]);
      expect((await h.q("select tool, state from core.writes where task_id = $1 order by tool", [r.task])).map((w) => [w.tool, w.state])).toEqual([["press", "delivered"], ["wipe", "delivered"]]);
    } finally {
      await save({ kind: "setting", key: "autonomy" }, "full");
    }
  }, 60_000);

test("work an outsider began never uses them: outside authority, background work, and what either hands on", async () => {
  const outside = await granted("outside");
  const stranger = () => h.tx((w) => createTask(w, { title: "t", body: "b", assignee: { agent: outside }, by: { kind: "system" }, authority: "external" }));
  expect((await run(outside, LIVE, stranger)).codes).toEqual(Array(3).fill("needs_owner_authority"));

  const background = await granted("background");
  const policy = await h.tx((w) => recordPolicy(w.tx, w.ws, { kind: "background", provenance: "filing", principal: { subject: { issuer: "slack:T1", id: "U9" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null }, agent: background, offer: null, uses: [], gate: "none", context: "conversation", conversation: "c:1", budget: { sender: "slack:T1:U9", conversation: null } }));
  const filed = () => h.tx((w) => createTask(w, { title: "t", body: "b", assignee: { agent: background }, by: { kind: "system" }, authority: "owner", provenance: { policy: policy.id, ask: null } }));
  const first = await run(background, LIVE, filed);
  // Owner authority alone is not enough: the stored policy says who caused it.
  expect(first.codes.every((c) => c !== "ok")).toBe(true);

  // A child that run files carries its policy, so an agent with the grant gains nothing from being handed the work.
  const child = await granted("child");
  const attempt = (await h.attempts(first.task))[0]?.id;
  const handed = () => h.tx((w) => createTask(w, { title: "t", body: "b", assignee: { agent: child }, parent: first.task, by: { kind: "agent", agent: background, attempt }, authority: "owner" }));
  expect((await run(child, LIVE, handed)).codes.every((c) => c !== "ok")).toBe(true);
  expect(await h.q("select 1 from core.writes where state <> 'refused' and task_id in (select id from core.tasks where assignee_agent_id = any($1::uuid[]))", [[outside, background, child]])).toEqual([]);
}, 60_000);

test("only the owner's own save grants one: no manifest, no stray row, no agent's change", async () => {
  // A broad manifest grant leaves them out, one that names them refuses its module, and a local module cannot declare the list.
  const clerk = (await h.q("select id from core.agents where key = 'clerk'"))[0]?.id;
  expect(await grants(clerk)).toEqual(["note", "through"]);
  expect(h.host.registry.refused.get("greedy")).toContain("desk.press is granted by the owner directly");
  expect(h.host.registry.refused.get("copycat")).toContain("tools.owner_granted speaks as the owner");

  // A row the owner did not save counts for nothing.
  const stray = await h.agent("stray");
  await h.q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'desk', unnest($3::text[])", [h.ws, stray, [...LIVE, "restart"]]);
  expect((await run(stray, [...LIVE, "restart"])).codes).toEqual(Array(4).fill("not_granted"));
  // The owner's own save of the same tools makes those rows count.
  await h.q("delete from core.grants where agent_id = $1 and tool = 'restart'", [stray]);
  expect(await save({ kind: "grant", agent: stray, connection: "desk" }, LIVE)).toHaveProperty("revision");
  expect((await run(stray, LIVE)).codes).toEqual(["ok", "ok", "ok"]);

  // An agent's change is refused before anyone reviews it; the owner's page action goes to nobody, the owner's own save included.
  const asker = await h.agent("asker");
  await h.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'change_authority')", [h.ws, asker]);
  let asked: ToolResult | undefined;
  h.bodies.set(asker, async (a) => ((asked = await a.tool("c", { connection: "core", tool: "change_authority", args: { changes: [{ subject: { kind: "grant", agent: asker, connection: "desk" }, value: ["press"], base: 0 }] } })), {}));
  await h.task(asker);
  expect(await until("the change to answer", async () => asked)).toMatchObject({ kind: "refused", code: "owner_grants" });
  expect(reviewed).toEqual([]);
  expect(await save({ kind: "grant", agent: asker, connection: "desk" }, ["restart"])).toMatchObject({ code: "owner_only" });

  // A team member inherits none of its template's, and keeps the one the owner gave it through a later sync.
  expect(await save({ kind: "grant", agent: clerk, connection: "desk" }, ["note", "press", "through"])).toHaveProperty("revision");
  const team = (name: string) => save({ kind: "setting", key: "teams" }, { desk: { template: "desk.clerk", members: { mina: { name } } } });
  expect(await team("Mina")).toHaveProperty("revision");
  const mina = (await h.q("select id from core.agents where key = 'mina'"))[0]?.id;
  expect(await grants(mina)).toEqual(["note", "through"]);
  expect(await save({ kind: "grant", agent: mina, connection: "desk" }, ["press"])).toHaveProperty("revision");
  expect(await team("Mina B")).toHaveProperty("revision");
  expect(await grants(mina)).toEqual(["press"]);
}, 60_000);

test("a tool that leaves the list and comes back needs the owner's grant again", async () => {
  const agent = await granted("returning", ["look", "press"]);
  const m = h.host.registry.modules.get("desk")!;
  const desk = m.manifest.connections!.desk!;
  const without = { ...m, manifest: { ...m.manifest, connections: { desk: { ...desk, tools: { ...desk.tools, owner_granted: ["look", "wipe"] } } } } };
  expect(await h.host.publish(without)).toEqual({ ok: true });
  expect(await grants(agent)).toEqual(["look", "press"]);
  expect(await h.host.publish(m)).toEqual({ ok: true });
  expect(await grants(agent)).toEqual(["look"]);
}, 60_000);

test("a grant taken away between a write's record and its sending stops it", async () => {
  const agent = await granted("revoked", ["press"]);
  // The owner's save commits right after the intent does: a trigger takes the grant as the write is recorded.
  await h.db.owner.pool.query("create function public.take_grant() returns trigger language plpgsql security definer as $$ begin delete from core.grants where agent_id = new.agent_id and connection = 'desk'; return new; end $$; create trigger take_grant after insert on core.writes for each row execute function public.take_grant()");
  try {
    const r = await run(agent, ["press"]);
    expect(r.codes).toEqual(["not_granted"]);
    expect((await h.q("select state from core.writes where task_id = $1", [r.task])).map((w) => w.state)).toEqual(["refused"]);
  } finally {
    await h.db.owner.pool.query("drop trigger take_grant on core.writes; drop function public.take_grant()");
  }
}, 60_000);

test("a write that resumes is let through by the same live grant, and by nothing once it is gone", async () => {
  const said: (string | undefined)[] = [];
  const revoke: { now?: () => Promise<unknown> } = {};
  const x = await settingsWorld({
    review: async () => ({ decision: "reject", reason: "never asked" }),
    executor: { execute: async () => ({ outcome: "unknown", why: "lost" }), status: async (_w, resume) => (await revoke.now?.(), said.push(resume && (await x.core.store.tx(resume))), "unknown") },
  });
  try {
    const agent = await x.agent("resumer");
    await x.tool("desk", "press", "write");
    await x.q("update core.tools set grants = 'owner' where connection = 'desk'");
    expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "grant", agent, connection: "desk" }, value: ["press"], base: 0 }, { subject: { kind: "setting", key: "autonomy" }, value: "off", base: 0 }], "board")).toHaveProperty("revision");
    x.bodies.set(agent, async (a) => (await a.tool("p", { connection: "desk", tool: "press", args: {} }), {}));
    await x.settled(await x.task(agent));
    revoke.now = () => x.q("delete from core.grants where agent_id = $1", [agent]);
    await x.settled(await x.task(agent));
    expect(said).toEqual([undefined, "this agent has no grant for the tool"]);
  } finally {
    await x.close();
  }
}, 60_000);

test("other tools are held as before, and another tool's code gains nothing from the caller's grant", async () => {
  const agent = await granted("mixed", ["look", "note", "through"]);
  expect(await save({ kind: "setting", key: "autonomy" }, "off")).toHaveProperty("revision");
  try {
    h.bodies.set(agent, async (a) => {
      const inner = await a.tool("t", { connection: "desk", tool: "through", args: {} });
      expect(inner).toMatchObject({ kind: "ok", result: { kind: "refused", code: "needs_owner_authority" } });
      await a.tool("n", { connection: "desk", tool: "note", args: {}, detachDecision: true });
      return {};
    });
    const task = await h.task(agent);
    await until("the ordinary write to wait on the owner", async () => (await h.q("select 1 from core.decisions d join core.writes w on w.id = d.write_id where w.tool = 'note' and w.agent_id = $1 and d.state = 'pending'", [agent]))[0]);
    expect(reviewed).toEqual(["note"]);
    await h.settled(task);
  } finally {
    await save({ kind: "setting", key: "autonomy" }, "full");
  }
}, 60_000);

test("turning such a module on is the owner's decision", async () => {
  expect(await save({ kind: "module", module: "desk" }, { on: false })).toHaveProperty("revision");
  await until("the module to stop", async () => !h.host.registry.modules.has("desk"));
  const agent = await h.agent("switcher");
  await h.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'change_authority')", [h.ws, agent]);
  h.bodies.set(agent, async (a) => {
    await a.tool("c", { connection: "core", tool: "change_authority", args: { changes: [{ subject: { kind: "module", module: "desk" }, value: { on: true }, base: 1 }] }, detachDecision: true });
    return {};
  });
  await h.task(agent);
  // The reviewer approved; the owner still decides.
  await until("the owner's card", async () => (await h.q("select 1 from core.decisions d join core.writes w on w.id = d.write_id where w.tool = 'change_authority' and w.agent_id = $1 and d.state = 'pending'", [agent]))[0]);
  expect((await h.q("select enabled from core.modules where name = 'desk'"))[0]?.enabled).toBe(false);
}, 60_000);
