import type { FetchResult, Json, Page } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { githubSource } from "../src/source.ts";
import { config, fakeGithub } from "./fake-github.ts";

const T = Date.parse("2026-12-01T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const YEAR = iso(T - 365 * 86_400_000);

// A repo's pull requests across the year, served by the window a search names, a page of one at a time.
function setup() {
  const gh = fakeGithub();
  const prs = ["2026-02-01", "2026-03-01", "2026-05-01", "2026-08-01"].map((d, i) => ({ __typename: "PullRequest", number: 20 + i, createdAt: "2026-01-01T00:00:00Z", updatedAt: `${d}T00:00:00Z` }));
  gh.gql("pr_window", (v) => {
    const m = /updated:(?:>=(\S+)|(\S+?)\.\.(\S+))/.exec(String(v["q"]));
    const from = m?.[1] ?? m?.[2] ?? "";
    const to = m?.[3] ?? "9999";
    const list = prs.filter((p) => p.updatedAt >= from && p.updatedAt <= to);
    const off = Number(v["after"] ?? 0);
    const end = Math.min(list.length, off + Number(v["first"]));
    return { data: { search: { pageInfo: { hasNextPage: end < list.length, endCursor: String(end) }, nodes: list.slice(off, end) } } };
  });
  const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  gh.serve("/repos/o/r/actions/runs", () => ({ workflow_runs: [] }));
  gh.gql("commits", () => ({ data: { repository: { defaultBranchRef: { target: { history: empty } } } } }));
  gh.gql("releases", () => ({ data: { repository: { releases: empty } } }));
  gh.gql("deployments", () => ({ data: { repository: { deployments: empty } } }));
  gh.set("/repos/o/r", { full_name: "o/r", default_branch: "main" });
  const source = githubSource({ http: gh.http, now: () => T, config: config() }, { page: 1, window: 2 });
  let state: Record<string, Json> = {};
  const fetch = async (from: Parameters<typeof source.fetch>[1], mode: "live" | "history"): Promise<Page> => {
    const res: FetchResult = await source.fetch("velocity:o/r", from, mode, state);
    if (!("page" in res)) throw new Error(`fetch answered ${JSON.stringify(res)}`);
    state = { ...state, ...res.page.state?.set };
    for (const k of res.page.state?.del ?? []) delete state[k];
    return res.page;
  };
  return { gh, fetch, state: () => state };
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
