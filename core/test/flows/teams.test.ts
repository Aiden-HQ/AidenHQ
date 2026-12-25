import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { z } from "zod";
import { AgentId, TaskId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { assign, chatTask, close, comment, createTask } from "../../src/work/index.ts";
import { until } from "../until.ts";
import { external, world, type World } from "../fixture.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { officialOnly } from "../official-load.ts";

// Agent teams: the `teams` setting makes each member an agent copied from the template, and work given to the template
// (the team's address) goes to the member that owns the task's repo, else the one with continuity on its parent, else the
// least loaded one.

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
// The module host with every official module loads once: the two tests that need it share it (each saves the whole team setting).
let h: HostWorld;
beforeAll(async () => {
  h = await hostWorld({ dirs: { official: officialOnly(["engineering", "chief-of-staff", "ship", "apps-platform", "tasks", "code-review", "github"]) } });
}, 180_000);
afterAll(async () => {
  await h?.close();
}, 30_000);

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

test("a team's defaults and members may describe themselves; a member's text follows the defaults, then the template", async () => {
  const x = h;
  const text = async (key: string) => (await x.q("select title, description from core.agents where key = $1", [key]))[0];
  expect(await saveTeams(x.core.settings, x.ws, { engineering: { template: "engineering.engineer", defaults: { description: "Owns the API." }, members: { kenji: { name: "Kenji", title: "API owner" }, amara: { name: "Amara", description: "Owns the web app." } } } })).toMatchObject({ revision: expect.any(String) });
  const eng = await text("engineer");
  expect(await text("kenji")).toEqual({ title: "API owner", description: "Owns the API." });
  expect(await text("amara")).toEqual({ title: eng?.title, description: "Owns the web app." });
  // The same checks as a save through settings: one line, bounded, non-empty.
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ kenji: { name: "Kenji", description: "two\nlines" } }))).toMatchObject({ code: "invalid" });
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ kenji: { name: "Kenji", title: "x".repeat(201) } }))).toMatchObject({ code: "invalid" });
}, 180_000);

test("a malformed teams value is refused with every problem named at its path", async () => {
  const x = h;
  const kenji = { name: "Kenji" };
  const eng = (t: Record<string, unknown>) => ({ eng: { template: "engineering.engineer", members: { kenji }, ...t } });
  const member = (m: Record<string, unknown>) => eng({ members: { kenji: { name: "Kenji", ...m } } });
  const why = async (v: unknown) => z.object({ code: z.literal("invalid"), why: z.string() }).parse(await saveTeams(x.core.settings, x.ws, v)).why.replace(/^setting:teams: /, "");
  const cases: [unknown, string][] = [
    [{ Eng: { template: "engineering.engineer", members: { kenji } } }, "teams.Eng: a team's name is lowercase letters, digits and -"],
    [{ eng: "x" }, "teams.eng: a map of template, members, defaults, routing"],
    [eng({ colour: 1 }), "teams.eng: unknown field colour (known: template, members, defaults, routing)"],
    [eng({ template: "engineer" }), "teams.eng.template: <module>.<agent>"],
    [eng({ members: {} }), "teams.eng.members: at least one member"],
    [eng({ members: { Kenji: kenji } }), "teams.eng.members.Kenji: a member's key is lowercase letters, digits and - (it is permanent)"],
    [eng({ members: { kenji: "x" } }), "teams.eng.members.kenji: a map of name, repos, model, reasoning_effort, max_parallel, handbook, title, description"],
    [member({ age: 3 }), "teams.eng.members.kenji: unknown field age"],
    [eng({ members: { kenji: {} } }), "teams.eng.members.kenji.name: a short name (letters, spaces, . ' -; at most 30)"],
    [eng({ defaults: { name: "Kenji" } }), "teams.eng.defaults: unknown field name"],
    [member({ repos: ["a"] }), "teams.eng.members.kenji.repos: a list of at most 20 owner/name patterns (either part may be *)"],
    [member({ repos: Array.from({ length: 21 }, (_, i) => `o/r${i}`) }), "teams.eng.members.kenji.repos: a list of at most 20 owner/name patterns (either part may be *)"],
    [member({ model: "openrouter/ " }), "teams.eng.members.kenji.model: a model id"],
    [member({ reasoning_effort: "HIGH" }), "teams.eng.members.kenji.reasoning_effort: an effort level"],
        [member({ max_parallel: 1.5 }), "teams.eng.members.kenji.max_parallel: a whole number, 1 or more (at most 2147483647)"],
    [member({ handbook: "x".repeat(301) }), "teams.eng.members.kenji.handbook: one line, at most 300 characters"],
    [member({ handbook: " " }), "teams.eng.members.kenji.handbook: one line, at most 300 characters"],
    [member({ title: "x".repeat(201) }), "teams.eng.members.kenji.title: a title is at most 200 characters"],
    [eng({ defaults: { description: "" } }), "teams.eng.defaults.description: a description is non-empty text"],
    [eng({ routing: { weights: { load: 0 } } }), "teams.eng.routing: { weights: { repo, continuity, load } } (each 0 to 10; load at least 1)"],
    [eng({ routing: { weights: { speed: 1 } } }), "teams.eng.routing: { weights: { repo, continuity, load } } (each 0 to 10; load at least 1)"],
    [eng({ routing: {} }), "teams.eng.routing: { weights: { repo, continuity, load } } (each 0 to 10; load at least 1)"],
    [eng({ routing: { weights: { repo: 11 }, other: 1 } }), "teams.eng.routing: { weights: { repo, continuity, load } } (each 0 to 10; load at least 1)"],
    [{ ...eng({}), research: { template: "chief-of-staff.assistant", members: { kenji } } }, "teams.research.members.kenji: another team already has a member kenji"],
    // Every problem: a member's bad key, then each node's in schema order, each object's unknown fields after its own.
    [
      { eng: { template: "x", colour: 1, members: { Kenji: { age: 3, max_parallel: 0 } }, defaults: { name: "A" }, routing: { weights: { load: 0 } } } },
      [
        "teams.eng.members.Kenji: a member's key is lowercase letters, digits and - (it is permanent)",
        "teams.eng.template: <module>.<agent>",
        "teams.eng.members.Kenji.name: a short name (letters, spaces, . ' -; at most 30)",
        "teams.eng.members.Kenji.max_parallel: a whole number, 1 or more (at most 2147483647)",
        "teams.eng.members.Kenji: unknown field age",
        "teams.eng.defaults: unknown field name",
        "teams.eng.routing: { weights: { repo, continuity, load } } (each 0 to 10; load at least 1)",
        "teams.eng: unknown field colour (known: template, members, defaults, routing)",
      ].join("; "),
    ],
  ];
  const got = [];
  for (const [v] of cases) got.push(await why(v));
  expect(got).toEqual(cases.map(([, said]) => said));
  // A null field, defaults or routing reads as left out.
  expect(await saveTeams(x.core.settings, x.ws, eng({ members: { kenji: { name: "Kenji", repos: null, model: null } }, defaults: null, routing: null }))).toMatchObject({ revision: expect.any(String) });
  expect(await saveTeams(x.core.settings, x.ws, eng({ defaults: { name: null, max_parallel: 2 } }))).toMatchObject({ revision: expect.any(String) });
  expect((await agentRow(x, "kenji"))?.max_parallel).toBe(2);
  expect(await saveTeams(x.core.settings, x.ws, ENGINEERING({ kenji: { name: "Kenji" } }))).toMatchObject({ revision: expect.any(String) });
}, 180_000);

test("work given to the team goes to the repo's owner, else the member with continuity on the parent, else the least loaded", async () => {
  const { x, settings, engineer } = await teamWorld();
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

// A world with the engineer template agent and the settings to save a team through.
async function teamWorld() {
  const x = (w = await world());
  return { x, settings: createSettings(x.core.store, NO_MODULES), engineer: await x.agent("engineer", false, "engineering") };
}

const engineDeps = (x: World) => ({ engine: x.core.engine, now: () => new Date(), attests: () => false });

test("a task no member can take stays on the address, parked, and the requester is told", async () => {
  const { x, settings, engineer } = await teamWorld();
  expect(await saveTeams(settings, x.ws, ENGINEERING({ kenji: { name: "Kenji" }, amara: { name: "Amara" } }))).toMatchObject({ revision: expect.any(String) });
  await x.q("update core.agents set enabled = false where key in ('kenji', 'amara')");
  const parked = await x.tx((t) => createTask(t, { title: "Nobody home", assignee: { agent: engineer }, by: system, authority: "owner", route: true }));
  // It stays on the address and wakes nobody.
  expect(await assignee(x, parked)).toBe(engineer);
  expect(await x.q("select 1 from core.inputs where task_id = $1", [parked])).toHaveLength(0);
  const record = String((await x.q("select body from core.comments where task_id = $1 and kind = 'notice'", [parked]))[0]?.body);
  expect(record).toContain("**Blocked:** no member of team engineering can take this task.");
  expect(record).toContain("- excluded amara: disabled");
  expect(record).toContain("- pick: none");
  // Whoever asked hears it once (here the owner: nobody delegated it).
  const told = await x.q("select body from events.log where task_id = $1 and kind = 'notice.owner'", [parked]);
  expect(JSON.stringify(told)).toContain("is blocked: no member of team engineering can take this task");
  // A comment on the parked task wakes nobody either: it waits for a member.
  await x.tx((t) => comment(t, parked, { body: "any news?", by: x.owner }));
  expect(await x.q("select 1 from core.inputs where task_id = $1", [parked])).toHaveLength(0);
  // Re-routing it once a member is enabled places it afresh and runs it.
  await x.q("update core.agents set enabled = true where key = 'amara'");
  const amara = String((await agentRow(x, "amara"))?.id);
  await x.tx((t) => assign(t, parked, { to: { agent: engineer }, by: system, authority: "owner" }));
  expect(await assignee(x, parked)).toBe(amara);
}, 60_000);

test("a never-started task on a busy member moves to a free one that scores higher", async () => {
  const { x, settings, engineer } = await teamWorld();
  await x.q("insert into core.projects (workspace_id, name, repos) values ($1, 'Product', '{acme/api}')", [x.ws]);
  const team = (weights: { repo: number; continuity: number; load: number }) => ({ engineering: { template: "engineering.engineer", defaults: { max_parallel: 1 }, routing: { weights }, members: { kenji: { name: "Kenji", repos: ["acme/api"] }, amara: { name: "Amara" } } } });
  expect(await saveTeams(settings, x.ws, team({ repo: 3, continuity: 1, load: 1 }))).toMatchObject({ revision: expect.any(String) });
  const kenji = AgentId.parse((await agentRow(x, "kenji"))?.id);
  const amara = AgentId.parse((await agentRow(x, "amara"))?.id);
  const release: (() => void)[] = [];
  x.bodies.set(kenji, async () => {
    const hold = Promise.withResolvers<void>();
    release.push(hold.resolve);
    await hold.promise;
    return {};
  });
  try {
    // Kenji is busy with a task given straight to him (never moved), and the repo's task lands behind it by the router.
    const running = await x.tx((t) => createTask(t, { title: "long job", assignee: { agent: kenji }, by: system, authority: "owner" }));
    await until("kenji runs", async () => release.length === 1);
    const behind = await x.tx((t) => createTask(t, { title: "Fix acme/api login", assignee: { agent: engineer }, by: system, authority: "owner", route: true }));
    expect(await assignee(x, behind)).toBe(kenji);
    // Nothing moves while the repo still scores Kenji higher, or while nobody else is free.
    await x.core.pass();
    expect(await assignee(x, behind)).toBe(kenji);
    // A comment from outside queues behind the task for Kenji; it moves with the task, still external.
    await x.tx((t) => comment(t, behind, { body: "also check the signup", by: external }));
    // A team that is gone ranks nobody: the task is set aside until its next look, never due again at once.
    expect(await saveTeams(settings, x.ws, {})).toMatchObject({ revision: expect.any(String) });
    await x.q("update core.agents set enabled = true, template = 'engineer', module = 'engineering' where id = any($1)", [[kenji, amara]]);
    await x.q("update core.team_routes set checked = null");
    await until("the route without a team is set aside", async () => (await x.q("select 1 from core.team_routes where task_id = $1 and checked is not null", [behind])).length === 1);
    expect(await assignee(x, behind)).toBe(kenji);
    // The team's weights change: the repo no longer outweighs his load.
    expect(await saveTeams(settings, x.ws, team({ repo: 0, continuity: 0, load: 1 }))).toMatchObject({ revision: expect.any(String) });
    await x.q("update core.team_routes set checked = null");
    await x.core.pass();
    expect(await assignee(x, behind)).toBe(amara);
    const notes = await x.q("select body from core.comments where task_id = $1 and kind = 'notice' order by at", [behind]);
    expect(String(notes.at(-1)?.body)).toContain("**Re-routed to amara** (team engineering): it never started and kenji is busy.");
    expect(await x.q("select member from core.team_routes where task_id = $1", [behind])).toEqual([{ member: amara }]);
    // Once placed it stays: a second pass moves nothing, and the task given straight to Kenji never moved.
    await x.core.pass();
    expect(await assignee(x, behind)).toBe(amara);
    expect(await assignee(x, running)).toBe(kenji);
    await until("amara runs it", async () => (await x.attempts(behind)).length > 0);
    // Its queued lines came with it, as they were sent: the outside comment is still external.
    const inputs = await x.q("select authority, body from core.inputs where agent_id = $1 and task_id = $2 order by revision", [amara, behind]);
    expect(inputs.map((i) => i.authority)).toContain("external");
    expect(JSON.stringify(inputs)).toContain("also check the signup");
  } finally {
    for (const r of release) r();
  }
}, 60_000);
