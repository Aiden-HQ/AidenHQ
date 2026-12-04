import { expect, it } from "bun:test";
import { syncVelocity } from "../src/velocity.js";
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
        return { rows: [] };
      },
    },
  };
  return { store: store as unknown as SourceStore, tables, scopes, issues };
}

const pr = (number: number, updatedAt: string, extra: Record<string, any> = {}) => ({
  number, url: `https://github.com/o/a/pull/${number}`, title: `PR ${number}`, state: "MERGED", isDraft: false, createdAt: "2026-11-20T09:00:00Z", updatedAt, mergedAt: "2026-11-21T09:00:00Z", closedAt: "2026-11-21T09:00:00Z",
  additions: 10, deletions: 2, changedFiles: 3, headRefOid: `head${number}`, baseRefName: "main", mergeCommit: { oid: `merge${number}` }, author: { login: "ann", __typename: "User", databaseId: 1 }, mergedBy: { login: "bob" },
  labels: { nodes: [{ name: "port" }] }, fc: { totalCount: 2, nodes: [{ commit: { authoredDate: "2026-11-19T10:00:00Z", committedDate: "2026-11-19T10:05:00Z" } }] },
  hc: { nodes: [{ commit: { oid: `head${number}`, statusCheckRollup: { contexts: { nodes: [
    { __typename: "CheckRun", databaseId: 77, name: "build", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-11-20T09:10:00Z", completedAt: "2026-11-20T09:20:00Z", checkSuite: { app: { name: "GitHub Actions" } } },
    { __typename: "StatusContext", context: "ci/other", state: "PENDING", createdAt: "2026-11-20T09:11:00Z" }] } } } }] },
  reviews: { nodes: [{ databaseId: 500 + number, state: "APPROVED", submittedAt: "2026-11-20T12:00:00Z", author: { login: "bob", __typename: "User", databaseId: 2 }, commit: { oid: `head${number}` } }, { databaseId: null, state: "PENDING", submittedAt: null }] },
  timelineItems: { nodes: [{ __typename: "ReviewRequestedEvent", id: `RR${number}`, createdAt: "2026-11-20T09:30:00Z", actor: { login: "ann" }, requestedReviewer: { __typename: "User", login: "bob" } },
    { __typename: "MergedEvent", id: `M${number}`, createdAt: "2026-11-21T09:00:00Z", actor: { login: "bob" } }] },
  ...extra,
});
const commitNode = (oid: string, committedDate: string, message: string) => ({ oid, message, messageHeadline: message.split("\n")[0], authoredDate: committedDate, committedDate, author: { email: oid === "c1" ? "ann@example.com" : "1+bob@users.noreply.github.com", user: { login: "ann" } }, associatedPullRequests: { nodes: oid === "c1" ? [{ number: 1 }] : [] } });

function github(o: { walk?: (after: string | null) => any; queue?: Record<number, any>; limitOn?: (q: string) => boolean } = {}) {
  const queries: string[] = [];
  const repos = [
    { full_name: "o/a", archived: false, fork: false, pushed_at: "2026-11-21T10:00:00Z", default_branch: "main" },
    { full_name: "o/old", archived: true, fork: false, pushed_at: "2026-01-01T00:00:00Z", default_branch: "main" },
    { full_name: "o/fork", archived: false, fork: true, pushed_at: "2026-11-21T10:00:00Z", default_branch: "main" },
  ];
  const gh = {
    account: async () => ({ user: false, projects: true }),
    request: async (_org: string, _m: string, path: string, body?: any) => {
      if (path.startsWith("/orgs/o/repos")) return repos;
      if (path.startsWith("/repos/")) return repos.find((r) => `/repos/${r.full_name}` === path);
      const q: string = body.query;
      queries.push(q);
      if (o.limitOn?.(q)) throw Object.assign(new Error("rate limited"), { need: { cause: "rate_limited", until: "x" } });
      if (q.includes("pullRequests(first:")) return { data: { repository: { pullRequests: o.walk?.(/after:"([^"]+)"/.exec(q)?.[1] ?? null) ?? { pageInfo: { hasNextPage: false }, nodes: [] } } } };
      if (q.includes("pullRequest(number:")) {
        const data: any = {};
        for (const [i, part] of q.split(/r\d+: repository/).slice(1).entries()) {
          data[`r${i}`] = Object.fromEntries([...part.matchAll(/p(\d+): pullRequest/g)].map((m) => [`p${m[1]}`, o.queue?.[Number(m[1])] ?? null]));
        }
        return { data, errors: [{ type: "FORBIDDEN", path: ["r9"] }] };
      }
      if (q.includes("history(")) return { data: { repository: { defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [commitNode("c1", "2026-11-21T09:30:00Z", 'Revert "x"\n\nThis reverts commit abc.'), commitNode("c2", "2026-11-21T08:00:00Z", "feat: y")] } } } } } };
      if (q.includes("releases(first")) {
        return { data: Object.fromEntries([...q.matchAll(/(r\d+): repository/g)].map((m) => [m[1], {
          releases: { pageInfo: { hasNextPage: false }, nodes: [{ databaseId: 9, tagName: "v1", name: "v1", isDraft: false, isPrerelease: false, createdAt: "2026-11-21T09:00:00Z", publishedAt: "2026-11-21T09:05:00Z", url: "u", tagCommit: { oid: "c1" } }] },
        }])) };
      }
      return { data: Object.fromEntries([...q.matchAll(/(r\d+): repository/g)].map((m) => [m[1], {
        deployments: { pageInfo: { hasNextPage: false }, nodes: [{ databaseId: 3, environment: "production", createdAt: "2026-11-21T09:10:00Z", commit: { oid: "c1" }, latestStatus: { state: "SUCCESS", createdAt: "2026-11-21T09:12:00Z" } }] },
      }])) };
    },
  };
  return { gh: gh as any, queries };
}

const NOW = Date.parse("2026-11-22T00:00:00Z");

it("velocity: a repo's first read lands 90 days as baseline rows, a replay writes nothing, and a changed PR is read live", async () => {
  const { store, tables, scopes, issues } = fake();
  const walk = () => ({ pageInfo: { hasNextPage: false }, nodes: [pr(1, "2026-11-21T09:00:00Z"), pr(2, "2026-06-01T00:00:00Z")] }); // #2 is older than 90 days: not part of the baseline
  const { gh, queries } = github({ walk, queue: { 7: pr(7, "2026-11-21T20:00:00Z", { state: "OPEN", mergedAt: null }) } });
  const pass: any = {};
  await syncVelocity(store, gh, "o", [], { now: NOW, pass });

  expect([...tables.get("pr_stat")!.keys()]).toEqual(["o/a/1"]);
  expect(tables.get("pr_stat")!.get("o/a/1")).toMatchObject({ state: "merged", additions: 10, changed_files: 3, commit_count: 2, first_commit_authored_at: "2026-11-19T10:00:00Z", head_sha: "head1", base_ref: "main", merged_by: "bob", labels: ["port"], baseline: true });
  expect(tables.get("pr_review")!.get("o/a/501")).toMatchObject({ reviewer: "bob", state: "approved", submitted_at: "2026-11-20T12:00:00Z" });
  expect(tables.get("pr_review")!.size).toBe(1); // the pending review isn't submitted
  expect([...tables.get("pr_event")!.values()].map((e) => e.kind)).toEqual(["review_requested", "merged"]);
  expect(tables.get("pr_event")!.get("o/a/RR1")).toMatchObject({ subject: "bob", actor: "ann" });
  expect(tables.get("ci_check")!.get("o/a/head1/run:77")).toMatchObject({ name: "build", conclusion: "success", started_at: "2026-11-20T09:10:00Z", completed_at: "2026-11-20T09:20:00Z", app: "GitHub Actions" });
  expect(tables.get("ci_check")!.get("o/a/head1/status:ci/other")).toMatchObject({ status: "pending", conclusion: "pending", completed_at: null });
  expect(tables.get("users")!.get("2")).toMatchObject({ handle: "bob" });
  expect(tables.get("repo_commit")!.get("o/a/c1")).toMatchObject({ author_login: "ann", author_email: "ann@example.com", pr_number: 1, is_revert: true, message_line: 'Revert "x"', baseline: true });
  expect(tables.get("repo_commit")!.get("o/a/c2")).toMatchObject({ author_email: null, is_revert: false }); // a noreply address is not an email
  expect(tables.get("gh_release")!.get("o/a/9")).toMatchObject({ tag: "v1", target_sha: "c1", published_at: "2026-11-21T09:05:00Z" });
  expect(tables.get("deployment")!.get("o/a/3")).toMatchObject({ environment: "production", sha: "c1", state: "success", state_at: "2026-11-21T09:12:00Z" });
  expect(tables.get("coverage_repo")!.get("o/a")).toMatchObject({ prs_done: true, baselined: true });
  expect([...tables.get("coverage_repo")!.keys()]).toEqual(["o/a"]); // the archived repo and the fork aren't covered
  expect(scopes.get("velocity:o/a")?.baselined).toBe(true);
  expect(pass).toEqual({ total: 1, fetched: 1, finished: true });

  // The same window again (repo pushed since, hour later): every write is a no-op.
  const rewritten = await syncVelocity(store, gh, "o", [], { now: NOW + 2 * 3_600_000 });
  expect(rewritten).toBe(0);
  expect(tables.get("repo_commit")!.size).toBe(2);

  // A PR the issue sync saw change: one batched read, written live (not baseline); read again it is a no-op.
  issues.push({ repo: "o/a", number: 7, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" }, { repo: "o/other", number: 1, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  queries.length = 0;
  await syncVelocity(store, gh, "o", [], { now: NOW + 3 * 3_600_000 });
  expect(queries.filter((q) => q.includes("pullRequest(number:")).length).toBe(1);
  expect(tables.get("pr_stat")!.get("o/a/7")).toMatchObject({ state: "open", baseline: false });
  queries.length = 0;
  expect(await syncVelocity(store, gh, "o", [], { now: NOW + 4 * 3_600_000 })).toBe(0);
  expect(queries.some((q) => q.includes("pullRequest(number:"))).toBe(false);
});

it("velocity: a malformed pull request is skipped and the rest land", async () => {
  const { store, tables, issues } = fake();
  const { gh } = github({ walk: () => ({ pageInfo: { hasNextPage: false }, nodes: [] }), queue: { 8: { number: 8 }, 9: pr(9, "2026-11-21T20:00:00Z") } });
  await syncVelocity(store, gh, "o", [], { now: NOW });
  issues.push({ repo: "o/a", number: 8, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" }, { repo: "o/a", number: 9, kind: "pr", source_updated_at: "2026-11-21T20:00:00Z" });
  const warnings: string[] = [];
  await syncVelocity(store, gh, "o", [], { now: NOW + 3_600_000, log: { info: () => undefined, warn: ((_f: object, m: string) => void warnings.push(m)) as any } });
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
  await syncVelocity(store, gh, "o", ["o/a"], { now: NOW, pass });
  expect([...tables.get("pr_stat")!.keys()]).toEqual(["o/a/1"]);
  expect(pass).toMatchObject({ total: 1, fetched: 0, finished: false });
  expect(JSON.parse(scopes.get("velocity:o/a")!.cursor!).prs).toMatchObject({ after: "cur1" });
  expect(scopes.get("velocity:o/a")!.baselined).toBe(false);

  limit = false;
  queries.length = 0;
  await syncVelocity(store, gh, "o", ["o/a"], { now: NOW + 900_000, pass });
  expect([...tables.get("pr_stat")!.keys()].sort()).toEqual(["o/a/1", "o/a/2"]);
  expect(queries.filter((q) => q.includes("pullRequests(first:")).length).toBe(1); // only the rest
  expect(pass).toMatchObject({ fetched: 1, finished: true });
  expect(scopes.get("velocity:o/a")!.baselined).toBe(true);
});
