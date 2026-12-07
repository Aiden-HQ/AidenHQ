import { afterEach, expect, test } from "bun:test";
import { CONN, githubWorld, type GithubWorld } from "../../../test/github-world.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";

// repo_create through the module's real worker against a fake GitHub (and the real apps-platform and ci modules, whose
// starter and template are the first commit): a new private repository in the fleet's org holds the app starter, one in
// another listed org is created and opted in to deleting merged branches only, and nothing is created over a repository
// that exists, outside the listed orgs, or under the product or instance repository's name. Synthetic data only.

let g: GithubWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");

async function world() {
  // Stand-ins for the two modules whose folders are the first commit: the real folders are read by seedFiles' own test.
  const w = await githubWorld({
    stubs: {
      "apps-platform": { manifest: "license: MIT", files: { "starter/README.md": "# starter\n", "starter/src/app.ts": "export {};\n", "starter/catalog.html": "<p>x</p>", "starter/src/catalog/a.tsx": "x", "starter/.gitattributes": "catalog.html export-ignore\nsrc/catalog export-ignore\n.gitattributes export-ignore\n" } },
      ci: { manifest: "license: MIT", files: { "template/.github/workflows/ci.yml": "name: ci\n", "template/README.md": "ci readme\n", "template/.gitattributes": "README.md export-ignore\n.gitattributes export-ignore\n" } },
    },
    publish: { instanceRepo: "partner/instance" },
  });
  await w.setting("github_fleet_org", "acme-agents");
  await w.setting("github_orgs", ["partner"]);
  await w.setting("github_product_repo", "acme/product");
  w.vendor.state.answer = (r) => {
    if (r.method === "GET" && /^\/repos\/[^/]+\/taken$/.test(path(r))) return { status: 200, body: { default_branch: "main" } };
    if (r.method === "GET") return { status: 404, body: { message: "Not Found" } };
    if (r.method === "POST" && /^\/orgs\/[^/]+\/repos$/.test(path(r))) return { status: 201, body: { default_branch: "trunk" } };
    if (path(r).endsWith("/git/trees")) return { status: 201, body: { sha: "1".repeat(40) } };
    if (path(r).endsWith("/git/commits")) return { status: 201, body: { sha: "2".repeat(40) } };
    return { status: 200, body: {} };
  };
  return w;
}

test("a fleet repository starts with the app starter and CI as its own first commit, and deletes merged branches", async () => {
  g = await world();
  expect(await g.call("repo_create", { repo: "acme-agents/tracker" })).toMatchObject({ kind: "ok" });
  const out = sent(g);
  expect(out.map((r) => `${r.method} ${path(r)}`)).toEqual([
    "POST /orgs/acme-agents/repos",
    "POST /repos/acme-agents/tracker/git/trees",
    "POST /repos/acme-agents/tracker/git/commits",
    "PATCH /repos/acme-agents/tracker/git/refs/heads/trunk",
    "PATCH /repos/acme-agents/tracker",
  ]);
  expect(json(out[0])).toEqual({ name: "tracker", private: true, auto_init: true });
  expect(json(out[4])).toEqual({ delete_branch_on_merge: true });
  const files = (json(out[1]).tree as { path: string }[]).map((f) => f.path);
  expect(files).toContain("README.md");
  expect(files).toContain(".github/workflows/ci.yml");
  // What `.gitattributes` export-ignore leaves out stays out.
  expect(files).not.toContain("catalog.html");
  expect(files.some((p) => p.startsWith("src/catalog"))).toBe(false);
  expect(json(out[2])).toMatchObject({ parents: [], tree: "1".repeat(40), message: expect.stringContaining("app starter and CI") });
  expect(json(out[3])).toEqual({ sha: "2".repeat(40), force: true });
}, 90_000);

test("a repository in another listed org, or a bare name, is created without a seed where it is not the fleet's", async () => {
  g = await world();
  expect(await g.call("repo_create", { repo: "partner/tracker" })).toMatchObject({ kind: "ok" });
  expect(sent(g).map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /orgs/partner/repos", "PATCH /repos/partner/tracker"]);
  // A bare name goes in the fleet org, seed and all.
  expect(await g.call("repo_create", { repo: "bare-one" })).toMatchObject({ kind: "ok" });
  expect(sent(g).slice(2).map((r) => path(r))).toContain("/orgs/acme-agents/repos");
}, 90_000);

test("nothing is created over a repository that exists, outside the listed orgs, or as the product or instance repository", async () => {
  g = await world();
  const refused = (repo: string, why: string) => g?.call("repo_create", { repo }).then((r) => expect(r).toMatchObject({ kind: "refused", why: expect.stringContaining(why) }));
  await refused("acme-agents/taken", "already exists");
  await refused("stranger/tracker", "outside the orgs");
  await refused("acme-agents/Bad_Name", "isn't a new repository's name");
  await g.setting("github_product_repo", "partner/product");
  await refused("partner/product", "product repository");
  await refused("partner/instance", "instance repository");
  expect(sent(g)).toEqual([]);
  void CONN;
}, 90_000);
