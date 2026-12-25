import { TaskId, type Actor, type AgentId, type Authority } from "../../src/kinds/index.ts";
import { createTask } from "../../src/work/index.ts";
import { answer, calls, fnCall, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

export const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));

// One run of `agent` that calls the given tools in order, then ends: each tool's output, in order.
export async function run(l: LoopWorld, agent: AgentId, start: () => Promise<TaskId>, ...tools: [string, unknown][]): Promise<{ task: TaskId; out: string[] }> {
  const before = l.calls(agent).length;
  l.replyAs(agent, { events: calls(...tools.map(([n, args], k) => call(`c${k}`, `core__${n}`, args))) }, { events: answer("Done.") });
  const task = await start();
  await until("the run calls its tools", async () => {  return l.calls(agent).length >= before + tools.length; }, 8_000);
  await l.settled(task, (await l.attempts(task)).length);
  return { task, out: l.calls(agent).slice(before).map((c) => c.text) };
}

export const ownerTask = (l: LoopWorld, title: string, b: { by?: Actor } = {}) => l.tx((x) => createTask(x, { title, assignee: { user: l.ownerId }, by: b.by ?? l.owner, authority: "owner" }));

export const agentTask = (l: LoopWorld, agent: AgentId, b: { title?: string; parent?: TaskId; by?: Actor; authority?: Authority } = {}) =>
  l.tx((x) => createTask(x, { title: b.title ?? "work", assignee: { agent }, by: b.by ?? l.owner, authority: b.authority ?? "owner", ...(b.parent ? { parent: b.parent } : {}) }));

export const numberOf = async (l: LoopWorld, id: TaskId) => Number((await l.q("select number from core.tasks where id = $1", [id]))[0]?.number);

export const grantCore = (l: LoopWorld, agent: AgentId, ...tools: string[]) => Promise.all(tools.map((t) => l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', $3)", [l.ws, agent, t])));
