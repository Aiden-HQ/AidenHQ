import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { bindCheckFns, bindLocalRepoFns } from "../../../src/runtime/index.ts";
import { checkResult, localChanges, localCodeHost, resultHash, runCheck, signReceipt, verifyReceipt } from "../../../src/sandbox/index.ts";
import type { AgentId } from "../../../src/kinds/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";

// The local code host's change requests through the module's real worker, the kernel's real check and local-repo host
// functions and real bare repos: a change merges only at the head whose `change` check passed, verified on its receipt. The
// box itself is not run: a test ends a check as the kernel's reconciler does, signing its receipt. Synthetic data only.

const MODULE = new URL("..", import.meta.url).pathname;
const SIGNER = "receipt-signer-for-tests";
const REPO = "local/app";

let h: HostWorld | undefined;
let root = "";
afterEach(async () => {
  await h?.close();
  h = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function localWorld(instanceRepo?: string) {
  root = mkdtempSync(join(tmpdir(), "ahq-local-"));
  cpSync(MODULE, join(root, "codehost-local"), { recursive: true, filter: (p) => !p.includes("/test") });
  // The AI reviewer approves every destructive write here: what lands is under test, not the review.
  const x = await hostWorld({ dirs: { official: root }, livenessMs: 30_000, review: async () => ({ decision: "approve", reason: "test" }) });
  if (!x.host.registry.modules.has("codehost-local")) throw new Error(`codehost-local did not load: ${x.host.registry.refused.get("codehost-local") ?? "absent"}`);
  const repos = join(root, "repos");
  const store = x.core.store, limits = x.core.settings.limits;
  const checks = { run: (b: Parameters<typeof runCheck>[1]) => runCheck(store, b, { limits }), result: checkResult, verify: (r: unknown, b: Parameters<typeof verifyReceipt>[2]) => verifyReceipt(SIGNER, r, b), kept: async () => undefined };
  bindCheckFns(x.host, { store, ws: x.ws, checks, codeHost: localCodeHost(repos), listed: (r) => r.startsWith("local/") });
  const agent = await x.agent("engineer");
  // The platform role publishes outside a task's branch namespace.
  const platform = await x.agent("platform");
  // The holder tools a scoped (security) task is judged by; a test fills it once its change is open.
  const holders: string[] = [];
  // The Maintainer's answer for whether security fixes open PRs in the repo: none until a test sets it.
  const maintained: { open: boolean | undefined } = { open: undefined };
  const scope = { instanceRepo: () => instanceRepo, platform: (a: string) => a === platform, securityPrs: () => maintained.open, agentsOrgs: () => [], holderTools: () => holders };
  bindLocalRepoFns(x.host, { store, ws: x.ws, changes: localChanges(repos), checks, scope });
  for (const a of [agent, platform]) await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, $2, connection, tool from core.tools where workspace_id = $1 and connection = 'codehost_local'", [x.ws, a]);
  h = x;
  return { x, repos, agent, platform, holders, maintained };
}

type Out = { ok?: Record<string, unknown>; error?: string };
/** One tool call as a fresh task of `who` through the real write path (grants, review, executor). `args` and `before` get the
 *  task's number; the body runs again when the task resumes, so `before` must be idempotent. */
async function call(x: HostWorld, who: AgentId, name: string, args: (n: number) => unknown, before?: (n: number) => void): Promise<Out> {
  let out: Out | undefined;
  x.bodies.set(who, async (a) => {
    const [t] = await x.q("select number from core.tasks where id = $1", [a.task]);
    const n = Number(t?.number);
    before?.(n);
    const r = await a.tool(name, { connection: "codehost_local", tool: name, args: args(n) });
    out = r.kind === "ok" ? { ok: z.record(z.string(), z.unknown()).parse(r.result) } : { error: JSON.stringify(r) };
    return {};
  });
  await x.task(who);
  return until(`${name} to answer`, async () => out, 120_000);
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
/** A commit on `branch` adding `file`, pushed to the bare repo: its sha. The branch's tip already holding `file` is kept (a replay). */
function push(repos: string, branch: string, file: string, body: string): string {
  const bare = join(repos, "app.git");
  const tip = git(root, "--git-dir", bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  if (tip && git(root, "--git-dir", bare, "ls-tree", "--name-only", tip).split("\n").includes(file)) return tip;
  const work = mkdtempSync(join(root, "work-"));
  git(root, "clone", "-q", join(repos, "app.git"), work);
  const remote = git(work, "ls-remote", "--heads", "origin", branch) !== "";
  git(work, "checkout", "-q", "-B", branch, ...(remote ? [`origin/${branch}`] : []));
  writeFileSync(join(work, file), body);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", `change ${file}`);
  git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  return git(work, "rev-parse", "HEAD");
}

/** Ends a check as the kernel's reconciler would: its record and a receipt signed with the kernel's key (or another key). */
async function finish(x: HostWorld, id: string, o: { verdict?: "pass" | "fail"; forged?: boolean } = {}) {
  const row = (await x.core.store.pool.query("select spec from core.sandboxes where id = $1", [id])).rows[0];
  const spec = z.object({ repo: z.string(), sha: z.string(), recipe: z.object({ hash: z.string() }) }).parse(row?.spec);
  const receipt = signReceipt(o.forged ? "not-the-kernels-signer" : SIGNER, {
    check: id, repo: spec.repo, head: spec.sha, run: "change", judge: null, policy: null, hash: spec.recipe.hash,
    verdict: o.verdict ?? "pass", ran: true, summary: o.verdict === "fail" ? "the tests failed" : "the change check passed", at: new Date().toISOString(), result: resultHash(""),
  });
  await x.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now(), result = $2, receipt = $3 where id = $1", [id, JSON.stringify({ exitCode: 0, timedOut: false, verdict: null, result: null, log: "" }), JSON.stringify(receipt)]);
}

// Each call is its own task: a task's write with the same arguments is the same write (its recorded answer comes back).
test("a local change request merges after its check passes, and only at that head", async () => {
  const { x, repos, agent, platform } = await localWorld();
  const bare = join(repos, "app.git");
  expect(await call(x, agent, "repo_create", () => ({ repo: REPO }))).toEqual({ ok: { repo: REPO, created: true } });
  expect(await call(x, agent, "repo_create", () => ({ repo: REPO }))).toEqual({ ok: { repo: REPO, created: false } });
  const main = git(root, "--git-dir", bare, "rev-parse", "refs/heads/main");
  // A branch outside the task's namespace opens nothing.
  expect((await call(x, agent, "change_open", () => ({ repo: REPO, branch: "someone-else" }), () => push(repos, "someone-else", "x.txt", "x\n"))).error).toContain("isn't this task's branch");
  let branch = "";
  const opened = await call(x, agent, "change_open", (n) => ({ repo: REPO, branch: `agent/${n}/fix`, title: "Fix the thing" }), (n) => void push(repos, (branch = `agent/${n}/fix`), "a.txt", "one\n"));
  expect(opened.error).toBeUndefined();
  const h1 = git(root, "--git-dir", bare, "rev-parse", `refs/heads/${branch}`);
  const first = String(opened.ok?.check);
  expect(first).toMatch(/^chk_/);
  expect(opened.ok).toMatchObject({ change: "codehost:local/app/change/1", number: 1, head: h1 });
  // The check is the module's own `change` recipe on that head, laid with its merge base: its spec is the kernel's, not the call's.
  const [row] = (await x.core.store.pool.query("select spec from core.sandboxes where id = $1", [first])).rows;
  expect(row?.spec).toMatchObject({ module: "codehost-local", repo: REPO, sha: h1, run: "change", spec: { base: main }, recipe: { command: ["bash", "/aidenhq-judge/tests.sh"], kinds: { base: "merge_base" } } });

  // Nothing merges before the check passes, nor on a failing or forged receipt.
  const merge = (head: string) => call(x, agent, "change_merge", () => ({ repo: REPO, number: 1, head }));
  expect((await merge(h1)).error).toContain("has not finished");
  await finish(x, first, { verdict: "fail" });
  expect((await merge(h1)).error).toContain("didn't pass");
  await finish(x, first, { forged: true });
  expect((await merge(h1)).error).toContain("signature isn't the kernel's");
  expect(git(root, "--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(main);

  // A new head moves the change (the platform role may publish any branch): the old head's pass no longer merges it, and the
  // new head waits for its own check.
  await finish(x, first);
  const h2 = push(repos, branch, "b.txt", "two\n");
  const moved = await call(x, platform, "change_open", () => ({ repo: REPO, branch }));
  expect(moved.error).toBeUndefined();
  const second = String(moved.ok?.check);
  expect(moved.ok).toMatchObject({ number: 1, head: h2 });
  expect((await merge(h1)).error).toContain("head-moved");
  expect((await merge(h2)).error).toContain("has not finished");
  await finish(x, second);
  const merged = await merge(h2);
  // One squash commit on main with the change's files, the branch gone, the change merged.
  const tip = git(root, "--git-dir", bare, "rev-parse", "refs/heads/main");
  expect(merged).toEqual({ ok: { change: "codehost:local/app/change/1", merged: tip } });
  expect(git(root, "--git-dir", bare, "rev-parse", `${tip}^`)).toBe(main);
  // The branch move is said as the change feed says a GitHub one, so the apps built from the repo deploy it.
  expect((await x.q("select body from events.log where kind = 'push'")).map((r) => r.body)).toEqual([{ resource: REPO, data: { ref: "refs/heads/main", before: main, after: tip } }]);
  expect(git(root, "--git-dir", bare, "ls-tree", "--name-only", tip).split("\n").sort()).toEqual(["README.md", "a.txt", "b.txt"]);
  expect(git(root, "--git-dir", bare, "for-each-ref", "refs/heads/agent")).toBe("");
  expect((await call(x, agent, "change_state", () => ({ repo: REPO, number: 1 }))).ok).toMatchObject({ state: "merged" });
  expect((await merge(h2)).error).toContain("is merged");
}, 300_000);

test("an open local change is closed without merging; a closed or merged one can't be closed again, and the branch opens a new change", async () => {
  const { x, repos, agent, platform } = await localWorld();
  expect((await call(x, agent, "repo_create", () => ({ repo: REPO }))).ok).toMatchObject({ created: true });
  let branch = "";
  const opened = await call(x, agent, "change_open", (n) => ({ repo: REPO, branch: `agent/${n}/abandon` }), (n) => void push(repos, (branch = `agent/${n}/abandon`), "a.txt", "one\n"));
  expect(opened.ok).toMatchObject({ number: 1 });
  const bare = join(repos, "app.git");
  const main = git(root, "--git-dir", bare, "rev-parse", "refs/heads/main");
  expect(await call(x, agent, "change_close", () => ({ repo: REPO, number: 1 }))).toEqual({ ok: { change: "codehost:local/app/change/1", state: "closed" } });
  expect((await call(x, agent, "change_state", () => ({ repo: REPO, number: 1 }))).ok).toMatchObject({ state: "closed" });
  // Nothing landed, and the branch is still there.
  expect(git(root, "--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(main);
  expect(git(root, "--git-dir", bare, "for-each-ref", "--format=%(refname)", "refs/heads/agent")).toContain(branch);
  expect((await call(x, agent, "change_close", () => ({ repo: REPO, number: 1 }), () => undefined)).error).toContain("is closed");
  expect((await call(x, agent, "change_close", () => ({ repo: REPO, number: 7 }))).error).toContain("has no change 7");
  // Publishing the branch again and opening it makes a new change.
  // (the platform role may publish outside a task's own branch namespace)
  const again = await call(x, platform, "change_open", () => ({ repo: REPO, branch }), (n) => void push(repos, branch, `b${n}.txt`, "two\n"));
  expect(again.ok).toMatchObject({ number: 2 });
}, 300_000);

test("a scoped task can't close a change in a repo its publish scope doesn't open", async () => {
  const { x, repos, agent, holders, maintained } = await localWorld();
  await call(x, agent, "repo_create", () => ({ repo: REPO }));
  const opened = await call(x, agent, "change_open", (n) => ({ repo: REPO, branch: `agent/${n}/fix` }), (n) => void push(repos, `agent/${n}/fix`, "a.txt", "one\n"));
  expect(opened.ok).toMatchObject({ number: 1 });
  // From now on the agent holds a tool that scopes its work to security fixes, which this repo doesn't open.
  holders.push("codehost_local.change_close");
  expect((await call(x, agent, "change_close", () => ({ repo: REPO, number: 1 }))).error).toContain("Security fix PRs are off");
  expect((await call(x, agent, "change_state", () => ({ repo: REPO, number: 1 }))).ok).toMatchObject({ state: "open" });
  // Where the owner lets security fixes open PRs (the Maintainer lists the repo), the same task closes it.
  maintained.open = true;
  expect(await call(x, agent, "change_close", () => ({ repo: REPO, number: 1 }))).toMatchObject({ ok: { state: "closed" } });
}, 300_000);

test("the instance repo is never created or changed here (legacy plan.ts rules)", async () => {
  const { x, agent } = await localWorld(REPO);
  expect((await call(x, agent, "repo_create", () => ({ repo: REPO }))).error).toContain("changes only through apply");
  expect((await call(x, agent, "change_open", (n) => ({ repo: REPO, branch: `agent/${n}/fix` }))).error).toContain("changes only through apply");
  expect((await x.core.store.pool.query("select 1 from core.sandboxes where kind = 'check'")).rowCount).toBe(0);
}, 120_000);
