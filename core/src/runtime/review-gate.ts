import { z } from "zod";
import type { ModuleHost } from "../modhost/index.ts";

// The op the module that provides code review answers for the merge rule: has the review gate passed for a repo, PR
// and head. The kernel names no module; whichever enabled module speaks `review:gate` answers.
export function registerReviewOps(host: ModuleHost): void {
  host.registerOpNamespace("review", z.literal("gate"));
}
