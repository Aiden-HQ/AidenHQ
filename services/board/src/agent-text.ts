// An agent's routing text (`title` and `description` in module.yaml, or in an instance override / team entry): one rule for
// compile (scripts/modules.ts), the kernel's settings change (kernel/src/settings-change.ts) and the board, whose copy
// scripts/sync-shared.ts carries (its Docker build context can't import kernel/src).

// The title bound covers the longest shipped module title (178 characters), so Reset to default can write a module's own title.
const AGENT_TEXT_MAX = { title: 200, description: 1000 } as const;
type AgentTextField = keyof typeof AGENT_TEXT_MAX;

/** Why `value` can't be this agent text field, or null when it can: one trimmed, single-line string within its bound. */
export function agentTextProblem(field: AgentTextField, value: unknown): string | null {
  const max = AGENT_TEXT_MAX[field];
  if (typeof value !== "string" || !value.trim()) return `a ${field} is non-empty text`;
  if (/[\x00-\x1f\x7f]/.test(value)) return `a ${field} is one line, without control characters`;
  if (value.trim().length > max) return `a ${field} is at most ${max.toLocaleString("en-US")} characters`;
  return null;
}
