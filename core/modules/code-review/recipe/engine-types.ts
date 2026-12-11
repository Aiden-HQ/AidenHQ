// The engine result types, apart from engines.ts so brief.ts and scope.ts need not import it (no import cycle).
/** `incomplete`: the engine covered only part of the change. `untracked`: it reads the change its own way, so which parts it read
 * isn't tracked (its tool calls aren't reported): a note, never partial coverage. */
export interface EngineResult { message: string; read: boolean; calls?: Call[] | undefined; cause?: string | undefined; incomplete?: string | undefined; untracked?: string | undefined; covered?: string[] | undefined; setup?: Record<string, string> }
/** `whole`: a read through the shell (`git diff`) whose output came back whole, of the paths after `--` or, with none, all. */
export type Call = { tool: string; path?: string | undefined; from?: number | undefined; stat?: boolean | undefined; whole?: boolean | undefined };

type Spec = { efforts: readonly string[]; asks: boolean; combo: boolean };
/** Every engine the recipe runs: the efforts it takes, whether it answers our prompts itself (`asks`) and whether a tier's combo may name it (`combo`; deepsec only runs a repository audit). */
export const ENGINES = {
  codex: { efforts: ["minimal", "low", "medium", "high", "xhigh"], asks: true, combo: true },
  "claude-code": { efforts: ["low", "medium", "high", "xhigh", "max"], asks: true, combo: true },
  codegenie: { efforts: ["low", "medium", "high", "xhigh", "max"], asks: false, combo: true },
  "codex-native": { efforts: ["minimal", "low", "medium", "high", "xhigh"], asks: false, combo: true },
  deepsec: { efforts: ["minimal", "low", "medium", "high", "xhigh"], asks: false, combo: false },
} as const satisfies Record<string, Spec>;
export type EngineName = keyof typeof ENGINES;
export type ComboEngine = { [K in EngineName]: (typeof ENGINES)[K]["combo"] extends true ? K : never }[EngineName];
export const isEngineName = (v: unknown): v is EngineName => typeof v === "string" && Object.hasOwn(ENGINES, v);
export const engineSpec = (name: string): Spec | undefined => (isEngineName(name) ? ENGINES[name] : undefined);
export const isComboEngine = (v: unknown): v is ComboEngine => typeof v === "string" && engineSpec(v)?.combo === true;
export const COMBO_ENGINES: ComboEngine[] = (Object.keys(ENGINES) as EngineName[]).filter(isComboEngine); // as: Object.keys types the keys as strings
/** An OpenRouter id (vendor/name, or a ~alias), a role (the gateway resolves it on the active provider) or a plan's bare id. */
export const MODEL = /^(~?[\w.-]+\/[\w.:~-]+|role:(default|checker|advisor)|[\w.:-]{1,100})$/;
