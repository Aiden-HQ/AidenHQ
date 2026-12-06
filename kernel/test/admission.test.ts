// Admission (admission.ts): one live job per task, the box capacity and an agent's max_parallel, spend caps, a dispatcher only
// for its own agents, and the job's authority frozen from its profile and grants at that instant.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createJobs, queueFacts } from "../src/jobs.ts";
import { openFacts } from "../src/facts.ts";
import { createAdmission, providerAuthority, wakeInbox } from "../src/admission.ts";
import { OPENROUTER_ACTIVE } from "./gateway-rig.ts";
import { createPool } from "../src/pool.ts";
import { createWakes } from "../src/wakes.ts";
import { createJobTools } from "../src/jobtools.ts";

function setup({ capacity = 12, spend = () => [], launch = async () => {}, grants: g, routineKey = undefined, routineKnown = undefined, provider = OPENROUTER_ACTIVE, paused = undefined, frozen = undefined } = {}) {
  const db = new DatabaseSync(":memory:");
  const facts = openFacts(db);
  // `capacity` is a number, or a function of the test's own state to switch the computers' room mid-test.
  const cap = typeof capacity === "function" ? capacity : () => capacity;
  const jobs = createJobs({ db, cfg: {}, cp: {}, mayDispatch: () => false, log: () => {}, boxWrap: "" });
  const grants = g ?? {
    "agent-1": { key: "acme-crew", tools: { slack: ["search"], tasks: ["create"] }, models: ["acme/m1", "acme/m2"], model: "acme/m1", effort: "high", skills: [{ id: "engineering.write-code", dir: "/x" }], routines: { digest: { model: "acme/m2", effort: "low" } } },
    "agent-2": { key: "acme-engineer", profile: "engineer", tools: { github: ["read"] }, jobcaps: ["gh-read"], max_parallel: 2 },
    "agent-3": { key: "acme-other", tools: {} },
    "agent-4": { key: "engineer", profile: "engineer", roles: ["kernel.platform-engineer"], tools: {}, max_parallel: 10 },
    "agent-5": { key: "architect", tools: {}, roles: ["kernel.architect"] },
  };
  // The wake inbox (wakes.ts): a row the dispatcher claimed; admission binds a job to it, or gives it back for another try.
  const inbox = createWakes({ db, owner: async () => ({}), dispatches: { may: () => true, agents: () => [] } });
  let at = 1;
  const wake = (key, task, agent, cause = "assigned") => {
    db.prepare("INSERT INTO wakes (key, task, agent, cause, at, state, claimed_by, until) VALUES (?, ?, ?, ?, ?, 'claimed', 'acme-dispatch', ?)").run(key, task, agent, cause, at++, Date.now() + 60_000);
    return key;
  };
  const wakes = { get: (key) => db.prepare("SELECT * FROM wakes WHERE key = ?").get(key) };
  const tasks = { "task-1": "agent-1", "task-2": "agent-1", "task-3": "agent-2", "task-4": "agent-2", "task-5": "agent-2", "task-6": "agent-3", "task-7": "agent-4", "task-8": "agent-4", "task-9": "agent-4", "task-10": "agent-5", "task-11": "agent-4", "task-12": "agent-4", "task-13": "agent-4", "task-14": "agent-4" };
  const launched = [], released = [];
  // What the control plane says of a task beyond its assignee (`origins`: its creator), per task.
  const origins = {};
  const adm = createAdmission({
    nextTurn: createJobTools({ db, secret: () => "s", engines: () => [] }),
    db, facts, grants: () => grants, capacity: cap, pool: createPool({ capacity: cap, checkCapacity: cap, agentLive: () => db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('admitted', 'running')").get().n }), spend: (...a) => spend(...a),
    kinds: () => ({ "tasks.create_task": { module: "tasks", floor: 1, tools: ["tasks.create"] }, "slack.post": { module: "slack", floor: 1, tools: ["slack.post"] }, "tasks.now": { module: "tasks", floor: 0, tools: ["tasks.create"] }, "github.pr": { module: "github", floor: 0, tools: [] }, "kernel.apply": { module: "kernel", floor: 1, tools: [] } }),
    mayDispatch: (module, agent) => module === "acme-dispatch" && agent !== "agent-3",
    cp: { task: async (id) => (tasks[id] ? { id, identifier: id.toUpperCase(), assigneeAgentId: tasks[id], status: "todo", ...origins[id] } : undefined) },
    wakes: wakeInbox(db), provider: async () => provider,
    // A launch that returns started the job: its first start writes the queue facts (jobs.ts start).
    launch: async (job) => { launched.push(job); await launch(job); queueFacts(db, (f) => facts.record(f), job.id, grants[job.agent]?.key ?? job.agent); },
    release: async (id) => void released.push(id),
    routineKey,
    routineKnown,
    ...(paused ? { paused } : {}),
    ...(frozen ? { frozen } : {}),
    log: () => {},
  });
  return { db, facts, adm, jobs, grants, wake, wakes, inbox, launched, released, origins };
}

const req = (wake) => ({ wake, prompt: "do the thing" });

test("two admits for one task make one job; the second is refused while the first lives", async () => {
  const { adm, wake } = setup();
  const [a, b] = await Promise.allSettled([adm.admit("acme-dispatch", req(wake("w1", "task-1", "agent-1"))), adm.admit("acme-dispatch", req(wake("w2", "task-1", "agent-1")))]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.equal(b.reason.code, "job-running");
});

test("the job's authority is frozen at admission: later grant edits neither widen nor narrow it", async () => {
  const { adm, grants, wake, db } = setup();
  const job = await adm.admit("acme-dispatch", req(wake("w1", "task-1", "agent-1", "routine:digest")));
  assert.equal(job.profile, "crew");
  assert.deepEqual(job.authority.tools, { slack: ["search"], tasks: ["create"] });
  // Only reviewed kinds whose tools it holds: slack.post needs a tool it doesn't have; a floor-0 kind never.
  assert.deepEqual(job.authority.writes, ["tasks.create_task"]);
  assert.deepEqual([job.authority.model, job.authority.effort], ["acme/m2", "low"]); // the routine's model
  grants["agent-1"].tools.slack.push("post");
  delete grants["agent-1"].tools.tasks;
  const row = db.prepare("SELECT authority FROM jobs WHERE id = ?").get(job.id);
  assert.deepEqual(JSON.parse(row.authority).tools, { slack: ["search"], tasks: ["create"] });
  assert.deepEqual(adm.authority(job.id).writes, ["tasks.create_task"]);
});

test("frozen for a cutover: 503 with the wake still claimed and no job row; lifted, the same wake admits", async () => {
  let frozen = true;
  const { adm, wake, wakes, db, launched } = setup({ frozen: () => frozen });
  await assert.rejects(adm.admit("acme-dispatch", req(wake("w1", "task-1", "agent-1"))), (e) => e.status === 503 && e.code === "draining");
  assert.deepEqual([wakes.get("w1").state, wakes.get("w1").job, db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, launched.length], ["claimed", null, 0, 0]);
  frozen = false;
  assert.equal((await adm.admit("acme-dispatch", req("w1"))).task, "task-1");
});

test("at capacity or at the agent's max_parallel → 429 and the wake stays claimed for a retry", async () => {
  // Every computer taken: 429 "busy" (dispatch retries on the status, and the hold says capacity).
  const { adm, wake, wakes, facts } = setup({ capacity: 2 });
  await adm.admit("acme-dispatch", req(wake("w1", "task-3", "agent-2")));
  await adm.admit("acme-dispatch", req(wake("w2", "task-4", "agent-2")));
  await assert.rejects(adm.admit("acme-dispatch", req(wake("w3", "task-1", "agent-1"))), (e) => e.status === 429 && e.code === "busy");
  assert.deepEqual([wakes.get("w3").state, wakes.get("w3").job], ["claimed", null]);
  assert.deepEqual(facts.forTask("task-1").filter((f) => f.type === "job.held").map((f) => f.data.reason), ["capacity"]);
  // The agent's own max_parallel with computers free: still 429 (dispatch retries on the status, not the code), but its own
  // reason, so the hold doesn't read as a capacity queue beside idle computers.
  const roomy = setup({ capacity: 12 });
  await roomy.adm.admit("acme-dispatch", req(roomy.wake("w1", "task-3", "agent-2")));
  await roomy.adm.admit("acme-dispatch", req(roomy.wake("w2", "task-4", "agent-2")));
  await assert.rejects(roomy.adm.admit("acme-dispatch", req(roomy.wake("w3", "task-5", "agent-2"))), (e) => e.status === 429 && e.code === "max-parallel");
  assert.deepEqual(roomy.facts.forTask("task-5").filter((f) => f.type === "job.held").map((f) => f.data.reason), ["max_parallel"]);
});

test("a hold's reason that comes back after another one is recorded again; the same reason twice is one fact", async () => {
  let computers = 2;
  let pause;
  const { adm, wake, facts } = setup({ capacity: () => computers, paused: () => pause });
  await adm.admit("acme-dispatch", req(wake("other-1", "task-3", "agent-2")));
  await adm.admit("acme-dispatch", req(wake("other-2", "task-4", "agent-2")));
  // One wake, held again on each retry (a refused admission leaves it claimed for the dispatcher).
  const w = wake("w1", "task-1", "agent-1");
  const held = () => assert.rejects(adm.admit("acme-dispatch", req(w)), (e) => e.status === 429);
  await held(); // every computer taken
  computers = 12;
  pause = () => ({ kind: "instance" }); // room, but the provider is paused
  await held();
  computers = 2;
  pause = undefined; // capacity comes back to a reason recorded earlier on this wake
  await held();
  await held(); // a retry with no change writes nothing more
  assert.deepEqual(facts.forTask("task-1").filter((f) => f.type === "job.held").map((f) => f.data.reason), ["capacity", "provider_paused", "capacity"]);
});

test("a rearmed wake records the reason it is held again, even one from before its re-arm", async () => {
  // A routine run's wake is dropped while held at capacity, then re-armed (wakes.ts rearmRoutine moves its `at` forward) for a
  // member while capacity is still full: the new episode's hold is a new fact, not a duplicate of the earlier one, because
  // work.ts only reads holds at or after the wake's `at`.
  let computers = 2;
  const { adm, wake, facts, db } = setup({ capacity: () => computers });
  await adm.admit("acme-dispatch", req(wake("other-1", "task-3", "agent-2")));
  await adm.admit("acme-dispatch", req(wake("other-2", "task-4", "agent-2")));
  const w = wake("w1", "task-1", "agent-1");
  await assert.rejects(adm.admit("acme-dispatch", req(w)), (e) => e.status === 429);
  // The run is rerouted (the row dropped), then re-armed for its new agent now: same reason, a new episode.
  await new Promise((r) => setTimeout(r, 5));
  db.prepare("UPDATE wakes SET at = ? WHERE key = ?").run(Date.now(), w);
  await assert.rejects(adm.admit("acme-dispatch", req(w)), (e) => e.status === 429);
  await assert.rejects(adm.admit("acme-dispatch", req(w)), (e) => e.status === 429); // an unchanged retry still writes nothing
  assert.deepEqual(facts.forTask("task-1").filter((f) => f.type === "job.held").map((f) => f.data.reason), ["capacity", "capacity"]);
});

test("the task cap or the install limit used up → 429 and no job", async () => {
  const { adm, wake, db } = setup({ spend: (agent) => (agent === "agent-1" ? [{ scope: "day", cap: 30, spent: 31 }] : []) });
  await assert.rejects(adm.admit("acme-dispatch", req(wake("w1", "task-1", "agent-1"))), (e) => e.status === 429 && e.code === "over-cap");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
});

test("a module that doesn't dispatch the agent → 403; a wake it didn't claim → 409", async () => {
  const { adm, wake } = setup();
  await assert.rejects(adm.admit("acme-dispatch", req(wake("w1", "task-6", "agent-3"))), (e) => e.status === 403 && e.code === "not-your-agent");
  await assert.rejects(adm.admit("acme-other", req(wake("w2", "task-1", "agent-1"))), (e) => e.status === 409 && e.code === "wake-not-claimed");
});


test("the platform-engineer role holds only on a task with a known filer: the owner, the Architect, a routine's run", async () => {
  const { adm, wake, origins, db } = setup();
  const roles = async (key, task, origin) => { origins[task] = origin; return (await adm.admit("acme-dispatch", req(wake(key, task, "agent-4")))).authority.roles; };
  const filed = (task, filer) => db.prepare("INSERT INTO task_filers (task, filer) VALUES (?, ?)").run(task, filer);
  filed("task-7", "owner");
  assert.deepEqual(await roles("w7", "task-7", {}), ["kernel.platform-engineer"], "the owner filed it on the board");
  assert.deepEqual(await roles("w8", "task-8", { createdByAgentId: "agent-5" }), ["kernel.platform-engineer"], "the Architect filed it");
  assert.deepEqual(await roles("w9", "task-9", { createdByAgentId: "agent-1" }), [], "a crew agent filed it");
  assert.deepEqual(await roles("w11", "task-12", { originKind: "routine_execution" }), ["kernel.platform-engineer"], "a routine's run");
  assert.deepEqual(await roles("w10", "task-11", {}), [], "no filer the kernel saw: none");
  filed("task-13", "module:code-review");
  assert.deepEqual(await roles("w12", "task-13", {}), [], "a module's task to an agent");
  filed("task-14", "module:github");
  assert.deepEqual(await roles("w13", "task-14", {}), [], "a module filed it to the platform-engineer role (a Dependabot PR): it works in its task's namespace");
});

test("a later job on a routine run's task is still that routine's: its model and its row", async () => {
  const { adm, wake, origins, db } = setup({ routineKey: (id) => (id === "r-digest" ? "digest" : undefined) });
  origins["task-1"] = { originKind: "routine_execution", originId: "r-digest" };
  const a = await adm.admit("acme-dispatch", req(wake("w-retry", "task-1", "agent-1", "scheduled: retry")));
  assert.equal(a.authority.model, "acme/m2", "the routine's own model");
  assert.equal(db.prepare("SELECT routine FROM jobs WHERE task = 'task-1'").get().routine, "digest");
});

test("a next-turn model the active plan doesn't list is ignored, not applied", async () => {
  const chatgpt = { provider: "chatgpt", picks: { chatgpt: { default: { model: "gpt-6-luna", effort: "medium" }, checker: { model: "gpt-6-luna", effort: "" }, advisor: { model: "gpt-6.1-sol", effort: "" } } } };
  const plan = { state: chatgpt, billing: "plan" as const, engine: "codex-openrouter", routes: ["responses" as const], catalog: ["gpt-6-luna"] };
  // agent-1's grant names an OpenRouter model, which the plan doesn't list: the job runs the plan's default.
  const t = setup({ provider: plan, grants: { "agent-1": { key: "acme-crew", tools: {}, models: ["openrouter/moonshotai/kimi-k3"], model: "openrouter/moonshotai/kimi-k3" } } });
  const first = await t.adm.admit("acme-dispatch", req(t.wake("w1", "task-1", "agent-1")));
  assert.equal(first.authority.model, "gpt-6-luna");
  // Its last job asked the next turn for the same unlisted model: the request is not applied.
  t.db.prepare("INSERT INTO jobtools (job, fresh, engine, cleanup, at) VALUES (?, 0, ?, 0, ?)").run(first.id, JSON.stringify({ kind: "codex-openrouter", model: "openrouter/moonshotai/kimi-k3" }), Date.now());
  t.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(first.id);
  const next = await t.adm.admit("acme-dispatch", req(t.wake("w2", "task-1", "agent-1")));
  assert.equal(next.authority.model, "gpt-6-luna", "the plan default, not the unlisted request");
  assert.equal(next.authority.engine, "codex-openrouter");
});

test("a session on a plan runs opencode over Responses and offers only the models the plan lists", async () => {
  const chatgpt = { provider: "chatgpt", picks: { chatgpt: { default: { model: "gpt-6-luna", effort: "medium" }, checker: { model: "gpt-6-luna", effort: "" }, advisor: { model: "gpt-6.1-sol", effort: "" } } } };
  const plan = { state: chatgpt, billing: "plan" as const, engine: { default: "codex-openrouter", session: "opencode" }, routes: ["responses" as const], catalog: ["gpt-6-luna", "gpt-6.1-sol"] };
  const t = setup({ provider: plan, grants: { "agent-1": { key: "session", profile: "session", tools: {}, engine: "opencode", model: "openrouter/moonshotai/kimi-k3", models: ["openrouter/moonshotai/kimi-k3", "gpt-6.1-sol"] } } });
  const a = await t.adm.admit("acme-dispatch", req(t.wake("w1", "task-1", "agent-1")));
  assert.deepEqual({ engine: a.authority.engine, api: a.authority.api, model: a.authority.model, models: a.authority.models }, { engine: "opencode", api: "responses", model: "gpt-6-luna", models: ["gpt-6.1-sol"] });
});

test("foreign override is dormant: on a plan an agent's model the catalog doesn't list runs the plan's default on the plan's engine", () => {
  const chatgpt = { provider: "chatgpt", picks: { chatgpt: { default: { model: "gpt-6-luna", effort: "medium" }, checker: { model: "gpt-6-luna", effort: "" }, advisor: { model: "gpt-6.1-sol", effort: "" } } } };
  const plan = { billing: "plan", engine: "codex-openrouter" };
  const { engine, model, dormant } = providerAuthority(chatgpt, ["gpt-6-luna"], plan, { engine: "opencode", model: "openrouter/moonshotai/kimi-k3", effort: "high" });
  assert.deepEqual({ engine, model, dormant }, { engine: "codex-openrouter", model: "gpt-6-luna", dormant: "openrouter/moonshotai/kimi-k3" });
  assert.deepEqual(providerAuthority(chatgpt, ["gpt-6-luna", "gpt-6.1-sol"], plan, { engine: "codex-openrouter", model: "gpt-6.1-sol", effort: "" }), { engine: "codex-openrouter", model: "gpt-6.1-sol", effort: "medium" });
  // A role is checked against what it resolves to: an advisor model the plan stopped listing falls back to the plan's default.
  assert.deepEqual(providerAuthority(chatgpt, ["gpt-6-luna"], plan, { engine: "codex-openrouter", model: "role:advisor", effort: "" }), { engine: "codex-openrouter", model: "gpt-6-luna", effort: "medium", dormant: "role:advisor" });
  assert.deepEqual(providerAuthority(chatgpt, ["gpt-6-luna", "gpt-6.1-sol"], plan, { engine: "codex-openrouter", model: "role:advisor", effort: "" }), { engine: "codex-openrouter", model: "gpt-6.1-sol", effort: "medium" });
  // A plan whose session takes live input on an engine of its own: a session job runs there, every other profile on the default.
  const claude = { provider: "claude", picks: { claude: { default: { model: "sonnet", effort: "medium" }, checker: { model: "sonnet", effort: "" }, advisor: { model: "opus", effort: "" } } } };
  const byProfile = { billing: "plan", engine: { default: "claude", session: "claude-session" } };
  assert.equal(providerAuthority(claude, ["sonnet"], byProfile, { engine: "opencode", model: "", effort: "", profile: "session" }).engine, "claude-session");
  assert.equal(providerAuthority(claude, ["sonnet"], byProfile, { engine: "codex-openrouter", model: "", effort: "", profile: "engineer" }).engine, "claude");
});

test("with no provider file the authority is today's: the agent's own engine, model and effort; no model is OpenRouter's default", () => {
  const { state, catalog } = OPENROUTER_ACTIVE;
  assert.deepEqual(providerAuthority(state, catalog, OPENROUTER_ACTIVE, { engine: "opencode", model: "moonshotai/kimi-k3", effort: "high" }), { engine: "opencode", model: "moonshotai/kimi-k3", effort: "high" });
  assert.deepEqual(providerAuthority(state, catalog, OPENROUTER_ACTIVE, { engine: "codex-openrouter", model: "", effort: "high" }), { engine: "codex-openrouter", model: "~deepseek/deepseek-flash-latest", effort: "high" });
});

test("a recipe routine's run gets only its declared tools, through the proxy; the agent outside it keeps its grants; an unresolved later job gets none", async () => {
  const { createIdentity } = await import("../src/identity.ts");
  const { toolsFor } = await import("../src/proxy.ts");
  const { mintToken } = await import("../src/gateway/token.ts");
  const researcher = {
    key: "assistant", roles: ["researcher"], jobcaps: ["gh-read"], max_parallel: 3,
    tools: { github: ["github_issue_read", "github_issue_create"], google_workspace: ["gmail_search", "gmail_send"], owner_channel: ["notify"] },
    // A recipe with no model of its own: its entry carries only its tools.
    routines: { "pr-digest": { tools: { github: ["github_issue_read"], owner_channel: ["notify"] } } },
  };
  const { adm, wake, origins, db } = setup({ grants: { "agent-1": researcher }, routineKey: (id) => ({ "r-digest": "pr-digest", "r-other": "other" })[id], routineKnown: (key) => ["pr-digest", "other"].includes(key) });
  const conns = { github: { tools: { read: ["github_issue_read"], write: ["github_issue_create"], destructive: [] } }, google_workspace: { tools: { read: ["gmail_search"], write: ["gmail_send"], destructive: [] } }, owner_channel: { tools: { read: [], write: ["notify"], destructive: [] } } };
  const whoami = createIdentity({
    grants: () => ({ "agent-1": researcher }), connections: () => ({}), jobcaps: () => ({ "gh-read": { connection: "github", tools: ["github_issue_create"] } }), secret: () => "s",
    job: (id) => { const r = db.prepare("SELECT agent, task, state, identifier, authority FROM jobs WHERE id = ?").get(id); return r && { ...r, state: "running", authority: JSON.parse(r.authority) }; },
  });
  const allowed = async (job, conn) => [...toolsFor(await whoami(mintToken("s", { kind: "job", agentId: "agent-1", issueId: job.task, job: job.id })), conn, conns[conn]).allowed].sort();

  // The recipe's run: GitHub reads and notify only; gmail_send, a GitHub write and the jobcap's write are refused.
  origins["task-1"] = { originKind: "routine_execution", originId: "r-digest" };
  const run = await adm.admit("acme-dispatch", req(wake("w1", "task-1", "agent-1", "routine:pr-digest")));
  assert.deepEqual(run.authority.tools, { github: ["github_issue_read"], owner_channel: ["notify"] });
  assert.deepEqual([run.authority.jobcaps, run.authority.scope], [[], "pr-digest"]);
  assert.equal(run.authority.web, false, "no web search unless the recipe declares it");
  assert.deepEqual(await allowed(run, "github"), ["github_issue_read"]);
  assert.deepEqual(await allowed(run, "google_workspace"), []);
  assert.deepEqual(run.authority.writes, [], "no write kind off a tool it doesn't hold");
  assert.deepEqual(run.authority.roles, [], "no role: what one opens lies outside its tools");

  // The same agent on its own task (and a routine without tools): its full grants.
  const own = await adm.admit("acme-dispatch", req(wake("w2", "task-2", "agent-1", "assigned")));
  assert.deepEqual(await allowed(own, "google_workspace"), ["gmail_search", "gmail_send"]);
  assert.deepEqual(await allowed(own, "github"), ["github_issue_create", "github_issue_read"]);
  assert.equal(own.authority.scope, undefined);
  assert.equal(own.authority.web, true);

  // A later job on the recipe run's task, its routine gone from the key map (the recipe removed): no tools, never full grants.
  db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(run.id);
  origins["task-1"] = { originKind: "routine_execution", originId: "r-gone" };
  const later = await adm.admit("acme-dispatch", req(wake("w3", "task-1", "agent-1", "comment")));
  assert.deepEqual([later.authority.tools, later.authority.jobcaps, later.authority.scope], [{}, [], "unresolved"]);
  assert.deepEqual(await allowed(later, "github"), []);

  // A run that fired before its recipe was removed (its wake names the key, setup no longer has it), with no earlier job: none.
  db.prepare("UPDATE jobs SET state = 'done'").run();
  origins["task-2"] = { originKind: "routine_execution", originId: "r-removed" };
  const queued = await adm.admit("acme-dispatch", req(wake("w5", "task-2", "agent-1", "routine:old-digest")));
  assert.deepEqual([queued.authority.tools, queued.authority.scope], [{}, "unresolved"]);

  // A recipe on an Engineer (compile refuses it): refused, never an Engineer's profile powers beside the recipe's tools.
  researcher.profile = "engineer";
  origins["task-2"] = { originKind: "routine_execution", originId: "r-digest" };
  db.prepare("UPDATE jobs SET state = 'done'").run();
  await assert.rejects(adm.admit("acme-dispatch", req(wake("w4", "task-2", "agent-1", "routine:pr-digest"))), (e) => e.code === "scoped-profile");
});

test("the platform's pause stops admission and the running jobs (ops.ts)", async () => {
  const { createOps } = await import("../src/ops.ts");
  let held = false;
  const { adm, wake, db, jobs } = setup({ paused: () => (held ? { kind: "instance" } : undefined) });
  const live = await adm.admit("acme-dispatch", req(wake("w1", "task-1", "agent-1")));
  const ops = createOps({
    db, key: () => "k", owner: async () => ({ status: 200, json: [] }), runtime: { stopWorkloads: async () => [], startWorkloads: async () => {} },
    live: () => (db.prepare("SELECT id FROM jobs WHERE state IN ('admitted', 'running')").all() as { id: string }[]).map((r) => r.id),
    stop: (id) => jobs.stopRunning({ job: id }, "platform"), signins: () => [], disconnect: async () => ({ status: 404 }), agents: () => [], today: () => ({ day: "d", month: "m", start: 0 }),
  });
  ops.startPaused(true);
  await ops.enforce();
  assert.equal(ops.paused(), true);
  assert.equal(db.prepare("SELECT state FROM jobs WHERE id = ?").get(live.id).state, "cancelled", "the running attempt is stopped");
  held = ops.paused();
  await assert.rejects(adm.admit("acme-dispatch", req(wake("w2", "task-2", "agent-1"))), (e) => e.code === "provider-paused" && /instance is paused by the platform/.test(e.message));
});

// The start answer tells its dispatcher the task's armed agent wait ended with this job, so a run a notice woke learns it must re-arm.
// Derived at the start from the fact log by task state's one rule (task-state.ts endsWaitAtJobStart), never written as a fact.
const armedWait = (facts, task, at, version = "w1") => facts.record({ type: "work.waiting", subject: `wait:${task}`, version, at, actor: "agent:acme-crew", task, data: { reason: "agent_wait", note: "PR acme/x#1", until: "2026-12-20T00:00:00.000Z" } });
const waitFact = (facts, task, type, at) => facts.record({ type, subject: `wait:${task}`, version: `${type}@${at}`, at, actor: "kernel", task, data: {} });
// A start's fact is subject `job:<id>` with the task beside it (jobs.ts), never on the wait's subject.
const jobStarted = (facts, task, at, id = "j-old") => facts.record({ type: "job.started", subject: `job:${id}`, version: "started", at, actor: "agent:acme-crew", task, data: {} });

test("the start answer says an armed agent wait ended for a notice-woken job, and not after work.resumed or a fresh wait", async () => {
  // Starts leave their jobs live (the fake launch starts nothing more): each agent's max_parallel is lifted to make room.
  const { adm, wake, facts, db } = setup({ grants: { "agent-1": { key: "acme-crew", tools: {}, models: ["acme/m1"], max_parallel: 5 }, "agent-2": { key: "acme-engineer", tools: {}, models: ["acme/m1"], max_parallel: 5 }, "agent-4": { key: "engineer", profile: "engineer", roles: ["kernel.platform-engineer"], tools: {}, max_parallel: 5 } } });
  const older = "2026-11-01T00:00:00.000Z";
  // Armed before this job's start: the answer says it ended.
  armedWait(facts, "task-1", older);
  assert.equal((await adm.admit("acme-dispatch", req(wake("w1", "task-1", "agent-1")))).wait_ended, true, "a notice-woken job ends the armed wait");

  // A wait ended by work.resumed (the owner moved the task to todo) no longer stands: the next start says nothing.
  armedWait(facts, "task-2", older);
  waitFact(facts, "task-2", "work.resumed", "2026-11-01T00:00:01.000Z");
  assert.equal((await adm.admit("acme-dispatch", req(wake("w2", "task-2", "agent-1")))).wait_ended, undefined, "a wait work.resumed ended is not ended again");

  // A fresh wait armed after a job start stands again: the next start says it ended.
  armedWait(facts, "task-3", older, "w-old");
  jobStarted(facts, "task-3", "2026-11-01T00:00:02.000Z");
  // Ended by that start (its fact is on the task, not the wait): the next start says nothing.
  assert.equal((await adm.admit("acme-dispatch", req(wake("w3", "task-3", "agent-2")))).wait_ended, undefined, "a job start on the task ended the older wait");
  armedWait(facts, "task-3", "2026-11-01T00:00:03.000Z", "w-new");
  assert.equal((await adm.admit("acme-dispatch", req(wake("w5", "task-5", "agent-2")))).wait_ended, undefined);
  // A fresh wait (a new episode, version keyed by its instant) on a free task: its notice-started job ends it too.
  armedWait(facts, "task-7", "2026-11-01T00:00:04.000Z", "w-later");
  assert.equal((await adm.admit("acme-dispatch", req(wake("w6", "task-7", "agent-4")))).wait_ended, true, "a wait armed after an earlier start stands again");

  // No wait at all: nothing to end.
  assert.equal((await adm.admit("acme-dispatch", req(wake("w4", "task-4", "agent-2")))).wait_ended, undefined);
});

test("the wait verdict is the start's, not the admission's: a wait armed while a box is got still counts", async () => {
  // A launch stands for boxes.ts: it gets the box, and only then does the start read the fact log. A comment's `task_wait` that
  // lands while the box is got must still end this start's wait, or the run is woken by a notice and never told to re-arm.
  const { adm, wake, facts } = setup();
  const job = adm.admit("acme-dispatch", { ...req(wake("w1", "task-1", "agent-1")), prompt: "plain", notice_prompt: "with the notice" });
  armedWait(facts, "task-1", "2026-11-01T00:00:05.000Z", "w-late");
  assert.equal((await job).wait_ended, true, "the wait armed before the start is ended by it, and the answer says so");
});

test("the dispatcher's notice prompt is passed to the launch, and the answer carries the launch's own wait verdict", async () => {
  // The verdict is the start's (`jobs.runAdmitted`, read inside the transaction that writes `job.started`); admission only hands
  // the launch both prompts and reports what the launch found. The start's own pick is proved where a real run starts (jobs.test.ts).
  const seen = [];
  const { adm, wake } = setup({ launch: async (job) => { seen.push({ noticePrompt: job.noticePrompt, noticeFullPrompt: job.noticeFullPrompt }); job.waitEnded = job.task === "task-1"; } });
  const job = await adm.admit("acme-dispatch", { ...req(wake("w1", "task-1", "agent-1")), prompt: "plain", notice_prompt: "with the notice", notice_full_prompt: "with the notice, full" });
  assert.deepEqual(seen, [{ noticePrompt: "with the notice", noticeFullPrompt: "with the notice, full" }], "the launch gets the notice variant too");
  assert.equal(job.wait_ended, true, "what the launch's start found is on the answer");
  const plain = await adm.admit("acme-dispatch", { ...req(wake("w2", "task-5", "agent-2")), prompt: "plain none", notice_prompt: "with the notice" });
  assert.equal(plain.wait_ended, undefined, "a start that found no armed wait answers nothing");
});
