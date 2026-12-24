// The engines a combo may name, apart from engines.ts so config and state need not import it. Each runs only its vendor's own
// reviewer (engines.ts); the efforts are the ones that reviewer takes.
export const ENGINES = {
  codex: { efforts: ["minimal", "low", "medium", "high", "xhigh"] },
  "claude-code": { efforts: ["low", "medium", "high", "xhigh", "max"] },
  codegenie: { efforts: ["low", "medium", "high", "xhigh", "max"] },
} as const satisfies Record<string, { efforts: readonly string[] }>;
export type Engine = keyof typeof ENGINES;
export const isEngine = (v: unknown): v is Engine => typeof v === "string" && Object.hasOwn(ENGINES, v);
export const ENGINE_NAMES = Object.keys(ENGINES) as Engine[]; // as: Object.keys types the keys as strings
/** An OpenRouter id (vendor/name, or a ~alias), a role (the gateway resolves it on the active provider) or a plan's bare id. */
export const MODEL = /^(~?[\w.-]+\/[\w.:~-]+|role:(default|checker|advisor)|[\w.:-]{1,100})$/;

export interface Combo { engine: string; model: string; effort: string; ignore?: string[] | undefined; max_nits?: number | undefined; mandatory?: boolean | undefined }

/** Why a combo can't run, or undefined. */
export function comboProblem(c: Combo | null | undefined) {
  if (!c || typeof c !== "object") return "a combo is an object";
  if (!isEngine(c.engine)) return `engine is one of ${Object.keys(ENGINES).join(", ")}`;
  if (typeof c.model !== "string" || !MODEL.test(c.model)) return "model is a model id (e.g. ~openai/gpt-terra-latest) or a role (role:checker)";
  const efforts: readonly string[] = ENGINES[c.engine].efforts;
  if (!efforts.includes(c.effort)) return `effort for ${c.engine} is one of ${efforts.join(", ")}`;
  return undefined;
}

/** What an engine hands back: its findings in our shape (severity mapped from its own), or `cause` when it gave no review. `incomplete`:
 * it reviewed only part of the change (cut at its budget or time). */
export interface EngineResult { findings: RawFinding[]; cause?: string | undefined; incomplete?: string | undefined }
export interface RawFinding { severity: string; path: string; line: number; end_line?: number | undefined; title: string; why: string; evidence?: string | undefined }
