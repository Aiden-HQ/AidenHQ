import { expect, test } from "bun:test";
import { createAgent, createTask, openIncidents, raiseIncident, resolveIncident, stalledIncidents, STALL_MS, type IncidentRaise } from "../../src/work/index.ts";
import { openCanaryTargets, settleCanary } from "../../src/runtime/index.ts";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// The one incident lifecycle (work/incidents.ts): one task per cause for the agent responsible, a replay is nothing, a
// recurrence is a line on the open task, and only the producer's own recovery of the newest episode closes it.
const fresh = sharedWorld(() => world());

const raise = (cause: string, episode: string, o: Partial<IncidentRaise> = {}): IncidentRaise => ({ cause, episode, title: `${cause} is down`, body: `${cause} stopped at ${episode}.`, ...o });

async function tasksOf(w: Awaited<ReturnType<typeof fresh>>, marker: string) {
  const { rows } = await w.db.owner.pool.query(
    `select t.id, t.number, t.status, t.assignee_agent_id, t.assignee_user_id,
            (select count(*)::int from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id and c.kind = 'notice') as notices
     from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
     where t.workspace_id = $1 and m.marker = $2 order by t.number`,
    [w.ws, marker],
  );
  return rows;
}

test("one task per cause: replay is nothing, a recurrence is one line, only the newest episode's recovery closes it", async () => {
  const w = await fresh();
  const cos = await w.tx((x) => createAgent(x, { key: "chief-of-staff", name: "Aiden", model: "m" }));
  const steward = await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  // Routed straight to the fleet's settler, with no monitoring module in the install.
  expect(await w.tx((x) => raiseIncident(x, "core:updater", raise("service:caddy", "100")))).toEqual({ state: "opened" });
  // The same episode again (a re-delivered spool entry, a re-run pass): nothing.
  expect(await w.tx((x) => raiseIncident(x, "core:updater", raise("service:caddy", "100")))).toEqual({ state: "replay" });
  // A later episode while the task is open: one notice on it, no second task.
  expect(await w.tx((x) => raiseIncident(x, "core:updater", raise("service:caddy", "200")))).toEqual({ state: "recurred" });
  let tasks = await tasksOf(w, "incident:core:updater|service:caddy");
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ status: "open", assignee_agent_id: steward, notices: 1 });
  // A recovery seen for the older episode never closes the newer recurrence.
  expect(await w.tx((x) => resolveIncident(x, "core:updater", { cause: "service:caddy", episode: "100", evidence: "running" }))).toBe("stale");
  // Another producer's recovery of a cause of the same name closes nothing either.
  expect(await w.tx((x) => resolveIncident(x, "monitoring", { cause: "service:caddy", episode: "200", evidence: "running" }))).toBe("none");
  expect(await w.tx((x) => openIncidents(x, "core:updater"))).toEqual([expect.objectContaining({ cause: "service:caddy", episode: "200" })]);
  expect(await w.tx((x) => resolveIncident(x, "core:updater", { cause: "service:caddy", episode: "200", evidence: "the caddy service is running again." }))).toBe("closed");
  tasks = await tasksOf(w, "incident:core:updater|service:caddy");
  expect(tasks[0]).toMatchObject({ status: "done", notices: 2 });
  expect(await w.tx((x) => openIncidents(x, "core:updater"))).toEqual([]);
  // A recurrence after recovery is a new task naming the last one; the settler off, it goes to the chief of staff.
  await w.db.owner.pool.query("update core.agents set enabled = false where id = $1", [steward]);
  expect(await w.tx((x) => raiseIncident(x, "core:updater", raise("service:caddy", "300")))).toEqual({ state: "opened" });
  tasks = await tasksOf(w, "incident:core:updater|service:caddy");
  expect(tasks).toHaveLength(2);
  expect(tasks[1]).toMatchObject({ status: "open", assignee_agent_id: cos });
  const body = (await w.db.owner.pool.query("select body from core.tasks where id = $1", [tasks[1]?.id])).rows[0]?.body;
  expect(body).toContain(`This happened before: task #${String(tasks[0]?.number)}`);
});

test("with no agent the owner gets the task and only a critical incident pages; a look-alike task is never closed by a resolve, and the producer key cannot collide", async () => {
  const w = await fresh();
  expect(await w.tx((x) => raiseIncident(x, "core:runners", raise("ci-runners:acme", "5")))).toEqual({ state: "opened" });
  const [t] = await tasksOf(w, "incident:core:runners|ci-runners:acme");
  expect(t).toMatchObject({ assignee_user_id: w.ownerId, status: "open" });
  const pages = async () => (await w.db.owner.pool.query("select count(*)::int as n from events.log where workspace_id = $1 and kind = 'notice.owner' and body->>'kind' = 'alert'", [w.ws])).rows[0]?.n;
  expect(await pages()).toBe(0);
  await w.tx((x) => raiseIncident(x, "core:updater", raise("service:kernel-db", "9", { severity: "critical" })));
  // A replay of the critical episode pages nothing more.
  await w.tx((x) => raiseIncident(x, "core:updater", raise("service:kernel-db", "9", { severity: "critical" })));
  expect(await pages()).toBe(1);
  const forged = await w.tx((x) => createTask(x, { title: "look-alike", assignee: { user: w.ownerId }, markers: ["incident:core:updater|disk:/"], by: w.owner, authority: "owner" }));
  expect(await w.tx((x) => resolveIncident(x, "core:updater", { cause: "disk:/", episode: "1", evidence: "free" }))).toBe("none");
  expect((await w.db.owner.pool.query("select status from core.tasks where id = $1", [forged])).rows[0]?.status).toBe("open");
  // `core` + `updater:x` and `core:updater` + `x` are two causes.
  await w.tx((x) => raiseIncident(x, "core", raise("updater:x", "1")));
  expect(await w.tx((x) => raiseIncident(x, "core:updater", raise("x", "1")))).toEqual({ state: "opened" });
});

test("the kernel's canary files a refused model once, keeps it open on a report that says nothing, and closes it when the model answers", async () => {
  const w = await fresh();
  await w.tx((x) => createAgent(x, { key: "chief-of-staff", name: "Aiden", model: "m" }));
  const base = { release: "core-1", checked: 1, costUsd: 0 };
  const refused = { ...base, problems: [{ model: "x/m", provider: "openrouter" as const, route: "responses" as const, status: 404, error: "no endpoints" }], ok: [] };
  await settleCanary(w.core.incidents, w.ws, refused);
  // The hourly recheck finds it refused again: the same incident, no recurrence line.
  await settleCanary(w.core.incidents, w.ws, { ...refused, release: "core-2" });
  expect(await openCanaryTargets(w.core.incidents, w.ws)).toEqual([{ model: "x/m", provider: "openrouter", route: "responses" }]);
  let [t] = await tasksOf(w, "incident:core:canary|model:openrouter:responses:x/m");
  expect(t).toMatchObject({ status: "open", notices: 0 });
  // A rate limit or a 5xx lists it neither refused nor ok: nothing closes.
  await settleCanary(w.core.incidents, w.ws, { ...base, problems: [], ok: [] });
  // Only an answer with output on that provider and route does.
  await settleCanary(w.core.incidents, w.ws, { ...base, problems: [], ok: [{ model: "x/m", provider: "chatgpt", route: "responses" }] });
  expect((await tasksOf(w, "incident:core:canary|model:openrouter:responses:x/m"))[0]?.status).toBe("open");
  await settleCanary(w.core.incidents, w.ws, { ...base, problems: [], ok: [{ model: "x/m", provider: "openrouter", route: "responses" }] });
  [t] = await tasksOf(w, "incident:core:canary|model:openrouter:responses:x/m");
  expect(t?.status).toBe("done");
  expect(await openCanaryTargets(w.core.incidents, w.ws)).toEqual([]);
});

// A stalled repair: woken once after an hour without progress, moved on once after another, owner last.
const MIN = 60_000;
const sweep = (w: Awaited<ReturnType<typeof fresh>>, minutes: number) => {
  w.clock.offsetMs = minutes * MIN;
  return stalledIncidents(w.core.store, { engine: w.core.engine, now: () => new Date(Date.now() + w.clock.offsetMs), attests: () => false });
};
const claims = async (w: Awaited<ReturnType<typeof fresh>>, task: string) =>
  (await w.q("select effect_key from core.effects where effect_key like $1 and effect_key not like '%|%' order by effect_key", [`incident-stall:${task}:%`])).map((r) => String(r.effect_key).split(":").slice(2).join(":"));
const holder = async (w: Awaited<ReturnType<typeof fresh>>, task: string) => (await w.q("select assignee_agent_id, assignee_user_id, status, labels from core.tasks where id = $1", [task]))[0];
async function incident(w: Awaited<ReturnType<typeof fresh>>, cause: string) {
  w.clock.offsetMs = 0;
  await w.tx((x) => raiseIncident(x, "core:updater", raise(cause, "1")));
  const [t] = await tasksOf(w, `incident:core:updater|${cause}`);
  const id = String(t?.id);
  await w.settled(id as never);
  return id;
}

test("a stalled repair is woken once, moved settler -> chief of staff -> owner once each, and then stops", async () => {
  const w = await fresh();
  const cos = await w.tx((x) => createAgent(x, { key: "chief-of-staff", name: "Aiden", model: "m" }));
  const steward = await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  const id = await incident(w, "service:a");
  expect(STALL_MS).toBe(60 * MIN);
  expect(await sweep(w, 30)).toBe(0);
  expect(await sweep(w, 61)).toBe(1);
  expect(await claims(w, id)).toEqual([`${steward}:wake`]);
  await w.settled(id as never, 2);
  // A replay of the pass changes nothing: the deadline restarts from the claim.
  expect(await sweep(w, 62)).toBe(0);
  expect(await sweep(w, 100)).toBe(0);
  expect(await sweep(w, 125)).toBe(1);
  expect(await claims(w, id)).toEqual([`${steward}:move`, `${steward}:wake`]);
  expect(await holder(w, id)).toMatchObject({ assignee_agent_id: cos });
  await w.settled(id as never, 3);
  // The new assignee starts at its own first stage; the previous holder's claims stay.
  expect(await sweep(w, 190)).toBe(1);
  await w.settled(id as never, 4);
  expect(await sweep(w, 255)).toBe(1);
  expect(await holder(w, id)).toMatchObject({ assignee_agent_id: null, assignee_user_id: w.ownerId, status: "open", labels: ["needs-response"] });
  expect(await claims(w, id)).toHaveLength(4);
  // The owner is the end of the line: nothing more is raised.
  expect(await sweep(w, 600)).toBe(0);
  expect(await claims(w, id)).toHaveLength(4);
});

test("a host sleep or a kernel boot gap leaves out of the stall, and a resolved incident closes", async () => {
  const w = await fresh();
  await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  const id = await incident(w, "service:b");
  const beat = (kind: string, minutes: number) =>
    w.q(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at)
       values ($1, now(), now() - interval '1 hour', 0, jsonb_build_array(jsonb_build_object('at', $2::timestamptz, 'kind', $3::text, 'ms', $4::bigint)), now() - interval '1 hour')
       on conflict (workspace_id) do update set events = excluded.events`,
      [w.ws, new Date(Date.now() + 61 * MIN), kind, minutes * MIN],
    );
  await beat("suspend", 30);
  expect(await sweep(w, 61)).toBe(0);
  await beat("boot", 30);
  expect(await sweep(w, 61)).toBe(0);
  expect(await claims(w, id)).toEqual([]);
  await w.q("delete from core.kernel_heartbeat where workspace_id = $1", [w.ws]);
  expect(await sweep(w, 61)).toBe(1);
  expect(await w.tx((x) => resolveIncident(x, "core:updater", { cause: "service:b", episode: "1", evidence: "recovered" }))).toBe("closed");
  expect((await holder(w, id))?.status).toBe("done");
  expect(await sweep(w, 300)).toBe(0);
});

test("a repair waiting on its own fact wait or an open child is not stalled; one that blocks other tasks is", async () => {
  const w = await fresh();
  const steward = await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  const waiting = await incident(w, "service:c");
  const blocking = await incident(w, "service:d");
  const parent = await incident(w, "service:e");
  await w.q("insert into core.fact_waits (workspace_id, task_id, source, key, label, agent_id) values ($1, $2, 's', 'k', 'l', $3)", [w.ws, waiting, steward]);
  await w.tx((x) => createTask(x, { title: "child", assignee: { user: w.ownerId }, parent: parent as never, by: w.owner, authority: "owner" }));
  const other = await w.tx((x) => createTask(x, { title: "blocked", assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
  await w.q("insert into core.task_blockers (workspace_id, task_id, blocker_id, authority) values ($1, $2, $3, 'owner')", [w.ws, other, blocking]);
  await sweep(w, 61);
  expect(await claims(w, waiting)).toEqual([]);
  expect(await claims(w, parent)).toEqual([]);
  expect(await claims(w, blocking)).toEqual([`${steward}:wake`]);
});
