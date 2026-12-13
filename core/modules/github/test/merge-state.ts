// GitHub's merge state for a PR at a head of forty `a`s: open on main, `ci` and the review status as given, mergeable as given,
// and the base's required checks when given (one answer serves every GraphQL document a test's fake GitHub is asked). A supply-chain
// exception file is in `files` when a test asks, and a review's `commit.oid` says the head it judged (the head unless given).
export function mergeState(o: { checks?: { name: string; conclusion: string | null; required?: boolean }[]; head?: string; merge?: string; fork?: boolean; labels?: string[]; base?: string; queue?: boolean; queued?: boolean; author?: { login: string; bot?: boolean }; required?: string[]; statuses?: { context: string; state: string; required?: boolean }[]; files?: string[]; filesCut?: boolean; reviews?: { state: string; login: string; bot?: boolean; oid?: string }[] } = {}) {
  const nodes: Record<string, unknown>[] = (o.checks ?? [{ name: "ci", conclusion: "SUCCESS" }]).map((c, i) => ({ __typename: "CheckRun", databaseId: 10 + i, name: c.name, status: c.conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion: c.conclusion, startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z", ...(c.required === undefined ? {} : { isRequired: c.required }) }));
  for (const st of o.statuses ?? []) nodes.push({ __typename: "StatusContext", context: st.context, state: st.state, createdAt: "2026-12-07T10:00:00Z", ...(st.required === undefined ? {} : { isRequired: st.required }) });
  const head = o.head ?? "a".repeat(40);
  return {
    data: {
      repository: {
        defaultBranchRef: { name: "main" },
        mergeQueue: o.queue ? { id: "MQ_1" } : null,
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        rebaseMergeAllowed: false,
        // The base branch's rules (base_rules reads them from the same answer): the checks it requires, when given.
        ...(o.required ? { ref: { refUpdateRule: null, rules: { pageInfo: { hasNextPage: false }, nodes: [{ type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: o.required.map((context) => ({ context })) } }] } } } : {}),
        pullRequest: {
          id: "PR_7",
          number: 7,
          state: "OPEN",
          isDraft: false,
          isCrossRepository: o.fork ?? false,
          headRefName: "fix",
          headRefOid: head,
          baseRefName: o.base ?? "main",
          isInMergeQueue: o.queued ?? false,
          mergeStateStatus: o.merge ?? "CLEAN",
          reviewDecision: null,
          ...(o.author ? { author: { __typename: o.author.bot ? "Bot" : "User", login: o.author.login } } : {}),
          reviewRequests: { totalCount: 0, nodes: [] },
          labels: { nodes: (o.labels ?? []).map((name) => ({ name })) },
          files: { pageInfo: { hasNextPage: o.filesCut ?? false }, nodes: (o.files ?? ["src/a.ts"]).map((path) => ({ path })) },
          latestOpinionatedReviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: (o.reviews ?? []).map((r) => ({ state: r.state, commit: { oid: r.oid ?? head }, author: { __typename: r.bot ? "Bot" : "User", login: r.login } })) },
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } } } }] },
        },
      },
    },
  };
}
