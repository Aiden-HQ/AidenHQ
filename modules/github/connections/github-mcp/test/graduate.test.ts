import { expect, it } from "bun:test";
import { graduate } from "../src/graduate.js";

const REPO = "acme/distro";
const RUN = "https://github.com/acme/distro/actions/runs/900";
const PRODUCT = "acme/product";
const KERNEL = "c".repeat(40);

/** GitHub as the graduation check reads it: a latest release, a pending candidate, its tag run and the last graduation run. */
function github(o: { candidateBody?: string; gradJobs?: { name: string; conclusion: string }[]; gradConclusion?: string; tagConclusion?: string; older?: boolean; olderRejectedBy?: boolean; moved?: boolean; noIssue?: boolean; oldIssue?: boolean; prefixIssue?: boolean; retrying?: boolean; graduated?: boolean } = {}) {
  const patched: unknown[] = [];
  const posted: { path: string; body: any }[] = [];
  const releases = [
    { id: 1, tag_name: "2026.11.20", prerelease: false, draft: false, body: "" },
    ...(o.older ? [{ id: 3, tag_name: "2026.11.21", prerelease: true, draft: false, body: "", published_at: "2026-11-21T00:00:00Z" }] : []),
    // An older cut the same run rejected: the run was its, not the candidate's.
    ...(o.olderRejectedBy ? [{ id: 4, tag_name: "2026.11.21", prerelease: true, draft: false, body: `graduation: failed ${RUN}\n`, published_at: "2026-11-21T00:00:00Z" }] : []),
    { id: 2, tag_name: "2026.11.22", prerelease: true, draft: false, published_at: "2026-11-22T00:00:00Z", body: o.candidateBody ?? `Tested: {"ci_run":"https://github.com/acme/distro/actions/runs/500","suites":["product-ci"]}` },
  ];
  const routes: Record<string, unknown> = {
    [`/repos/${REPO}/releases?per_page=100&page=1`]: releases,
    [`/repos/${REPO}/releases/latest`]: o.graduated ? { ...releases.at(-1), prerelease: false, body: `${releases.at(-1)!.body}\n\ngraduated by hand: ${RUN} failed before the candidate stage\n` } : releases[0],
    ...(o.graduated ? { [`/repos/${REPO}/releases/tags/2026.11.22`]: { ...releases.at(-1), prerelease: false, body: `${releases.at(-1)!.body}\n\ngraduated by hand: ${RUN} failed before the candidate stage\n` } } : {}),
    [`/repos/${REPO}/contents/releases/2026.11.22.json?ref=2026.11.22`]: { content: Buffer.from(JSON.stringify({ release: "2026.11.22", kernel: KERNEL })).toString("base64") },
    [`/repos/${REPO}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`]: [{ number: 7, title: "Graduation of 2026.11.22 didn't finish", user: { login: "github-actions[bot]" } }, { number: 8, title: "Graduation of 2026.11.23 didn't finish", user: { login: "someone" } }],
    [`/repos/${REPO}/actions/runs/500`]: { path: ".github/workflows/release.yml", head_branch: "2026.11.22", head_sha: "a".repeat(40), status: "completed", conclusion: o.tagConclusion ?? "success" },
    [`/repos/${REPO}/git/ref/tags/2026.11.22`]: { object: { type: "tag", sha: "t".repeat(40) } },
    [`/repos/${REPO}/git/tags/${"t".repeat(40)}`]: { object: { type: "commit", sha: o.moved ? "b".repeat(40) : "a".repeat(40) } },
    [`/repos/${REPO}/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100`]: o.noIssue ? [] : [{ title: "Graduation of 2026.11.22 didn't finish", body: `2026.11.22 wasn't graduated or rejected.\n\nRun: ${o.oldIssue ? "https://github.com/acme/distro/actions/runs/800" : o.prefixIssue ? `${RUN}1` : RUN}` }],
    [`/repos/${REPO}/actions/runs/500/jobs?per_page=100`]: { jobs: [{ name: "publish", conclusion: "success" }] },
    [`/repos/${REPO}`]: { default_branch: "main" },
    [`/repos/${REPO}/actions/workflows/graduate.yml/runs?branch=main&per_page=1`]: { workflow_runs: [o.retrying ? { id: 901, status: "in_progress" } : { id: 900, html_url: RUN, status: "completed", conclusion: o.gradConclusion ?? "failure", created_at: "2026-11-23T00:00:00Z" }] },
    [`/repos/${REPO}/actions/runs/900/jobs?per_page=100`]: { jobs: o.gradJobs ?? [{ name: "select", conclusion: "success" }, { name: "test", conclusion: "failure" }, { name: "reject", conclusion: "success" }] },
  };
  const rest = async (method: string, path: string, body?: unknown) => {
    if (method === "PATCH" && path.includes("/releases/")) return (patched.push({ path, body }), { status: 200, body: {} });
    if (method === "PATCH") return (posted.push({ path, body }), { status: 200, body: {} });
    if (method === "POST") return (posted.push({ path, body }), { status: 201, body: { html_url: "https://github.com/acme/product/releases/tag/2026.11.22" } });
    if (path === `/repos/${REPO}/releases/latest` && patched.length) return { status: 200, body: { tag_name: "2026.11.22" } }; // after the promotion
    return path in routes ? { status: 200, body: routes[path] } : { status: 404, body: {} };
  };
  return { rest, patched, posted, product: { repo: PRODUCT, rest } };
}

it("graduates the next candidate when its release run passed and graduation failed before the candidate stage", async () => {
  const g = github();
  expect(await graduate(g.rest, REPO, "2026.11.22", g.product)).toEqual({ graduated: "2026.11.22", repo: REPO, because: RUN, product_release: "https://github.com/acme/product/releases/tag/2026.11.22" });
  expect(g.patched).toHaveLength(1);
  expect(g.patched[0]).toMatchObject({ path: `/repos/${REPO}/releases/2`, body: { prerelease: false, make_latest: "true" } });
});

it("finishes what promote and mirror do: closes the graduation's issues and publishes the product release", async () => {
  const g = github();
  await graduate(g.rest, REPO, "2026.11.22", g.product);
  expect(g.posted.filter((c) => c.path.includes("/issues/"))).toHaveLength(2); // its comment and close, on the bot's issue only
  const rel = g.posted.find((c) => c.path === `/repos/${PRODUCT}/releases`)!;
  expect(rel.body).toMatchObject({ tag_name: "2026.11.22", name: "AidenHQ 2026.11.22", target_commitish: KERNEL, make_latest: "true" });
  expect(rel.body.body).not.toMatch(/Tested:|graduated by hand/);
});

it("finishes a release already graduated by hand, and refuses without a product repo", async () => {
  const g = github({ graduated: true });
  await graduate(g.rest, REPO, "2026.11.22", g.product);
  expect(g.patched).toHaveLength(0);
  expect(g.posted.some((c) => c.path === `/repos/${PRODUCT}/releases`)).toBe(true);
  const h = github();
  await expect(graduate(h.rest, REPO, "2026.11.22", { repo: "", rest: h.rest })).rejects.toThrow(/no product repo/);
  expect(h.patched).toHaveLength(0);
});

it("refuses when the candidate's own checks failed, it never finished, its release run failed, graduation didn't fail, or it isn't next", async () => {
  const cases = [
    github({ candidateBody: `Tested: {"ci_run":"https://github.com/acme/distro/actions/runs/500"}\n\ngraduation: failed ${RUN}\n` }),
    github({ candidateBody: `Tested: {"ci_run":"https://github.com/acme/distro/actions/runs/500"}\n\ngraduation: incomplete ${RUN}\n` }),
    github({ tagConclusion: "failure" }),
    github({ gradConclusion: "success" }),
    github({ gradJobs: [{ name: "select", conclusion: "success" }, { name: "test", conclusion: "failure" }, { name: "reject", conclusion: "failure" }] }),
    github({ older: true }),
    github({ candidateBody: "no tested line" }),
    github({ olderRejectedBy: true }),
    github({ moved: true }),
    github({ noIssue: true }),
    github({ oldIssue: true }),
    github({ prefixIssue: true }), // run 9001's issue is not run 900's
    github({ retrying: true }), // a newer run still going may judge the candidate itself
    github({ gradJobs: [{ name: "select", conclusion: "failure" }, { name: "reject", conclusion: "skipped" }] }), // selection failed: no verdict (it also checks the candidate's assets)
  ];
  for (const g of cases) await expect(graduate(g.rest, REPO, "2026.11.22", g.product)).rejects.toThrow();
  expect(cases.every((g) => g.patched.length === 0)).toBe(true);
  await expect(graduate(github().rest, REPO, "2026.11.20", github().product)).rejects.toThrow(/isn't a published pre-release/);
});
