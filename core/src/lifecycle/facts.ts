import type { Facts } from "../loop/index.ts";
import type { repoSettings } from "../runtime/index.ts";

/** The facts every agent's prompt carries: the agents org, product and instance repos are the same live settings the push scope and apps read. */
export const kernelFacts = (env: Record<string, string | undefined>, repos: Pick<ReturnType<typeof repoSettings>, "agentsOrgs" | "productRepo" | "instanceRepo">) => (): Facts => {
  const productRepo = repos.productRepo();
  const instanceRepo = repos.instanceRepo();
  return {
    ownerName: "Owner",
    timezone: env.AIDENHQ_TIMEZONE ?? "UTC",
    timeFormat: "12h",
    agentsOrgs: repos.agentsOrgs(),
    ...(productRepo ? { productRepo } : {}),
    ...(instanceRepo ? { instanceRepo } : {}),
  };
};
