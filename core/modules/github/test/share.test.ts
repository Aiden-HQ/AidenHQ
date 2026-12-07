import { afterEach, expect, test } from "bun:test";
import { CONN, githubWorld, type GithubWorld } from "../../../test/github-world.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { until } from "../../../test/until.ts";
import { upsertMarketplace } from "../src/share.ts";

// publish_module through the module's real worker against a fake GitHub: the owner's previewed files become one commit on
// the tip he previewed (the module's folder exactly the preview, its marketplace.json entry added), never over a moved
// branch, someone else's folder or entry, or the product or instance repository. Filed by the owner's own save. Synthetic data only.

let g: GithubWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const TIP = "a".repeat(40);
const TREE = "b".repeat(40);
const SOURCE = "c".repeat(40);
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");

type Dest = { tip?: string; tree?: { path: string; type: string }[]; market?: string };
async function world(d: Dest = {}) {
  const w = await githubWorld({ publish: { instanceRepo: "me/instance" } });
  await w.setting("github_product_repo", "acme/product");
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (r.method === "GET" && p === "/repos/me/market") return { status: 200, body: { private: false, node_id: "R_1" } };
    if (r.method === "GET" && p === "/repos/me/market/git/ref/heads/main") return { status: 200, body: { object: { sha: d.tip ?? TIP } } };
    if (r.method === "GET" && p === `/repos/me/market/git/commits/${TIP}`) return { status: 200, body: { tree: { sha: TREE } } };
    if (r.method === "GET" && p === `/repos/me/market/git/trees/${TREE}`) return { status: 200, body: { tree: d.tree ?? [] } };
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
    args: { repo: "me/market", ref: "main", base: TIP, source: SOURCE, module: "notes", files: [{ path: "manifest.yaml", text: "protocol: 2\n" }, { path: "agents/a/AGENTS.md", text: "hi\n" }], ...over },
    user: w.h.ownerId,
    key: `t:${Math.random()}`,
  });

test("the previewed files and a marketplace entry become one commit on the previewed tip, with the folder exactly the preview", async () => {
  g = await world({ tree: [{ path: "notes/old.md", type: "blob" }, { path: "notes/manifest.yaml", type: "blob" }, { path: "other/x.md", type: "blob" }, { path: "marketplace.json", type: "blob" }], market: JSON.stringify({ plugins: [{ name: "notes", source: "./notes" }] }) });
  expect(await share(g)).toMatchObject({ kind: "ok" });
  const out = sent(g);
  expect(out.map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /repos/me/market/git/trees", "POST /repos/me/market/git/commits", "POST /graphql"]);
  expect(json(out[0]).base_tree).toBe(TREE);
  expect(json(out[0]).tree).toEqual([
    { path: "notes/manifest.yaml", mode: "100644", type: "blob", content: "protocol: 2\n" },
    { path: "notes/agents/a/AGENTS.md", mode: "100644", type: "blob", content: "hi\n" },
    { path: "notes/old.md", mode: "100644", type: "blob", sha: null },
  ]);
  expect(json(out[1])).toMatchObject({ tree: "1".repeat(40), parents: [TIP] });
  // Compare-and-swap: the branch moves only while it is still at the previewed tip.
  expect(json(out[2]).variables).toEqual({ repo: "R_1", ref: "refs/heads/main", before: TIP, after: "2".repeat(40) });
}, 90_000);

test("a repository with no marketplace.json gets one listing the module", async () => {
  g = await world();
  expect(await share(g)).toMatchObject({ kind: "ok" });
  const tree = json(sent(g)[0]).tree as { path: string; content?: string }[];
  expect(JSON.parse(tree.find((t) => t.path === "marketplace.json")?.content ?? "null")).toEqual({ plugins: [{ name: "notes", source: "./notes" }] });
}, 90_000);

test("nothing is shared over a moved branch, someone else's folder or entry, a missing branch, or the product or instance repository", async () => {
  g = await world({ tip: "d".repeat(40) });
  const refused = async (over: Record<string, unknown>, why: string) => expect(await share(g!, over)).toMatchObject({ kind: "refused", why: expect.stringContaining(why) });
  await refused({}, "moved since the preview");
  await refused({ ref: "nope" }, "has no branch");
  await refused({ repo: "acme/product" }, "product repository");
  await refused({ repo: "me/instance" }, "instance repository");
  await refused({ repo: "local/x" }, "on this server");
  await g.close();
  g = await world({ tree: [{ path: "notes/a.md", type: "blob" }, { path: "marketplace.json", type: "blob" }], market: JSON.stringify({ plugins: [{ name: "other", source: "./other" }] }) });
  await refused({}, "doesn't list as this module");
  await g.close();
  g = await world({ tree: [{ path: "notes", type: "commit" }] });
  await refused({}, "named notes where the module's folder goes");
  await g.close();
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
