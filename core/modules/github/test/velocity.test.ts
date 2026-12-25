import type { FetchResult, Json, Page } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import type { Tuning } from "../src/api.ts";
import { readAgain, type Http } from "../src/rate.ts";
import { githubSource } from "../src/source.ts";
import { config, fakeGithub } from "./fake-github.ts";

const T = Date.parse("2026-12-01T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const YEAR = iso(T - 365 * 86_400_000);

const WHOLE = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
// A repo's pull requests across the year, served by the window a search names, a page of one at a time.
// `cap` is the most results a search lists, whatever it counts; `wrap` changes what GitHub answers.
// `warehouse`: the walk reads which run attempts' jobs are stored from the rows its pages committed (merged by run, as the host does).
function setup(o: { tuning?: Tuning; dates?: string[]; cap?: number; wrap?: (http: Http) => Http; now?: () => number; warehouse?: boolean } = {}) {
  const gh = fakeGithub();
  const prs = (o.dates ?? ["2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z", "2026-05-01T00:00:00Z", "2026-08-01T00:00:00Z"]).map((d, i) => ({ __typename: "PullRequest", number: 20 + i, createdAt: "2026-01-01T00:00:00Z", updatedAt: d, files: WHOLE, comments: WHOLE, reviewThreads: WHOLE }));
  gh.gql("pr_window", (v) => {
    const m = /updated:(?:>=(\S+)|(\S+?)\.\.(\S+))/.exec(String(v["q"]));
    const from = m?.[1] ?? m?.[2] ?? "";
    const to = m?.[3] ?? "9999";
    const list = prs.filter((p) => p.updatedAt >= from && p.updatedAt <= to);
    const off = Number(v["after"] ?? 0);
    const shown = Math.min(list.length, o.cap ?? Infinity);
    const end = Math.min(shown, off + Number(v["first"]));
    return { data: { search: { ...(o.cap ? { issueCount: list.length } : {}), pageInfo: { hasNextPage: end < shown, endCursor: String(end) }, nodes: list.slice(off, end) } } };
  });
  const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  gh.serve("/repos/o/r/actions/runs", () => ({ workflow_runs: [] }));
  // The heads a quiet live phase asks first: the most recently updated pull request, and the other lists (empty here).
  gh.serve("/repos/o/r/pulls", () => prs.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 1));
  for (const l of ["commits", "releases", "deployments"]) gh.set(`/repos/o/r/${l}`, []);
  gh.gql("commits", () => ({ data: { repository: { defaultBranchRef: { target: { history: empty } } } } }));
  gh.gql("releases", () => ({ data: { repository: { releases: empty } } }));
  gh.gql("deployments", () => ({ data: { repository: { deployments: empty } } }));
  gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
  const runs = new Map<string, Record<string, Json>>();
  const jobsRead = async (_repo: string, ids: string[]) => ids.flatMap((id) => (typeof runs.get(id)?.["jobs_attempt"] === "number" ? [{ run_id: id, jobs_attempt: Number(runs.get(id)?.["jobs_attempt"]) }] : []));
  const source = githubSource({ http: (o.wrap ?? ((h) => h))(gh.http), now: o.now ?? (() => T), config: { ...config(), ...(o.warehouse ? { jobsRead } : {}) } }, o.tuning ?? { page: 1, window: 2 });
  let state: Record<string, Json> = {};
  const fetch = async (from: Parameters<typeof source.fetch>[1], mode: "live" | "history"): Promise<Page> => {
    const res: FetchResult = await source.fetch("velocity:o/r", from, mode, state);
    if (!("page" in res)) throw new Error(`fetch answered ${JSON.stringify(res)}`);
    for (const i of res.page.items) if (i.table === "wf_run" && i.row) runs.set(String(i.row["run_id"]), { ...runs.get(String(i.row["run_id"])), ...i.row });
    state = { ...state, ...res.page.state?.set };
    for (const k of res.page.state?.del ?? []) delete state[k];
    return res.page;
  };
  return { gh, prs, fetch, state: () => state, seed: (st: Record<string, Json>) => void (state = st) };
}
const windowStart = (q: string | undefined) => /updated:(\S+?)\.\./.exec(q ?? "")?.[1];

test("a live walk ending leaves the history walk's saved window, so a rejected history cursor resumes there", async () => {
  const s = setup();
  const range = { since: YEAR, until: iso(T) };
  // History: two pages (a window of two), then the next window starts at the newest change read.
  const first = await s.fetch(range, "history");
  const second = await s.fetch({ ...range, ...(first.next?.page ? { page: first.next.page } : {}) }, "history");
  expect(second.next?.page).toMatch(/^p\|2026-03-01T00:00:00Z\|1\|$/);
  const saved = s.state()["hist"];
  expect(saved).toEqual({ from: "2026-03-01T00:00:00Z" });
  // The pass's live walk runs to its end before history is read again.
  let page: string | undefined;
  for (let i = 0; i < 20; i++) {
    const p = await s.fetch({ since: iso(T - 2 * 3_600_000), ...(page ? { page } : {}) }, "live");
    page = p.next?.page;
    if (p.done) break;
  }
  expect(s.state()["hist"]).toEqual(saved);
  expect(s.state()["top"]).toBeUndefined();
  // The history cursor is rejected: the host drops the page, and the read starts at the saved window, not at the year's start.
  const before = s.gh.queries.length;
  await s.fetch(range, "history");
  expect(windowStart(String(s.gh.queries[before]?.vars["q"]))).toBe("2026-03-01T00:00:00Z");
  // A saved window outside a later walk's range (a resync of an earlier stretch) is ignored.
  const resync = { since: iso(T - 20 * 86_400_000), until: iso(T - 10 * 86_400_000) };
  const before2 = s.gh.queries.length;
  await s.fetch(resync, "history");
  expect(windowStart(String(s.gh.queries[before2]?.vars["q"]))).toBe(resync.since);
});

test("a rejected commits cursor resumes at the committed window's commits, not at its pull requests", async () => {
  const s = setup();
  const range = { since: YEAR, until: iso(T) };
  let from: Parameters<typeof s.fetch>[0] = range;
  // History until the commits phase has been entered (its first page is committed).
  for (let i = 0; i < 20 && !s.gh.queries.some((q) => q.document === "commits"); i++) {
    const p = await s.fetch(from, "history");
    from = { ...range, ...(p.next?.page ? { page: p.next.page } : {}) };
  }
  expect(s.state()["phase"]).toBe("r");
  // The host drops the page of a cursor GitHub rejected and reads again from the range, with no page.
  const before = s.gh.queries.length;
  await s.fetch(range, "history");
  expect(s.gh.queries[before]?.document).toBe("releases");
});

// What the host does with a walk: reads its pages, each from the cursor the last one returned.
async function drain(s: ReturnType<typeof setup>, range: { since: string; until?: string }, mode: "live" | "history") {
  const pages: Page[] = [];
  let page: string | undefined;
  for (let i = 0; i < 200; i++) {
    const p = await s.fetch({ ...range, ...(page ? { page } : {}) }, mode);
    pages.push(p);
    page = p.next?.page;
    if (p.done) return pages;
  }
  throw new Error("the walk did not end");
}
const rowsOf = (pages: Page[], table: string) => pages.flatMap((p) => p.items).filter((i) => i.table === table).map((i) => i.row ?? {});
const numbers = (pages: Page[]) => rowsOf(pages, "pr_stat").map((r) => r["pr_number"]).sort();

test("a search cut at its cap moves its window up instead of ending, and a window that cannot move fails", async () => {
  // Six pull requests a day apart, a search that lists three of what it counts.
  const dates = Array.from({ length: 6 }, (_, i) => `2026-06-0${i + 1}T00:00:00Z`);
  const s = setup({ tuning: { page: 1, window: 1000 }, dates, cap: 3 });
  const pages = await drain(s, { since: YEAR, until: iso(T) }, "history");
  expect(rowsOf(pages, "pr_stat").length).toBeGreaterThanOrEqual(6);
  expect(new Set(rowsOf(pages, "pr_stat").map((r) => r["pr_number"]))).toEqual(new Set([20, 21, 22, 23, 24, 25]));
  const same = setup({ tuning: { page: 1, window: 1000 }, dates: Array.from({ length: 6 }, () => "2026-06-01T00:00:00Z"), cap: 3 });
  await expect(drain(same, { since: YEAR, until: iso(T) }, "history")).rejects.toThrow(/cannot move/);
});

test("the coverage row: history writes what it finished and baselined at its end, only the live walk says how far it read", async () => {
  const s = setup();
  const pages = await drain(s, { since: YEAR, until: iso(T) }, "history");
  const cover = pages.flatMap((p, i) => p.items.filter((x) => x.table === "coverage_repo").map((x) => ({ i, row: x.row ?? {} })));
  const merged = Object.assign({}, ...cover.map((c) => c.row));
  expect(merged).toEqual({ repo: "o/r", prs_from: YEAR, prs_done: true, prs_read: "rows", commits_read: "empty", details_done: true, baselined: true });
  // Baselined is in the last page only: every part before it is read first.
  expect(cover.filter((c) => c.row["baselined"] === true).map((c) => c.i)).toEqual([pages.length - 1]);
  const live = await drain(s, { since: iso(T - 2 * 3_600_000) }, "live");
  const lived = Object.assign({}, ...live.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  expect(lived).toEqual({ repo: "o/r", commits_through: iso(T), releases_through: iso(T), deployments_through: iso(T), runs_through: iso(T) });
});

test("details_done waits for a walk that read every list whole", async () => {
  const s = setup();
  // A page of files GitHub says goes on, which the walk's own limit leaves partly read.
  s.gh.gql("pr_window", () => ({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: "PullRequest", number: 1, updatedAt: "2026-03-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", files: { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [] } }] } } }));
  s.gh.gql("pr_files", () => ({ data: { repository: { pullRequest: { files: { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [] } } } } }));
  const pages = await drain(s, { since: YEAR, until: iso(T) }, "history");
  const merged = Object.assign({}, ...pages.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  expect(merged).toMatchObject({ prs_done: true, baselined: true });
  expect(merged["details_done"]).toBeUndefined();
  // The walk's note of it goes with the walk.
  expect(s.state()["details_gap"]).toBeUndefined();
  expect(pages.some((p) => p.state?.set?.["details_gap"] === true)).toBe(true);
});

test("the rate reserve is read after the page's requests, so a low allowance pauses the scope", async () => {
  const low: (h: Http) => Http = (h) => async (req) => ({ ...(await h(req)), headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "100", "x-ratelimit-reset": String(Math.floor(T / 1000) + 90) } });
  const s = setup({ wrap: low });
  const p = await s.fetch({ since: YEAR, until: iso(T) }, "history");
  expect(p.yieldMs).toBe(90_000);
});

test("readAgain sends an edge failure again: a 502 then 200 returns the 200, three 502s return the last", async () => {
  let calls = 0;
  const recovered = await readAgain(async () => {
    calls++;
    return calls === 1 ? { status: 502, headers: {}, body: "" } : { status: 200, headers: {}, body: "ok" };
  });
  expect([recovered.status, recovered.body, calls]).toEqual([200, "ok", 2]);
  calls = 0;
  const failed = await readAgain(async () => ({ status: 502, headers: {}, body: `attempt-${++calls}` }));
  expect([failed.status, failed.body, calls]).toEqual([502, "attempt-3", 3]);
});

test("org: a search that answers incomplete results is read again, and its cursor does not move", async () => {
  const gh = fakeGithub();
  let incomplete = true;
  gh.set("/users/o", { type: "Organization" });
  gh.serve("/search/issues", () => ({ total_count: 0, incomplete_results: incomplete, items: [] }));
  const source = githubSource({ http: gh.http, now: () => T, config: config() });
  const from = { since: YEAR, until: iso(T), page: `s|${YEAR}|3` };
  const res: FetchResult = await source.fetch("org:o", from, "history", {});
  if (!("page" in res)) throw new Error("no page");
  expect(res.page).toMatchObject({ items: [], done: false, next: { page: `s|${YEAR}|3` } });
  expect(res.page.yieldMs).toBeGreaterThan(0);
  incomplete = false;
  const again: FetchResult = await source.fetch("org:o", from, "history", {});
  if (!("page" in again)) throw new Error("no page");
  expect(again.page.done).toBe(true);
});

const run = (id: number, o: { created: string; status?: string; branch?: string }) => ({ id, name: "CI", event: "push", head_sha: "a".repeat(40), head_branch: o.branch ?? "feature", pull_requests: [], run_attempt: 1, status: o.status ?? "completed", conclusion: o.status === "in_progress" ? null : "success", created_at: o.created, run_started_at: o.created, updated_at: o.created });
// The runs endpoint as GitHub filters it: `created` range, status, branch; newest first; `count` overrides what it says it counts.
function serveRuns(s: ReturnType<typeof setup>, runs: () => ReturnType<typeof run>[], count?: (from: string, to: string, n: number) => number) {
  const asked: string[] = [];
  s.gh.serve("/repos/o/r/actions/runs", (u) => {
    const [from = "", to = "9999"] = (u.searchParams.get("created") ?? "").split("..");
    if (!u.searchParams.get("branch")) asked.push(`${from}..${to}`);
    const found = runs().filter((r) => r.created_at >= from && r.created_at <= to && (!u.searchParams.get("status") || r.status === u.searchParams.get("status")) && (!u.searchParams.get("branch") || r.head_branch === u.searchParams.get("branch"))).sort((a, b) => b.created_at.localeCompare(a.created_at));
    return { total_count: count?.(from, to, found.length) ?? found.length, workflow_runs: found.slice((Number(u.searchParams.get("page") ?? 1) - 1) * Number(u.searchParams.get("per_page") ?? 30), Number(u.searchParams.get("page") ?? 1) * Number(u.searchParams.get("per_page") ?? 30)) };
  });
  return asked;
}

test("a run still in progress is read again until it completes, outside the creation window", async () => {
  const s = setup();
  let current = run(1, { created: "2026-11-30T00:00:00Z", status: "in_progress" });
  serveRuns(s, () => [current]);
  s.gh.serve("/repos/o/r/actions/runs/1", () => current);
  const first = await drain(s, { since: YEAR, until: iso(T) }, "history");
  expect(rowsOf(first, "wf_run").map((r) => r["status"])).toEqual(["in_progress"]);
  expect(s.state()["runs_open"]).toEqual(["1"]);
  // It finishes. A later live walk's window starts after its creation, so only the refresh can see it.
  current = run(1, { created: "2026-11-30T00:00:00Z" });
  const second = await drain(s, { since: iso(T - 2 * 3_600_000) }, "live");
  expect(rowsOf(second, "wf_run").map((r) => [r["run_id"], r["status"]])).toEqual([["1", "completed"]]);
  expect(s.state()["runs_open"]).toEqual([]);
});

test("a 502 on a run's jobs records the run's time as lost, and a later walk reads it again", async () => {
  const s = setup();
  serveRuns(s, () => [run(1, { created: "2026-11-20T00:00:00Z", branch: "main" }), run(2, { created: "2026-11-21T00:00:00Z", branch: "main" })]);
  s.gh.serve("/repos/o/r/actions/runs/1/attempts/1/jobs", () => ({ total_count: 1, jobs: [{ id: 11, name: "build", status: "completed", conclusion: "success" }] }));
  s.gh.serve("/repos/o/r/actions/runs/2/attempts/1/jobs", () => ({ total_count: 1, jobs: [{ id: 12, name: "test", status: "completed", conclusion: "success" }] }));
  let failing = true;
  s.gh.failures.push((req) => (failing && new URL(req.url).pathname === "/repos/o/r/actions/runs/2/attempts/1/jobs" ? { status: 502, headers: {}, body: "{}" } : undefined));
  const range = { since: YEAR, until: iso(T) };
  // The walk goes on past the run whose jobs it could not read: its time is recorded lost and the baseline is never claimed,
  // so one run's jobs endpoint cannot stall the whole walk.
  const first = await drain(s, range, "history");
  expect(new Set(rowsOf(first, "wf_job").map((r) => r["job_id"]))).toEqual(new Set(["11"]));
  expect(first.flatMap((p) => p.lost ?? []).map((l) => l.from)).toContain("2026-11-21T00:00:00Z");
  const cover = Object.assign({}, ...first.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  expect(cover).toMatchObject({ prs_done: true, details_done: true });
  expect(cover["baselined"]).toBeUndefined();
  // A later history walk reads the run again: its jobs and bookkeeping row land.
  failing = false;
  const later = await drain(s, range, "history");
  expect(new Set(rowsOf(later, "wf_job").map((r) => r["job_id"]))).toEqual(new Set(["11", "12"]));
  expect(new Set(rowsOf(later, "wf_run").filter((r) => r["jobs_attempt"] === 1).map((r) => r["run_id"]))).toEqual(new Set(["1", "2"]));
});

test("a run whose jobs stay unread records its time as lost, and the walk never claims its baseline", async () => {
  const s = setup();
  serveRuns(s, () => [run(1, { created: "2026-11-20T00:00:00Z", branch: "main" })]);
  s.gh.failures.push((req) => (new URL(req.url).pathname === "/repos/o/r/actions/runs/1/attempts/1/jobs" ? { status: 502, headers: {}, body: "{}" } : undefined));
  const range = { since: YEAR, until: iso(T) };
  const pages = await drain(s, range, "history");
  expect(pages.at(-1)?.done).toBe(true);
  expect(pages.flatMap((p) => p.lost ?? []).map((l) => l.from)).toContain("2026-11-20T00:00:00Z");
  const merged = Object.assign({}, ...pages.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  expect(merged["baselined"]).toBeUndefined();
});

test("a live walk keeps a run whose jobs went unread, and a later pass reads them by ID outside its window", async () => {
  const s = setup();
  const created = iso(T - 3 * 3_600_000);
  s.gh.serve("/repos/o/r/actions/runs/1", () => run(1, { created, branch: "main" }));
  serveRuns(s, () => [run(1, { created, branch: "main" })]);
  s.gh.serve("/repos/o/r/actions/runs/1/attempts/1/jobs", () => ({ total_count: 1, jobs: [{ id: 11, name: "build", status: "completed", conclusion: "success" }] }));
  let failing = true;
  s.gh.failures.push((req) => (failing && new URL(req.url).pathname === "/repos/o/r/actions/runs/1/attempts/1/jobs" ? { status: 502, headers: {}, body: "{}" } : undefined));
  // The run is inside the live window the walk lists, but its jobs read fails.
  const live = await drain(s, { since: iso(T - 5 * 3_600_000) }, "live");
  expect(live.at(-1)?.done).toBe(true);
  expect(rowsOf(live, "wf_job")).toEqual([]);
  // The run is kept for a later read, even though its creation window has passed and the live cursor has moved on.
  expect(s.state()["runs_open"]).toEqual(["1"]);
  failing = false;
  // A later live walk starts after the run was created: only the refresh reads it, by ID, and its jobs land.
  const later = await drain(s, { since: iso(T - 3_600_000) }, "live");
  expect(rowsOf(later, "wf_job").map((r) => r["job_id"])).toEqual(["11"]);
  expect(rowsOf(later, "wf_run").filter((r) => r["jobs_attempt"] === 1).map((r) => r["run_id"])).toEqual(["1"]);
  expect(s.state()["runs_open"]).toEqual([]);
});

test("a completed attempt's jobs are read once: a later walk skips it, reads a rerun's new attempt and retries a failed listing", async () => {
  const s = setup({ warehouse: true });
  const created = iso(T - 3_600_000);
  const runs = [run(1, { created, branch: "main" }), run(2, { created, branch: "main" }), run(3, { created, branch: "main" })];
  serveRuns(s, () => runs);
  for (const id of [1, 2, 3]) for (const attempt of [1, 2]) s.gh.serve(`/repos/o/r/actions/runs/${id}/attempts/${attempt}/jobs`, () => ({ total_count: 1, jobs: [{ id: id * 10 + attempt, name: "build", status: "completed", conclusion: "success" }] }));
  for (const id of [1, 2, 3]) s.gh.serve(`/repos/o/r/actions/runs/${id}`, () => runs[id - 1]);
  let failing = true;
  let refused = 0;
  s.gh.failures.push((req) => (failing && new URL(req.url).pathname === "/repos/o/r/actions/runs/3/attempts/1/jobs" ? (refused++, { status: 502, headers: {}, body: "{}" }) : undefined));
  const jobReads = () => s.gh.log.map((c) => /\/runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(c)?.slice(1).join("@")).filter(Boolean);
  const live = { since: iso(T - 2 * 3_600_000) };
  await drain(s, live, "live");
  expect(jobReads().sort()).toEqual(["1@1", "2@1"]);
  expect(refused).toBeGreaterThan(0);
  // Run 2 is rerun; run 3's jobs answer now. The next walk lists the same three runs inside its overlap.
  failing = false;
  runs[1] = { ...run(2, { created, branch: "main" }), run_attempt: 2 };
  const before = jobReads().length;
  const later = await drain(s, live, "live");
  expect(jobReads().slice(before).sort()).toEqual(["2@2", "3@1"]);
  expect(rowsOf(later, "wf_run").filter((r) => r["jobs_attempt"] !== undefined).map((r) => [r["run_id"], r["jobs_attempt"]]).sort()).toEqual([["2", 2], ["3", 1]]);
  // Every attempt is stored: a third walk reads no jobs.
  const settled = jobReads().length;
  await drain(s, live, "live");
  expect(jobReads().length).toBe(settled);
});

test("a run list over its 1000-result cap is split by date, newest half first, and every run is read once", async () => {
  const s = setup();
  const runs = ["2026-08-05", "2026-09-20", "2026-11-25"].map((d, i) => run(i + 1, { created: `${d}T00:00:00Z` }));
  // Whatever the range, GitHub counts more than it lists unless the range is under 20 days.
  const asked = serveRuns(s, () => runs, (from, to, n) => (Date.parse(to) - Date.parse(from) > 20 * 86_400_000 ? 1001 : n));
  const pages = await drain(s, { since: YEAR, until: iso(T) }, "history");
  expect(rowsOf(pages, "wf_run").map((r) => r["run_id"]).sort()).toEqual(["1", "2", "3"]);
  // The sub-windows that were read are disjoint.
  const read = asked.filter((r) => Date.parse(r.split("..")[1] ?? "") - Date.parse(r.split("..")[0] ?? "") <= 20 * 86_400_000).sort();
  for (let i = 1; i < read.length; i++) expect(Date.parse((read[i - 1] ?? "").split("..")[1] ?? "")).toBeLessThan(Date.parse((read[i] ?? "").split("..")[0] ?? ""));
  // A range that holds more than GitHub lists but cannot be split further fails loudly.
  const stuck = setup();
  serveRuns(stuck, () => runs, () => 1001);
  await expect(drain(stuck, { since: YEAR, until: iso(T) }, "history")).rejects.toThrow(/cannot be split/);
});

test("runs_through is the scan's upper bound as it began, not the clock of the page that ended it", async () => {
  let tick = 0;
  const s = setup({ now: () => T + 60_000 * tick++ });
  const runs = ["2026-08-05", "2026-11-25"].map((d, i) => run(i + 1, { created: `${d}T00:00:00Z` }));
  serveRuns(s, () => runs, (from, to, n) => (Date.parse(to) - Date.parse(from) > 100 * 86_400_000 ? 1001 : n));
  const live = await drain(s, { since: iso(T - 200 * 86_400_000) }, "live");
  const through = live.flatMap((p) => p.items).filter((x) => x.table === "coverage_repo" && x.row?.["runs_through"]).map((x) => x.row?.["runs_through"]);
  expect(through).toHaveLength(1);
  // The first page of the scan asked up to a time before the later pages' clocks.
  expect(Date.parse(String(through[0]))).toBeLessThan(T + 60_000 * (tick - 1));
});

test("a repo whose Actions can't be listed moves on without advancing its run coverage", async () => {
  const s = setup();
  s.gh.serve("/repos/o/r/actions/runs", () => {
    throw new Error("unused");
  });
  s.gh.failures.push((req) => (req.url.includes("/actions/runs") ? { status: 403, headers: {}, body: JSON.stringify({ message: "Resource not accessible" }) } : undefined));
  const live = await drain(s, { since: iso(T - 2 * 3_600_000) }, "live");
  const merged = Object.assign({}, ...live.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  expect(merged["runs_through"]).toBeUndefined();
  expect(merged["commits_through"]).toBe(iso(T));
});

test("a page refreshes at most twenty unfinished runs and queues the rest behind them", async () => {
  const s = setup();
  const ids = Array.from({ length: 25 }, (_, i) => String(i + 1));
  const asked: string[] = [];
  for (const id of ids) {
    s.gh.serve(`/repos/o/r/actions/runs/${id}`, () => {
      asked.push(id);
      return run(Number(id), { created: "2026-11-30T00:00:00Z", status: "in_progress" });
    });
  }
  s.gh.serve("/repos/o/r/actions/runs", () => ({ workflow_runs: [] }));
  s.seed({ runs_open: ids });
  const p = await s.fetch({ since: iso(T - 3_600_000), page: "w|" }, "live");
  expect(asked).toEqual(ids.slice(0, 20));
  expect(p.state?.set?.["runs_open"]).toEqual([...ids.slice(20), ...ids.slice(0, 20)]);
});

test("a node GitHub will not answer is read again, then recorded lost, and the readable page still lands", async () => {
  const s = setup();
  const good = { __typename: "PullRequest", number: 7, updatedAt: "2026-03-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", files: WHOLE, comments: WHOLE, reviewThreads: WHOLE };
  let broken = true;
  let reads = 0;
  s.gh.gql("pr_window", () => (broken
    ? (reads++, { data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null, good] } }, errors: [{ type: "INTERNAL", message: "timeout", path: ["search", "nodes", 0] }] })
    : { data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [good] } } }));
  const range = { since: YEAR, until: iso(T) };
  // The page is retried its bounded number of times, then its window is recorded lost: the readable pull request lands and the
  // walk completes without claiming the pull request phase done.
  const pages = await drain(s, range, "history");
  expect(reads).toBe(3);
  expect(numbers(pages)).toEqual([7]);
  expect(pages.flatMap((p) => p.lost ?? [])).toContainEqual(expect.objectContaining({ from: YEAR, to: iso(T) }));
  const merged = Object.assign({}, ...pages.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  expect(merged["prs_done"]).toBeUndefined();
  expect(merged["details_done"]).toBeUndefined();
  expect(merged["baselined"]).toBeUndefined();
  // Once GitHub answers again, a later walk reads the page and completes the baseline.
  broken = false;
  const later = await drain(s, range, "history");
  const mergedLater = Object.assign({}, ...later.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  expect(mergedLater).toMatchObject({ prs_done: true, details_done: true, baselined: true });
});

test("a live walk with an unread node keeps its watermark at the window, so the next walk lists it again", async () => {
  const s = setup();
  const good = { __typename: "PullRequest", number: 7, updatedAt: iso(T - 3_600_000), createdAt: "2026-01-01T00:00:00Z", files: WHOLE, comments: WHOLE, reviewThreads: WHOLE };
  s.gh.gql("pr_window", () => ({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null, good] } }, errors: [{ type: "INTERNAL", message: "timeout", path: ["search", "nodes", 0] }] }));
  const since = iso(T - 5 * 3_600_000);
  const pages = await drain(s, { since }, "live");
  expect(numbers(pages)).toEqual([7]);
  const next = pages.at(-1)?.next;
  // The cursor stays where it was (the read starts two hours behind its high), not moved up to now.
  expect(next && "high" in next ? next.high : undefined).toBe(iso(T - 3 * 3_600_000));
});

// A search that answers null (an unreadable page, whatever the error says) is unread, never a missing connection.
const NULLED = { errors: [{ type: "INTERNAL", message: "timeout" }] };
const EMPTY_PAGE = { data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
const NULL_PAGES: { name: string; mode: "history" | "live"; answer: (read: number) => unknown; reads?: number; lost?: boolean; baselined?: boolean }[] = [
  // The read is retried its bounded number of times inside the fetch; a still-null page is recorded lost rather than failed forever,
  // and the walk completes without claiming its pull requests done.
  { name: "a null search connection is retried, recorded lost, and the walk completes", mode: "history", answer: () => ({ data: { search: null }, ...NULLED }), reads: 3, lost: true },
  { name: "a null data is the same", mode: "history", answer: () => ({ data: null, ...NULLED }), reads: 3, lost: true },
  { name: "an answer that is null once is read again, and a healthy retry completes the walk", mode: "history", answer: (n) => (n === 1 ? { data: { search: null }, ...NULLED } : EMPTY_PAGE), reads: 2, baselined: true },
  { name: "a live walk keeps its watermark at the window", mode: "live", answer: () => ({ data: { search: null }, ...NULLED }) },
];
test.each(NULL_PAGES)("a null search page: $name", async ({ mode, answer, reads, lost, baselined }) => {
  const s = setup();
  let read = 0;
  s.gh.gql("pr_window", () => answer(++read));
  const live = mode === "live";
  const pages = await drain(s, live ? { since: iso(T - 5 * 3_600_000) } : { since: YEAR, until: iso(T) }, mode);
  if (reads) expect(read).toBe(reads);
  expect(pages.at(-1)?.done).toBe(true);
  const merged = Object.assign({}, ...pages.flatMap((p) => p.items.filter((x) => x.table === "coverage_repo").map((x) => x.row ?? {})));
  if (lost) {
    expect(pages.flatMap((p) => p.lost ?? [])).toContainEqual(expect.objectContaining({ from: YEAR, to: iso(T) }));
    expect(merged["prs_done"]).toBeUndefined();
    expect(s.state()).toEqual({});
  }
  if (baselined) expect(merged).toMatchObject({ prs_done: true, details_done: true, baselined: true });
  if (live) {
    // The cursor stays two hours behind its high, not moved up to now.
    const next = pages.at(-1)?.next;
    expect(next && "high" in next ? next.high : undefined).toBe(iso(T - 3 * 3_600_000));
  }
});

test("a file list shorter than the PR's file count was cut and replaces nothing", async () => {
  const s = setup();
  const cut = (changed: number) => ({ __typename: "PullRequest", number: 1, updatedAt: "2026-03-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", changedFiles: changed, files: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ path: "a", additions: 1, deletions: 0, changeType: "MODIFIED" }] }, comments: WHOLE, reviewThreads: WHOLE });
  let changed = 3;
  s.gh.gql("pr_window", () => ({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [cut(changed)] } } }));
  const replaces = (pages: Page[]) => pages.flatMap((p) => p.items).filter((i) => i.replace?.table === "pr_file");
  expect(replaces(await drain(s, { since: YEAR, until: iso(T) }, "history")).length).toBe(0);
  changed = 1;
  const live = await drain(s, { since: YEAR, until: iso(T) }, "live");
  expect(replaces(live).length).toBe(1);
});

test("the live cursor moves up to when the pull requests were read, with no pull request activity", async () => {
  const s = setup({ dates: [] });
  const since = iso(T - 5 * 3_600_000);
  const pages = await drain(s, { since }, "live");
  const next = pages.at(-1)?.next;
  expect(next && "high" in next ? next.high : undefined).toBe(iso(T));
});

test("a quiet repo's live walks cost no GraphQL once its lists are known empty, and a change is read at once", async () => {
  // Every answer says the budget is at the bulk floor once `low` is set.
  let low = false;
  const floor: (h: Http) => Http = (h) => async (req) => {
    const r = await h(req);
    return low ? { ...r, headers: { ...r.headers, "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "100", "x-ratelimit-reset": String(Math.floor(T / 1000) + 900) } } : r;
  };
  const s = setup({ dates: [], wrap: floor });
  const since = iso(T - 2 * 3_600_000);
  const walk = async () => {
    s.gh.queries.length = 0;
    s.gh.conditional.length = 0;
    s.gh.log.length = 0;
    return drain(s, { since }, "live");
  };
  // The first walk finds every window empty; the second asks each list's head, reads the windows again and keeps the heads.
  await walk();
  await walk();
  // From then on a walk is conditional reads GitHub answers 304, and its coverage and watermark still move to now. A 304 spends
  // nothing, so a budget at its floor does not hold the walk back.
  low = true;
  const quiet = await walk();
  low = false;
  expect(quiet.every((p) => p.yieldMs === undefined)).toBe(true);
  expect(s.gh.queries).toEqual([]);
  expect(s.gh.conditional.length).toBe(5);
  expect(s.gh.log.filter((l) => l.includes("created=")).length).toBe(0);
  const cover = Object.assign({}, ...rowsOf(quiet, "coverage_repo"));
  expect(cover).toMatchObject({ commits_through: iso(T), releases_through: iso(T), deployments_through: iso(T), runs_through: iso(T) });
  const next = quiet.at(-1)?.next;
  expect(next && "high" in next ? next.high : undefined).toBe(iso(T));
  // A pull request updated inside the overlap changes the head: the window is read, and its phase is no longer quiet.
  s.prs.push({ __typename: "PullRequest", number: 30, createdAt: since, updatedAt: iso(T - 60_000), files: WHOLE, comments: WHOLE, reviewThreads: WHOLE });
  const changed = await walk();
  expect(s.gh.queries.map((q) => q.document)).toEqual(["pr_window"]);
  expect(numbers(changed)).toEqual([30]);
  expect(Object.keys(s.state()["quiet"] ?? {}).sort()).toEqual(["c", "d", "r", "w"]);
});

test("a run that finishes outside the creation window has its jobs read when the refresh finds it", async () => {
  const s = setup();
  let current = run(1, { created: "2026-11-30T00:00:00Z", status: "in_progress", branch: "main" });
  serveRuns(s, () => [current]);
  s.gh.serve("/repos/o/r/actions/runs/1", () => current);
  s.gh.serve("/repos/o/r/actions/runs/1/attempts/1/jobs", () => ({ jobs: [{ id: 9, name: "build", status: "completed", conclusion: "success" }] }));
  await drain(s, { since: YEAR, until: iso(T) }, "history");
  current = run(1, { created: "2026-11-30T00:00:00Z", branch: "main" });
  const live = await drain(s, { since: iso(T - 2 * 3_600_000) }, "live");
  expect(rowsOf(live, "wf_job").map((r) => r["job_id"])).toEqual(["9"]);
  expect(rowsOf(live, "wf_run").some((r) => r["jobs_attempt"] === 1)).toBe(true);
});
