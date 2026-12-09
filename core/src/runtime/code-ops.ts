import { z } from "zod";
import type { ModuleHost } from "../modhost/index.ts";

// The ops the kernel and modules ask the code host, code review, the maintained repos and the `ci_runners` provider:
// registered whether or not this core composes the code part, so the modules that answer them load and act alike.
export function registerCodeOps(host: ModuleHost): void {
  host.registerOpNamespace("codehost", z.enum(["facts", "published"]));
  host.registerOpNamespace("review", z.enum(["gate", "models"]));
  host.registerOpNamespace("maintained", z.literal("security_prs"));
  host.registerOpNamespace("runners", z.literal("plan"));
}
