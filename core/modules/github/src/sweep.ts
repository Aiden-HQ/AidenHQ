import { z } from "@aidenhq/core-sdk";
import { Refused, type GitHub } from "./client.ts";

// The branch sweep (ported from legacy branch-sweep.ts): a closed or merged PR's head branch may go only when all hold:
//   1. the repo's "Automatically delete head branches" (deleteBranchOnMerge) is on;
//   2. it is in this repo (not a fork's) and not the default branch;
//   3. no open PR uses it as a head (same repo) or as a base (deleting a base closes its children);
//   4. its tip equals a closed or merged PR's head from it, so a later push keeps it.
// Nothing is lost: that tip stays at refs/pull/<n>/head ("Restore branch"). Each deletion is a `branch_delete` bound to the
// tip, which checks rules 2 and 3 again right before it is sent.

export type SweepView = {
  deleteOnMerge: boolean;
  defaultBranch: string;
  branches: { name: string; tip: string; closed: { number: number; head: string; fork: boolean }[] }[];
  open: { head: string; base: string; fork: boolean }[];
};

export function sweepable(v: SweepView): { branch: string; tip: string; pr: number }[] {
  if (!v.deleteOnMerge) return [];
  const used = new Set(v.open.flatMap((p) => [p.base, ...(p.fork ? [] : [p.head])]));
  return v.branches.flatMap((b) => {
    const pr = b.name === v.defaultBranch || used.has(b.name) ? undefined : b.closed.find((c) => !c.fork && c.head === b.tip);
    return pr ? [{ branch: b.name, tip: b.tip, pr: pr.number }] : [];
  });
}

const Info = z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullish() });
const Page = z.looseObject({
  repository: z.looseObject({
    deleteBranchOnMerge: z.boolean(),
    defaultBranchRef: z.looseObject({ name: z.string() }).nullish(),
    refs: z.looseObject({ pageInfo: Info, nodes: z.array(z.looseObject({ name: z.string(), target: z.looseObject({ oid: z.string() }).nullish(), associatedPullRequests: z.looseObject({ nodes: z.array(z.looseObject({ number: z.number(), headRefOid: z.string(), isCrossRepository: z.boolean() })) }) })) }),
    pullRequests: z.looseObject({ pageInfo: Info, nodes: z.array(z.looseObject({ headRefName: z.string(), baseRefName: z.string(), isCrossRepository: z.boolean() })) }),
  }).nullable(),
});
const PAGES = 50;

/** Every branch and open PR of the repo (every page: an incomplete list never reads as "no open PR"). */
export async function sweepView(gh: GitHub, owner: string, name: string): Promise<SweepView> {
  const view: SweepView = { deleteOnMerge: false, defaultBranch: "", branches: [], open: [] };
  let after: string | null = null;
  let openAfter: string | null = null;
  for (let page = 0; ; page++) {
    if (page >= PAGES) throw new Refused(`${owner}/${name} has more branches or open pull requests than the sweep reads`);
    const r: z.infer<typeof Page>["repository"] = Page.parse(await gh.graphql("branch_sweep", { owner, name, after, openAfter })).repository;
    if (!r) throw new Refused(`${owner}/${name} not found`);
    view.deleteOnMerge = r.deleteBranchOnMerge;
    view.defaultBranch = r.defaultBranchRef?.name ?? "";
    if (!view.deleteOnMerge) return view;
    for (const b of r.refs.nodes) view.branches.push({ name: b.name, tip: b.target?.oid ?? "", closed: b.associatedPullRequests.nodes.map((c) => ({ number: c.number, head: c.headRefOid, fork: c.isCrossRepository })) });
    for (const p of r.pullRequests.nodes) view.open.push({ head: p.headRefName, base: p.baseRefName, fork: p.isCrossRepository });
    // A finished connection is asked again at its last cursor (an empty page) until the other one ends too.
    after = r.refs.pageInfo.endCursor ?? after;
    openAfter = r.pullRequests.pageInfo.endCursor ?? openAfter;
    if (!r.refs.pageInfo.hasNextPage && !r.pullRequests.pageInfo.hasNextPage) return view;
  }
}
