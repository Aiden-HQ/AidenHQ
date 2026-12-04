// The reasoning efforts each engine takes: one rule for the kernel's settings check (kernel/src/settings-change.ts) and the board's
// settings pages. An agent with no engine runs Codex. Another engine (opencode: its efforts are its model variants) has no fixed list.

const EFFORTS: Record<string, string[]> = {
  codex: ["low", "medium", "high", "xhigh"],
  "codex-openrouter": ["low", "medium", "high", "xhigh"],
  claude: ["low", "medium", "high", "xhigh", "max"],
  openrouter: ["low", "medium", "high"],
};

/** The efforts an agent's engine (its compiled `engine:`) takes, or undefined when the engine has no fixed list. */
export const effortsOf = (engine: unknown): string[] | undefined => {
  const e = engine == null ? "codex" : String(engine);
  return Object.hasOwn(EFFORTS, e) ? EFFORTS[e] : undefined;
};
