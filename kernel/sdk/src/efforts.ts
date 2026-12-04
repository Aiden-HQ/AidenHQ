// The reasoning efforts each engine takes: one rule for the kernel's settings check (kernel/src/settings-change.ts) and the board's
// settings pages. An agent with no known engine runs Codex. opencode's efforts are its model variants: a model without them ignores the setting.

const EFFORTS: Record<string, string[]> = {
  codex: ["low", "medium", "high", "xhigh"],
  "codex-openrouter": ["low", "medium", "high", "xhigh"],
  claude: ["low", "medium", "high", "xhigh", "max"],
  openrouter: ["low", "medium", "high"],
};

/** The efforts an agent's engine (its compiled `engine:`) takes. */
export const effortsOf = (engine: unknown): string[] => EFFORTS[typeof engine === "string" && Object.hasOwn(EFFORTS, engine) ? engine : "codex"]!;
