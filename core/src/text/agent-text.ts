// An agent's routing text (`title` and `description`): one rule for a manifest-declared override saved through settings and a team's
// member entries (kernel/src/agent-text.ts). The title bound covers the longest shipped module title, so Reset can write it.
const AGENT_TEXT_MAX = { title: 200, description: 1000 } as const;
export type AgentTextField = keyof typeof AGENT_TEXT_MAX;

/** Why `value` can't be this agent text field, or null when it can: one trimmed, single-line string within its bound. */
export function agentTextProblem(field: AgentTextField, value: unknown): string | null {
  const max = AGENT_TEXT_MAX[field];
  if (typeof value !== "string" || !value.trim()) return `a ${field} is non-empty text`;
  if (/[\x00-\x1f\x7f]/.test(value)) return `a ${field} is one line, without control characters`;
  if (value.trim().length > max) return `a ${field} is at most ${max.toLocaleString("en-US")} characters`;
  return null;
}
