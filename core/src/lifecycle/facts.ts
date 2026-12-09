import type { Facts } from "../loop/index.ts";
import { validZone } from "../kinds/index.ts";
import type { repoSettings } from "../runtime/index.ts";

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** The `timezone` setting the schedules and the owner's day use; UTC only until the owner has saved one. */
const zone = (v: unknown) => (typeof v === "string" && validZone(v) ? v : "UTC");

/** The facts every agent's prompt carries: the agents org, product and instance repos are the same live settings the push scope and apps read; the owner's name, timezone and time format are read at each run, so a change applies to the next one. */
export const kernelFacts = (get: (key: string) => unknown, repos: Pick<ReturnType<typeof repoSettings>, "agentsOrgs" | "productRepo" | "instanceRepo">) => (): Facts => {
  const productRepo = repos.productRepo();
  const instanceRepo = repos.instanceRepo();
  return {
    ownerName: text(get("owner_name")) ?? "Owner",
    timezone: zone(get("timezone")),
    timeFormat: get("time_format") === "24h" ? "24h" : "12h",
    agentsOrgs: repos.agentsOrgs(),
    ...(productRepo ? { productRepo } : {}),
    ...(instanceRepo ? { instanceRepo } : {}),
  };
};
