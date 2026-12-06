// Which orgs' runners should be registered, from the settings alone, and what to change against what is recorded.
export type Desired = { orgs: string[]; slots: number; group: string };
export type Recorded = { org: string; state: "requested" | "removed" }[];
export type Change = { request: string[]; remove: string[] };

const REPO = /^[\w.-]+\/[\w.-]+$/;

/** The orgs the runners serve: the fleet org, then the owner of each listed repo; none while there are no slots. */
export function desiredOrgs(o: { slots: number; fleetOrg: string; repos: string }): string[] {
  if (!(o.slots > 0)) return [];
  const listed = o.repos.split(/\s+/).filter((r) => REPO.test(r)).map((r) => r.split("/")[0] ?? "");
  const seen = new Map<string, string>();
  for (const org of [o.fleetOrg, ...listed]) if (org && !seen.has(org.toLowerCase())) seen.set(org.toLowerCase(), org);
  return [...seen.values()];
}

/** A registration is requested once per org and stays until the org leaves the list; an org that comes back asks again. */
export function changes(desired: string[], recorded: Recorded): Change {
  const live = new Set(recorded.filter((r) => r.state === "requested").map((r) => r.org.toLowerCase()));
  const want = new Set(desired.map((o) => o.toLowerCase()));
  return {
    request: desired.filter((o) => !live.has(o.toLowerCase())),
    remove: recorded.filter((r) => r.state === "requested" && !want.has(r.org.toLowerCase())).map((r) => r.org),
  };
}
