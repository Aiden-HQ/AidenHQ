import { expect, it, setSystemTime } from "bun:test";
import { pageErrors, PR_SUBPAGE, syncVelocity } from "../src/velocity.js";
import { GitHubSignInChanged } from "../src/client.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

// The velocity pass against an in-memory store (keyed upserts that answer new / changed / same, like the real one) and a fake GitHub that
// answers by query shape: what lands, with which baseline flag, that a replay is a no-op, that a malformed item is skipped and that a pass
// the rate limit ends resumes from its saved place.
function fake() {
  const tables = new Map<string, Map<string, Record<string, any>>>();
  const scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  const issues: { repo: string; number: number; kind: string; source_updated_at: string }[] = [];
  const store = {
    scope: async (s: string) => scopes.get(s) ?? { baselined: false, cursor: null },
    scopesByPrefix: async (p: string) => new Map([...scopes].filter(([k]) => k.startsWith(p)).map(([k, v]) => [k, { ...v, syncedAt: 0 }])),
    // Like the SDK's SQL: `true` sets the marker, `false` keeps an existing one (a place is saved on every pass while it is baselined).
    saveScope: async (s: string, cursor: string | null, baselined = false) => void scopes.set(s, { baselined: baselined || !!scopes.get(s)?.baselined, cursor: cursor ?? scopes.get(s)?.cursor ?? null }),
    upsert: async (t: { name: string; key: string[] }, row: Record<string, any>, o: { baseline: boolean }) => {
      const rows = tables.get(t.name) ?? tables.set(t.name, new Map()).get(t.name)!;
      const key = t.key.map((k) => row[k]).join("/");
      const cur = rows.get(key);
      if (!cur) return (rows.set(key, { ...row, baseline: o.baseline }), "new");
      if (Object.keys(row).every((k) => JSON.stringify(cur[k]) === JSON.stringify(row[k]))) return "same";
      rows.set(key, { ...cur, ...row, ...(o.baseline ? {} : { baseline: false }) });
      return "changed";
    },
    pool: {
      query: async (sql: string, params: any[]) => {
        if (sql.includes("FROM src_github.issue i")) {
          const stat = tables.get("pr_stat") ?? new Map();
          return { rows: issues.filter((i) => i.kind === "pr" && (params[0] as string[]).includes(i.repo.toLowerCase()) && i.source_updated_at >= params[1]
            && !((stat.get(`${i.repo}/${i.number}`)?.source_updated_at ?? "") >= i.source_updated_at)).sort((a, b) => b.source_updated_at.localeCompare(a.source_updated_at)) };
        }
        // The one-time baseline re-check: which of these repos have at least one row in the part's table.
        const have = /^SELECT DISTINCT lower\(repo\) AS repo FROM src_github\.(\w+) /.exec(sql);
        if (have) {
          const names = params[0] as string[];
          const repos = new Set([...(tables.get(have[1]!)?.values() ?? [])].map((r) => String(r.repo).toLowerCase()));
          return { rows: names.filter((n) => repos.has(n)).map((repo) => ({ repo })) };
        }
        if (sql.startsWith("DELETE FROM src_github.scope")) { scopes.delete(params[0] as string); return { rows: [] }; }
        if (sql.startsWith("UPDATE src_github.scope SET baselined_at = NULL")) { const sc = scopes.get(params[0] as string); if (sc) sc.baselined = false; return { rows: [] }; }
        if (sql.startsWith("DELETE FROM src_github.coverage_repo")) { return { rows: [] }; }
        if (sql.includes("FROM src_github.pr_stat s")) {
          const checks = [...(tables.get("ci_check")?.values() ?? [])];
          return { rows: [...(tables.get("pr_stat")?.values() ?? [])].filter((s) => (params[0] as string[]).includes(s.repo.toLowerCase()) && s.source_updated_at >= params[1]
            && (checks.some((c) => c.repo === s.repo && c.pr_number === s.pr_number && c.head_sha === s.head_sha && c.status !== "completed")
              || (s.state === "open" && !checks.some((c) => c.repo === s.repo && c.pr_number === s.pr_number && c.head_sha === s.head_sha)))).map((s) => ({ repo: s.repo, number: s.pr_number, source_updated_at: s.source_updated_at })) };
        }
        const gone = /^DELETE FROM src_github\.(pr_file|pr_comment|pr_thread) /.exec(sql);
        if (gone) {
          const col = { pr_file: "path", pr_comment: "comment_id", pr_thread: "thread_id" }[gone[1]!]!;
          const rows = tables.get(gone[1]!);
          for (const [k, f] of rows ?? []) if (f.repo === params[0] && f.pr_number === params[1] && !params[2].includes(f[col])) rows!.delete(k);
          return { rows: [] };
        }
        const runs = [...(tables.get("wf_run")?.values() ?? [])].filter((r) => r.repo.toLowerCase() === params[0]);
        if (sql.includes("status <> 'completed'")) return { rows: runs.filter((r) => r.status !== "completed" && r.created_at_src >= params[1] && r.created_at_src < params[2]) };
        if (sql.includes("jobs_attempt IS NULL")) return { rows: runs.filter((r) => r.status === "completed" && !(r.jobs_attempt >= r.run_attempt) && r.created_at_src >= params[1] && r.head_branch === params[2]) };
        return { rows: [] };
      },
    },
  };
  return { store: store as unknown as SourceStore, tables, scopes, issues };
}

const pr = (number: number, updatedAt: string, extra: Record<string, any> = {}): any => ({
  number, url: `https://github.com/o/a/pull/${number}`, title: `PR ${number}`, state: "MERGED", isDraft: false, createdAt: "2026-11-20T09:00:00Z", updatedAt, mergedAt: "2026-11-21T09:00:00Z", closedAt: "2026-11-21T09:00:00Z",
  additions: 10, deletions: 2, changedFiles: 3, headRefOid: `head${number}`, baseRefName: "main", mergeCommit: { oid: `merge${number}` }, author: { login: "ann", __typename: "User", databaseId: 1 }, mergedBy: { login: "bob" },
  labels: { nodes: [{ name: "port" }] }, fc: { totalCount: 2, nodes: [{ commit: { authoredDate: "2026-11-19T10:00:00Z", committedDate: "2026-11-19T10:05:00Z" } }] },
  hc: { nodes: [{ commit: { oid: `head${number}`, statusCheckRollup: { contexts: { nodes: [
    { __typename: "CheckRun", id: "CR77", name: "build", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-11-20T09:10:00Z", completedAt: "2026-11-20T09:20:00Z", checkSuite: { app: { name: "GitHub Actions" } } },
    { __typename: "StatusContext", context: "ci/other", state: "SUCCESS", createdAt: "2026-11-20T09:11:00Z" }] } } } }] },
  reviews: { nodes: [{ id: `RV${number}`, state: "APPROVED", submittedAt: "2026-11-20T12:00:00Z", author: { login: "bob", __typename: "User", databaseId: 2 }, commit: { oid: `head${number}` } }, { id: "RVP", state: "PENDING", submittedAt: null }] },
  timelineItems: { nodes: [{ __typename: "ReviewRequestedEvent", id: `RR${number}`, createdAt: "2026-11-20T09:30:00Z", actor: { login: "ann" }, requestedReviewer: { __typename: "User", login: "bob" } },
    { __typename: "MergedEvent", id: `M${number}`, createdAt: "2026-11-21T09:00:00Z", actor: { login: "bob" } }] },
  ...extra,
});
const commitNode = (oid: string, committedDate: string, message: string) => ({ oid, message, messageHeadline: message.split("\n")[0], authoredDate: committedDate, committedDate, additions: 5, deletions: 1, changedFilesIfAvailable: 2, author: { email: oid === "c1" ? "ann@example.com" : "1+bob@users.noreply.github.com", user: { login: "ann" } }, associatedPullRequests: { nodes: oid === "c1" ? [{ number: 1 }] : [] } });

/** What GitHub's parser would refuse outright: unbalanced braces, anything but fragment definitions after the operation (a stray `rateLimit` there is invalid), a spread of a fragment never defined. */
function wellFormed(q: string) {
  const bare = q.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  let depth = 0;
  let end = -1;
  for (const [i, ch] of [...bare].entries()) {
    if (ch === "{" || ch === "(") depth++;
    if (ch === "}" || ch === ")") depth--;
    if (depth < 0) throw new Error(`unbalanced query: ${q}`);
    if (depth === 0 && end < 0 && ch === "}") end = i;
  }
  if (depth !== 0) throw new Error(`unbalanced query: ${q}`);
  const rest = bare.slice(end + 1).trim();
  if (rest && !rest.startsWith("fragment ")) throw new Error(`text after the operation: ${rest.slice(0, 60)}`);
  if (/\.\.\.PR\b/.test(bare) && !/fragment PR on PullRequest/.test(bare)) throw new Error("fragment PR is used but not defined");
}

function github(o: { walk?: (after: string | null) => any; walkErrors?: any[]; queue?: Record<number, any>; limitOn?: (q: string) => boolean; failOn?: (q: string) => boolean; signInChangeOn?: (q: string) => boolean; errorOn?: (q: string) => boolean; more?: (q: string) => any; queueErrors?: any[]; releases?: (after: string | null) => any; deploys?: (after: string | null) => any; deployErrors?: () => any[]; pushed?: string; details?: (after: string | null) => any; rest?: (path: string) => any; cost?: number } = {}) {
  const queries: string[] = [];
  const repos = [
    { full_name: "o/a", archived: false, fork: false, pushed_at: o.pushed ?? "2026-11-21T10:00:00Z", default_branch: "main" },
    { full_name: "o/old", archived: true, fork: false, pushed_at: "2026-01-01T00:00:00Z", default_branch: "main" },
    { full_name: "o/fork", archived: false, fork: true, pushed_at: "2026-11-21T10:00:00Z", default_branch: "main" },
  ];
  const gh = {
    account: async () => ({ user: false, projects: true }),
    request: async (_org: string, _m: string, path: string, body?: any) => {
      if (path.startsWith("/orgs/o/repos")) return repos;
      if (o.rest && path.startsWith("/repos/o/a/")) return o.rest(path);
      if (path.startsWith("/repos/")) return repos.find((r) => `/repos/${r.full_name}` === path);
      const q: string = body.query;
      wellFormed(q);
      queries.push(q);
      if (o.limitOn?.(q)) throw Object.assign(new Error("rate limited"), { need: { cause: "rate_limited", until: "x" } });
      if (o.failOn?.(q)) throw Object.assign(new Error("GitHub GraphQL answered 502"), { status: 502 });
      if (o.signInChangeOn?.(q)) throw new GitHubSignInChanged("the GitHub sign-in changed while a retry waited to be admitted");
      if (o.errorOn?.(q)) return { data: { repository: null }, errors: [{ type: "FORBIDDEN", path: ["repository"] }] };
      if (q.includes("contexts(first:100, after:")) return o.more!(q);
      if (q.includes("...PRX")) return { data: { repository: { pullRequests: o.details?.(/after:"([^"]+)"/.exec(q)?.[1] ?? null) ?? { pageInfo: { hasNextPage: false }, nodes: [] } }, rateLimit: { cost: o.cost ?? 1 } } };
      if (q.includes("pullRequests(first:")) return { data: { repository: { pullRequests: o.walk?.(/after:"([^"]+)"/.exec(q)?.[1] ?? null) ?? { pageInfo: { hasNextPage: false }, nodes: [] } } }, ...(o.walkErrors?.length ? { errors: o.walkErrors } : {}) };
      if (q.includes("pullRequest(number:")) {
        // A retry reads `repository{ p<i>: pullRequest(number:<n>) }`; a batched read wraps each repo as `r<k>: repository{ p<n>: … }`.
        const data: any = {};
        const chunks = q.split(/r\d+: repository/);
        const pick = (part: string) => Object.fromEntries([...part.matchAll(/p(\d+): pullRequest\(number:(\d+)\)/g)].map((m) => [`p${m[1]}`, o.queue?.[Number(m[2])] ?? null]));
        if (chunks.length > 1) { chunks.slice(1).forEach((part, i) => { data[`r${i}`] = pick(part); }); return { data, errors: o.queueErrors ?? [{ type: "FORBIDDEN", path: ["r9"] }] }; }
        return { data: { repository: pick(q) }, errors: o.queueErrors ?? [{ type: "FORBIDDEN", path: ["r9"] }] };
      }
      if (q.includes("history(")) return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [commitNode("c1", "2026-11-21T09:30:00Z", 'Revert "x"\n\nThis reverts commit abc.\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'), commitNode("c2", "2026-11-21T08:00:00Z", "feat: y")] } } } } } };
      if (q.includes("deployments(")) return { data: Object.fromEntries([...q.matchAll(/(r\d+): repository/g)].map((m) => [m[1], { deployments: o.deploys ? o.deploys(/after:"([^"]+)"/.exec(q)?.[1] ?? null) : { pageInfo: { hasNextPage: false }, nodes: [{ id: "DEP3", environment: "production", createdAt: "2026-11-21T09:10:00Z", commit: { oid: "c1" }, latestStatus: { state: "SUCCESS", createdAt: "2026-11-21T09:12:00Z" } }] } }])), ...(o.deployErrors?.().length ? { errors: o.deployErrors() } : {}) };
      if (q.includes("releases(first")) {
        const release = { pageInfo: { hasNextPage: false }, nodes: [{ id: "REL9", tagName: "v1", name: "v1", isDraft: false, isPrerelease: false, createdAt: "2026-11-21T09:00:00Z", publishedAt: "2026-11-21T09:05:00Z", url: "u", tagCommit: { oid: "c1" } }] };
        return { data: Object.fromEntries([...q.matchAll(/(r\d+): repository/g)].map((m) => [m[1], { releases: o.releases ? o.releases(/after:"([^"]+)"/.exec(q)?.[1] ?? null) : release }])) };
      }
      return { data: Object.fromEntries([...q.matchAll(/(r\d+): repository/g)].map((m) => [m[1], {
        deployments: { pageInfo: { hasNextPage: false }, nodes: [{ id: "DEP3", environment: "production", createdAt: "2026-11-21T09:10:00Z", commit: { oid: "c1" }, latestStatus: { state: "SUCCESS", createdAt: "2026-11-21T09:12:00Z" } }] },
      }])) };
    },
  };
  return { gh: gh as any, queries };
}

const NOW = Date.parse("2026-11-22T00:00:00Z");
const BUDGET = 10 * 60_000;

it("velocity: a baseline read whole with no rows is marked empty and is not reopened on later passes", async () => {
  const { store, scopes } = fake();
  // A repo whose window genuinely holds no PRs and no commits. The read says so with a real connection, so it must not be mistaken for the
  // silent-done shape and reopened every pass: its place keeps `empty` and the passes after it read nothing.
  const empty = () => ({ pageInfo: { hasNextPage: false }, nodes: [] });
  const g = github({ walk: empty, releases: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  const request = g.gh.request;
  const base = request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) =>
    body?.query?.includes("history(") ? { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [] } } } } } }
      : base(org, method, path, body, o);
  const request2 = g.gh.request;
  let prReads = 0;
  let commitReads = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("pullRequests(first:")) prReads++;
    if (body?.query?.includes("history(")) commitReads++;
    return request2(org, method, path, body, o);
  };
  const first: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass: first });
  let s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.empty).toBeTruthy();
  expect(s.commits?.empty ?? "MISSING:" + JSON.stringify(s.commits)).toBeTruthy();
  expect(s.reads.prs).toContain("empty");
  expect(s.reads.commits).toContain("empty");
  expect(first).toMatchObject({ fetched: 1, finished: true });
  // Two passes later nothing is reopened: the proofs stand and no window is read again.
  for (const at of [3_600_000, 2 * 3_600_000]) await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + at });
  s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.replay).toBeUndefined();
  expect(s.commits.unread?.["page:start"]).toBeUndefined();
  expect(prReads).toBe(1);
  expect(commitReads).toBe(1);
});

it("velocity: a done PR baseline with no rows is reopened again when its first replay was spent empty, and its PRs land", async () => {
  const { store, tables, scopes } = fake();
  // wallet-playground's live shape: an older walk stamped `prs.done` with no rows; a fixed walk reopened it once, but that replay was spent
  // on a read that landed nothing, so the place is `done` with no `empty` proof and no rows still, a day later. The audit must give it another
  // bounded reopen, and this time the read lands the in-window PRs.
  const spent = new Date(NOW - 24 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    // `prsReopenRev: 2`: the first reopen was already spent by a read under the read-time accounting, so this pass's read is the second.
    rev: 3, walkRev: 1, prsReopenRev: 2, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", reopens: 1, auditAt: spent },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z"), pr(70, "2026-11-04T14:32:50Z")] }) });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: true });
  expect(tables.get("pr_stat")!.get("o/a/70")).toMatchObject({ state: "merged", baseline: true });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.reopens).toBe(2); // the reopen was counted, not free to repeat forever
  expect(s.reads.prs).toContain("rows");
});

it("velocity: a repo whose commits stop at the window start with no rows is an owed-first commit read, not left to section 2", async () => {
  const { store, tables, scopes } = fake();
  // bor-ghsa's shape: a completed window at the 365-day start with no commit rows, and a hole recorded a day ago. Section 0's workflow-run read
  // is allowed to spend the whole pass, so at the old order section 2 is never reached and the hole stays empty forever. Owed-first reads the
  // due hole before section 0, so its commits land whatever the pass later spends.
  const through = new Date(NOW - 365 * 86_400_000).toISOString();
  const t1 = new Date(NOW - 24 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { through, pushed: "2026-11-21T10:00:00Z", began: t1, holeSince: through, unread: { "page:start": { at: t1, error: "Resource not accessible by integration", tries: 4 } } },
    releases: { through: "2025-11-21T09:00:00Z" }, deployments: { through: "2025-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  tables.set("pr_stat", new Map([["o/a/69", { repo: "o/a", pr_number: 69 }]]));
  const order: string[] = [];
  setSystemTime(NOW);
  try {
    const g = github({});
    const base = g.gh.request;
    g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
      if (body?.query?.includes("history(")) order.push("commits");
      // The workflow-run read (section 0) takes the whole pass. Any commit read before it is the owed-first walk's.
      if (path.includes("/actions/runs")) setSystemTime(NOW + BUDGET);
      return base(org, method, path, body, o);
    };
    await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline: NOW + BUDGET });
  } finally { setSystemTime(); }
  expect(order).toContain("commits"); // the due hole was read before section 0 could spend the pass
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ sha: "c1" }); // and its commits landed
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.unread).toBeUndefined();
  expect(s.commits.through).toBe("2026-11-21T09:30:00Z");
});

it("velocity: a baseline page whose only PR was refused is not reported as an empty window", async () => {
  const { store, tables, scopes } = fake();
  // GitHub answers the page with one PR but refuses its own row fields: nothing is safe to write, so no row lands. That is not an empty
  // window (an empty window would be reopened never; this one is owed a retry), and the coverage row must say so rather than "empty".
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] }),
    walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "title"], message: "Resource not accessible by integration" }],
  });
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  expect(tables.get("pr_stat")?.size ?? 0).toBe(0);
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.empty).toBeUndefined(); // never claimed empty
  expect(s.prs.unread["69"]).toBeDefined(); // kept for a retry
  expect(s.reads.prs).toContain("refused");
  expect(tables.get("coverage_repo")!.get("o/a")!.prs_read).toContain("refused");
});

it("velocity: a persistently refused repo still finishes every pass, with the refusal kept in its coverage verdict", async () => {
  const { store, scopes, tables } = fake();
  // The live shape: one org repo's reads are refused on every pass while the rest of the scope is whole. The refusal is recorded in the
  // repo's place for its next read, so it must not leave the pass unfinished (the completeness key counts only finished passes), and it
  // must stay visible in the repo's own coverage verdict.
  const g = github({ errorOn: (q) => q.includes("pullRequests(first:") });
  for (const at of [0, 900_000, 1_800_000]) {
    const pass: any = {};
    await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + at, pass });
    expect(pass).toMatchObject({ finished: true });
    expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).reads.prs).toContain("refused:");
    expect(tables.get("coverage_repo")!.get("o/a")!.prs_read).toContain("refused:");
  }
  // Past its tries the walk records the page for a later replay and marks the baseline done, still finished and still refused.
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + 3_600_000, pass });
  expect(pass).toMatchObject({ finished: true });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true);
  expect(s.prs.replay?.["page:start"]).toBeDefined();
  expect(tables.get("coverage_repo")!.get("o/a")!.prs_read).toContain("refused:");
});

it("velocity: a pass that ends mid-walk reports the PR read in progress, not refused", async () => {
  const { store, scopes } = fake();
  // A first baseline with two pages: the pass's budget ends after page 1 read clean, before page 2. Nothing was refused and no page was kept
  // for replay, so the coverage row must say the read is still in progress rather than inventing a refusal that never happened.
  setSystemTime(NOW);
  try {
    const g = github({ walk: (after) => after === null
      ? { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }
      : { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-20T09:00:00Z")] } });
    const base = g.gh.request;
    g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
      const res = await base(org, method, path, body, o);
      if (body?.query?.includes("pullRequests(first:") && !/after:/.test(body.query)) setSystemTime(NOW + BUDGET); // page 1 ends the pass
      return res;
    };
    await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline: NOW + BUDGET });
  } finally { setSystemTime(); }
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBeFalsy(); // the walk resumes next pass
  expect(s.reads.prs).toContain("in progress");
  expect(s.reads.prs).not.toContain("refused");
  expect(s.prs.replay).toBeUndefined(); // nothing was refused or kept for replay
});

it("velocity: a commit-hole replay cut by the budget is still an owed-first read on the next pass", async () => {
  const { store, tables, scopes } = fake();
  // A due hole is reopened, page 1 lands and the budget ends: `page:start` is gone and `through` unset, with `since`/`after` carrying the
  // place reached. Section 2 would resume it, but a busy pass never reaches section 2 — the same starvation the hole had. Owed-first must keep
  // resuming it until it completes.
  const since = new Date(NOW - 365 * 86_400_000).toISOString();
  const t1 = new Date(NOW - 24 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { since, pushed: "2026-11-21T10:00:00Z", began: t1, after: "c1", top: "2026-11-20T00:00:00Z" },
    releases: { through: "2025-11-21T09:00:00Z" }, deployments: { through: "2025-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  tables.set("pr_stat", new Map([["o/a/69", { repo: "o/a", pr_number: 69 }]]));
  const order: string[] = [];
  setSystemTime(NOW);
  try {
    const g = github({});
    const base = g.gh.request;
    g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
      if (body?.query?.includes("history(")) order.push("commits");
      if (path.includes("/actions/runs")) setSystemTime(NOW + BUDGET); // section 0 spends the pass
      return base(org, method, path, body, o);
    };
    await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline: NOW + BUDGET });
  } finally { setSystemTime(); }
  expect(order).toContain("commits"); // the in-progress hole was resumed before section 0 spent the pass
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.through).toBe("2026-11-21T09:30:00Z"); // and it finished
});

it("velocity: a window whose only PRs are older than it is empty, not refused", async () => {
  const { store, scopes } = fake();
  // The first page holds a PR updated before the 365-day window. The walk skips it as out of window, so the window is genuinely empty; the
  // coverage row must say empty (and not reopen on that read) rather than "refused" for a PR it never had to read.
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(2, "2025-01-01T00:00:00Z")] }) });
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.empty).toBeTruthy();
  expect(s.reads.prs).toContain("empty");
});

it("velocity: a retried PR that lands updates the read verdict from refused to rows", async () => {
  const { store, tables, scopes } = fake();
  // A baselined repo that already has PR rows recorded PR 69 unread with a refused verdict; its retry succeeds on a later pass with no page
  // replay due. The coverage row must stop reporting a refusal once the row landed, or it would read as failing forever. (The other row keeps
  // this out of the false-empty reopen, which is its own case below.)
  tables.set("pr_stat", new Map([["o/a/5", { repo: "o/a", pr_number: 5 }]]));
  const t1 = new Date(NOW - 10 * 60_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, reads: { prs: "refused: Resource not accessible by integration" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z",
      unread: { 69: { at: t1, error: "Resource not accessible by integration", tries: 1, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => { throw new Error("a done repo's window is not walked"); }, queue: { 69: pr(69, "2026-11-02T12:19:17Z") }, queueErrors: [] });
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged" });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.unread?.[69]).toBeUndefined();
  expect(s.reads.prs).toContain("rows");
  expect(s.reads.prs).not.toContain("refused");
});

it("velocity: a repo's first read lands 365 days as baseline rows, a replay writes nothing, and a changed PR is read live", async () => {
  const { store, tables, scopes, issues } = fake();
  const walk = () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z", { body: "Does x.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)" }), pr(2, "2025-06-01T00:00:00Z")] }); // #2 is older than 365 days: not part of the baseline
  const { gh, queries } = github({ walk, queue: { 7: pr(7, "2026-11-21T20:00:00Z", { state: "OPEN", mergedAt: null }) } });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW, pass });

  expect([...tables.get("pr_stat")!.keys()]).toEqual(["o/a/1"]);
  expect(tables.get("pr_stat")!.get("o/a/1")).toMatchObject({ state: "merged", additions: 10, changed_files: 3, commit_count: 2, first_commit_authored_at: "2026-11-19T10:00:00Z", head_sha: "head1", base_ref: "main", merged_by: "bob", labels: ["port"], author_type: "User", ai_tools: ["claude"], baseline: true });
  expect(tables.get("pr_review")!.get("o/a/RV1")).toMatchObject({ reviewer: "bob", state: "approved", submitted_at: "2026-11-20T12:00:00Z" });
  expect(tables.get("pr_review")!.size).toBe(1); // the pending review isn't submitted
  expect([...tables.get("pr_event")!.values()].map((e) => e.kind)).toEqual(["review_requested", "merged"]);
  expect(tables.get("pr_event")!.get("o/a/RR1")).toMatchObject({ subject: "bob", actor: "ann" });
  expect(tables.get("ci_check")!.get("o/a/1/head1/run:CR77")).toMatchObject({ name: "build", conclusion: "success", started_at: "2026-11-20T09:10:00Z", completed_at: "2026-11-20T09:20:00Z", app: "GitHub Actions" });
  expect(tables.get("ci_check")!.get("o/a/1/head1/status:ci/other")).toMatchObject({ status: "completed", conclusion: "success", completed_at: "2026-11-20T09:11:00Z" });
  expect(tables.get("users")!.get("2")).toMatchObject({ handle: "bob" });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ author_login: "ann", author_email: "ann@example.com", pr_number: 1, is_revert: true, message_line: 'Revert "x"', ai_tools: ["claude"], baseline: true });
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ author_email: null, is_revert: false, ai_tools: [] }); // a noreply address is not an email
  expect(tables.get("gh_release")!.get("o/a/REL9")).toMatchObject({ tag: "v1", target_sha: "c1", published_at: "2026-11-21T09:05:00Z" });
  expect(tables.get("deployment")!.get("o/a/DEP3")).toMatchObject({ environment: "production", sha: "c1", state: "success", state_at: "2026-11-21T09:12:00Z" });
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ prs_done: true, baselined: true });
  expect([...tables.get("coverage_repo")!.keys()]).toEqual(["o/a"]); // the archived repo and the fork aren't covered
  expect(scopes.get("velocity:o/a")?.baselined).toBe(true);
  expect(pass).toEqual({ total: 1, fetched: 1, finished: true });

  // The same window again (repo pushed since, hour later): every write is a no-op.
  const rewritten = await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 2 * 3_600_000 });
  expect(rewritten).toBe(0);
  expect(tables.get("repo_commit")!.size).toBe(2);

  // Rows from before ai_tools existed (a saved place without `rev`): the baseline window is read again and the old rows get filled.
  const sc = scopes.get("velocity:o/a")!;
  scopes.set("velocity:o/a", { ...sc, cursor: JSON.stringify({ ...JSON.parse(sc.cursor!), rev: undefined }) });
  for (const t of ["pr_stat", "repo_commit"]) for (const row of tables.get(t)!.values()) delete row.ai_tools;
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 3 * 3_600_000 });
  expect(tables.get("pr_stat")!.get("o/a/1")).toMatchObject({ ai_tools: ["claude"], baseline: true });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ ai_tools: ["claude"] });

  // A PR the issue sync saw change: one batched read, written live (not baseline); read again it is a no-op.
  issues.push({ repo: "o/a", number: 7, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" }, { repo: "o/other", number: 1, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  queries.length = 0;
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 3 * 3_600_000 });
  expect(queries.filter((q) => q.includes("pullRequest(number:")).length).toBe(1);
  expect(tables.get("pr_stat")!.get("o/a/7")).toMatchObject({ state: "open", baseline: false });
  queries.length = 0;
  expect(await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 4 * 3_600_000 })).toBe(0);
  expect(queries.some((q) => q.includes("pullRequest(number:"))).toBe(false);
});

it("velocity: a named repo the coverage listing can't read keeps the pass unfinished, naming it", async () => {
  const { store } = fake();
  const g = github({});
  const base = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (path === "/repos/o/gone") throw Object.assign(new Error("GitHub answered 502"), { status: 502 });
    return base(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a", "o/gone"], now: NOW, pass });
  expect(pass).toMatchObject({ total: 1, fetched: 1, finished: false, detail: "a named repo could not be read when the pass listed its coverage" });
});

it("velocity: a pass whose deadline ends the releases batch records the budget, not a refusal", async () => {
  const { store } = fake();
  const g = github({});
  const base = g.gh.request;
  let reads = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    // The first page has another one, and the clock is past the deadline by the time the loop asks for it.
    if (body?.query?.includes("releases(first:") && reads++ === 0) {
      setSystemTime(NOW + BUDGET);
      return { data: { r0: { releases: { pageInfo: { hasNextPage: true, endCursor: "rel1" }, nodes: [] } } } };
    }
    return base(org, method, path, body, o);
  };
  const pass: any = {};
  setSystemTime(NOW);
  try { await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline: NOW + BUDGET, pass }); } finally { setSystemTime(); }
  expect(pass).toMatchObject({ finished: false, detail: "the pass hit its time budget" });
});

it("velocity: a releases batch refused after the deadline records the refusal, not the budget", async () => {
  const { store } = fake();
  const g = github({});
  const base = g.gh.request;
  let reads = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    // Page 1 names another page, and the page-2 read both passes the deadline and throws: the refusal is what stopped the batch.
    if (body?.query?.includes("releases(first:") && reads++ === 0) return { data: { r0: { releases: { pageInfo: { hasNextPage: true, endCursor: "rel1" }, nodes: [] } } } };
    if (body?.query?.includes("releases(first:")) { setSystemTime(NOW + BUDGET); throw new Error("GitHub GraphQL answered 502"); }
    return base(org, method, path, body, o);
  };
  const pass: any = {};
  setSystemTime(NOW);
  try { await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline: NOW + BUDGET, pass }); } finally { setSystemTime(); }
  // The refusal is what stopped the batch, so it is the pass's cut reason even though the clock also ran out.
  expect(pass).toMatchObject({ finished: false, detail: "a releases/deployments batch was refused" });
});

it("velocity: a malformed pull request is skipped and the rest land", async () => {
  const { store, tables, issues } = fake();
  const { gh } = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 8: { number: 8 }, 9: pr(9, "2026-11-21T20:00:00Z") } });
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW });
  issues.push({ repo: "o/a", number: 8, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" }, { repo: "o/a", number: 9, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  const warnings: string[] = [];
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 3_600_000, log: { info: () => undefined, warn: ((_f: object, m: string) => void warnings.push(m)) as any } });
  expect([...tables.get("pr_stat")!.keys()]).toEqual(["o/a/9"]);
  expect(warnings).toContain("src_github velocity: a pull request was skipped");
});

it("velocity: a baseline the rate limit interrupts resumes from its saved place, and a coverage naming one repo reads only that repo", async () => {
  const { store, tables, scopes } = fake();
  const page = (after: string | null) => after
    ? { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-10T00:00:00Z")] }
    : { pageInfo: { hasNextPage: true, endCursor: "cur1" }, nodes: [pr(1, "2026-11-21T00:00:00Z")] };
  let limit = true;
  const { gh, queries } = github({ walk: page, limitOn: (q) => limit && q.includes("after:\"cur1\"") });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { coverage: ["o/a"], now: NOW, pass });
  expect([...tables.get("pr_stat")!.keys()]).toEqual(["o/a/1"]);
  // The cut is recorded on the pass itself, naming the rate reserve, so the row says why it is unfinished.
  expect(pass).toMatchObject({ total: 1, fetched: 0, finished: false, detail: "the rate reserve ended this pass" });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs).toMatchObject({ after: "cur1" });
  expect(scopes.get("velocity:o/a")!.baselined).toBe(false);

  limit = false;
  queries.length = 0;
  const whole: any = {};
  await syncVelocity(store, gh, "o", { coverage: ["o/a"], now: NOW + 900_000, pass: whole });
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/1", "o/a/2"]);
  expect(queries.filter((q) => q.includes("pullRequests(first:")).length).toBe(1); // only the rest
  // A fully-read pass is finished and carries no cut reason.
  expect(whole).toMatchObject({ fetched: 1, finished: true });
  expect(whole.detail).toBeUndefined();
  expect(scopes.get("velocity:o/a")!.baselined).toBe(true);
});

const run = (id: string, status: string, conclusion: string | null) => ({ __typename: "CheckRun", id, name: id, status, conclusion, startedAt: "2026-11-21T09:00:00Z", completedAt: conclusion ? "2026-11-21T09:30:00Z" : null, checkSuite: { app: { name: "Actions" } } });
const withContexts = (number: number, nodes: any[], pageInfo = { hasNextPage: false, endCursor: null as string | null }) => {
  const p = pr(number, "2026-11-21T20:00:00Z", { state: "OPEN", mergedAt: null });
  p.hc.nodes[0].commit.statusCheckRollup.contexts = { pageInfo, nodes };
  return p;
};

it("velocity: more than a page of check contexts is read to the end, and a head with a check still running is read again until it settles", async () => {
  const { store, tables, issues } = fake();
  let node = withContexts(11, [run("A", "COMPLETED", "SUCCESS"), run("B", "IN_PROGRESS", null)], { hasNextPage: true, endCursor: "ctx1" });
  const { gh } = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 11: node },
    more: (q) => (expect(q).toContain('object(oid:"head11")'), { data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [run("C", "COMPLETED", "FAILURE")] } } } } } }),
  });
  await syncVelocity(store, gh, "o", { now: NOW });
  issues.push({ repo: "o/a", number: 11, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  await syncVelocity(store, gh, "o", { now: NOW + 3_600_000 });
  expect([...tables.get("ci_check")!.keys()].sort()).toEqual(["o/a/11/head11/run:A", "o/a/11/head11/run:B", "o/a/11/head11/run:C"]);
  expect(tables.get("ci_check")!.get("o/a/11/head11/run:B")).toMatchObject({ status: "in_progress", conclusion: null });

  // The PR itself didn't change, but B is still running: it is read again, and once B has finished it no longer is.
  node = withContexts(11, [run("A", "COMPLETED", "SUCCESS"), run("B", "COMPLETED", "SUCCESS")]);
  const again = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 11: node } });
  await syncVelocity(store, again.gh, "o", { now: NOW + 2 * 3_600_000 });
  expect(tables.get("ci_check")!.get("o/a/11/head11/run:B")).toMatchObject({ status: "completed", conclusion: "success" });
  again.queries.length = 0;
  await syncVelocity(store, again.gh, "o", { now: NOW + 3 * 3_600_000 });
  expect(again.queries.some((q) => q.includes("pullRequest(number:"))).toBe(false);
});

it("velocity: two pull requests on one head each keep their checks, and a repo GitHub answers an error for isn't marked read", async () => {
  const { store, tables, issues } = fake();
  const both: Record<number, any> = { 21: withContexts(21, [run("A", "COMPLETED", "SUCCESS")]), 22: withContexts(22, [run("A", "COMPLETED", "SUCCESS")]) };
  both[21].hc.nodes[0].commit.oid = both[22].hc.nodes[0].commit.oid = "shared";
  const { gh } = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: both });
  await syncVelocity(store, gh, "o", { now: NOW });
  issues.push(...[21, 22].map((number) => ({ repo: "o/a", number, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" })));
  await syncVelocity(store, gh, "o", { now: NOW + 3_600_000 });
  expect([...tables.get("ci_check")!.keys()].sort()).toEqual(["o/a/21/shared/run:A", "o/a/22/shared/run:A"]);

  const broken = fake();
  const failing = github({ errorOn: (q) => q.includes("pullRequests(first:") || q.includes("history(") });
  await syncVelocity(broken.store, failing.gh, "o", { now: NOW });
  expect(broken.tables.get("repo_commit")).toBeUndefined();
  const state = JSON.parse(broken.scopes.get("velocity:o/a")!.cursor!);
  expect(state.prs.done).toBeUndefined(); // an error is not an empty page: both reads are still due
  expect(state.commits.through).toBeUndefined();
});

it("velocity: a baseline page where one PR's later pages fail still lands the rest and reaches done, with the item recorded", async () => {
  const { store, tables, scopes } = fake();
  const walk = () => ({ pageInfo: { hasNextPage: false }, nodes: [withContexts(31, [run("A", "COMPLETED", "SUCCESS")], { hasNextPage: true, endCursor: "c" }), pr(32, "2026-11-21T00:00:00Z")] });
  let broken = true;
  const { gh } = github({ walk, more: () => { if (broken) throw new Error("GitHub 502"); return { data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [run("B", "COMPLETED", "SUCCESS")] } } } } } }; } });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { now: NOW, pass });
  // #31's first page landed; #32 landed whole; the walk went past both and finished.
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/31", "o/a/32"]);
  expect(tables.get("ci_check")!.get("o/a/31/head31/run:A")).toMatchObject({ conclusion: "success" });
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.prs.done).toBe(true);
  expect(state.prs.unread["31"]).toMatchObject({ error: expect.stringContaining("GitHub 502") }); // never a silent skip
  expect(pass).toMatchObject({ fetched: 1, finished: true });

  // The recorded PR is read again next pass, without walking its page again, and the missing rows land.
  broken = false;
  const next = github({
    walk: () => { throw new Error("the walk must not run for a finished repo"); },
    queue: { 31: withContexts(31, [run("A", "COMPLETED", "SUCCESS")], { hasNextPage: true, endCursor: "c" }) },
    queueErrors: [],
    more: () => ({ data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [run("B", "COMPLETED", "SUCCESS")] } } } } } }),
  });
  await syncVelocity(store, next.gh, "o", { now: NOW + 900_000 });
  expect(tables.get("ci_check")!.get("o/a/31/head31/run:B")).toMatchObject({ conclusion: "success" });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["31"]).toBeUndefined();
});

it("velocity: a batched PR read the edge refuses is halved until it lands, and the pass finishes", async () => {
  const { store, tables, issues } = fake();
  // A first pass baselines o/a (the issue queue only reads repos whose PR walk is done).
  await syncVelocity(store, github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) }).gh, "o", { coverage: ["o/a"], now: NOW });
  const numbers = Array.from({ length: 20 }, (_, i) => 100 + i);
  for (const n of numbers) issues.push({ repo: "o/a", number: n, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  const queue = Object.fromEntries(numbers.map((n) => [n, pr(n, "2026-11-21T20:00:00Z")]));
  // A read of more than five PRs is what the edge refuses (a request-level 5xx): 20 → 10 → 5, then each lands.
  let biggest = 0;
  const reads: number[] = [];
  const { gh } = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue,
    failOn: (q) => { const count = [...q.matchAll(/pullRequest\(number:/g)].length; biggest = Math.max(biggest, count); if (count) reads.push(count); return count > 5; },
  });
  const pass: any = {};
  const warnings: string[] = [];
  const log = { info: () => undefined, warn: ((_f: object, m: string) => void warnings.push(m)) as any };
  await syncVelocity(store, gh, "o", { coverage: ["o/a"], now: NOW + 3_600_000, pass, log });

  // Every one of the 20 PRs landed: the refused batch was re-read in smaller ones, not dropped.
  expect([...tables.get("pr_stat")!.keys()].filter((k) => k.startsWith("o/a/1")).sort()).toEqual(numbers.map((n) => `o/a/${n}`));
  // The pass still completes, with the other sections reached (non-null counters, finished true).
  expect(pass).toMatchObject({ total: 1, fetched: 1, finished: true });
  expect(biggest).toBe(20);
  expect(reads).toContain(10);
  expect(warnings.some((m) => /reading it in smaller batches/.test(m))).toBe(true);
});

it("velocity: a batch refused during a changed sign-in ends the pass instead of reading smaller batches as the new account", async () => {
  const { store, tables, issues } = fake();
  await syncVelocity(store, github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) }).gh, "o", { coverage: ["o/a"], now: NOW });
  const numbers = Array.from({ length: 20 }, (_, i) => 200 + i);
  for (const n of numbers) issues.push({ repo: "o/a", number: n, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  const queue = Object.fromEntries(numbers.map((n) => [n, pr(n, "2026-11-21T20:00:00Z")]));
  const reads: number[] = [];
  // The client declined the retry because another account signed in: every read would now answer for that account.
  const { gh } = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue,
    signInChangeOn: (q) => { const count = [...q.matchAll(/pullRequest\(number:/g)].length; if (count) reads.push(count); return count > 0; },
  });
  const pass: any = {};
  const warnings: string[] = [];
  const log = { info: () => undefined, warn: ((_f: object, m: string) => void warnings.push(m)) as any };
  await syncVelocity(store, gh, "o", { coverage: ["o/a"], now: NOW + 3_600_000, pass, log });

  // The 20-PR batch was refused once and nothing was split: no smaller read ran under the new account.
  expect(reads).toEqual([20]);
  expect(tables.get("pr_stat")?.size ?? 0).toBe(0);
  // The pass stopped where it was and will run again, rather than completing as the wrong identity.
  expect(pass.finished).toBe(false);
  expect(warnings.some((m) => /sign-in changed/.test(m))).toBe(true);
});

it("velocity: a single PR refused by the issue queue is left for the next pass, not re-read by the baseline walk", async () => {
  const { store, tables, issues } = fake();
  await syncVelocity(store, github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) }).gh, "o", { coverage: ["o/a"], now: NOW });
  issues.push({ repo: "o/a", number: 300, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  const { gh, queries } = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 300: pr(300, "2026-11-21T20:00:00Z") }, failOn: (q) => q.includes("pullRequest(number:") });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { coverage: ["o/a"], now: NOW + 3_600_000, pass });

  // Exactly the queue's one read was spent; the baseline walk skipped the item it had just recorded, so nothing failed twice and the
  // pass finished with the PR still due for the next one.
  expect(queries.filter((q) => q.includes("pullRequest(number:"))).toHaveLength(1);
  expect(tables.get("pr_stat")).toBeUndefined();
  expect(pass.finished).toBe(true);
});

it("velocity: a baseline page error on one PR doesn't stall the page or the repo", async () => {
  const { store, tables, scopes } = fake();
  const page = () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(51, "2026-11-21T09:00:00Z"), pr(52, "2026-11-21T08:00:00Z")] });
  // GitHub refused the head checks of the first PR of the page (its other fields, its reviews and timeline are usable).
  const { gh } = github({ walk: page, walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "hc", "nodes", 0, "commit", "statusCheckRollup"], message: "Resource not accessible by integration" }] });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { now: NOW, pass });
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/51", "o/a/52"]); // both landed, none retried forever
  expect(tables.get("pr_stat")!.get("o/a/51")).toMatchObject({ state: "merged", head_sha: "head51" });
  expect(tables.get("pr_stat")!.get("o/a/52")).toMatchObject({ state: "merged" });
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.prs.done).toBe(true);
  expect(state.prs.unread["51"]).toMatchObject({ error: expect.stringContaining("Resource not accessible") });
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a field GitHub refuses on a PR keeps the stored row instead of writing nulls over it", async () => {
  const { store, tables, scopes } = fake();
  const good = pr(61, "2026-11-21T09:00:00Z", { author: { login: "ann", __typename: "User", databaseId: 1 } });
  // First read: the PR lands, but one of its later pages fails, so it is recorded unread.
  const first = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [withContexts(61, [run("A", "COMPLETED", "SUCCESS")], { hasNextPage: true, endCursor: "c" })] }),
    more: () => { throw new Error("GitHub 502"); },
  });
  await syncVelocity(store, first.gh, "o", { now: NOW });
  expect(tables.get("pr_stat")!.get("o/a/61")).toMatchObject({ author: "ann", additions: 10 });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["61"]).toBeDefined();

  // The retry comes back with its author nulled by a field error on the node itself: the stored row must not be overwritten.
  const bad = github({
    walk: () => { throw new Error("the walk is done"); },
    queue: { 61: { ...good, author: null, body: null } },
    queueErrors: [{ type: "FORBIDDEN", path: ["repository", "p0", "author"], message: "Resource not accessible by integration" }],
  });
  await syncVelocity(store, bad.gh, "o", { now: NOW + 900_000 });
  expect(tables.get("pr_stat")!.get("o/a/61")).toMatchObject({ author: "ann", additions: 10 });
  // Still recorded, so a later pass tries it again rather than treating nulls as the truth.
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["61"]).toMatchObject({ error: expect.stringContaining("Resource not accessible") });
});

it("velocity: a refused review field keeps the stored review while the PR's other rows land", async () => {
  const { store, tables, scopes } = fake();
  // First read stores review RV81 whole.
  const first = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(81, "2026-11-21T09:00:00Z")] }) });
  await syncVelocity(store, first.gh, "o", { now: NOW });
  expect(tables.get("pr_review")!.get("o/a/RV81")).toMatchObject({ reviewer: "bob" });

  // A re-read of the walk refuses the reviews connection, and the PR's size changed: the review keeps bob, the PR stat takes 99.
  const changed = pr(81, "2026-11-21T12:00:00Z", { additions: 99, reviews: { nodes: [{ id: "RV81", state: "APPROVED", submittedAt: "2026-11-20T12:00:00Z", author: null, commit: { oid: "head81" } }] } });
  scopes.set("velocity:o/a", { ...scopes.get("velocity:o/a")!, cursor: JSON.stringify({ ...JSON.parse(scopes.get("velocity:o/a")!.cursor!), rev: 0 }) });
  const bad = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [changed] }),
    walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "reviews"], message: "Resource not accessible by integration" }] });
  await syncVelocity(store, bad.gh, "o", { now: NOW + 3_600_000 });
  expect(tables.get("pr_review")!.get("o/a/RV81")).toMatchObject({ reviewer: "bob" }); // not overwritten with null
  expect(tables.get("pr_stat")!.get("o/a/81")).toMatchObject({ additions: 99 }); // the rest of the PR's rows land
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["81"]).toMatchObject({ error: expect.stringContaining("Resource not accessible") });
});

it("velocity: a refused release/deployment node is recorded and the page replays instead of dropping it", async () => {
  const { store, scopes } = fake();
  let refused = true;
  const dep = (id: string, at = "2026-11-21T09:10:00Z") => ({ id, environment: "production", createdAt: at, commit: { oid: "c1" }, latestStatus: null });
  // A page that names the first deployment's commit refused: its row isn't written, the rest land, and the page is replayed.
  const { gh } = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }),
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [dep("D1"), dep("D2")] }),
    deployErrors: () => refused ? [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }] : [],
  });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { now: NOW, pass });
  // A page replayed next pass is a recorded refusal, not a cut: the pass finishes, and the gap stays visible in the refusal.
  expect(pass).toMatchObject({ finished: true });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.unread["page:start#0"]).toMatchObject({ error: expect.stringContaining("Resource not accessible") });
  refused = false;
  // Once the page can be read, the walk finishes and the record goes.
  const again = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [dep("D1"), dep("D2")] }) });
  again.queries.length = 0;
  await syncVelocity(store, again.gh, "o", { now: NOW + 900_000 });
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.deployments.through).toBeDefined();
  expect(state.deployments.unread).toBeUndefined();
});

it("velocity: a connection refusal clears once a later page of the walk reads cleanly", async () => {
  const { store, scopes } = fake();
  let refused = true;
  const dep = (id: string) => ({ id, environment: "production", createdAt: "2026-11-21T09:10:00Z", commit: { oid: "c1" }, latestStatus: null });
  const { gh } = github({
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [dep("D1")] }),
    deployErrors: () => refused ? [{ type: "FORBIDDEN", path: ["r0", "deployments"], message: "Resource not accessible by integration" }] : [],
  });
  await syncVelocity(store, gh, "o", { now: NOW });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.unread.connection).toBeDefined();
  refused = false;
  await syncVelocity(store, gh, "o", { now: NOW + 3_600_000 });
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.deployments.unread).toBeUndefined(); // read whole this time: nothing left unread
  expect(state.deployments.through).toBeDefined();
});

it("velocity: a repo whose releases and deployments connections are empty or null is marked through", async () => {
  const walk = () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] });
  // An empty connection (no rows at all) is read and through, with nothing to retry.
  const empty = fake();
  const e = github({ walk, releases: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(empty.store, e.gh, "o", { now: NOW });
  const es = JSON.parse(empty.scopes.get("velocity:o/a")!.cursor!);
  expect(es.releases.through).toBeDefined();
  expect(es.deployments.through).toBeDefined();
  expect(empty.scopes.get("velocity:o/a")!.baselined).toBe(true);

  // A null one (GitHub refuses that connection) counts as read too: recorded, and stepped past instead of retried forever.
  const refused = fake();
  const r = github({ walk, releases: () => null, deploys: () => null });
  const pass: any = {};
  await syncVelocity(refused.store, r.gh, "o", { now: NOW, pass });
  const rs = JSON.parse(refused.scopes.get("velocity:o/a")!.cursor!);
  expect(rs.releases.through).toBeDefined();
  expect(rs.deployments.through).toBeDefined();
  expect(rs.releases.unread.connection).toMatchObject({ error: expect.stringContaining("NOT_FOUND") }); // recorded, not silently dropped
  expect(rs.deployments.unread.connection).toMatchObject({ error: expect.stringContaining("NOT_FOUND") });
  expect(pass).toMatchObject({ total: 1, fetched: 1, finished: true });
});

it("velocity: a null PR node is replayed, and after its tries recorded and walked past", async () => {
  const { store, tables, scopes } = fake();
  // The page's first node is null with an error naming it: which PR it was is unknown, so the page is read again rather than skipped.
  const { gh } = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [null, pr(2, "2026-11-21T00:00:00Z")] }),
    walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "hc"], message: "Resource not accessible by integration" }],
  });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { now: NOW, pass });
  expect(pass).toMatchObject({ finished: true }); // the null node is recorded and replayed next pass; the pass itself is complete
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBeUndefined();
  await syncVelocity(store, gh, "o", { now: NOW + 900_000, pass });
  expect(pass).toMatchObject({ finished: true });
  await syncVelocity(store, gh, "o", { now: NOW + 1_800_000, pass });
  // Its tries ran out: the walk goes past it, finishes the repo, and the record stays so the gap is visible.
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.prs.done).toBe(true);
  expect(state.prs.unread["page:start#0"]).toMatchObject({ tries: 3, error: expect.stringContaining("Resource not accessible") });
  expect(tables.get("pr_stat")!.get("o/a/2")).toMatchObject({ state: "merged" });
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a live window's null PR is replayed, then walked past so the PRs after it land", async () => {
  const { store, tables } = fake();
  // The repo baselines with no PRs; the issue-less live window then returns a null node followed by a real PR.
  const base = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(store, base.gh, "o", { now: NOW });
  let nulled = true;
  const live = () => ({ pageInfo: { hasNextPage: false }, nodes: [nulled ? null : pr(91, "2026-11-22T00:10:00Z"), pr(92, "2026-11-22T00:05:00Z")] });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] });
  const orig = g.gh.request;
  (g.gh as any).request = async (o: any, m: any, path: string, body: any) => path === "/graphql" && body.query.includes("pullRequests(first:")
    ? { data: { repository: { pullRequests: live() } }, errors: body.query.includes("pullRequest(number:") ? [] : (nulled ? [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] : []) }
    : orig(o, m, path, body);
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 3_600_000, pass });
  expect(pass).toMatchObject({ finished: true }); // the null node is recorded and replayed; it doesn't cut the pass
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 7_200_000, pass });
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 10_800_000, pass });
  // Its tries ran out: the walk went past it and the real PRs on the page landed.
  expect(tables.get("pr_stat")!.get("o/a/92")).toMatchObject({ state: "merged" });
});

it("velocity: a first refused release connection still lands the window as baseline, never as news", async () => {
  const { store, tables, scopes } = fake();
  let refused = true;
  const rel = { id: "REL1", tagName: "v1", name: "v1", isDraft: false, isPrerelease: false, createdAt: "2026-11-21T09:00:00Z", publishedAt: "2026-11-21T09:05:00Z", url: "u", tagCommit: { oid: "c1" } };
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), releases: () => refused ? null : { pageInfo: { hasNextPage: false }, nodes: [rel] } });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  expect(tables.get("gh_release")?.get("o/a/REL1")).toBeUndefined(); // refused: nothing read
  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 }); // the hourly walk reads it
  expect(tables.get("gh_release")!.get("o/a/REL1")).toMatchObject({ baseline: true }); // the point of the baseline window, not news
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).releases.fresh).toBeUndefined(); // the window is walked: what comes now is live
});

it("velocity: a release/deployment item that stays unread is recorded when the walk goes past it", async () => {
  const { store, scopes } = fake();
  const dep = (id: string) => ({ id, environment: "production", createdAt: "2026-11-21T09:10:00Z", commit: { oid: "c1" }, latestStatus: null });
  const { gh } = github({
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [dep("D1"), dep("D2")] }),
    deployErrors: () => [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }],
  });
  const pass: any = {};
  for (const [n, at] of [0, 900_000, 1_800_000].entries()) await syncVelocity(store, gh, "o", { now: NOW + at, pass });
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.deployments.through).toBeDefined(); // past its tries: the repo can baseline
  expect(state.deployments.unread["page:start#0"]).toMatchObject({ tries: 3 }); // and the skipped item stays visible
  expect(pass).toMatchObject({ finished: true });
});

it("velocity: a baseline page walked past with a null PR is read again once its wait has passed", async () => {
  const { store, tables, scopes } = fake();
  let nulled = true;
  // A fresh fake each pass, since its errors are fixed when it is built: the page is refused on its first node for three passes.
  const page = () => github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [nulled ? null : pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-21T08:00:00Z")] }),
    walkErrors: nulled ? [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] : [],
  }).gh;
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, page(), "o", { now: NOW + at });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBe(true); // walked past after its tries
  expect(tables.get("pr_stat")!.get("o/a/2")).toMatchObject({ state: "merged" });
  nulled = false;
  await syncVelocity(store, page(), "o", { now: NOW + 7 * 3_600_000 }); // the page is due to be read again
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(tables.get("pr_stat")!.get("o/a/1")).toMatchObject({ state: "merged" }); // its PR finally landed
  expect(state.prs.replay).toBeUndefined();
  expect(state.prs.unread["page:start#0"]).toBeUndefined();
});

it("velocity: a release/deployment page walked past is read again after its wait, and its rows keep their baseline flag", async () => {
  const { store, tables, scopes } = fake();
  let refused = true;
  const dep = (id: string, at: string) => ({ id, environment: "production", createdAt: at, commit: { oid: "c1" }, latestStatus: null });
  const { gh } = github({
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [dep("D1", "2026-11-21T09:10:00Z"), dep("D2", "2026-11-21T09:00:00Z")] }),
    deployErrors: () => refused ? [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }] : [],
  });
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, gh, "o", { now: NOW + at });
  const past = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(past.deployments.through).toBeDefined();
  expect(past.deployments.redo["page:start"]).toMatchObject({ after: null }); // its page is kept to be read again
  expect(tables.get("deployment")!.get("o/a/D2")).toMatchObject({ baseline: true }); // the page's other item landed as history
  refused = false;
  await syncVelocity(store, gh, "o", { now: NOW + 7 * 3_600_000 });
  expect(tables.get("deployment")!.get("o/a/D1")).toMatchObject({ baseline: true }); // recovered, still history not news
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.redo).toBeUndefined();
});

it("velocity: a skipped intermediate deployment page keeps its own replay cursor and is read again after its wait", async () => {
  const { store, tables, scopes } = fake();
  const dep = (id: string, createdAt: string) => ({ id, environment: "production", createdAt, commit: { oid: "c1" }, latestStatus: null });
  // Page 1 reads into older deployments; page 2 (older than the hourly overlap) refuses its first node for three passes, then clears.
  // The walk moves on to page 3 and ends, but page 2 keeps a replay cursor of its own.
  let refused = true;
  let asked: string | null = null;
  const page = (after: string | null) => after === null
    ? { pageInfo: { hasNextPage: true, endCursor: "p1" }, nodes: [dep("D1", "2026-11-20T00:00:00Z"), dep("D2", "2026-11-10T00:00:00Z")] }
    : after === "p1"
      ? { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [dep("D4", "2026-11-05T00:00:00Z"), dep("D5", "2026-11-04T00:00:00Z")] }
      : { pageInfo: { hasNextPage: false }, nodes: [dep("D6", "2026-10-01T00:00:00Z")] };
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }),
    deploys: (after) => { asked = after; return page(after); },
    deployErrors: () => refused && asked === "p1" ? [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }] : [],
  });
  for (const n of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + n });
  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 3 * 3_600_000 });
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.deployments.through).toBeDefined();
  expect(state.deployments.redo["page:p1"]).toMatchObject({ after: "p1", history: true }); // the skipped page is kept
  expect(tables.get("deployment")!.get("o/a/D6")).toMatchObject({ baseline: true }); // the walk went past it
  // Once its wait passes, its cursor is read again and its skipped item lands, still as history.
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 });
  const after = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(tables.get("deployment")!.get("o/a/D4")).toMatchObject({ baseline: true }); // the replay wrote it as history
  expect(after.deployments.redo).toBeUndefined(); // read whole: the replay is done
});

it("velocity: a skipped live deployment page does not turn a new deployment into baseline", async () => {
  const { store, tables } = fake();
  const dep = (id: string, createdAt: string) => ({ id, environment: "production", createdAt, commit: { oid: "c1" }, latestStatus: null });
  // Baseline completes with an old deployment; the hourly walk then skips one node, and a new deployment arrives before the skip clears.
  const base = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [dep("OLD", "2026-01-01T00:00:00Z")] }) });
  await syncVelocity(store, base.gh, "o", { now: NOW });
  expect(tables.get("deployment")!.get("o/a/OLD")).toMatchObject({ baseline: true });
  let refused = true;
  let nodes: any[] = [dep("OLD", "2026-01-01T00:00:00Z")];
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }),
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes }),
    deployErrors: () => refused ? [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }] : [],
  });
  for (const at of [3_600_000, 1_800_000 + 3_600_000, 3_600_000 + 3_600_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at });
  // Its tries ran out: the walk went past it, and a new deployment then arrives.
  refused = false;
  nodes = [dep("NEW", "2026-11-22T05:00:00Z")];
  await syncVelocity(store, g.gh, "o", { now: NOW + 3 * 3_600_000 + 1 });
  expect(tables.get("deployment")!.get("o/a/NEW")!.baseline).toBe(false); // a live walk's new row is news, not history
});

it("velocity: a baseline PR the walk recorded as history stays history when the live queue retries it", async () => {
  const { store, tables, scopes, issues } = fake();
  let refused = true;
  // The walk reads PR 31 but GitHub refuses its timeline: it is recorded, the rest of the page lands, and the walk finishes.
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(31, "2026-11-21T09:00:00Z", { state: "OPEN", mergedAt: null, closedAt: null })] }),
    walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "timelineItems"], message: "Resource not accessible by integration" }],
    queue: { 31: pr(31, "2026-11-21T09:00:00Z", { state: "OPEN", mergedAt: null, closedAt: null }) },
  });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["31"]).toMatchObject({ history: true });
  // An issue row for it exists (the issue sync saw it) and GitHub now gives it whole: the queue read must not mark it news.
  issues.push({ repo: "o/a", number: 31, kind: "pr", source_updated_at: "2026-11-21T08:00:00Z" });
  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  expect(tables.get("pr_stat")!.get("o/a/31")!.baseline).toBe(true);
});

it("velocity: a skipped live-window PR page keeps the window's start so its PR is read again and lands as news", async () => {
  const { store, tables, scopes } = fake();
  // The repo baselines with no PRs; the live window then returns a null node each pass, so after its tries the page is walked past.
  const base = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(store, base.gh, "o", { now: NOW });
  const liveStart = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.live;
  let nulled = true;
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  (g.gh as any).request = async (o: any, m: any, path: string, body: any) => {
    if (path === "/graphql" && body.query.includes("pullRequests(first:")) {
      return {
        data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [nulled ? null : pr(93, "2026-11-22T01:00:00Z")] } } },
        ...(nulled ? { errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] } : {}),
      };
    }
    return base.gh.request(o, m, path, body);
  };
  const pass: any = {};
  for (const n of [3_600_000, 7_200_000, 10_800_000]) await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + n, pass });
  const skipped = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs;
  expect(skipped.live).toBe(liveStart); // the walked-past page is still inside the live window
  expect(skipped.unread["page:start#0"]).toMatchObject({ tries: 3 });
  // GitHub recovers: the next live pass reads that page again and the PR lands as news, not baseline history.
  nulled = false;
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 14_400_000 });
  expect(tables.get("pr_stat")!.get("o/a/93")).toMatchObject({ state: "merged", baseline: false });
});

it("velocity: page errors are scoped to their repository alias, so another repo's same-numbered PR stays whole", () => {
  // A batch read `r0: repository{ p42: ... } r1: repository{ p42: ... }` and GitHub refused `r0`'s reviews only.
  const errors = [{ type: "FORBIDDEN", path: ["r0", "p42", "reviews"], message: "Resource not accessible by integration" }];
  const { items, byRepo } = pageErrors(errors, PR_SUBPAGE, true);
  expect(byRepo.get("0")!.get(42)).toMatchObject({ rowSafe: true, fields: ["reviews"] });
  expect(byRepo.get("1")?.get(42)).toBeUndefined(); // the healthy repo's PR 42 carries no error
  expect(items.size).toBe(0);
});

it("velocity: a saved PR cursor GitHub rejects is dropped and the window read again, so the walk reaches done", async () => {
  const { store, tables, scopes } = fake();
  // A pass parked its walk on page `cur1`; the PR that cursor pointed at moved, so GitHub answers INVALID_CURSOR_ARGUMENTS — a page-level
  // error that names no item. Retrying that cursor would park the walk forever, so it is dropped and the window read from its start.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", after: "cur1" } }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T00:00:00Z"), pr(2, "2026-11-10T00:00:00Z")] }) });
  const request = g.gh.request;
  let refused = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes('after:"cur1"')) { refused++; throw new Error('GitHub GraphQL failed: [{"type":"INVALID_CURSOR_ARGUMENTS","path":["repository","pullRequests","pageInfo"],"message":"`cur1` does not appear to be a valid cursor."}]'); }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW, pass });
  expect(refused).toBe(1);
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs;
  expect(s.done).toBe(true); // read from the start, so the baseline completes
  expect(pass).toMatchObject({ fetched: 1, finished: true });
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/1", "o/a/2"]);
});

it("velocity: a restart reads one page only, and a PR created during it stays news", async () => {
  const { store, tables, scopes, issues } = fake();
  // The saved cursor is rejected; the restarted walk reads a page holding a PR created after the walk began (so not yet in `source_new`).
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2026-01-01T00:00:00Z", after: "cur1" } }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T00:00:00Z")] }) });
  const request = g.gh.request;
  let rejected = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes('after:"cur1"')) { rejected++; throw new Error('GitHub GraphQL failed: [{"type":"INVALID_CURSOR_ARGUMENTS","path":["repository","pullRequests","pageInfo"],"message":"`cur1` does not appear to be a valid cursor."}]'); }
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { now: NOW, pass: {} });
  expect(rejected).toBe(1); // the dead cursor is tried once, not reread every pass
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBe(true);
});

it("velocity: a PR page that keeps failing is walked past after its tries instead of parking the repo", async () => {
  const { store, scopes } = fake();
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", after: "cur1" } }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T00:00:00Z")] }) });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes('after:"cur1"')) throw new Error('GitHub GraphQL failed: [{"type":"FORBIDDEN","path":["repository"],"message":"Resource not accessible by integration"}]');
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  // Three passes at the same refused page: the cursor is dropped and the window read from its start, so the repo still baselines.
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBe(true);
  expect(pass).toMatchObject({ fetched: 1 });
});

it("velocity: a saved commits cursor GitHub rejects is dropped and the commits read again, so commits_through is set", async () => {
  const { store, scopes } = fake();
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, commits: { after: "stale", top: "2026-11-21T09:30:00Z", stats: true } }) });
  let calls = 0;
  const g = github({});
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes('after:"stale"')) { calls++; return { errors: [{ type: "INVALID_CURSOR_ARGUMENTS", path: ["repository", "defaultBranchRef", "target", "history", "pageInfo"], message: "`stale` does not appear to be a valid cursor." }] }; }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW, pass });
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  expect(calls).toBe(1); // tried once, not kept for every pass
  expect(c.after).toBeUndefined();
  expect(c.through).toBeDefined(); // the history was read from its start and the read completed
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a repo GitHub won't resolve is recorded and retried, keeps its row, and doesn't block the pass", async () => {
  const { store, scopes } = fake();
  const g = github({});
  const request = g.gh.request;
  let walked = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("pullRequests(first:")) { walked++; return { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository with the name 'o/a'." }] }; }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW, pass });
  expect(pass).toMatchObject({ fetched: 0, total: 1, finished: true }); // it doesn't hold everyone else's pass back
  expect(scopes.get("velocity:o/a")!.baselined).toBe(false); // never written as baselined from an unreadable repo
  await syncVelocity(store, g.gh, "o", { now: NOW + 900_000, pass });
  expect(scopes.get("velocity:o/a")).toBeDefined(); // kept: a 404 also means "private and not visible to GraphQL"
  expect(scopes.get("velocity:o/a")!.baselined).toBe(false);
  expect(walked).toBe(2); // one cheap failure a pass, not a loop within one
});

it("velocity: a repo GitHub answers one error for keeps its baseline and is read again", async () => {
  const { store, scopes } = fake();
  const g = github({});
  const request = g.gh.request;
  let gone = true;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (gone && body?.query?.includes("pullRequests(first:")) return { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository with the name 'o/a'." }] };
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { now: NOW });
  gone = false;
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW + 900_000, pass });
  expect(scopes.get("velocity:o/a")).toBeDefined();
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a details page refused whole is recorded for its replay instead of cutting the pass", async () => {
  const { store, scopes } = fake();
  // The details walk's page throws (a whole-page refusal): it is recorded at its cursor and read again later, so the pass still finishes and
  // the gap stays visible, rather than leaving every pass unfinished until the page can be read.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
  }) });
  const g = github({ details: () => { throw new Error("GitHub GraphQL answered 502"); } });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  expect(pass).toMatchObject({ finished: true });
  const x = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(x.done).toBeUndefined();
  expect(x.unread["page:start"]).toMatchObject({ after: null, error: expect.stringContaining("502") });
});

it("velocity: a details page that fails after the deadline cuts the pass instead of reporting it finished", async () => {
  const { store, scopes } = fake();
  // A baselined repo with a live PR window still open, so the details walk has a page to read.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    cstats: { done: true }, // no commit-stats work remains, so the details page is the pass's last read
  }) });
  const real = Date.now;
  let clock = real();
  Date.now = () => clock;
  try {
    const deadline = clock + 60_000;
    // The read starts before the deadline and fails only after it: the pass's time is gone, so it must cut (and ask to resume) rather than
    // record the failure as a refusal and report itself finished.
    const g = github({ details: () => { clock = deadline + 1; throw new Error("GitHub GraphQL answered 502"); } });
    const pass: any = {};
    await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline, pass });
    expect(pass).toMatchObject({ finished: false, timedOut: true });
  } finally { Date.now = real; }
});

it("velocity: a caught baseline page failure is recorded for its replay without cutting the pass", async () => {
  const { store, scopes } = fake();
  let broken = true;
  const walk = (after: string | null) => after
    ? { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-10T00:00:00Z")] }
    : { pageInfo: { hasNextPage: true, endCursor: "cur1" }, nodes: [pr(1, "2026-11-21T00:00:00Z")] };
  const { gh } = github({ walk, errorOn: (q) => broken && q.includes('after:"cur1"') });
  const pass: any = {};
  await syncVelocity(store, gh, "o", { now: NOW, pass });
  // A page refused and recorded for its next-pass replay is not a cut: the pass finishes while the page stays owed.
  expect(pass).toMatchObject({ finished: true });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBeUndefined();
  broken = false;
  await syncVelocity(store, gh, "o", { now: NOW + 900_000, pass });
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a named archived repo is covered, a recent push is read again, and an owner whose issues aren't synced still gets its new PRs", async () => {
  const named = fake();
  await syncVelocity(named.store, github().gh, "o", { coverage: ["o/old"], now: NOW });
  expect([...named.tables.get("coverage_repo")!.keys()]).toEqual(["o/old"]);

  const { store } = fake();
  const hist = github({ pushed: "2026-11-21T23:50:00Z" });
  await syncVelocity(store, hist.gh, "o", { now: NOW });
  await syncVelocity(store, hist.gh, "o", { now: NOW + 600_000 }); // pushed 20 minutes ago: GraphQL may not have shown it yet
  expect(hist.queries.filter((q) => q.includes("history(")).length).toBe(2);

  const live = fake();
  let updated = "2026-11-21T00:00:00Z";
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(61, updated)] }) });
  await syncVelocity(live.store, g.gh, "o", { issuesSynced: false, now: NOW });
  updated = "2026-11-22T00:30:00Z";
  await syncVelocity(live.store, g.gh, "o", { issuesSynced: false, now: NOW + 3_600_000 });
  expect(live.tables.get("pr_stat")!.get("o/a/61")).toMatchObject({ source_updated_at: "2026-11-22T00:30:00Z", baseline: false });
});

it("velocity: a live PR whose head checks are refused still lands its summary and stays due", async () => {
  const { store, tables, issues } = fake();
  const base = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(store, base.gh, "o", { now: NOW });
  issues.push({ repo: "o/a", number: 51, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  const withChecks = pr(51, "2026-11-21T20:00:00Z"); // merged, with its usual checks
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 51: withChecks },
    queueErrors: [{ type: "FORBIDDEN", path: ["r0", "p51", "hc"], message: "Resource not accessible by integration" }] });
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  await syncVelocity(store, g.gh, "o", { now: NOW + 7_200_000 }); // the PR's row now exists, so the queue reads it
  const row = tables.get("pr_stat")!.get("o/a/51");
  expect(row).toMatchObject({ state: "merged", head_sha: "head51" }); // the merge is visible even though the checks weren't
  expect(tables.get("ci_check")?.get("o/a/51/head51/run:A")).toBeUndefined(); // the refused checks are not invented
});

it("velocity: a PR GitHub errored on stays due while the rest of its batch lands, and an open PR with no check yet is read again", async () => {
  const { store, tables, issues } = fake();
  const noChecks = withContexts(41, []);
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 41: noChecks, 42: pr(42, "2026-11-21T20:00:00Z") },
    queueErrors: [{ type: "INTERNAL", path: ["r0", "p42", "reviews"] }],
  });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  issues.push(...[41, 42].map((number) => ({ repo: "o/a", number, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" })));
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  // 42's readable rows land (its reviews were refused), and it stays due; 41 lands whole.
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/41", "o/a/42"]);
  g.queries.length = 0;
  await syncVelocity(store, g.gh, "o", { now: NOW + 7_200_000 }); // 41 is current by the issue sync's clock, but has no check row
  expect(g.queries.some((q) => q.includes("p41: pullRequest"))).toBe(true);
});

it("velocity: a deployment walk the pass can't finish saves its place and resumes there", async () => {
  const { store, scopes } = fake();
  const dep = (id: string) => ({ id, environment: "production", createdAt: "2026-11-21T09:10:00Z", commit: { oid: "c1" }, latestStatus: null });
  let blocked = true;
  const g = github({ deploys: (after) => {
    if (!after) return { pageInfo: { hasNextPage: true, endCursor: "d1" }, nodes: [dep("D1")] };
    if (blocked) throw Object.assign(new Error("rate limited"), { need: { cause: "rate_limited", until: "x" } });
    return { pageInfo: { hasNextPage: false }, nodes: [dep("D2")] };
  } });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments).toMatchObject({ after: "d1", top: "2026-11-21T09:10:00Z" });
  blocked = false;
  g.queries.length = 0;
  await syncVelocity(store, g.gh, "o", { now: NOW + 900_000 });
  expect(g.queries.filter((q) => q.includes("deployments(")).length).toBe(1); // only the rest, from d1
  expect(g.queries.find((q) => q.includes("deployments("))).toContain('after:"d1"');
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.through).toBeDefined();
});

it("velocity: a synced org the coverage no longer names still gets its pass, which drops the repos it held", async () => {
  const { store, scopes } = fake();
  const { gh } = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(store, gh, "o", { now: NOW });
  expect(scopes.has("velocity:o/a")).toBe(true);
  // The coverage now names only another owner: o is still synced, its pass covers nothing.
  const quiet = { info: () => undefined, warn: () => undefined } as any;
  const dropped: string[] = [];
  (store as any).pool.query = async (sql: string, p: any[]) => (sql.startsWith("DELETE") && dropped.push(p[0]), { rows: [] });
  const { syncPass } = await import("../src/sources.js");
  const ran: string[] = [];
  const spy = { account: gh.account, request: async (org: string, ...rest: any[]) => (ran.push(org), gh.request(org, ...(rest as [string, string, any])) ) };
  (store as any).migrate = async () => undefined;
  (store as any).run = async (_s: string, scope: string, fn: any) => fn({});
  await syncPass(store, spy as any, ["o"], quiet, ["other/y"])();
  expect(ran).toContain("o");
  expect(dropped).toContain("velocity:o/a");
});

it("velocity: a coverage-only owner's live window starts where its baseline walk began, so a PR that changed mid-walk is read again", async () => {
  const { store, tables } = fake();
  let blocked = true;
  const g = github({ walk: (after) => {
    if (after === "cur1") {
      if (blocked) throw Object.assign(new Error("rl"), { need: { cause: "rate_limited", until: "x" } });
      return { pageInfo: { hasNextPage: false }, nodes: [pr(72, "2026-11-10T00:00:00Z")] };
    }
    // The newest page: #80 changed a few hours after the walk began (during the first pass's wait), and is read as the live window's page.
    return { pageInfo: { hasNextPage: true, endCursor: "cur1" }, nodes: [pr(80, "2026-11-22T00:30:00Z")] };
  } });
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW }); // the walk reads page 1, then stops
  blocked = false;
  tables.get("pr_stat")!.delete("o/a/80");
  // Days later the walk finishes; its live window must reach back to when the walk began (NOW), not to this pass's time less the overlap.
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 5 * 86_400_000 });
  expect(tables.get("pr_stat")!.get("o/a/80")).toMatchObject({ source_updated_at: "2026-11-22T00:30:00Z" });
});

it("velocity: a live PR recorded after a refused sub-page stays news when its retry lands", async () => {
  const { store, tables, issues } = fake();
  // The repo is baselined with no PRs, then the issue sync sees PR 71 change and its later check pages fail: recorded, and its row is not written.
  const base = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(store, base.gh, "o", { now: NOW });
  issues.push({ repo: "o/a", number: 71, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  let broken = true;
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 71: withContexts(71, [], { hasNextPage: true, endCursor: "c" }) }, queueErrors: [],
    more: () => { if (broken) throw new Error("GitHub 502"); return { data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } } } } }; } });
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  // Any row this live read wrote, whole or partial, is news, never baseline history.
  expect(tables.get("pr_stat")?.get("o/a/71")?.baseline ?? false).toBe(false);
  broken = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 7_200_000 });
  expect(tables.get("pr_stat")!.get("o/a/71")).toMatchObject({ baseline: false });
});

it("velocity: a deployment page refused mid-walk resumes at the same cursor, not past it", async () => {
  const { store, scopes } = fake();
  const dep = (id: string, createdAt: string) => ({ id, environment: "production", createdAt, commit: { oid: "c1" }, latestStatus: null });
  // Page 1 (newest) reads; page 2 is refused: the first page's place must not become `through`, or page 2 would drop out of the window.
  let refused = true;
  const seen: string[] = [];
  const g = github({
    deploys: (after) => after === "p1"
      ? (refused ? null : { pageInfo: { hasNextPage: false }, nodes: [dep("D3", "2026-11-01T00:00:00Z")] })
      : { pageInfo: { hasNextPage: true, endCursor: "p1" }, nodes: [dep("D1", "2026-11-21T09:10:00Z")] },
    deployErrors: () => refused && seen.includes("p1") ? [{ type: "FORBIDDEN", path: ["r0", "deployments"], message: "Resource not accessible by integration" }] : [],
  });
  const gh = { account: g.gh.account, request: async (o: any, m: any, path: string, body: any) => {
    if (path === "/graphql" && body.query.includes("deployments(")) seen.push(/after:"([^"]+)"/.exec(body.query)?.[1] ?? "start");
    return g.gh.request(o, m, path, body);
  } };
  const pass: any = {};
  await syncVelocity(store, gh as any, "o", { now: NOW, pass });
  const first = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(first.deployments.through).toBeUndefined(); // not covered: the second page wasn't read
  expect(first.deployments.after).toBe("p1");
  expect(pass).toMatchObject({ finished: true }); // a recorded refusal resumes its cursor without cutting the pass
  refused = false;
  await syncVelocity(store, gh as any, "o", { now: NOW + 3_600_000, pass });
  const state = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(state.deployments.through).toBeDefined();
  expect(state.deployments.unread).toBeUndefined();
  expect(seen.filter((a) => a === "p1").length).toBe(2); // page 2 was read again from its own cursor
});

it("velocity: a re-baseline lands a release or deployment created while it waits as news, not as baseline", async () => {
  const { store, tables, scopes } = fake();
  const dep = (id: string, createdAt: string) => ({ id, environment: "production", createdAt, commit: { oid: "c1" }, latestStatus: { state: "SUCCESS", createdAt } });
  const rel = (id: string, createdAt: string) => ({ id, tagName: id, name: id, isDraft: false, isPrerelease: false, createdAt, publishedAt: createdAt, url: "u", tagCommit: { oid: "c1" } });
  // The first read ends before a release/new deployment; days later the saved place moves on and a re-baseline starts.
  let deps = [dep("D1", "2026-11-21T09:10:00Z")];
  let rels = [rel("REL1", "2026-11-21T09:00:00Z")];
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }),
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: deps }),
    releases: () => ({ pageInfo: { hasNextPage: false }, nodes: rels }),
  });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  expect(tables.get("deployment")!.get("o/a/D1")!.baseline).toBe(true);

  // Only the pull requests are read again for the re-baseline; before they land, a release and a deployment are created.
  const sc = scopes.get("velocity:o/a")!;
  scopes.set("velocity:o/a", { ...sc, cursor: JSON.stringify({ ...JSON.parse(sc.cursor!), rev: undefined, prs: undefined }) });
  const later = NOW + 5 * 86_400_000;
  rels = [rel("REL2", "2026-11-26T09:00:00Z"), ...rels];
  deps = [dep("D2", "2026-11-26T09:10:00Z"), ...deps];
  await syncVelocity(store, g.gh, "o", { now: later });

  // REL2/D2 are after the places the re-baseline started from: they stay news, while the older rows land as history.
  expect(tables.get("gh_release")!.get("o/a/REL2")).toMatchObject({ tag: "REL2", baseline: false });
  expect(tables.get("deployment")!.get("o/a/D2")).toMatchObject({ environment: "production", baseline: false });
  expect(tables.get("gh_release")!.get("o/a/REL1")!.baseline).toBe(true);
  expect(tables.get("deployment")!.get("o/a/D1")!.baseline).toBe(true);
});

it("velocity: a running-check retry keeps the PR's own update time, so a baseline PR read again stays history", async () => {
  const { store, tables, scopes } = fake();
  // The walk reads PR 31 while GitHub refuses its timeline: the PR lands as history and is recorded unread.
  const check = { ...run("B", "IN_PROGRESS", null), startedAt: "2026-11-21T09:00:00Z", completedAt: null };
  const walk = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [withContexts(31, [check])] }),
    walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "timelineItems"], message: "Resource not accessible by integration" }],
    queueErrors: [],
  });
  // The running query lists it by its pr_stat row: no issue row is due, so only that query can pick it up.
  const { gh } = walk;
  const original = gh.request;
  await syncVelocity(store, gh, "o", { now: NOW });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["31"]).toMatchObject({ history: true });
  expect(tables.get("pr_stat")!.get("o/a/31")!.baseline).toBe(true);

  // An hour later its check is still running, so it is read again through the running query; that retry must not stamp "now" as its update.
  let asked = "";
  (gh as any).request = async (o: any, m: any, path: string, body: any) => {
    if (path === "/graphql" && body.query.includes("p31: pullRequest(number:31)")) { asked = body.query; return { data: { repository: { p31: withContexts(31, [check]) } }, errors: [] }; }
    return original(o, m, path, body);
  };
  await syncVelocity(store, gh, "o", { now: NOW + 3_600_000 });
  expect(asked).toContain("p31: pullRequest(number:31)"); // it was picked up by the running query
  expect(tables.get("pr_stat")!.get("o/a/31")!.baseline).toBe(true); // still history: the pass time is not the PR's update
});

it("velocity: a replay that fails again restarts its wait, so the passes in between read the newest page", async () => {
  const { store, tables, scopes } = fake();
  const dep = (id: string, at: string) => ({ id, environment: "production", createdAt: at, commit: { oid: "c1" }, latestStatus: null });
  let refused = true;
  let nodes = [dep("D1", "2026-11-21T09:10:00Z"), dep("D2", "2026-11-21T09:00:00Z")];
  const page = (after: string | null) => ({ pageInfo: { hasNextPage: false }, nodes: after === null ? nodes : [] });
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }),
    deploys: (after) => page(after),
    deployErrors: () => refused ? [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }] : [],
  });
  for (const n of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + n });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.redo["page:start"]).toMatchObject({ at: "2026-11-22T00:30:00Z" });
  // Six hours later its replay runs and is refused again: the wait restarts from this pass, not the page's first skip.
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.redo["page:start"]).toMatchObject({ at: "2026-11-22T07:00:00Z" });
  // The next hourly pass is inside the new wait: it reads the newest page, not the replayed one, so a deployment that arrived lands.
  refused = false;
  nodes = [dep("NEW", "2026-11-22T05:00:00Z")];
  let asked: (string | null)[] = [];
  (g.gh as any).request = (async (inner: any, o: any, m: any, path: string, body: any) => {
    if (path === "/graphql" && body.query.includes("deployments(first:")) asked.push(/after:"([^"]+)"/.exec(body.query)?.[1] ?? null);
    return inner(o, m, path, body);
  }).bind(null, (g.gh as any).request);
  await syncVelocity(store, g.gh, "o", { now: NOW + 8 * 3_600_000 });
  expect(asked).toEqual([null]); // the newest page, not the page still waiting to be replayed
  expect(tables.get("deployment")!.get("o/a/NEW")).toMatchObject({ environment: "production" });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.redo["page:start"]).toMatchObject({ at: "2026-11-22T07:00:00Z" });
});

it("velocity: a skipped baseline page doesn't turn a deployment that arrives while its replay waits into baseline", async () => {
  const { store, tables, scopes } = fake();
  const dep = (id: string, at: string) => ({ id, environment: "production", createdAt: at, commit: { oid: "c1" }, latestStatus: null });
  let refused = true;
  let nodes = [dep("D1", "2026-11-21T09:10:00Z"), dep("D2", "2026-11-21T09:00:00Z")];
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }),
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes }),
    deployErrors: () => refused ? [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }] : [],
  });
  for (const n of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + n });
  // The page was walked past and its replay is waiting; its other item landed as history.
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments.redo["page:start"]).toMatchObject({ history: true });
  expect(tables.get("deployment")!.get("o/a/D2")!.baseline).toBe(true);
  // A deployment arrives before the replay is due: the hourly walk writes it as news, not as baseline just because the replay waits.
  refused = false;
  nodes = [dep("NEW", "2026-11-22T05:00:00Z"), dep("D1", "2026-11-21T09:10:00Z"), dep("D2", "2026-11-21T09:00:00Z")];
  await syncVelocity(store, g.gh, "o", { now: NOW + 5_400_000 });
  expect(tables.get("deployment")!.get("o/a/NEW")!.baseline).toBe(false);
});

it("velocity: replaying an old page doesn't move the walk's own place", async () => {
  const { store, scopes } = fake();
  const { gh } = github({
    walk: () => { throw new Error("a finished repo's walk is not read"); },
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [{ id: "D9", environment: "production", createdAt: "2026-11-01T09:00:00Z", commit: { oid: "c1" }, latestStatus: null }] }),
  });
  // A live walk stopped part-way (`after: p1`) and a skipped page's replay is due.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" },
    deployments: { through: "2026-11-21T09:10:00Z", after: "p1", top: "2026-11-21T09:10:00Z", redo: { "page:start": { after: null, at: "2026-11-21T02:00:00Z", history: true } } },
    checked: "2026-11-21T10:00:00Z",
  }) });
  await syncVelocity(store, gh, "o", { now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments;
  expect(s.after).toBe("p1"); // the part-walked cursor is kept
  expect(s.through).toBe("2026-11-21T09:10:00Z"); // and the replay's older page doesn't claim the newer window is covered
  expect(s.redo).toBeUndefined(); // the replayed page read whole
});

it("velocity: a PR that appeared on a replayed baseline page after the baseline finished is news", async () => {
  const { store, tables, scopes } = fake();
  let nulled = true;
  let nodes = () => [nulled ? null : pr(3, "2026-11-22T06:00:00Z"), pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-21T08:00:00Z")];
  const page = () => github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: nodes() }),
    walkErrors: nulled ? [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] : [],
  }).gh;
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, page(), "o", { now: NOW + at });
  expect(tables.get("pr_stat")!.get("o/a/2")!.baseline).toBe(true);
  // The replay reads the page again: #3 merged after the baseline and shifted onto it, so it is news; the page's original rows stay history.
  nulled = false;
  await syncVelocity(store, page(), "o", { now: NOW + 7 * 3_600_000 });
  expect(tables.get("pr_stat")!.get("o/a/3")!.baseline).toBe(false);
  expect(tables.get("pr_stat")!.get("o/a/1")!.baseline).toBe(true);
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.replay).toBeUndefined();
});

it("velocity: a replay GitHub refuses at the connection restarts its wait instead of replaying every pass", async () => {
  const { store, scopes } = fake();
  const g = github({
    walk: () => { throw new Error("a finished repo's walk is not read"); },
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }),
    deployErrors: () => [{ type: "FORBIDDEN", path: ["r0", "deployments"], message: "Resource not accessible by integration" }],
  });
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" },
    deployments: { through: "2026-11-21T09:10:00Z", redo: { "page:start": { after: null, at: "2026-11-21T02:00:00Z", history: true } } },
    checked: "2026-11-21T10:00:00Z",
  }) });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!).deployments;
  expect(s.redo["page:start"]).toMatchObject({ at: "2026-11-22T00:00:00Z" }); // its wait restarted from this pass
});

it("velocity: a replay that GitHub refuses doesn't turn off a done repo's live pull requests", async () => {
  const { store, tables, scopes, issues } = fake();
  let nulled = true;
  const page = () => github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [nulled ? null : pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-21T08:00:00Z")] }),
    walkErrors: nulled ? [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] : [],
  }).gh;
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, page(), "o", { now: NOW + at });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBe(true);
  // The replay's page is refused this pass: the baseline stays done, so new PRs still sync through the queue.
  nulled = false;
  const damaged = github({ walk: () => { throw new Error("a replay only"); }, errorOn: (q) => q.includes("pullRequests(first:") });
  await syncVelocity(store, damaged.gh, "o", { now: NOW + 7 * 3_600_000 });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBe(true);
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.replay).toBeDefined();
  // And the next pass reads the queue again for that repo.
  issues.push({ repo: "o/a", number: 5, kind: "pr", source_updated_at: "2026-11-22T07:00:00Z" });
  const queued = github({ walk: () => { throw new Error("done"); }, queue: { 5: pr(5, "2026-11-22T07:00:00Z") }, queueErrors: [] });
  await syncVelocity(store, queued.gh, "o", { now: NOW + 8 * 3_600_000 });
  expect(tables.get("pr_stat")!.get("o/a/5")).toMatchObject({ state: "merged", baseline: false });
});

it("velocity: a deployment that appears on a replayed page after the skip is news, while the page's own rows stay history", async () => {
  const { store, tables } = fake();
  const dep = (id: string, at: string) => ({ id, environment: "production", createdAt: at, commit: { oid: "c1" }, latestStatus: null });
  let refused = true;
  let nodes = [dep("D1", "2026-11-21T09:10:00Z"), dep("D2", "2026-11-21T09:00:00Z")];
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }),
    deploys: () => ({ pageInfo: { hasNextPage: false }, nodes }),
    deployErrors: () => refused ? [{ type: "FORBIDDEN", path: ["r0", "deployments", "nodes", 0, "commit"], message: "Resource not accessible by integration" }] : [],
  });
  for (const n of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + n });
  expect(tables.get("deployment")!.get("o/a/D2")!.baseline).toBe(true);
  // Before the replay is due a deployment arrives, and the replay then reads the page again from the top.
  refused = false;
  nodes = [dep("NEW", "2026-11-22T01:00:00Z"), dep("D1", "2026-11-21T09:10:00Z"), dep("D2", "2026-11-21T09:00:00Z")];
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 });
  expect(tables.get("deployment")!.get("o/a/NEW")!.baseline).toBe(false); // created after the page was skipped: news
  expect(tables.get("deployment")!.get("o/a/D1")).toMatchObject({ environment: "production", baseline: true }); // the page's own row: history
});

it("velocity: a replay keeps going when the item it skipped shifted onto the next page", async () => {
  const { store, tables, scopes } = fake();
  // Page 2's last node (PR 3) is null for three passes; the walk goes past it and ends. A later PR then pushes PR 3 onto page 3.
  let nulled = true;
  let page2 = () => [pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-21T08:00:00Z"), nulled ? null : pr(3, "2026-11-20T09:00:00Z")];
  let page3 = () => [pr(4, "2026-11-19T09:00:00Z")];
  const g = github({
    walk: (after) => after === null
      ? { pageInfo: { hasNextPage: true, endCursor: "p1" }, nodes: [pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-21T08:00:00Z")] }
      : after === "p1"
        ? { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: page2() }
        : { pageInfo: { hasNextPage: false }, nodes: page3() },
    walkErrors: nulled ? [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 2], message: "Resource not accessible by integration" }] : [],
  });
  for (const n of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + n });
  expect(tables.get("pr_stat")!.get("o/a/3")).toBeUndefined(); // not read yet
  // It recovers, and a new PR 9 has pushed PR 3 from page 2 onto page 3.
  nulled = false;
  page2 = () => [pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-21T08:00:00Z"), pr(9, "2026-11-22T01:00:00Z")];
  page3 = () => [pr(3, "2026-11-20T09:00:00Z"), pr(4, "2026-11-19T09:00:00Z")];
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 });
  expect(tables.get("pr_stat")!.get("o/a/3")).toMatchObject({ state: "merged" }); // the replay read on to the page it shifted to
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.replay).toBeUndefined();
});

it("velocity: a baseline PR that moved before its numbered retry is news, not history", async () => {
  const { store, tables } = fake();
  // The walk refuses PR 31's own fields; the PR then changes, and its numbered retry reads it whole.
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(31, "2026-11-21T09:00:00Z"), pr(32, "2026-11-21T08:00:00Z")] }),
    walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "title"], message: "Resource not accessible by integration" }],
    queue: { 31: pr(31, "2026-11-22T08:00:00Z") },
    queueErrors: [],
  });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  await syncVelocity(store, g.gh, "o", { now: NOW + 900_000 });
  expect(tables.get("pr_stat")!.get("o/a/31")!.baseline).toBe(false); // it moved after the baseline attempt
});

it("velocity: an unread overflow keeps every PR, trimming only the oldest diagnostics", async () => {
  const { store, scopes } = fake();
  const many = Array.from({ length: 210 }, (_, i) => pr(1000 + i, "2026-11-21T09:00:00Z"));
  const g = github({
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: many }),
    walkErrors: many.map((n, i) => ({ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", i, "title"], message: "Resource not accessible by integration" })),
  });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  const unread = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread;
  // Every refused PR is still recorded, so none is skipped for good: the oldest only lose their long reason.
  expect(Object.keys(unread).length).toBe(210);
  expect(unread["1000"]).toMatchObject({ tries: 1, error: "unread (older diagnostic trimmed)" });
  expect(unread["1209"]).toMatchObject({ tries: 1, error: expect.stringContaining("Resource not accessible") });
});

it("velocity: a PR waiting out its 6-hour retry survives an unread overflow", async () => {
  const { store, scopes } = fake();
  // A baselined repo with a full page of unread records, and one PR past its tries and parked on its 6-hour wait.
  const unread: Record<string, any> = { "1000": { at: "2026-11-21T23:00:00Z", error: "Resource not accessible by integration", tries: 4, history: true } };
  for (let i = 0; i < 200; i++) unread[String(2000 + i)] = { at: "2026-11-21T23:00:00Z", error: "Resource not accessible by integration", tries: 1, history: true };
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", unread },
    commits: { through: "2026-11-21T09:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" },
    deployments: { through: "2026-11-21T09:10:00Z" },
  }) });
  // The live window hits a null node, recording a new unread entry and pushing the map over its cap.
  const live = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [null] }), walkErrors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] });
  await syncVelocity(store, live.gh, "o", { issuesSynced: false, now: NOW });
  const parked = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["1000"];
  expect(parked).toMatchObject({ tries: 4 }); // not evicted to make room: the wait is what brings it back
  // Its wait passes: the recorded PR is read again and lands.
  const read = github({ walk: () => { throw new Error("a done repo's walk is not read"); }, queue: { 1000: pr(1000, "2026-11-21T09:00:00Z") }, queueErrors: [] });
  await syncVelocity(store, read.gh, "o", { now: NOW + 6 * 3_600_000 + 1 });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread?.["1000"]).toBeUndefined();
});

it("velocity: a live page's unread record clears once its reread lands", async () => {
  const { store, scopes } = fake();
  const base = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(store, base.gh, "o", { now: NOW });
  let nulled = true;
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  (g.gh as any).request = async (o: any, m: any, path: string, body: any) => path === "/graphql" && body.query.includes("pullRequests(first:")
    ? { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [nulled ? null : pr(93, "2026-11-22T01:00:00Z")] } } }, ...(nulled ? { errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0], message: "Resource not accessible by integration" }] } : {}) }
    : base.gh.request(o, m, path, body);
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 3_600_000 });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread["page:start#0"]).toBeDefined();
  nulled = false;
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 7_200_000 });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.unread?.["page:start#0"]).toBeUndefined();
});

const reviewDetails = {
  comments: { pageInfo: { hasNextPage: false }, nodes: [{ id: "IC1", createdAt: "2026-11-20T10:00:00Z", author: { login: "carol", __typename: "User" } }, { id: "IC2", createdAt: "2026-11-20T10:05:00Z", author: { login: "dependabot[bot]", __typename: "Bot" } }] },
  reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ id: "TH1", isResolved: true, isOutdated: false, path: "src/a.ts", resolvedBy: { login: "ann" }, comments: { totalCount: 12, nodes: [
    { id: "RC1", createdAt: "2026-11-20T11:00:00Z", path: "src/a.ts", author: { login: "bob", __typename: "User" }, replyTo: null, pullRequestReview: { id: "RV1" } },
    { id: "RC2", createdAt: "2026-11-20T11:30:00Z", path: "src/a.ts", author: { login: "ann", __typename: "User" }, replyTo: { id: "RC1" }, pullRequestReview: { id: "RV1" } }] } }] },
  files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/a.ts", additions: 8, deletions: 1, changeType: "MODIFIED" }, { path: "src/new.ts", additions: 2, deletions: 1, changeType: "RENAMED" }, { path: "gone.ts", additions: 0, deletions: 4, changeType: "DELETED" }] },
};
const laterTimeline = [
  { __typename: "LabeledEvent", id: "LB1", createdAt: "2026-11-20T09:31:00Z", actor: { login: "ann" }, label: { name: "bug" } },
  { __typename: "HeadRefForcePushedEvent", id: "FP1", createdAt: "2026-11-20T09:40:00Z", actor: { login: "ann" }, afterCommit: { oid: "abc" } },
  { __typename: "BaseRefChangedEvent", id: "BR1", createdAt: "2026-11-20T09:41:00Z", actor: { login: "ann" }, previousRefName: "main", currentRefName: "release" },
  { __typename: "AssignedEvent", id: "AS1", createdAt: "2026-11-20T09:42:00Z", actor: { login: "ann" }, assignee: { login: "bob" } },
];
const rename = (path: string) => (path.includes("/pulls/1/files") ? [{ filename: "src/new.ts", previous_filename: "src/old.ts" }] : undefined);

it("velocity: comments (no bodies), threads, files with old paths and later timeline kinds land with a PR read, and a push drops its removed files", async () => {
  const { store, tables, issues } = fake();
  const base = pr(1, "2026-11-21T09:00:00Z");
  base.timelineItems.nodes.push(...laterTimeline);
  const { gh } = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [{ ...base, ...reviewDetails }] }), rest: rename,
    queue: { 1: { ...pr(1, "2026-11-22T09:00:00Z", { headRefOid: "head1b" }), ...reviewDetails, files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/a.ts", additions: 9, deletions: 1, changeType: "MODIFIED" }] },
      comments: { pageInfo: { hasNextPage: false }, nodes: [reviewDetails.comments.nodes[0]] } } } });
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW });

  expect(tables.get("pr_comment")!.get("o/a/IC2")).toMatchObject({ kind: "issue", author: "dependabot[bot]", author_type: "Bot", review_id: null, thread_id: null, pr_number: 1 });
  expect(tables.get("pr_comment")!.get("o/a/RC2")).toMatchObject({ kind: "review", review_id: "RV1", in_reply_to: "RC1", thread_id: "TH1", path: "src/a.ts", author: "ann", baseline: true });
  expect(JSON.stringify([...tables.get("pr_comment")!.values()])).not.toContain("body");
  expect(tables.get("pr_thread")!.get("o/a/TH1")).toMatchObject({ is_resolved: true, resolved_by: "ann", comment_count: 12 });
  expect(tables.get("pr_file")!.get("o/a/1/src/new.ts")).toMatchObject({ status: "renamed", previous_path: "src/old.ts", head_sha: "head1", additions: 2 });
  expect(tables.get("pr_file")!.get("o/a/1/gone.ts")).toMatchObject({ status: "removed" });
  const kinds = Object.fromEntries([...tables.get("pr_event")!.values()].map((e) => [e.kind, e.subject]));
  expect(kinds).toMatchObject({ labeled: "bug", head_ref_force_pushed: "abc", base_ref_changed: "main->release", assigned: "bob" });

  // A push: the PR is read again and the files it no longer has go.
  issues.push({ repo: "o/a", number: 1, kind: "pr", source_updated_at: "2026-11-22T09:00:00Z" });
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 3_600_000 });
  expect([...tables.get("pr_file")!.keys()]).toEqual(["o/a/1/src/a.ts"]);
  expect(tables.get("pr_file")!.get("o/a/1/src/a.ts")).toMatchObject({ additions: 9, head_sha: "head1b" });
  expect([...tables.get("pr_comment")!.keys()].filter((k) => k.endsWith("IC2"))).toEqual([]); // a comment deleted on GitHub goes too
});

it("velocity: PRs read before the details existed get them from the details walk", async () => {
  const { store, tables, scopes } = fake();
  const old = { number: 1, updatedAt: "2026-11-21T09:00:00Z", headRefOid: "head1", timelineItems: { pageInfo: { hasNextPage: false }, nodes: laterTimeline }, ...reviewDetails };
  const page = (after: string | null) => (after ? { pageInfo: { hasNextPage: false }, nodes: [{ ...old, number: 2 }] } : { pageInfo: { hasNextPage: true, endCursor: "P2" }, nodes: [old] });
  const { gh } = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-21T08:00:00Z")] }), details: page, rest: rename });
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW });
  expect(tables.get("pr_comment")).toBeUndefined(); // a new repo's baseline carries the details in its own reads; nothing to walk back over

  // The saved place of a repo read before this existed: no details place.
  const place = (done?: boolean) => { const sc = scopes.get("velocity:o/a")!; const c = JSON.parse(sc.cursor!); if (done === undefined) delete c.x; else c.x.done = done; scopes.set("velocity:o/a", { ...sc, cursor: JSON.stringify(c) }); return c; };
  place();
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 3_600_000 });
  expect(tables.get("pr_file")!.has("o/a/2/src/a.ts")).toBe(true);
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).x.done).toBe(true);
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ details_done: true });
  expect(tables.get("pr_event")!.get("o/a/LB1")).toMatchObject({ kind: "labeled", subject: "bug", baseline: true });
});

it("velocity: workflow runs and their jobs, once per attempt; commit stats; and a repo GitHub won't give runs for doesn't fail the pass", async () => {
  const { store, tables } = fake();
  const run = (attempt: number) => ({ id: 501, name: "CI", event: "pull_request", head_sha: "head1", head_branch: "main", pull_requests: [{ number: 1 }], run_attempt: attempt, status: "completed", conclusion: "success", created_at: "2026-11-21T23:30:00Z", run_started_at: "2026-11-21T23:30:05Z", updated_at: "2026-11-21T23:40:00Z" });
  let attempt = 1;
  const asked: string[] = [];
  const rest = (path: string) => {
    asked.push(path);
    // 502 ran on a feature branch and 503 is older than 30 days: both keep their run row and get no jobs read.
    if (path.includes("/actions/runs?")) return { workflow_runs: [run(attempt), { ...run(1), id: 502, head_branch: "feat" }, { ...run(1), id: 503, created_at: "2026-10-01T00:00:00Z" }] };
    if (path.includes(`/actions/runs/501/attempts/${attempt}/jobs`)) return { jobs: [{ id: 9001, run_attempt: attempt, name: "build", status: "completed", conclusion: "success", created_at: "2026-11-21T09:00:02Z", started_at: "2026-11-21T09:00:30Z", completed_at: "2026-11-21T09:08:00Z", runner_name: "GitHub Actions 7" }] };
    return undefined;
  };
  const { gh } = github({ rest });
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW });
  expect(tables.get("wf_run")!.get("o/a/501")).toMatchObject({ workflow: "CI", event: "pull_request", pr_numbers: [1], run_attempt: 1, conclusion: "success", run_started_at: "2026-11-21T23:30:05Z", jobs_attempt: 1, baseline: true });
  expect(tables.get("wf_job")!.get("o/a/9001")).toMatchObject({ run_id: "501", run_attempt: 1, name: "build", runner_name: "GitHub Actions 7", started_at: "2026-11-21T09:00:30Z" });
  expect(tables.get("wf_run")!.get("o/a/502")).toMatchObject({ head_branch: "feat" });
  expect(tables.get("wf_run")!.get("o/a/503")).toBeDefined();
  expect(asked.some((p) => /runs\/50[23]\//.test(p))).toBe(false);
  expect(tables.get("wf_run")!.get("o/a/502")!.jobs_attempt).toBeUndefined();
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ additions: 5, deletions: 1, changed_files: 2 });

  // Within the hour the list isn't read again; a rerun (attempt 2) after it gets its jobs read once more.
  asked.length = 0;
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 600_000 });
  expect(asked).toEqual([]);
  attempt = 2;
  await syncVelocity(store, gh, "o", { coverage: [], now: NOW + 2 * 3_600_000 });
  expect(tables.get("wf_job")!.get("o/a/9001")).toMatchObject({ run_attempt: 2 });
  expect(tables.get("wf_run")!.get("o/a/501")).toMatchObject({ run_attempt: 2, jobs_attempt: 2 });

  // No Actions access: logged, the PR data still lands, the repo is tried again in 6 hours.
  const denied = fake();
  const warnings: string[] = [];
  const pass: any = {};
  await syncVelocity(denied.store, github({ rest: () => { throw new Error("GitHub GET failed (403)"); } }).gh, "o", { coverage: [], now: NOW, pass, log: { info: () => undefined, warn: ((_f: object, m: string) => void warnings.push(m)) as any } });
  expect(warnings.some((w) => w.includes("workflow runs"))).toBe(true);
  expect(denied.tables.get("repo_commit")!.size).toBe(2);
  expect(pass.finished).toBe(true);
});

it("velocity: every repo's newest runs are read before the pull request baseline walk, so a pass that runs out of time still shows this week's CI", async () => {
  const { store, tables } = fake();
  const real = Date.now;
  let clock = real();
  Date.now = () => clock;
  try {
    const deadline = clock + 60_000;
    const rest = (path: string) => {
      if (!path.includes("/actions/runs?")) return undefined;
      clock = deadline; // the pass's time runs out right after the first runs read
      return { workflow_runs: [{ id: 1000, name: "CI", event: "push", head_sha: "h", head_branch: "main", run_attempt: 1, status: "in_progress", created_at: "2026-11-21T23:30:00Z", updated_at: "2026-11-21T23:40:00Z" }] };
    };
    const pass: any = {};
    await syncVelocity(store, github({ rest }).gh, "o", { coverage: [], now: NOW, deadline, pass });
    expect(tables.get("wf_run")!.get("o/a/1000")).toBeDefined();
    expect(tables.get("pr_stat")).toBeUndefined();
    expect(pass).toMatchObject({ finished: false, timedOut: true });
  } finally { Date.now = real; }
});

it("velocity: a commit pushed after a dead commits cursor restarts the read stays news, not history", async () => {
  const { store, tables, scopes } = fake();
  // The walk began at 08:30 and parked on a cursor GitHub no longer accepts. Its reread reads both commits; one is dated after that
  // start, so rereading the window must not stamp it `baseline: true` (`prior.commits` is the walk's start: it is news).
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, commits: { since: "2025-11-22T00:00:00Z", began: "2026-11-21T08:30:00Z", after: "stale", top: "2026-11-21T09:30:00Z", stats: true } }) });
  const g = github({});
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes('after:"stale"')) return { errors: [{ type: "INVALID_CURSOR_ARGUMENTS", path: ["repository", "defaultBranchRef", "target", "history", "pageInfo"], message: "`stale` does not appear to be a valid cursor." }] };
    if (body?.query?.includes("history(")) return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [commitNode("c1", "2026-11-21T09:30:00Z", "pushed"), commitNode("c2", "2026-11-21T08:00:00Z", "old")] } } } } } };
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW, pass });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ baseline: false }); // pushed after the walk began: news
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ baseline: true }); // already there when it began: history
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.through).toBeDefined();
});

it("velocity: a restart reads the baseline once, and a page refused after it is walked past into a replay rather than retried forever", async () => {
  const { store, scopes } = fake();
  // The saved cursor is dead and the restarted walk's first page hands back a cursor whose next page is refused on every pass: looping
  // back to the start would park the repo indefinitely. The walk finishes, the page is kept for a replay, and its next pass pays once.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", after: "cur1" } }) });
  const g = github({ walk: (after) => after === null ? { pageInfo: { hasNextPage: true, endCursor: "cur2" }, nodes: [pr(1, "2026-11-21T00:00:00Z")] } : { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-10T00:00:00Z")] } });
  const request = g.gh.request;
  let refused = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    const after = /after:"([^"]+)"/.exec(body.query)?.[1] ?? null;
    if (after === "cur1") return { data: { repository: null }, errors: [{ type: "INVALID_CURSOR_ARGUMENTS", path: ["repository", "pullRequests", "pageInfo"], message: "`cur1` does not appear to be a valid cursor." }] };
    if (after === "cur2") { refused++; return { data: { repository: { pullRequests: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests"], message: "Resource not accessible by integration" }] }; }
    return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: true, endCursor: "cur2" }, nodes: [pr(1, "2026-11-21T00:00:00Z")] } } } };
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000, 2_700_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true); // the walk finished instead of restarting on the same page forever
  expect(s.prs.replay["page:cur2"]).toMatchObject({ after: "cur2" }); // the refused page is kept to replay later
  // One try each pass while it is recorded (twice a pass for the restart page), then walked past: the passes go 2, 4, 6 then the
  // replay's own one; no pass after that pays for it again.
  expect(refused).toBe(7);
  expect(pass).toMatchObject({ fetched: 1, total: 1 });
});

it("velocity: a replay that finds the repo missing leaves the baseline done", async () => {
  const { store, scopes } = fake();
  // A done repo has a skipped page; while its replay is due GitHub answers NOT_FOUND. The replay must not leave `done` false: the
  // baseline was complete, and marking it unfinished would let the resumed walk write the gap's changes as history.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", replay: { "page:start": { after: null, at: "2026-11-21T02:00:00Z", history: true } } },
    commits: { through: "2026-11-21T09:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" }, checked: "2026-11-21T10:00:00Z",
  }) });
  const g = github({ walk: () => { throw new Error("a replay only"); } });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("pullRequests(first:")) return { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository with the name 'o/a'." }] };
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true); // still a completed baseline
  expect(s.prs.replay["page:start"]).toMatchObject({ after: null }); // its page is kept for when the repo resolves again
});

it("velocity: a repo inaccessible during a read stays missing until a read answers again", async () => {
  const { store, scopes } = fake();
  const base = github({});
  await syncVelocity(store, base.gh, "o", { now: NOW });
  expect(scopes.get("velocity:o/a")!.baselined).toBe(true);
  // Its hourly releases/deployments read can't resolve either connection: the repo is recorded missing, though it baselined before.
  const g = github({ deploys: () => { throw new Error("unused"); } });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("releases(first:") || body?.query?.includes("deployments(")) return { data: { r0: null }, errors: [{ type: "NOT_FOUND", path: ["r0", "releases"], message: "Could not resolve to a Repository with the name 'o/a'." }] };
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).goneTries).toBe(1);
  // A pass in which nothing reads the repo (its place is current and its replay is still inside UNREAD_LATER) must not clear that
  // marker and count it fetched: only a read that answers does.
  const quiet = github({});
  const quietRequest = quiet.gh.request;
  (quiet.gh as any).request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("deployments(")) return { data: { r0: null }, errors: [{ type: "FORBIDDEN", path: ["r0", "deployments"], message: "Resource not accessible by integration" }] };
    return quietRequest(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, quiet.gh, "o", { now: NOW + 2 * 3_600_000, pass });
  // GitHub answers normally again: the missing marker clears and the repo counts as fetched.
  await syncVelocity(store, base.gh, "o", { now: NOW + 3 * 3_600_000, pass });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).goneTries).toBeUndefined();
  expect(pass).toMatchObject({ fetched: 1 });
});

it("velocity: a repo found missing after it had baselined has its scope marker cleared to match its coverage row", async () => {
  const { store, scopes } = fake();
  const base = github({});
  await syncVelocity(store, base.gh, "o", { now: NOW });
  // A place the server has saved a `baselined_at` for, but whose PR walk is no longer done (a re-baseline resumed): its scope reports
  // baselined and its coverage row will be rewritten from the walk.
  const saved = scopes.get("velocity:o/a")!;
  scopes.set("velocity:o/a", { ...saved, cursor: JSON.stringify({ ...JSON.parse(saved.cursor!), prs: { ...JSON.parse(saved.cursor!).prs, done: undefined } }) });
  expect(scopes.get("velocity:o/a")!.baselined).toBe(true);
  // It becomes inaccessible during its walk read; `saveScope(s, .., false)` alone would keep the old baselined_at (the SDK keeps it), so
  // the scope would report baselined while the coverage row said otherwise.
  const g = github({});
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("pullRequests(first:")) return { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository with the name 'o/a'." }] };
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  expect(scopes.get("velocity:o/a")!.baselined).toBe(false); // cleared along with the coverage row's baselined=false
});

it("velocity: a first PR page refused on every pass restarts once and is then replayed, instead of leaving the pass unfinished forever", async () => {
  const { store, scopes } = fake();
  // Nothing saved (`after` is null) and the very first page is refused every pass: without a failure count at the start position the
  // walk could never take either branch and every pass would end unfinished.
  const g = github({ walk: () => { throw new Error("a refused first page"); } });
  const request = g.gh.request;
  let refused = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    refused++;
    return { data: { repository: { pullRequests: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests"], message: "Resource not accessible by integration" }] };
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000, 2_700_000, 3_600_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true); // it finished by walking past the page instead of retrying it forever
  expect(s.prs.replay["page:start"]).toMatchObject({ after: null }); // and keeps it to replay
  expect(pass).toMatchObject({ fetched: 1 });
  expect(refused).toBeLessThan(10); // bounded, not once per pass forever
});

it("velocity: a replay whose saved cursor GitHub rejects rereads from the baseline start instead of retrying the dead one", async () => {
  const { store, scopes } = fake();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", replay: { "page:dead": { after: "dead", at: "2026-11-21T02:00:00Z", history: true } } },
    commits: { through: "2026-11-21T09:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" }, checked: "2026-11-21T10:00:00Z",
  }) });
  let dead = 0;
  const g = github({ walk: (after) => ({ pageInfo: { hasNextPage: false }, nodes: after ? [pr(2, "2026-11-10T00:00:00Z")] : [pr(1, "2026-11-21T00:00:00Z")] }) });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes('after:"dead"')) { dead++; return { errors: [{ type: "INVALID_CURSOR_ARGUMENTS", path: ["repository", "pullRequests", "pageInfo"], message: "`dead` does not appear to be a valid cursor." }] }; }
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(dead).toBe(1); // the dead replay cursor was tried once, not kept
  expect(s.prs.replay?.["page:dead"]).toBeUndefined(); // the dead cursor's entry moved with the reread
  expect(s.prs.replay?.["page:start"]).toMatchObject({ after: null });
});

it("velocity: a coverage-only owner's recent-PR walk that finds the repo missing marks it missing instead of leaving the pass open", async () => {
  const { store, scopes } = fake();
  const base = github({});
  await syncVelocity(store, base.gh, "o", { now: NOW });
  const g = github({});
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("pullRequests(first:")) return { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository with the name 'o/a'." }] };
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW + 3_600_000, pass });
  expect(pass.finished).toBe(true); // the missing repo doesn't keep every pass unfinished
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).goneTries).toBe(1);
});

it("velocity: commits refused at the window's start are counted, marked through and recorded so the repo can baseline", async () => {
  const { store, scopes } = fake();
  // No saved commits cursor (a first walk) and the very first history page is refused every pass. With no cursor to drop, the try
  // count is what has to advance the walk: without it the repo asks for the same page forever and `commits_through` stays null.
  const g = github({});
  const request = g.gh.request;
  let refused = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) { refused++; throw new Error('GitHub GraphQL failed: [{"type":"FORBIDDEN","path":["repository","defaultBranchRef"],"message":"Resource not accessible by integration"}]'); }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.through).toBeDefined(); // marked through so the repo can baseline
  expect(s.commits.unread["page:start"]).toMatchObject({ tries: 3 }); // the refusal is recorded, not silently dropped
  expect(scopes.get("velocity:o/a")!.baselined).toBe(true);
  expect(pass).toMatchObject({ fetched: 1, finished: true }); // no pass left unfinished forever
  expect(refused).toBe(3); // bounded: three tries, not one per pass for the branch's life
});

it("velocity: a commits window recorded as refused is read again after its wait, so the gap is never skipped for good", async () => {
  const { store, tables, scopes } = fake();
  const g = github({});
  const request = g.gh.request;
  let refused = true;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(") && refused) throw new Error('GitHub GraphQL failed: [{"type":"FORBIDDEN","path":["repository","defaultBranchRef"],"message":"Resource not accessible by integration"}]');
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at });
  const gap = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  expect(gap.unread["page:start"]).toBeDefined(); // the refusal is on record
  refused = false;
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW + 8 * 3_600_000, pass }); // past UNREAD_LATER
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  expect(c.unread).toBeUndefined(); // the recorded gap is cleared once its read lands
  expect(c.through).toBeDefined();
  expect(tables.get("repo_commit")?.size ?? 0).toBeGreaterThan(0); // the commits are now really there
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a first PR page refused on every pass still reaches done in three tries, without restarting a window already at its start", async () => {
  const { store, scopes } = fake();
  // `walk.after` is null and the page is refused every pass. A "restart" from the start has nothing to re-read and would reset the
  // try count it just recorded, so the tries would never reach UNREAD_TRIES and the repo would never finish.
  const g = github({});
  const request = g.gh.request;
  let refused = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    refused++;
    return { data: { repository: { pullRequests: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests"], message: "Resource not accessible by integration" }] };
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true); // walked past after its tries, so the repo can baseline
  expect(s.prs.replay["page:start"]).toMatchObject({ after: null }); // and the page is kept to replay later
  expect(pass).toMatchObject({ fetched: 1 });
});

it("velocity: a page that failed once and then reads keeps no stale failure record", async () => {
  const { store, scopes } = fake();
  // The first page is refused once (no cursor saved): its failure is recorded at the start position, then it reads whole. The stale
  // `page:start` record must not linger, or `coverage_repo.details_done` would stay false for a page that has landed.
  let refused = true;
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T00:00:00Z")] }) });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    if (!refused) return request(org, method, path, body, o);
    return { data: { repository: { pullRequests: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests"], message: "Resource not accessible by integration" }] };
  };
  await syncVelocity(store, g.gh, "o", { now: NOW });
  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 900_000 });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true);
  expect(Object.keys(s.prs.unread ?? {}).filter((k) => k === "page:start" || k === "page:page:start")).toEqual([]);
});

it("velocity: commit stats refused at the window's start are recorded and bounded, so the repo still baselines", async () => {
  const { store, tables, scopes } = fake();
  // A window read by an older version that didn't ask for stats: its commits landed, but their additions/deletions are still missing, so
  // the stats walk reads the window again. Every pass refuses that read. Without a bound it would run forever and leave every pass
  // unfinished; with one its refusal is recorded and read again after its wait.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3,
    prs: { from: "2025-11-22T00:00:00Z", began: "2026-11-21T08:00:00Z", done: true, live: "2026-11-21T08:00:00Z" },
    commits: { began: "2026-11-21T08:00:00Z", through: "2026-11-21T09:30:00Z", pushed: "2026-11-01T00:00:00Z", stats: false },
    releases: { through: "2026-11-21T09:05:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" } }) });
  // The window's commit rows are behind that saved place (an empty table would be the silent-done shape the re-check reopens).
  tables.set("repo_commit", new Map([["o/a/c0", { repo: "o/a", sha: "c0" }]]));
  const g = github({ pushed: "2026-11-01T00:00:00Z" });
  const request = g.gh.request;
  let statsRefused = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    // The commits read of this repo is already done (`through` is set) and its push is old, so any history read here is the stats walk's.
    if (body?.query?.includes("history(")) {
      statsRefused++;
      throw new Error('GitHub GraphQL failed: [{"type":"FORBIDDEN","path":["repository","defaultBranchRef"],"message":"Resource not accessible by integration"}]');
    }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000]) { await syncVelocity(store, g.gh, "o", { coverage: [], now: NOW + at, pass }); }
  expect(pass).toMatchObject({ fetched: 1, finished: true }); // the refused stats page never leaves the pass unfinished
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.cstats?.done).toBe(true);
  expect(s.cstats?.unread?.tries).toBe(1); // the refusal is recorded, not silently dropped
  expect(statsRefused).toBe(1); // tried once, then left for its wait rather than every pass
});

it("velocity: the re-read of a recorded commits hole lands as history, not news", async () => {
  const { store, tables, scopes } = fake();
  // The window's start page was recorded refused six hours ago. Its re-read fills the gap: every commit in it was pushed before that
  // hole, so the rows are history (`baseline: true`), never events `source_new` would announce as new work.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, commits: {
    through: "2025-11-22T00:00:00Z", pushed: "2026-11-01T00:00:00Z",
    unread: { "page:start": { at: "2026-11-21T00:00:00Z", error: "FORBIDDEN: Resource not accessible by integration", tries: 3 } } } }) });
  const pass: any = {};
  await syncVelocity(store, github({ pushed: "2026-11-01T00:00:00Z" }).gh, "o", { coverage: [], now: NOW, pass });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ baseline: true });
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ baseline: true });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.unread).toBeUndefined(); // the hole is filled
});

it("velocity: a commits cursor that is rejected again after the one restart is recorded and walked past, not looped on", async () => {
  const { store, scopes } = fake();
  // GitHub answers the window's start with cursor `c1`, then rejects `c1`. The walk restarts once; the start's next cursor `c2` is
  // rejected too, and the walk must stop asking rather than restart until the pass deadline holds every later repo up.
  const g = github({});
  const request = g.gh.request;
  let asked = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("history(")) return request(org, method, path, body, o);
    asked++;
    if (/after:"c[12]"/.test(body.query)) return { errors: [{ type: "INVALID_CURSOR_ARGUMENTS", path: ["repository", "defaultBranchRef", "target", "history", "pageInfo"], message: "does not appear to be a valid cursor" }] };
    const cursor = asked <= 1 ? "c1" : "c2";
    return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: true, endCursor: cursor }, nodes: [] } } } } } };
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: [], now: NOW, pass });
  expect(asked).toBeLessThanOrEqual(4); // start, c1, the restart's start, c2: never a loop
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.unread["page:start"]).toBeDefined();
});

it("velocity: a push retry while a commits hole is recorded writes the window as history and keeps the hole", async () => {
  const { store, tables, scopes } = fake();
  // The window's start page was refused and recorded (through is set, the hole is younger than its wait). A push one minute later makes
  // the walk read its overlap again: what it reads is that window's history, never events, and the hole stays for its own re-read.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, commits: {
    through: "2026-11-21T09:30:00Z", pushed: "2026-11-01T00:00:00Z",
    unread: { "page:start": { at: "2026-11-21T23:50:00Z", error: "FORBIDDEN: Resource not accessible by integration", tries: 3 } } } }) });
  const g = github({ pushed: "2026-11-21T23:55:00Z" });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: [], now: NOW, pass });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ baseline: true }); // never news
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ baseline: true });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.unread["page:start"]).toBeDefined(); // kept for its re-read
});

it("velocity: a refused commits start page keeps an unfinished commit-stats backfill", async () => {
  const { store, scopes } = fake();
  // A repo upgraded from a version without stats has its stats backfill part-way (a cursor saved). Its commits start page is then
  // refused three times: marking stats done would lose the commits it hasn't enriched, so the backfill's own state is kept.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, cstats: { since: "2025-11-22T00:00:00Z", after: "page2" } }) });
  const g = github({});
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) throw new Error('GitHub GraphQL failed: [{"type":"FORBIDDEN","path":["repository","defaultBranchRef"],"message":"Resource not accessible by integration"}]');
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { coverage: [], now: NOW + at });
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(c.commits.unread["page:start"]).toBeDefined(); // the commits hole is recorded
  expect(c.cstats).toMatchObject({ after: "page2" }); // and the stats backfill keeps its place
  expect(c.cstats.done).toBeFalsy();
});

it("velocity: a push retry while a commits hole is recorded keeps a commit pushed after the walk began as news", async () => {
  const { store, tables, scopes } = fake();
  // The walk began at 08:30 and recorded its start page as refused. A push at 23:55 makes it reread the overlap while that hole is
  // still inside its wait: the older commit is that window's history, but the one pushed after the walk began is news and must not be
  // stamped baseline (the later hole re-read can't correct a row already written as history).
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, commits: {
    through: "2026-11-21T09:30:00Z", began: "2026-11-21T08:30:00Z", pushed: "2026-11-01T00:00:00Z",
    unread: { "page:start": { at: "2026-11-21T23:50:00Z", error: "FORBIDDEN: Resource not accessible by integration", tries: 3 } } } }) });
  const g = github({ pushed: "2026-11-21T23:55:00Z" });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: [], now: NOW, pass });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ baseline: false }); // pushed after the walk began: news
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ baseline: true }); // already there when it began: history
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.unread["page:start"]).toBeDefined(); // the hole is still read later
});

it("velocity: a restarted commits walk keeps the try count when the start page hands back the same cursor, so it reaches walked past", async () => {
  const { store, scopes } = fake();
  // The start page reads and hands back cursor c1; every read of c1 is refused with a non-cursor error. After three tries the walk
  // restarts, but the successful start page hands back c1 again: if that reset the count, c1 would be refused once a pass forever and
  // the repo would never record its hole or baseline.
  const g = github({});
  const request = g.gh.request;
  let refused = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("history(")) return request(org, method, path, body, o);
    if (/after:"c1"/.test(body.query)) { refused++; return { errors: [{ type: "FORBIDDEN", path: ["repository", "defaultBranchRef", "target", "history"], message: "Resource not accessible by integration" }] }; }
    return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [] } } } } } };
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  expect(c.through).toBeDefined(); // it marked the window through instead of looping on the page
  expect(c.unread["page:start"]!.tries).toBe(4); // the count survived the restart page and the walk past came at the bound
  expect(refused).toBeLessThanOrEqual(4); // bounded across the restart, never one refusal per pass forever
  expect(pass).toMatchObject({ finished: true });
});

it("velocity: a restart mid-walk is spent once, so a page refused after it walks past instead of restarting again", async () => {
  const { store, scopes } = fake();
  // Page 1 -> c1, page c1 -> c2, and page c2 is refused every pass. The restart's start page hands back c1 again (a different cursor
  // from the one it restarted from), which must not give the walk a fresh restart: otherwise c2 would restart, succeed, restart forever.
  const g = github({});
  const request = g.gh.request;
  let asked = 0;
  const refusedAt: string[] = [];
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("history(")) return request(org, method, path, body, o);
    asked++;
    const after = /after:"([^"]+)"/.exec(body.query)?.[1];
    if (after === "c2") { refusedAt.push(after); return { errors: [{ type: "FORBIDDEN", path: ["repository", "defaultBranchRef", "target", "history"], message: "Resource not accessible by integration" }] }; }
    if (after === "c1") return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: true, endCursor: "c2" }, nodes: [] } } } } } };
    return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [] } } } } } };
  };
  const pass: any = {};
  for (let at = 0; at <= 3_600_000; at += 900_000) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  expect(c.through).toBeDefined(); // the window was marked through, not left null
  expect(c.unread["page:start"]).toBeDefined(); // the refused page is on record
  expect(refusedAt.length).toBeLessThanOrEqual(4); // bounded (one try either side of the restart), never one per pass forever: the restart is spent once, then it is walked past
  expect(pass).toMatchObject({ finished: true });
});

it("velocity: a hole recorded for an older place keeps its news boundary, so a commit pushed while it waits is news", async () => {
  const { store, tables, scopes } = fake();
  // A place written before `began` existed (a `through` and no `began`) has its start page refused three times: the hole's news boundary
  // is that saved place, so a push after it must land as news, not as history.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-01T00:00:00Z" } }) });
  // That window's rows exist (an empty table is the silent-done shape the re-check reopens, a different case).
  tables.set("repo_commit", new Map([["o/a/c0", { repo: "o/a", sha: "c0" }]]));
  let refuse = true;
  let pushed = "2026-11-21T10:00:00Z"; // the newer tip that opens the walk on the stored place
  const g = github({ pushed });
  const base = g.gh.request;
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) {
      if (refuse) return { errors: [{ type: "FORBIDDEN", path: ["repository", "defaultBranchRef", "target", "history"], message: "Resource not accessible by integration" }] };
      return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [commitNode("c1", "2026-11-21T23:55:00Z", "pushed"), commitNode("c2", "2026-11-21T09:00:00Z", "old")] } } } } } };
    }
    // The repo's own listing reports the new push tip on the retry pass.
    if (path.startsWith("/orgs/o/repos")) return [{ full_name: "o/a", archived: false, fork: false, pushed_at: pushed, default_branch: "main" }];
    return base(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.unread["page:start"]).toBeDefined();
  // A push lands while the hole is still inside its wait: the overlap read must land the new commit as news, the older one as history.
  refuse = false;
  pushed = "2026-11-22T00:10:00Z"; // a second push, while the hole is still inside its wait
  await syncVelocity(store, g.gh, "o", { now: NOW + 900_000 });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ baseline: false });
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ baseline: true });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.unread["page:start"]).toBeDefined();
});

it("velocity: a reopened hole reads the window's original start, so a commit near it is not dropped by the wait", async () => {
  const { store, tables, scopes } = fake();
  // The first walk began at 00:00 and its start page was refused three times: the hole keeps the window's own start (365 days back).
  // Six hours later it is reopened: reading from `now - 365 days` would have moved the boundary six hours forward and dropped a commit
  // dated in the window's first hours.
  const began = "2025-11-22T00:00:00Z";
  const g = github({ pushed: "2026-11-01T00:00:00Z" });
  const request = g.gh.request;
  let refuses = 3;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("history(")) return request(org, method, path, body, o);
    if (refuses > 0) { refuses--; return { errors: [{ type: "FORBIDDEN", path: ["repository", "defaultBranchRef", "target", "history"], message: "Resource not accessible by integration" }] }; }
    return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [commitNode("c2", "2025-11-22T01:00:00Z", "first hours of the window")] } } } } } };
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const holeSince = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.holeSince;
  // It is the refused attempt's own start (365 days back), not a boundary recomputed six hours later on the reopen.
  expect(Date.parse(holeSince)).toBeLessThanOrEqual(NOW + 1_800_000 - 365 * 86_400_000);
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000, pass });
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ baseline: true });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.unread).toBeUndefined();
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: an overlap read while a hole waits keeps the hole's own start for its later replay", async () => {
  const { store, scopes } = fake();
  // The start page was refused and recorded (hole open, holeSince is the original window start). A push then reads the overlap whole; that
  // read must not drop holeSince, or the hole's eventual replay recomputes a start six-plus hours later and drops the window's first hours.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({ rev: 3, commits: {
    through: "2026-11-21T09:30:00Z", began: "2026-11-22T00:00:00Z", pushed: "2026-11-01T00:00:00Z", holeSince: "2025-11-22T00:00:00Z",
    unread: { "page:start": { at: "2026-11-22T00:30:00Z", error: "FORBIDDEN: Resource not accessible by integration", tries: 3 } } } }) });
  const g = github({ pushed: "2026-11-22T00:40:00Z" });
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  expect(c.unread["page:start"]).toBeDefined(); // the hole is still open
  expect(c.holeSince).toBe("2025-11-22T00:00:00Z"); // and its window start survives the overlap read
});

it("velocity: a page GitHub refuses as too heavy is read in smaller pages, so its PRs land instead of replaying forever", async () => {
  const { store, tables, scopes } = fake();
  // An edge 504/502 on a 25-PR page names no item: GitHub refused the read, not one node of it. Reading the same 25 again every pass would
  // replay the heavy query forever and never write a PR (the shape that left wallet-playground with 0 pr_stats rows). A smaller page reads.
  const page = (after: string | null) => {
    if (after === null) return { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-11-20T09:00:00Z")] };
    return { pageInfo: { hasNextPage: false }, nodes: [pr(3, "2026-11-19T09:00:00Z")] };
  };
  const g = github({ walk: page });
  const request = g.gh.request;
  let heavy = 1;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    // The first read of the window's start at the full page size is refused whole; every smaller read answers.
    if (heavy > 0 && body.query.includes("pullRequests(first:25")) { heavy--; throw new Error("GitHub GraphQL answered 504"); }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW, pass });
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/1", "o/a/2", "o/a/3"]); // the whole window landed
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs;
  expect(s.done).toBe(true);
  expect(s.replay).toBeUndefined(); // nothing was walked past into a replay
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a walk that kept a refused page reports its window incomplete until the replay backfills the PRs", async () => {
  const { store, tables, scopes } = fake();
  // A page refused whole at the smallest size is kept for a replay, as before. Until that replay lands its PRs, the coverage row must not
  // claim the window is complete: `details_done` stays false, so a missing PR table is visible rather than hidden behind `baselined`.
  let refused = true;
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }) });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    if (refused) return { data: { repository: { pullRequests: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests"], message: "Resource not accessible by integration" }] };
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at });
  const gap = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs;
  expect(gap.done).toBe(true); // walked past so the repo can baseline
  expect(gap.replay["page:start"]).toMatchObject({ after: null }); // and the page is kept to read again
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ baselined: true, details_done: false }); // visibly incomplete
  expect(tables.get("pr_stat")).toBeUndefined(); // no PR row yet: the gap is not papered over

  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 }); // the replay is due
  expect(tables.get("pr_stat")!.get("o/a/1")).toMatchObject({ state: "merged" }); // the PR landed on the replay
  const back = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs;
  expect(back.replay).toBeUndefined(); // nothing left unread
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ baselined: true, details_done: true });
});

it("velocity: a deadline-cut pass stores nothing and the next pass walks the window to done", async () => {
  const { store, tables, scopes } = fake();
  // A pass with no budget left must not save a half-started walk: nothing reads, nothing is written, and the repo is walked whole next time.
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(9, "2026-11-21T09:00:00Z")] }) });
  const cutPass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW, deadline: NOW - 1, pass: cutPass });
  expect(cutPass).toMatchObject({ finished: false });
  expect(tables.get("pr_stat")).toBeUndefined(); // nothing was read or written
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBeUndefined(); // and the walk didn't take a place
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW + 900_000, pass });
  expect(tables.get("pr_stat")!.get("o/a/9")).toMatchObject({ state: "merged" }); // the resumed pass read it
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.done).toBe(true);
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a commits page GitHub refuses as too heavy is read in smaller pages, so the window fills instead of becoming a hole", async () => {
  const { store, tables, scopes } = fake();
  // The shape bor-ghsa-gff6-p487-mqwf showed: an edge 5xx/timeout on the 100-commit page names no commit, so the walk counted it as a
  // refused start page and marked the window through with zero commits. Reading it smaller lands the commits instead.
  const g = github({});
  const request = g.gh.request;
  let heavy = 1;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("history(")) return request(org, method, path, body, o);
    if (heavy > 0 && body.query.includes("history(first:100")) { heavy--; throw new Error("GitHub GraphQL answered 502"); }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { now: NOW, pass });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ baseline: true }); // the window's commits landed
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ baseline: true });
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  expect(c.through).toBeDefined();
  expect(c.unread).toBeUndefined(); // not recorded as a hole
  expect(pass).toMatchObject({ fetched: 1, finished: true });
});

it("velocity: a commits page with no history connection is recorded, not read as an empty window", async () => {
  const { store, tables, scopes } = fake();
  // bor-ghsa's shape: the repository and its default branch answer, but the `history` connection does not. That read wrote nothing yet moved
  // `commits_through` to the window start, so the repo looked baselined with zero commits. It must be recorded as a refused page instead.
  const g = github({});
  const request = g.gh.request;
  let refused = 3;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("history(")) return request(org, method, path, body, o);
    if (refused-- > 0) return { data: { repository: { defaultBranchRef: { target: {} } } } };
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at, pass });
  const c = JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits;
  // Recorded as a refused window (re-read after its wait), never a silently read one: `through` is the walked-past place, with the gap on
  // record next to it, and no commit row was invented from the empty answer.
  expect(c.unread?.["page:start"]).toMatchObject({ tries: 3, error: expect.stringContaining("history connection") });
  expect(tables.get("repo_commit")).toBeUndefined();
});

it("velocity: a details page with no pullRequests connection is recorded, and clears once the page reads", async () => {
  const { store, tables, scopes } = fake();
  // A baselined repo's details backfill gets a repository answer with no PR connection. The old code read that as the end of the window
  // (`details_done` true on nothing); it must stay recorded as a gap and clear only when the page reads for real.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z" },
  }) });
  const g = github({ details: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  const request = g.gh.request;
  let refused = true;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("...PRX")) return request(org, method, path, body, o);
    if (refused) return { data: { repository: { pullRequests: null } } };
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { now: NOW });
  const x = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(x.done).toBeUndefined(); // not called done on an unread page
  expect(x.unread["page:start"]).toMatchObject({ error: expect.stringContaining("pullRequests connection") });
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ details_done: false });
  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 3_600_000 });
  const back = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(back.unread).toBeUndefined(); // the record cleared once the page read
  expect(back.done).toBe(true);
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ details_done: true });
});

it("velocity: a details page that never connects is parked with its position, and a recovery resumes past it", async () => {
  const { store, tables, scopes } = fake();
  // The details page returns no connection on every pass. Past its tries it must be parked with the position it needs, not marked done
  // without one, and its recovery must read the rest of the window (the page has a next one) rather than stopping at the recovered page.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z" },
  }) });
  const g = github({ details: (after) => after === null
    ? { pageInfo: { hasNextPage: true, endCursor: "x2" }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }
    : { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-20T09:00:00Z")] } });
  const request = g.gh.request;
  let refused = true;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("...PRX")) return request(org, method, path, body, o);
    if (refused) return { data: { repository: { pullRequests: null } } };
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) { await syncVelocity(store, g.gh, "o", { now: NOW + at }); }
  const parked = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(parked.done).toBe(true); // parked, not left stalling every later pass
  // Every try from the start records at `page:start`, and the position it must be read from survives each re-record.
  expect(Object.values(parked.unread).every((u: any) => u.after === null)).toBe(true);
  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 });
  const back = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(back.unread).toBeUndefined();
  expect(back.done).toBe(true);
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ details_done: true });
  // The recovery read the whole remaining window, not just the parked page: the next page's PR landed, so nothing after it is lost.
  expect(g.queries.some((q) => q.includes('after:"x2"'))).toBe(true);
});

it("velocity: a parked details page whose connection recovers with a null node clears its page refusal instead of reopening every pass", async () => {
  const { store, tables, scopes } = fake();
  // The page is refused long enough to be parked at `page:start`. It then answers with a connection that holds a null node: the null node
  // keeps its own record and replay position, but the whole-page refusal must be cleared, or every pass reopens the parked page and spends
  // the pass's time on it forever.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z" },
  }) });
  const g = github({ details: () => ({ pageInfo: { hasNextPage: false }, nodes: [null] }) });
  const request = g.gh.request;
  let refused = true;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("...PRX")) return request(org, method, path, body, o);
    if (refused) return { data: { repository: { pullRequests: null } } };
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) { await syncVelocity(store, g.gh, "o", { now: NOW + at }); }
  const parked = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(parked.done).toBe(true);
  expect(parked.unread["page:start"]).toBeDefined();

  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 });
  const back = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  // The connection answered: the whole-page refusal is gone, and only the null node's own record is left to replay.
  expect(back.unread["page:start"]).toBeUndefined();
  expect(back.unread["page:start#0"]).toMatchObject({ after: null });
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ details_done: false });
});

it("velocity: a details page that recovers on its own retry resumes the walk from its end instead of stopping there", async () => {
  const { store, tables, scopes } = fake();
  // The page is refused on its third pass, so it is parked and then retried inside that same pass. The retry succeeds with a next page:
  // the walk must continue from that page's end cursor, not leave the later pages unread behind a done window.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z" },
  }) });
  const g = github({ details: (after) => after === null
    ? { pageInfo: { hasNextPage: true, endCursor: "x2" }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }
    : { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-20T09:00:00Z")] } });
  const request = g.gh.request;
  let reads = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("...PRX")) return request(org, method, path, body, o);
    // The first three reads of the page (one per pass) are refused; the parked retry inside the third pass succeeds.
    if (reads++ < 3) return { data: { repository: { pullRequests: null } } };
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) { await syncVelocity(store, g.gh, "o", { now: NOW + at }); }
  const back = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(back.unread).toBeUndefined();
  expect(back.done).toBe(true);
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ details_done: true });
  // The page after the recovered one was read, so nothing after it is lost behind the done window.
  expect(g.queries.some((q) => q.includes('after:"x2"'))).toBe(true);
});

it("velocity: a recovered details page that reaches past the window's start ends it instead of reading the pages after it", async () => {
  const { store, tables, scopes } = fake();
  // A parked page recovers with a PR older than `x.from` and a next page. The window is over at that point, exactly as it would be in the
  // main walk: the pages after it hold nothing in the window, so reading them would walk past `x.from`.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z" },
  }) });
  const g = github({ details: () => ({ pageInfo: { hasNextPage: true, endCursor: "x2" }, nodes: [pr(1, "2025-11-01T09:00:00Z")] }) });
  const request = g.gh.request;
  let reads = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("...PRX")) return request(org, method, path, body, o);
    if (reads++ < 3) return { data: { repository: { pullRequests: null } } };
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) { await syncVelocity(store, g.gh, "o", { now: NOW + at }); }
  const back = JSON.parse(scopes.get("velocity:o/a")!.cursor!).x;
  expect(back.unread).toBeUndefined();
  expect(back.done).toBe(true);
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ details_done: true });
  expect(g.queries.some((q) => q.includes('after:"x2"'))).toBe(false); // the window ended at the recovered page
});

it("velocity: a baseline an older walk marked done with no rows is reopened once, and its PRs land on the replay", async () => {
  const { store, tables, scopes } = fake();
  // wallet-playground at 45825485: saved by the old `old = !conn` walk, `prs.done` true and no `page:start` replay, so the fixed walk's
  // page-failure path is never entered and the row re-saves `prs_done=true` with 0 pr_stat rows. Commits landed (so the repo is not
  // empty), and the place predates WALK_REV. It must be reopened and #69/#70 land from real reads.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  tables.set("repo_commit", new Map([["o/a/c1", { repo: "o/a", sha: "c1" }]]));
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z"), pr(70, "2026-11-04T14:32:50Z")] }) });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: true });
  expect(tables.get("pr_stat")!.get("o/a/70")).toMatchObject({ state: "merged", baseline: true });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true);
  expect(s.prs.replay).toBeUndefined();
  expect(scopes.get("velocity:o/a")!.baselined).toBe(true); // the re-read never dropped it out of fetched
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ baselined: true, prs_done: true, details_done: true });
});

it("velocity: a baseline whose commits stop at the window start with no rows is reopened by the commits hole path", async () => {
  const { store, tables, scopes } = fake();
  // bor-ghsa's shape: `commits_through` exactly at the 365-day window start and no commit rows (an old walk read a history-less page as an
  // empty window). It must be reopened so the history read lands its commits, or records a real refusal, rather than standing forever.
  const through = new Date(NOW - 365 * 86_400_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through, pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2025-11-21T09:00:00Z" }, deployments: { through: "2025-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  tables.set("pr_stat", new Map([["o/a/69", { repo: "o/a", pr_number: 69 }]]));
  const g = github({});
  await syncVelocity(store, g.gh, "o", { now: NOW });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ sha: "c1", baseline: true }); // a re-read of history, not news
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.through).toBe("2026-11-21T09:30:00Z"); // the read reached the newest commit, not the window start
  expect(s.commits.unread).toBeUndefined();
});

it("velocity: a reopened baseline replay keeps the page it reached when the pass budget ends, so a long window finishes over passes", async () => {
  const { store, tables, scopes } = fake();
  // The reopened replay walks a window longer than one pass's budget: page 1 lands, then the budget ends. The replay entry must keep the
  // cursor it reached, so the next pass continues at page 2 instead of restarting at page 1 forever.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  tables.set("repo_commit", new Map([["o/a/c1", { repo: "o/a", sha: "c1" }]]));
  setSystemTime(NOW);
  try {
    const g = github({ walk: (after) => after === null
      ? { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [pr(70, "2026-11-04T14:32:50Z")] }
      : { pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] } });
    const request = g.gh.request;
    g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
      if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
      const res = await request(org, method, path, body, o);
      setSystemTime(NOW + 60_000); // the pass's budget ends as page 1 is read
      return res;
    };
    const cut: any = {};
    await syncVelocity(store, g.gh, "o", { now: NOW, deadline: NOW + 1_000, pass: cut });
    const parked = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
    expect(parked.prs.done).toBe(true);
    expect(parked.prs.replay["page:start"]).toMatchObject({ after: "p2" }); // the replay keeps the page it reached
    expect(tables.get("pr_stat")!.get("o/a/70")).toMatchObject({ state: "merged", baseline: true });
    expect(cut).toMatchObject({ fetched: 1, finished: false }); // still counted, pass unfinished while the replay is owed
  } finally { setSystemTime(); }
});

it("velocity: a null page waiting out its replay does not reserve the budget, since the walk can't retry it yet", async () => {
  const { store, scopes } = fake();
  // A page's null node is recorded and its replay put six hours out; `retry()` reports that marker as due, but the walk retries only numbered
  // items and the page's replay is not due. Reserving for it would cut the PR queue and commits on every pass in between for work that can't run.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z",
      unread: { "page:start#0": { at: new Date(NOW - 60_000).toISOString(), error: "FORBIDDEN", tries: 3 } },
      replay: { "page:start": { after: null, at: new Date(NOW - 60_000).toISOString(), history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  let commitReads = 0;
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }) });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    // A push recheck takes 95% of the pass. With no retryable owed read, nothing is reserved, so the section finishes on the deadline rather
    // than being cut early (which would also ask for an immediate next pass it doesn't need).
    if (body?.query?.includes("history(")) { commitReads++; setSystemTime(NOW + Math.round(BUDGET * 0.95)); }
    return request(org, method, path, body, o);
  };
  setSystemTime(NOW);
  try {
    const pass: any = {};
    await syncVelocity(store, g.gh, "o", { now: NOW, deadline: NOW + BUDGET, pass });
    expect(commitReads).toBeGreaterThan(0);
    expect(pass).toMatchObject({ finished: true }); // nothing was cut early: the section ran to its own end
    expect(pass.timedOut).toBeUndefined(); // and no forced immediate pass was asked for
  } finally { setSystemTime(); }
});

it("velocity: a repo owed a replay is walked before repos that are not, so a long pass can't starve it", async () => {
  const { store, tables, scopes } = fake();
  // Repos are walked in listing order and the budget is spent as they are reached. A repo late in that order whose page failed keeps its
  // replay recorded, but if every pass runs out of budget before reaching it, the rows never land (what the coverage row shows: the flags
  // unchanged and no `pr_stat` row). The repo owed the replay must be walked first; what each window reads is unchanged.
  scopes.set("velocity:o/old", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z",
      replay: { "page:start": { after: null, at: "2026-11-21T00:00:00Z", history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  // o/a is a baseline still in its first walk: it spends the pass's budget on its first page, which is what starves the repo after it.
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
  }) });
  const order: string[] = [];
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }) });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    const m = /name:"(a|old)"/.exec(body?.query ?? "");
    if (m && body.query.includes("pullRequests(first:")) {
      order.push(m[1]!);
      const res = await request(org, method, path, body, o);
      if (m[1] === "a") setSystemTime(NOW + 60_000); // o/a's first page is where the budget goes
      return res;
    }
    return request(org, method, path, body, o);
  };
  setSystemTime(NOW);
  try {
    await syncVelocity(store, g.gh, "o", { coverage: ["o/a", "o/old"], now: NOW, deadline: NOW + 1_000 });
    expect(order[0]).toBe("old"); // the owed replay was reached first, not left behind the walk
    expect(tables.get("pr_stat")!.get("o/old/1")).toMatchObject({ state: "merged" }); // its row landed on the replay
  } finally { setSystemTime(); }
});

it("velocity: a pass whose earlier reads use the budget still reaches the owed baseline replay", async () => {
  const { store, tables, scopes } = fake();
  // The walk is the pass's last section, so earlier reads that use the whole 10 minutes leave it nothing and the replay it owes is never read:
  // the flags and the empty table stay exactly as they were. An owed repo is walked before those sections, so it gets read whatever they spend.
  scopes.set("velocity:o/old", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z",
      replay: { "page:start": { after: null, at: "2026-11-21T00:00:00Z", history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-20T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }) });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    // Whatever the earlier sections ask for, they spend the rest of the pass.
    if (body?.query?.includes("history(")) { setSystemTime(NOW + BUDGET); }
    return request(org, method, path, body, o);
  };
  setSystemTime(NOW);
  try {
    await syncVelocity(store, g.gh, "o", { coverage: ["o/old"], now: NOW, deadline: NOW + BUDGET });
  } finally { setSystemTime(); }
  expect(tables.get("pr_stat")!.get("o/old/1")).toMatchObject({ state: "merged" }); // the owed replay ran anyway
});

it("velocity: walking an owed repo first does not cost the pass its PR queue", async () => {
  const { store, tables, scopes, issues } = fake();
  // The owed walk is one read up front, not a reservation that holds the other sections back: a pass with a due replay and a full queue still
  // reads the queue's batches and lands their rows.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z",
      replay: { "page:start": { after: null, at: "2026-11-21T00:00:00Z", history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const queue: Record<number, any> = {};
  for (let n = 100; n < 140; n++) {
    queue[n] = pr(n, "2026-11-21T20:00:00Z", { state: "OPEN", mergedAt: null });
    issues.push({ repo: "o/a", number: n, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  }
  let queueReads = 0;
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }), queue });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (/p(1[0-3]\d): pullRequest\(number:/.test(body?.query ?? "")) queueReads++;
    return request(org, method, path, body, o);
  };
  setSystemTime(NOW);
  try {
    await syncVelocity(store, g.gh, "o", { now: NOW, deadline: NOW + BUDGET });
  } finally { setSystemTime(); }
  expect(queueReads).toBe(2); // both queue batches ran
  expect(tables.get("pr_stat")!.get("o/a/1")).toMatchObject({ state: "merged" }); // the due replay landed
});

it("velocity: a stale place with an unread item still reopens its empty PR baseline, so the other PRs are read", async () => {
  const { store, tables, scopes } = fake();
  // An older falsely completed baseline has no `pr_stat` rows but carries one unread item. Skipping the reopen because of that item would stamp
  // the place with WALK_REV, so clearing the item later never re-reads the rest of the window and its PRs stay missing for good.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z",
      unread: { 69: { at: new Date(NOW - 60_000).toISOString(), error: "FORBIDDEN", tries: 1 } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  tables.set("repo_commit", new Map([["o/a/c1", { repo: "o/a", sha: "c1" }]]));
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z"), pr(70, "2026-11-04T14:32:50Z")] }), queue: { 69: pr(69, "2026-11-02T12:19:17Z") } });
  await syncVelocity(store, g.gh, "o", { now: NOW });
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/69", "o/a/70"]); // the retried item and the window's other PRs
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true);
  expect(s.prs.replay).toBeUndefined();
  expect(s.prs.unread?.[69]).toBeUndefined();
  expect(s.walkRev).toBe(1); // stamped only after the full-window replay ran
});

it("velocity: a reopened replay whose page holds an unread node stays a replay, so a later update lands as news", async () => {
  const { store, tables, scopes } = fake();
  // The reopened baseline's page has a null node, so it is read again next pass. If the window were left `done:false` that pass would be read as
  // a first baseline walk, and a PR updated since the original baseline would be written as history rather than news.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  tables.set("repo_commit", new Map([["o/a/c1", { repo: "o/a", sha: "c1" }]]));
  const nullPage = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [null] }), walkErrors: [{ path: ["repository", "pullRequests", "nodes", 0], message: "FORBIDDEN" }] });
  await syncVelocity(store, nullPage.gh, "o", { now: NOW });
  const parked = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(parked.prs.done).toBe(true); // still a replay, not a first baseline walk
  expect(parked.prs.replay["page:start"]).toMatchObject({ after: null });

  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(70, "2026-11-21T23:00:00Z")] }) });
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 });
  expect(tables.get("pr_stat")!.get("o/a/70")).toMatchObject({ state: "merged", baseline: false }); // updated after `live`: news
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.replay).toBeUndefined();
});

it("velocity: a reopened replay whose saved cursor is rejected keeps its start replay, so the window is not lost", async () => {
  const { store, scopes } = fake();
  // The reopened baseline spans passes and GitHub rejects the cursor it parked. Moving the replay to `page:start` and then deleting that same key
  // (because it was the original key) would save the place done with no replay; the restarted read then failing leaves the window unread for good.
  const at = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", replay: { "page:start": { after: "p2", at, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({});
  const request = g.gh.request;
  let reads = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    reads++;
    if (reads === 1) throw new Error("INVALID_CURSOR_ARGUMENTS: cursor does not appear to be a valid cursor");
    throw new Error("GitHub GraphQL answered 504");
  };
  await syncVelocity(store, g.gh, "o", { now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true);
  // The rejected cursor was replayed from the window's start; that restart failing keeps the start replay for the next pass.
  expect(s.prs.replay["page:start"]).toMatchObject({ after: null });
});

it("velocity: a page with no pullRequests connection is recorded and retried, never read as the end of the baseline", async () => {
  const { store, tables, scopes } = fake();
  // wallet-playground's shape: the page answers the repository but not its PR connection (no error naming an item), so the old code read it
  // as `old` and marked the baseline done with zero pr_stat rows. It must instead be recorded as unread, keep the window open, and backfill
  // when the read recovers.
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }) });
  const request = g.gh.request;
  let refused = true;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    if (refused) return { data: { repository: { pullRequests: null } } };
    return request(org, method, path, body, o);
  };
  for (const at of [0, 900_000, 1_800_000]) await syncVelocity(store, g.gh, "o", { now: NOW + at });
  const gap = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs;
  expect(gap.done).toBe(true); // recorded, then walked past so the repo can baseline
  expect(Object.keys(gap.replay)).toEqual(["page:start"]); // and the unread page is kept to read again, never silently dropped
  expect(gap.unread?.["page:start"]).toBeUndefined(); // the try count moved to the replay entry
  expect(tables.get("pr_stat")).toBeUndefined(); // no PR row was invented
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ baselined: true, details_done: false }); // visibly incomplete

  refused = false;
  await syncVelocity(store, g.gh, "o", { now: NOW + 7 * 3_600_000 }); // the replay is due
  expect(tables.get("pr_stat")!.get("o/a/1")).toMatchObject({ state: "merged" }); // the PR landed on the replay
  const back = JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs;
  expect(back.replay).toBeUndefined();
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ baselined: true, details_done: true });
});

it("velocity: a commit page refused at the pass deadline saves the smaller size and stops instead of starting another read", async () => {
  const { store, scopes } = fake();
  // The heavy read can be refused just as the pass runs out of budget. Re-reading it smaller right away would give that read its own
  // attempt window and overrun into the next org's pass; the smaller size is kept and the next pass starts from it.
  setSystemTime(NOW);
  try {
    const g = github({});
    const request = g.gh.request;
    let reads = 0;
    g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
      if (!body?.query?.includes("history(")) return request(org, method, path, body, o);
      reads++;
      setSystemTime(NOW + 5_000); // this read was what the remaining budget went on
      throw new Error("GitHub GraphQL answered 504");
    };
    const pass: any = {};
    await syncVelocity(store, g.gh, "o", { now: NOW, deadline: NOW + 1_000, pass });
    expect(reads).toBe(1); // no 50- or 25-commit retry once the deadline has gone
    expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).commits.pageSize).toBe(50); // the next pass starts smaller
    expect(pass).toMatchObject({ finished: false });
  } finally {
    setSystemTime();
  }
});

it("velocity: a live PR read refused as too heavy is re-read smaller, and the repo keeps that size", async () => {
  const { store, tables, scopes } = fake();
  // A repo baselined before the split (no saved size). Its live read (issues not synced) is refused whole at the full page size: the live
  // window must shrink like the baseline walk does, or its new PRs would never land.
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" }, checked: "2026-11-21T10:00:00Z",
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(5, "2026-11-21T23:00:00Z")] }) });
  const request = g.gh.request;
  let heavy = 1;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (!body?.query?.includes("pullRequests(first:")) return request(org, method, path, body, o);
    if (heavy > 0 && body.query.includes("pullRequests(first:25")) { heavy--; throw new Error("GitHub GraphQL answered 504"); }
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { issuesSynced: false, now: NOW, pass });
  expect(tables.get("pr_stat")!.get("o/a/5")).toMatchObject({ state: "merged" }); // the live PR landed on the smaller read
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs.size).toBe(12); // and the repo keeps it for later passes
  expect(pass).toMatchObject({ finished: true });
});

it("velocity: repos are read side by side up to the pool size, and every repo's place is saved", async () => {
  const { store, scopes } = fake();
  const base = github().gh;
  let open = 0;
  let most = 0;
  let released = false;
  let release = () => undefined as void;
  const barrier = new Promise<void>((go) => { release = () => { released = true; go(); }; });
  const gh = {
    ...base,
    request: async (org: string, m: string, path: string, body?: any, o?: any) => {
      if (path.startsWith("/orgs/o/repos")) return Array.from({ length: 12 }, (_, i) => ({ full_name: `o/r${i}`, archived: false, fork: false, pushed_at: "2026-11-21T10:00:00Z", default_branch: "main" }));
      if (!path.includes("/actions/runs")) return base.request(org, m, path, body, o);
      most = Math.max(most, ++open);
      if (open === 6) release(); // the first six requests are held open until all six are in flight: a smaller pool would never get here
      await (open <= 6 && !released ? barrier : Promise.resolve());
      open--;
      return { workflow_runs: [] };
    },
  };
  await syncVelocity(store, gh as any, "o", { coverage: [], now: NOW });
  expect(most).toBe(6);
  for (let i = 0; i < 12; i++) expect(JSON.parse(scopes.get(`velocity:o/r${i}`)!.cursor!).runs.through).toBeTruthy();
});

it("velocity: a baseline PR retried early and refused again keeps its first unread time, so a change since it stays news", async () => {
  const { store, tables, scopes, issues } = fake();
  // A baselined repo recorded PR 69 unread at T1; the PR changed at T2; the early owed retry at T3 answers a null node. The issue queue then
  // reads the PR whole in the same pass. The retry must not move the classification boundary to T3: the T2 change has to land as news.
  const t1 = new Date(NOW - 10 * 60_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z",
      unread: { 69: { at: t1, error: "Resource not accessible by integration", tries: 1, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  issues.push({ repo: "o/a", number: 69, kind: "pr", source_updated_at: new Date(NOW - 5 * 60_000).toISOString() });
  const g = github({ walk: () => { throw new Error("a finished repo's window is not walked"); }, queue: { 69: pr(69, new Date(NOW - 5 * 60_000).toISOString()) }, queueErrors: [] });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    // The owed retry's own query answers a null node for the item it asked for.
    if (/p0: pullRequest\(number:69\)/.test(body?.query ?? "")) return { data: { repository: { p0: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "p0"], message: "Resource not accessible by integration" }] };
    return request(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  // The queue's read is news, not baseline: the PR moved after its first failed read, not after the retry's attempt.
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: false });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.unread?.[69]).toBeUndefined(); // read whole by the queue
});

it("velocity: a PR whose own read the early walk is refused leaves the pass finished, recorded for a later pass", async () => {
  const { store, scopes } = fake();
  // The queue's own single-item refusal never failed a pass: the item is recorded and the pass finishes, so monitoring still sees current
  // coverage. The owed walk now runs first, so its retry must behave the same instead of cutting every pass the refusal persists.
  const t1 = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    // The empty proof carries the verdict this walk recorded with it: an unrecorded one is reopened (see the unproven-empty test), which would
    // make this about the reopen rather than the retry.
    rev: 3, walkRev: 1, reads: { prs: "empty: the window was read whole with a real connection, no PRs in it" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z",
      unread: { 300: { at: t1, error: "Resource not accessible by integration", tries: 4, history: false } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z" }, releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => { throw new Error("a finished repo's window is not walked"); } });
  const request = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (/p0: pullRequest\(number:300\)/.test(body?.query ?? "")) throw Object.assign(new Error("GitHub GraphQL answered 502"), { status: 502 });
    return request(org, method, path, body, o);
  };
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  expect(pass).toMatchObject({ finished: true }); // one still-refused item does not fail the pass
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.unread["300"]).toMatchObject({ at: t1, tries: 5 }); // still due, its own wait kept
});

it("velocity: a clean PR page with a next page is saved in progress, not refused as a page kept for replay", async () => {
  const { store, scopes } = fake();
  // Page 1 reads clean and names a next page, so the walk saves its cursor there. The GitHub rate reserve then stops the page-2 request while
  // the pass's wall clock is still running. GitHub refused no page and no page was parked for replay, so the saved verdict is "in progress":
  // "refused ... a page is kept for its replay" would claim a replay that does not exist and hide that page 1 read clean.
  const g = github({
    walk: (after) => after === null
      ? { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [pr(1, "2026-11-21T09:00:00Z")] }
      : { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-20T09:00:00Z")] },
    limitOn: (q) => !!q && q.includes("pullRequests(first:") && /after:"p2"/.test(q),
  });
  setSystemTime(NOW);
  try {
    await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline: NOW + BUDGET });
  } finally { setSystemTime(); }
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.after).toBe("p2"); // page 1's cursor is where the next pass resumes
  expect(s.prs.replay).toBeUndefined(); // nothing was refused, so no page is parked
  expect(s.reads.prs).toContain("in progress");
  expect(s.reads.prs).not.toContain("refused");
});




it("velocity: an overlap read that leaves a refused start-page hole open does not claim the commit window empty", async () => {
  const { store, scopes } = fake();
  // GitHub refused the commit window's start page; a push's overlap read now returns no commits while the hole is still recorded. That read
  // covered only the overlap, not the window's start, so it must not replace the refusal with an "empty, read whole" claim.
  const through = new Date(NOW - 365 * 86_400_000).toISOString();
  const t1 = new Date(NOW - 60_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, reads: { commits: "refused: Resource not accessible by integration" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { through, pushed: "2026-11-21T10:00:00Z", began: t1, holeSince: through, unread: { "page:start": { at: t1, error: "Resource not accessible by integration", tries: 4 } } },
    releases: { through: "2025-11-21T09:00:00Z" }, deployments: { through: "2025-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ pushed: "2026-11-21T23:00:00Z" });
  const base = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [] } } } } } };
    return base(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.empty).toBeUndefined(); // the window was not read whole
  expect(s.commits.unread["page:start"]).toBeDefined(); // the hole is still recorded for its own replay
  expect(s.reads.commits).not.toContain("empty");
});

it("velocity: a targeted commit reopen still refused stops after MAX_REOPENS instead of being retried every six hours", async () => {
  const { store, scopes } = fake();
  // bor-ghsa's shape taken one step further: a completed window with no rows whose three targeted reopens are all spent (`commitReset` counted
  // them when it queued each hole) and whose history query GitHub keeps refusing. The refusal must not queue a fourth: the window is left
  // through with the refusal in the verdict, not as a start-page hole retried every six hours forever.
  const through = new Date(NOW - 365 * 86_400_000).toISOString();
  const spent = new Date(NOW - 24 * 3_600_000).toISOString();
  const t0 = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { through, pushed: "2026-11-21T10:00:00Z", began: through, reopens: 3, auditAt: spent,
      holeSince: through, unread: { "page:start": { at: t0, error: "Resource not accessible by integration", tries: 3 } } },
    releases: { through: "2025-11-21T09:00:00Z" }, deployments: { through: "2025-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  // The window's commit rows are absent (the silent-done shape), so nothing has been read for it yet.
  const g = github({});
  const base = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) throw Object.assign(new Error("GitHub GraphQL answered 502"), { status: 502 });
    return base(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + 7 * 3_600_000 });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.reopens).toBe(3); // never past the bounded limit
  expect(s.commits.auditAt).toBe(spent);
  expect(s.commits.unread?.["page:start"]).toBeUndefined(); // not a hole retried every six hours
  expect(s.reads.commits).toContain("refused"); // the refusal is still recorded, never silently skipped
});

it("velocity: a repo that owes only its commits still gets its PR baseline read when the pass has budget left", async () => {
  const { store, tables, scopes } = fake();
  // A repo whose first commit walk ran out of time before its PR baseline: next pass its commit cursor puts it on the owed list, but no PR
  // read is owed. It must still reach its PR baseline (switching to that repo's own PR window), so a finished pass never leaves it unread.
  const since = new Date(NOW - 365 * 86_400_000).toISOString();
  scopes.set("velocity:o/a", { baselined: false, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z" },
    commits: { since, pushed: "2026-11-21T10:00:00Z", began: "2026-11-21T00:00:00Z", after: "c1", top: "2026-11-20T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(7, "2026-11-21T09:00:00Z")] }) });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  expect(tables.get("pr_stat")!.get("o/a/7")).toMatchObject({ state: "merged" }); // the PR baseline ran on the pass that owed only commits
  expect(pass).toMatchObject({ finished: true });
});

it("velocity: a targeted commit reopen counts each read it spends, so a window refused every time stops after MAX_REOPENS", async () => {
  const { store, scopes } = fake();
  // bor-ghsa's shape one reopen in: a `done` window with no rows whose first targeted reopen is recorded (`reopens: 1`) and whose start page
  // GitHub keeps refusing. Each reopen read must count, so the window is left through after MAX_REOPENS instead of being re-read every six
  // hours forever; the refusal stays in the verdict rather than being silently skipped.
  const through = new Date(NOW - 365 * 86_400_000).toISOString();
  const spent = new Date(NOW - 24 * 3_600_000).toISOString();
  const t0 = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { through, pushed: "2026-11-21T10:00:00Z", began: through, reopens: 1, auditAt: spent,
      holeSince: through, unread: { "page:start": { at: t0, error: "Resource not accessible by integration", tries: 3 } } },
    releases: { through: "2025-11-21T09:00:00Z" }, deployments: { through: "2025-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({});
  const base = g.gh.request;
  let reads = 0;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) { reads++; throw Object.assign(new Error("GitHub GraphQL answered 502"), { status: 502 }); }
    return base(org, method, path, body, o);
  };
  for (const at of [0, 7 * 3_600_000, 14 * 3_600_000, 21 * 3_600_000]) await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + at });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.reopens).toBe(3); // each reopen read counted; never past the bounded limit
  expect(s.commits.unread?.["page:start"]).toBeUndefined(); // not a hole retried every six hours
  expect(s.reads.commits).toContain("refused"); // the refusal is recorded, never silently skipped
  // Once spent, the window is not read again: a later pass adds no history read.
  const before = reads;
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + 28 * 3_600_000 });
  expect(reads).toBe(before);
});

it("velocity: an overlap read after a bounded exit does not claim the refused window empty", async () => {
  const { store, scopes } = fake();
  // The bounded exit leaves the window through with no start-page hole (so it is not retried). A later push triggers an overlap read from
  // `through`, which covers only the overlap: with the exit's refusal dropped, that read wrote "empty, read whole" for a window whose start
  // page was never read. The refusal must survive the exit and the overlap read must say so.
  const through = new Date(NOW - 365 * 86_400_000).toISOString();
  const spent = new Date(NOW - 24 * 3_600_000).toISOString();
  const t0 = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T00:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { through, pushed: "2026-11-21T10:00:00Z", began: through, reopens: 3, auditAt: spent,
      holeSince: through, unread: { "page:start": { at: t0, error: "Resource not accessible by integration", tries: 3 } } },
    releases: { through: "2025-11-21T09:00:00Z" }, deployments: { through: "2025-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  // First pass: the spent reopen is left through, the refusal recorded on the place.
  const refusing = github({});
  const refuseBase = refusing.gh.request;
  refusing.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) throw Object.assign(new Error("GitHub GraphQL answered 502"), { status: 502 });
    return refuseBase(org, method, path, body, o);
  };
  await syncVelocity(store, refusing.gh, "o", { coverage: ["o/a"], now: NOW });
  let s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.unread?.["page:start"]).toBeUndefined(); // bounded: no hole left to retry
  expect(s.commits.startRefused).toBeTruthy(); // the refusal is kept on the place
  // Next pass: a push makes the window due, and the overlap read comes back with no commits.
  const g = github({ pushed: "2026-11-22T11:00:00Z" });
  const base = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("history(")) return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [] } } } } } };
    return base(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + 3_600_000 });
  s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.commits.empty).toBeUndefined(); // the window was never read from its start
  expect(s.reads.commits).not.toContain("empty");
  expect(s.reads.commits).toContain("refused");
});

it("velocity: a PR baseline with an empty proof but no recorded verdict is reopened, not trusted", async () => {
  const { store, tables, scopes } = fake();
  // wallet-playground's live shape: the pre-verdict walk stamped `prs.done` AND `empty` off a page GitHub answered with no pullRequests
  // connection, so 0 rows sit behind it and `prs_read` was never written. A place like this was skipped by `prReset` (which trusted `empty`)
  // on every pass while its neighbour bpn-api was rewritten each time. It must be reopened, and the replay's own read must land its PRs.
  const spent = new Date(NOW - 30 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z"), pr(70, "2026-11-04T14:32:50Z")] }) });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: true }); // the replay read the window for real
  expect(tables.get("pr_stat")!.get("o/a/70")).toMatchObject({ state: "merged", baseline: true });
  expect(s.reads.prs).toContain("rows"); // this read recorded its own verdict
  expect(s.prs.empty).toBeUndefined(); // and the unproven proof is gone
  expect(s.prs.reopens).toBe(1); // counted, so the reopen stays bounded
  expect(pass).toMatchObject({ finished: true });
});

it("velocity: a PR baseline whose own empty-read replay lands nothing keeps the empty verdict and is not reopened again", async () => {
  const { store, scopes } = fake();
  // The other half of the same guard: once a reopened read covers the window from its start and records "empty", the proof is real, so the place
  // is never reopened again. This is what keeps a genuinely empty repo from being re-read on every 12h tick forever.
  const spent = new Date(NOW - 30 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", empty: "2026-11-21T08:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  let reads = 0;
  const base = g.gh.request;
  g.gh.request = async (org: string, method: string, path: string, body: any, o: any) => {
    if (body?.query?.includes("pullRequests(first:")) reads++;
    return base(org, method, path, body, o);
  };
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  let s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.reads.prs).toContain("empty");
  expect(s.prs.empty).toBeTruthy(); // this read proved it
  expect(s.prs.reopens).toBe(1);
  // A day and a half of 12h ticks later it is still not reopened: the recorded proof stands.
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + 36 * 3_600_000 });
  s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.reopens).toBe(1);
  expect(s.prs.empty).toBeTruthy();
});

it("velocity: a refused verdict on a false-empty PR baseline is not proof, so the window is still reopened", async () => {
  const { store, tables, scopes } = fake();
  // wallet-playground's shape after a retry: the false `empty` is still there, and the last thing recorded was a `refused:` verdict from one
  // unread PR's retry — which never read the window. A refusal is not proof of an empty window, so the reopen must still queue and its read
  // must land the missing PRs.
  const spent = new Date(NOW - 30 * 3_600_000).toISOString();
  const t1 = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, reads: { prs: "refused: GitHub GraphQL answered 502" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", empty: "2026-11-21T08:00:00Z",
      unread: { 300: { at: t1, error: "GitHub GraphQL answered 502", tries: 4, history: false } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] }), queue: { 300: pr(300, "2026-11-21T09:00:00Z") } });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: true }); // the window was read for real
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.reopens).toBe(1);
  expect(s.reads.prs).toContain("rows");
});

it("velocity: a PR reopen exhausted by queued replays that were never read is reset, so the window is read again", async () => {
  const { store, tables, scopes } = fake();
  // wallet-playground on the deployed code: the counter was incremented where the reopen was queued, and the pass budget ended before the walk's
  // PR section on each of those passes, so `reopens` reached MAX_REOPENS with no read of the window behind any of them. `prs_read` is still null
  // and there are 0 pr_stat rows. The place must not be left spent: the window is read now, and its PRs land.
  const old = new Date(NOW - 30 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", reopens: 3, auditAt: old },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z"), pr(70, "2026-11-04T14:32:50Z")] }) });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: true });
  expect(tables.get("pr_stat")!.get("o/a/70")).toMatchObject({ state: "merged", baseline: true });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.reads.prs).toContain("rows"); // the read recorded its own verdict
  expect(s.prs.reopens).toBe(1); // and only this read spent one
  expect(pass).toMatchObject({ finished: true });
});

it("velocity: a PR reopen queued on a pass that ends before the walk is not counted, so the next pass reads it", async () => {
  const { store, tables, scopes } = fake();
  // The other half of the accounting: a reopen queued but never read must cost nothing. The first pass spends its whole budget in section 0, so
  // the walk never runs; the place is saved with the reopen still owed and `reopens` unchanged. The next pass reads it and counts exactly one.
  const old = new Date(NOW - 30 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] }) });
  // The pass's budget is already gone when the walk starts, so its first page is never requested: the reopen is saved unspent.
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, deadline: NOW - 1 });
  let s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.reopens ?? 0).toBe(0); // nothing was spent on a read that never happened
  expect(s.prs.replay?.["page:start"]?.reopen).toBe(true); // the reopen is still owed
  // The next pass has budget and reads it.
  const g2 = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] }) });
  await syncVelocity(store, g2.gh, "o", { coverage: ["o/a"], now: NOW + 3_600_000 });
  s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: true });
  expect(s.prs.reopens).toBe(1);
});

it("velocity: a PR reopen still landing nothing after MAX_REOPENS reads is left with its verdict, not queued forever", async () => {
  const { store, scopes } = fake();
  // The bound still holds: three reads that each covered the window and landed nothing, with the proof gone, leave the place with the refusal and
  // no replay entry. The fourth pass does not read it again.
  const old = new Date(NOW - 30 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", reopens: 3, auditAt: old,
      replay: { "page:start": { after: null, at: old, history: true, reopen: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  let reads = 0;
  const base = g.gh.request;
  g.gh.request = async (o2: string, m: string, path: string, body: any, o: any) => { if (body?.query?.includes("pullRequests(first:")) reads++; return base(o2, m, path, body, o); };
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(reads).toBe(0); // the spent counter is not a free read
  expect(s.prs.replay).toBeUndefined();
  expect(s.prs.reopens).toBe(3);
  expect(s.reads.prs).toContain("refused"); // the gap stays visible
});

it("velocity: a queued PR replay with no verdict behind it is read now, not left waiting out its own timer", async () => {
  const { store, tables, scopes } = fake();
  // The third shape the frozen row showed: a `page:start` replay queued an hour ago for a window that was never read (`prs_read` null, no rows).
  // `prReset` skipped a place with a replay entry and the walk returned early on `done && !due.length`, so neither branch ran and three passes
  // changed nothing. A replay nothing behind it validates is not a kept page: the read it stands for is owed now.
  const recent = new Date(NOW - 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z",
      replay: { "page:start": { after: null, at: recent, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] }) });
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ state: "merged", baseline: true });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.reads.prs).toContain("rows");
  expect(s.prs.replay).toBeUndefined();
});

it("velocity: a queued replay that a failed read kept stays waiting instead of being read early", async () => {
  const { store, scopes } = fake();
  // The guard's other side: a page a refused read recorded keeps its own wait (a newer page read in between is the point of the wait). This place
  // has a `refused:` verdict, so its entry is a kept page, not an unspent reopen, and the pass must not read it hours early.
  const recent = new Date(NOW - 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2, reads: { prs: "refused: the window is not whole; a page is kept for its replay" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", reopens: 3,
      replay: { "page:abc": { after: "abc", at: recent, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] }) });
  let reads = 0;
  const base = g.gh.request;
  g.gh.request = async (o2: string, m: string, path: string, body: any, o: any) => { if (body?.query?.includes("pullRequests(first:")) reads++; return base(o2, m, path, body, o); };
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(reads).toBe(0);
  expect(s.prs.replay?.["page:abc"]).toBeTruthy();
  expect(s.prs.reopens).toBe(3);
});

it("velocity: a PR reopen whose read recorded unread items still waits out its interval before another", async () => {
  const { store, scopes } = fake();
  // A reopened window whose rows GitHub refuses records the PRs as unread but keeps no page replay. That is a read that happened, so the next
  // reopen must wait REOPEN_EVERY like any other: no queue at all must not mean "due now", or three passes of one transient failure spend the bound.
  const spent = new Date(NOW - 3_600_000).toISOString(); // an hour ago, not twelve
  const t1 = new Date(NOW - 6 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2, reads: { prs: "refused: the page carried PRs its read couldn't write; kept for a retry" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z", reopens: 1, auditAt: spent,
      unread: { 69: { at: t1, error: "GitHub answered with errors", tries: 3, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }) });
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.reopens).toBe(1); // the hour-old reopen is not followed by another yet
  expect(s.prs.replay?.["page:start"]?.reopen ?? false).toBe(false);
  // Twelve hours on, the spacing has passed and the next reopen queues.
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW + 12 * 3_600_000 });
  const after = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(after.prs.reopens).toBe(2);
});

it("velocity: a targeted reopen a rate limit stops before its page is read stays owed, baseline intact", async () => {
  const { store, tables, scopes } = fake();
  // The reopen must not be spent (nor the place left as a first baseline) when the pass is refused before the page reads: the counter still
  // counts, `done` stays true, and the queued replay is still marked a reopen for the next pass to read as the replay it is.
  const old = new Date(NOW - 30 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2,
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z" },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({ limitOn: (q: string) => q.includes("pullRequests(first:"),
    walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(69, "2026-11-02T12:19:17Z")] }) });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.reopens ?? 0).toBe(0); // no page read, so nothing spent
  expect(s.prs.done).toBe(true); // the baseline is still complete, not a first walk part-way
  expect(s.prs.replay?.["page:start"]?.reopen).toBe(true); // still owed
  expect(tables.get("pr_stat")?.get("o/a/69")).toBeUndefined();
  expect(pass).toMatchObject({ finished: false }); // a rate limit leaves the pass unfinished
});

it("velocity: a replay whose later page is rate-limited resumes at that page, not from its start", async () => {
  const { store, tables, scopes } = fake();
  // A queued page replay reads its first page, then the rate limit stops page 2. The replay is still owed, and its saved place must be the
  // page 2 cursor this read reached: left at the start, every further limit would reread page 1 and never reach the rest of the window.
  const due = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2, reads: { prs: "refused: the window is not whole; a page is kept for its replay" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z",
      replay: { "page:start": { after: null, at: due, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const g = github({
    walk: (after) => after === null
      ? { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [pr(1, "2026-11-20T09:00:00Z")] }
      : { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-19T09:00:00Z")] },
    limitOn: (q) => q.includes("pullRequests(first:") && /after:"p2"/.test(q),
  });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  let s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.replay?.["page:start"]).toMatchObject({ after: "p2" }); // the page this read reached
  expect(s.prs.done).toBe(true); // still the replay, never a fresh baseline

  // The next pass resumes at page 2 and lands its PR, instead of rereading page 1 forever.
  const next = github({ walk: (after) => (expect(after).toBe("p2"), { pageInfo: { hasNextPage: false }, nodes: [pr(2, "2026-11-19T09:00:00Z")] }) });
  await syncVelocity(store, next.gh, "o", { coverage: ["o/a"], now: NOW + 900_000 });
  expect(tables.get("pr_stat")!.get("o/a/2")).toMatchObject({ baseline: true });
  s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.replay).toBeUndefined(); // read through
});

it("velocity: a replay interrupted on one PR's detail pages stays a replay, so a PR updated since lands as news", async () => {
  const { store, tables, scopes } = fake();
  // The page answers, then GitHub rate-limits one PR's paginated reviews. The walk must stay a replay (done), not fall back to a first
  // baseline: the next pass then writes a PR updated after the baseline as news, where a first walk would bury it as history.
  const due = new Date(NOW - 7 * 3_600_000).toISOString();
  scopes.set("velocity:o/a", { baselined: true, cursor: JSON.stringify({
    rev: 3, walkRev: 1, prsReopenRev: 2, reads: { prs: "refused: the window is not whole; a page is kept for its replay" },
    prs: { from: "2025-11-22T00:00:00Z", began: "2025-11-22T00:00:00Z", done: true, live: "2026-11-21T08:00:00Z",
      replay: { "page:start": { after: null, at: due, history: true } } },
    commits: { through: "2026-11-21T09:30:00Z", pushed: "2026-11-21T10:00:00Z", began: "2025-11-22T00:00:00Z" },
    releases: { through: "2026-11-21T09:00:00Z" }, deployments: { through: "2026-11-21T09:10:00Z" },
    x: { from: "2025-11-22T00:00:00Z", done: true },
  }) });
  const paged = (updatedAt: string) => pr(69, updatedAt, { reviews: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [] } });
  const g = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [paged("2026-11-22T06:00:00Z")] }),
    limitOn: (q) => q.includes("reviews(first:100, after:") });
  const pass: any = {};
  await syncVelocity(store, g.gh, "o", { coverage: ["o/a"], now: NOW, pass });
  const s = JSON.parse(scopes.get("velocity:o/a")!.cursor!);
  expect(s.prs.done).toBe(true); // still a replay, not a first baseline part-way
  expect(s.prs.replay).toBeDefined(); // and the page is still owed
  expect(pass).toMatchObject({ finished: false });

  // The next pass replays the page and writes #69 — updated after the baseline — as news.
  const next = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [paged("2026-11-22T06:00:00Z")] }) });
  await syncVelocity(store, next.gh, "o", { coverage: ["o/a"], now: NOW + 900_000 });
  expect(tables.get("pr_stat")!.get("o/a/69")).toMatchObject({ baseline: false });
});
