import type { Facts } from "../loop/index.ts";
import type { repoSettings } from "../runtime/index.ts";

/** The facts every agent's prompt carries: the agents org is the same live `github_fleet_org` read the push scope and apps use. */
export const kernelFacts = (env: Record<string, string | undefined>, repos: Pick<ReturnType<typeof repoSettings>, "agentsOrgs">) => (): Facts => ({
  ownerName: "Owner",
  timezone: env.AIDENHQ_TIMEZONE ?? "UTC",
  timeFormat: "12h",
  agentsOrgs: repos.agentsOrgs(),
});
