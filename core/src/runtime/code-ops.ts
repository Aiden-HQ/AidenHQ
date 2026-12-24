import { HostFns } from "@aidenhq/core-sdk";
import { z } from "zod";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";

// The ops and host functions the kernel and modules ask the code host, code review, the maintained repos and the `ci_runners` provider:
// registered whether or not this core composes the code part, so the modules that answer them load and act alike.
export function registerCodeOps(host: ModuleHost): void {
  host.registerOpNamespace("codehost", z.enum(["facts", "published"]));
  host.registerOpNamespace("review", z.enum(["gate", "models", "targets"]));
  host.registerOpNamespace("maintained", z.literal("security_prs"));
  host.registerOpNamespace("runners", z.literal("plan"));
}

const FACTS_MS = 20_000;
const ReviewAsk = HostFns["codehost.review_gate"].args;
const ReviewVerdict = z.looseObject({ verdict: z.enum(["pass", "wait"]), reasons: z.array(z.looseObject({ code: z.string(), text: z.string() })), open_important: z.number().int().min(0).optional(), tier: z.string().max(40).optional(), reviewed_head: z.string().regex(/^[0-9a-f]{40}$/).optional() });

/** `codehost.review_gate`, asked by the code host's merges whether or not this core composes the code part. */
export function bindReviewGate(host: ModuleHost): void {
  const codeHost = (m: { manifest: { provides?: string[] | undefined } }) => m.manifest.provides?.includes("publish_facts") === true;
  // Code review's verdict on a PR's head, from the module declaring `provides: [review_gate]`; none loaded (code review
  // off, or failed to load) is `{ none: true }`, which the merge rule reads as no verdict. An error or an answer out of
  // shape refuses, so the merge never reads it as a pass.
  host.registerHostFn(
    "codehost.review_gate",
    ReviewAsk,
    async (_call, args) => {
      const ask = ReviewAsk.parse(args);
      const m = [...host.registry.modules.values()].find((x) => x.manifest.provides?.includes("review_gate"));
      if (!m) return { none: true };
      const r = await host.workers.invoke(m.name, "review:gate", ask, FACTS_MS);
      if (!("ok" in r)) throw new HostRefused(`${m.name} could not give its verdict: ${r.why}`);
      const v = ReviewVerdict.safeParse(r.value);
      if (!v.success) throw new HostRefused(`${m.name}'s verdict is out of shape`);
      // Its important findings still open and the head's tier, when it says them: facts for the merge's caller, never the verdict.
      return { verdict: v.data.verdict, reasons: v.data.reasons.map((x) => ({ code: x.code, text: x.text })), ...(v.data.open_important === undefined ? {} : { open_important: v.data.open_important }), ...(v.data.tier === undefined ? {} : { tier: v.data.tier }), ...(v.data.reviewed_head === undefined ? {} : { reviewed_head: v.data.reviewed_head }) };
    },
    codeHost,
  );
}

/** `codehost.deploy_branches`: the auto-deploying apps' branches a code host announces pushes of (none without the apps). */
export const bindDeployBranches = (host: ModuleHost, list: () => Promise<{ repo: string; branch: string }[]>) => host.registerHostFn("codehost.deploy_branches", HostFns["codehost.deploy_branches"].args, list, () => true);
