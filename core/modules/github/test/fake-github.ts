import type { Cursor, FetchFrom, FetchResult, HttpRequest, HttpResponse, Json, Page } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import type { Config } from "../src/api.ts";
import { githubSource } from "../src/source.ts";

// A synthetic GitHub: REST routes (a path and its query, paging parameters apart) answered with a body and an ETag, honouring
// If-None-Match, and GraphQL documents answered by a function of their variables. Hand-built from GitHub's documented shapes.
const PAGING = new Set(["per_page", "page"]);
const keyOf = (u: URL) => `${u.pathname}${[...u.searchParams].filter(([k]) => !PAGING.has(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v], i) => `${i ? "&" : "?"}${k}=${v}`).join("")}`;

type Gql = (vars: Record<string, unknown>) => unknown;
export function fakeGithub() {
  const routes = new Map<string, unknown>();
  const graphql = new Map<string, Gql>();
  const log: string[] = [];
  const conditional: string[] = [];
  const queries: { document: string; vars: Record<string, unknown> }[] = [];
  const failures: ((req: HttpRequest) => HttpResponse | undefined)[] = [];
  const dynamic = new Map<string, (u: URL) => unknown>();
  const http = async (req: HttpRequest): Promise<HttpResponse> => {
    for (const f of failures) {
      const fail = f(req);
      if (fail) return fail;
    }
    const url = new URL(req.url);
    if (req.graphql) {
      const handler = graphql.get(req.graphql.document);
      if (!handler) throw new Error(`no graphql document ${req.graphql.document} served`);
      const vars = req.graphql.variables ?? {};
      queries.push({ document: req.graphql.document, vars });
      log.push(`POST graphql ${req.graphql.document}`);
      return { status: 200, headers: {}, body: JSON.stringify(handler(vars)) };
    }
    const key = keyOf(url);
    log.push(`GET ${key}`);
    const live = dynamic.get(url.pathname);
    if (!live && !routes.has(key)) throw new Error(`no route ${key}`);
    const body = JSON.stringify(live ? live(url) : routes.get(key));
    const etag = `W/"${createHash("sha1").update(body).digest("hex").slice(0, 10)}"`;
    const sent = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
    if (sent) conditional.push(key);
    if (sent === etag) return { status: 304, headers: { etag }, body: "" };
    return { status: 200, headers: { etag }, body };
  };
  return {
    http,
    log,
    conditional,
    queries,
    failures,
    set(path: string, body: unknown) {
      routes.set(keyOf(new URL(path, "https://api.github.com")), body);
    },
    // A path answered by a function of its URL (a search that filters by its own query), never conditional.
    serve(path: string, fn: (u: URL) => unknown) {
      dynamic.set(path, fn);
    },
    gql(document: string, handler: Gql) {
      graphql.set(document, handler);
    },
    // The routes a feed pass reads on a repo with nothing in it.
    quietRepo(repo: string, o: { pulls?: unknown[]; branchSha?: string } = {}) {
      const set = (p: string, b: unknown) => routes.set(keyOf(new URL(p, "https://api.github.com")), b);
      set(`/repos/${repo}/pulls?state=open`, o.pulls ?? []);
      set(`/repos/${repo}/issues?state=all&sort=created&direction=desc`, []);
      set(`/repos/${repo}/issues/events`, []);
      set(`/repos/${repo}/issues/comments?sort=created&direction=desc`, []);
      set(`/repos/${repo}/pulls/comments?sort=created&direction=desc`, []);
      set(`/repos/${repo}`, { full_name: repo, default_branch: "main" });
      set(`/repos/${repo}/branches/main`, { commit: { sha: o.branchSha ?? "a".repeat(40) } });
      set("/user", { login: "owner" });
    },
    // A pull request head's lists: check runs, statuses, reviews.
    head(repo: string, sha: string, n: number, o: { runs?: unknown[]; statuses?: unknown[]; reviews?: unknown[] } = {}) {
      routes.set(`/repos/${repo}/commits/${sha}/check-runs?filter=all`, { check_runs: o.runs ?? [] });
      routes.set(`/repos/${repo}/commits/${sha}/statuses`, o.statuses ?? []);
      routes.set(`/repos/${repo}/pulls/${n}/reviews`, o.reviews ?? []);
    },
  };
}
export type FakeGithub = ReturnType<typeof fakeGithub>;

export const config = (c: Partial<{ orgs: string[]; coverage: string[]; repos: string[]; queued: string[]; fleet: string; deployBranches: { repo: string; branch: string }[]; signature: string }> = {}): Config => ({
  signature: async () => c.signature,
  queued: async () => Object.fromEntries((c.queued ?? []).map((r) => [r.toLowerCase(), "k"])),
  deployBranches: async () => c.deployBranches ?? [],
  orgs: async () => c.orgs ?? [],
  coverage: async () => c.coverage ?? [],
  repos: async () => c.repos ?? [],
  watchedOrgs: async () => (c.fleet ? [c.fleet] : []),
});

// A pull request as the REST list gives it.
export const pr = (n: number, o: { repo?: string; head?: string; title?: string; draft?: boolean; user?: string; created?: string } = {}) => ({
  number: n, title: o.title ?? `PR ${n}`, body: "", draft: o.draft ?? false, user: { login: o.user ?? "dev" }, author_association: "MEMBER", created_at: o.created ?? "2026-12-01T00:00:00Z",
  html_url: `https://github.com/${o.repo ?? "o/r"}/pull/${n}`, head: { sha: o.head ?? "b".repeat(40), ref: `branch-${n}`, repo: { full_name: o.repo ?? "o/r" } }, base: { sha: "c".repeat(40), ref: "main" }, labels: [],
});

// What the host does between fetches of one scope: it keeps the module state and the cursor the page returned.
export function scopeDriver(source: ReturnType<typeof githubSource>, scope: string, mode: "live" | "history" = "live") {
  let state: Record<string, Json> = {};
  let cursor: Cursor | undefined;
  const walk = async (from: (c: Cursor) => FetchFrom): Promise<Page> => {
    const started = await source.start(scope, "now");
    if ("windowExpired" in started || "needsAuthorization" in started) throw new Error(`start answered ${JSON.stringify(started)}`);
    cursor ??= started;
    const res: FetchResult = await source.fetch(scope, from(cursor), mode, state);
    if (!("page" in res)) throw new Error(`fetch answered ${JSON.stringify(res)}`);
    const p = res.page;
    state = { ...state, ...p.state?.set };
    for (const k of p.state?.del ?? []) delete state[k];
    if (p.next) cursor = p.next;
    return p;
  };
  return {
    state: () => state,
    cursor: () => cursor,
    // One feed pass: the token cursor, as the host hands it back.
    async pass(): Promise<Page> {
      return walk((c) => (c.kind === "token" ? { token: c.token } : { since: c.high }));
    },
  };
}
