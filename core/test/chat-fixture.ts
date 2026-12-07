type Q = (sql: string, params: unknown[]) => Promise<unknown>;

/** Makes `task` one of `agent`'s chats and the one channels land in (what `chatTask` does for a new chat). */
export async function channelChat(q: Q, agent: string, task: string): Promise<void> {
  await q("update core.tasks set chat_agent = $1 where id = $2", [agent, task]);
  await q("update core.agents set chat_task = $2 where id = $1", [agent, task]);
}
