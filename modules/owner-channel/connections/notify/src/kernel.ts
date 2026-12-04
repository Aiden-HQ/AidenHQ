// The kernel's routes this router uses, with its own token (its connection's service key): queued owner messages, the send to one channel's transport, control-plane reads, a task's jobs, the loop brake, and an agent's reply posted as that agent.
import { kernelClient as baseClient } from "@aidenhq/sdk/kernel-client";
import type { Message } from "./notify.js";

export function kernelClient(url: string, token: string, f: typeof fetch = fetch) {
  const { call, raw, read } = baseClient(url, token, { timeoutMs: 40_000, fetcher: f });
  return {
    read,
    /** The owner messages the kernel, board and runner queued: each comes back until acknowledged (`id`); and the channel modules that never ring the owner (`silent`). */
    take: async (): Promise<{ messages: any[]; silent: string[] }> => {
      const r = await call("GET", "/v1/notify/take");
      return { messages: (r.messages ?? []) as any[], silent: Array.isArray(r.silent) ? r.silent.map(String) : [] };
    },
    ack: async (ids: number[]): Promise<void> => { if (ids.length) await call("POST", "/v1/notify/ack", { ids }); },
    /** The confirmed connection needs: each with its state key (connection, cause, scope/account) and the line the owner reads. */
    connectionNeeds: async (): Promise<{ key: string; line: string }[]> => {
      const r = await call("GET", "/v1/connections/needs");
      const needs = Array.isArray(r.needs) ? (r.needs as { key?: unknown; line?: unknown }[]) : [];
      if (needs.length) return needs.filter((n) => typeof n.line === "string").map((n) => ({ key: String(n.key ?? n.line), line: String(n.line) }));
      return ((r.lines ?? []) as unknown[]).map((l) => ({ key: String(l), line: String(l) }));
    },
    send: async (to: string, message: Message): Promise<{ sent: boolean; off?: boolean }> => {
      const r = await raw("POST", "/v1/notify/send", { to, message });
      if (r.status === 404) return { sent: false, off: true };
      if (r.status !== 200) throw new Error(`POST /v1/notify/send -> ${r.status}`);
      return { sent: r.json.sent === true, off: r.json.off === true };
    },
    activity: async (): Promise<{ recent: { agent: string; task: string; state: string; ended_at: string | null; error: string | null }[] }> => call("GET", "/v1/work"),
    brake: (task: string, agent: string, decision: boolean): Promise<{ allow: boolean; note?: string }> => call("POST", "/v1/brake/notify", { task, agent, ...(decision ? { decision: true } : {}) }),
    /** The calling job's own task waits on an answer (kernel idle.ts): `question` is recorded, not sent, when it goes to the owner (`to: "owner"`: this message carries it); otherwise the kernel gives it to the chief of staff. `refused`: the kernel turned the question away (inner content = its words), so nothing is recorded or sent. */
    wait: async (task: string, assertion: string, question: string, detail?: string): Promise<{ to?: string; open?: boolean; since?: string; refused?: string }> => {
      const r = await raw("POST", "/v1/wait", { task, reason: "the answer to my question", for: "owner", asked: true, question, ...(detail ? { detail } : {}) }, { "x-aidenhq-caller": assertion });
      // The task's earlier question is still open (idle.ts, escalate.ask): nothing was recorded or sent.
      if (r.status === 409 && r.json?.error?.type === "conflict") return { open: true };
      // A chief of staff's decision form on a task the owner isn't on (escalate.ts): the kernel's own words, never a status.
      if (r.status === 409 && r.json?.error?.type === "chief_decision") return { refused: String(r.json.error.message ?? "") };
      if (r.status !== 200) throw new Error(`POST /v1/wait -> ${r.status}`);
      return { to: typeof r.json?.to === "string" ? r.json.to : undefined, ...(r.json?.asked === false ? { open: true } : {}), ...(typeof r.json?.since === "string" ? { since: r.json.since } : {}) };
    },
    fileTask: async (b: { title: string; description: string; role: string; source: string }): Promise<{ id: string; deduplicated: boolean }> => call("POST", "/v1/tasks", b),
    /** A wake notice on a task (the kernel's POST /v1/wakes {task, text}): labelled, never read as the assignee's own words, and it wakes the agent; `closed` when the task is. */
    noticeTask: async (id: string, text: string): Promise<{ closed?: boolean }> => ((r) => (r.closed ? { closed: true } : {}))(await call("POST", "/v1/wakes", { task: id, text })),
    postReply: async (issueId: string, body: string, assertion: string): Promise<boolean> => {
      const r = await raw("POST", `/v1/cp/agent/api/issues/${encodeURIComponent(issueId)}/comments`, { body }, { "x-aidenhq-caller": assertion }).catch(() => ({ status: 0 }));
      return r.status >= 200 && r.status < 300;
    },
  };
}
export type Kernel = ReturnType<typeof kernelClient>;
