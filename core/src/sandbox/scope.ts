import { z } from "zod";
import { refuse, type Refusal, type TaskId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Where an agent's work may go: the instance repo (it changes only through apply), the task's own branch namespace, and scoped
// (security) work only where the owner said security fixes open PRs. One home for the rules `code.publish`, the code host's PR
// writes and the publish parts all ask.
// The install's repos: the agents orgs, the product and instance repos, the requester's platform role, and where
// security fixes may open PRs (a Maintainer entry's `security_prs`; unset for a repo it does not list).
export type PushScope = {
  listed(repo: string): boolean;
  agentsOrgs(): string[];
  instanceRepo(): string | undefined;
  productRepo(): string | undefined;
  platform(agent: string): boolean;
  securityPrs(repo: string): boolean | undefined | Promise<boolean | undefined>;
  // The tools (`connection.tool`) the loaded modules' `publish_scope` names as holding scoped work (the security module's
  // `security.finding_verdict`); none declared, no work is scoped.
  holderTools(): string[];
  // The repos whose agent work goes out as the owner's own GitHub sign-in (`OWNER_REPOS_SETTING`); unset, none.
  ownerRepos?(): string[];
};

const MAX_DEPTH = 25;
const TaskRow = z.object({ parent_id: z.string().nullable(), created_by: z.unknown(), assignee_agent_id: z.string().nullable() });

/** Why `repo` may not change, when it is the install's instance repository (compared case-insensitively). */
export const INSTANCE_WHY = "the instance repo changes only through apply";
export const isInstance = (instance: string | undefined, repo: string): boolean => instance !== undefined && instance.toLowerCase() === repo.toLowerCase();
/** Whether `repo` is the install's product repository (compared case-insensitively). */
export const isProductRepo = (productRepo: string | undefined, repo: string): boolean => productRepo !== undefined && productRepo.toLowerCase() === repo.toLowerCase();
/** Why `branch` is not a branch of the task numbered `number` (`agent/<number>/<topic>`), or undefined when it is. */
export const taskBranchRefusal = (branch: string, number: number | string): string | undefined =>
  branch.startsWith(`agent/${number}/`) ? undefined : `\`${branch}\` isn't this task's branch: name it \`agent/${number}/<topic>\` and publish again`;

// Scoped work publishes only where the owner said security fixes open PRs, whatever the publish
// facts say: a task created or held, itself or an ancestor, by an agent granted a loaded module's `publish_scope` holder
// tool. The holders and the task chain are read from core tables; `code.publish` and the code host's PR writes both ask it.
// `listed` is `scope.securityPrs(repo)`, asked before the transaction: it may be a call to a module's worker.
/** Whether security fixes may open PRs on `repo`: its Maintainer entry's answer (`listed`), else whether it is in an agents org. The security scan's scope uses the same rule. */
export function securityPrsOpen(repo: string, listed: boolean | undefined, agentsOrgs: string[]): boolean {
  return listed ?? agentsOrgs.some((o) => o.toLowerCase() === repo.split("/")[0]?.toLowerCase());
}

/** Where a verified finding goes when security fix PRs are off: a published product-repo advisory upstream, an unpatched
 *  product vulnerability or any other off repo privately to the owner. */
const PRODUCT_UPSTREAM =
  "hand a published advisory upstream instead, with no branch or PR: comment on an open tracker issue with github_issue_comment or file it with github_product_issue; report an unpatched vulnerability in the product's own code, or a non-public or exploit-sensitive detail, privately to the owner (SECURITY.md)";
/** What an agent holding neither product-repo GitHub tool can do: file one task for the owner's board to hand upstream. */
const PRODUCT_FALLBACK =
  "without github_product_issue or github_issue_comment, leave `assignee` out of `task_create` so one task goes to the owner's board to hand the finding upstream";
const findingRoute = (repo: string, productRepo: string | undefined, forNote: boolean): string =>
  isProductRepo(productRepo, repo)
    ? PRODUCT_UPSTREAM
    : forNote
      ? "report the verified finding to the owner privately instead, with no GitHub issue, comment, branch or PR"
      : "report the verified finding to the owner privately instead, with no branch or PR";

export async function publishScopeRefusal(tx: Tx, ws: WorkspaceId, task: TaskId, repo: string, scope: Pick<PushScope, "agentsOrgs" | "holderTools" | "productRepo">, listed: boolean | undefined): Promise<Refusal | undefined> {
  if (securityPrsOpen(repo, listed, scope.agentsOrgs())) return undefined;
  const scoped = await scopedWork(tx, ws, task, scope);
  if (scoped !== true) return scoped || undefined;
  const route = findingRoute(repo, scope.productRepo(), false);
  const sentence = `${route.slice(0, 1).toUpperCase()}${route.slice(1)}${isProductRepo(scope.productRepo(), repo) ? `; ${PRODUCT_FALLBACK}` : ""}`;
  return listed === undefined
    ? refuse("repo_not_maintained", `Security fix PRs are off for ${repo}: ${closedBecause(repo, listed)}. ${sentence}`)
    : refuse("security_prs_off", `Security fix PRs are off for ${repo}: ${closedBecause(repo, listed)}. ${sentence}`);
}

// Which of the two it is, so nobody acts on the wrong one: the owner's setting says no (or couldn't be read just now), or the
// repo is in no Maintainer entry at all, so no setting covers it.
const closedBecause = (repo: string, listed: boolean | undefined) =>
  listed === undefined
    ? `${repo} is not one of the Maintainer's repositories, so no "Security fixes open PRs" setting covers it`
    : `its Maintainer setting "Security fixes open PRs" is off (or the Maintainer couldn't be asked just now)`;

/** The repos of `repos` whose security fix PRs are off, when `task` (or an ancestor) is security-scoped work; none otherwise. */
export async function securityPrsOff(tx: Tx, at: { ws: WorkspaceId; task: TaskId }, repos: { repo: string; listed: boolean | undefined }[], scope: Pick<PushScope, "agentsOrgs" | "holderTools">): Promise<string[]> {
  const off = [...new Set(repos.filter((r) => !securityPrsOpen(r.repo, r.listed, scope.agentsOrgs())).map((r) => r.repo))];
  return off.length && (await scopedWork(tx, at.ws, at.task, scope)) === true ? off : [];
}

export const securityPrsWords = (off: string[], repos: { repo: string; listed: boolean | undefined }[], productRepo: string | undefined): string => {
  const [only] = off;
  const routes =
    off.length === 1 && only !== undefined
      ? `For that repository, ${findingRoute(only, productRepo, true)}`
      : off.map((repo) => `For ${repo}, ${findingRoute(repo, productRepo, true)}`).join(". ");
  const fallback = off.some((repo) => isProductRepo(productRepo, repo)) ? `; ${PRODUCT_FALLBACK}` : "";
  return `Security fix PRs are off for ${off.map((repo) => `${repo} (${closedBecause(repo, repos.find((r) => r.repo === repo)?.listed)})`).join("; ")}. ${routes}${fallback}; work in any other repository named by the task goes ahead as usual`;
};

/**
 * The "Before you build" words for the repos a task names: why a push or PR on any of them is
 * refused for this task's work, told before it builds. Undefined when none is, or when the task's chain can't be read.
 */
export async function securityPrsNote(tx: Tx, at: { ws: WorkspaceId; task: TaskId }, repos: { repo: string; listed: boolean | undefined }[], scope: Pick<PushScope, "agentsOrgs" | "holderTools" | "productRepo">): Promise<string | undefined> {
  const off = await securityPrsOff(tx, at, repos, scope);
  return off.length ? securityPrsWords(off, repos, scope.productRepo()) : undefined;
}

// Whether work on `task` is scoped: it, or an ancestor, was created or is held by an agent granted a holder tool. A chain too
// deep or looping refuses.
async function scopedWork(tx: Tx, ws: WorkspaceId, task: TaskId, scope: Pick<PushScope, "holderTools">): Promise<boolean | Refusal> {
  // The loaded modules' holder tools and every one ever declared: a holder module that is off or refused leaves its work scoped.
  const kept = (await tx.query("select holder_tool from core.publish_scopes where workspace_id = $1", [ws])).rows.map((r) => String(r.holder_tool));
  const tools = [...new Set([...scope.holderTools(), ...kept])];
  if (!tools.length) return false;
  // Granted now, or ever granted while the rule was declared (a retracted grant still scopes its holder's work).
  const holders = new Set(
    (
      await tx.query(
        "select agent_id from core.grants where workspace_id = $1 and connection || '.' || tool = any($2::text[]) union select agent_id from core.publish_scope_holders where workspace_id = $1 and holder_tool = any($2::text[])",
        [ws, tools],
      )
    ).rows.map((r) => String(r.agent_id)),
  );
  if (!holders.size) return false;
  const seen = new Set<string>();
  for (let id: string | null = task; id; ) {
    if (seen.has(id) || seen.size >= MAX_DEPTH) return refuse("security_prs_off", `task ${task}'s parent chain is over ${MAX_DEPTH} deep or loops: nothing was published`);
    seen.add(id);
    const found: { rows: unknown[] } = await tx.query("select parent_id, created_by, assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [ws, id]);
    const t: z.infer<typeof TaskRow> | undefined = TaskRow.safeParse(found.rows[0]).data;
    if (!t) break;
    const creator = z.object({ kind: z.literal("agent"), agent: z.string() }).safeParse(t.created_by).data?.agent;
    if ((creator && holders.has(creator)) || (t.assignee_agent_id && holders.has(t.assignee_agent_id))) return true;
    id = t.parent_id;
  }
  return false;
}
