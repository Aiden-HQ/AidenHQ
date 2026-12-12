// An agent holding a connection's tool, as the module sync leaves it.
export async function grant(w: { tx: { query: (sql: string, args: unknown[]) => Promise<unknown> }; ws: string }, agent: string, connection: string, tool: string) {
  await w.tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, agent, connection, tool]);
}
