// Ship's branch sweep, run here (the credential holder) at ship's request, once a day (modules/ship/service/src/loop.ts sweepDaily):
// the head branches of closed or merged PRs go when that loses nothing. A branch is deleted only when all of these hold:
//   1. the repo's own "Automatically delete head branches" (deleteBranchOnMerge) is on: the repo owner's switch, no new setting;
//   2. it is in this repo (never a fork's) and is not the default branch;
//   3. no open PR uses it as a head (same repo) or as a base (deleting a base closes its children);
//   4. its tip equals the head of a closed or merged PR from it. The delete is a compare-and-swap on that oid (updateRefs
//      beforeOid), so a push after the read keeps the branch, and a PR opened on it after the read is caught by the re-read of
//      the open PRs under the branch lock, right before the delete.
// It loses nothing: the deleted tip is a closed PR's head, which GitHub keeps at refs/pull/<n>/head ("Restore branch").
import { withBranch } from "./branch-lock.ts";

type Json = any;
export const BRANCHES_QUERY = `query($owner: String!, $repo: String!, $after: String, $openAfter: String) {
  repository(owner: $owner, name: $repo) {
    id deleteBranchOnMerge defaultBranchRef { name }
    refs(refPrefix: "refs/heads/", first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { name target { oid } associatedPullRequests(states: [CLOSED, MERGED], first: 100) { nodes { number headRefOid isCrossRepository } } }
    }
    pullRequests(states: OPEN, first: 100, after: $openAfter) {
      pageInfo { hasNextPage endCursor }
      nodes { headRefName baseRefName isCrossRepository }
    }
  }
}`;

export type SweepView = {
  deleteOnMerge: boolean; defaultBranch: string;
  branches: { name: string; tip: string; closed: { number: number; head: string; fork: boolean }[] }[];
  open: { head: string; base: string; fork: boolean }[];
};
/** The branches the rule lets go, each with the oid it is bound to and the closed PR whose head that is. Pure. */
export function sweepable(v: SweepView): { branch: string; tip: string; pr: number }[] {
  if (!v.deleteOnMerge) return [];
  const used = new Set(v.open.flatMap((p) => [p.base, ...(p.fork ? [] : [p.head])]));
  return v.branches.flatMap((b) => {
    const pr = b.name === v.defaultBranch || used.has(b.name) ? undefined : b.closed.find((c) => !c.fork && c.head === b.tip);
    return pr ? [{ branch: b.name, tip: b.tip, pr: pr.number }] : [];
  });
}

type Rest = (method: string, path: string, body?: unknown, o?: { background?: boolean; deadline?: number }) => Promise<{ status: number; body: any }>;
/** Reads the repo's branches and open PRs (every page: an incomplete list never reads as "no open PR"), then deletes each
 *  sweepable branch by compare-and-swap under its branch lock. A read error throws before anything is deleted. */
/** Ship's request gives up at 300 s (ship main.ts): no delete starts after this, so a sweep never outlives the request it answers. */
export const SWEEP_MS = 270_000;
export async function sweep(repo: string, o: {
  graphql: (query: string, vars: Record<string, unknown>) => Promise<Json>;
  actor: { rest: Rest; mutate: (name: "UPDATE_REFS", vars: Record<string, unknown>, o?: { deadline?: number }) => Promise<{ status: number; body: any }> };
  log?: (msg: string, f?: Record<string, unknown>) => void;
  now?: () => number;
  /** The asker hung up: nothing more is deleted. */
  stopped?: () => boolean;
}): Promise<{ deleted: string[]; kept: { branch: string; why: string }[] }> {
  const [owner, name] = repo.split("/");
  const now = o.now ?? Date.now, end = now() + SWEEP_MS;
  const view: SweepView = { deleteOnMerge: false, defaultBranch: "", branches: [], open: [] };
  let id = "", after: string | null = null, openAfter: string | null = null, more = true;
  for (let page = 0; more; page++) {
    const g = await o.graphql(BRANCHES_QUERY, { owner, repo: name, after, openAfter });
    const r = g?.data?.repository;
    if (g?.errors?.length || !r?.refs || !r?.pullRequests) throw new Error(`sweep read of ${repo} incomplete: ${String(g?.errors?.[0]?.message ?? "no repository").slice(0, 200)}`);
    id = r.id; view.deleteOnMerge = r.deleteBranchOnMerge === true; view.defaultBranch = r.defaultBranchRef?.name ?? "";
    if (!view.deleteOnMerge) return { deleted: [], kept: [] }; // not opted in: one read, nothing more
    for (const b of r.refs.nodes ?? []) view.branches.push({ name: b.name, tip: String(b.target?.oid ?? ""), closed: (b.associatedPullRequests?.nodes ?? []).map((c: Json) => ({ number: c.number, head: c.headRefOid, fork: c.isCrossRepository !== false })) });
    for (const p of r.pullRequests.nodes ?? []) view.open.push({ head: p.headRefName, base: p.baseRefName, fork: p.isCrossRepository === true });
    // A finished connection is asked again at its last cursor (an empty page) until the other one ends too.
    after = r.refs.pageInfo.endCursor ?? after; openAfter = r.pullRequests.pageInfo.endCursor ?? openAfter;
    more = r.refs.pageInfo.hasNextPage || r.pullRequests.pageInfo.hasNextPage;
    if (page > 200) throw new Error(`sweep read of ${repo} did not end`);
  }
  const deleted: string[] = [], kept: { branch: string; why: string }[] = [];
  for (const { branch, tip, pr } of sweepable(view)) {
    const outcome = await withBranch(repo, branch, async (): Promise<string | undefined> => {
      if (o.stopped?.()) return "stopped: ship hung up";
      if (now() > end) return "timed out: the next day's sweep takes it";
      // A PR opened or reopened on the branch since the read: any hit, or a read that fails, keeps it.
      for (const q of [`head=${encodeURIComponent(`${owner}:${branch}`)}`, `base=${encodeURIComponent(branch)}`]) {
        const u = await o.actor.rest("GET", `/repos/${repo}/pulls?state=open&${q}`, undefined, { background: true, deadline: end }).catch(() => undefined);
        if (!u || u.status >= 300 || !Array.isArray(u.body) || u.body.length > 0) return "in use"; // only a real empty list says unused
      }
      if (o.stopped?.()) return "stopped: ship hung up";
      const m = await o.actor.mutate("UPDATE_REFS", { input: { repositoryId: id, refUpdates: [{ name: `refs/heads/${branch}`, beforeOid: tip, afterOid: "0".repeat(40) }] } }, { deadline: end }); // a write queued past the deadline fails rather than landing late
      const err = m.status >= 300 ? `GitHub ${m.status}` : m.body?.errors?.[0]?.message;
      return err ? (/expected|oid|stale|not match/i.test(String(err)) ? "moved" : `refused: ${String(err).slice(0, 150)}`) : undefined;
    }).catch((e) => `error: ${String((e as Error).message).slice(0, 150)}`);
    if (outcome) kept.push({ branch, why: outcome }); else { deleted.push(branch); o.log?.("branch swept", { repo, branch, pr }); }
  }
  return { deleted, kept };
}
