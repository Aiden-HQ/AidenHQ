import { afterEach, expect, test } from "bun:test";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { githubWorld, type GithubWorld } from "../../../test/github-world.ts";
import { until } from "../../../test/until.ts";

// A module's setup PR on the code host, end to end through the real github module: a module that lists the gated `pr_setup`
// under its calls adds the setup files the default branch lacks as one commit on a new aidenhq/setup-<sha> branch and opens a PR,
// with no agent run and no review; it closes an earlier setup PR, refuses a path off the allowlist and never overwrites a file.
// GitHub is a fake. Synthetic data only.

let g: GithubWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET" && !(path(r) === "/graphql" && String(json(r).query).startsWith("query")));

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
const OLD = "c".repeat(40);
const FILES = { ".deepsec/deepsec.config.ts": "export default {};\n", ".deepsec/package.json": "{}\n", ".deepsec/data/api/INFO.md": "# api\n" };

const setuper = (listed: boolean, args: unknown) => ({
  manifest: `calls:\n  as: setuper\n${listed ? "  tools:\n    github: [pr_setup]\n" : ""}agents:\n  setuper:\n    name: setuper\n    connections:\n      github: [pr_setup]\nworker: { entry: src/main.ts }\nsubscribes:\n  core:\n    handler: on_task\n    filter:\n      kind: [task.created]`,
  main: `export default { ops: { subscriber: (_rest, input) => input.events.map((e) => ({ position: e.position, kind: "call", connection: "github", tool: "pr_setup", args: ${JSON.stringify(args)} })) } };`,
  agent: "setuper",
});

type World = { has?: string[]; moves?: boolean; earlier?: boolean; head?: string };
async function setUp(o: World & { files?: Record<string, string>; listed?: boolean; local?: boolean; settings?: Record<string, unknown> }) {
  const args = { repo: "o/r", files: o.files ?? FILES, title: "Set up deepsec", body: "deepsec's setup files." };
  const stub = { setuper: setuper(o.listed ?? true, args) };
  g = await githubWorld({ publish: {}, ...(o.local ? { localStubs: stub } : { stubs: stub }) });
  const w = g;
  for (const [k, v] of Object.entries(o.settings ?? {})) await w.setting(k, v);
  let reads = 0, branchReads = 0;
  w.vendor.state.answer = (req) => {
    const p = path(req);
    if (req.method === "GET") {
      if (p === "/repos/o/r") return { status: 200, body: { default_branch: "main" } };
      if (p === "/repos/o/r/branches/main") {
        // With `moves`, the default branch is somewhere else from its second read on (after the intent's check).
        const sha = o.moves && ++branchReads > 1 ? "f".repeat(40) : o.head ?? HEAD;
        return { status: 200, body: { commit: { sha, commit: { tree: { sha: TREE } } } } };
      }
      if (p === `/repos/o/r/git/trees/${o.head ?? HEAD}`) {
        reads++;
        return { status: 200, body: { truncated: false, tree: [{ path: "README.md", type: "blob" }, ...(o.has ?? []).map((x) => ({ path: x, type: "blob" })), ...(o.has?.some((x) => x.startsWith(".deepsec/")) ? [{ path: ".deepsec", type: "tree" }] : [])] } };
      }
      if (p === "/repos/o/r/pulls") return { status: 200, body: o.earlier ? [{ number: 4, head: { ref: "aidenhq/setup-0123456789ab", sha: OLD, repo: { full_name: "o/r" } }, base: { ref: "main" } }, { number: 5, head: { ref: "feature", sha: OLD, repo: { full_name: "o/r" } }, base: { ref: "main" } }] : [] };
    }
    if (p === "/repos/o/r/git/trees" && req.method === "POST") return { status: 201, body: { sha: "d".repeat(40) } };
    if (p === "/repos/o/r/git/commits" && req.method === "POST") return { status: 201, body: { sha: "e".repeat(40) } };
    if (p === "/repos/o/r/git/refs" && req.method === "POST") return { status: 201, body: { ref: "x" } };
    if (p === "/repos/o/r/pulls" && req.method === "POST") return { status: 201, body: { number: 12, html_url: "https://github.com/o/r/pull/12" } };
    if (p === "/repos/o/r/pulls/4" && req.method === "PATCH") return { status: 200, body: {} };
    if (p === "/repos/o/r/git/refs/heads/aidenhq/setup-0123456789ab" && req.method === "DELETE") return { status: 204, body: "" };
    return { status: 404, body: { message: "Not Found" } };
  };
  const at = async () => Number((await w.h.q("select position from core.subscriptions where module = 'setuper'"))[0]?.position ?? 0);
  const before = await at();
  w.h.bodies.set(w.agent, async () => ({}));
  await w.h.task(w.agent);
  await until("the subscriber to take the task", async () => ((await at()) > before ? true : undefined), 30_000);
  return { w, reads: () => reads };
}

test("the setup files the branch lacks go up as one commit on a new setup branch and a PR, and an earlier setup PR is closed", async () => {
  const x = await setUp({ has: [".deepsec/package.json"], earlier: true });
  await until("the PR to open", async () => (sent(x.w).some((q) => q.method === "DELETE") ? true : undefined), 30_000);
  const writes = sent(x.w);
  expect(writes.map((q) => `${q.method} ${path(q)}`)).toEqual([
    "POST /repos/o/r/git/trees",
    "POST /repos/o/r/git/commits",
    "POST /repos/o/r/git/refs",
    "POST /repos/o/r/pulls",
    "PATCH /repos/o/r/pulls/4",
    "DELETE /repos/o/r/git/refs/heads/aidenhq/setup-0123456789ab",
  ]);
  const [tree, commit, ref, pr, close] = writes;
  // Only what the default branch lacks, over its tree: package.json is there already and is never overwritten.
  expect(json(tree)).toEqual({ base_tree: TREE, tree: [{ path: ".deepsec/data/api/INFO.md", mode: "100644", type: "blob", content: "# api\n" }, { path: ".deepsec/deepsec.config.ts", mode: "100644", type: "blob", content: "export default {};\n" }] });
  expect(json(commit)).toMatchObject({ tree: "d".repeat(40), parents: [HEAD], message: "Add the setup files (.deepsec/data/api/INFO.md, .deepsec/deepsec.config.ts)" });
  const branch = String(json(pr)["head"]);
  expect(branch).toMatch(/^aidenhq\/setup-[0-9a-f]{12}$/);
  expect(json(ref)).toEqual({ ref: `refs/heads/${branch}`, sha: "e".repeat(40) });
  expect(json(pr)).toMatchObject({ title: "Set up deepsec", base: "main", body: expect.stringContaining("deepsec's setup files.") });
  // Never a merge; only the earlier setup PR (not the other open PR on a feature branch) is closed.
  expect(json(close)).toEqual({ state: "closed" });
  await until("the write to be delivered", async () => ((await x.w.h.q("select state from core.writes where tool = 'pr_setup'"))[0]?.state === "delivered" ? true : undefined), 20_000);
}, 120_000);

test("a path off the allowlist, a repo that has every file, and a module that doesn't list the tool get nothing written", async () => {
  for (const o of [{ files: { ".deepsec/deepsec.config.ts": "x", "src/evil.ts": "y" } }, { files: { ".deepsec/../package.json": "x" } }, { has: Object.keys(FILES) }]) {
    const x = await setUp(o);
    // Refused at intent, before anything is recorded or sent.
    await until("the setup to be refused", async () => ((await x.w.h.q("select 1 from core.dispositions where outcome = 'refused'")).length ? true : undefined), 30_000);
    expect(sent(x.w)).toHaveLength(0);
    expect(await x.w.h.q("select 1 from core.writes where tool = 'pr_setup'")).toEqual([]);
    await x.w.close();
    g = undefined;
  }
  const x = await setUp({ listed: false });
  await Bun.sleep(1_000);
  expect(sent(x.w)).toHaveLength(0);
  expect(x.reads()).toBe(0);
}, 240_000);

test("a file that carries owner data is not committed to the public product repo", async () => {
  const x = await setUp({ files: { ".deepsec/data/api/INFO.md": "# api\nbuilt on host-1.corp.example\n" }, settings: { github_product_repo: "o/r", github_owner_terms: ["corp.example"] } });
  await until("the setup to be refused", async () => ((await x.w.h.q("select 1 from core.dispositions where outcome = 'refused'")).length ? true : undefined), 30_000);
  expect(sent(x.w)).toHaveLength(0);
}, 120_000);

test("a default branch that moved between the check and the send gets nothing written", async () => {
  const x = await setUp({ moves: true });
  // Refused at the second look (at intent or right before sending): GitHub gets no write either way.
  await until("the setup to be refused", async () => ((await x.w.h.q("select 1 from core.dispositions where outcome = 'refused'")).length || (await x.w.h.q("select 1 from core.writes where tool = 'pr_setup' and state in ('failed', 'refused')")).length ? true : undefined), 30_000);
  expect(sent(x.w)).toHaveLength(0);
  expect(await x.w.h.q("select 1 from core.writes where tool = 'pr_setup' and state = 'delivered'")).toEqual([]);
}, 120_000);

test("a module from outside the product can't make the gated setup with no review, even listing it", async () => {
  const x = await setUp({ local: true });
  expect(x.w.h.host.registry.modules.get("setuper")?.tier).toBe("local");
  await Bun.sleep(1_000);
  expect(x.reads()).toBe(0);
  expect(sent(x.w)).toHaveLength(0);
}, 120_000);

test("setup_pending finds the open setup PR into the default branch past the first page, with its allowed files, and ignores one retargeted", async () => {
  g = await githubWorld({ publish: {} });
  const w = g;
  const page = (n: number) => Array.from({ length: n }, (_, i) => ({ number: 100 + i, head: { ref: `feature-${i}`, sha: OLD, repo: { full_name: "o/r" } }, base: { ref: "main" } }));
  const setupPr = (base: string) => ({ number: 4, head: { ref: "aidenhq/setup-0123456789ab", sha: OLD, repo: { full_name: "o/r" } }, base: { ref: base } });
  let base = "main";
  w.vendor.state.answer = (req) => {
    const p = path(req);
    if (p === "/repos/o/r") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/o/r/pulls") return { status: 200, body: req.path.includes("page=2") ? [setupPr(base)] : page(100) };
    if (p === `/repos/o/r/git/trees/${OLD}`) return { status: 200, body: { tree: [{ path: ".deepsec", type: "tree", sha: TREE }, { path: ".deepsec/package.json", type: "blob", sha: "1".repeat(40), size: 3 }, { path: "src/a.ts", type: "blob", sha: "2".repeat(40), size: 3 }] } };
    if (p === `/repos/o/r/git/blobs/${"1".repeat(40)}`) return { status: 200, body: { encoding: "base64", content: Buffer.from("{}\n").toString("base64") } };
    return { status: 404, body: { message: "Not Found" } };
  };
  const got = await w.call("setup_pending", { repo: "o/r" });
  expect(got).toMatchObject({ kind: "ok", result: { pr: { number: 4, branch: "aidenhq/setup-0123456789ab", tip: OLD, files: { ".deepsec/package.json": "{}\n" } } } });
  base = "release";
  expect(await w.call("setup_pending", { repo: "o/r" })).toMatchObject({ kind: "ok", result: { pr: null } });
}, 120_000);
