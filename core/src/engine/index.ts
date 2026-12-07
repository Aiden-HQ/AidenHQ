import { createHash } from "node:crypto";

export { handler, isEngineControl, RunSpec, startEngine, waitName, type Engine, type EngineOpts, type Handler, type Json, type StepCtx, type WaitKind } from "./bind.ts";
export { pingParent } from "../proc/index.ts";
export { supervise } from "./supervisor.ts";

// The logical identity of an effect: the work item and the step name, never the run, so every retry and contract
// successor of the item finds the same record.
export const effectKey = (item: string, name: string) => createHash("sha256").update(`${item}:${name}`).digest("hex");
