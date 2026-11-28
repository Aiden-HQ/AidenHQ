// Settings → Model provider: what the board shows of the instance's one model provider (the kernel's `model_provider` account
// op, read as the signed-in admin). Switching is the kernel's model step (/setup/model?switch=1, which the page links to): it signs
// in the target, confirms its models and lists the saved recipes it swaps, so the board holds no switch logic.
import type { SetupRoute } from "./setup-flows.js";
import type { KernelAuth } from "./kernel-auth.js";

export type ModelProviderView = {
  provider: string; label: string; account: string | null;
  picks: Record<"default" | "checker" | "advisor", { model: string; effort: string }> | null;
  /** ready, quota (the plan's limit), auth (the sign-in is gone), or switching. */
  state: "ready" | "quota" | "auth" | "switching";
  switch: { state: "idle" | "validating" | "draining" | "done" | "failed"; to?: string; blocked?: string[]; swaps?: string[] };
  others: { id: string; label: string }[];
};

export function providerRoutes(d: { accounts: KernelAuth }): SetupRoute[] {
  return [{ method: "GET", path: /^\/api\/model-provider$/, handle: async (_m, _b, who) => d.accounts.call<ModelProviderView>("model_provider", who) }];
}
