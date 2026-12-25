import { expect, test } from "bun:test";
import { sharedGithub, CONN, type GithubWorld } from "../../../test/github-world.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { until } from "../../../test/until.ts";
import { upsertMarketplace } from "../src/share.ts";

// publish_module through the module's real worker against a fake GitHub: the owner's previewed files become one commit on
// the tip he previewed (the module's folder exactly the preview, its marketplace.json entry added), never over a moved
// branch, someone else's folder or entry, or the product or instance repository. Filed by the owner's own save. Synthetic data only.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const TIP = "a".repeat(40);
const TREE = "b".repeat(40);
const SOURCE = "c".repeat(40);
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");

type Dest = { tip?: string; tree?: { path: string; type: string }[]; market?: string };
async function world(d: Dest = {}) {
  const w = await pool("w7d3ebc", { publish: { instanceRepo: "me/instance" } });
  await w.setting("github_product_repo", "acme/product");
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (r.method === "GET" && p === "/repos/me/market") return { status: 200, body: { private: false, node_id: "R_1" } };
    if (r.method === "GET" && p === "/repos/me/market/git/ref/heads/main") return { status: 200, body: { object: { sha: d.tip ?? TIP } } };
    if (r.method === "GET" && p === `/repos/me/market/git/commits/${TIP}`) return { status: 200, body: { tree: { sha: TREE } } };
    if (r.method === "GET" && p === `/repos/me/market/git/trees/${TIP}`) return { status: 200, body: { tree: d.tree ?? [] } };
    if (r.method === "GET" && p === "/repos/me/market/contents/marketplace.json") return { status: 200, body: { encoding: "base64", content: Buffer.from(d.market ?? "").toString("base64") } };
    if (r.method === "GET" && /^\/repos\/(me|acme|me)\/(product|instance)$/.test(p)) return { status: 200, body: {} };
    if (r.method === "GET") return { status: 404, body: { message: "Not Found" } };
    if (p.endsWith("/git/trees")) return { status: 201, body: { sha: "1".repeat(40) } };
    if (p.endsWith("/git/commits")) return { status: 201, body: { sha: "2".repeat(40) } };
    return { status: 200, body: {} };
  };
  return w;
}

// The owner's own save: no agent is granted the tool.
const share = (w: GithubWorld, over: Record<string, unknown> = {}) =>
  w.h.core.writes.ownerWrite(w.h.ws, {
    connection: CONN,
    tool: "publish_module",
    args: { repo: "me/market", ref: "main", base: TIP, source: SOURCE, module: "notes", files: [{ path: "manifest.yaml", text: "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\n" }, { path: "agents/a/AGENTS.md", text: "hi\n" }], ...over },
    user: w.h.ownerId,
    key: `t:${Math.random()}`,
  });

test("the previewed files and a marketplace entry become one GitHub-made commit bound to the previewed tip, with the folder exactly the preview", async () => {
  g = await world({ tree: [{ path: "notes/old.md", type: "blob" }, { path: "notes/manifest.yaml", type: "blob" }, { path: "other/x.md", type: "blob" }, { path: "marketplace.json", type: "blob" }], market: JSON.stringify({ plugins: [{ name: "notes", source: "./notes" }] }) });
  expect(await share(g)).toMatchObject({ kind: "ok" });
  const out = sent(g);
  expect(out.map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /graphql"]);
  const input = (json(out[0]).variables as { input: Record<string, unknown> }).input;
  // Compare-and-swap, and signed where the branch's rules require it: GitHub makes the commit, only while the branch is at the previewed tip.
  expect(input).toMatchObject({ branch: { repositoryNameWithOwner: "me/market", branchName: "main" }, expectedHeadOid: TIP });
  const changes = input.fileChanges as { additions: { path: string; contents: string }[]; deletions: { path: string }[] };
  expect(changes.additions.map((f) => [f.path, Buffer.from(f.contents, "base64").toString()])).toEqual([["notes/manifest.yaml", "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\n"], ["notes/agents/a/AGENTS.md", "hi\n"]]);
  expect(changes.deletions).toEqual([{ path: "notes/old.md" }]);
}, 90_000);

test("a branch that moves after the check is a confirmed failure, never an unknown write, and an executable at a previewed path refuses", async () => {
  g = await world({ tree: [{ path: "notes/manifest.yaml", type: "blob", mode: "100755" } as { path: string; type: string }, { path: "marketplace.json", type: "blob" }], market: JSON.stringify({ plugins: [{ name: "notes", source: "./notes" }] }) });
  expect(await share(g)).toMatchObject({ kind: "refused", why: expect.stringContaining("executable file or link") });
  g = await world();
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => (path(r) === "/graphql" ? { status: 200, body: '{"data":{"createCommitOnBranch":null},"errors":[{"message":"Expected branch to point to the head"}]}' } : answer(r, n));
  expect(await share(g)).toMatchObject({ kind: "failed" });
}, 90_000);

test("a repository with no marketplace.json gets one listing the module", async () => {
  g = await world();
  expect(await share(g)).toMatchObject({ kind: "ok" });
  const adds = ((json(sent(g)[0]).variables as { input: { fileChanges: { additions: { path: string; contents: string }[] } } }).input.fileChanges.additions);
  expect(JSON.parse(Buffer.from(adds.find((t) => t.path === "marketplace.json")?.contents ?? "", "base64").toString() || "null")).toEqual({ plugins: [{ name: "notes", source: "./notes" }] });
}, 90_000);

test("nothing is shared over a moved branch, someone else's folder or entry, a missing branch, or the product or instance repository", async () => {
  g = await world({ tip: "d".repeat(40) });
  const refused = async (over: Record<string, unknown>, why: string) => expect(await share(g!, over)).toMatchObject({ kind: "refused", why: expect.stringContaining(why) });
  await refused({}, "moved since the preview");
  await refused({ ref: "nope" }, "has no branch");
  await refused({ repo: "acme/product" }, "product repository");
  await refused({ repo: "me/instance" }, "instance repository");
  await refused({ repo: "local/x" }, "on this server");
  g.vendor.state.answer = ((prev) => (r: Seen, n: number) => (r.method === "GET" && path(r) === "/repos/me/market" ? { status: 200, body: { private: true } } : prev(r, n)))(g.vendor.state.answer);
  await refused({}, "not a public repository");
  g = await world({ tree: [{ path: "notes/a.md", type: "blob" }, { path: "marketplace.json", type: "blob" }], market: JSON.stringify({ plugins: [{ name: "other", source: "./other" }] }) });
  await refused({}, "doesn't list as this module");
  g = await world({ tree: [{ path: "marketplace.json", type: "tree" }] });
  await refused({}, "folder or submodule named marketplace.json");
  g = await world({ tree: [{ path: "notes", type: "commit" }] });
  await refused({}, "named notes where the module's folder goes");
  g = await world({ tree: [{ path: "marketplace.json", type: "blob" }], market: JSON.stringify({ plugins: [{ name: "notes", source: "./elsewhere" }] }) });
  await refused({}, "from another source");
  expect(sent(g)).toEqual([]);
}, 120_000);

test("filed by an agent (were it ever granted) a share waits on the owner's card and sends nothing", async () => {
  g = await world();
  void g.call("publish_module", { repo: "me/market", ref: "main", base: TIP, source: SOURCE, module: "notes", files: [{ path: "manifest.yaml", text: "x" }] }).catch(() => undefined);
  const w = g;
  await until("the owner's card", async () => (await w.h.q("select 1 from core.decisions where state = 'pending'")).length > 0 || undefined, 20_000);
  expect(sent(g)).toEqual([]);
}, 90_000);

test("upsertMarketplace lists a module once and never overwrites another source", () => {
  expect(JSON.parse(upsertMarketplace(undefined, "a"))).toEqual({ plugins: [{ name: "a", source: "./a" }] });
  const listed = upsertMarketplace(undefined, "a");
  expect(upsertMarketplace(listed, "a")).toBe(listed);
  expect(() => upsertMarketplace(JSON.stringify({ plugins: [{ name: "a", source: "./b" }] }), "a")).toThrow("another source");
  expect(() => upsertMarketplace("{}", "a")).toThrow("no plugins list");
});

test("the share preview reads where a share would land: the tip, what it would remove, or why it can't go there", async () => {
  g = await world({ tree: [{ path: "notes/old.md", type: "blob" }, { path: "notes/manifest.yaml", type: "blob" }, { path: "marketplace.json", type: "blob" }], market: JSON.stringify({ plugins: [{ name: "notes", source: "./notes" }] }) });
  const tip = async (over: Record<string, unknown> = {}) => {
    const r = await g!.call("publish_tip", { repo: "me/market", ref: "main", module: "notes", paths: ["manifest.yaml"], bytes: 20, ...over });
    return r.kind === "ok" ? r.result : r;
  };
  expect(await tip()).toEqual({ tip: TIP, removes: ["notes/old.md"], conflict: null });
  // A refusal is the answer, not an error: the preview shows it where the owner is looking.
  expect(await tip({ ref: "nope" })).toMatchObject({ tip: null, conflict: expect.stringContaining("has no branch") });
  expect(await tip({ repo: "acme/product" })).toMatchObject({ conflict: expect.stringContaining("product repository") });
  expect(await tip({ bytes: 900_000 })).toMatchObject({ conflict: expect.stringContaining("at most 800000 bytes") });
  expect(await tip({ repo: "me/instance" })).toMatchObject({ conflict: expect.stringContaining("instance repository") });
  expect(sent(g)).toEqual([]);
}, 90_000);
