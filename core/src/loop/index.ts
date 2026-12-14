export { cap, fence } from "./fence.ts";
export { loadPrompts, PROMPTS_DIR } from "./prompts.ts";
export type { Facts } from "./render.ts";
export { COMPILER_SECTIONS, compilerCatalog, compilerSuffixStart, findCompilerLabel, findCompilerSection, type CompilerCatalog } from "./render.ts";
export type { DeployPort, LinkedState } from "./core-kit.ts";
export { createLoop, type HostPorts } from "./loop.ts";

export { createStream, type StreamBus } from "./stream.ts";
export { coreTools } from "./tools/index.ts";
export { MALICE_CODES } from "@aidenhq/core-sdk/reviewer";
export { loadOutsiderContext, type OutsiderContext } from "./outsider-context.ts"; // test seam: Lane 0 contract; a bound run's context (L5)
