// The security agent's work reaches a repo's branches and PRs only where the owner said security fixes open PRs (the
// Maintainer's per-repo `security_prs`, compiled into modules.json `repos.security_prs`); everywhere else its verified finding
// goes to the owner privately. Enforced below the model at both ways a change leaves a box: a code host push or PR filing
// (writes.ts) and a job's git token (backplane.ts `/v1/jobtools/git-token`).
// Security work is any task whose own task or an ancestor (by requested parent, requested-parent.ts) was created by, or is held by, an agent holding SECURITY_ROLE (the
// security module's agent requests it): identity, never labels or text. A repo the Maintainer lists follows its entry; an
// unlisted repo takes them only in the fleet's own orgs (the agents orgs: the scanner's app targets live there). The instance
// repo needs no rule here: no push, PR or git token reaches it (it changes only through an apply).
import { heldRoles, type Grant } from "./identity.ts";
import { repoKey } from "./kinds.ts";
import { requestedParentOf } from "../sdk/src/requested-parent.ts";

export const SECURITY_ROLE = "kernel.security-fixes";
/** The refusal's stable code. */
export const SECURITY_PRS_OFF = "security_prs_off";
/** Deeper than any delegation chain: a cycle or a runaway chain stops the walk loudly. */
const MAX_DEPTH = 25;

type Issue = { id: string; parentId?: string | null; description?: unknown; createdByAgentId?: string | null; assigneeAgentId?: string | null };

/** Whether security work may push and open PRs on `repo`: its Maintainer entry's `security_prs`, else whether it is in an agents org. The security scan's scope (compile's config/security-scope.json) uses the same rule. */
export function takesSecurityPrs(repo: string, listed: Record<string, boolean>, agentsOrgs: string[]): boolean {
  const key = repoKey(repo);
  if (!key) return false;
  const entry = Object.entries(listed).find(([r]) => repoKey(r) === key);
  return entry ? entry[1] === true : agentsOrgs.some((org) => key.startsWith(`${org.toLowerCase()}/`));
}

export function createSecurityPrs(o: {
  /** A task as the control plane reads it: undefined when it is gone (404); a failed read throws. */
  issue: (id: string) => Promise<Issue | undefined>;
  agents: () => Record<string, Grant | undefined>;
  /** Each repo the Maintainer lists, and whether its entry turns security_prs on. */
  listed: () => Record<string, boolean>;
  agentsOrgs: () => string[];
}) {
  const open = (repo: string) => takesSecurityPrs(repo, o.listed(), o.agentsOrgs());
  /** Whether the task, or a task above it, was created by or is held by the security agent. */
  async function security(task: string): Promise<boolean> {
    const agents = o.agents();
    const marked = (id: string | null | undefined) => Boolean(id && heldRoles(agents, id).includes(SECURITY_ROLE));
    const seen = new Set<string>();
    for (let id: string | null | undefined = task; id; ) {
      if (seen.has(id) || seen.size >= MAX_DEPTH) throw Object.assign(new Error(`task ${task}'s parent chain is over ${MAX_DEPTH} deep or loops: nothing was filed`), { status: 503, type: "unavailable" });
      seen.add(id);
      let t: Issue | undefined;
      try { t = await o.issue(id); } catch (e) {
        throw Object.assign(new Error(`couldn't read task ${id} to check where this work came from (${String((e as Error).message).slice(0, 200)}): nothing was filed; try again`), { status: 503, type: "unavailable" });
      }
      if (!t) return false;
      if (marked(t.createdByAgentId) || marked(t.assigneeAgentId)) return true;
      // The task the delegation asked to be under (a placed parent beside it is not its lineage).
      id = requestedParentOf(t);
    }
    return false;
  }
  return {
    /** Why a push, PR or git token on these repos is refused for work on `task`, or undefined. Reads tasks only when a repo is off. */
    async refusal(task: string, repos: string[]): Promise<string | undefined> {
      const off = [...new Set(repos.filter((r) => !open(r)))];
      if (!off.length || !task || !(await security(task))) return undefined;
      return `Security fix PRs are off for ${off.join(", ")} (its Maintainer setting "Security fixes open PRs" is off, or it isn't a maintained repo). For ${off.length === 1 ? "that repository" : "those repositories"}, report the verified finding to the owner privately instead, with no GitHub issue, comment, branch or PR; work in any other repository named by the task goes ahead as usual`;
    },
  };
}
