// The runner plan from the ci settings alone: how many runners each org asks for, the runner group another org's runners
// join, and the repos besides the fleet org whose jobs any runner takes. The kernel's runner reconciler adds what only it
// knows: the fleet org (whose runners join its Default group and whose repos are all served) and the orgs the owner's
// sign-in may register runners in.
export type Plan = { runners: { org: string; slots: number }[]; group: string; repos: string[] };

const REPO = /^[\w.-]+\/[\w.-]+$/;
const ENTRY = /^([A-Za-z0-9][A-Za-z0-9-]{0,38}):([0-9]{1,3})$/;

/** `ci_runners` ("org:count ..."), `ci_runner_repos` ("owner/name ..."), `ci_org_runner_group`. */
export function plan(o: { runners: string; repos: string; group: string }): Plan {
  const seen = new Map<string, { org: string; slots: number }>();
  for (const e of o.runners.split(/\s+/).filter(Boolean)) {
    const m = ENTRY.exec(e);
    // The last entry for an org wins, as a person editing the list reads it; a zero count asks for none.
    if (m) seen.set((m[1] ?? "").toLowerCase(), { org: m[1] ?? "", slots: Number(m[2]) });
  }
  return { runners: [...seen.values()].filter((r) => r.slots > 0), group: o.group.trim(), repos: o.repos.split(/\s+/).filter((r) => REPO.test(r)) };
}
