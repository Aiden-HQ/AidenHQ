import { z } from "@aidenhq/core-sdk";

// `hook:status`: what the module can prove about a write whose answer was lost. An `app_api` GET changes nothing, so its lost answer
// proves nothing happened and the call is safe to repeat (`failed`). A call that changes the app's data cannot be proven from here:
// no read tells whether the app applied it, so it is `unsupported` and stays unknown rather than waiting for a proof that is never
// coming. Every other tool of the module has no proof.
const Call = z.object({ tool: z.string(), args: z.unknown() });
const Api = z.object({ method: z.string() });

export function writeStatus(input: unknown): { state: "failed" | "unsupported" } {
  const c = Call.safeParse(input);
  if (!c.success || c.data.tool !== "app_api") return { state: "unsupported" };
  const a = Api.safeParse(c.data.args);
  return a.success && a.data.method === "GET" ? { state: "failed" } : { state: "unsupported" };
}
