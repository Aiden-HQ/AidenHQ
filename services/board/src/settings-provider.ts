// Settings → Model provider: what the board shows of the instance's one model provider (the kernel's `model_provider` account
// op, read as the signed-in admin). Switching is the kernel's model step (/setup/model?switch=1, which the page links to): it signs
// in the target, confirms its models and lists the saved recipes it swaps, so the board holds no switch logic.
import { z } from "zod";
import type { SetupRoute } from "./setup-flows.js";
import { AccountError, type KernelAuth } from "./kernel-auth.js";

export type ModelProviderView = {
  provider: string; label: string; account: string | null;
  picks: Record<"default" | "checker" | "advisor", { model: string; effort: string }> | null;
  /** A model is connected for real (the kernel's model step finished), apart from `state`, which stays "ready" until a plan limit or lost sign-in. */
  ready?: boolean;
  /** The provider's suggested model for each role (the kernel's model step), marked "Suggested" in the pickers. */
  suggested?: Partial<Record<"default" | "checker" | "advisor", { model: string; effort: string }>>;
  /** Whether an embedding model is reachable (the active provider's, or another ready one). False: task search is keyword-only. */
  embeddings?: boolean;
  /** ready, quota (the plan's limit), auth (the sign-in is gone), or switching. */
  state: "ready" | "quota" | "auth" | "switching";
  switch: { state: "idle" | "validating" | "draining" | "done" | "failed"; to?: string; blocked?: string[]; swaps?: string[] };
  others: { id: string; label: string }[];
};

/** The three picks Settings saves, each a model id on the active provider; the kernel validates them (its model step's one write path). */
const Picks = z.object({ default: z.string().min(1).max(200), checker: z.string().min(1).max(200), advisor: z.string().min(1).max(200) }).partial().strict().refine((p) => Object.keys(p).length > 0);

export function providerRoutes(d: { accounts: KernelAuth }): SetupRoute[] {
  return [
    { method: "GET", path: /^\/api\/model-provider$/, handle: async (_m, _b, who) => ({ ...(await d.accounts.call<ModelProviderView>("model_provider", who)), ready: (await d.accounts.modelReady().catch(() => ({ ready: true }))).ready }) },
    {
      method: "PUT",
      path: /^\/api\/model-provider\/picks$/,
      handle: async (_m, body, who) => {
        if (!who.account.owner) throw new AccountError(403, "only the owner changes the models");
        const picks = Picks.safeParse(body);
        if (!picks.success) throw new AccountError(400, "send the roles you change: {default?, checker?, advisor?}, a model id each");
        return d.accounts.call<ModelProviderView>("model_picks", who, picks.data);
      },
    },
  ];
}
