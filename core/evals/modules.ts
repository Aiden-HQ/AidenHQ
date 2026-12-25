import { intakeEval } from "./intake.ts";
import type { ModuleEval } from "./tape.ts";

// The modules with an eval of their own (`ModuleEval` in tape.ts): Intake is the one so far.
export const MODULE_EVALS: ReadonlyMap<string, ModuleEval> = new Map([[intakeEval.module, intakeEval]]);
