import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createAgent, createTask, openIncidents, raiseIncident, resolveIncident, type IncidentRaise } from "../../src/work/index.ts";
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

test("a task an agent filed with the same marker is never closed by a resolve, and the producer key cannot collide", async () => {
  const w = await fresh();
  await w.tx((x) => createAgent(x, { key: "chief-of-staff", name: "Aiden", model: "m" }));
  const forged = await w.tx((x) => createTask(x, { title: "look-alike", assignee: { user: w.ownerId }, markers: ["incident:core:updater|disk:/"], by: w.owner, authority: "owner" }));
  expect(await w.tx((x) => resolveIncident(x, "core:updater", { cause: "disk:/", episode: "1", evidence: "free" }))).toBe("none");
  expect((await w.db.owner.pool.query("select status from core.tasks where id = $1", [forged])).rows[0]?.status).toBe("open");
  // `core` + `updater:x` and `core:updater` + `x` are two causes.
  await w.tx((x) => raiseIncident(x, "core", raise("updater:x", "1")));
  expect(await w.tx((x) => raiseIncident(x, "core:updater", raise("x", "1")))).toEqual({ state: "opened" });
});

test("with no agent at all the owner gets the task, and only a critical incident pages", async () => {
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

test("the migration adopts monitoring's open filed tasks as incidents: one per cause, found, recurring and resolving like any", async () => {
  const w = await fresh();
  const cos = await w.tx((x) => createAgent(x, { key: "chief-of-staff", name: "Aiden", model: "m" }));
  // What monitoring's subscribers filed before: a task per alert instance, keyed by the event that announced it.
  const legacy = (n: number, marker: string) =>
    w.tx((x) => createTask(x, { title: `legacy ${n}`, assignee: { agent: cos }, markers: [marker], by: { kind: "system" }, authority: "external", effect: { key: `sub:legacy:${n}`, item: "sub:legacy" }, input: { key: `sub:legacy:${n}`, body: { kind: "subscriber", module: "monitoring", position: String(n) } } }));
  await legacy(1, "alert:fp1:2026-12-06T10:00:00.000Z");
  await legacy(2, "alert:host:service:module:prometheus:1765000000000:2026-12-07T10:00:00.000Z");
  await legacy(3, "alert:host:ci-runners-acme-900000:2026-12-07T11:00:00.000Z");
  const hourly = await legacy(4, "alert:host:disk:2026-12-09T08:2026-12-09T08:00:00.000Z");
  // A look-alike an agent filed is never adopted.
  await w.tx((x) => createTask(x, { title: "mine", assignee: { agent: cos }, markers: ["alert:fp9:2026-12-06T10:00:00.000Z"], by: { kind: "system" }, authority: "external" }));
  await w.db.owner.pool.query(readFileSync(new URL("../../migrations/202612100715_incidents.sql", import.meta.url), "utf8"));
  expect(await w.tx((x) => openIncidents(x, "monitoring"))).toEqual([expect.objectContaining({ cause: "alert:fp1", episode: "2026-12-06T10:00:00.000Z" })]);
  expect(await w.tx((x) => openIncidents(x, "core:updater"))).toEqual([expect.objectContaining({ cause: "service:prometheus", episode: "1765000000000" })]);
  expect(await w.tx((x) => openIncidents(x, "core:runners"))).toEqual([expect.objectContaining({ cause: "ci-runners:acme", episode: "900000" })]);
  // The new observer's first sight of the same outage is a line on the adopted task, and its recovery closes it.
  expect(await w.tx((x) => raiseIncident(x, "core:updater", raise("service:prometheus", "1765000300000")))).toEqual({ state: "recurred" });
  expect(await w.tx((x) => resolveIncident(x, "core:updater", { cause: "service:prometheus", episode: "1765000300000", evidence: "running" }))).toBe("closed");
  expect((await w.db.owner.pool.query("select status from core.tasks where id = $1", [hourly])).rows[0]?.status).toBe("open");
});
