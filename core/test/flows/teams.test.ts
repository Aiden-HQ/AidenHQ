import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { AgentId, TaskId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { assign, chatTask, close, createTask } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// Agent teams: the `teams` setting makes each member an agent copied from the template, and work given to the template
// (the team's address) goes to the member that owns the task's repo, else the one with continuity on its parent, else the
// least loaded one.

let w: World | undefined;
let h: HostWorld | undefined;
afterEach(async () => {
  await w?.close();
  await h?.close();
  w = undefined;
  h = undefined;
});

const real = new URL("../../modules/", import.meta.url).pathname;
const system = { kind: "system" } as const;
const ENGINEERING = (members: Record<string, unknown>) => ({ engineering: { template: "engineering.engineer", defaults: { max_parallel: 4 }, members } });

type Saves = { read(ws: string, s: { kind: "setting"; key: string }[]): Promise<{ rev: number }[]>; save(ws: string, b: unknown): Promise<unknown> };
async function saveTeams(s: Saves, ws: string, value: unknown) {
  const subject = { kind: "setting" as const, key: "teams" };
  const [cur] = await s.read(ws, [subject]);
  return s.save(ws, { changes: [{ subject, value, base: cur?.rev ?? 0 }], by: system, authority: "owner", via: "import" });
}
const agentRow = (x: World | HostWorld, key: string) =>
  x.q("select id, enabled, module, template, handbook, max_parallel from core.agents where key = $1", [key]).then((r) =>
    z.object({ id: AgentId, enabled: z.boolean(), module: z.string().nullable(), template: z.string().nullable(), handbook: z.string(), max_parallel: z.number() }).optional().parse(r[0]),
  );
const grantsOf = (x: World | HostWorld, agent: string) => x.q("select connection || '.' || tool as t from core.grants where agent_id = $1 order by 1", [agent]).then((r) => r.map((g) => String(g.t)));
const assignee = (x: World, task: TaskId) => x.q("select assignee_agent_id as a from core.tasks where id = $1", [task]).then((r) => String(r[0]?.a));

test("saving a team makes its members agents copied from the template, kept through a republish; a dropped member stops", async () => {
  h = await hostWorld({ dirs: { official: real } });
  const x = h;
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ kenji: { name: "Kenji", handbook: "You own the API." }, amara: { name: "Amara", max_parallel: 2 } }))).toMatchObject({ revision: expect.any(String) });
  const eng = await agentRow(x, "engineer");
  const kenji = await agentRow(x, "kenji");
  if (!eng || !kenji) throw new Error("no agents");
  expect(kenji).toMatchObject({ enabled: true, module: "engineering", template: "engineer", max_parallel: 4 });
  expect(kenji.handbook).toBe(`${eng.handbook}\n\nYou own the API.`);
  expect((await agentRow(x, "amara"))?.max_parallel).toBe(2);
  const held = await grantsOf(x, eng.id);
  expect(held.length).toBeGreaterThan(0);
  expect(await grantsOf(x, kenji.id)).toEqual(held);

  // The template's module publishing again keeps its members, with its grants.
  const m = x.host.registry.modules.get("engineering");
  if (!m) throw new Error("no engineering module");
  await x.q("delete from core.grants where agent_id = $1", [kenji.id]);
  await x.q("delete from core.grant_seeds where agent_id = $1", [kenji.id]);
  expect(await x.host.publish(m)).toEqual({ ok: true });
  expect((await agentRow(x, "kenji"))?.enabled).toBe(true);
  expect(await grantsOf(x, kenji.id)).toEqual(held);

  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ kenji: { name: "Kenji" } }))).toMatchObject({ revision: expect.any(String) });
  expect((await agentRow(x, "amara"))?.enabled).toBe(false);
  // An agent the owner made by hand is never taken over.
  await x.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'mine', 'Mine', 'test')", [x.ws]);
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ mine: { name: "Mine" } }))).toMatchObject({ code: "invalid" });
  // A key another module's agent holds is never a member.
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ "chief-of-staff": { name: "Aiden" } }))).toMatchObject({ code: "invalid" });
  // A null field reads as left out; a member in two teams is refused, never half-saved.
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ kenji: { name: "Kenji", repos: null } }))).toMatchObject({ revision: expect.any(String) });
  expect(await saveTeams(x.core.settings, x.ws, { ...ENGINEERING({ kenji: { name: "Kenji" } }), research: { template: "chief-of-staff.assistant", members: { kenji: { name: "Kenji" } } } })).toMatchObject({ code: "invalid" });
  expect((await agentRow(x, "kenji"))?.enabled).toBe(true);
  // A member's own model is its pick over the template's.
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ kenji: { name: "Kenji", model: "x/y", reasoning_effort: "low" } }))).toMatchObject({ revision: expect.any(String) });
  expect((await x.q("select models from core.agents where key = 'kenji'"))[0]?.models).toMatchObject({ openrouter: { model: "x/y", effort: "low" } });
}, 180_000);

test("work given to the team goes to the repo's owner, else the member with continuity on the parent, else the least loaded", async () => {
  w = await world();
  const x = w;
  const settings = createSettings(x.core.store, NO_MODULES);
  const engineer = await x.agent("engineer", false, "engineering");
  // Work delegated to the engineer (a task filed for it, a routine's run).
  const delegate = (title: string, parent?: TaskId) => x.tx((t) => createTask(t, { title, assignee: { agent: engineer }, by: system, authority: "owner", route: true, ...(parent ? { parent } : {}) }));
  // No team names it: the engineer takes its own work.
  const solo = await delegate("solo");
  expect(await assignee(x, solo)).toBe(engineer);

  await x.q("insert into core.projects (workspace_id, name, repos) values ($1, 'Product', '{acme/api,acme/web}')", [x.ws]);
  expect(await saveTeams(settings, x.ws, ENGINEERING({ kenji: { name: "Kenji", repos: ["acme/api"] }, amara: { name: "Amara" }, tomas: { name: "Tomas" } }))).toMatchObject({ revision: expect.any(String) });
  const id = async (key: string) => (await agentRow(x, key))?.id ?? "";
  const [kenji, amara, tomas] = [await id("kenji"), await id("amara"), await id("tomas")];

  // Repo: the task names acme/api, which Kenji owns.
  const repo = await delegate("Fix the login bug in acme/api");
  expect(await assignee(x, repo)).toBe(kenji);
  expect((await x.q("select body from core.comments where task_id = $1 and kind = 'notice'", [repo]))[0]?.body).toContain("**Routed to kenji** (team engineering).");
  // A link to the repo names it too.
  expect(await assignee(x, await delegate("Fix https://github.com/acme/api/issues/42"))).toBe(kenji);

  // Continuity: Tomas finished a part of this parent, so its next part goes to him.
  const parent = await delegate("Ship the redesign");
  const first = await x.tx((t) => createTask(t, { title: "part one", parent, assignee: { agent: AgentId.parse(tomas) }, by: system, authority: "owner" }));
  await x.tx((t) => close(t, first, "done", system));
  const next = await delegate("part two", parent);
  expect(await assignee(x, next)).toBe(tomas);

  // Load: no repo and no parent, so the member with the fewest open tasks (Amara holds the redesign, Kenji the bug, Tomas
  // part two; Amara's redesign closes) takes it.
  await x.tx((t) => close(t, parent, "done", system));
  const plain = await delegate("Tidy the docs");
  expect(await assignee(x, plain)).toBe(amara);

  // The address's own chat, and a task not delegated (a self-task), stay its own.
  expect(await assignee(x, await x.task(engineer, { title: "a check" }))).toBe(engineer);
  const chat = await x.tx((t) => chatTask(t, engineer, system));
  expect(chat && (await assignee(x, chat))).toBe(engineer);

  // Reassigning to the team routes the same way.
  const owners = await x.task(AgentId.parse(tomas), { title: "owner's ask" });
  await x.tx((t) => assign(t, owners, { to: { agent: engineer }, by: system, authority: "owner" }));
  expect(await assignee(x, owners)).toBe(amara);
}, 60_000);
