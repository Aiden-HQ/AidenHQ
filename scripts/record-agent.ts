// Every agent is a record: Paperclip requires and verifies an adapter but never runs it (the kernel runs every job). The built-in process adapter's check only needs the command to resolve, so `true` passes.
export type Api = (method: string, path: string, body?: unknown, opts?: { allow?: number[] }) => Promise<{ json: any }>;

export const RECORD_ADAPTER = { adapterType: "process", adapterConfig: { command: "true", cwd: "/" } };

export async function writeRecord({ api, companyId, agent, body, instructionsBundle }: { api: Api; companyId: string; agent?: { id: string } | null; body: object; instructionsBundle?: unknown }) {
  const record = { ...body, ...RECORD_ADAPTER };
  if (agent) {
    await api("PATCH", `/api/agents/${agent.id}`, record);
    return { agent, created: false };
  }
  return { agent: (await api("POST", `/api/companies/${companyId}/agents`, { ...record, instructionsBundle })).json, created: true };
}
