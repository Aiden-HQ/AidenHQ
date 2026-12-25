import { AgentId, TaskId } from "../../src/kinds/index.ts";
import { comment } from "../../src/work/index.ts";
import { answer, fnCall, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

// A run still waiting (on a reminder, an answer) when its test ends is cancelled: it would wake into the next test's tables.
export const settle = async (l: LoopWorld) => {
  for (const r of await l.q("select task_id from absurd.t_runs where state not in ('completed', 'failed', 'cancelled')")) await l.core.store.tx((tx) => l.core.engine.cancel(tx, String(r.task_id)));
};
export const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
// What the boxes' tool calls answered, in order (an agent's only, from its n-th call on).
export const outputs = (l: LoopWorld, agent?: AgentId, from = 0) => l.calls(agent).slice(from).map((c) => c.text);
// What each box was launched with, from its n-th launch on.
export const launched = async (l: LoopWorld, agent: AgentId, from = 0) => (await l.specs(agent)).slice(from).map((s) => `${s.prompt}\n${s.fullPrompt ?? ""}`);
export const childrenOf = async (l: LoopWorld, parent: TaskId) => l.q("select id, number, tools, status, assignee_agent_id, assignee_user_id from core.tasks where parent_id = $1 order by number", [parent]);

// An agent with a chat task: created, its first run silent, then named its chat.
export async function chatAgent(l: LoopWorld, key: string): Promise<{ agent: AgentId; chat: TaskId }> {
  const agent = await l.agent(key);
  l.replyAs(agent, { events: answer("NO_REPLY") });
  const chat = await l.task(agent, { title: "chat" });
  await l.settled(chat);
  await channelChat(l.q, agent, chat);
  return { agent, chat };
}
export const say = (l: LoopWorld, task: TaskId, body: string) => {
  const by = l.owner;
  return l.tx((x) => comment(x, task, { body, by }));
};
