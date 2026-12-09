// Which pushes may land, from verified facts only: ported from legacy
// `modules/github/service/src/plan.ts` (`publishPart`, `publishParts`, `shipRefusal`, `holdAdmits`) for the `push`
// action. Pure: no I/O. A refused part names legacy's rule and text; a Tier 1 part goes to the AI reviewer through
// `code.push_reviewed`. PR opens, merges and the rest of the code host's kinds are 3b's.

export type Part = { tier: 0 | 1 | 2; rule: string; reason: string; reject?: boolean };
export type ShipHold = { kind: string; heldKind?: string; heldFor?: string; reason?: string };
/** A push onto one adopted PR's branch, as the code host reads it now (legacy `Ship`, the push fields). */
export type Ship = {
  number: number;
  generation: number;
  expected: string;
  head?: string;
  headRepo?: string | null;
  headRef?: string;
  canModify?: boolean;
  branch?: string;
  bound?: string;
  baseRef?: string;
  // undefined: no ship module can tell (it isn't installed); null: not adopted.
  current?: number | null;
  task?: string;
  hold?: ShipHold;
  filedOn?: string[];
};
export type Branch = {
  repo: string;
  branch: string;
  files?: string[];
  empty?: boolean;
  defaultBranch?: string;
  ship?: Ship;
  handoff?: boolean;
  adopted?: boolean;
};
type PublishState = {
  agentsOrgs: string[];
  instanceRepo?: string;
  productRepo?: string;
  requester: { platform?: boolean };
  // The task's own branch namespace is `agent/<namespace>/…`.
  namespace: string;
};

const T = (tier: 0 | 1 | 2, rule: string, reason: string): Part => ({ tier, rule, reason });
const REJECT = (rule: string, reason: string): Part => ({ tier: 2, rule, reason, reject: true });
const same = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const orgOf = (repo: unknown) => String(repo).split("/")[0];
const GITHUB = /(^|\/)\.github\//;
const SHIP_SCRATCH = /^ship-pr-\d+$/;
const inAgentsOrg = (repo: unknown, s: PublishState) => s.agentsOrgs.some((o) => same(orgOf(repo), o));

/** A plain stall (or Ship's own repair hold) is the one a new head can clear; a reapproval stall waits for a person's review. */
const resumable = (hold: ShipHold) => hold.kind === "stalled" || (hold.kind === "held" && hold.heldKind === "stall" && (!hold.heldFor || hold.heldFor === "repair"));

/** Whether a hold admits this write: a stall admits only the push that resumes the adoption. */
export function holdAdmits(hold: ShipHold, w: { push: boolean; task?: string }): boolean {
  return resumable(hold) && w.push && Boolean(w.task);
}

export function shipRefusal(x: Ship, ref: string): Part | undefined {
  if (x.current === undefined) return REJECT("ship-generation", `${ref}: the ship module isn't installed, so no adoption can be checked`);
  if (x.current === null) return REJECT("ship-generation", `${ref} isn't adopted by ship (handed back, stopped or never handed over)`);
  if (x.current !== x.generation) return REJECT("ship-generation", `${ref}: generation ${x.generation} is stale, the adoption is at ${x.current}`);
  if (x.hold && !holdAdmits(x.hold, { push: x.branch !== undefined, ...(x.task ? { task: x.task } : {}) })) {
    return REJECT("ship-generation", `${ref} is on hold by ship (${x.hold.kind}${resumable(x.hold) ? ": only the push that resumes it may land" : ""}): ${x.hold.reason ?? "no reason given"}`);
  }
  if (x.task && !(x.filedOn ?? []).includes(x.task)) return REJECT("ship-scope", `${ref}: Ship owns this adopted PR and only the fix tasks it files for it may change it; leave its findings, checks and conflicts to Ship, which files a fix task when one is needed`);
  if (x.branch !== undefined && (x.headRepo === null || (x.headRepo !== undefined && !same(x.headRepo, ref.split("#")[0]) && !x.canModify))) return REJECT("ship-fork", `${ref}: its head is in a fork whose author doesn't allow maintainers to push: hold it with a note`);
  if (x.bound !== undefined && x.bound !== x.baseRef) return REJECT("ship-scope", `${ref}'s base changed: it now targets \`${String(x.baseRef ?? "")}\`, not \`${x.bound}\`: read it again`);
  if (x.branch !== undefined && x.branch !== x.headRef) return REJECT("ship-scope", `${ref}: \`${x.branch}\` isn't the PR's head branch`);
  if (!x.head || x.head !== x.expected) return REJECT("ship-head-moved", `${ref} moved to \`${String(x.head ?? "").slice(0, 12)}\` since \`${x.expected.slice(0, 12)}\`: read it again`);
  return undefined;
}

/** A push's parts: Tier 0 wherever code doesn't refuse it, except a push onto an agents-org repo's default branch and a `.github/` change (Tier 1). */
export function publishParts(b: Branch, s: PublishState): Part[] {
  const part = publishPart(b, s);
  const workflows = part.reject ? 0 : (b.files ?? []).filter((f) => GITHUB.test(f)).length;
  // A count, never the path: a file name is repo-controlled text.
  return workflows ? [part, T(1, "github-dir", `it changes ${workflows} file(s) under .github/`)] : [part];
}

function publishPart(b: Branch, s: PublishState): Part {
  if (same(b.repo, s.instanceRepo)) return REJECT("instance-repo", "the instance repo changes only through apply");
  if (!Array.isArray(b.files)) return REJECT("unknown-files", `couldn't tell which files ${b.repo} \`${b.branch}\` changes; try again`);
  if (b.ship) {
    const refused = shipRefusal(b.ship, `${b.repo}#${b.ship.number}`);
    if (refused) return refused;
    if (b.ship.headRepo && !same(b.ship.headRepo, b.repo)) return T(0, "outside-push", `a push to ${b.ship.headRepo}, a contributor's fork of ${b.repo} (outside the agents org)`);
  }
  if (!b.ship && SHIP_SCRATCH.test(b.branch)) return REJECT("ship-scratch-branch", `\`${b.branch}\` is ship's own scratch branch for an adoption: never publish it`);
  const foreign = !b.ship && !b.adopted && !s.requester.platform && !b.branch.startsWith(`agent/${s.namespace}/`);
  const namespace = () => REJECT("branch-namespace", `\`${b.branch}\` isn't this task's branch: name it \`agent/${s.namespace}/<topic>\` and publish again`);
  const grant = () =>
    b.handoff
      ? T(0, "handoff-push", `a push to ${b.repo} \`${b.branch}\`: the branch of an open PR whose task is no longer open, which its successor finishes`)
      : b.adopted
        ? T(0, "adopted-push", `a push to ${b.repo} \`${b.branch}\`: the branch of the open PR this task already took over`)
        : undefined;
  if (same(b.repo, s.productRepo)) {
    if (b.empty || b.branch === b.defaultBranch) return REJECT("product-default-branch", `\`${b.branch}\` is the product repo's default branch: publish a branch and open a PR`);
    return grant() ?? (foreign ? namespace() : T(0, "product-push-branch", "a branch push to the product repo"));
  }
  if (inAgentsOrg(b.repo, s)) {
    return !b.empty && b.branch === b.defaultBranch
      ? T(1, "default-branch", `\`${b.branch}\` is ${b.repo}'s default branch, past its PR checks`)
      : T(0, "agents-org-branch", `${b.empty ? "the first push to empty" : `\`${b.branch}\` of`} ${b.repo} in the agents org`);
  }
  if (b.empty || b.branch === b.defaultBranch) return REJECT("outside-default-branch", `\`${b.branch}\` is ${b.repo}'s default branch, outside the agents org: publish a branch and open a PR`);
  if (foreign) return grant() ?? namespace();
  return T(0, "outside-push", `a branch push to ${b.repo}, outside the agents org`);
}
