import type { HostApi } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import type { GitHub } from "../src/client.ts";
import { linkedState, ownReviews } from "../src/linked.ts";
import { reads } from "../src/reads.ts";

// `linked:state`: the pull requests a task links to, as the connected account sees them. Legacy's review guards: only a submitted
// review counts, only the account's own, and never one the code review module posted through that account.

const PR12 = "https://github.com/acme/app/pull/12";
const named: unknown[] = [];
const ctx = (ms = 60_000) => ({ call: { deadline: () => Date.now() + ms }, host: async (fn: string, args: unknown) => (named.push([fn, args]), {}) }) as unknown as HostApi;
const gh = (answers: Record<string, unknown>, seen: string[] = []): GitHub =>
  ({
    get: async (path: string) => {
      seen.push(path);
      const a = answers[path];
      if (a === undefined) throw new Error(`404 ${path}`);
      return a;
    },
  }) as unknown as GitHub;

test("the account's own submitted reviews, the latest of each state, never a pending one or the code review module's", () => {
  const r = (state: string, at: string | null, login = "Owner", body = "") => ({ state, submitted_at: at, body, user: { login } });
  expect(
    ownReviews(
      [
        r("COMMENTED", "2026-11-21T09:00:00Z"),
        r("APPROVED", "2026-11-21T10:00:00Z"),
        r("COMMENTED", "2026-11-21T11:00:00Z"),
        r("APPROVED", null),
        r("CHANGES_REQUESTED", "2026-11-21T12:00:00Z", "someone-else"),
        r("APPROVED", "2026-11-21T13:00:00Z", "owner", "<!-- aidenhq-review-run: r1 -->\nlooks fine"),
      ],
      "owner",
    ),
  ).toEqual([{ state: "commented", at: "2026-11-21T11:00:00Z" }, { state: "approved", at: "2026-11-21T10:00:00Z" }]);
});

test("a task's pull requests come back with state, merge or close time and the owner's reviews; other addresses are left out", async () => {
  const seen: string[] = [];
  const api = gh(
    {
      "/user": { login: "owner" },
      "/repos/acme/app/pulls/12": { state: "closed", merged_at: "2026-11-21T09:00:00Z", closed_at: "2026-11-21T09:00:00Z" },
      "/repos/acme/app/pulls/12/reviews": [{ state: "APPROVED", submitted_at: "2026-11-20T09:00:00Z", body: "", user: { login: "owner" } }],
      "/repos/acme/app/pulls/13": { state: "open", merged_at: null, closed_at: null },
      "/repos/acme/app/pulls/13/reviews": [],
      "/repos/acme/app/pulls/14": { state: "closed", merged_at: null, closed_at: "2026-11-22T09:00:00Z" },
      "/repos/acme/app/pulls/14/reviews": [],
    },
    seen,
  );
  const out = await linkedState(
    { tasks: [{ task: 7, links: [PR12, "https://example.com/doc", "https://github.com/acme/app/pull/13", "https://github.com/acme/app/issues/5"] }, { task: 8, links: ["https://github.com/acme/app/pull/14", "https://github.com/acme/app/pull/99"] }] },
    api,
    ctx(),
  );
  expect(out).toEqual({
    tasks: [
      { task: 7, items: [{ url: PR12, state: "merged", merged_at: "2026-11-21T09:00:00Z", closed_at: "2026-11-21T09:00:00Z", reviews: [{ state: "approved", at: "2026-11-20T09:00:00Z" }] }, { url: "https://github.com/acme/app/pull/13", state: "open" }] },
      // #99 could not be read (gone, or no access): named unread, the slice stays.
      { task: 8, items: [{ url: "https://github.com/acme/app/pull/14", state: "closed", closed_at: "2026-11-22T09:00:00Z" }], unread: ["https://github.com/acme/app/pull/99"] },
    ],
  });
  // The account is read once for the whole slice, and its login is kept as the account's own name (a connection that predates the report gets it too).
  expect(seen.filter((p) => p === "/user")).toHaveLength(1);
  expect(named).toEqual([["account.identify", { identity: "owner" }]]);
});

test("at most 3 pull requests a task are read, and none past the call's deadline", async () => {
  const seen: string[] = [];
  const links = [1, 2, 3, 4, 5].map((n) => `https://github.com/acme/app/pull/${n}`);
  const answers: Record<string, unknown> = { "/user": { login: "owner" } };
  for (const n of [1, 2, 3, 4, 5]) Object.assign(answers, { [`/repos/acme/app/pulls/${n}`]: { state: "open", merged_at: null, closed_at: null }, [`/repos/acme/app/pulls/${n}/reviews`]: [] });
  expect((await linkedState({ tasks: [{ task: 1, links }] }, gh(answers, seen), ctx())).tasks[0]?.items).toHaveLength(3);
  seen.length = 0;
  expect(await linkedState({ tasks: [{ task: 1, links }] }, gh(answers, seen), ctx(7_000))).toEqual({ tasks: [{ task: 1, items: [], skipped: links.slice(0, 3) }] });
  expect(seen).toEqual([]);
});

test("the connection check (github_whoami) hands the login to the kernel as the account's own name, and a failed hand-over does not fail the check", async () => {
  const sent: unknown[] = [];
  const host = (fail: boolean) => ({ call: { deadline: () => Date.now() + 60_000 }, host: async (fn: string, args: unknown) => (sent.push([fn, args]), fail ? Promise.reject(new Error("no")) : {}) }) as unknown as HostApi;
  const api = gh({ "/user": { login: "octo-owner" } });
  expect(await reads["github_whoami"]!.run({}, { gh: api, ctx: host(false) })).toEqual({ login: "octo-owner" });
  expect(sent).toEqual([["account.identify", { identity: "octo-owner" }]]);
  expect(await reads["github_whoami"]!.run({}, { gh: api, ctx: host(true) })).toEqual({ login: "octo-owner" });
});

test("a pull request address copied from a tab or a permalink is still that pull request, and an approval on a later page of reviews counts", async () => {
  const seen: string[] = [];
  const files = `${PR12}/files#diff-abc`;
  const page = (n: number) => Array.from({ length: n }, (_, i) => ({ state: "COMMENTED", submitted_at: `2026-11-20T${String(i % 24).padStart(2, "0")}:00:00Z`, body: "", user: { login: "someone" } }));
  const api = {
    get: async (path: string, query?: Record<string, number>) => {
      seen.push(`${path}?${query?.["page"] ?? ""}`);
      if (path === "/user") return { login: "owner" };
      if (path === "/repos/acme/app/pulls/12") return { state: "open", merged_at: null, closed_at: null };
      return query?.["page"] === 1 ? page(100) : [{ state: "APPROVED", submitted_at: "2026-11-21T09:00:00Z", body: "", user: { login: "owner" } }];
    },
  } as unknown as GitHub;
  const out = await linkedState({ tasks: [{ task: 3, links: [files] }] }, api, ctx());
  expect(out.tasks[0]?.items).toEqual([{ url: files, state: "open", reviews: [{ state: "approved", at: "2026-11-21T09:00:00Z" }] }]);
  expect(seen.filter((p) => p.includes("/reviews"))).toEqual(["/repos/acme/app/pulls/12/reviews?1", "/repos/acme/app/pulls/12/reviews?2"]);
});

test("a list of reviews that goes past the pages read leaves the link unread, never a complete list", async () => {
  const api = { get: async (path: string) => (path === "/user" ? { login: "owner" } : path.endsWith("/reviews") ? Array.from({ length: 100 }, () => ({ state: "COMMENTED", submitted_at: "2026-11-20T00:00:00Z", body: "", user: { login: "x" } })) : { state: "open", merged_at: null, closed_at: null }) } as unknown as GitHub;
  expect((await linkedState({ tasks: [{ task: 3, links: [PR12] }] }, api, ctx())).tasks).toEqual([{ task: 3, items: [], unread: [PR12] }]);
});
