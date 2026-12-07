// codehost-github's service end to end against a fake GitHub (a bare repo and an in-process API) and a fake kernel: a job's
// branch lands from the bundle its box wrote in a hostile workspace without any of its hooks, filters or fsmonitor running,
// and a symlinked bundle is refused; an ops token outside the caller's grant is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createService, transientGit, workflowNeedError, workflowRefusal } from "../service/src/service.ts";
import { withActors } from "./actors.ts";
import { serveOps } from "../service/src/ops.ts";
import { render, validate } from "../../../kernel/src/writes.ts";
import { githubWrites } from "./fake-github-writes.ts";
import { withFooter } from "@aidenhq/sdk/attribution";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" } }).trim();
/** What the in-box `aidenhq publish` does: the branch's bundle at <task>/.aidenhq/bundles/<sha>.bundle. Returns the sha. */
const boxBundle = (ws, branch) => {
  const sha = sh(ws, "rev-parse", `refs/heads/${branch}`);
  mkdirSync(join(dirname(ws), ".aidenhq", "bundles"), { recursive: true });
  sh(ws, "update-ref", `refs/aidenhq/publish/${sha}`, sha);
  sh(ws, "bundle", "create", "--quiet", join(dirname(ws), ".aidenhq", "bundles", `${sha}.bundle`), `refs/aidenhq/publish/${sha}`);
  return sha;
};
const listen = (handler) => new Promise((ok) => { const s = createServer(handler); s.listen(0, "127.0.0.1", () => ok({ s, url: `http://127.0.0.1:${s.address().port}` })); });

async function setup(t, { routes = () => undefined, listed, connected = () => true, scopes = () => ["repo"], remoteHooks = "", refuse, signed, taskStatus, instanceRepo = "acme-agents/aidenhq-instance", ci = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "codehost-svc-"));
  const marker = join(root, "RAN");
  // "GitHub": a bare repo with main.
  const origin = join(root, "github", "acme-agents", "widget.git");
  mkdirSync(origin, { recursive: true });
  sh(origin, "init", "--quiet", "--bare", "-b", "main");
  const seed = join(root, "seed");
  sh(root, "init", "--quiet", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "widget\n");
  sh(seed, "add", "README.md");
  sh(seed, "commit", "--quiet", "-m", "init");
  sh(seed, "push", "--quiet", origin, "main");
  // The job's workspace: a clone whose own config, hooks and attributes would run a program at every chance.
  const ws = join(root, "tasks", "TASK-1", "widget");
  sh(root, "clone", "--quiet", origin, ws);
  sh(ws, "checkout", "--quiet", "-b", "feature");
  writeFileSync(join(ws, "app.js"), "export const x = 1;\n");
  writeFileSync(join(ws, ".gitattributes"), "* filter=evil\n");
  sh(ws, "add", "app.js", ".gitattributes");
  sh(ws, "commit", "--quiet", "-m", "feature");
  const sha = boxBundle(ws, "feature");
  // A second branch whose change is a workflow file: GitHub refuses it without the `workflow` scope (the typed need below).
  sh(ws, "checkout", "--quiet", "-b", "workflow", "feature");
  mkdirSync(join(ws, ".github", "workflows"), { recursive: true });
  writeFileSync(join(ws, ".github", "workflows", "ci.yml"), "name: ci\non: push\n");
  sh(ws, "add", ".github/workflows/ci.yml");
  sh(ws, "commit", "--quiet", "-m", "ci: add the workflow");
  const wfSha = boxBundle(ws, "workflow");
  sh(ws, "checkout", "--quiet", "feature");
  // A pre-receive script a test writes: "GitHub" refusing a push for a reason it gives (the workflow scope refusal). Installed
  // after the fixture's own pushes, which it would refuse.
  if (remoteHooks) {
    mkdirSync(join(root, "hooks"), { recursive: true });
    writeFileSync(join(root, "hooks", "pre-receive"), remoteHooks);
    chmodSync(join(root, "hooks", "pre-receive"), 0o755);
    sh(origin, "config", "core.hooksPath", join(root, "hooks"));
  }
  for (const h of ["post-checkout", "pre-push", "reference-transaction", "post-update", "pre-receive", "update", "push-to-checkout"]) {
    writeFileSync(join(ws, ".git", "hooks", h), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(ws, ".git", "hooks", h), 0o755);
  }
  const evil = `touch ${marker}`;
  for (const [k, v] of [["filter.evil.smudge", evil], ["filter.evil.clean", evil], ["filter.evil.process", evil], ["core.fsmonitor", evil], ["uploadpack.packObjectsHook", evil], ["core.sshCommand", evil]]) sh(ws, "config", k, v);

  const outcomes = [];
  const states = {};
  const oursRefs = new Set();
  const kernel = await listen(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const m = /^\/v1\/writes\/([^/]+)\/outcome$/.exec(req.url);
    if (m) { outcomes.push({ id: m[1], ...JSON.parse(body) }); return res.writeHead(200).end("{}"); }
    const w = /^\/v1\/writes\/([^/]+)$/.exec(req.url);
    if (w) return res.writeHead(200).end(JSON.stringify({ id: w[1], state: states[w[1]] ?? "claimed" }));
    if (req.url.startsWith("/v1/objects")) return res.writeHead(200).end(JSON.stringify({ ours: oursRefs.has(decodeURIComponent(req.url.split("ref=")[1] ?? "")) }));
    // A task's status (the publish plan's handoff read and the merge queue's cancellation hold): `taskStatus` answers it.
    const t = /^\/v1\/work\?task=(.+)$/.exec(req.url);
    if (t && taskStatus) { const status = taskStatus(decodeURIComponent(t[1])); return status ? res.writeHead(200).end(JSON.stringify({ status, records: [] })) : res.writeHead(404).end("{}"); }
    res.writeHead(404).end("{}");
  });
  const created = [];
  const ghCalls = [];
  // GitHub's signed commits, refs and branch rules over the bare repos (fake-github-writes.ts): `signed` names the branches whose
  // rules require signed commits, `refuse` is GitHub refusing a commit in its words.
  const writes = githubWrites((slug) => join(root, "github", `${slug}.git`), { refuse, signed });
  const gh = async (method, path, body) => {
    ghCalls.push({ method, path, body });
    const routed = routes(method, path);
    if (routed) return routed;
    const wrote = writes(method, path, body);
    if (wrote) return wrote;
    const m = /^\/orgs\/([^/]+)\/repos$/.exec(path);
    if (method === "POST" && m) return (created.push(`${m[1]}/${body.name}`), { status: 201, body: {} });
    return method === "GET" && path === "/repos/acme-agents/widget" ? { status: 200, body: { default_branch: "main", node_id: "acme-agents/widget" } } : { status: 404, body: { message: "fake GitHub: no route" } };
  };
  const reported = [];
  const reportNeed = async (need, detail) => { reported.push({ need, detail }); };
  // GitHub as the owner (github-mcp client.ts GitHubAccess), faked: the owner's login, a token, the routes above.
  const access = {
    connected, scopes, status: () => ({ scopes: scopes(), problems: [] }), token: async () => "tok",
    identity: async () => ({ login: "owner1", name: "Owner One", email: "1+owner1@users.noreply.github.com" }),
    rest: async (method, path, body) => ({ ...(await gh(method, path, body)), headers: new Headers() }),
    graphql: async () => ({}),
  };
  const handle = createService({
    key: "ch-key", kernelUrl: kernel.url, cacheDir: join(root, "cache"), tasksDir: join(root, "tasks"), access: withActors(access),
    reportNeed,
    remoteUrl: (slug) => join(root, "github", `${slug}.git`), fleetOrg: "acme-agents", instanceRepo,
    ops: serveOps, productRepo: "acme/aidenhq", allowedOrgs: ["acme-agents", "partner"], listed, ci, reviewGate: async () => undefined,
  });
  const svc = await listen((req, res) => void handle(req, res));
  t.after(() => { kernel.s.close(); svc.s.close(); });
  const call = async (path, body, key = "ch-key") => {
    const r = await fetch(`${svc.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const raw = (path, body, key = "ch-key") => fetch(`${svc.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  const get = (path, key = "ch-key") => fetch(`${svc.url}${path}`, { headers: { authorization: `Bearer ${key}` } });
  return { root, ws, marker, origin, sha, wfSha, outcomes, states, reported, oursRefs, created, ghCalls, call, raw, get, handle };
}

// The repo set Flow's backfill and churn read: an instance repo on this server (org local) is never GitHub's, so it is left out;
// the product, the instance repo on GitHub and the fleet org's own repos stay.
test("managedRepos leaves a local instance repo (and any local/* repo) out, keeping the GitHub-hosted ones", async (t) => {
  const fleet = { status: 200, body: [{ full_name: "acme-agents/app", archived: false, fork: false }, { full_name: "acme-agents/old", archived: true, fork: false }] };
  const local = await setup(t, { instanceRepo: "local/aidenhq-instance", routes: (m, p) => (m === "GET" && p.startsWith("/orgs/acme-agents/repos") ? fleet : undefined) });
  assert.deepEqual((await local.handle.managedRepos()).sort(), ["acme-agents/app", "acme/aidenhq"], "no local/* repo is managed");

  const hosted = await setup(t, { routes: (m, p) => (m === "GET" && p.startsWith("/orgs/acme-agents/repos") ? fleet : undefined) });
  assert.deepEqual((await hosted.handle.managedRepos()).sort(), ["acme-agents/aidenhq-instance", "acme-agents/app", "acme/aidenhq"], "a GitHub instance repo is still managed");
});

test("create_repo is Tier 0 in an allowed org besides the agents org; a core repo's name, and an org nobody allowed, are refused", async (t) => {
  const { call } = await setup(t);
  const plan = (repo) => call("/aidenhq/v1/executor/plan", { kind: "github.create_repo", args: { repo }, requester: { kind: "job", roles: [] }, task: "t1" });
  const ok = await plan("partner/new-app");
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.raise, undefined);
  const own = await plan("acme-agents/aidenhq-instance");
  assert.match(own.json.error, /product or instance repo/);
  assert.match((await plan("stranger/new-app")).json.error, /outside the orgs/);
});

// Once GitHub is connected, the fleet org is where new repositories go (scripts/test/codehost-switch.test.ts): created as the
// owner, and the Engineer's first branch of the new app lands there.
test("connected: a new app's repository is created in the fleet org with the app starter and CI at the instance's pin, and its first branch lands there", async (t) => {
  const { root, outcomes, created, call } = await setup(t, { ci: true, routes: (m, p) => (m === "GET" && ["/repos/acme-agents/new-app", "/repos/acme-agents/new-app2", "/repos/acme/aidenhq", "/repos/acme-agents/aidenhq-instance"].includes(p) ? { status: 200, body: { default_branch: "main" } } : m === "POST" && /^\/repos\/acme-agents\/new-app2\/(pulls|issues)/.test(p) ? { status: 201, body: { number: 1, html_url: "https://github.com/acme-agents/new-app2/pull/1" } } : undefined) });
  // "GitHub": the product, whose modules/apps-platform/starter is the app starter, and the new repo as the code host creates it (a README).
  const bare = (slug, files) => {
    const origin = join(root, "github", `${slug}.git`);
    mkdirSync(origin, { recursive: true });
    sh(origin, "init", "--quiet", "--bare", "-b", "main");
    const seed = join(root, `seed-${slug.replace("/", "-")}`);
    sh(root, "init", "--quiet", "-b", "main", seed);
    for (const [f, text] of Object.entries(files)) { mkdirSync(join(seed, f, ".."), { recursive: true }); writeFileSync(join(seed, f), text); }
    sh(seed, "add", "-A");
    sh(seed, "commit", "--quiet", "-m", "init");
    sh(seed, "push", "--quiet", origin, "main");
    return origin;
  };
  const product = bare("acme/aidenhq", {
    "modules/apps-platform/starter/README.md": "the starter\n", "modules/apps-platform/starter/server.mjs": "// serve\n", "modules/apps-platform/starter/catalog.html": "dev\n",
    "modules/apps-platform/starter/.gitattributes": "catalog.html export-ignore\n.gitattributes export-ignore\n",
    "modules/ci/template/.github/workflows/ci.yml": "on: pull_request\n", "modules/ci/template/README.md": "the template\n", "modules/ci/template/.gitattributes": "README.md export-ignore\n.gitattributes export-ignore\n", "kernel/x.ts": "//\n",
  });
  const pin = sh(product, "rev-parse", "main");
  bare("acme-agents/aidenhq-instance", { "instance.yaml": `product: ${pin}\n` });
  const origin = bare("acme-agents/new-app", { "README.md": "new-app\n" });
  const readme = sh(origin, "rev-parse", "main");
  const create = { kind: "github.create_repo", args: { repo: "acme-agents/new-app" } };
  const plan = await call("/aidenhq/v1/executor/plan", { ...create, requester: { kind: "job", roles: [] }, task: "t1" });
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  assert.equal((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000c1", ...create, digest: "d", idempotency_key: "c" })).json.accepted, true);
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(created, ["acme-agents/new-app"]);
  assert.equal(outcomes[0]?.ok, true, JSON.stringify(outcomes));
  assert.match(outcomes[0].text, /with the app starter on main/);
  // main is GitHub's README commit plus one: the starter's and the CI template's files, less what their .gitattributes leave out.
  assert.equal(sh(origin, "rev-parse", "main^"), readme);
  assert.deepEqual(sh(origin, "ls-tree", "-r", "--name-only", "main").split("\n"), [".github/workflows/ci.yml", "README.md", "server.mjs"]);
  assert.equal(sh(origin, "show", "main:README.md"), "the starter");
  assert.equal(sh(origin, "log", "-1", "--format=%an <%ae>", "main"), "Owner One <1+owner1@users.noreply.github.com>");
  assert.match(sh(origin, "log", "-1", "--format=%B", "main"), /^Co-authored-by: AidenHQ code host <noreply@aidenhq\.ai>$/m);
  // A proposal's new app (publish_app with `seed`): the same seed, then its change set on a build/ branch.
  const origin2 = bare("acme-agents/new-app2", { "README.md": "new-app2\n" });
  const pub = { kind: "github.publish_app", args: { repo: "acme-agents/new-app2", branch: "build/0123456789ab", title: "feat: app", body: "b", seed: pin, files: [{ path: "src/main.ts", text: "x\n" }], delete: ["server.mjs"] } };
  assert.equal((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000c3", ...pub, digest: "d", idempotency_key: "s" })).json.accepted, true);
  for (let i = 0; i < 300 && outcomes.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[1]?.ok, true, JSON.stringify(outcomes));
  assert.deepEqual(sh(origin2, "ls-tree", "-r", "--name-only", "main").split("\n"), [".github/workflows/ci.yml", "README.md", "server.mjs"]);
  assert.deepEqual(sh(origin2, "ls-tree", "-r", "--name-only", "refs/heads/build/0123456789ab").split("\n"), [".github/workflows/ci.yml", "README.md", "src/main.ts"]);
  // Again on a seeded repo (a retry): the same seed stands; with nothing of its own, nothing more is written.
  const again = { kind: "github.publish_app", args: { ...pub.args, branch: "build/aaaaaaaaaaaa", files: [], delete: [] } };
  assert.equal((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000c4", ...again, digest: "d", idempotency_key: "t" })).json.accepted, true);
  for (let i = 0; i < 300 && outcomes.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(outcomes[2]?.text ?? "", /holds the app starter/, JSON.stringify(outcomes));
  outcomes.splice(1);
  // The Engineer's branch of it lands.
  const ws = join(root, "tasks", "TASK-2", "new-app");
  sh(root, "clone", "--quiet", origin, ws);
  sh(ws, "checkout", "--quiet", "-b", "first");
  writeFileSync(join(ws, "app.js"), "export const y = 2;\n");
  sh(ws, "add", "app.js");
  sh(ws, "commit", "--quiet", "-m", "first");
  const sha = boxBundle(ws, "first");
  const push = { kind: "github.push", args: { workspace: "TASK-2", only: [{ repo: "acme-agents/new-app", branch: "first", sha }] } };
  const p2 = await call("/aidenhq/v1/executor/plan", { ...push, requester: { kind: "job", roles: [] }, task: "t2" });
  assert.equal(p2.json.raise, undefined, JSON.stringify(p2.json)); // an ordinary branch of an agents-org repo: Tier 0
  assert.equal((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000c2", ...push, digest: "d", idempotency_key: "p" })).json.accepted, true);
  for (let i = 0; i < 300 && outcomes.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[1]?.ok, true, JSON.stringify(outcomes));
  assert.equal(sh(origin, "rev-parse", "refs/heads/first"), sha);
});

test("a PR to a repo outside ours is refused while its text or a commit message names our tooling", async (t) => {
  // A repo with no open PR: the ownership read the publish plan makes answers an empty list, never a failed read.
  const { root, call } = await setup(t, { routes: (m, p) => (m === "GET" && p === "/repos/partner/lib" ? { status: 200, body: { default_branch: "main" } }
    : m === "GET" && p.startsWith("/repos/partner/lib/pulls?") ? { status: 200, body: [] } : undefined) });
  const origin = join(root, "github", "partner", "lib.git");
  mkdirSync(origin, { recursive: true });
  sh(origin, "init", "--quiet", "--bare", "-b", "main");
  const ws = join(root, "tasks", "TASK-3", "lib");
  sh(root, "init", "--quiet", "-b", "main", ws);
  writeFileSync(join(ws, "README.md"), "lib\n");
  sh(ws, "add", "README.md");
  sh(ws, "commit", "--quiet", "-m", "init");
  sh(ws, "push", "--quiet", origin, "main");
  sh(ws, "checkout", "--quiet", "-b", "agent/TASK-3/fix");
  writeFileSync(join(ws, "lib.js"), "export const z = 3;\n");
  sh(ws, "add", "lib.js");
  sh(ws, "commit", "--quiet", "-m", "Fix the parser\n\nCo-authored-by: AidenHQ Engineer <noreply@aidenhq.ai>"); // the attribution trailer is the one allowed name
  const pr = (sha, text) => call("/aidenhq/v1/executor/plan", { kind: "github.pr", args: { workspace: "TASK-3", only: [{ repo: "partner/lib", branch: "agent/TASK-3/fix", sha }], text }, requester: { kind: "job", roles: [] }, task: "t3" });
  const clean = await pr(boxBundle(ws, "agent/TASK-3/fix"), { title: "Fix the parser", body: "Handles empty input." });
  assert.equal(clean.status, 200, JSON.stringify(clean.json));
  assert.match((await pr(boxBundle(ws, "agent/TASK-3/fix"), { title: "Fix the parser", body: "Found by the AidenHQ fleet." })).json.error, /mentions "AidenHQ"/);
  writeFileSync(join(ws, "lib.js"), "export const z = 4;\n");
  sh(ws, "commit", "--quiet", "-am", "Tweak, see /home/agent/notes");
  assert.match((await pr(boxBundle(ws, "agent/TASK-3/fix"), { title: "Fix the parser", body: "Handles empty input." })).json.error, /commit message on agent\/TASK-3\/fix mentions "\/home\/"/);
});

// A cancelled task's PR is left for a successor, but an ordinary engineer could not push another task's branch: the publish
// planner refused `agent/<old-task>/…` for everyone but a platform engineer, so the advertised handoff was impossible. The plan
// now grants exactly that branch, at the reviewer's tier, and only for an open PR whose recorded owner task is no longer open.
// The review's case: a non-platform engineer assigned to finish a cancelled task's *product* PR follows the left-open note and
// publishes to `agent/<old-task>/…`; the publish planner refused that branch because it is not the successor's own, so the
// advertised handoff was impossible. The plan now grants exactly that branch, at the reviewer's tier, only for an open PR whose
// recorded owner task is no longer open. (An agents-org repo has no branch namespace rule, so only the product repo needs this.)
test("publishing to a cancelled task's product PR branch is an authorized handoff, and only for that case", async (t) => {
  const url = "https://github.com/acme/aidenhq/pull/7";
  const openPr = "/repos/acme/aidenhq/pulls?state=open&head=acme%3Aagent%2FTASK-1%2Ffix";
  const branch = "agent/TASK-1/fix";
  const routes = (m, p) => (m === "GET" && p === openPr ? { status: 200, body: [{ number: 7, html_url: url, head: { sha: "a".repeat(40) } }] }
    : m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } } : undefined);
  // A successor's workspace (TASK-2) holding the head it publishes onto the opener's branch.
  const successor = (root) => {
    const origin = join(root, "github", "acme", "aidenhq.git");
    mkdirSync(dirname(origin), { recursive: true });
    if (!existsSync(origin)) { sh(root, "init", "--quiet", "--bare", "-b", "main", origin); const seed = join(root, "seed-product"); sh(root, "init", "--quiet", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "product\n"); sh(seed, "add", "README.md"); sh(seed, "commit", "--quiet", "-m", "init"); sh(seed, "push", "--quiet", origin, "main"); }
    const ws = join(root, "tasks", "TASK-2", "aidenhq");
    sh(root, "clone", "--quiet", origin, ws);
    sh(ws, "checkout", "--quiet", "-b", branch);
    writeFileSync(join(ws, "app.js"), "export const x = 2;\n");
    sh(ws, "add", "app.js"); sh(ws, "commit", "--quiet", "-m", "Finish the opener's change");
    return boxBundle(ws, branch);
  };
  const plan = (c, sha) => c.call("/aidenhq/v1/executor/plan", { kind: "github.pr", args: { workspace: "TASK-2", only: [{ repo: "acme/aidenhq", branch, sha }] }, requester: { kind: "job", roles: [] }, task: "t2" });
  const opener = (c, task) => { mkdirSync(join(c.root, "cache"), { recursive: true }); writeFileSync(join(c.root, "cache", "pr-tasks.json"), JSON.stringify({ [url.toLowerCase()]: { task, branch } })); };

  const handoff = await setup(t, { routes, taskStatus: (task) => (task === "ACME-1" ? "cancelled" : undefined) });
  const heir = successor(handoff.root);
  opener(handoff, "ACME-1");
  const granted = await plan(handoff, heir);
  assert.equal(granted.status, 200, JSON.stringify(granted.json));
  assert.equal(granted.json.raise, undefined, "granted, at Tier 0");

  // The opener's task still open keeps the branch its own: another task's push to it is refused as before.
  const live = await setup(t, { routes, taskStatus: () => "in_progress" });
  const other = successor(live.root);
  opener(live, "ACME-1");
  assert.match(JSON.stringify((await plan(live, other)).json), /isn't this task's branch/, "a live owner's branch is not a handoff");

  // A task the kernel cannot answer for is not open either, but an unreadable answer is not a guess: refused.
  const unknown = await setup(t, { routes, taskStatus: () => undefined });
  const blindHeir = successor(unknown.root);
  opener(unknown, "ACME-1");
  assert.match(JSON.stringify((await plan(unknown, blindHeir)).json), /isn't this task's branch/, "an unreadable owner is not a handoff");

  // No open PR on the branch: nothing to hand over, so no grant either.
  const none = await setup(t, { routes: (m, p) => (m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } } : undefined), taskStatus: () => "cancelled" });
  const strayHeir = successor(none.root);
  opener(none, "ACME-1");
  assert.match(JSON.stringify((await plan(none, strayHeir)).json), /isn't this task's branch/, "a branch no open PR stands on is no handoff");
});

// The handoff grant is re-decided under the branch lock: two successors can both be approved for one PR, and once the first
// publish makes the PR the successor's own (its task live) the second must not force-push it. A plain own-branch publish reads
// nothing extra and is unaffected.
test("an approved handoff is refused at execute once the PR's task is live again", async (t) => {
  const url = "https://github.com/acme/aidenhq/pull/7";
  const openPr = "/repos/acme/aidenhq/pulls?state=open&head=acme%3Aagent%2FTASK-1%2Ffix";
  const branch = "agent/TASK-1/fix";
  let live = false;
  const { root, call, outcomes } = await setup(t, {
    routes: (m, p) => (m === "GET" && p === openPr ? { status: 200, body: [{ number: 7, html_url: url, head: { sha: "a".repeat(40) } }] }
      : m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } } : undefined),
    taskStatus: (task) => (task === "ACME-1" ? (live ? "in_progress" : "cancelled") : undefined),
  });
  mkdirSync(join(root, "cache"), { recursive: true });
  writeFileSync(join(root, "cache", "pr-tasks.json"), JSON.stringify({ [url.toLowerCase()]: { task: "ACME-1", branch } }));
  const ws = join(root, "tasks", "TASK-2", "aidenhq");
  const origin = join(root, "github", "acme", "aidenhq.git");
  mkdirSync(dirname(origin), { recursive: true });
  sh(root, "init", "--quiet", "--bare", "-b", "main", origin);
  const seed = join(root, "seed-p2");
  sh(root, "init", "--quiet", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "product\n"); sh(seed, "add", "README.md"); sh(seed, "commit", "--quiet", "-m", "init"); sh(seed, "push", "--quiet", origin, "main");
  sh(root, "clone", "--quiet", origin, ws); sh(ws, "checkout", "--quiet", "-b", branch);
  writeFileSync(join(ws, "app.js"), "export const x = 2;\n"); sh(ws, "add", "app.js"); sh(ws, "commit", "--quiet", "-m", "Finish it");
  const sha = boxBundle(ws, branch);
  const args = { workspace: "TASK-2", only: [{ repo: "acme/aidenhq", branch, sha }] };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.pr", args, requester: { kind: "job", roles: [] }, task: "t2" });
  assert.equal(plan.json.raise, undefined, "granted when its owner is cancelled");
  // The PR became the successor's between approval and execution (another successor published): the push is refused, not forced.
  live = true;
  const ex = await call("/aidenhq/v1/executor/execute", { id: "k-0123456789abcdef", kind: "github.pr", args, digest: "d", idempotency_key: "i" });
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(ex.status, 200, JSON.stringify(ex.json));
  assert.equal(outcomes[0]?.ok, false, JSON.stringify(outcomes));
  assert.match(outcomes[0].text, /isn't this task's branch/);
});

// A branch whose ownership is unreadable -- an open PR on it that nobody here recorded, or a listing that fails -- is refused at
// plan time, not only under the lock: the reviewer must never be asked to read a card the push would then refuse. The branch name
// alone proves nothing once ownership has moved, so a branch in this task's own namespace is no exception.
test("a publish whose branch ownership is unreadable is refused when it is planned", async (t) => {
  const branch = "agent/TASK-2/fix";
  const head = "a".repeat(40);
  const pr = { number: 41, html_url: "https://github.com/acme/aidenhq/pull/41", base: { ref: "main" }, head: { sha: head } };
  const repo = (m, p) => (m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } } : undefined);
  const unrecorded = await setup(t, {
    routes: (m, p) => (m === "GET" && p === `/repos/acme/aidenhq/pulls?state=open&head=acme%3A${encodeURIComponent(branch)}` ? { status: 200, body: [pr] } : repo(m, p)),
    taskStatus: () => "in_progress",
  });
  const ws = join(unrecorded.root, "tasks", "TASK-2", "aidenhq");
  const origin = join(unrecorded.root, "github", "acme", "aidenhq.git");
  mkdirSync(dirname(origin), { recursive: true });
  sh(unrecorded.root, "init", "--quiet", "--bare", "-b", "main", origin);
  const seed = join(unrecorded.root, "seed-own");
  sh(unrecorded.root, "init", "--quiet", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "product\n"); sh(seed, "add", "README.md"); sh(seed, "commit", "--quiet", "-m", "init"); sh(seed, "push", "--quiet", origin, "main");
  sh(unrecorded.root, "clone", "--quiet", origin, ws); sh(ws, "checkout", "--quiet", "-b", branch);
  writeFileSync(join(ws, "app.js"), "export const x = 41;\n"); sh(ws, "add", "app.js"); sh(ws, "commit", "--quiet", "-m", "Fix it");
  const sha = boxBundle(ws, branch);
  const args = { workspace: "TASK-2", only: [{ repo: "acme/aidenhq", branch, sha }] };
  const plan = await unrecorded.call("/aidenhq/v1/executor/plan", { kind: "github.pr", args, requester: { kind: "job", roles: [] }, task: "t2" });
  assert.ok(plan.status >= 400 && plan.status < 500, JSON.stringify(plan.json));
  assert.match(plan.json.error, /isn't this task's branch/, "an open PR nobody recorded is not this task's to publish");

  // A listing that fails is unknown ownership, never "free": the same refusal, from the same plan.
  const blind = await setup(t, {
    routes: (m, p) => (m === "GET" && p.startsWith(`/repos/acme/aidenhq/pulls?`) ? { status: 502, body: { message: "GitHub: unavailable" } } : repo(m, p)),
    taskStatus: () => "in_progress",
  });
  const ws2 = join(blind.root, "tasks", "TASK-2", "aidenhq");
  const origin2 = join(blind.root, "github", "acme", "aidenhq.git");
  mkdirSync(dirname(origin2), { recursive: true });
  sh(blind.root, "init", "--quiet", "--bare", "-b", "main", origin2);
  const seed2 = join(blind.root, "seed-blind");
  sh(blind.root, "init", "--quiet", "-b", "main", seed2); writeFileSync(join(seed2, "README.md"), "product\n"); sh(seed2, "add", "README.md"); sh(seed2, "commit", "--quiet", "-m", "init"); sh(seed2, "push", "--quiet", origin2, "main");
  sh(blind.root, "clone", "--quiet", origin2, ws2); sh(ws2, "checkout", "--quiet", "-b", branch);
  writeFileSync(join(ws2, "app.js"), "export const x = 42;\n"); sh(ws2, "add", "app.js"); sh(ws2, "commit", "--quiet", "-m", "Fix it");
  const sha2 = boxBundle(ws2, branch);
  const refused = await blind.call("/aidenhq/v1/executor/plan", { kind: "github.pr", args: { workspace: "TASK-2", only: [{ repo: "acme/aidenhq", branch, sha: sha2 }] }, requester: { kind: "job", roles: [] }, task: "t2" });
  assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused.json));
  assert.match(refused.json.error, /isn't this task's branch/, "a failed ownership read is refused, not guessed");
});

// The plan binds the base it reviewed the change against, and the PR may be retargeted between the kernel's revalidation and the
// branch lock. The push rewrites the branch under whichever PRs are open now, so a base that moved is refused before it lands:
// the diff would go into a proposal nobody read it against.
test("a publish whose PR was retargeted after approval is refused under the lock, before the push", async (t) => {
  const branch = "agent/ACME-40/fix";
  const url = "https://github.com/acme/aidenhq/pull/40";
  let base = "release-2";
  const pr = () => ({ number: 40, html_url: url, base: { ref: base }, head: { sha: "a".repeat(40) } });
  const { root, call, outcomes, ghCalls } = await setup(t, {
    routes: (m, p) => (m === "GET" && p === `/repos/acme/aidenhq/pulls?state=open&head=acme%3A${encodeURIComponent(branch)}` ? { status: 200, body: [pr()] }
      : m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } }
        : m === "PATCH" && p === "/repos/acme/aidenhq/pulls/40" ? { status: 200, body: pr() } : undefined),
    taskStatus: (task) => (task === "ACME-40" ? "cancelled" : undefined),
  });
  mkdirSync(join(root, "cache"), { recursive: true });
  writeFileSync(join(root, "cache", "pr-tasks.json"), JSON.stringify({ [url.toLowerCase()]: { task: "ACME-40", branch } }));
  const origin = join(root, "github", "acme", "aidenhq.git");
  mkdirSync(dirname(origin), { recursive: true });
  sh(root, "init", "--quiet", "--bare", "-b", "main", origin);
  const seed = join(root, "seed-p40");
  sh(root, "init", "--quiet", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "product\n"); sh(seed, "add", "README.md"); sh(seed, "commit", "--quiet", "-m", "init"); sh(seed, "push", "--quiet", origin, "main");
  sh(seed, "checkout", "--quiet", "-b", "release-2"); writeFileSync(join(seed, "rel.txt"), "release\n"); sh(seed, "add", "rel.txt"); sh(seed, "commit", "--quiet", "-m", "release"); sh(seed, "push", "--quiet", origin, "release-2");
  const ws = join(root, "tasks", "TASK-40", "aidenhq");
  sh(root, "clone", "--quiet", origin, ws); sh(ws, "checkout", "--quiet", "-b", branch, "origin/release-2");
  writeFileSync(join(ws, "app.js"), "export const x = 40;\n"); sh(ws, "add", "app.js"); sh(ws, "commit", "--quiet", "-m", "Finish it");
  const sha = boxBundle(ws, branch);
  const args = { workspace: "TASK-40", only: [{ repo: "acme/aidenhq", branch, sha }], text: { title: "fix(release): finish it", body: "Why." } };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.pr", args, requester: { kind: "job", roles: [] }, task: "t40" });
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  assert.equal(plan.json.targets[`acme/aidenhq ${branch}`].base_branch, "release-2", "reviewed against the PR's own base");
  // Retargeted after the plan, before the lock: the same approval now means a force-push into a base nobody read.
  base = "main";
  const ex = await call("/aidenhq/v1/executor/execute", { id: "k-0123456789abcdf8", kind: "github.pr", args, digest: "d", idempotency_key: "i" });
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(ex.status, 200, JSON.stringify(ex.json));
  assert.equal(outcomes[0]?.ok, false, JSON.stringify(outcomes));
  assert.match(outcomes[0].text, /now targets `main`, not `release-2`/);
  assert.ok(!outcomes[0].text.includes("PRs:"), "nothing was published");
  assert.equal(ghCalls.some((c) => c.method === "PATCH"), false, "the PR was not edited");
  const landed = (() => { try { return sh(origin, "rev-parse", "--verify", `refs/heads/${branch}`); } catch { return ""; } })();
  assert.equal(landed, "", "the branch was not pushed");
});

// One push moves the shared head ref, so every open PR on it advances, not only the one into the base this publish planned:
// ownership is checked on all of them. A live other task's PR into another base is refused -- its change never entered this
// build's review, and approval for this PR says nothing about it -- before anything is pushed.
test("a push that would also advance a live other task's PR into another base is refused, before the push", async (t) => {
  const branch = "agent/ACME-50/fix";
  const mine = "https://github.com/acme/aidenhq/pull/50";
  const theirs = "https://github.com/acme/aidenhq/pull/51";
  const pulls = `/repos/acme/aidenhq/pulls?state=open&head=acme%3A${encodeURIComponent(branch)}`;
  const prs = [
    { number: 50, html_url: mine, base: { ref: "main" }, head: { sha: "a".repeat(40) } },
    { number: 51, html_url: theirs, base: { ref: "release-2" }, head: { sha: "a".repeat(40) } },
  ];
  const { root, call, ghCalls } = await setup(t, {
    routes: (m, p) => (m === "GET" && p === pulls ? { status: 200, body: prs }
      : m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } } : undefined),
    taskStatus: (task) => ({ "ACME-50": "in_progress", "ACME-51": "in_progress" })[task],
  });
  mkdirSync(join(root, "cache"), { recursive: true });
  writeFileSync(join(root, "cache", "pr-tasks.json"), JSON.stringify({ [mine]: { task: "ACME-50", branch }, [theirs]: { task: "ACME-51", branch } }));
  const origin = join(root, "github", "acme", "aidenhq.git");
  mkdirSync(dirname(origin), { recursive: true });
  sh(root, "init", "--quiet", "--bare", "-b", "main", origin);
  const seed = join(root, "seed-p50");
  sh(root, "init", "--quiet", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "product\n"); sh(seed, "add", "README.md"); sh(seed, "commit", "--quiet", "-m", "init"); sh(seed, "push", "--quiet", origin, "main");
  sh(seed, "checkout", "--quiet", "-b", "release-2"); writeFileSync(join(seed, "rel.txt"), "release\n"); sh(seed, "add", "rel.txt"); sh(seed, "commit", "--quiet", "-m", "release"); sh(seed, "push", "--quiet", origin, "release-2");
  const ws = join(root, "tasks", "ACME-50", "aidenhq");
  sh(root, "clone", "--quiet", origin, ws); sh(ws, "checkout", "--quiet", "-b", branch);
  writeFileSync(join(ws, "app.js"), "export const x = 50;\n"); sh(ws, "add", "app.js"); sh(ws, "commit", "--quiet", "-m", "Fix it");
  const sha = boxBundle(ws, branch);
  const args = { workspace: "ACME-50", only: [{ repo: "acme/aidenhq", branch, sha }], text: { title: "fix(widget): it", body: "Why." } };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.pr", args, requester: { kind: "job", roles: [] }, task: "acme-50" });
  assert.ok(plan.status >= 400 && plan.status < 500, JSON.stringify(plan.json));
  assert.match(plan.json.error, /isn't this task's branch/, "a sibling PR into another base a live task owns is not this publish's to advance");
  assert.equal(ghCalls.some((c) => c.method === "PATCH" || c.method === "POST"), false, "nothing was written");
  const landed = (() => { try { return sh(origin, "rev-parse", "--verify", `refs/heads/${branch}`); } catch { return ""; } })();
  assert.equal(landed, "", "the branch was not pushed");
});

// The shared-branch case in its smallest form: the head's PR into the default branch is this task's, and a second PR from the same
// head into `release` belongs to another live task. The push moves the one head ref, so it advances the release PR too, without
// that task's authorization: ownership is read across every open PR on the head, not the first one's base, and the publish is
// refused before anything is pushed.
test("a shared branch's other-base PR, owned by a live task, blocks the publish", async (t) => {
  const branch = "agent/ACME-60/fix";
  const mine = "https://github.com/acme/aidenhq/pull/60";
  const theirs = "https://github.com/acme/aidenhq/pull/61";
  const pulls = `/repos/acme/aidenhq/pulls?state=open&head=acme%3A${encodeURIComponent(branch)}`;
  // GitHub lists the publisher's `main` PR first: the old base-filtered check would keep only that one and never see the release PR.
  const prs = [
    { number: 60, html_url: mine, base: { ref: "main" }, head: { sha: "a".repeat(40) } },
    { number: 61, html_url: theirs, base: { ref: "release" }, head: { sha: "a".repeat(40) } },
  ];
  const { root, call, ghCalls } = await setup(t, {
    routes: (m, p) => (m === "GET" && p === pulls ? { status: 200, body: prs }
      : m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } } : undefined),
    taskStatus: (task) => ({ "ACME-60": "in_progress", "ACME-61": "in_progress" })[task],
  });
  mkdirSync(join(root, "cache"), { recursive: true });
  writeFileSync(join(root, "cache", "pr-tasks.json"), JSON.stringify({ [mine]: { task: "ACME-60", branch }, [theirs]: { task: "ACME-61", branch } }));
  const origin = join(root, "github", "acme", "aidenhq.git");
  mkdirSync(dirname(origin), { recursive: true });
  sh(root, "init", "--quiet", "--bare", "-b", "main", origin);
  const seed = join(root, "seed-p60");
  sh(root, "init", "--quiet", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "product\n"); sh(seed, "add", "README.md"); sh(seed, "commit", "--quiet", "-m", "init"); sh(seed, "push", "--quiet", origin, "main");
  sh(seed, "checkout", "--quiet", "-b", "release"); writeFileSync(join(seed, "rel.txt"), "release\n"); sh(seed, "add", "rel.txt"); sh(seed, "commit", "--quiet", "-m", "release"); sh(seed, "push", "--quiet", origin, "release");
  const ws = join(root, "tasks", "ACME-60", "aidenhq");
  sh(root, "clone", "--quiet", origin, ws); sh(ws, "checkout", "--quiet", "-b", branch);
  writeFileSync(join(ws, "app.js"), "export const x = 60;\n"); sh(ws, "add", "app.js"); sh(ws, "commit", "--quiet", "-m", "Fix it");
  const sha = boxBundle(ws, branch);
  const args = { workspace: "ACME-60", only: [{ repo: "acme/aidenhq", branch, sha }], text: { title: "fix(release): it", body: "Why." } };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.pr", args, requester: { kind: "job", roles: [] }, task: "acme-60" });
  assert.ok(plan.status >= 400 && plan.status < 500, JSON.stringify(plan.json));
  assert.match(plan.json.error, /isn't this task's branch/, "the other-base PR's live owner blocks the publish");
  assert.equal(ghCalls.some((c) => c.method === "PATCH" || c.method === "POST"), false, "nothing was written");
  const landed = (() => { try { return sh(origin, "rev-parse", "--verify", `refs/heads/${branch}`); } catch { return ""; } })();
  assert.equal(landed, "", "the shared branch was not pushed");
});

// The same branch with a sibling into another base both recorded to this task: the push advances both, so both stay this task's.
// The one bound (the first) is the base the change is reviewed against, and the sibling is not edited -- only its head moved.
test("a task's own branch with a same-task sibling into another base publishes, and keeps both PRs its own", async (t) => {
  const branch = "agent/ACME-52/fix";
  const main = "https://github.com/acme/aidenhq/pull/52";
  const rel = "https://github.com/acme/aidenhq/pull/53";
  const pulls = `/repos/acme/aidenhq/pulls?state=open&head=acme%3A${encodeURIComponent(branch)}`;
  const prs = [
    { number: 52, html_url: main, base: { ref: "release-2" }, head: { sha: "a".repeat(40) } },
    { number: 53, html_url: rel, base: { ref: "release-3" }, head: { sha: "a".repeat(40) } },
  ];
  const { root, call, outcomes, ghCalls } = await setup(t, {
    routes: (m, p) => (m === "GET" && p === pulls ? { status: 200, body: prs }
      : m === "GET" && p === "/repos/acme/aidenhq" ? { status: 200, body: { default_branch: "main" } }
        : m === "PATCH" && p === "/repos/acme/aidenhq/pulls/52" ? { status: 200, body: prs[0] } : undefined),
    taskStatus: (task) => (task === "ACME-52" ? "in_progress" : undefined),
  });
  mkdirSync(join(root, "cache"), { recursive: true });
  writeFileSync(join(root, "cache", "pr-tasks.json"), JSON.stringify({ [main]: { task: "ACME-52", branch }, [rel]: { task: "ACME-52", branch } }));
  const origin = join(root, "github", "acme", "aidenhq.git");
  mkdirSync(dirname(origin), { recursive: true });
  sh(root, "init", "--quiet", "--bare", "-b", "main", origin);
  const seed = join(root, "seed-p52");
  sh(root, "init", "--quiet", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "product\n"); sh(seed, "add", "README.md"); sh(seed, "commit", "--quiet", "-m", "init"); sh(seed, "push", "--quiet", origin, "main");
  for (const b of ["release-2", "release-3"]) { sh(seed, "checkout", "--quiet", "-b", b); writeFileSync(join(seed, `${b}.txt`), b + "\n"); sh(seed, "add", `${b}.txt`); sh(seed, "commit", "--quiet", "-m", b); sh(seed, "push", "--quiet", origin, b); }
  sh(seed, "checkout", "--quiet", "main");
  const ws = join(root, "tasks", "ACME-52", "aidenhq");
  sh(root, "clone", "--quiet", origin, ws); sh(ws, "checkout", "--quiet", "-b", branch, "origin/release-2");
  writeFileSync(join(ws, "app.js"), "export const x = 52;\n"); sh(ws, "add", "app.js"); sh(ws, "commit", "--quiet", "-m", "Fix it");
  const sha = boxBundle(ws, branch);
  const args = { workspace: "ACME-52", only: [{ repo: "acme/aidenhq", branch, sha }], text: { title: "fix(release): it", body: "Why." } };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.pr", args, requester: { kind: "job", roles: [] }, task: "acme-52" });
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  assert.equal(plan.json.targets[`acme/aidenhq ${branch}`].base_branch, "release-2", "reviewed against the base its bound PR targets");
  await call("/aidenhq/v1/executor/execute", { id: "k-0000000000000521", kind: "github.pr", args, digest: "d", idempotency_key: "p52" });
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[0]?.ok, true, JSON.stringify(outcomes));
  const recorded = JSON.parse(readFileSync(join(root, "cache", "pr-tasks.json"), "utf8"));
  assert.deepEqual([recorded[main].task, recorded[rel].task], ["ACME-52", "ACME-52"], "only the bound PR is edited; both stay this task's");
  assert.equal(ghCalls.filter((c) => c.method === "PATCH").length, 1, "the sibling is not edited, only advanced with the head");
});

// A republish sends the PR's text as a full PATCH, so a blank body coming from the CLI (no --body-file) used to replace the
// description with the footer alone. An absent or blank body is left out of the PATCH, a blank title too, and when no text
// remains no PATCH is issued at all: the head is pushed and the PR stays as it is. A real body still replaces it, footered once.
test("an open PR keeps its description when a republish sends a blank body; a real body still replaces it once", async (t) => {
  const url = "https://github.com/acme-agents/widget/pull/7";
  const open = "/repos/acme-agents/widget/pulls?state=open&head=acme-agents%3Afeature&base=main";
  const { sha, outcomes, ghCalls, call } = await setup(t, {
    routes: (m, p) =>
      m === "GET" && p === open ? { status: 200, body: [{ number: 7, html_url: url, head: { sha } }] }
        : m === "PATCH" && p === "/repos/acme-agents/widget/pulls/7" ? { status: 200, body: { number: 7, html_url: url } }
          : undefined,
  });
  const patches = () => ghCalls.filter((c) => c.method === "PATCH" && c.path === "/repos/acme-agents/widget/pulls/7");
  let n = 0;
  const republish = async (text) => {
    const id = `k-${String(++n).padStart(16, "0")}`;
    const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }], text };
    assert.deepEqual((await call("/aidenhq/v1/executor/execute", { id, kind: "github.pr", args, digest: "d", idempotency_key: id })).json, { accepted: true });
    for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
    const out = outcomes.shift();
    assert.equal(out?.ok, true, JSON.stringify(out));
    return out;
  };

  // The title updates; the blank body is not a field of the PATCH, so GitHub's description is untouched.
  await republish({ title: "fix(widget): keep the description", body: "" });
  assert.equal(patches().length, 1);
  assert.deepEqual(patches()[0].body, { title: "fix(widget): keep the description" }, "a blank body is left out of the PATCH");
  // Whitespace-only is blank the same way.
  await republish({ title: "fix(widget): keep the description", body: "  \n\t" });
  assert.deepEqual(patches()[1].body, { title: "fix(widget): keep the description" });
  // Nothing of the text remains: no text PATCH at all, and the PR that already exists is returned.
  const before = patches().length;
  const out = await republish({ title: " ", body: "" });
  assert.equal(patches().length, before, "no title and no body: no PATCH is issued");
  assert.match(out.text, /https:\/\/github\.com\/acme-agents\/widget\/pull\/7/);
  // A real body replaces the description, carrying the footer exactly once.
  await republish({ title: "fix(widget): keep the description", body: "Why it changed." });
  const sent = patches().at(-1).body;
  assert.equal(sent.title, "fix(widget): keep the description");
  assert.match(sent.body, /^Why it changed\./);
  assert.equal(sent.body.split("[AidenHQ](https://aidenhq.ai)").length - 1, 1, "one footer");
});

// An open PR keeps its description, but a new PR still opens with the asking agent's footer alone: that is its attribution.
test("a new PR with a blank body still opens with the asking agent's footer", async (t) => {
  const url = "https://github.com/acme-agents/widget/pull/8";
  const { sha, outcomes, ghCalls, call } = await setup(t, {
    routes: (m, p) =>
      m === "GET" && p === "/repos/acme-agents/widget/pulls?state=open&head=acme-agents%3Afeature&base=main" ? { status: 200, body: [] }
        : m === "POST" && p === "/repos/acme-agents/widget/pulls" ? { status: 201, body: { number: 8, html_url: url, head: { sha } } }
          : undefined,
  });
  const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }], text: { title: "fix(widget): new PR", body: "" } };
  await call("/aidenhq/v1/executor/execute", { id: "k-0000000000000123", kind: "github.pr", args, digest: "d", idempotency_key: "new" });
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[0]?.ok, true, JSON.stringify(outcomes));
  const post = ghCalls.find((c) => c.method === "POST" && c.path === "/repos/acme-agents/widget/pulls");
  assert.equal(post?.body.title, "fix(widget): new PR");
  assert.equal(post?.body.body.split("[AidenHQ](https://aidenhq.ai)").length - 1, 1, "the new PR carries one footer");
});

// The CLI now sends `text` without `body` when there is no --body-file; the kernel's strict args schema must accept it, or
// the fix would be refused before the service's guard ever runs.
test("a publish with hold puts ship:stop on the PR; a later publish without it lifts that hold, never a person's label", async (t) => {
  const url = "https://github.com/acme-agents/widget/pull/7";
  const open = "/repos/acme-agents/widget/pulls?state=open&head=acme-agents%3Afeature&base=main";
  const { sha, outcomes, ghCalls, call } = await setup(t, {
    routes: (m, p) =>
      m === "GET" && p === open ? { status: 200, body: [{ number: 7, html_url: url, head: { sha } }] }
        : m === "PATCH" && p === "/repos/acme-agents/widget/pulls/7" ? { status: 200, body: { number: 7, html_url: url } }
          : m === "POST" && p === "/repos/acme-agents/widget/issues/7/labels" ? { status: 200, body: [] }
          : m === "DELETE" && p === "/repos/acme-agents/widget/issues/7/labels/ship%3Astop" ? { status: 200, body: [] }
            : undefined,
  });
  const labelCalls = () => ghCalls.filter((c) => /\/issues\/7\/labels/.test(c.path)).map((c) => `${c.method} ${c.body ? JSON.stringify(c.body) : ""}`.trim());
  let n = 0;
  const publish = async (hold) => {
    const id = `k-${String(++n).padStart(16, "0")}`;
    const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }], text: { title: "fix(widget): wait", body: "" }, ...(hold ? { hold: true } : {}) };
    assert.deepEqual((await call("/aidenhq/v1/executor/execute", { id, kind: "github.pr", args, digest: "d", idempotency_key: id })).json, { accepted: true });
    for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
    const out = outcomes.shift();
    assert.equal(out?.ok, true, JSON.stringify(out));
  };
  await publish(false);
  assert.deepEqual(labelCalls(), [], "a PR nobody held is left alone, a person's own ship:stop included");
  await publish(true);
  assert.deepEqual(labelCalls(), ['POST {"labels":["ship:stop"]}']);
  await publish(false);
  assert.deepEqual(labelCalls(), ['POST {"labels":["ship:stop"]}', "DELETE"], "the republish lifts the hold");
  await publish(false);
  assert.equal(labelCalls().length, 2, "and only once");
});

test("a PR's card carries the branch's diff for the reviewer (#744): every kind renders its plan's facts", async (t) => {
  let pulls = {};
  const { sha, ws, origin, call } = await setup(t, { routes: (method, path) => (path in pulls ? { status: 200, body: pulls[path] } : /\/commits\/\w+\/(check-runs|status)/.test(path) ? { status: 200, body: { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }], statuses: [] } } : undefined) });
  const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }] };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.pr", args, requester: { kind: "job", roles: [] }, task: "t1" });
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  // The manifest's card (one template for every kind), rendered as the kernel files it.
  const manifest = readFileSync(new URL("../module.yaml", import.meta.url), "utf8");
  for (const k of ["push", "pr", "merge", "close", "create_repo"]) assert.match(manifest, new RegExp(`^  ${k}: \\{.*card: [&*]card`, "m"));
  const template = Object.fromEntries([.../(\w+): "(\{\{\w+\}\})"/g[Symbol.matchAll](/card: &card \{([^}]*\}\}[^}]*)*\}/.exec(manifest)[0])].map((m) => [m[1], m[2]]));
  const card = render(template, { ...args, ...plan.json.facts });
  assert.equal(card.target, "acme-agents/widget `feature`");
  assert.match(card.details, /^\+export const x = 1;$/m);

  // Its merge's card carries the PR's diff at its head, read from GitHub.
  sh(origin, "fetch", "--quiet", ws, `${sha}:refs/heads/feature`);
  const main = sh(origin, "rev-parse", "main");
  pulls = { "/repos/acme-agents/widget/pulls/1": { number: 1, head: { sha }, base: { sha: main, ref: "main" }, changed_files: 2, user: { login: "acme-app[bot]" } }, "/repos/acme-agents/widget/pulls/1/files?per_page=100": [{ filename: "app.js" }, { filename: ".gitattributes" }] };
  const merge = await call("/aidenhq/v1/executor/plan", { kind: "github.merge", args: { prs: [{ repo: "acme-agents/widget", number: 1, head: sha }] }, requester: { kind: "job", roles: [] }, task: "t1" });
  assert.equal(merge.status, 200, JSON.stringify(merge.json));
  // The record binds the PR's head and its base (branch and tip), and carries that branch so the merge refuses a retarget since.
  assert.deepEqual(merge.json.targets["acme-agents/widget#1"], { repo: "acme-agents/widget", ref: "pull/1", commit: sha, base_sha: main, base_branch: "main" });
  assert.equal(merge.json.args.prs[0].base, "main");
  assert.match(merge.json.facts.diff, /^\+export const x = 1;$/m);
});

test("a job's branch lands from its workspace; no hook, filter or fsmonitor of the workspace runs", async (t) => {
  const { root, marker, origin, sha, outcomes, call } = await setup(t);
  const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }] };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.push", args, requester: { kind: "job", roles: [] }, task: "t1" });
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  assert.equal(plan.json.raise, undefined); // an ordinary branch of an agents-org repo: Tier 0
  assert.equal(plan.json.targets["acme-agents/widget feature"].commit, sha);
  // The plan names the base its publish will use: a default-branch switch after approval makes the record stale (not an edit of
  // the PR into the new base).
  assert.equal(plan.json.targets["acme-agents/widget feature"].base_branch, "main");
  const ex = await call("/aidenhq/v1/executor/execute", { id: "k-0123456789abcdef", kind: "github.push", args, digest: "d", idempotency_key: "i" });
  assert.deepEqual(ex.json, { accepted: true });
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[0]?.ok, true, JSON.stringify(outcomes));
  assert.equal(sh(origin, "rev-parse", "refs/heads/feature"), sha);
  assert.equal(existsSync(marker), false, "a workspace hook, filter or fsmonitor ran");
  assert.match(readFileSync(join(root, "cache", ".reviewed-refs.jsonl"), "utf8"), /"repo":"acme-agents\/widget","ref":"refs\/ws\/TASK-1\/feature"/, "the kept head is noted for pruning");
});

test("a head is the runner's own only in the repo it was pushed to: the same commit as a PR on a listed repo is reviewed, never Tier 0", async (t) => {
  let pulls = {};
  const checks = { status: 200, body: { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }], statuses: [] } };
  const { root, origin, sha, outcomes, call } = await setup(t, { listed: ["globex/payments"], routes: (method, path) => (path in pulls ? { status: 200, body: pulls[path] } : /\/commits\/\w+\/(check-runs|status)/.test(path) ? checks : undefined) });
  const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }] };
  assert.equal((await call("/aidenhq/v1/executor/plan", { kind: "github.push", args, requester: { kind: "job", roles: [] }, task: "t1" })).status, 200);
  await call("/aidenhq/v1/executor/execute", { id: "k-0123456789abcdee", kind: "github.push", args, digest: "d", idempotency_key: "i" });
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[0]?.ok, true, JSON.stringify(outcomes));
  // The same commit, opened as a PR on a listed repo outside the agents org.
  const other = join(root, "github", "globex", "payments.git");
  mkdirSync(other, { recursive: true });
  sh(other, "init", "--quiet", "--bare", "-b", "main");
  sh(origin, "push", "--quiet", other, "main", `${sha}:refs/heads/feature`);
  const main = sh(origin, "rev-parse", "main");
  const pr = (repo) => ({ [`/repos/${repo}/pulls/1`]: { number: 1, head: { sha }, base: { sha: main }, changed_files: 2, user: { login: "someone" } }, [`/repos/${repo}/pulls/1/files?per_page=100`]: [{ filename: "app.js" }, { filename: ".gitattributes" }] });
  pulls = { ...pr("acme-agents/widget"), ...pr("globex/payments") };
  const merge = (repo) => call("/aidenhq/v1/executor/plan", { kind: "github.merge", args: { prs: [{ repo, number: 1, head: sha }] }, requester: { kind: "job", roles: [] }, task: "t1" });
  const own = await merge("acme-agents/widget");
  assert.equal(own.status, 200, JSON.stringify(own.json));
  assert.equal(own.json.raise, undefined, "pushed to this repo: Tier 0");
  const elsewhere = await merge("globex/payments");
  assert.equal(elsewhere.status, 200, JSON.stringify(elsewhere.json));
  assert.deepEqual([elsewhere.json.raise?.tier, elsewhere.json.raise?.rule], [1, "listed-merge-foreign-head"]);
});

// GitHub refuses any commit that creates or updates a workflow file when the OAuth grant lacks `workflow`; its words in the git
// child's stderr are the only signal. The push path turns them into the typed need, hands it to the retrying need queue, and
// fails with the same 403 a scope need gets, never a bare git failure.
test("a push GitHub refuses for the missing workflow scope is the typed scope need, and the need queue hears it", async (t) => {
  const { origin, wfSha, outcomes, reported, call } = await setup(t, {
    // The sign-in's scopes cannot be read here, so only git's own refusal can name the need.
    scopes: () => [],
    remoteHooks: "#!/bin/sh\necho \"refusing to allow an OAuth App to create or update workflow '.github/workflows/ci.yml' without 'workflow' scope\" >&2\nexit 1\n",
  });
  const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "workflow", sha: wfSha }] };
  assert.equal((await call("/aidenhq/v1/executor/plan", { kind: "github.push", args, requester: { kind: "job", roles: [] }, task: "t1" })).status, 200);
  assert.deepEqual((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000e1", kind: "github.push", args, digest: "d", idempotency_key: "wf" })).json, { accepted: true });
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[0]?.ok, false, JSON.stringify(outcomes));
  assert.match(outcomes[0].text, /GitHub needs the `workflow` permission: reconnect GitHub on the board \(Settings, Connections\)/);
  assert.throws(() => sh(origin, "rev-parse", "--verify", "refs/heads/workflow"), "the refused branch is not on GitHub");
  // The need goes through github-mcp's queue, which keeps and retries it when the kernel can't take it.
  assert.deepEqual(reported, [{ need: { cause: "scope", scope: "workflow" }, detail: "GitHub needs the `workflow` permission: reconnect GitHub on the board (Settings, Connections)" }]);
});

// The branch's rules decide how a publish lands, read before anything is pushed: a read GitHub can't answer refuses the publish with
// its reason; a private repo on a plan without rulesets has none, so it is the ordinary git push.
test("a rules read GitHub can't answer is a refused publish; a plan without rulesets is a git push", async (t) => {
  for (const [rules, ok] of [[{ status: 502, body: { message: "Bad Gateway" } }, false], [{ status: 403, body: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." } }, true]]) {
    const { origin, sha, outcomes, call } = await setup(t, { routes: (m, path) => (path.includes("/rules/branches/") ? rules : undefined) });
    const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }] };
    assert.equal((await call("/aidenhq/v1/executor/plan", { kind: "github.push", args, requester: { kind: "job", roles: [] }, task: "t1" })).status, 200);
    await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000e9", kind: "github.push", args, digest: "d", idempotency_key: "r" });
    for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(outcomes[0]?.ok, ok, JSON.stringify(outcomes));
    if (ok) assert.equal(sh(origin, "rev-parse", "refs/heads/feature"), sha, "the box's own commit, pushed");
    else {
      assert.match(outcomes[0].text, /^publish-refused: .*rules read: 502 Bad Gateway/);
      assert.throws(() => sh(origin, "rev-parse", "--verify", "refs/heads/feature"), "nothing pushed");
    }
  }
});

test("held write resumes on reconnect", async (t) => {
  let on = false;
  const { origin, sha, outcomes, call, handle } = await setup(t, { connected: () => on });
  const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }] };
  assert.equal((await call("/aidenhq/v1/executor/plan", { kind: "github.push", args, requester: { kind: "job", roles: [] }, task: "t1" })).status, 200);
  assert.deepEqual((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000d1", kind: "github.push", args, digest: "d", idempotency_key: "h" })).json, { accepted: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await call("/aidenhq/v1/executor/status", { id: "k-00000000000000d1" })).json.state, "running");
  assert.throws(() => sh(origin, "rev-parse", "--verify", "refs/heads/feature"), "nothing is pushed while GitHub is disconnected");
  on = true;
  await handle.stepHeld();
  await handle.stepHeld(); // a second step runs nothing again
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(sh(origin, "rev-parse", "refs/heads/feature"), sha);
  assert.equal(outcomes.length, 1, JSON.stringify(outcomes));
  assert.equal(outcomes[0].ok, true);
  assert.equal((await call("/aidenhq/v1/executor/status", { id: "k-00000000000000d1" })).json.state, "done");
});

test("a held write whose record was cancelled while held does not run", async (t) => {
  let on = false;
  const { origin, sha, outcomes, states, call, handle } = await setup(t, { connected: () => on });
  const args = { workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }] };
  assert.equal((await call("/aidenhq/v1/executor/plan", { kind: "github.push", args, requester: { kind: "job", roles: [] }, task: "t1" })).status, 200);
  await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000d3", kind: "github.push", args, digest: "d", idempotency_key: "h3" });
  await new Promise((r) => setTimeout(r, 50));
  states["k-00000000000000d3"] = "cancelled";
  on = true;
  await handle.stepHeld();
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.throws(() => sh(origin, "rev-parse", "--verify", "refs/heads/feature"), "a cancelled record is not pushed");
  assert.equal(outcomes[0]?.ok, false, JSON.stringify(outcomes));
});

test("editing a comment is allowed only for one the kernel recorded as ours", async (t) => {
  const { call, oursRefs, ghCalls } = await setup(t, { routes: (m, p) => (m === "PATCH" && p === "/repos/acme-agents/widget/issues/comments/55" ? { status: 200, body: { id: 55 } } : undefined) });
  const edit = { repo: "acme-agents/widget", number: 3, id: 55, body: "x" };
  assert.equal((await call("/ops/comment", edit)).status, 403);
  assert.equal(ghCalls.some((c) => c.method === "PATCH"), false);
  oursRefs.add("github:acme-agents/widget#3/comment/55");
  assert.equal((await call("/ops/comment", edit)).status, 200);
});

test("a comment with a marker and no id edits this account's own comment that carries it, else posts once; a deleted id falls back to the marker", async (t) => {
  const mine = { id: 55, user: { login: "Owner1" }, body: "<!-- m -->\nold" };
  const mention = { id: 54, user: { login: "owner" }, body: "see <!-- m --> quoted" };
  const quoted = { id: 56, user: { login: "someone" }, body: "<!-- m -->\nquoting it" };
  let comments = [quoted, mention, mine];
  const { call, ghCalls, oursRefs } = await setup(t, { routes: (m, p) => (m === "GET" && p.startsWith("/repos/acme-agents/widget/issues/3/comments") ? { status: 200, body: comments } : m === "PATCH" && p === "/repos/acme-agents/widget/issues/comments/55" ? { status: 200, body: { id: 55 } } : m === "POST" && p === "/repos/acme-agents/widget/issues/3/comments" ? { status: 201, body: { id: 77 } } : undefined) });
  oursRefs.add("github:acme-agents/widget#3/comment/55");
  const post = { repo: "acme-agents/widget", number: 3, body: "<!-- m -->\nnew", marker: "<!-- m -->" };
  assert.deepEqual((await call("/ops/comment", post)).json, { id: 55 });
  assert.equal(ghCalls.some((c) => c.method === "POST"), false, "found it: edited, not created again");
  comments = [quoted, mention];
  assert.deepEqual((await call("/ops/comment", post)).json, { id: 77 });
  assert.equal(ghCalls.filter((c) => c.method === "POST").length, 1);
  // The saved id's comment was deleted (GitHub answers 404): the marker is looked for, else a new one is made. Never an error forever.
  oursRefs.add("github:acme-agents/widget#3/comment/99");
  assert.deepEqual((await call("/ops/comment", { ...post, id: 99 })).json, { id: 77 });
});

test("a once comment with a marker returns the one that carries it without editing it, else posts", async (t) => {
  let comments = [{ id: 55, user: { login: "Owner1" }, body: "<!-- m:1 -->\nold" }];
  const { call, ghCalls, oursRefs } = await setup(t, { routes: (m, p) => (m === "GET" && p.startsWith("/repos/acme-agents/widget/issues/3/comments") ? { status: 200, body: comments } : m === "POST" && p === "/repos/acme-agents/widget/issues/3/comments" ? { status: 201, body: { id: 77 } } : undefined) });
  oursRefs.add("github:acme-agents/widget#3/comment/55");
  const post = { repo: "acme-agents/widget", number: 3, body: "<!-- m:1 -->\nnew", marker: "<!-- m:1 -->", once: true };
  assert.deepEqual((await call("/ops/comment", post)).json, { id: 55 });
  assert.equal(ghCalls.some((c) => c.method === "PATCH" || c.method === "POST"), false, "found it: neither edited nor created");
  comments = [];
  assert.deepEqual((await call("/ops/comment", post)).json, { id: 77 });
  assert.equal(ghCalls.filter((c) => c.method === "POST").length, 1);
});

const pushArgs = (sha) => ({ workspace: "TASK-1", only: [{ repo: "acme-agents/widget", branch: "feature", sha }] });
const planPush = (call, sha) => call("/aidenhq/v1/executor/plan", { kind: "github.push", args: pushArgs(sha), requester: { kind: "job", roles: [] }, task: "t1" });
const settle = async (outcomes) => { for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10)); };

test("a symlinked bundle, or a bundles folder that leads out of the task, is refused before git reads it; the clone's .git is never read", async (t) => {
  const { root, ws, sha, call } = await setup(t);
  const bundles = join(root, "tasks", "TASK-1", ".aidenhq", "bundles"), file = join(bundles, `${sha}.bundle`);
  const outside = join(root, "elsewhere");
  mkdirSync(outside);
  execFileSync("cp", [file, join(outside, `${sha}.bundle`)]);
  rmSync(file);
  symlinkSync(join(outside, `${sha}.bundle`), file);
  assert.match((await planPush(call, sha)).json.error, /symlink/);
  rmSync(bundles, { recursive: true });
  symlinkSync(outside, bundles);
  assert.match((await planPush(call, sha)).json.error, /isn't a regular file inside task TASK-1/);
  rmSync(bundles);
  // No bundle: the branch isn't read from the clone's .git, however plain it is.
  assert.match((await planPush(call, sha)).json.error, /has no bundle/);
  assert.ok(existsSync(join(ws, ".git", "HEAD")));
});

test("a job's commit never reaches what snapshot and bundle serve as GitHub's", async (t) => {
  const { root, sha, call, raw } = await setup(t);
  assert.equal((await planPush(call, sha)).status, 200); // the job's commit is now in the service's ws cache
  assert.throws(() => sh(root, "--git-dir", join(root, "cache", "github", "acme-agents", "widget.git"), "cat-file", "-e", sha));
  assert.notEqual((await raw("/ops/snapshot", { repo: "acme-agents/widget", ref: sha })).status, 200);
  const snap = await raw("/ops/snapshot", { repo: "acme-agents/widget", ref: "main" });
  assert.equal(snap.status, 200);
  const tgz = join(root, "snap.tgz");
  writeFileSync(tgz, Buffer.from(await snap.arrayBuffer()));
  assert.deepEqual(execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" }).split("\n").filter(Boolean), ["README.md"]);
  // bundle (a running job's `aidenhq clone`): the default branch alone, as HEAD and refs/heads/main, from GitHub's objects.
  const bundled = await raw("/ops/bundle", { repo: "acme-agents/widget", ref: "HEAD" });
  assert.equal(bundled.status, 200);
  const file = join(root, "widget.bundle");
  writeFileSync(file, Buffer.from(await bundled.arrayBuffer()));
  const main = sh(root, "--git-dir", join(root, "github", "acme-agents", "widget.git"), "rev-parse", "main");
  assert.deepEqual(sh(root, "bundle", "list-heads", file).split("\n").sort(), [`${main} HEAD`, `${main} refs/heads/main`]);
  sh(root, "clone", "--quiet", file, join(root, "box-clone"));
  assert.equal(readFileSync(join(root, "box-clone", "README.md"), "utf8"), "widget\n");
  assert.throws(() => sh(join(root, "box-clone"), "cat-file", "-e", sha));
  assert.deepEqual(readdirSync(join(root, "cache")).filter((d) => d.startsWith("bundle-")), [], "the scratch bundle is gone once sent");
});

// The cache holds a fetched ref per branch under a digest, not the branch name: after `release` is cached, a repo that replaces
// it with `release/v2` still snapshots and bundles the new branch. Name-keyed refs made `refs/remote/release` a stale parent that
// blocked `refs/remote/release/v2`, so every request for the new branch kept failing though GitHub served it.
test("a branch replaced by release/v2 is fetched from the cache after release was cached", async (t) => {
  const { root, raw } = await setup(t);
  const bare = join(root, "github", "acme-agents", "widget.git");
  const seed = join(root, "seed-rel");
  sh(root, "clone", "--quiet", bare, seed);
  sh(seed, "checkout", "--quiet", "-b", "release");
  writeFileSync(join(seed, "release.txt"), "release\n");
  sh(seed, "add", "release.txt");
  sh(seed, "commit", "--quiet", "-m", "release");
  sh(seed, "push", "--quiet", bare, "release");
  const first = await raw("/ops/snapshot", { repo: "acme-agents/widget", ref: "release" });
  assert.equal(first.status, 200, "the first branch is cached");
  const cached = new Set(readdirSync(join(root, "cache", "github", "acme-agents", "widget.git", "refs", "remote")));
  assert.equal(cached.size, 1, "one ref, keyed by the digest of `release`");
  // GitHub replaces `release` with `release/v2`: a child ref the old name-keyed parent would refuse.
  sh(seed, "push", "--quiet", bare, ":release");
  sh(seed, "push", "--quiet", bare, "release:refs/heads/release/v2");
  const snap = await raw("/ops/snapshot", { repo: "acme-agents/widget", ref: "release/v2" });
  assert.equal(snap.status, 200, "the replacement branch snapshots");
  const tgz = join(root, "rel2.tgz");
  writeFileSync(tgz, Buffer.from(await snap.arrayBuffer()));
  assert.ok(execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" }).split("\n").includes("release.txt"), "the snapshot is release/v2's tree");
  const bundled = await raw("/ops/bundle", { repo: "acme-agents/widget", ref: "release/v2" });
  assert.equal(bundled.status, 200, "and it bundles");
  const file = join(root, "rel2.bundle");
  writeFileSync(file, Buffer.from(await bundled.arrayBuffer()));
  assert.deepEqual(sh(root, "bundle", "list-heads", file).split("\n").sort(), [`${sh(bare, "rev-parse", "release/v2")} refs/heads/release/v2`, `${sh(bare, "rev-parse", "release/v2")} HEAD`].sort());
  assert.equal(readdirSync(join(root, "cache", "github", "acme-agents", "widget.git", "refs", "remote")).length, 2, "two refs, each keyed by a digest");
});

test("a bundle names a fork PR's head as code from outside the repo, and a same-repo PR's head as trusted", async (t) => {
  // A contributor's fork head reaches the base repo as refs/pull/<n>/head: the kernel marks the box's task untrusted from this
  // header (backplane.ts, jobtools.ts gitToken), so a checkout of it never leaves a GitHub token in that box. A same-repo PR's
  // head is trusted even once its branch has advanced past it (GitHub's branches-where-head would wrongly call that outside).
  const { root, raw } = await setup(t, {
    routes: (m, p) => {
      const prs = /^\/repos\/acme-agents\/widget\/commits\/([0-9a-f]{40})\/pulls$/.exec(p);
      if (m !== "GET" || !prs) return undefined;
      // The head's PR: in a fork for `forkSha`, in this repo for `ownSha`.
      const forkSha = root && readFileSync(join(root, "sha.txt"), "utf8").trim();
      return { status: 200, body: prs[1] === forkSha ? [{ head: { repo: { full_name: "contributor/widget" } } }] : [{ head: { repo: { full_name: "acme-agents/widget" } } }] };
    },
  });
  const bare = join(root, "github", "acme-agents", "widget.git");
  // A same-repo branch whose tip advanced past its PR's head: the PR's head is still in the repo, not a branch tip.
  const seed = join(root, "seed2");
  sh(root, "clone", "--quiet", bare, seed);
  sh(seed, "checkout", "--quiet", "-b", "feature");
  writeFileSync(join(seed, "feature.txt"), "feature\n");
  sh(seed, "add", "feature.txt");
  sh(seed, "commit", "--quiet", "-m", "feature");
  const ownSha = sh(seed, "rev-parse", "HEAD");
  writeFileSync(join(seed, "later.txt"), "later\n");
  sh(seed, "add", "later.txt");
  sh(seed, "commit", "--quiet", "-m", "later");
  sh(seed, "push", "--quiet", bare, "feature");
  // A fork's PR head: a commit on no branch of this repo (refs/pull/<n>/head), which the cache fetches by sha.
  sh(seed, "checkout", "--quiet", "--orphan", "fork");
  writeFileSync(join(seed, "fork.txt"), "fork\n");
  sh(seed, "add", "fork.txt");
  sh(seed, "commit", "--quiet", "-m", "fork change");
  const forkSha = sh(seed, "rev-parse", "HEAD");
  sh(seed, "push", "--quiet", bare, `HEAD:refs/pull/9/head`);
  writeFileSync(join(root, "sha.txt"), `${forkSha}\n`);
  // A branch's tip: outside 0.
  const mainBundle = await raw("/ops/bundle", { repo: "acme-agents/widget", ref: "HEAD" });
  assert.equal(mainBundle.status, 200);
  assert.equal(mainBundle.headers.get("x-aidenhq-outside"), "0");
  // The same-repo PR's head, its branch advanced past it: trusted, outside 0.
  const ownBundle = await raw("/ops/bundle", { repo: "acme-agents/widget", ref: ownSha });
  assert.equal(ownBundle.status, 200);
  assert.equal(ownBundle.headers.get("x-aidenhq-outside"), "0");
  // The fork's head by its sha: outside 1.
  const forkBundle = await raw("/ops/bundle", { repo: "acme-agents/widget", ref: forkSha });
  assert.equal(forkBundle.status, 200);
  assert.equal(forkBundle.headers.get("x-aidenhq-outside"), "1");
  // A snapshot carries the same rule: a job's `repo-checkout` of a fork's head is code from outside the repo (the kernel marks
  // its task untrusted from this header), while the same-repo PR's head and a branch's tip are trusted.
  const mainSnap = await raw("/ops/snapshot", { repo: "acme-agents/widget", ref: "HEAD" });
  assert.equal(mainSnap.status, 200);
  assert.equal(mainSnap.headers.get("x-aidenhq-outside"), "0");
  const ownSnap = await raw("/ops/snapshot", { repo: "acme-agents/widget", ref: ownSha });
  assert.equal(ownSnap.status, 200);
  assert.equal(ownSnap.headers.get("x-aidenhq-outside"), "0");
  const forkSnap = await raw("/ops/snapshot", { repo: "acme-agents/widget", ref: forkSha });
  assert.equal(forkSnap.status, 200);
  assert.equal(forkSnap.headers.get("x-aidenhq-outside"), "1");
});

test("the apply read refuses what it can't read whole", async (t) => {
  const { root, call } = await setup(t, { routes: (m, p) => (m === "GET" && p === "/repos/acme-agents/aidenhq-instance" ? { status: 200, body: { default_branch: "main" } } : undefined) });
  const origin = join(root, "github", "acme-agents", "aidenhq-instance.git");
  mkdirSync(origin, { recursive: true });
  sh(origin, "init", "--quiet", "--bare", "-b", "main");
  const ws = join(root, "tasks", "TASK-2", "aidenhq-instance");
  sh(root, "init", "--quiet", "-b", "main", ws);
  mkdirSync(join(ws, "agents", "chaser"), { recursive: true });
  writeFileSync(join(ws, "instance.yaml"), "product: x\n");
  writeFileSync(join(ws, "agents", "chaser", "AGENTS.md"), "be nice\n");
  sh(ws, "add", "-A");
  sh(ws, "commit", "--quiet", "-m", "instance");
  sh(ws, "push", "--quiet", origin, "main");
  const change = (branch, edit) => {
    sh(ws, "checkout", "--quiet", "-b", branch, "main");
    edit();
    sh(ws, "add", "-A");
    sh(ws, "commit", "--quiet", "-m", branch);
    return { repo: "acme-agents/aidenhq-instance", branch, sha: boxBundle(ws, branch), workspace: "TASK-2" };
  };
  const big = await call("/aidenhq/v1/apply/read", change("fleet/big", () => writeFileSync(join(ws, "apps.yaml"), `apps: []\n#${"x".repeat(1 << 20)}\n`)));
  assert.equal(big.status, 413, "over the per-file budget: refused, never read as absent");
  const bin = await call("/aidenhq/v1/apply/read", change("fleet/bin", () => writeFileSync(join(ws, "apps.yaml"), "apps: []\0\n")));
  assert.equal(bin.status, 422, "binary: refused");
  // A file literally named `*` is read as itself, never as a pattern matching another file (pathspec magic is off).
  const star = await call("/aidenhq/v1/apply/read", change("fleet/star", () => writeFileSync(join(ws, "agents", "chaser", "*"), "star\n")));
  assert.equal(star.status, 200, JSON.stringify(star.json));
  assert.deepEqual([star.json.texts.head["agents/chaser/*"], star.json.texts.base["agents/chaser/*"]], ["star\n", undefined]);
  const link = await call("/aidenhq/v1/apply/read", change("fleet/link", () => { rmSync(join(ws, "instance.yaml")); symlinkSync("/etc/passwd", join(ws, "instance.yaml")); }));
  assert.equal(link.status, 422, "instance.yaml isn't a regular file: refused");
});

test("ops answer the kernel only; the token op is gone", async (t) => {
  const { call } = await setup(t);
  assert.equal((await call("/ops/snapshot", { module: "apps-platform", repo: "acme-agents/widget", ref: "main" }, "apps-key")).status, 401);
  assert.equal((await call("/ops/token", { module: "apps-platform", repo: "acme-agents/widget", perms: { contents: "read" } })).status, 404);
});

// GitHub's status survives planning (SDK 0.5.23 forwards a plan's 429 or 5xx): a 410 (confirmed removed) is a coded refusal
// the filer holds on; a 404 is only a plain refusal, since GitHub answers it for a private resource a credential lost access to
// as well as for a deleted one; a rate limit, an outage, or a transport failure with no answer is transient, never a refusal.
test("a plan's GitHub read keeps its status: 410 is coded, 404 is a plain refusal, 429, 503 and no answer are transient", async (t) => {
  const sha = "a".repeat(40);
  const planWhen = async (answer) => {
    const { call } = await setup(t, { routes: (m, p) => (m === "GET" && p === "/repos/acme-agents/widget/pulls/1" ? (typeof answer === "function" ? answer() : answer) : undefined) });
    return call("/aidenhq/v1/executor/plan", { kind: "github.merge", args: { prs: [{ repo: "acme-agents/widget", number: 1, head: sha }] }, requester: { kind: "job", roles: [] }, task: "t1" });
  };
  const gone = await planWhen({ status: 410, body: { message: "Gone" } });
  assert.equal(gone.status, 422, JSON.stringify(gone.json));
  assert.equal(gone.json.code, "github-gone");
  const missing = await planWhen({ status: 404, body: { message: "Not Found" } });
  assert.equal(missing.status, 422, "an ambiguous 404 is still a refusal this pass, never a retry");
  assert.equal(missing.json.code, undefined, "but not coded permanent: a lost credential's 404 is refused, and the next read decides");
  for (const status of [429, 503]) {
    const r = await planWhen({ status, body: { message: "later" } });
    assert.equal(r.status, status, JSON.stringify(r.json));
    assert.equal(r.json.code, undefined);
  }
  const limited = await planWhen(() => { throw Object.assign(new Error("GitHub's rate limit is used up"), { need: { cause: "rate_limited", until: "2026-12-04T00:00:00Z" } }); });
  assert.equal(limited.status, 429, "the client's typed rate limit is transient too");
  // A transport failure (a reset, a dropped socket, a fetch timeout) carries no HTTP status: the kernel must retry it, never hold it.
  const reset = await planWhen(() => { throw Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }); });
  assert.equal(reset.status, 503, JSON.stringify(reset.json));
  assert.equal(reset.json.code, undefined);
  const hangup = await planWhen(() => { throw Object.assign(new Error("socket hang up"), { name: "AbortError" }); });
  assert.equal(hangup.status, 503, JSON.stringify(hangup.json));
  const bug = await planWhen(() => { throw new Error("a bug in this module"); });
  assert.equal(bug.status, 422, "a bare failure that isn't transport-shaped stays a refusal, never a retry");
  assert.equal((await planWhen({ status: 403, body: { message: "Resource not accessible" } })).status, 422, "another 4xx is a plain refusal, not a retry");
});

// A git fetch that GitHub refused with its own 5xx, or a dropped connection, is transient (the next read may work); a missing ref
// or an authentication refusal is not, so a plan is never retried on it.
test("transientGit: GitHub's 5xx and a dropped connection are transient; a missing ref and a sign-in refusal are not", () => {
  assert.equal(transientGit(Object.assign(new Error("fatal: unable to access 'https://github.com/acme/widget.git/': The requested URL returned error: 502"), {})), true);
  assert.equal(transientGit(new Error("fatal: unable to access '…': The requested URL returned error: 503")), true);
  assert.equal(transientGit(new Error("remote: Internal Server Error")), true);
  assert.equal(transientGit(Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" })), true);
  // What git's own HTTPS child prints for a reset (libcurl), and for a TLS connect that failed.
  assert.equal(transientGit(new Error("fatal: unable to access '…': Recv failure: Connection reset by peer")), true);
  assert.equal(transientGit(new Error("fatal: unable to access '…': Failed to connect to github.com port 443: Connection reset by peer")), true);
  assert.equal(transientGit(new Error("fatal: couldn't find remote ref refs/heads/gone")), false);
  assert.equal(transientGit(new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled")), false);
  assert.equal(transientGit(Object.assign(new Error("fatal: unable to access '…': The requested URL returned error: 403"), {})), false);
});

// propose_module with app code (kernel files github.publish_app): the app's repo, one commit on a build/ branch, a PR with the ship label.
test("publish_app: the app's code is one commit on a new branch of its repo and a pull request that carries the ship label; outside the agents org is refused", async (t) => {
  const { root, outcomes, ghCalls, call } = await setup(t, { routes: (m, p) => {
    if (m === "GET" && p === "/repos/acme-agents/widget") return { status: 200, body: { default_branch: "main" } };
    if (m === "POST" && p === "/orgs/acme-agents/repos") return { status: 422, body: { message: "Validation Failed", errors: [{ message: "name already exists on this account" }] } };
    if (m === "POST" && p === "/repos/acme-agents/widget/pulls") return { status: 201, body: { number: 7, html_url: "https://github.com/acme-agents/widget/pull/7" } };
    if (m === "GET" && p.startsWith("/repos/acme-agents/widget/pulls?")) return { status: 200, body: [{ number: 5, head: { ref: "build/0123456789ab" } }, { number: 3, head: { ref: "feature" } }] };
    if (m === "PATCH" && p === "/repos/acme-agents/widget/pulls/5") return { status: 200, body: {} };
    if (m === "POST" && p === "/repos/acme-agents/widget/issues/5/comments") return { status: 201, body: {} };
    if (m === "POST" && p === "/repos/acme-agents/widget/pulls" ) return { status: 201, body: { number: 8, html_url: "https://github.com/acme-agents/widget/pull/8" } };
    return undefined;
  } });
  const origin = join(root, "github", "acme-agents", "widget.git");
  const args = { repo: "acme-agents/widget", branch: "build/0123456789ab", title: "feat: the widget app", body: "Plan.", base: sh(origin, "rev-parse", "refs/heads/main"), files: [{ path: "server.mjs", text: "// serve\n" }, { path: "src/App.tsx", text: "export const App = 1;\n" }] };
  const plan = await call("/aidenhq/v1/executor/plan", { kind: "github.publish_app", args, requester: { kind: "kernel", roles: [] }, task: "t1" });
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  assert.equal(plan.json.raise, undefined, "it only opens a PR: CI, code review and ship gate it (Tier 0)");
  const workflow = await call("/aidenhq/v1/executor/plan", { kind: "github.publish_app", args: { ...args, files: [{ path: ".github/workflows/x.yml", text: "on: pull_request\n" }] }, requester: { kind: "kernel", roles: [] }, task: "t1" });
  assert.equal(workflow.json.raise?.tier, 1, "a workflow change runs on the PR itself: the AI reviewer decides it");
  assert.match((await call("/aidenhq/v1/executor/plan", { kind: "github.publish_app", args: { ...args, repo: "stranger/widget" }, requester: { kind: "kernel", roles: [] }, task: "t1" })).json.error, /outside the agents org/);
  assert.equal((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000d1", kind: "github.publish_app", args, digest: "d", idempotency_key: "a" })).json.accepted, true);
  for (let i = 0; i < 300 && !outcomes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[0]?.ok, true, JSON.stringify(outcomes));
  assert.match(outcomes[0].text, /pull\/7/);
  assert.deepEqual(sh(origin, "ls-tree", "-r", "--name-only", "refs/heads/build/0123456789ab").split("\n"), ["README.md", "server.mjs", "src/App.tsx"]);
  assert.equal(ghCalls.find((c) => c.method === "POST" && c.path === "/repos/acme-agents/widget/pulls").body.head, "build/0123456789ab");
  assert.ok(ghCalls.some((c) => c.method === "POST" && c.path === "/repos/acme-agents/widget/issues/7/labels" && c.body.labels[0] === "ship"));

  // A change set against the head the proposer read: a moved head is refused; a deletion is explicit; the earlier build/ PR is closed.
  const head = sh(origin, "rev-parse", "refs/heads/main");
  const second = { repo: "acme-agents/widget", branch: "build/aaaaaaaaaaaa", title: "feat: more", body: "b", base: head, files: [{ path: "src/New.tsx", text: "export const N = 1;\n" }], delete: ["server.mjs"] };
  const stale = { ...second, branch: "build/bbbbbbbbbbbb", base: "0".repeat(40) };
  assert.equal((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000d2", kind: "github.publish_app", args: stale, digest: "d", idempotency_key: "b" })).json.accepted, true);
  for (let i = 0; i < 300 && outcomes.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[1]?.ok, false);
  assert.match(outcomes[1].text, /moved since the proposal read it/);
  assert.equal((await call("/aidenhq/v1/executor/execute", { id: "k-00000000000000d3", kind: "github.publish_app", args: second, digest: "d", idempotency_key: "c" })).json.accepted, true);
  for (let i = 0; i < 300 && outcomes.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(outcomes[2]?.ok, true, JSON.stringify(outcomes));
  assert.deepEqual(sh(origin, "ls-tree", "-r", "--name-only", "refs/heads/build/aaaaaaaaaaaa").split("\n"), ["README.md", "src/New.tsx"]);
  assert.ok(ghCalls.some((c) => c.method === "PATCH" && c.path === "/repos/acme-agents/widget/pulls/5" && c.body.state === "closed"), "the earlier build/ PR is closed");
  assert.ok(ghCalls.some((c) => c.path === "/repos/acme-agents/widget/issues/5/comments" && /^superseded by #\d+$/.test(c.body.body)));
  assert.ok(!ghCalls.some((c) => c.method === "PATCH" && c.path === "/repos/acme-agents/widget/pulls/3"), "a PR not from a build/ branch stays");
});

// A destination repo may name itself: its own `owner/name` in a PR's body or title, and the AidenHQ footer this write appends,
// are public text about that repo. Every other internal name still refuses, and a differently-named repo's slug is not its own.
test("a PR to a repo outside ours may name that same repo and carry the AidenHQ footer; other names still refuse", async (t) => {
  const distro = "acme/aidenhq-distro", other = "acme/aidenhq-distro-x", homed = "home/alice", homehq = "home/aidenhq", codexed = "acme/aidenhq-codex";
  const repos = [distro, other, homed, homehq, codexed];
  const { root, call } = await setup(t, { routes: (m, p) => (m === "GET" && [...repos, "partner/lib"].map((r) => `/repos/${r}`).includes(p) ? { status: 200, body: { default_branch: "main" } }
    : m === "GET" && repos.some((r) => p.startsWith(`/repos/${r}/pulls?`)) ? { status: 200, body: [] } : undefined) });
  const seed = (slug: string) => {
    const origin = join(root, "github", `${slug}.git`);
    mkdirSync(origin, { recursive: true });
    sh(origin, "init", "--quiet", "--bare", "-b", "main");
    const ws = join(root, "tasks", "TASK-4", slug.replace("/", "-"));
    sh(root, "init", "--quiet", "-b", "main", ws);
    writeFileSync(join(ws, "README.md"), `${slug}\n`);
    sh(ws, "add", "README.md");
    sh(ws, "commit", "--quiet", "-m", "init");
    sh(ws, "push", "--quiet", origin, "main");
    sh(ws, "checkout", "--quiet", "-b", "agent/TASK-4/fix");
    writeFileSync(join(ws, "fix.js"), "export const ok = true;\n");
    sh(ws, "add", "fix.js");
    sh(ws, "commit", "--quiet", "-m", "fix it");
    return ws;
  };
  const pr = (ws, slug, text) => call("/aidenhq/v1/executor/plan", { kind: "github.pr", args: { workspace: "TASK-4", only: [{ repo: slug, branch: "agent/TASK-4/fix", sha: boxBundle(ws, "agent/TASK-4/fix") }], text }, requester: { kind: "job", roles: [] }, task: "t4" });

  const distroWs = seed(distro);
  const own = await pr(distroWs, distro, { title: "fix: close the gap", body: "Refs acme/aidenhq-distro#204" });
  assert.equal(own.status, 200, JSON.stringify(own.json));
  const footed = await pr(distroWs, distro, { title: "fix: close the gap", body: withFooter("Refs acme/aidenhq-distro#204", "Engineer") });
  assert.equal(footed.status, 200, JSON.stringify(footed.json));
  assert.equal(footed.json.args.text.body.split("[AidenHQ](https://aidenhq.ai)").length - 1, 1, "the footer is carried once");
  const bare = await pr(distroWs, distro, { title: "fix: close the gap", body: "Found by the AidenHQ fleet." });
  assert.match(bare.json.error, /mentions "AidenHQ"/);
  // The footer exempts its fixed parts, never the agent's own words: a path in a footer line still refuses.
  assert.match((await pr(distroWs, distro, { title: "fix: close the gap", body: withFooter("Refs acme/aidenhq-distro#204", "Engineer in /home/agent") })).json.error, /mentions "\/home\/"/);
  // A destination whose own slug looks like a path prefix is stripped only for the `aidenhq` name itself: the path still refuses.
  const homedWs = seed("home/alice");
  assert.match((await pr(homedWs, "home/alice", { title: "fix: close the gap", body: "See /home/alice/.ssh/id_rsa" })).json.error, /mentions "\/home\/"/);
  // And an exempt `aidenhq` match earlier in the text doesn't hide a path after it: every match is checked, not only the first.
  const homehqWs = seed(homehq);
  assert.match((await pr(homehqWs, homehq, { title: "fix: close the gap", body: "Refs home/aidenhq#1\nSee /home/aidenhq/.ssh/id_rsa" })).json.error, /mentions "\/home\/"/);
  // A slug that itself carries another internal word may still name itself: only the match inside the destination's own slug is exempt.
  const codexedWs = seed(codexed);
  assert.equal((await pr(codexedWs, codexed, { title: "fix: close the gap", body: "Refs acme/aidenhq-codex#1" })).status, 200, "its own slug with `codex` in it names itself");
  assert.match((await pr(codexedWs, codexed, { title: "fix: close the gap", body: "Refs acme/aidenhq-codex#1\nrun it from codex" })).json.error, /mentions "codex"/, "a `codex` outside the slug still refuses");

  const otherWs = seed(other);
  const foreign = await pr(otherWs, other, { title: "fix: close the gap", body: "Refs acme/aidenhq-distro#204" });
  assert.match(foreign.json.error, /mentions "aidenhq"/, "another repo's slug is not the destination's");
  // The other way round too: a neighbour name is not the destination's own, whether hyphen- or dot-separated.
  assert.match((await pr(distroWs, distro, { title: "fix: close the gap", body: "Refs acme/aidenhq-distro-x#1" })).json.error, /mentions "aidenhq"/);
  assert.match((await pr(distroWs, distro, { title: "fix: close the gap", body: "Refs acme/aidenhq-distro.private#1" })).json.error, /mentions "aidenhq"/);
});

