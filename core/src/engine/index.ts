import { createHash } from "node:crypto";

export { cleanupLag, engineUpkeep } from "./upkeep.ts";
export { handler, isEngineControl, startEngine, waitName, type Engine, type Handler, type Json, type StepCtx } from "./bind.ts";

// The logical identity of an effect: the work item and the step name, never the run, so every retry and contract
// successor of the item finds the same record.
export const effectKey = (item: string, name: string) => createHash("sha256").update(`${item}:${name}`).digest("hex");
