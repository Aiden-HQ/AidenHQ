// /v1/cp/agent (cp.ts): a module acting for a kernel job reads with the agent's own key and writes only through the
// paperclip-events plugin's signed `post` action (the real one, services/paperclip-events/post.js, behind a fake Paperclip),
// on the tasks the kernel lets that job write on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createJobs } from "../src/jobs.ts";
import { ORIGIN } from "../../services/paperclip-events/post.js";
import { SELF_TAG } from "../src/wakes.ts";
import { post } from "../../services/paperclip-events/post.js";
import { kernel, moduleServer, pluginHost } from "./helpers.ts";

const ADA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", BO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", COS = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", EVE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const LEAD = "dddddddd-dddd-4ddd-8ddd-dddddddddddd", REP = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1", ENG = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
const STW = "ffffffff-ffff-4fff-8fff-ffffffffffff", SET = "ffffffff-ffff-4fff-8fff-fffffffffff1";
const OWN = "10000000-0000-4000-8000-000000000001", OTHER = "10000000-0000-4000-8000-000000000002", CHAT = "10000000-0000-4000-8000-000000000003";
const FLEET = "10000000-0000-4000-8000-000000000004", HANDED = "10000000-0000-4000-8000-000000000005", MINE = "10000000-0000-4000-8000-000000000006";
const ROUTINE = "10000000-0000-4000-8000-000000000007", ORPHAN = "10000000-0000-4000-8000-000000000008";
const TESS = "dddddddd-dddd-4ddd-8ddd-ddddddddddd3";
const FILED = "10000000-0000-4000-8000-000000000009", LOOP = "10000000-0000-4000-8000-00000000000a", CHASE = "10000000-0000-4000-8000-00000000000b";
const MODULE = "10000000-0000-4000-8000-00000000000c", OWNERS = "10000000-0000-4000-8000-00000000000d";
const FORM = "10000000-0000-4000-8000-00000000000e";
const KEYS = { "key-tess": TESS, "key-ada": ADA, "key-cos": COS, "key-lead": LEAD, "key-stw": STW, "key-set": SET };

async function setup(t, { projects } = {}) {
  const h = pluginHost({
    [OWN]: { id: OWN, identifier: "WOR-1", status: "in_progress", assigneeAgentId: ADA, companyId: "co", parentId: null },
    [OTHER]: { id: OTHER, identifier: "WOR-2", status: "in_progress", assigneeAgentId: BO, companyId: "co", parentId: null },
    [CHAT]: { id: CHAT, identifier: "WOR-3", status: "todo", assigneeAgentId: BO, companyId: "co", parentId: null },
    [FLEET]: { id: FLEET, identifier: "WOR-4", status: "todo", assigneeAgentId: null, companyId: "co", parentId: null },
    // An agent's task it handed back to the owner (task_handoff), and a task the owner made for themselves.
    [HANDED]: { id: HANDED, identifier: "WOR-5", status: "todo", assigneeAgentId: null, assigneeUserId: "u-owner", createdByAgentId: BO, companyId: "co", parentId: null },
    [MINE]: { id: MINE, identifier: "WOR-6", status: "todo", assigneeAgentId: BO, createdByUserId: "u-owner", companyId: "co", parentId: null },
    // A routine run: woken by its routine, so no agent made it, and held by the agent the routine runs as. Another such run
    // that nobody holds (an unpolled routine) is not settler-routeable: there is no agent to hand it to.
    [ROUTINE]: { id: ROUTINE, identifier: "WOR-7", status: "in_progress", assigneeAgentId: BO, originKind: "routine_execution", companyId: "co", parentId: null },
    [ORPHAN]: { id: ORPHAN, identifier: "WOR-8", status: "in_progress", assigneeAgentId: null, originKind: "routine_execution", companyId: "co", parentId: null },
    // Owner tasks agents filed: one Ada filed, and a waiting-on task with Eve's chaser part under it.
    [FILED]: { id: FILED, identifier: "WOR-9", status: "todo", assigneeAgentId: null, assigneeUserId: "u-owner", createdByAgentId: ADA, companyId: "co", parentId: null },
    [LOOP]: { id: LOOP, identifier: "WOR-10", status: "todo", assigneeAgentId: null, assigneeUserId: "u-owner", createdByAgentId: BO, companyId: "co", parentId: null },
    [CHASE]: { id: CHASE, identifier: "WOR-11", status: "todo", assigneeAgentId: null, assigneeUserId: "u-owner", createdByAgentId: TESS, companyId: "co", parentId: LOOP },
    // A module's task (modtasks.ts): filed through the owner's client, so the control plane records `createdByUserId` and no
    // creator agent, held by an agent; and the same, with a `task_filers` row that says the owner made it.
    [MODULE]: { id: MODULE, identifier: "WOR-12", status: "todo", assigneeAgentId: BO, createdByUserId: "u-owner", companyId: "co", parentId: null },
    [OWNERS]: { id: OWNERS, identifier: "WOR-13", status: "todo", assigneeAgentId: BO, createdByUserId: "u-owner", companyId: "co", parentId: null },
    // A module's task filed for the owner (`owner: true`): its `task_filers` row is the module's too, but the owner holds it.
    [FORM]: { id: FORM, identifier: "WOR-14", status: "todo", assigneeAgentId: null, assigneeUserId: "u-owner", createdByUserId: "u-owner", companyId: "co", parentId: null },
  });
  const plugin = [];
  let k, jobs, failPost = 0, failBody = "";
  // The module's tool makes the control-plane call its arguments name, for the caller it serves.
  const todo = await moduleServer(t, { key: "todo-key", tools: ["act"], answer: async (msg, req) => {
    const { method = "POST", path, body, twice } = msg.params.arguments;
    // `twice`: the module retries the same write within its call (a lost answer): one op, written once.
    if (twice) await fetch(`${k.url}/v1/cp/agent${path}`, { method, headers: { authorization: "Bearer todo-key", "x-aidenhq-caller": req.headers["x-aidenhq-caller"], "content-type": "application/json" }, body: JSON.stringify(body) });
    const r = await fetch(`${k.url}/v1/cp/agent${path}`, { method, headers: { authorization: "Bearer todo-key", "x-aidenhq-caller": req.headers["x-aidenhq-caller"], "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { content: [{ type: "text", text: JSON.stringify({ status: r.status, json: await r.json() }) }] };
  } });
  const tool = { todo: ["act"] };
  // `finished`: every job cp.ts marks through selfFinished, beside the real store's record (checked on JobView).
  const finished = [];
  const jobsApi = { task: async (id) => h.issues[id], selfFinished: (id, mark) => (finished.push(id), jobs?.selfFinished(id, mark)) };
  k = await kernel(t, {
    jobs: jobsApi,
    projects,
    settings: { fleet_issues: "WOR-4" },
    agents: { ada: { id: ADA, task: OWN }, cos: { id: COS, task: OWN }, steward: { id: STW, task: OWN }, settler: { id: SET, task: OWN }, lead: { id: LEAD, task: OWN }, eve: { id: EVE, task: OWN }, tess: { id: TESS, task: OWN } },
    grants: { [ADA]: { key: "ada", tools: tool, delegate_to: ["bo"] }, [BO]: { key: "bo", chat_task: CHAT }, [COS]: { key: "cos", roles: ["kernel.fleet-admin"], tools: tool }, [STW]: { key: "fleet-audit", roles: ["kernel.fleet-audit"], tools: tool }, [SET]: { key: "fleet-steward", roles: ["kernel.fleet-audit", "kernel.fleet-settle"], tools: tool }, [EVE]: { key: "eve", tools: tool }, [TESS]: { key: "tess", tools: tool }, [LEAD]: { key: "lead", tools: tool }, [REP]: { key: "rep", reports_to: "lead" }, [ENG]: { key: "eng", profile: "engineer" } },
    secrets: { [`paperclip-agents/${TESS}`]: "key-tess", todo_service_key: "todo-key", [`paperclip-agents/${ADA}`]: "key-ada", [`paperclip-agents/${COS}`]: "key-cos", [`paperclip-agents/${STW}`]: "key-stw", [`paperclip-agents/${SET}`]: "key-set", [`paperclip-agents/${LEAD}`]: "key-lead", paperclip_post_key: "post-key" },
    connections: { todo: { url: `${todo.url}/mcp`, auth_secret: "todo_service_key", module: "todo", returns: "trusted", tools: { read: [], write: ["act"], destructive: [] } } },
    onControl: async (req, body, auth) => {
      const me = KEYS[auth];
      // Ada's Paperclip record claims the role and a chief-of-staff name; only the grants table's roles count.
      if (req.url === "/api/agents/me") return me ? { body: { id: me, companyId: "co", name: me === ADA ? "chief-of-staff" : undefined, metadata: me === ADA ? { roles: ["kernel.fleet-admin"] } : undefined } } : { status: 401, body: {} };
      if (req.url === "/api/companies/co") return { body: { id: "co", defaultResponsibleUserId: "u-owner" } };
      if (req.url.startsWith("/api/companies/co/issues?")) { const parent = new URL(req.url, "http://x").searchParams.get("parentId"); return { body: Object.values(h.issues).filter((i) => i.parentId === parent) }; }
      const ref = /^\/api\/issues\/([^/?]+)$/.exec(req.url)?.[1];
      if (ref && req.method === "GET") { const i = Object.values(h.issues).find((x) => x.id === decodeURIComponent(ref) || x.identifier === decodeURIComponent(ref)); return i ? { body: i } : { status: 404, body: {} }; }
      if (req.url === "/api/plugins/aidenhq.events/actions/post") {
        // `failPost`: the first post's answer is lost (a 5xx the kernel treats as unknown), so the same write is retried;
        // `failBody` is the plugin's own error, as Paperclip's action route relays a throw.
        if (failPost) return (failPost--, { status: 503, body: failBody ? { error: failBody } : {} });
        const b = JSON.parse(body);
        plugin.push(b.params);
        return { body: { data: await post(h.ctx, { ...b.params, companyId: b.companyId, renderEnvironment: null }, { actor: { type: "agent", agentId: me, runId: null }, companyId: b.companyId }, "post-key") } };
      }
      if (req.method !== "GET") return { status: 500, body: { error: "a write past the plugin" } };
    },
  });
  jobs = createJobs({ db: k.records.db, cfg: {}, cp: {}, mayDispatch: () => false, log: () => {}, boxWrap: "" });
  // The kernel's own filing record: a module names the task it made (modtasks.ts, admission.ts, main.ts).
  const file = k.records.db.prepare("INSERT INTO task_filers (task, filer) VALUES (?, ?)");
  file.run(MODULE, "module:ship");
  file.run(OWNERS, "owner");
  file.run(FORM, "module:intake");
  const insert = k.records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, routine) VALUES (?, 'dispatch', ?, ?, 'codex', 1, '', '', 0, '[]', 0, 0, 'running', 'digest')");
  insert.run("job-1", ADA, OWN);
  // The live job the caller's token is minted for (helpers.ts mints `job-${alias}`): its finish is what cp.ts marks.
  insert.run("job-ada", ADA, OWN);
  const act = async (who, method, path, body, twice = false) => JSON.parse((await (await k.call("todo", who, { method: "tools/call", params: { name: "act", arguments: { method, path, body, twice } } })).json()).result.content[0].text);
  return { k, h, act, plugin, finished, jobs, failFirstPost: () => (failPost = 1), failFirstPostWith: (error) => (failPost = 1, failBody = error) };
}

test("a job writes on its own task and the tasks it created, as its agent through the plugin; another agent's task is refused", async (t) => {
  const { k, h, act, plugin } = await setup(t);
  // Its own task, by identifier: a comment (tagged: it wakes nobody) and a status, as the agent.
  let r = await act("ada", "POST", "/api/issues/WOR-1/comments", { body: "Looking into it." });
  assert.equal(r.status, 201);
  assert.equal(h.comments[0].authorAgentId, ADA);
  assert.equal(r.json.id, h.comments[0].id);
  assert.ok(SELF_TAG.test(h.comments[0].body));
  r = await act("ada", "PATCH", "/api/issues/WOR-1", { status: "blocked", blockedByIssueIds: [OTHER], comment: "Waiting on WOR-2." });
  assert.deepEqual([r.status, r.json.status, h.issues[OWN].blockedBy], [200, "blocked", [OTHER]]);
  // Another agent's task: refused before the plugin, naming whom to ask.
  const before = plugin.length;
  r = await act("ada", "POST", "/api/issues/WOR-2/comments", { body: "Do it my way." });
  assert.equal(r.status, 403);
  assert.match(r.json.error.message, /WOR-2 isn't yours to change: ask its assignee \(bo\) or the Fleet Steward/);
  assert.equal((await act("ada", "PATCH", "/api/issues/WOR-2", { status: "cancelled" })).status, 403);
  assert.equal(plugin.length, before);
  // A child it creates, delegated (bo is in its delegate_to): created by the agent under its task, once however often the
  // module retries the write within its call.
  const child = { title: "Check the numbers", description: "Please.", parentId: OWN, assigneeAgentId: BO, status: "todo", idempotencyKey: "check:1" };
  r = await act("ada", "POST", "/api/companies/co/issues", child, true);
  assert.deepEqual([r.status, r.json.deduplicated], [201, true]);
  const kid = h.issues[r.json.id];
  assert.equal(Object.values(h.issues).filter((i) => i.title === child.title).length, 1);
  assert.deepEqual([kid.parentId, kid.assigneeAgentId, kid.createdByAgentId, kid.originKind], [OWN, BO, ADA, ORIGIN]);
  // Never to an agent outside its delegate_to, nor to a user but the owner; a top-level task for the owner, with labels.
  r = await act("ada", "POST", "/api/companies/co/issues", { title: "Ask the chief", parentId: OWN, assigneeAgentId: COS });
  assert.equal(r.status, 409);
  assert.match(r.json.error.message, /delegates to/);
  assert.equal((await act("ada", "POST", "/api/companies/co/issues", { title: "For someone", assigneeUserId: "u-other" })).status, 403);
  // Every open task has a holder: a task for nobody is refused.
  r = await act("ada", "POST", "/api/companies/co/issues", { title: "For nobody" });
  assert.deepEqual([r.status, /every open task has a holder/.test(r.json.error.message)], [400, true]);
  // One rule, in the kernel (delegateIds): with no delegate_to the chief of staff delegates to anyone in its company, a lead to its
  // direct reports and the Engineers, and the lead is refused for an agent that isn't its own.
  const give = (who, to) => act(who, "POST", "/api/companies/co/issues", { title: "Take this", assigneeAgentId: to, status: "todo" });
  for (const to of [BO, REP, ENG]) assert.equal((await give("cos", to)).status, 201);
  for (const to of [REP, ENG, COS]) assert.equal((await give("lead", to)).status, 201); // the chief of staff too: what only it changes is asked of it
  r = await give("lead", BO);
  assert.equal(r.status, 409);
  assert.match(r.json.error.message, /delegates to/);
  r = await act("ada", "POST", "/api/companies/co/issues", { title: "Read this", assigneeUserId: "u-owner", labelIds: [OTHER], priority: "low" });
  assert.equal(r.status, 201);
  assert.deepEqual([h.issues[r.json.id].parentId, h.issues[r.json.id].assigneeUserId, h.issues[r.json.id].labelIds], [undefined, "u-owner", [OTHER]]);
  // A follow-up on the child it delegated: written, and tagged so it wakes the child's assignee.
  r = await act("ada", "POST", `/api/issues/${kid.identifier}/comments`, { body: "Also the totals." });
  assert.equal(r.status, 201);
  assert.ok(!SELF_TAG.test(h.comments.at(-1).body) && /<!-- aidenhq:op=/.test(h.comments.at(-1).body));
  // Done is for its own task only (the finish gate's), never a task it delegated.
  r = await act("ada", "PATCH", `/api/issues/${kid.id}`, { status: "done" });
  assert.equal(r.status, 403);
  assert.match(r.json.error.message, /only this job's own task is finished here/);
  // Handing its own task back names the owner: to nobody is refused, to the owner is written.
  r = await act("ada", "PATCH", "/api/issues/WOR-1", { assigneeAgentId: null, status: "todo" });
  assert.deepEqual([r.status, /handing a task back names the owner/.test(r.json.error.message)], [400, true]);
  r = await act("ada", "PATCH", "/api/issues/WOR-1", { assigneeAgentId: null, assigneeUserId: "u-owner", status: "todo" });
  assert.equal(r.status, 200);
});

test("the fleet settler routes a routine run held by another agent, and is refused only where its scope ends", async (t) => {
  const { h, act } = await setup(t);
  // A routine run, held by an agent: routed back to that agent, as a settler routes an agent-made task.
  let r = await act("settler", "PATCH", "/api/issues/WOR-7", { status: "todo", assigneeAgentId: BO });
  assert.deepEqual([r.status, r.json.status, h.issues[ROUTINE].status, h.issues[ROUTINE].assigneeAgentId], [200, "todo", "todo", BO]);
  // Its scope is settling's: the status, the holder and the blockers, never the task's title.
  r = await act("settler", "PATCH", "/api/issues/WOR-7", { title: "Renamed" });
  assert.deepEqual([r.status, /a settler changes another agent's task's status, holder \(an agent\) and blockers only; not title/.test(r.json.error.message)], [403, true]);
  // The owner's own task stays the owner's, and a person's task is no settler's to move.
  r = await act("settler", "PATCH", "/api/issues/WOR-6", { status: "todo", assigneeAgentId: ADA });
  assert.deepEqual([r.status, /it is the owner's own task/.test(r.json.error.message)], [403, true]);
  assert.equal(h.issues[MINE].assigneeAgentId, BO);
  // A routine run nobody holds names that state, and is not routed to a settler's guess at an agent.
  r = await act("settler", "PATCH", "/api/issues/WOR-8", { status: "todo", assigneeAgentId: ADA });
  assert.deepEqual([r.status, /it has no agent to hold it/.test(r.json.error.message)], [403, true]);
  // A settler's refusal never sends it to ask itself.
  assert.ok(!/Fleet Steward/.test(r.json.error.message));
  // A non-settler's refusal still names whom to ask.
  r = await act("ada", "PATCH", "/api/issues/WOR-2", { status: "cancelled" });
  assert.match(r.json.error.message, /WOR-2 isn't yours to change: ask its assignee \(bo\) or the Fleet Steward to pass it on/);
});

test("the fleet settler settles a module's task (task_filers module:*), never a person's own", async (t) => {
  const { h, act } = await setup(t);
  // A module files through the owner's client, so the task carries `createdByUserId`; its `task_filers` row is what says a
  // module made it, and the settler routes it as it routes an agent's task.
  let r = await act("settler", "PATCH", "/api/issues/WOR-12", { status: "todo", assigneeAgentId: ADA });
  assert.deepEqual([r.status, h.issues[MODULE].assigneeAgentId], [200, ADA]);
  // A person's own task has no module row (and one whose row says `owner` is the owner's own too): refused as before.
  r = await act("settler", "PATCH", "/api/issues/WOR-13", { status: "todo", assigneeAgentId: ADA });
  assert.deepEqual([r.status, /it is the owner's own task/.test(r.json.error.message)], [403, true]);
  assert.equal(h.issues[OWNERS].assigneeAgentId, BO);
  r = await act("settler", "PATCH", "/api/issues/WOR-6", { status: "todo", assigneeAgentId: ADA });
  assert.deepEqual([r.status, /it is the owner's own task/.test(r.json.error.message)], [403, true]);
  assert.equal(h.issues[MINE].assigneeAgentId, BO);
  // A module's task filed for the owner stays the owner's: only a module task an agent holds is the settler's to route.
  r = await act("settler", "PATCH", "/api/issues/WOR-14", { status: "todo", assigneeAgentId: ADA });
  assert.deepEqual([r.status, /it is the owner's own task/.test(r.json.error.message)], [403, true]);
  assert.equal(h.issues[FORM].assigneeUserId, "u-owner");
  // Settling moves open work only: a closed module task stays closed.
  h.issues[MODULE] = { ...h.issues[MODULE], status: "done" };
  r = await act("settler", "PATCH", "/api/issues/WOR-12", { status: "todo", assigneeAgentId: BO });
  assert.deepEqual([r.status, /is done: a settler moves open work only/.test(r.json.error.message)], [409, true]);
});

test("a fleet settler closes an agent's part of the owner's task once the owner closed that task, and the task itself only on evidence", async (t) => {
  const { h, act } = await setup(t);
  // The owner's task, and Bo's part of it the board made as the owner, parked on the owner's reply.
  const TASK = "10000000-0000-4000-8000-0000000000a1", PART = "10000000-0000-4000-8000-0000000000a2";
  h.issues[TASK] = { id: TASK, identifier: "WOR-21", status: "in_progress", assigneeAgentId: null, assigneeUserId: "u-owner", createdByUserId: "u-owner", companyId: "co", parentId: null };
  h.issues[PART] = { id: PART, identifier: "WOR-22", status: "backlog", assigneeAgentId: BO, createdByUserId: "u-owner", companyId: "co", parentId: TASK };
  // While the owner's task is open, the part waits on them: no settler's to move.
  let r = await act("settler", "PATCH", "/api/issues/WOR-22", { status: "cancelled", comment: "Stale." });
  assert.deepEqual([r.status, h.issues[PART].status], [403, "backlog"]);
  // Closed: nobody waits on the part any more, and the settler cancels it.
  h.issues[TASK].status = "done";
  r = await act("settler", "PATCH", "/api/issues/WOR-22", { status: "cancelled", comment: "The owner closed WOR-21." });
  assert.deepEqual([r.status, h.issues[PART].status], [200, "cancelled"]);
  // The owner's task itself is no settler's to move, but any agent closes it on evidence (owner, 2026-11-29): no other change.
  h.issues[TASK].status = "in_progress";
  r = await act("settler", "PATCH", "/api/issues/WOR-21", { status: "in_review", comment: "Stale." });
  assert.deepEqual([r.status, h.issues[TASK].status], [403, "in_progress"]);
  r = await act("settler", "PATCH", "/api/issues/WOR-21", { status: "cancelled", comment: "Stale." });
  assert.deepEqual([r.status, h.issues[TASK].status], [200, "cancelled"]);
});

test("the chief of staff comments on any task of its company, heard by that task's agent, and nothing more", async (t) => {
  const { h, act } = await setup(t);
  let r = await act("cos", "POST", "/api/issues/WOR-2/comments", { body: "The owner asks for the summary by noon." });
  assert.equal(r.status, 201);
  assert.equal(h.comments.at(-1).authorAgentId, COS);
  assert.ok(!SELF_TAG.test(h.comments.at(-1).body), "the task's agent hears it (dispatch: the chief of staff's words start work)");
  assert.equal((await act("cos", "PATCH", "/api/issues/WOR-2", { status: "cancelled" })).status, 403);
  assert.equal((await act("cos", "PATCH", "/api/issues/WOR-2", { comment: "Also: keep it short." })).status, 200);
  // Ada isn't the chief of staff: her Paperclip metadata and name say so, her grants don't.
  assert.equal((await act("ada", "PATCH", "/api/issues/WOR-2", { comment: "Hello." })).status, 403);
  assert.equal((await act("ada", "POST", "/api/issues/WOR-2/comments", { body: "Hello." })).status, 403);
});

test("no control-plane identity, no call: a caller whose agent the kernel holds no key for is refused before anything runs", async (t) => {
  const { act, plugin } = await setup(t);
  for (const [m, p, b] of [["GET", "/api/issues/WOR-1"], ["PATCH", "/api/issues/WOR-1", { status: "done" }], ["POST", "/api/companies/co/issues", { title: "x" }]]) {
    const r = await act("eve", m, p, b);
    assert.equal(r.status, 403);
    assert.match(r.json.error.message, /no control-plane identity/);
  }
  assert.equal(plugin.length, 0);
});

test("a task's project: named by the agent, else its parent's, else that of the job's own task", async (t) => {
  const P = (n) => `90000000-0000-4000-8000-00000000000${n}`;
  const named = [];
  const projects = {
    serial: (f) => f(),
    named: async (co, name) => (named.push([co, name]), name === "Hiring" ? P(2) : P(3)),
  };
  const { h, act } = await setup(t, { projects });
  h.issues[OWN].projectId = P(1);
  // A sub-task with no project takes its parent's; a top-level task the job files takes its own task's.
  let r = await act("ada", "POST", "/api/companies/co/issues", { title: "Part one", parentId: OWN, assigneeAgentId: BO, status: "todo" });
  assert.equal(h.issues[r.json.id].projectId, P(1));
  r = await act("ada", "POST", "/api/companies/co/issues", { title: "For the owner", assigneeUserId: "u-owner" });
  assert.equal(h.issues[r.json.id].projectId, P(1));
  // A named project wins, resolved by the kernel in the task's company; a change names one too.
  r = await act("ada", "POST", "/api/companies/co/issues", { title: "Screen candidates", parentId: OWN, assigneeAgentId: BO, project: "Hiring" });
  assert.equal(h.issues[r.json.id].projectId, P(2));
  r = await act("ada", "PATCH", "/api/issues/WOR-1", { project: "Infra" });
  assert.deepEqual([r.status, h.issues[OWN].projectId], [200, P(3)]);
  assert.deepEqual(named, [["co", "Hiring"], ["co", "Infra"]]);
});

test("the evidence close: an owner task an agent filed is closed by any agent, citing evidence; so is one the owner made", async (t) => {
  const { h, act } = await setup(t);
  // Done needs cited evidence; with it, the maker closes the owner's task and labels it.
  let r = await act("ada", "PATCH", "/api/issues/WOR-9", { status: "done", comment: "Answered in Slack." });
  assert.deepEqual([r.status, /cites its evidence/.test(r.json.error.message)], [400, true]);
  r = await act("ada", "PATCH", "/api/issues/WOR-9", { status: "done", title: "x", comment: "Answered: https://example.com/t/1" });
  assert.equal(r.status, 403);
  r = await act("ada", "PATCH", "/api/issues/WOR-9", { status: "done", labelIds: [OTHER], comment: "Answered in Slack: https://example.com/t/1" });
  assert.deepEqual([r.status, h.issues[FILED].status, h.issues[FILED].labelIds], [200, "done", [OTHER]]);
  // Any agent closes one another agent filed, on its evidence (owner, 2026-11-29): no filer-only boundary.
  r = await act("ada", "PATCH", "/api/issues/WOR-10", { status: "done", comment: "Delivered: https://example.com/d" });
  assert.deepEqual([r.status, h.issues[LOOP].status], [200, "done"]);
  // A settler cancels a filed duplicate with a reason.
  r = await act("settler", "PATCH", "/api/issues/WOR-5", { status: "cancelled", comment: "Duplicate of WOR-9." });
  assert.deepEqual([r.status, h.issues[HANDED].status], [200, "cancelled"]);
  // A task the owner made and holds is closed the same way (owner, 2026-11-29); one an agent holds is not this path.
  assert.equal((await act("ada", "PATCH", "/api/issues/WOR-6", { status: "done", comment: "Done: https://example.com" })).status, 403);
  h.issues[MINE] = { ...h.issues[MINE], assigneeAgentId: null, assigneeUserId: "u-owner" };
  r = await act("ada", "PATCH", "/api/issues/WOR-6", { status: "done", comment: "Done: https://example.com" });
  assert.deepEqual([r.status, h.issues[MINE].status], [200, "done"]);
});

test("a job's own `task_finish` marks the job; another task's close, or a cancelled one, does not", async (t) => {
  const { h, act, finished, jobs } = await setup(t);
  const view = () => jobs.get("dispatch", "job-ada");
  // Its own task, closed `done` by the job: the job is marked (cp.ts selfFinished), and JobView reports it.
  let r = await act("ada", "PATCH", "/api/issues/WOR-1", { status: "done", comment: "Done." });
  assert.equal(r.status, 200);
  assert.deepEqual(finished, ["job-ada"], "the job's own finish is recorded");
  assert.equal((await view()).selfFinished, true, "JobView exposes the job's own finish");
  // A different task the job's agent holds (an orphaned routine run): closed, but not this job's own, so no mark.
  Object.assign(h.issues[ROUTINE], { status: "in_progress", assigneeAgentId: ADA });
  r = await act("ada", "PATCH", `/api/issues/${ROUTINE}`, { status: "done", comment: "Done." });
  assert.equal(r.status, 200);
  assert.deepEqual(finished, ["job-ada"], "another task's close is not this job's finish");
  assert.equal((await view()).selfFinished, true, "still just its own finish");
  // A `cancelled` close is not a finish either.
  Object.assign(h.issues[OTHER], { status: "in_progress", assigneeAgentId: ADA });
  r = await act("ada", "PATCH", `/api/issues/${OTHER}`, { status: "cancelled" });
  assert.equal(r.status, 200);
  assert.deepEqual(finished, ["job-ada"], "a cancelled task is not a finish");
});

test("a done the owner's close left in place is not marked: the job did not close the task", async (t) => {
  const { h, act, finished, jobs } = await setup(t);
  // The owner closed the task while its run still went on; the run's own task_finish then finds it done and changes no status.
  Object.assign(h.issues[OWN], { status: "done" });
  const r = await act("ada", "PATCH", "/api/issues/WOR-1", { status: "done", comment: "Done." });
  assert.equal(r.status, 200);
  assert.deepEqual(finished, [], "no close of this job's: nothing is marked");
  assert.equal((await jobs.get("dispatch", "job-ada")).selfFinished, false, "so its reply is still dropped as a closed task's");
});

test("a task the owner cancelled is not marked self-finished: its close was not this job's", async (t) => {
  const { h, act, finished, jobs } = await setup(t);
  // The owner cancelled the task while its run still went on; the run's own task_finish then finds it cancelled (no status transition).
  Object.assign(h.issues[OWN], { status: "cancelled" });
  const r = await act("ada", "PATCH", "/api/issues/WOR-1", { status: "done", comment: "Done." });
  assert.equal(r.status, 200);
  assert.deepEqual(finished, [], "a cancelled task's close is not this job's finish");
  assert.equal((await jobs.get("dispatch", "job-ada")).selfFinished, false, "so its reply is still dropped as a cancelled task's");
});

test("a finish whose first answer was lost is still marked: the retry a later call makes reads its pending note", async (t) => {
  const { h, act, finished, jobs, failFirstPost } = await setup(t);
  failFirstPost();   // the first write's outcome is unknown (a 5xx): cp.ts holds its key and tells the caller to retry
  const body = { status: "done", comment: "Done." };
  assert.equal((await act("ada", "PATCH", "/api/issues/WOR-1", body)).status, 502);
  assert.equal(h.issues[OWN].status, "in_progress", "the first write never landed");
  // A later call of the same write: the held key's pending note marks the job even though the plugin doesn't run again.
  const r = await act("ada", "PATCH", "/api/issues/WOR-1", body);
  assert.equal(r.status, 200, "the retry reads the held write");
  assert.equal((await jobs.get("dispatch", "job-ada")).selfFinished, true, "the job is marked on the retry, not only on the first try");
});

test("a plugin 5xx carries the plugin's error text into cp.ts's 502 and stays retryable", async (t) => {
  const { h, act, failFirstPostWith } = await setup(t);
  failFirstPostWith("updating the task failed: the database is locked");
  const r = await act("ada", "PATCH", "/api/issues/WOR-1", { status: "in_progress", comment: "Working." });
  assert.equal(r.status, 502);
  assert.equal(r.json.error.type, "unknown", "still an unknown outcome dispatch retries");
  assert.match(r.json.error.message, /the database is locked/);
  // The same write on a later call is retried and lands.
  const again = await act("ada", "PATCH", "/api/issues/WOR-1", { status: "in_progress", comment: "Working." });
  assert.equal(again.status, 200);
  assert.equal(h.comments.at(-1).body.split("\n")[0], "Working.");
});

test("a `done` the plugin refuses clears the mark: the task stays open, and an owner's later close is still theirs", async (t) => {
  const { h, act, finished, jobs } = await setup(t);
  const view = () => jobs.get("dispatch", "job-ada");
  const update = h.ctx.issues.update;
  // Paperclip refuses a close it cannot make (unresolved blockers): no close landed, so the mark set before the write must go.
  h.ctx.issues.update = async () => { throw new Error("Issue is blocked by unresolved blockers"); };
  const r = await act("ada", "PATCH", "/api/issues/WOR-1", { status: "done", comment: "Done." });
  assert.equal(r.status, 409, "the refusal is the caller's");
  assert.equal(h.issues[OWN].status, "in_progress", "the task never closed");
  assert.equal((await view()).selfFinished, false, "a definitive refusal clears the mark");
  h.ctx.issues.update = update;
  // A later close of that task, by anyone, now stops the run as any other close does.
  assert.equal((await act("ada", "PATCH", "/api/issues/WOR-1", { status: "done", comment: "Done." })).status, 200);
  assert.deepEqual(finished, ["job-ada", "job-ada", "job-ada"], "marked, cleared, marked again on the close that landed");
  assert.equal((await view()).selfFinished, true);
});

test("a source marker is appended by the task's filer, never by another agent", async (t) => {
  const { h, act } = await setup(t);
  // Ada filed WOR-9. Tess did not: a marker-only PATCH is not a source append, and the normal scope refuses it.
  assert.equal((await act("ada", "PATCH", "/api/issues/WOR-9", { description: "Asked in the meeting." })).status, 200);
  assert.equal((await act("tess", "PATCH", "/api/issues/WOR-9", { description: "Asked in the meeting.\n\n<!-- source:slack:C1:123.456 -->" })).status, 403);
  assert.equal((await act("tess", "PATCH", "/api/issues/WOR-9", { description: "Asked in the meeting.\n\nHello" })).status, 403);
  assert.equal((await act("tess", "PATCH", "/api/issues/WOR-9", { status: "cancelled", description: "Asked in the meeting.\n\n<!-- source:slack:C1:1 -->" })).status, 403);
  // Ada filed it: the marker-only append is hers, and it is the only thing the source scope adds.
  const r = await act("ada", "PATCH", "/api/issues/WOR-9", { description: "Asked in the meeting.\n\n<!-- source:slack:C1:123.456 -->" });
  assert.deepEqual([r.status, h.issues[FILED].description], [200, "Asked in the meeting.\n\n<!-- source:slack:C1:123.456 -->"]);
  // The owner's own task is not this path.
  assert.equal((await act("tess", "PATCH", "/api/issues/WOR-6", { description: "<!-- source:slack:C1:1 -->" })).status, 403);
});
