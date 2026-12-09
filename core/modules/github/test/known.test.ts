import { afterAll, expect, test } from "bun:test";
import { githubPool, type GithubWorld } from "../../../test/github-world.ts";

// A read given a guessed repository name (one GitHub doesn't have, and no setting names) fails with the repositories and
// organizations the install's settings name, so the agent reads again by the right name. Synthetic data.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = githubPool();
afterAll(() => pool.closeAll(), 30_000);

test("a failed read on a repo the settings don't name lists the ones they do; a named repo or org fails as GitHub said", async () => {
  g = await pool.get("bare");
  const w = g;
  await w.setting("github_product_repo", "Acme-HQ/Product");
  await w.setting("github_repos", ["acme-hq/api"]);
  await w.setting("github_orgs", ["acme-labs"]);
  w.vendor.state.answer = () => ({ status: 404, body: { message: "Not Found" } });

  const guessed = await w.call("github_issue_read", { repo: "acmehq/product", number: 7 });
  expect(guessed).toMatchObject({ kind: "failed", error: expect.stringContaining("acmehq/product is not a repository this install names (it names the repositories Acme-HQ/Product, acme-hq/api; and the organizations acme-labs)") });
  // A URL is the repository the read used, whatever `repo` says; a search names it with `repo:`.
  expect(await w.call("github_issue_read", { url: "https://github.com/acmehq/product/pull/7", repo: "Acme-HQ/Product" })).toMatchObject({ kind: "failed", error: expect.stringContaining("acmehq/product is not a repository this install names") });
  expect(await w.call("github_search_issues", { query: "repo:acmehq/product is:pr" })).toMatchObject({ kind: "failed", error: expect.stringContaining("acmehq/product is not a repository this install names") });

  // Named in any case (GitHub's names are case-insensitive), or in a named org: GitHub's own answer, with no list.
  for (const repo of ["acme-hq/product", "Acme-Labs/tools"]) {
    const r = await w.call("github_issue_read", { repo, number: 7 });
    expect(r).toMatchObject({ kind: "failed" });
    expect(JSON.stringify(r)).not.toContain("not a repository this install names");
  }
}, 120_000);
