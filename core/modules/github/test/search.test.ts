import { expect, test } from "bun:test";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";

// A search that names no repo, org or user covers every owner the install watches, whichever agent asks. Synthetic data.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const q = (r: Seen) => new URL(`https://x${r.path}`).searchParams.get("q");

test("an unscoped search covers the watched owners, a scoped one is sent as asked, and an org blocked by SSO is left out and said", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_orgs", ["Acme"]);
  await w.setting("github_repos", ["beta/api", "acme/web"]);
  const asked: string[] = [];
  w.vendor.state.answer = (r) => {
    if (!r.path.startsWith("/search/issues")) return { status: 404, body: {} };
    const query = q(r) ?? "";
    asked.push(query);
    if (query.includes("user:beta")) return { status: 422, body: { message: "Validation Failed", errors: [{ message: "Access to the requested organization (beta) is blocked by SAML single sign-on." }] } };
    return { status: 200, body: { total_count: 0, items: [] } };
  };
  expect(await w.call("github_search_issues", { query: "is:pr is:open label:ship" })).toMatchObject({ kind: "ok", result: { scope: ["acme"], not_searched: [expect.stringContaining("beta")], total: 0 } });
  expect(asked).toEqual(["is:pr is:open label:ship user:acme user:beta", "is:pr is:open label:ship user:acme"]);
  asked.length = 0;
  const scoped = await w.call("github_search_issues", { query: "repo:other/x is:pr" });
  expect(scoped).toMatchObject({ kind: "ok", result: { total: 0 } });
  expect(JSON.stringify(scoped)).not.toContain("scope");
  expect(asked).toEqual(["repo:other/x is:pr"]);
  // A search GitHub timed out is marked incomplete, never passed as complete.
  const answer = w.vendor.state.answer;
  w.vendor.state.answer = (r, n) => (q(r) === "repo:other/x is:pr is:open" ? { status: 200, body: { total_count: 3, incomplete_results: true, items: [] } } : answer(r, n));
  expect(await w.call("github_search_issues", { query: "repo:other/x is:pr is:open" })).toMatchObject({ kind: "ok", result: { total: 3, incomplete_results: true, items: [] } });
  // A limit over the most a reply holds is read as that most, and the reply says more match.
  let sent = "";
  w.vendor.state.answer = (r) => {
    sent = r.path;
    return { status: 200, body: { total_count: 120, items: [] } };
  };
  expect(await w.call("github_search_issues", { query: "repo:other/x is:pr", limit: 100 })).toMatchObject({ kind: "ok", result: { total: 120, more: expect.stringContaining("narrow the query") } });
  expect(sent).toContain("per_page=50");
  w.vendor.state.answer = answer;
  // With only the blocked owner watched, nothing is searched, and never all of GitHub.
  await w.setting("github_orgs", []);
  await w.setting("github_repos", ["beta/api"]);
  asked.length = 0;
  expect(await w.call("github_search_issues", { query: "is:pr" })).toMatchObject({ kind: "ok", result: { scope: [], not_searched: [expect.stringContaining("beta")], total: 0, items: [] } });
  await w.setting("github_repos", []);
  expect(await w.call("github_search_issues", { query: "is:pr" })).toMatchObject({ kind: "ok", result: { scope: [], total: 0, note: expect.stringContaining("watches no GitHub organization") } });
  expect(asked).toEqual(["is:pr user:beta"]);
}, 120_000);
