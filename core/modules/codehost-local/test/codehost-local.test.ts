import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { bindCheckFns, bindLocalRepoFns } from "../../../src/runtime/index.ts";
import { checkResult, localChanges, localCodeHost, resultHash, runCheck, signReceipt, verifyReceipt } from "../../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

// The local code host's change requests through the module's real worker, the kernel's real check and local-repo host
// functions and real bare repos: a change merges only at the head whose `change` check passed, verified on its receipt. The
// box itself is not run: a test ends a check as the kernel's reconciler does, signing its receipt. Synthetic data only.

const MODULE = new URL("..", import.meta.url).pathname;
const SECRET = "receipt-secret-0123456789-0123456789";
const REPO = "local/app";

let h: HostWorld | undefined;
let root = "";
afterEach(async () => {
  await h?.close();
  h = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function localWorld(listed: (repo: string) => boolean = (r) => r.startsWith("local/")) {
  root = mkdtempSync(join(tmpdir(), "ahq-local-"));
  cpSync(MODULE, join(root, "codehost-local"), { recursive: true, filter: (p) => !p.includes("/test") });
  const x = await hostWorld({ dirs: { official: root }, livenessMs: 30_000 });
  if (!x.host.registry.modules.has("codehost-local")) throw new Error(`codehost-local did not load: ${x.host.registry.refused.get("codehost-local") ?? "absent"}`);
  const repos = join(root, "repos");
  const store = x.core.store, limits = x.core.settings.limits;
  const checks = { run: (b: Parameters<typeof runCheck>[1]) => runCheck(store, b, { limits }), result: checkResult, verify: (r: unknown, b: Parameters<typeof verifyReceipt>[2]) => verifyReceipt(SECRET, r, b) };
  bindCheckFns(x.host, { store, ws: x.ws, checks, codeHost: localCodeHost(repos), listed });
  bindLocalRepoFns(x.host, { store, ws: x.ws, changes: localChanges(repos), checks });
  h = x;
  return { x, repos };
}

async function tool(x: HostWorld, name: string, args: unknown) {
  const ref = { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" };
  const r = await x.host.workers.invoke("codehost-local", `tool:codehost_local.${name}`, args, 60_000, { bound: { connection: "codehost_local", account: "default" }, ref: ref as never });
  return "ok" in r ? { ok: r.value as Record<string, unknown> } : { error: r.why };
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
/** A commit on `branch` pushed to the bare repo: its sha. */
function push(repos: string, branch: string, file: string, body: string): string {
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
  const receipt = signReceipt(o.forged ? "another-key-0123456789-0123456789" : SECRET, {
    check: id, repo: spec.repo, head: spec.sha, run: "change", judge: null, policy: null, hash: spec.recipe.hash,
    verdict: o.verdict ?? "pass", ran: true, summary: o.verdict === "fail" ? "the tests failed" : "the change check passed", at: new Date().toISOString(), result: resultHash(""),
  });
  await x.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now(), result = $2, receipt = $3 where id = $1", [id, JSON.stringify({ exitCode: 0, timedOut: false, verdict: null, result: null, log: "" }), JSON.stringify(receipt)]);
}

test("a local change request merges after its check passes, and only at that head", async () => {
  const { x, repos } = await localWorld();
  expect(await tool(x, "repo_create", { repo: REPO })).toEqual({ ok: { repo: REPO, created: true } });
  expect(await tool(x, "repo_create", { repo: REPO })).toEqual({ ok: { repo: REPO, created: false } });
  const main = git(root, "--git-dir", join(repos, "app.git"), "rev-parse", "refs/heads/main");
  const h1 = push(repos, "agent/1/fix", "a.txt", "one\n");
  const opened = await tool(x, "change_open", { repo: REPO, branch: "agent/1/fix", title: "Fix the thing" });
  expect(opened.error).toBeUndefined();
  const first = String(opened.ok?.check);
  expect(first).toMatch(/^chk_/);
  expect(opened.ok).toMatchObject({ change: "codehost:local/app/change/1", number: 1, head: h1 });
  // The check is the module's own `change` recipe on that head, laid with its merge base: its spec is the kernel's, not the call's.
  const [row] = (await x.core.store.pool.query("select spec from core.sandboxes where id = $1", [first])).rows;
  expect(row?.spec).toMatchObject({ module: "codehost-local", repo: REPO, sha: h1, run: "change", spec: { base: main }, recipe: { command: ["bash", "/aidenhq-judge/tests.sh"], kinds: { base: "merge_base" } } });

  // Nothing merges before the check passes, nor on a failing or forged receipt.
  expect(await tool(x, "change_merge", { repo: REPO, number: 1, head: h1 })).toMatchObject({ error: expect.stringContaining("has not finished") });
  await finish(x, first, { verdict: "fail" });
  expect(await tool(x, "change_merge", { repo: REPO, number: 1, head: h1 })).toMatchObject({ error: expect.stringContaining("didn't pass") });
  await finish(x, first, { forged: true });
  expect(await tool(x, "change_merge", { repo: REPO, number: 1, head: h1 })).toMatchObject({ error: expect.stringContaining("signature isn't the kernel's") });
  expect(git(root, "--git-dir", join(repos, "app.git"), "rev-parse", "refs/heads/main")).toBe(main);

  // A new head moves the change: the old head's pass no longer merges it, and the new head waits for its own check.
  await finish(x, first);
  const h2 = push(repos, "agent/1/fix", "b.txt", "two\n");
  const moved = await tool(x, "change_open", { repo: REPO, branch: "agent/1/fix" });
  expect(moved.error).toBeUndefined();
  const second = String(moved.ok?.check);
  expect(moved.ok).toMatchObject({ number: 1, head: h2 });
  expect(await tool(x, "change_merge", { repo: REPO, number: 1, head: h1 })).toMatchObject({ error: expect.stringContaining("head-moved") });
  expect(await tool(x, "change_merge", { repo: REPO, number: 1, head: h2 })).toMatchObject({ error: expect.stringContaining("has not finished") });
  await finish(x, second);
  const merged = await tool(x, "change_merge", { repo: REPO, number: 1, head: h2 });
  // One squash commit on main with the change's files, the branch gone, the change merged.
  const tip = git(root, "--git-dir", join(repos, "app.git"), "rev-parse", "refs/heads/main");
  expect(merged.ok).toEqual({ change: "codehost:local/app/change/1", merged: tip });
  expect(git(root, "--git-dir", join(repos, "app.git"), "rev-parse", `${tip}^`)).toBe(main);
  expect(git(root, "--git-dir", join(repos, "app.git"), "ls-tree", "--name-only", tip).split("\n").sort()).toEqual(["README.md", "a.txt", "b.txt"]);
  expect(git(root, "--git-dir", join(repos, "app.git"), "for-each-ref", "refs/heads/agent")).toBe("");
  expect((await tool(x, "change_state", { repo: REPO, number: 1 })).ok).toMatchObject({ state: "merged" });
  expect(await tool(x, "change_merge", { repo: REPO, number: 1, head: h2 })).toMatchObject({ error: expect.stringContaining("is merged") });
}, 90_000);

test("a check of a repo outside the install's scope is refused before anything runs", async () => {
  const { x, repos } = await localWorld((r) => r !== REPO);
  await tool(x, "repo_create", { repo: REPO });
  push(repos, "agent/1/fix", "a.txt", "one\n");
  expect(await tool(x, "change_open", { repo: REPO, branch: "agent/1/fix" })).toMatchObject({ error: expect.stringContaining("not a repository this install's checks may read") });
  expect((await x.core.store.pool.query("select 1 from core.sandboxes where kind = 'check'")).rowCount).toBe(0);
}, 60_000);
