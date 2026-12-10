import { expect, test } from "bun:test";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";

// A read given a guessed repository name (one GitHub doesn't have, and no setting names) fails with the repositories and
// organizations the install's settings name, so the agent reads again by the right name. Synthetic data.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

test("a failed read on a repo the settings don't name lists the ones they do; a named repo or org fails as GitHub said", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_product_repo", "Acme-HQ/Product");
  await w.setting("github_repos", ["acme-hq/api"]);
  await w.setting("github_orgs", ["acme-labs"]);
  w.vendor.state.answer = () => ({ status: 404, body: { message: "Not Found" } });

  const guessed = await w.call("github_issue_read", { repo: "acmehq/product", number: 7 });
  expect(guessed).toMatchObject({ kind: "failed", error: expect.stringContaining("acmehq/product is not a repository this install names (it names the repositories Acme-HQ/Product, acme-hq/api; and the organizations acme-labs)") });
  // The forms people paste read as the same repository: an address with a trailing slash, `.git` or a branch tail, or a pull request's address.
  for (const input of [{ repo: "https://github.com/acmehq/product/", number: 7 }, { repo: "git@github.com:acmehq/product.git", number: 7 }, { repo: "acmehq/product", url: "https://www.github.com/acmehq/product/pull/7/files" }]) {
    expect(await w.call("github_issue_read", input)).toMatchObject({ kind: "failed", error: expect.stringContaining("acmehq/product is not a repository this install names") });
  }
  // An address beside a number that names another pull request is refused, not read as one of the two.
  expect(await w.call("github_issue_read", { repo: "https://github.com/acmehq/product/pull/7", number: 8 })).toMatchObject({ kind: "failed", error: expect.stringContaining("#7") });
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
