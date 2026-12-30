import { readOwn, z, type Cursor, type HostApi, type SourceImpl } from "@aidenhq/core-sdk";
import { sourceReader, validateDecl, type SourceCalls } from "../../../src/sources/index.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { world } from "../../../test/fixture.ts";
import { github as expected } from "../../../test/fixtures/expected-github.ts";
import { memVault } from "../../../test/fixtures/source-world.ts";
import { sourceSuite, type SourceSuite } from "../../../test/fixtures/source-suite.ts";
import { until } from "../../../test/until.ts";
import { authNeed, forbiddenNeed, orgLevelForbidden } from "../src/api.ts";
import { DECL } from "../src/decl.ts";
import { cadenceOf, githubSource } from "../src/source.ts";
import { config, fakeGithub, type FakeGithub } from "./fake-github.ts";
import { boardPart } from "../../../src/board/index.ts";

const MIN = 60_000;
const T = Date.parse("2026-12-01T12:00:00Z");
const HOST = ["baseline", "first_seen_at", "ingested_at", "seq", "tsv"];
const tape = (name: string) => JSON.parse(readFileSync(new URL(`./tapes/${name}`, import.meta.url), "utf8"));
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

type Opts = { bulk?: boolean; fed?: string[]; orgs?: string[]; coverage?: string[]; repos?: string[]; fleet?: string; page?: number; window?: number; searchPage?: number; searchPages?: number; origin?: string; activity?: () => Promise<{ repo: string; baselined: boolean; last_at: string | null }[]> };
async function setup(o: Opts = {}) {
  const gh = fakeGithub();
  const ref: { offsetMs: number } = { offsetMs: 0 };
  const now = () => Date.now() + ref.offsetMs;
  // The declared reads run on the source's own schema login, as `sources.read` runs them (bound once the world is up).
  const reads: { jobs?: (repo: string, ids: string[]) => Promise<{ run_id: string; jobs_attempt: number }[]>; activity?: () => Promise<{ repo: string; baselined: boolean; last_at: string | null }[]> } = {};
  const source = githubSource({ http: gh.http, now, config: { ...config({ orgs: o.orgs ?? [], coverage: o.coverage ?? [], repos: o.repos ?? [], ...(o.fleet ? { fleet: o.fleet } : {}) }), jobsRead: (repo, ids) => (reads.jobs ? reads.jobs(repo, ids) : Promise.resolve([])), activity: o.activity ?? (() => (reads.activity ? reads.activity() : Promise.resolve([]))) } }, { page: o.page ?? 25, window: o.window ?? 1000, searchPage: o.searchPage ?? 100, searchPages: o.searchPages ?? 10 });
  const calls: SourceCalls = {
    scopes: async (_s, account) => {
      const preserve: { scope: string; requiredBy?: string[] }[] = [];
      const scopes = await source.scopes(account, (scope, requiredBy) => {
        const entry = { scope, ...(requiredBy === undefined ? {} : { requiredBy: [...requiredBy] }) };
        if (!preserve.some((p) => p.scope === entry.scope && JSON.stringify(p.requiredBy) === JSON.stringify(entry.requiredBy))) preserve.push(entry);
      });
      return preserve.length ? { scopes, preserve } : scopes;
    },
    start: (_s, _a, scope, since) => source.start(scope, since),
    fetch: (_s, _a, scope, from, mode, state) => source.fetch(scope, from, mode, state),
    summonCheck: async () => "ok",
    webhook: async () => {
      throw new Error("github pushes nothing");
    },
    listen: async () => {
      throw new Error("github holds no connection");
    },
  };
  const needs = { bulk: o.bulk ?? true, fed: o.fed ?? [] };
  const vault = memVault();
  const w = await world({
    sources: { loaded: [{ module: "github", connection: "github", decl: source.decl }], calls, vault },
    sourceNeeds: { bulkIngest: async () => needs.bulk, enabled: async () => ({ features: [], appSources: [], fed: needs.fed }) },
    ...(o.origin ? { parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" }, origin: o.origin } } : {}),
  });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded')", [w.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected')", [w.ws]);
  });
  // The clock reads the fixtures' day, so what they hold is history or news as it was.
  w.clock.offsetMs = T - Date.now();
  ref.offsetMs = w.clock.offsetMs;
  const reader = sourceReader({ databaseUrl: w.db.url, store: w.db.store, vault });
  reads.jobs = async (repo, ids) => {
    const r = await reader.read(w.ws, { module: "github" }, validateDecl(source.decl), "jobs_read", [repo, ids], 30_000);
    if ("refused" in r) throw new Error(r.refused);
    // As the worker receives the rows (over the wire, uncoerced), so the assertion holds the types source-op.ts parses.
    return JSON.parse(JSON.stringify(r.rows)) as { run_id: string; jobs_attempt: number }[];
  };
  reads.activity = async () => {
    const r = await reader.read(w.ws, { module: "github" }, validateDecl(source.decl), "activity", [], 30_000);
    if ("refused" in r) throw new Error(r.refused);
    return z.array(z.object({ repo: z.string(), baselined: z.boolean(), last_at: z.string().nullable() })).parse(JSON.parse(JSON.stringify(r.rows)));
  };
  const api = w.core.sources;
  if (!api) throw new Error("the sources runner is not wired");
  const scope = async (name: string) => (await w.q("select * from core.source_scopes where scope = $1", [name]))[0];
  const idle = (name: string) =>
    until(`scope ${name} is idle`, async () => {
      const s = await scope(name);
      return s && s.live_run === null && s.state === "live" && s.covered_to !== null && s;
    });
  const nextPass = async (name: string) => {
    const before = Number((await scope(name)).runs);
    w.clock.offsetMs += 20 * MIN;
    ref.offsetMs = w.clock.offsetMs;
    await api.due();
    await until(`another pass of ${name}`, async () => {
      const s = await scope(name);
      return Number(s.runs) > before && s.live_run === null;
    });
  };
  // The tables as the golden files hold them: vendor columns only, rows sorted by key.
  const dump = async (names: string[]) => {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const t of source.decl.tables.filter((x) => names.includes(x.name))) {
      out[t.name] = (await w.q(`select to_jsonb(t) - $1::text[] - 'workspace_id' as r from src_github.${t.name} t where workspace_id = $2`, [HOST, w.ws])).map((r) => r.r);
    }
    return out;
  };
  return { w, gh, source, api, scope, idle, nextPass, dump, ref, needs, reads, close: () => reader.close(), // The scope's first pass is due the moment the account connects: ring for it, not wait for the scheduler's next look, and let it end before a test moves the clock.
    connect: async () => {
      const r = await api.connect(w.ws, "github", "acct");
      await api.due();
      await until("the first pass of every scope ends", async () => (await w.q("select 1 from core.source_scopes where workspace_id = $1 and live_run is not null", [w.ws])).length === 0 && true);
      return r;
    } };
}
type S = Awaited<ReturnType<typeof setup>>;
async function run(o: Opts, fn: (s: S) => Promise<void>) {
  const s = await setup(o);
  try {
    await fn(s);
  } finally {
    await s.close();
    await s.w.close();
  }
}

// ---- the synthetic org and repo the scenario is made from

// What search answers: the items inside the query's `updated:` window, oldest change first, a page at a time.
const windowOf = (q: string) => {
  const m = /updated:(?:>=(\S+)|(\S+?)\.\.(\S+))/.exec(q);
  return { from: m?.[1] ?? m?.[2] ?? "", to: m?.[3] ?? "9999" };
};
function serveOrg(s: { gh: FakeGithub }, input: ReturnType<typeof tape>) {
  s.gh.set("/users/o", { type: input.account.type });
  s.gh.set("/orgs/o/repos?type=all", []);
  s.gh.serve("/search/issues", (u) => {
    const { from, to } = windowOf(u.searchParams.get("q") ?? "");
    const page = Number(u.searchParams.get("page") ?? 1);
    const size = Number(u.searchParams.get("per_page") ?? 100);
    const items = input.search.filter((i: { updated_at: string }) => i.updated_at >= from && i.updated_at <= to).sort((a: { updated_at: string }, b: { updated_at: string }) => a.updated_at.localeCompare(b.updated_at));
    return { total_count: items.length, items: items.slice((page - 1) * size, page * size) };
  });
  s.gh.gql("boards", () => ({ data: { organization: { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: input.boards } } } }));
  s.gh.gql("board_items", (v) => ({ data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: input.items[String(v["number"])] ?? [] } } } } }));
}
// A connection's page of a list, `first` at a time from the offset its cursor names.
function connection(list: unknown[], v: Record<string, unknown>) {
  const off = Number(v["after"] ?? 0);
  const end = Math.min(list.length, off + Number(v["first"]));
  return { pageInfo: { hasNextPage: end < list.length, endCursor: String(end) }, nodes: list.slice(off, end) };
}
function servePrs(s: { gh: FakeGithub }, nodes: () => Record<string, unknown>[], dead?: (v: Record<string, unknown>) => boolean) {
  const parts = tape("velocity.input.json");
  const newestFirst = (xs: Record<string, unknown>[], key: string) => [...xs].sort((a, b) => String(b[key]).localeCompare(String(a[key])));
  s.gh.gql("commits", (v) => {
    const list = newestFirst(parts.commits, "committedDate").filter((c) => String(c.committedDate) >= String(v["since"]) && String(c.committedDate) <= String(v["until"] ?? "9999"));
    return { data: { repository: { defaultBranchRef: { target: { history: connection(list, v) } } } } };
  });
  s.gh.gql("releases", (v) => ({ data: { repository: { releases: connection(newestFirst(parts.releases, "createdAt"), v) } } }));
  s.gh.gql("deployments", (v) => ({ data: { repository: { deployments: connection(newestFirst(parts.deployments, "createdAt"), v) } } }));
  // No workflow runs unless a test serves some.
  s.gh.serve("/repos/o/r/actions/runs", () => ({ workflow_runs: [] }));
  // The heads a quiet live phase asks first.
  s.gh.serve("/repos/o/r/pulls", () => newestFirst(nodes(), "updatedAt").slice(0, 1));
  s.gh.serve("/repos/o/r/commits", () => newestFirst(parts.commits, "committedDate").slice(0, 1));
  for (const l of ["releases", "deployments"] as const) s.gh.serve(`/repos/o/r/${l}`, () => newestFirst(parts[l], "createdAt").slice(0, 1));
  // The tape's renamed file has no old path in the golden: REST names none.
  s.gh.serve("/repos/o/r/pulls/5/files", () => []);
  s.gh.gql("pr_window", (v) => {
    if (dead?.(v)) return { errors: [{ type: "INVALID_CURSOR_ARGUMENTS", message: "`xyz` does not appear to be a valid cursor." }], data: null };
    const { from, to } = windowOf(String(v["q"]));
    const list = nodes().filter((n) => String(n["updatedAt"]) >= from && String(n["updatedAt"]) <= to).sort((a, b) => String(a["updatedAt"]).localeCompare(String(b["updatedAt"])));
    const first = Number(v["first"]);
    const off = Number(v["after"] ?? 0);
    const end = Math.min(list.length, off + first);
    return { data: { search: { pageInfo: { hasNextPage: end < list.length, endCursor: String(end) }, nodes: list.slice(off, end).map((n) => ({ __typename: "PullRequest", ...n })) } } };
  });
}

// The REST workflow runs of o/r, newest first, filtered the way GitHub filters a list: `created` range, `status`, `branch`, a page at a time.
function serveRuns(s: { gh: FakeGithub }, input: { runs: Record<string, unknown>[]; jobs: Record<string, unknown[]> }): string[] {
  const asked: string[] = [];
  s.gh.serve("/repos/o/r/actions/runs", (u) => {
    asked.push(`${u.search}`);
    const [from = "", to = "9999"] = (u.searchParams.get("created") ?? "").split("..");
    const size = Number(u.searchParams.get("per_page") ?? 30);
    const page = Number(u.searchParams.get("page") ?? 1);
    const runs = input.runs
      .filter((r) => String(r["created_at"]) >= from && String(r["created_at"]) <= to && (!u.searchParams.get("status") || r["status"] === u.searchParams.get("status")) && (!u.searchParams.get("branch") || r["head_branch"] === u.searchParams.get("branch")))
      .sort((a, b) => String(b["created_at"]).localeCompare(String(a["created_at"])));
    return { total_count: runs.length, workflow_runs: runs.slice((page - 1) * size, page * size) };
  });
  for (const r of input.runs) {
    // A run still going is asked for by itself on a later pass.
    s.gh.set(`/repos/o/r/actions/runs/${String(r["id"])}`, r);
    s.gh.serve(`/repos/o/r/actions/runs/${String(r["id"])}/attempts/${String(r["run_attempt"] ?? 1)}/jobs`, () => ({ total_count: 0, jobs: input.jobs[String(r["id"])] ?? [] }));
  }
  return asked;
}

// The github source as the runner runs it, over the world's `http.fetch`, which the synthetic GitHub answers.
const githubImpl = (now: () => Date): SourceImpl => {
  const source = (ctx: HostApi, at: { now?: Date | undefined }) =>
    githubSource({
      http: ctx.http.fetch,
      now: () => (at.now ?? now()).getTime(),
      config: { ...config({ orgs: ["o"], coverage: ["o/r"] }), jobsRead: async (repo, ids) => z.array(z.object({ run_id: z.string(), jobs_attempt: z.number() })).parse(await readOwn(ctx, "jobs_read", [repo, ids])) },
    });
  const page = (r: Awaited<ReturnType<ReturnType<typeof githubSource>["fetch"]>>) => {
    if (!("page" in r)) throw new Error(`fetch answered ${JSON.stringify(r)}`);
    return r.page;
  };
  return {
    decl: DECL,
    scopes: (account, ctx, preserve) => source(ctx, {}).scopes(account, preserve),
    start: (at, since, ctx) => source(ctx, at).start(at.scope, since),
    fetch: async (at, from, mode, state, ctx) => page(await source(ctx, at).fetch(at.scope, from, mode, state)),
  };
};
// o's issues, pull requests and Roadmap board; o/r's pull requests, commits, releases, deployments and workflow runs.
function githubVendor() {
  const gh = fakeGithub();
  const v = { gh, org: tape("org.input.json"), answer: (tool: string): never => { throw new Error(`github reads no tool (${tool})`); } };
  gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
  serveOrg(v, v.org);
  servePrs(v, () => tape("velocity.input.json").nodes);
  serveRuns(v, tape("runs.input.json"));
  return v;
}
const suite: SourceSuite<ReturnType<typeof githubVendor>> = {
  module: "github",
  connection: "github",
  impl: githubImpl,
  vendor: githubVendor,
  http: (v) => v.gh.http,
  moves: { coverage_repo: ["commits_through", "releases_through", "deployments_through", "runs_through"] },
  at: new Date(T),
  async play(w, v) {
    await w.connect();
    await w.settle();
    // The board loses an item; the next passes read it again.
    v.org.items["1"] = v.org.items["1"].slice(0, 2);
    serveOrg(v, v.org);
    await w.advance(2 * 3_600_000 + 20 * MIN);
  },
  expected,
};
sourceSuite(suite);

test("org: a replay of the whole window changes nothing, and an item gone from the board is removed, not deleted", () =>
  run({ orgs: ["o"] }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    await s.connect();
    await s.idle("org:o");
    const seq = (await s.w.q("select max(seq) as n from src_github.issue"))[0].n;
    const changes = (await s.w.q("select count(*)::int as n from src_github.change"))[0].n;
    // The cursor rewound over the whole window: every item is read again, and nothing is written.
    await s.w.q(`update core.source_scopes set live = $1 where scope = 'org:o'`, [JSON.stringify({ kind: "time", high: iso(T - 20 * 86_400_000) })]);
    await s.nextPass("org:o");
    expect((await s.w.q("select max(seq) as n from src_github.issue"))[0].n).toBe(seq);
    expect((await s.w.q("select count(*)::int as n from src_github.change"))[0].n).toBe(changes);
    const input = tape("org.input.json");
    input.items["1"] = input.items["1"].slice(0, 2);
    serveOrg(s, input);
    await s.w.q(`update core.source_scopes set live = $1 where scope = 'org:o'`, [JSON.stringify({ kind: "time", high: iso(T) })]);
    s.ref.offsetMs += 2 * 3_600_000;
    s.w.clock.offsetMs = s.ref.offsetMs;
    await s.nextPass("org:o");
    const items = await s.w.q("select item_id, removed from src_github.project_item order by item_id");
    expect(items).toEqual([{ item_id: "PVTI_1", removed: false }, { item_id: "PVTI_2", removed: false }, { item_id: "PVTI_3", removed: true }]);
  }));

test("a repo declared in mixed case is written in lowercase, rows and coverage alike", () =>
  run({ coverage: ["O/R"] }, async (s) => {
    s.gh.set("/repos/o/r", { full_name: "O/R", default_branch: "main" });
    servePrs(s, () => tape("velocity.input.json").nodes);
    await s.connect();
    await s.idle("velocity:o/r");
    expect(await s.w.q("select distinct repo from src_github.pr_stat union select repo from src_github.coverage_repo")).toEqual([{ repo: "o/r" }]);
  }));

test("an org scope declared in mixed case writes the canonical lowercase project key", () =>
  run({ orgs: [] }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    const items: { table?: string; row?: Record<string, unknown> }[] = [];
    let state: Record<string, unknown> = {};
    let cursor: Cursor = { kind: "time", high: iso(T - 60 * MIN) };
    for (let pages = 0; pages < 20; pages++) {
      const from = cursor.kind === "time" ? { since: cursor.high, ...(cursor.page ? { page: cursor.page } : {}) } : { token: "" };
      const r = await s.source.fetch("org:O", from, "live", state);
      if (!("page" in r)) throw new Error(`fetch answered ${JSON.stringify(r)}`);
      items.push(...(r.page.items as { table?: string; row?: Record<string, unknown> }[]));
      state = { ...state, ...(r.page.state?.set ?? {}) };
      if (r.page.done || !r.page.next) break;
      cursor = r.page.next;
    }
    expect(items.filter((i) => i.table === "project").map((i) => i.row?.project)).toEqual(["o/1"]);
    expect([...new Set(items.filter((i) => i.table === "project_item").map((i) => i.row?.project))]).toEqual(["o/1"]);
    expect((state["boards"] as Record<string, unknown>)["o/1"]).toBeDefined();
  }));

test("legacy mixed-case board rows reconcile to the canonical key without touching current rows", () =>
  run({ orgs: ["o"] }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    await s.connect();
    await s.idle("org:o");
    const projectRows = () => s.w.q("select project, org, title, source_updated_at, baseline, seq from src_github.project where workspace_id = $1 order by project", [s.w.ws]);
    const itemRows = () => s.w.q("select project, item_id, title, state, fields, source_updated_at, baseline, seq from src_github.project_item where workspace_id = $1 order by project, item_id", [s.w.ws]);
    const changeRows = () => s.w.q("select entity, entity_id, scope from src_github.change where workspace_id = $1 order by entity, entity_id", [s.w.ws]);
    const beforeProject = await projectRows();
    const beforeItems = await itemRows();
    const scopeState = async () => (await s.w.q("select module_state from core.source_scopes where workspace_id = $1 and scope = 'org:o'", [s.w.ws]))[0]?.module_state as { boards: Record<string, { at: string; ids: string[] }> };
    const beforeState = await scopeState();
    expect(beforeProject.map((r) => r.project)).toEqual(["o/1"]);
    await s.w.db.owner.pool.query(
      `insert into src_github.project (workspace_id, project, org, number, title, url, closed, source_updated_at, baseline, ingested_at)
       values ($1, 'O/1', 'O', 1, 'Stale title', 'https://github.com/orgs/o/projects/1', false, '2026-11-29T09:00:00Z', true, '2026-11-29T09:00:00Z'),
              ($1, 'O/2', 'O', 2, 'Legacy only', 'https://github.com/orgs/o/projects/2', false, '2026-11-28T09:00:00Z', true, '2026-11-28T09:00:00Z')`,
      [s.w.ws],
    );
    await s.w.db.owner.pool.query(
      `insert into src_github.project_item (workspace_id, project, item_id, content_type, title, state, fields, archived, removed, source_updated_at, baseline, ingested_at)
       values ($1, 'O/1', 'PVTI_1', 'Issue', 'Stale copy', 'CLOSED', '{"Status":"Todo"}'::jsonb, false, false, '2026-11-29T09:00:00Z', true, '2026-11-29T09:00:00Z'),
              ($1, 'O/1', 'PVTI_OLD', 'Issue', 'Stale only', 'CLOSED', '{}'::jsonb, false, false, '2026-11-29T09:00:00Z', true, '2026-11-29T09:00:00Z'),
              ($1, 'O/2', 'PVTI_9', 'Issue', 'Legacy item', 'OPEN', '{"Status":"Doing"}'::jsonb, false, false, '2026-11-28T09:00:00Z', true, '2026-11-28T09:00:00Z')`,
      [s.w.ws],
    );
    await s.w.db.owner.pool.query(
      `insert into src_github.change (workspace_id, entity, entity_id, scope, field, old_value, new_value, observed_at)
       values ($1, 'project', 'O/1', 'O/1', 'title', 'Roadmap', 'Stale title', '2026-12-02T10:00:00Z'),
              ($1, 'project_item', 'O/1/PVTI_1', 'O/1', 'fields.Status', 'Todo', 'Doing', '2026-12-02T10:00:00Z'),
              ($1, 'issue', 'O/r/1', 'O/r', 'state', 'open', 'closed', '2026-12-02T10:00:00Z')`,
      [s.w.ws],
    );
    const migration = readFileSync(new URL("../../../migrations/202612141625_github_project_key.sql", import.meta.url), "utf8");
    await s.w.db.owner.pool.query(migration);
    const afterProject = await projectRows();
    const afterItems = await itemRows();
    const afterChanges = await changeRows();
    // Current canonical rows are untouched, down to their baseline, seq and state.
    expect(afterProject.filter((r) => r.project === "o/1")).toEqual(beforeProject);
    expect(afterItems.filter((r) => r.project === "o/1")).toEqual(beforeItems);
    // Stale duplicates are gone; a board that existed only in mixed case keeps its row under the canonical key.
    expect(afterProject.map((r) => r.project)).toEqual(["o/1", "o/2"]);
    expect(afterProject.find((r) => r.project === "o/2")).toMatchObject({ org: "o", title: "Legacy only" });
    expect(afterItems.map((r) => [r.project, r.item_id])).toEqual([
      ["o/1", "PVTI_1"],
      ["o/1", "PVTI_2"],
      ["o/1", "PVTI_3"],
      ["o/2", "PVTI_9"],
    ]);
    expect(afterChanges).toEqual([
      { entity: "issue", entity_id: "O/r/1", scope: "O/r" },
      { entity: "project", entity_id: "o/1", scope: "o/1" },
      { entity: "project_item", entity_id: "o/1/PVTI_1", scope: "o/1" },
    ]);
    // The canonical board's read state is untouched, and the renamed legacy-only board gets its item ids into that state so
    // the next complete read can still report items gone since the legacy read as removed.
    const afterState = await scopeState();
    expect(afterState.boards["o/1"]).toEqual(beforeState.boards["o/1"]);
    expect(afterState.boards["o/2"]).toEqual({ at: "1970-01-01T00:00:00.000Z", ids: ["PVTI_9"] });
    // Running the same reconciliation again changes nothing.
    await s.w.db.owner.pool.query(migration);
    expect({ project: await projectRows(), items: await itemRows(), changes: await changeRows() }).toEqual({ project: afterProject, items: afterItems, changes: afterChanges });
  }));

test("project reconciliation isolates workspaces, prefers dated rows and leaves non-board keys alone", () =>
  run({ orgs: ["o"] }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    await s.connect();
    await s.idle("org:o");
    const other = "00000000-0000-4000-8000-000000000002";
    await s.w.db.owner.pool.query("insert into core.workspaces (id) values ($1)", [other]);
    await s.w.db.owner.pool.query(
      `insert into src_github.project (workspace_id, project, org, number, title, url, closed, source_updated_at, baseline, ingested_at)
       values ($1, '0xPolygon/9', '0xPolygon', 9, 'Newer legacy', 'https://github.com/orgs/0xpolygon/projects/9', false, '2026-11-20T09:00:00Z', true, '2026-11-20T09:00:00Z'),
              ($1, '0Xpolygon/9', '0Xpolygon', 9, 'Undated legacy', 'https://github.com/orgs/0xpolygon/projects/9', false, null, true, '2026-11-10T09:00:00Z'),
              ($1, 'O/8', 'O', 8, 'Own workspace', 'https://github.com/orgs/o/projects/8', false, '2026-11-10T09:00:00Z', true, '2026-11-10T09:00:00Z'),
              ($1, 'O/6', 'O', 6, 'Second own board', 'https://github.com/orgs/o/projects/6', false, '2026-11-10T09:00:00Z', true, '2026-11-10T09:00:00Z'),
              ($1, 'Org/ABC', 'Org', 1, 'Not a board key', 'https://example.invalid', false, '2026-11-10T09:00:00Z', true, '2026-11-10T09:00:00Z'),
              ($2, 'o/8', 'o', 8, 'Other workspace', 'https://github.com/orgs/o/projects/8', false, '2026-11-21T09:00:00Z', true, '2026-11-21T09:00:00Z')`,
      [s.w.ws, other],
    );
    await s.w.db.owner.pool.query(
      `insert into src_github.project_item (workspace_id, project, item_id, content_type, title, state, fields, archived, removed, source_updated_at, baseline, ingested_at)
       values ($1, '0xPolygon/9', 'PVTI_9', 'Issue', 'Newer item', 'OPEN', '{}'::jsonb, false, false, '2026-11-20T09:00:00Z', true, '2026-11-20T09:00:00Z'),
              ($1, '0Xpolygon/9', 'PVTI_9', 'Issue', 'Undated item', 'OPEN', '{}'::jsonb, false, false, null, true, '2026-11-10T09:00:00Z'),
              ($1, 'O/8', 'PVTI_8', 'Issue', 'Own item', 'OPEN', '{}'::jsonb, false, false, '2026-11-10T09:00:00Z', true, '2026-11-10T09:00:00Z'),
              ($1, 'O/6', 'PVTI_6', 'Issue', 'Second own item', 'OPEN', '{}'::jsonb, false, false, '2026-11-10T09:00:00Z', true, '2026-11-10T09:00:00Z'),
              ($1, 'Org/ABC', 'PVTI_7', 'Issue', 'Not boarded', 'OPEN', '{}'::jsonb, false, false, '2026-11-10T09:00:00Z', true, '2026-11-10T09:00:00Z'),
              ($2, 'o/8', 'PVTI_8', 'Issue', 'Other item', 'OPEN', '{}'::jsonb, false, false, '2026-11-21T09:00:00Z', true, '2026-11-21T09:00:00Z')`,
      [s.w.ws, other],
    );
    const migration = readFileSync(new URL("../../../migrations/202612141625_github_project_key.sql", import.meta.url), "utf8");
    await s.w.db.owner.pool.query(migration);
    const projects = await s.w.q("select workspace_id, project, org, title from src_github.project where workspace_id = any($1::uuid[]) and project <> 'o/1'", [[s.w.ws, other]]);
    const items = await s.w.q("select workspace_id, project, item_id, title from src_github.project_item where workspace_id = any($1::uuid[]) and project <> 'o/1'", [[s.w.ws, other]]);
    expect(Object.fromEntries(projects.filter((r) => r.workspace_id === s.w.ws).map((r) => [r.project, `${r.org}|${r.title}`]))).toEqual({
      "0xpolygon/9": "0xpolygon|Newer legacy",
      "o/6": "o|Second own board",
      "o/8": "o|Own workspace",
      "Org/ABC": "Org|Not a board key",
    });
    expect(projects.filter((r) => r.workspace_id === other).map((r) => [r.project, r.org, r.title])).toEqual([["o/8", "o", "Other workspace"]]);
    expect(items.filter((r) => r.workspace_id === s.w.ws).map((r) => [r.project, r.item_id, r.title]).sort()).toEqual([
      ["0xpolygon/9", "PVTI_9", "Newer item"],
      ["Org/ABC", "PVTI_7", "Not boarded"],
      ["o/6", "PVTI_6", "Second own item"],
      ["o/8", "PVTI_8", "Own item"],
    ]);
    expect(items.filter((r) => r.workspace_id === other).map((r) => [r.project, r.item_id, r.title])).toEqual([["o/8", "PVTI_8", "Other item"]]);
    const state = (await s.w.q("select module_state from core.source_scopes where workspace_id = $1 and scope = 'org:o'", [s.w.ws]))[0]?.module_state as { boards: Record<string, { at: string; ids: string[] }> };
    expect(state.boards["o/6"]).toEqual({ at: "1970-01-01T00:00:00.000Z", ids: ["PVTI_6"] });
    expect(state.boards["o/8"]).toEqual({ at: "1970-01-01T00:00:00.000Z", ids: ["PVTI_8"] });
  }));

test("workflow runs and jobs: jobs only for completed default-branch runs of the last 30 days", () =>
  run({ coverage: ["o/r"] }, async (s) => {
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    servePrs(s, () => []);
    const asked = serveRuns(s, tape("runs.input.json"));
    await s.connect();
    await s.idle("velocity:o/r");
    // Runs are listed over the 147 days behind the walk's end, jobs over 30 days of one branch and completed runs only.
    const runs = asked.filter((q) => !q.includes("branch="));
    const jobs = asked.filter((q) => q.includes("branch=main"));
    expect(runs.length).toBeGreaterThan(0);
    const lowerOf = (q: string) => /created=([^.&]+)\.\./.exec(decodeURIComponent(q))?.[1] ?? "";
    expect(runs.every((q) => lowerOf(q) >= iso(T - 147 * 86_400_000))).toBe(true);
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs.every((q) => q.includes("status=completed") && lowerOf(q) >= iso(T - 30 * 86_400_000))).toBe(true);
    // The jobs view joins on the attempt the jobs were read for.
    expect((await s.w.db.owner.pool.query("select job_id from src_github.workflow_jobs order by job_id")).rows.map((r) => r.job_id)).toEqual(["9001", "9002"]);
    // The declared read a later walk asks before listing jobs names the attempt whose jobs were read, never a run left unread.
    expect(await s.reads.jobs?.("o/r", ["1001", "1002", "1003", "1004"])).toEqual([{ run_id: "1001", jobs_attempt: 2 }]);
  }));

test("a renamed org's failed lookup does not block the watched repo's feed scope", () =>
  run({ bulk: true, fed: ["github.feed"], repos: ["o/r"], orgs: ["gone"] }, async (s) => {
    s.gh.quietRepo("o/r");
    s.gh.head("o/r", "a".repeat(40), 0);
    s.gh.failures.push((req) => (req.url.endsWith("/users/gone") ? { status: 404, headers: {}, body: JSON.stringify({ message: "Not Found" }) } : undefined));
    expect((await s.source.scopes("acct")).map((x) => x.scope)).toEqual(["feed:o/r", "org:gone"]);
  }));

test("every repo of the fleet org gets a feed with no entry of its own (code review's default reviews), archived ones apart", () =>
  run({ repos: ["fleet/listed"], fleet: "fleet" }, async (s) => {
    s.gh.set("/users/fleet", { type: "Organization" });
    s.gh.set("/orgs/fleet/repos?type=all&per_page=100&page=1", [{ full_name: "fleet/listed" }, { full_name: "fleet/Api" }, { full_name: "fleet/old", archived: true }, { full_name: "fleet/forked", fork: true }]);
    expect((await s.source.scopes("acct")).map((x) => x.scope)).toEqual(["feed:fleet/listed", "feed:fleet/api"]);
  }));

test("a repo of the local code host is never a feed scope, however a feature came to name it", () =>
  run({ repos: ["local/aidenhq-instance", "Local/other", "o/r"] }, async (s) => {
    s.gh.quietRepo("o/r");
    s.gh.head("o/r", "a".repeat(40), 0);
    expect((await s.source.scopes("acct")).map((x) => x.scope)).toEqual(["feed:o/r"]);
  }));

test("a repo named in the warehouse coverage is read even when it is a fork or archived, and never a disabled one", () =>
  run({ coverage: ["o/forked", "o/old", "o/off"] }, async (s) => {
    s.gh.set("/repos/o/forked", { full_name: "o/forked", fork: true, default_branch: "main" });
    s.gh.set("/repos/o/old", { full_name: "o/old", archived: true, default_branch: "main" });
    s.gh.set("/repos/o/off", { full_name: "o/off", disabled: true, default_branch: "main" });
    expect((await s.source.scopes("acct")).map((x) => x.scope)).toEqual(["velocity:o/forked", "velocity:o/old"]);
  }));

test("cadenceOf: an eighth of the silence, 15 minutes to a day; no cadence of its own until the baseline is in", () => {
  const H = 3_600_000;
  const at = (hoursAgo: number | null) => ({ baselined: true, last_at: hoursAgo === null ? null : new Date(T - hoursAgo * H).toISOString() });
  expect([0, 1, 2].map((h) => cadenceOf(at(h), 15 * MIN, T))).toEqual([15 * MIN, 15 * MIN, 15 * MIN]);
  expect(cadenceOf(at(24), 15 * MIN, T)).toBe(3 * H);
  expect(cadenceOf(at(7 * 24), 15 * MIN, T)).toBe(21 * H);
  expect(cadenceOf(at(30 * 24), 15 * MIN, T)).toBe(24 * H);
  expect(cadenceOf(at(null), 15 * MIN, T)).toBe(24 * H);
  expect(cadenceOf({ baselined: false, last_at: null }, 15 * MIN, T)).toBeUndefined();
  expect(cadenceOf(undefined, 15 * MIN, T)).toBeUndefined();
});

test("a quiet repo is declared at a slow cadence and the active one at the source's; a failed activity read leaves every repo at the source's", async () => {
  const rows = [{ repo: "o/quiet", baselined: true, last_at: new Date(T - 20 * 86_400_000).toISOString() }, { repo: "o/busy", baselined: true, last_at: new Date(T - 600_000).toISOString() }];
  const gone = { current: false };
  await run({ coverage: ["o/quiet", "o/busy", "o/new"], activity: async () => { if (gone.current) throw new Error("down"); return rows; } }, async (s) => {
    for (const r of ["quiet", "busy", "new"]) s.gh.set(`/repos/o/${r}`, { full_name: `o/${r}`, default_branch: "main" });
    const every = async () => Object.fromEntries((await s.source.scopes("acct")).map((x) => [x.scope, x.everyMs]));
    expect(await every()).toEqual({ "velocity:o/quiet": 24 * 3_600_000, "velocity:o/busy": 15 * MIN, "velocity:o/new": undefined });
    gone.current = true;
    expect(Object.values(await every())).toEqual([undefined, undefined, undefined]);
  });
});

test("a transient failed repo listing leaves live velocity and feed scopes untouched, and a successful empty listing still retires them", () =>
  run({ orgs: ["o"], coverage: [], fleet: "o" }, async (s) => {
    s.gh.set("/users/o", { type: "Organization" });
    s.gh.set("/orgs/o/repos?type=all&per_page=100&page=1", [{ full_name: "o/r" }]);
    expect(await s.api.connect(s.w.ws, "github", "acct")).toBeUndefined();
    await s.w.q(
      `update core.source_scopes set state = 'live', live_since = now(), covered_to = now(), next_at = now() + interval '1 hour',
         live_run = 'run-1', live_until = now() + interval '10 minutes', module_state = '{"kept":true}'::jsonb,
         live = case when scope like 'feed:%' then '{"kind":"token","token":"etag-1"}'::jsonb else '{"kind":"time","high":"2026-11-30T00:00:00Z"}'::jsonb end
       where scope in ('feed:o/r', 'velocity:o/r')`,
    );
    const derived = () => s.w.q("select scope, state, live, covered_to, module_state, live_run, retired_at from core.source_scopes where scope in ('feed:o/r', 'velocity:o/r') order by scope");
    const before = await derived();
    expect(before.map((r) => r.state)).toEqual(["live", "live"]);
    // A network failure on the account lookup fails both listings: both scopes stay as they were.
    s.gh.failures.push((req) => {
      if (new URL(req.url).pathname !== "/users/o") return undefined;
      throw new Error("getaddrinfo EAI_AGAIN api.github.com");
    });
    expect(await s.api.reconcile(s.w.ws, "github", "acct")).toBeUndefined();
    expect(await derived()).toEqual(before);
    s.gh.failures.length = 0;
    // A 5xx on the org repo listing is the same: no scope is retired.
    s.gh.failures.push((req) => (new URL(req.url).pathname === "/orgs/o/repos" ? { status: 503, headers: {}, body: JSON.stringify({ message: "unavailable" }) } : undefined));
    expect(await s.api.reconcile(s.w.ws, "github", "acct")).toBeUndefined();
    expect(await derived()).toEqual(before);
    s.gh.failures.length = 0;
    // A successful listing that no longer returns the repo retires both.
    s.gh.set("/orgs/o/repos?type=all&per_page=100&page=1", []);
    expect(await s.api.reconcile(s.w.ws, "github", "acct")).toBeUndefined();
    expect((await derived()).map((r) => r.state)).toEqual(["retired", "retired"]);
  }));

test("a failed named repo lookup keeps its live velocity scope, and a confirmed 404 retires it", () =>
  run({ coverage: ["o/r"], fleet: "o" }, async (s) => {
    s.gh.set("/users/o", { type: "Organization" });
    s.gh.set("/orgs/o/repos?type=all&per_page=100&page=1", [{ full_name: "o/r" }]);
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    expect(await s.api.connect(s.w.ws, "github", "acct")).toBeUndefined();
    await s.w.q(
      `update core.source_scopes set state = 'live', live_since = now(), covered_to = now(), next_at = now() + interval '1 hour', module_state = '{"kept":true}'::jsonb,
         live = case when scope like 'feed:%' then '{"kind":"token","token":"etag-1"}'::jsonb else '{"kind":"time","high":"2026-11-30T00:00:00Z"}'::jsonb end
       where scope in ('feed:o/r', 'velocity:o/r')`,
    );
    const velocity = () => s.w.q("select scope, state, live, covered_to, module_state, retired_at from core.source_scopes where scope = 'velocity:o/r'").then((rows) => rows[0]);
    const before = await velocity();
    s.gh.failures.push((req) => (new URL(req.url).pathname === "/repos/o/r" ? { status: 502, headers: {}, body: JSON.stringify({ message: "bad gateway" }) } : undefined));
    expect(await s.api.reconcile(s.w.ws, "github", "acct")).toBeUndefined();
    expect(await velocity()).toEqual(before);
    s.gh.failures.length = 0;
    // GitHub confirms the named repo is gone: the scope retires.
    s.gh.failures.push((req) => (new URL(req.url).pathname === "/repos/o/r" ? { status: 404, headers: {}, body: JSON.stringify({ message: "Not Found" }) } : undefined));
    expect(await s.api.reconcile(s.w.ws, "github", "acct")).toBeUndefined();
    expect((await velocity()).state).toBe("retired");
    // The watched org's feed scope is still declared by a successful listing.
    expect((await s.scope("feed:o/r")).state).toBe("live");
  }));

test("a failed named coverage lookup preserves only that repo, so a repo removed from coverage still retires", async () => {
  const gh = fakeGithub();
  const coverage = ["o/old"];
  const source = githubSource({ http: gh.http, now: () => T, config: config({ coverage }) });
  gh.set("/repos/o/old", { full_name: "o/old", default_branch: "main" });
  gh.set("/repos/o/new", { full_name: "o/new", default_branch: "main" });
  const preserved: string[] = [];
  expect((await source.scopes("acct", (scope) => preserved.push(scope))).map((x) => x.scope)).toEqual(["velocity:o/old"]);
  expect(preserved).toEqual([]);
  coverage.splice(0, 1, "o/new");
  gh.failures.push((req) => (new URL(req.url).pathname === "/repos/o/new" ? { status: 503, headers: {}, body: JSON.stringify({ message: "unavailable" }) } : undefined));
  preserved.length = 0;
  expect((await source.scopes("acct", (scope) => preserved.push(scope))).map((x) => x.scope)).toEqual([]);
  expect(preserved).toEqual(["velocity:o/new"]);
});

test("a transient listing failure during connect still connects the account, and the next reconcile declares the derived scopes", () =>
  run({ orgs: ["o"], coverage: [], fleet: "o" }, async (s) => {
    s.gh.set("/users/o", { type: "Organization" });
    s.gh.set("/orgs/o/repos?type=all&per_page=100&page=1", [{ full_name: "o/r" }]);
    s.gh.failures.push((req) => {
      if (new URL(req.url).pathname !== "/users/o") return undefined;
      throw new Error("getaddrinfo EAI_AGAIN api.github.com");
    });
    expect(await s.api.connect(s.w.ws, "github", "acct")).toBeUndefined();
    expect((await s.w.q("select live_since, disconnected_at from core.source_accounts where account = 'acct'"))[0]).toMatchObject({ live_since: expect.anything(), disconnected_at: null });
    expect((await s.w.q("select scope from core.source_scopes where state <> 'retired' order by scope")).map((r) => r.scope)).toEqual(["org:o"]);
    s.gh.failures.length = 0;
    expect(await s.api.reconcile(s.w.ws, "github", "acct")).toBeUndefined();
    expect((await s.w.q("select scope from core.source_scopes where state <> 'retired' order by scope")).map((r) => r.scope)).toEqual(["feed:o/r", "org:o", "velocity:o/r"]);
  }));

test("a quiet repo is declared slow through the warehouse read and returns to the source's cadence when something new lands", () =>
  run({ coverage: ["o/r"] }, async (s) => {
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    servePrs(s, () => tape("velocity.input.json").nodes);
    // However new the walk's rows are, the repo is as active as the newest thing the warehouse holds of it.
    const put = (t: number) => s.w.db.owner.pool.query("update src_github.pr_stat set source_updated_at = $2 where workspace_id = $1", [s.w.ws, new Date(t)]);
    await s.connect();
    await s.idle("velocity:o/r");
    for (const t of ["issue", "repo_commit", "gh_release", "deployment", "wf_run"]) await s.w.db.owner.pool.query(`delete from src_github.${t}`);
    await put(T - 20 * 86_400_000);
    await s.connect();
    // Its newest row is 20 days old.
    expect(Number((await s.scope("velocity:o/r")).every_ms)).toBe(24 * 3_600_000);
    // A release published now (created long ago) is activity: the newest of its two times counts.
    await s.w.db.owner.pool.query("insert into src_github.gh_release (workspace_id, repo, release_id, created_at_src, published_at) values ($1, 'o/r', 'rel-1', $2, $3)", [s.w.ws, new Date(T - 90 * 86_400_000), new Date(T - 10 * MIN)]);
    await s.connect();
    const after = await s.scope("velocity:o/r");
    expect(Number(after.every_ms)).toBe(15 * MIN);
    // Its next poll was pulled forward, not left at the slow cadence's date.
    const at = Date.now() + s.ref.offsetMs;
    expect(new Date(String(after.next_at)).getTime()).toBeLessThanOrEqual(at + 15 * MIN);
  }));

test("the declared activity read answers each repo's newest activity from what the warehouse holds, and not-baselined ones as such", () =>
  run({ coverage: ["o/r"] }, async (s) => {
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    servePrs(s, () => tape("velocity.input.json").nodes);
    await s.connect();
    await s.idle("velocity:o/r");
    const got = (await s.reads.activity?.()) ?? [];
    const prs = await s.w.q("select max(source_updated_at) as t from src_github.pr_stat");
    expect(got).toHaveLength(1);
    expect(got[0]?.repo).toBe("o/r");
    expect(got[0]?.baselined).toBe(true);
    expect(Date.parse(got[0]?.last_at ?? "")).toBeGreaterThanOrEqual(new Date(String(prs[0]?.t)).getTime());
  }));

test("org: a board whose items can't be read marks nothing removed", () =>
  run({ orgs: ["o"] }, async (s) => {
    const input = tape("org.input.json");
    serveOrg(s, input);
    await s.connect();
    await s.idle("org:o");
    const before = await s.w.q("select item_id, removed from src_github.project_item order by item_id");
    expect(before.length).toBeGreaterThan(0);
    // The account loses access to the board: 200 with a null project and an error.
    s.gh.gql("board_items", () => ({ data: { organization: { projectV2: null } }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a ProjectV2" }] }));
    s.ref.offsetMs += 2 * 3_600_000;
    s.w.clock.offsetMs = s.ref.offsetMs;
    await s.nextPass("org:o").catch(() => undefined);
    expect(await s.w.q("select item_id, removed from src_github.project_item order by item_id")).toEqual(before);
  }));

test("org: a board that is gone leaves the queue unread and removes nothing; the next board is still read, and a refusal that is not a gone board is read again", () =>
  run({ orgs: ["o"] }, async (s) => {
    const input = tape("org.input.json");
    input.boards = [...input.boards, { ...input.boards[0], number: 2, title: "Second", url: "https://github.com/orgs/o/projects/2" }];
    input.items["2"] = [input.items["1"][0]];
    serveOrg(s, input);
    await s.connect();
    await s.idle("org:o");
    const before = await s.w.q("select project, item_id, removed from src_github.project_item order by project, item_id");
    expect(before.some((r) => r.project === "o/2")).toBe(true);
    // Board 1 is deleted: GitHub answers NOT_FOUND on the project.
    const gone = (v: Record<string, unknown>) => ({ data: { organization: { projectV2: null } }, errors: [{ type: "NOT_FOUND", path: ["organization", "projectV2"], message: `Could not resolve to a ProjectV2 with the number ${String(v["number"])}.` }] });
    const asked: string[] = [];
    s.gh.gql("board_items", (v) => {
      asked.push(String(v["number"]));
      return String(v["number"]) === "1" ? gone(v) : { data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: input.items["2"] } } } } };
    });
    s.ref.offsetMs += 2 * 3_600_000;
    s.w.clock.offsetMs = s.ref.offsetMs;
    await s.nextPass("org:o");
    await s.idle("org:o");
    expect(asked).toEqual(["1", "2"]);
    expect(await s.w.q("select project, item_id, removed from src_github.project_item order by project, item_id")).toEqual(before);
    // A refusal on the project that is not NOT_FOUND (partial: an item error too) is read again, never dropped.
    s.gh.gql("board_items", () => ({ data: { organization: { projectV2: null } }, errors: [{ type: "NOT_FOUND", path: ["organization", "projectV2"], message: "gone" }, { type: "SERVICE_UNAVAILABLE", message: "try later" }] }));
    s.ref.offsetMs += 2 * 3_600_000;
    s.w.clock.offsetMs = s.ref.offsetMs;
    await s.nextPass("org:o").catch(() => undefined);
    expect(await s.w.q("select project, item_id, removed from src_github.project_item order by project, item_id")).toEqual(before);
  }));

test("velocity_coverage says how far the repo is read, and baselined once the whole walk has run", () =>
  run({ coverage: ["o/r"] }, async (s) => {
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    servePrs(s, () => tape("velocity.input.json").nodes);
    await s.connect();
    await s.idle("velocity:o/r");
    const rows = (await s.w.db.owner.pool.query("select repo, prs_done, details_done, baselined, prs_from is not null as from_set, commits_through, releases_through, deployments_through, runs_through from src_github.velocity_coverage")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repo: "o/r", prs_done: true, details_done: true, baselined: true, from_set: true });
    for (const c of ["commits_through", "releases_through", "deployments_through", "runs_through"]) expect(rows[0]?.[c]).toBeInstanceOf(Date);
  }));

test("velocity dead page cursor resumes from the committed window, never restarts the year", () =>
  run({ coverage: ["o/r"], page: 1, window: 2 }, async (s) => {
    const nodes = tape("velocity.input.json").nodes;
    // Five pull requests across the year, a page of one and a window of two pages: a history walk of several windows.
    const stat = (n: number, updated: string) => ({ ...nodes[1], number: n, updatedAt: updated, createdAt: "2026-01-01T00:00:00Z", headRefOid: String(n).repeat(40).slice(0, 40), hc: { nodes: [] } });
    const prs = [stat(11, "2026-02-01T00:00:00Z"), stat(12, "2026-03-01T00:00:00Z"), stat(13, "2026-05-01T00:00:00Z"), stat(14, "2026-08-01T00:00:00Z"), stat(15, "2026-11-01T00:00:00Z")];
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    const startOf = (v: Record<string, unknown>) => /updated:(\S+?)\.\./.exec(String(v["q"]))?.[1] ?? "";
    let year = "";
    let killed = "";
    // The page cursor of the second window's second page dies (GitHub answers INVALID_CURSOR_ARGUMENTS).
    servePrs(s, () => prs, (v) => {
      if (!startOf(v)) return false;
      year ||= startOf(v);
      const die = !killed && String(v["after"] ?? "") === "1" && startOf(v) !== year;
      if (die) killed = startOf(v);
      return die;
    });
    await s.connect();
    await s.idle("velocity:o/r");
    expect(killed).not.toBe("");
    const history = s.gh.queries.filter((q) => startOf(q.vars));
    const failed = history.findIndex((q) => startOf(q.vars) === killed && String(q.vars["after"] ?? "") === "1");
    expect(failed).toBeGreaterThan(0);
    // Every read after the failure starts at the window the failed page belonged to, committed with its first page: none goes back to the year's start.
    expect(killed > year).toBe(true);
    expect(startOf(history[failed + 1]?.vars ?? {})).toBe(killed);
    expect(history.slice(failed + 1).every((q) => startOf(q.vars) >= killed)).toBe(true);
    expect((await s.dump(["pr_stat"]))["pr_stat"]?.map((r) => r["pr_number"]).sort()).toEqual([11, 12, 13, 14, 15]);
    expect((await s.w.q("select outcome from core.dispositions where outcome = 'repaired'")).length).toBe(1);
    // The walk's state is cleared once it ends; what stays is the live walk's note of its quiet phases.
    const { quiet: _quiet, ...left } = (await s.scope("velocity:o/r")).module_state as Record<string, unknown>;
    expect(left).toEqual({});
  }));

test("a file that disappears after a push is removed; a refresh that read a list partly removes nothing", () =>
  run({ coverage: ["o/r"] }, async (s) => {
    const base = tape("velocity.input.json").nodes[0];
    const pushed = (updated: string, files: string[], comments: string[], threads: string[], more = false) => ({
      ...base, updatedAt: updated, changedFiles: files.length, files: { pageInfo: { hasNextPage: more, endCursor: more ? "x" : null }, nodes: files.map((path) => ({ path, additions: 1, deletions: 0, changeType: "MODIFIED" })) },
      comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: comments.map((id) => ({ id, createdAt: "2026-12-01T12:00:30Z", author: { login: "dev", __typename: "User" } })) },
      reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads.map((id) => ({ id, isResolved: false, isOutdated: false, path: "a", resolvedBy: null, comments: { totalCount: 0, nodes: [] } })) },
    });
    // A list GitHub never stops paging is read to its limit and stays partly read.
    s.gh.gql("pr_files", () => ({ data: { repository: { pullRequest: { files: { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [] } } } } }));
    let current = pushed("2026-12-01T12:01:00Z", ["a", "b"], ["IC_1", "IC_2"], ["PRT_1", "PRT_2"]);
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    servePrs(s, () => [current]);
    await s.connect();
    await s.idle("velocity:o/r");
    // The first read is a live one (the PR changed after the scope started), so its rows are there.
    const paths = async () => (await s.w.q("select path from src_github.pr_file order by path")).map((r) => r.path);
    expect(await paths()).toEqual(["a", "b"]);
    // A force-push dropped file b; a comment was deleted and a thread resolved away.
    current = pushed("2026-12-01T12:03:00Z", ["a"], ["IC_1"], ["PRT_1"]);
    await s.nextPass("velocity:o/r");
    expect(await paths()).toEqual(["a"]);
    expect((await s.w.q("select comment_id from src_github.pr_comment order by comment_id")).map((r) => r.comment_id)).toEqual(["IC_1"]);
    expect((await s.w.q("select thread_id from src_github.pr_thread order by thread_id")).map((r) => r.thread_id)).toEqual(["PRT_1"]);
    // The next read gets the files in two pages and sees only the first: it removes nothing, and adds what it saw.
    current = pushed("2026-12-01T12:05:00Z", ["a", "c"], ["IC_1"], ["PRT_1"], true);
    await s.nextPass("velocity:o/r");
    expect(await paths()).toEqual(["a", "c"]);
    current = pushed("2026-12-01T12:07:00Z", ["z"], ["IC_1"], ["PRT_1"], true);
    await s.nextPass("velocity:o/r");
    expect(await paths()).toEqual(["a", "c", "z"]);
  }));

test("a pull request's files and comments past their first page are all written, and a later full refresh removes exactly what is gone", () =>
  run({ coverage: ["o/r"] }, async (s) => {
    const base = tape("velocity.input.json").nodes[0];
    const files = Array.from({ length: 230 }, (_, i) => ({ path: `f-${String(i).padStart(3, "0")}`, additions: 1, deletions: 0, changeType: i === 0 ? "RENAMED" : "MODIFIED" }));
    const comments = Array.from({ length: 230 }, (_, i) => ({ id: `IC_${i}`, createdAt: "2026-12-01T12:00:30Z", author: { login: "dev", __typename: "User" } }));
    const pushed = (updated: string, fs: typeof files) => ({ ...base, updatedAt: updated, changedFiles: fs.length, files: connection(fs, { first: 100 }), comments: connection(comments, { first: 100 }) });
    let list = files;
    let current = pushed("2026-12-01T12:01:00Z", list);
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    servePrs(s, () => [current]);
    // GraphQL has no old path: a renamed file's comes from REST.
    s.gh.serve("/repos/o/r/pulls/5/files", () => [{ filename: "f-000", previous_filename: "old-name" }]);
    s.gh.gql("pr_files", (v) => ({ data: { repository: { pullRequest: { files: connection(list, { ...v, first: 100 }) } } } }));
    s.gh.gql("pr_comments", (v) => ({ data: { repository: { pullRequest: { comments: connection(comments, { ...v, first: 100 }) } } } }));
    await s.connect();
    await s.idle("velocity:o/r");
    const count = async (sql: string) => Number((await s.w.q(sql))[0]?.n);
    expect(await count("select count(*)::int as n from src_github.pr_file")).toBe(230);
    expect(await count("select count(*)::int as n from src_github.pr_comment where kind = 'issue'")).toBe(230);
    expect((await s.w.q("select previous_path from src_github.pr_file where path = 'f-000'"))[0]?.previous_path).toBe("old-name");
    // A later refresh reads every page again; one file is gone.
    list = files.filter((f) => f.path !== "f-150");
    current = pushed("2026-12-01T12:03:00Z", list);
    await s.nextPass("velocity:o/r");
    expect(await count("select count(*)::int as n from src_github.pr_file")).toBe(229);
    expect(await count("select count(*)::int as n from src_github.pr_file where path = 'f-150'")).toBe(0);
    expect(await count("select count(*)::int as n from src_github.pr_comment where kind = 'issue'")).toBe(230);
  }));

test("bulk ingest off keeps only the scopes a feature needs", () =>
  run({ bulk: false, fed: ["github.feed"], orgs: ["o"], coverage: ["o/r"], repos: ["o/r"] }, async (s) => {
    s.gh.set("/users/o", { type: "Organization" });
    s.gh.set("/orgs/o/repos?type=all", []);
    s.gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
    await s.connect();
    expect((await s.w.q("select scope from core.source_scopes where state <> 'retired' order by scope")).map((r) => r.scope)).toEqual(["feed:o/r"]);
    s.needs.bulk = true;
    await s.api.connect(s.w.ws, "github", "acct");
    expect((await s.w.q("select scope from core.source_scopes where state <> 'retired' order by scope")).map((r) => r.scope)).toEqual(["feed:o/r", "org:o", "velocity:o/r"]);
  }));

test("a feed scope announces what changed on the repo, once", () =>
  run({ bulk: false, fed: ["github.feed"], repos: ["o/r"] }, async (s) => {
    s.gh.quietRepo("o/r");
    s.gh.head("o/r", "a".repeat(40), 0);
    await s.connect();
    await s.idle("feed:o/r");
    expect((await s.w.q("select kind from events.log where source = 'github' order by position")).map((r) => r.kind)).toEqual(["github.resync", "github.pr_state"]);
    s.gh.set("/repos/o/r/pulls?state=open", [{ number: 1, title: "A change", body: "", draft: false, user: { login: "dev" }, author_association: "MEMBER", created_at: iso(T), html_url: "https://github.com/o/r/pull/1", head: { sha: "b".repeat(40), ref: "x", repo: { full_name: "o/r" } }, base: { sha: "c".repeat(40), ref: "main" }, labels: [] }]);
    s.gh.head("o/r", "b".repeat(40), 1);
    s.gh.head("o/r", "a".repeat(40), 0);
    await s.nextPass("feed:o/r");
    await s.nextPass("feed:o/r");
    const evs = await s.w.q("select kind, source_id, body from events.log where source = 'github' order by position");
    // The pass's edge, then its snapshot (it changed), in one transaction; the next pass, 20 minutes on, only the heartbeat.
    expect(evs.map((r) => [r.kind, r.body.data?.reason])).toEqual([["github.resync", undefined], ["github.pr_state", "baseline"], ["pull_request.opened", undefined], ["github.pr_state", "change"], ["github.pr_state", "heartbeat"]]);
    expect(evs[2]?.body).toMatchObject({ resource: "o/r", id: "o/r#1:opened", connection: "github", account: "acct", author: "dev" });
  }));

test("org: a window that fills what search lists moves up and reads the rest; one that cannot move fails loudly", () =>
  run({ orgs: ["o"], searchPage: 2, searchPages: 2 }, async (s) => {
    const input = tape("org.input.json");
    const issue = (n: number, updated: string) => ({ ...input.search[0], id: 2000 + n, number: n, updated_at: updated, created_at: "2026-11-01T00:00:00Z" });
    // Ten issues a day apart: windows of four (two pages of two), each starting where the last one's last page began.
    input.search = Array.from({ length: 10 }, (_, i) => issue(i + 1, `2026-11-${String(10 + i).padStart(2, "0")}T09:00:00Z`));
    input.boards = [];
    serveOrg(s, input);
    await s.connect();
    await s.idle("org:o");
    expect((await s.dump(["issue"]))["issue"]?.map((r) => r["number"]).sort((a, b) => Number(a) - Number(b))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // Every window the search was asked for is in whole seconds, as GitHub's qualifiers are written.
    const windows = s.gh.log.filter((l) => l.includes("/search/issues")).map((l) => decodeURIComponent(l).match(/updated:(\S+?)(?:&|$)/)?.[1] ?? "");
    expect(windows.length).toBeGreaterThan(4);
    for (const w of windows) expect(w).toMatch(/^(>=)?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ(\.\.\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)?$/);
  }));

test("org: a window of items all changed in one second cannot move and fails the pass", () =>
  run({ orgs: ["o"], searchPage: 2, searchPages: 2 }, async (s) => {
    const input = tape("org.input.json");
    input.search = Array.from({ length: 6 }, (_, i) => ({ ...input.search[0], id: 3000 + i, number: i + 1, updated_at: "2026-11-20T09:00:00Z" }));
    input.boards = [];
    serveOrg(s, input);
    await s.connect();
    await until("the pass failed", async () => {
      const e = (await s.scope("org:o"))?.last_error;
      return typeof e === "string" ? e : false;
    });
    expect((await s.scope("org:o")).last_error).toMatch(/cannot move/);
  }));

test("an org's SAML SSO refusal is a typed need the scheduler backs off into one needs-authorization state", () =>
  run({ orgs: ["o"] }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    await s.connect();
    await s.idle("org:o");
    // GitHub blocks the org's search behind SAML SSO: a 422 whose body names the org. Every read from now refuses that way.
    const sso = { cause: "sso", message: "Access to the requested organization (o) is blocked by SAML SSO.", url: "https://github.com/orgs/o/sso" };
    s.gh.failures.push((req) => (req.url.includes("/search/issues") ? { status: 422, headers: {}, body: JSON.stringify({ message: "Validation Failed", errors: [{ message: sso.message }] }) } : undefined));
    // Three refusals in a row (no good pass between) stop the normal cadence and expose the waiting state.
    for (let i = 0; i < 3; i++) {
      s.ref.offsetMs += 20 * MIN;
      s.w.clock.offsetMs = s.ref.offsetMs;
      await s.nextPass("org:o").catch(() => undefined);
    }
    const waiting = await s.scope("org:o");
    expect(waiting.state).toBe("needs_authorization");
    expect(waiting.auth).toMatchObject(sso);
    expect(waiting.last_error).toBe(sso.message);
  }));

test("a 422 that does not name SAML stays an ordinary failed pass with no sso need", () =>
  run({ orgs: ["o"] }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    await s.connect();
    await s.idle("org:o");
    // GitHub's other search 422s carry their own cause in errors[] and are no reason for the owner to authorize anything.
    s.gh.failures.push((req) => (req.url.includes("/search/issues") ? { status: 422, headers: {}, body: JSON.stringify({ message: "Validation Failed", errors: [{ message: "No search type for 'foo'." }] }) } : undefined));
    for (let i = 0; i < 3; i++) {
      s.ref.offsetMs += 20 * MIN;
      s.w.clock.offsetMs = s.ref.offsetMs;
      await s.nextPass("org:o").catch(() => undefined);
    }
    const scope = await s.scope("org:o");
    expect(scope.auth).toBeNull();
    expect(scope.state).not.toBe("needs_authorization");
    expect(scope.last_error).toContain("422 Validation Failed");
  }));

test("a GraphQL SSO refusal names the org the query asked for, never a word from its message", () =>
  run({ orgs: ["o"] }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    // GitHub blocks a whole query behind SAML with a message that says "organization SAML enforcement" and no slug in it:
    // the recovery link must still be the queried org's page, not `/orgs/SAML/sso`.
    s.gh.gql("boards", () => ({ data: null, errors: [{ type: "FORBIDDEN", message: "Resource protected by organization SAML enforcement.", extensions: { saml_failure: true } }] }));
    // The connect pass is the first refusal (the boards read is refused, so nothing polls); two more trips the bound.
    await s.connect();
    for (let i = 0; i < 3; i++) {
      s.ref.offsetMs += 20 * MIN;
      s.w.clock.offsetMs = s.ref.offsetMs;
      await s.nextPass("org:o").catch(() => undefined);
    }
    expect((await s.scope("org:o")).auth).toMatchObject({ cause: "sso", url: "https://github.com/orgs/o/sso" });
  }));

// What a refusal makes of a read: a need (the owner must act) or an ordinary failure (a repo's own grant, a gone object).
const BARE = { type: "FORBIDDEN", message: "Resource not accessible by integration" };
const forbidden = (path: string) => authNeed(403, {}, { message: BARE.message }, path);
const missing = (path: string) => authNeed(404, {}, { message: "Not Found" }, path);
// The App loses access to one repo: a per-repo read 403s and stays an ordinary failed pass, so the owner grants the repo and the next
// pass reads it (no whole-scope backoff for a day); a credential-level read (an org, a search, the account) is the sign-in's.
// A board the signed-in user lost access to answers a bare FORBIDDEN: no OAuth policy, no SSO, no IP allow-list. The need must not
// guess the org's OAuth policy page (it cannot restore the user's access), so it carries no `url` and the kernel falls back to the
// connection's Connect dialog. An OAuth restriction GitHub does name still gets the policy page.
const NEEDS: { name: string; need: { url?: string | undefined } | undefined; want: object | undefined }[] = [
  { name: "a 403 on a repo's runs is that repo's grant", need: forbidden("/repos/o/r/actions/runs"), want: undefined },
  { name: "a 403 on a repo's files is that repo's grant", need: forbidden("/repos/o/r/pulls/1/files"), want: undefined },
  { name: "a 403 on an account is a need", need: forbidden("/users/o"), want: { cause: "forbidden" } },
  { name: "a 403 on a search is a need", need: forbidden("/search/issues?q=x"), want: { cause: "forbidden" } },
  { name: "a 404 on an org read is the App not installed", need: missing("/orgs/o/repos"), want: { cause: "app_not_installed", url: "https://github.com/organizations/o/settings/installations" } },
  { name: "a 404 on a repo is a gone object", need: missing("/repos/o/gone"), want: undefined },
  { name: "a 404 on another path is a gone object", need: missing("/users/nobody"), want: undefined },
  { name: "a plain GraphQL refusal keeps GitHub's own words and names no policy page", need: forbiddenNeed(BARE, "x", "o"), want: { cause: "forbidden", message: BARE.message } },
  { name: "an OAuth restriction names the org's policy page", need: forbiddenNeed({ ...BARE, message: `${BARE.message}: OAuth App access restrictions` }, "x", "o"), want: { cause: "restricted", url: "https://github.com/orgs/o/settings/oauth_application_policy" } },
];
test.each(NEEDS)("auth needs: $name", ({ need, want }) => {
  if (want === undefined) expect(need).toBeUndefined();
  else expect(need).toMatchObject(want);
  if (want && !("url" in want)) expect(need?.url).toBeUndefined();
});

test("a per-repo GraphQL FORBIDDEN stays an ordinary failure; an org-level one is a need", () => {
  expect(orgLevelForbidden(BARE, { owner: "o", name: "r" })).toBe(false);
  expect(orgLevelForbidden(BARE, { org: "o" })).toBe(true);
  expect(orgLevelForbidden({ ...BARE, extensions: { saml_failure: true } }, { owner: "o", name: "r" })).toBe(true);
});

test("a board the credential may no longer read is an authorization need with GitHub's own reason, not a failed pass", () =>
  run({ orgs: ["o"], origin: "https://board.example" }, async (s) => {
    serveOrg(s, tape("org.input.json"));
    await s.connect();
    await s.idle("org:o");
    const before = await s.w.q("select item_id, removed from src_github.project_item order by item_id");
    // The App stays installed but loses Projects: read: the board answers a null project behind a FORBIDDEN.
    s.gh.gql("board_items", () => ({ data: { organization: { projectV2: null } }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] }));
    for (let i = 0; i < 3; i++) {
      s.ref.offsetMs += 2 * 3_600_000;
      s.w.clock.offsetMs = s.ref.offsetMs;
      await s.nextPass("org:o").catch(() => undefined);
    }
    const waiting = await s.scope("org:o");
    expect(waiting.state).toBe("needs_authorization");
    // A plain refusal names no OAuth policy, so the need keeps GitHub's own words and no page: the kernel fills the board's
    // Connect dialog for the connection (an org policy page cannot restore a board the account lost access to).
    expect(waiting.auth).toMatchObject({ cause: "forbidden", message: expect.stringContaining("Resource not accessible by integration"), url: "https://board.example/#/connections?connect=github" });
    // Nothing was marked removed by the unreadable board.
    expect(await s.w.q("select item_id, removed from src_github.project_item order by item_id")).toEqual(before);
  }));

test("a refused permission read or a repo that is gone does not fail the scopes or the feed", () =>
  run({ bulk: false, fed: ["github.feed"], repos: ["o/r"], coverage: ["o/gone", "o/r"], orgs: [] }, async (s) => {
    s.gh.quietRepo("o/r", { pulls: [{ number: 1, title: "x", body: "", draft: false, user: { login: "ext" }, author_association: "NONE", created_at: iso(T), html_url: "https://github.com/o/r/pull/1", head: { sha: "b".repeat(40), ref: "x", repo: { full_name: "o/r" } }, base: { sha: "c".repeat(40), ref: "main" }, labels: [] }] });
    s.gh.head("o/r", "b".repeat(40), 1);
    s.gh.head("o/r", "a".repeat(40), 0);
    // The permission read answers 403 (no right to list collaborators): the author reads as outside, the pass goes on.
    s.gh.failures.push((req) => (req.url.includes("/collaborators/") ? { status: 403, headers: {}, body: JSON.stringify({ message: "Must have push access to view collaborator permission." }) } : undefined));
    // A covered repo that is gone answers 404.
    s.gh.failures.push((req) => (req.url.endsWith("/repos/o/gone") ? { status: 404, headers: {}, body: JSON.stringify({ message: "Not Found" }) } : undefined));
    await s.connect();
    await s.idle("feed:o/r");
    s.needs.bulk = true;
    await s.api.connect(s.w.ws, "github", "acct");
    // The listing skipped what is gone and kept the rest.
    expect((await s.w.q("select scope from core.source_scopes where state <> 'retired' order by scope")).map((r) => r.scope)).toEqual(["feed:o/r", "velocity:o/r"]);
  }));

test("a history walk over a feed, an emails read or a branch reports the range it could not read as lost, and ends", async () => {
  const gh = fakeGithub();
  const source = githubSource({ http: gh.http, now: () => T, config: config({ orgs: [], coverage: [], repos: [] }) });
  const from = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-02T00:00:00.000Z" };
  for (const scope of ["feed:acme/repo", "emails:acme", "branch:acme/repo@main"]) {
    expect(await source.fetch(scope, from, "history", {}), scope).toEqual({ page: { items: [], done: true, lost: [{ from: from.since, to: from.until }] } });
  }
});
