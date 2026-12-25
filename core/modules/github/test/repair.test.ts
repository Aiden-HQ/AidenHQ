import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";
import { until } from "../../../test/until.ts";

// Ship's conflict repair on the code host, end to end through the real github module and the kernel's git cache: a module
// that lists the gated `pr_apply_repair` under its calls turns a repair check's kept files into one merge commit of the PR's
// head and its base's tip, with no agent run and no review. The kernel makes git's merge itself and takes the kept files only on
// generated paths; GitHub (a fake) gets that exact tree as a commit with both parents and a fast-forward of the PR's branch.
// The repository is a real local one (org `local`, the kernel's git cache fetches it). Synthetic data only.

// One world per stub (the repair's arguments are in the stub's code), reset between tests: a boot is a second.
const pool = sharedGithub();

const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET" && !(path(r) === "/graphql" && String(json(r).query).startsWith("query")));

let once: ReturnType<typeof conflicted> | undefined;
const fixture = () => (once ??= conflicted());
let absorbedOnce: ReturnType<typeof conflicted> | undefined;
const absorbedFixture = () => (absorbedOnce ??= conflicted(true));

/** A repo whose PR branch `feature` conflicts with `main` only on the generated `gen/out.txt` (src/*.txt concatenated). */
function conflicted(absorbed = false) {
  const root = mkdtempSync(join(tmpdir(), "ahq-repair-"));
  const origin = join(root, "origin");
  // Fixed dates: the same repository has the same commits every time, so a stub that names them is the same stub.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" };
  const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env }).trim();
  const put = (p: string, text: string) => {
    mkdirSync(dirname(join(origin, p)), { recursive: true });
    writeFileSync(join(origin, p), text);
  };
  execFileSync("git", ["init", "-q", "-b", "main", origin], { env });
  put(".gitattributes", "gen/** linguist-generated\n");
  put("src/a.txt", "a\n");
  put("gen/out.txt", "a\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  git("checkout", "-qb", "feature");
  put("src/b.txt", "b\n");
  put("gen/out.txt", "a\nb\n");
  git("add", "-A");
  git("commit", "-qm", "b");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  put("src/a.txt", "a2\n");
  put("gen/out.txt", "a2\n");
  // Absorbed: the base already holds the PR's own change, so the repair's tree is the base's tree.
  if (absorbed) put("src/b.txt", "b\n");
  git("add", "-A");
  git("commit", "-qm", "a2");
  const base = git("rev-parse", "HEAD");
  // The tree the repair must land: git's merge with the generated file regenerated.
  git("checkout", "-q", "-b", "expected", head);
  try {
    git("merge", "-q", "--no-commit", base);
  } catch {
    // ignore: the generated file conflicts, as the PR does on GitHub
  }
  put("gen/out.txt", absorbed ? "a2\n" : "a2\nb\n");
  git("add", "-A");
  const tree = git("write-tree");
  git("merge", "--abort");
  git("checkout", "-q", "main");
  const repos = join(root, "repos");
  mkdirSync(repos);
  execFileSync("git", ["clone", "-q", "--bare", origin, join(repos, "api.git")], { env });
  const regenerated = Buffer.from("a2\nb\n");
  const blob = execFileSync("git", ["-C", origin, "hash-object", "--stdin"], { input: regenerated, encoding: "utf8", env }).trim();
  return { repos, head, base, tree, blob, baseBlob: (p: string) => git("rev-parse", `${base}:${p}`), regenerated };
}

// The repair check's kept entries, as recipe/repair.ts writes them: the conflicted generated file with its bytes, and a path the
// base changed, named by the base's own blob.
const keptOf = (r: ReturnType<typeof conflicted>, extra: { path: string; mode: string; sha: string | null; content?: string }[] = []) => [
  { path: "gen/out.txt", mode: "100644", sha: r.blob, content: r.regenerated.toString("base64") },
  { path: "src/a.txt", mode: "100644", sha: r.baseBlob("src/a.txt") },
  ...extra,
];

// A module that repairs from its own code (Ship): `pr_apply_repair` is the code host's gated write, made with no agent run.
const repairer = (listed: boolean, args: unknown) => ({
  manifest: `calls:\n  as: repairer\n${listed ? "  tools:\n    github: [pr_apply_repair]\n" : ""}agents:\n  repairer:\n    name: repairer\n    connections:\n      github: [pr_apply_repair]\nworker: { entry: src/main.ts }\nevents:\n  kinds: [repairer.go]\nsubscribes:\n  core:\n    handler: on_task\n    filter:\n      kind: [task.created]\n  repairer:\n    handler: on_go\n    filter:\n      kind: [repairer.go]`,
  main: `export default { ops: { subscriber: (_rest, input) => input.events.map((e) => e.kind === "task.created" ? { position: e.position, kind: "emit", event: "repairer.go", body: {} } : ({ position: e.position, kind: "call", connection: "github", tool: "pr_apply_repair", args: ${JSON.stringify(args)} })) } };`,
  agent: "repairer",
});

type Pr = { head: string; fork?: boolean; state?: string };
async function repairFrom(r: ReturnType<typeof conflicted>, o: { listed?: boolean; local?: boolean; pr: (n: number) => Pr; entries?: unknown[]; key: string }) {
  let reviews = 0;
  const args = { repo: "local/api", number: 7, head: r.head, base: r.base, base_ref: "main", globs: ["gen/**", "**/bun.lock"], entries: o.entries ?? keptOf(r) };
  const stub = { repairer: repairer(o.listed ?? true, args) };
  const w = await pool(o.key, { publish: { repos: r.repos }, ...(o.local ? { localStubs: stub } : { stubs: stub }) });
  w.hooks.review = async () => void reviews++;
  let reads = 0;
  w.vendor.state.answer = (req) => {
    const p = path(req);
    if (p === "/repos/local/api/pulls/7" && req.method === "GET") {
      const pr = o.pr(++reads);
      return { status: 200, body: { state: pr.state ?? "open", head: { sha: pr.head, ref: "feature", repo: { full_name: pr.fork ? "someone/api" : "local/api" } }, base: { ref: "main" } } };
    }
    if (p === "/repos/local/api/git/blobs" && req.method === "POST") return { status: 201, body: { sha: "1".repeat(40) } };
    // GitHub refuses a tree request with no entries.
    if (p === "/repos/local/api/git/trees" && req.method === "POST") return (json(req)["tree"] as unknown[]).length ? { status: 201, body: { sha: r.tree } } : { status: 422, body: { message: "Invalid tree info" } };
    if (p === "/repos/local/api/git/commits" && req.method === "POST") return { status: 201, body: { sha: "c".repeat(40) } };
    if (p === "/repos/local/api/git/refs/heads/feature" && req.method === "PATCH") return { status: 200, body: { object: { sha: "c".repeat(40) } } };
    return { status: 404, body: { message: "Not Found" } };
  };
  const at = async () => Number((await w.h.q("select position from core.subscriptions where module = 'repairer'"))[0]?.position ?? 0);
  const before = await at();
  w.h.bodies.set(w.agent, async () => ({}));
  await w.h.task(w.agent);
  await until("the subscriber to take the task", async () => ((await at()) > before ? true : undefined), 30_000);
  const attempts = await w.h.q("select count(*)::int as n from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where g.key = 'repairer'");
  return { w, reviews: () => reviews, reads: () => reads, attempts: Number(attempts[0]?.n) };
}

test("a stale head, a closed PR and a fork's PR get nothing written", async () => {
  const r = fixture();
  for (const pr of [{ head: "f".repeat(40) }, { head: r.head, state: "closed" }, { head: r.head, fork: true }]) {
    const x = await repairFrom(r, { key: "default", pr: () => pr });
    await until("the repair to be read", async () => (x.reads() > 0 ? true : undefined), 20_000);
    expect(sent(x.w)).toHaveLength(0);
    expect(await x.w.h.q("select 1 from core.writes where tool = 'pr_apply_repair' and state = 'delivered'")).toEqual([]);
  }
}, 240_000);

test("the gated repair lands one merge commit of the head and the base's tip, with the kernel's tree, as a fast-forward of the branch", async () => {
  const r = fixture();
  const x = await repairFrom(r, { key: "default", pr: () => ({ head: r.head }) });
  await until("the branch to move", async () => (sent(x.w).some((q) => q.method === "PATCH") ? true : undefined), 30_000);
  const writes = sent(x.w);
  expect(writes.map((q) => `${q.method} ${path(q)}`)).toEqual(["POST /repos/local/api/git/trees", "POST /repos/local/api/git/commits", "PATCH /repos/local/api/git/refs/heads/feature"]);
  const [tree, commit, move] = writes;
  // The tree over the base's: the PR's own change and the regenerated file, its text carried in the request.
  expect(json(tree)["base_tree"]).toBe(execFileSync("git", ["--git-dir", join(r.repos, "api.git"), "rev-parse", `${r.base}^{tree}`], { encoding: "utf8" }).trim());
  expect(json(tree)["tree"]).toEqual(expect.arrayContaining([{ path: "gen/out.txt", mode: "100644", type: "blob", content: "a2\nb\n" }, expect.objectContaining({ path: "src/b.txt", type: "blob" })]));
  // The commit is exactly the tree the kernel checked, on the head and the base's tip; the branch moves only from the head.
  expect(json(commit)).toMatchObject({ tree: r.tree, parents: [r.head, r.base], message: expect.stringMatching(/^Merge branch 'main' into feature\n\nGenerated files and lockfiles regenerated by Ship's repair\.$/) });
  expect(json(move)).toEqual({ sha: "c".repeat(40), force: false });
  expect(x.reviews()).toBe(0);
  expect(x.attempts).toBe(0);
  await until("the write to be delivered", async () => ((await x.w.h.q("select state from core.writes where tool = 'pr_apply_repair' order by created_at desc"))[0]?.state === "delivered" ? true : undefined), 20_000);
}, 120_000);

test("a repair whose merge is the base's own tree lands as a merge commit with no tree request", async () => {
  const r = absorbedFixture();
  const x = await repairFrom(r, { key: "absorbed", pr: () => ({ head: r.head }), entries: [{ path: "gen/out.txt", mode: "100644", sha: r.baseBlob("gen/out.txt") }] });
  await until("the branch to move", async () => (sent(x.w).some((q) => q.method === "PATCH") ? true : undefined), 30_000);
  const writes = sent(x.w);
  expect(writes.map((q) => `${q.method} ${path(q)}`)).toEqual(["POST /repos/local/api/git/commits", "PATCH /repos/local/api/git/refs/heads/feature"]);
  expect(json(writes[0])).toMatchObject({ tree: execFileSync("git", ["--git-dir", join(r.repos, "api.git"), "rev-parse", `${r.base}^{tree}`], { encoding: "utf8" }).trim(), parents: [r.head, r.base] });
}, 120_000);

test("the repair is checked again right before sending: a head that moved after intent gets nothing written", async () => {
  const r = fixture();
  const x = await repairFrom(r, { key: "moves", pr: (n) => ({ head: n === 1 ? r.head : "f".repeat(40) }) });
  const row = await until("the repair write to settle", async () => (await x.w.h.q("select state from core.writes where tool = 'pr_apply_repair' and state not in ('intent', 'sending')"))[0], 30_000);
  expect(x.reads()).toBeGreaterThan(1);
  expect(row?.state).not.toBe("delivered");
  expect(sent(x.w)).toHaveLength(0);
}, 120_000);

test("kept files past the generated paths, or a source conflict left unresolved, get nothing written", async () => {
  const r = fixture();
  const sneaky = { path: "src/a.txt", mode: "100644", sha: "0".repeat(40), content: Buffer.from("owned\n").toString("base64") };
  for (const [key, entries] of [["sneaky", [...keptOf(r).filter((e) => e.path !== "src/a.txt"), sneaky]], ["unresolved", keptOf(r).filter((e) => e.path !== "gen/out.txt")]] as const) {
    const x = await repairFrom(r, { key, pr: () => ({ head: r.head }), entries: [...entries] });
    await until("the repair to be read", async () => (x.reads() > 0 ? true : undefined), 20_000);
    // The kernel's merge refuses it at intent: no write is recorded, and nothing reaches GitHub.
    await Bun.sleep(1_000);
    expect(sent(x.w)).toHaveLength(0);
    expect(await x.w.h.q("select 1 from core.writes where tool = 'pr_apply_repair'")).toEqual([]);
  }
}, 240_000);

test("a module that doesn't list the gated repair under its calls can't make it", async () => {
  const r = fixture();
  const x = await repairFrom(r, { key: "unlisted", listed: false, pr: () => ({ head: r.head }) });
  await Bun.sleep(1_000);
  expect(sent(x.w)).toHaveLength(0);
  expect(x.reads()).toBe(0);
  expect(x.reviews()).toBe(0);
}, 120_000);

test("a local module that lists the gated repair makes it like an official one: the same check, no review", async () => {
  const r = fixture();
  const x = await repairFrom(r, { key: "local", local: true, pr: () => ({ head: r.head }) });
  expect(x.w.h.host.registry.modules.get("repairer")?.tier).toBe("local");
  await until("the branch to move", async () => (sent(x.w).some((q) => q.method === "PATCH") ? true : undefined), 30_000);
  expect(x.reads()).toBeGreaterThan(0);
  expect(x.reviews()).toBe(0);
  await until("the write to be delivered", async () => ((await x.w.h.q("select state from core.writes where tool = 'pr_apply_repair' order by created_at desc"))[0]?.state === "delivered" ? true : undefined), 20_000);
}, 120_000);
