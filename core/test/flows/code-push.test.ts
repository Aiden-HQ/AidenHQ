import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeDigest } from "@aidenhq/core-sdk";
import { AttemptId, SandboxId, WorkspaceId, type TaskId } from "../../src/kinds/index.ts";

import { computersOpts, githubCodeHost } from "../../src/code/index.ts";
import { codeHostFor, codePush, gitCache, installCodeTools, localCodeHost, openPrFacts, publishParts, stagedRef, type CodeHost, type PublishFacts } from "../../src/sandbox/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { comment, createTask, grant, itemOwner, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";
import { fileVault } from "../file-vault.ts";

// The code connection's writes through the write record, on real Postgres and real git, the remotes local bare repos (the
// local arm needs no token). A publish is an Engineer's run's `code.publish`: its computer uploaded the branch (a bundle the
// kernel stages per run and branch) and its box calls the tool while its attempt waits on it. A proposal is an agent's call.

let w: World | undefined;
let l: LoopWorld | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  await l?.close();
  l = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const run = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out.trim();
};
const git = (cwd: string, ...args: string[]) => run(cwd, "git", ...args);

// The remotes (local/demo, local/instance) and a work clone at their one base commit.
async function remotesAt(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const work = join(dir, "work");
  await git(dir, "init", "-q", "-b", "main", work);
  await Bun.write(join(work, "VERSION"), "v0\n");
  await git(work, "add", "-A");
  await git(work, "commit", "-q", "-m", "base");
  const base = await git(work, "rev-parse", "HEAD");
  for (const r of ["demo", "instance"]) await git(dir, "clone", "-q", "--bare", work, join(remotes, `${r}.git`));
  await git(work, "fetch", "-q", join(remotes, "demo.git"), "+refs/heads/*:refs/remotes/origin/*");
  return { dir, remotes, work, base };
}

type Box = Awaited<ReturnType<typeof boxRig>>;
type BoxOpts = { kernelWiring?: boolean; facts?: PublishFacts; codeHost?: (local: CodeHost) => CodeHost; securityPrs?: (repo: string) => boolean | undefined; review?: "approve" | "reject"; holders?: string[] };
async function boxRig(o: BoxOpts = {}) {
  const { dir, remotes, work, base } = await remotesAt("publish-");
  const local = localCodeHost(remotes);
  const codeHost = o.codeHost ? o.codeHost(codeHostFor({ local })) : codeHostFor({ local });
  const reviews: string[] = [];
  const reviewed: unknown[] = [];
  const unlisted = new Set<string>();
  const scope = { listed: (repo: string) => repo.startsWith("local/") && !unlisted.has(repo), agentsOrgs: () => [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: o.securityPrs ?? (() => undefined), holderTools: () => o.holders ?? ["security.finding_verdict"] };
  // The release kernel's own wiring: the options `runKernel` builds from its environment (the launcher's address and key file, the
  // local code host under the data dir, the publish facts), instead of the literal ones.
  const keyFile = join(dir, "launcher-key");
  await Bun.write(keyFile, "k\n");
  const wired = o.kernelWiring
    ? computersOpts(
        { AIDENHQ_COMPUTER_IMAGE: "img", AIDENHQ_LAUNCHER_URL: "http://127.0.0.1:9", AIDENHQ_LAUNCHER_BOX_URL: "http://10.231.10.1:8200", AIDENHQ_LAUNCHER_KEY_FILE: keyFile },
        { vault: fileVault(join(dir, "vault")), github: githubCodeHost(() => undefined), models: { catalog: () => "cold" } as never, dataDir: dir, agentsOrgs: () => [], instanceRepo: () => "local/instance", productRepo: () => undefined },
      )
    : undefined;
  const x = (l = await loopWorld({
    manualBoxes: true,
    review: async (r) => (reviews.push(r.write.tool), reviewed.push(r.write.args), { decision: o.review ?? "approve", reason: "test" }),
    sandbox: wired ? { codeHost: wired.codeHost, dataDir: dir, scope: wired.scope, ...(wired.publish ? { publish: wired.publish } : {}) } : { codeHost, dataDir: dir, scope, publish, ...(o.facts ? { facts: o.facts } : {}) },
  }));
  return { x, dir, work, base, remotes, reviews, reviewed, unlisted, codeHost, scope, publish, cache: gitCache(dir, codeHost) };
}

// An Engineer granted both publishes, its run's attempt waiting on its agent box: `upload` is `aidenhq publish` in its computer
// (commits on `branch`, bundled and staged as the upload route stages them), `push` the box's calls, each answer kept by name.
async function engineer(r: Box) {
  const a = await r.x.agent("eng");
  for (const t of ["publish", "publish_reviewed"]) await r.x.tx((x) => grant(x, a, "code", t));
  const task = await r.x.task(a, { title: "Fix local/demo" });
  const row = await until("the run waits on its box", async () => (await r.x.q("select s.id, s.work_item from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  const sbx = SandboxId.parse(row.id);
  const item = String(row.work_item);
  const owner = await r.x.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(r.x.ws), item));
  const ac = r.x.core.agentCalls;
  if (!owner.ref || !ac) throw new Error("no attempt or no agent calls");
  const caller = { ws: WorkspaceId.parse(r.x.ws), sandbox: sbx, gen: 1, kind: "session" as const, ref: owner.ref, item, untrusted: false, envelope: null };
  const number = z.coerce.number().parse((await r.x.q("select number from core.tasks where id = $1", [task]))[0].number);
  const heads = new Map<string, string>();
  const upload = async (u: { repo?: string; branch: string; files?: Record<string, string>; from?: string; merge?: string }) => {
    await git(r.work, "checkout", "-q", "-B", u.branch, u.from ?? r.base);
    if (u.merge) await git(r.work, "merge", "-q", "--no-edit", u.merge);
    for (const [f, text] of Object.entries(u.files ?? { VERSION: `${u.branch}\n` })) {
      await mkdir(dirname(join(r.work, f)), { recursive: true });
      await Bun.write(join(r.work, f), text);
      await git(r.work, "add", "-A");
      await git(r.work, "commit", "-q", "-m", `${u.branch} ${f}`);
    }
    const head = await git(r.work, "rev-parse", "HEAD");
    await git(r.work, "update-ref", `refs/aidenhq/publish/${head}`, head);
    const file = join(r.dir, `${head}.bundle`);
    await git(r.work, "bundle", "create", "-q", file, `refs/aidenhq/publish/${head}`, `^${r.base}`);
    const repo = u.repo ?? "local/demo";
    await r.cache.fetch(repo);
    expect(await r.cache.stage(repo, file, stagedRef(sbx, u.branch))).toBe(head);
    heads.set(`${repo} ${u.branch}`, head);
    return head;
  };
  const got = new Map<string, { text: string; isError: boolean }>();
  const push = async (...cs: { name: string; tool?: string; branch: string; repo?: string }[]) => {
    for (const c of cs) {
      const repo = c.repo ?? "local/demo";
      got.set(c.name, await ac.call(caller, `code__${c.tool ?? "publish"}`, { repo, branch: c.branch, head: heads.get(`${repo} ${c.branch}`) ?? "0".repeat(40) }));
    }
  };
  return { agent: a, task, number, sbx, upload, push, got };
}
const said = (o: { text: string; isError: boolean } | undefined) => (o && !o.isError ? "ok" : /^error: ([^:\n]+):/.exec(o?.text ?? "")?.[1]);
const pushed = (x: World) => x.q("select body from events.log where kind = 'code.pushed'");

const tip = async (r: { remotes: string }, branch: string, repo = "demo") => {
  const p = Bun.spawn(["git", "--git-dir", join(r.remotes, `${repo}.git`), "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { stdout: "pipe" });
  const out = (await new Response(p.stdout).text()).trim();
  return (await p.exited) === 0 ? out : null;
};
const executor = (r: Box) => codePush({ store: r.x.core.store, git: r.cache, codeHost: r.codeHost, facts: openPrFacts(r.codeHost), scope: { ...r.scope, ...r.publish } }).executor;

test("publish lands the uploaded head once", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const head = await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/topic`)).toBe(head);
  expect(await pushed(r.x)).toHaveLength(1);
  // What status proves: the remote branch at the head, and nothing else.
  const exec = executor(r);
  const [row] = await r.x.q("select effect_key from core.writes where connection = 'code'");
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered" });
  // A push proved only after a restart still gets its event, once.
  // Never recorded at all: neither the log row nor its receipt.
  await r.x.db.owner.pool.query("with gone as (delete from events.log where kind = 'code.pushed' returning workspace_id, source, source_id) delete from events.keys k using gone g where k.workspace_id = g.workspace_id and k.source = g.source and k.source_id = g.source_id");
  await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key });
  await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key });
  expect(await pushed(r.x)).toHaveLength(1);
  // A stored request changed after it was authorized is never sent.
  const [wr] = await r.x.q("select id, tool, args from core.writes where connection = 'code'");
  await r.x.db.owner.pool.query("update core.writes set args = jsonb_set(args, '{branch}', '\"agent/x/other\"') where id = $1", [wr.id]);
  expect(await exec.execute({ ws: r.x.ws, writeId: wr.id, connection: "code", tool: wr.tool, args: wr.args, effectKey: "k2" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("no longer matches") });
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
  await git(r.remotes, "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/agent/${p.number}/topic`, r.base);
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
}, 60_000);

test("a lost answer with the tip at remoteBefore is unknown", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  // The branch already exists at the base: that is the push's remoteBefore.
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `${r.base}:refs/heads/${branch}`);
  const head = await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, branch)).toBe(head);
  const [row] = await r.x.q("select effect_key from core.writes where connection = 'code'");
  // The tip back at remoteBefore proves nothing either way (the push may land late, or the branch was reset): unknown, never failed.
  await git(r.remotes, "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/${branch}`, r.base);
  expect(await executor(r).status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
}, 60_000);

test("the release kernel's computers wiring publishes an uploaded head to the code host", async () => {
  const r = await boxRig({ kernelWiring: true });
  const p = await engineer(r);
  const head = await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  // Not `not_wired`: the code host and the publish facts came from the kernel's environment.
  expect(said(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/topic`)).toBe(head);
  // And the instance repo named in the environment is outside the scope, so it is never pushed to (the publish rule `instance-repo` is tested below).
  await p.upload({ repo: "local/instance", branch: `agent/${p.number}/x` });
  await p.push({ name: "p2", repo: "local/instance", branch: `agent/${p.number}/x` });
  expect(said(p.got.get("p2"))).toBe("repo_out_of_scope");
}, 60_000);

test("publish rules refuse what legacy refuses", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  await p.upload({ repo: "local/instance", branch: `agent/${p.number}/x` });
  await p.upload({ branch: "agent/9999/topic" });
  await p.upload({ branch: "main" });
  await p.push({ name: "a", repo: "local/instance", branch: `agent/${p.number}/x` }, { name: "b", branch: "agent/9999/topic" }, { name: "c", branch: "main" });
  // A task marked untrusted publishes nothing.
  await p.upload({ branch: `agent/${p.number}/z` });
  await r.x.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [r.x.ws, p.task]);
  await p.push({ name: "e", branch: `agent/${p.number}/z` });
  expect(["a", "b", "c", "e"].map((n) => said(p.got.get(n)))).toEqual(["instance-repo", "branch-namespace", "outside-default-branch", "untrusted_session"]);
  expect(await tip(r, "agent/9999/topic")).toBeNull();
  expect(await tip(r, "main")).toBe(r.base);
  expect(await pushed(r.x)).toHaveLength(0);
  // The ported table cases (legacy plan.test.ts), the push rows.
  const s = { agentsOrgs: ["acme-agents", "local"], productRepo: "acme/aidenhq", instanceRepo: "local/aidenhq-instance", requester: { platform: false }, namespace: "7" };
  const b = (branch: string, extra: object = {}, repo = s.productRepo) => ({ repo, branch, defaultBranch: "main", files: ["src/a.ts"], ...extra });
  const rules = (x: ReturnType<typeof b>, st = s) => publishParts(x, st).map((q) => [q.tier, q.rule]);
  expect(rules(b("fix/x"))).toEqual([[2, "branch-namespace"]]);
  expect(rules(b("agent/8/fix"))).toEqual([[2, "branch-namespace"]]);
  expect(rules(b("agent/7/fix", {}, "other/lib"))).toEqual([[0, "outside-push"]]);
  expect(rules(b("fix/x"), { ...s, requester: { platform: true } })).toEqual([[0, "product-push-branch"]]);
  expect(rules(b("agent/8/fix", { handoff: true }))).toEqual([[0, "handoff-push"]]);
  expect(rules(b("agent/8/fix", { adopted: true }))).toEqual([[0, "adopted-push"]]);
  expect(rules(b("main", { adopted: true }))).toEqual([[2, "product-default-branch"]]);
  expect(rules(b("ship-pr-1891"))).toEqual([[2, "ship-scratch-branch"]]);
  const head = "a".repeat(40);
  const ship = { number: 9, generation: 1, expected: head, head, branch: "ship-pr-9", headRef: "ship-pr-9", current: 1 };
  expect(rules(b("ship-pr-9", { ship }))).toEqual([[0, "product-push-branch"]]);
  expect(rules(b("ship-pr-9", { ship: { ...ship, current: null } }))).toEqual([[2, "ship-generation"]]);
  // A fix filed on the PR pushes; any hold Ship states (fork hand-off, stopped, paused) refuses: one decision, no exceptions.
  const filed = { ...ship, task: "t1", filedOn: ["t1"] };
  expect(rules(b("ship-pr-9", { ship: filed }))).toEqual([[0, "product-push-branch"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, hold: { kind: "fork", reason: "it needs a new hand-off" } } }))).toEqual([[2, "ship-generation"]]);
  expect(rules(b("ship-pr-9", { ship: { ...ship, hold: { kind: "stopped" } } }))).toEqual([[2, "ship-generation"]]);
  expect(rules(b("ship-pr-9", { ship: { ...ship, hold: { kind: "paused" } } }))).toEqual([[2, "ship-generation"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, head: "b".repeat(40) } }))).toEqual([[2, "ship-head-moved"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, headRepo: null } }))).toEqual([[2, "ship-fork"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, task: "t1", filedOn: [] } }))).toEqual([[2, "ship-scope"]]);
  expect(rules(b("main", {}, "acme-agents/app"))).toEqual([[1, "default-branch"]]);
  expect(rules(b("feat", { files: ["src/a.ts", ".github/workflows/ci.yml"] }, "acme-agents/app"))).toEqual([[0, "agents-org-branch"], [1, "github-dir"]]);
}, 60_000);

test("an open PR inside the namespace needs a verified owner", async () => {
  const pulls = (local: CodeHost): CodeHost => ({ ...local, openPulls: async () => [{ number: 5, repo: "local/demo" }] });
  const r = await boxRig({ codeHost: pulls });
  const p = await engineer(r);
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("ship-generation");
  expect(p.got.get("p1")?.text).toContain("isn't installed");
  await r.x.close();
  l = undefined;

  const bound = await boxRig({ codeHost: pulls, facts: { facts: async () => ({ adopted: true }) } });
  const q = await engineer(bound);
  const head = await q.upload({ branch: `agent/${q.number}/topic` });
  await q.push({ name: "p1", branch: `agent/${q.number}/topic` });
  expect(said(q.got.get("p1"))).toBe("ok");
  expect(await tip(bound, `agent/${q.number}/topic`)).toBe(head);
}, 60_000);

test("a filed fix pushes while Ship states no hold; fork, stopped and paused holds refuse", async () => {
  let hold: { kind: string; reason?: string } | undefined;
  let task = "";
  let expected = "";
  const r = await boxRig({
    facts: {
      facts: async (_repo, branch) => ({ ship: { number: 9, generation: 1, expected, head: expected, headRef: branch, branch, current: 1, task, filedOn: [task], ...(hold ? { hold } : {}) } }),
    },
  });
  const p = await engineer(r);
  task = p.task;
  expected = r.base;
  const land = async (name: string) => {
    const branch = `agent/${p.number}/${name}`;
    const head = await p.upload({ branch });
    await p.push({ name, branch });
    return { branch, head };
  };
  const landed = await land("fix");
  expect(said(p.got.get("fix"))).toBe("ok");
  expect(await tip(r, landed.branch)).toBe(landed.head);
  for (const [name, next] of [
    ["fork", { kind: "fork", reason: "a fork's PR needs a new hand-off" }],
    ["stopped", { kind: "stopped" }],
    ["paused", { kind: "paused" }],
  ] as const) {
    hold = next;
    const refused = await land(name);
    expect(said(p.got.get(name))).toBe("ship-generation");
    expect(await tip(r, refused.branch)).toBeNull();
  }
}, 60_000);

test("a changed fact before sending pushes nothing", async () => {
  // The ship generation moves between prepare and execute.
  let n = 0;
  const head = "b".repeat(40);
  const r = await boxRig({ facts: { facts: async () => (++n === 1 ? { adopted: true } : { ship: { number: 3, generation: 1, expected: head, head, branch: "x", headRef: "x", current: 2 } }) } });
  const p = await engineer(r);
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(await tip(r, `agent/${p.number}/topic`)).toBeNull();
  await r.x.close();
  l = undefined;

  // The remote tip moves between prepare and execute.
  let m = 0;
  let rig: Box | undefined;
  const moved = await boxRig({
    facts: {
      facts: async () => {
        if (++m === 2 && rig) await git(rig.remotes, "--git-dir", join(rig.remotes, "demo.git"), "update-ref", `refs/heads/agent/${q.number}/topic`, rig.base);
        return {};
      },
    },
  });
  rig = moved;
  const q = await engineer(moved);
  await q.upload({ branch: `agent/${q.number}/topic` });
  await q.push({ name: "p1", branch: `agent/${q.number}/topic` });
  // The tip moved after the last check: the lease refuses it at the remote.
  expect(said(q.got.get("p1"))).toBe("failed");
  expect(q.got.get("p1")?.text).toMatch(new RegExp(`refs/heads/agent/${q.number}/topic.*\\[reject`));
  expect(await tip(moved, `agent/${q.number}/topic`)).toBe(moved.base);
}, 60_000);

test("a signed-commits refusal says the repository requires signed commits", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const hook = join(r.remotes, "demo.git", "hooks", "pre-receive");
  writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do echo "remote: error: GH013: Repository rule violations found. Commits must have verified signatures." >&2; exit 1; done\n', { mode: 0o755 });
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(p.got.get("p1")?.text).toMatch(/GH013: Repository rule violations found.*the repository requires signed commits/s);
  expect(await tip(r, `agent/${p.number}/topic`)).toBeNull();
}, 60_000);

test("a ruleset refusal keeps the specific violation in the error", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const hook = join(r.remotes, "demo.git", "hooks", "pre-receive");
  writeFileSync(hook, [
    "#!/bin/sh",
    "while read old new ref; do",
    '  echo "error: GH013: Repository rule violations found for refs/heads/agent/topic" >&2',
    '  echo "" >&2',
    '  echo "- GITHUB PUSH PROTECTION" >&2',
    '  echo "  Resolve the following violations before pushing again" >&2',
    '  echo "" >&2',
    '  echo "    - Push cannot contain secrets" >&2',
    '  echo "      - commit: abcdef" >&2',
    '  echo "        path: core/config.ts:7" >&2',
    "  exit 1",
    "done",
    "",
  ].join("\n"), { mode: 0o755 });
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(p.got.get("p1")?.text).toMatch(/GH013: Repository rule violations found.*Push cannot contain secrets/s);
  expect(await tip(r, `agent/${p.number}/topic`)).toBeNull();
}, 60_000);

test("no force: a branch moved by someone else is not overwritten", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  // Someone else's commit is already on the remote branch; the upload started from the base, so its push is not a fast-forward.
  await git(r.work, "checkout", "-q", "-B", "theirs", r.base);
  await Bun.write(join(r.work, "THEIRS"), "x\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "theirs");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `theirs:refs/heads/${branch}`);
  const theirs = await tip(r, branch);
  await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("branch_moved");
  expect(await tip(r, branch)).toBe(theirs);
}, 60_000);

test("tier 1 pushes go to the reviewer", async () => {
  const r = await boxRig({ review: "reject" });
  const p = await engineer(r);
  const branch = `agent/${p.number}/ci`;
  await p.upload({ branch, files: { ".github/workflows/ci.yml": "on: push\n" } });
  await p.upload({ branch: `agent/${p.number}/plain` });
  await p.push({ name: "a", branch }, { name: "b", tool: "publish_reviewed", branch: `agent/${p.number}/plain` }, { name: "c", tool: "publish_reviewed", branch });
  expect(said(p.got.get("a"))).toBe("needs_review");
  expect(said(p.got.get("b"))).toBe("no_review_needed");
  expect(r.reviews).toEqual(["publish_reviewed"]);
  expect(said(p.got.get("c"))).not.toBe("ok");
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

// The refusal names which it is: the repo's setting says no, or the repo is in no Maintainer entry at all.
for (const [off, listed, refused] of [[false, false, "security_prs_off"], [true, false, "security_prs_off"], [false, undefined, "repo_not_maintained"]] as const)
test(`security work publishes only where security fixes open PRs${off ? ", also while the module that declared the rule is off" : ""}${listed === undefined ? ", and an unlisted repo is told apart" : ""}`, async () => {
  const r = await boxRig({ securityPrs: (repo) => (repo === "local/instance" ? true : listed), ...(off ? { holders: [] } : {}) });
  const sec = await r.x.agent("security-watch");
  // The rule as the security module declared it when it last loaded; off, no loaded module names it and its grant is retracted.
  if (off) await r.x.db.owner.pool.query("insert into core.publish_scopes (workspace_id, module, holder_tool) values ($1, 'security', 'security.finding_verdict')", [r.x.ws]);
  await r.x.tx((x) => grant(x, sec, "security", "finding_verdict"));
  if (off) await r.x.db.owner.pool.query("delete from core.grants where workspace_id = $1 and agent_id = $2", [r.x.ws, sec]);
  const p = await engineer(r);
  // A child of a task the security agent created: security work, whoever does it.
  const parent = await r.x.tx((x) => createTask(x, { title: "finding", assignee: { agent: p.agent }, by: { kind: "agent", agent: sec, attempt: AttemptId.parse("a-1") }, authority: "owner" }));
  await r.x.db.owner.tx((t) => t.query("update core.tasks set parent_id = $1 where id = $2", [parent, p.task]));
  await p.upload({ branch: `agent/${p.number}/fix` });
  await p.push({ name: "p1", branch: `agent/${p.number}/fix` });
  expect(said(p.got.get("p1"))).toBe(refused);
  expect(p.got.get("p1")?.text).toContain(listed === undefined ? "not one of the Maintainer's repositories" : "\"Security fixes open PRs\" is off");
  expect(await tip(r, `agent/${p.number}/fix`)).toBeNull();
}, 60_000);

// What the reviewer is shown and what the push does when the branch's history involves the default branch. `history` builds the
// remote's state before the upload: files on `main`, a branch on the remote (`remote`, from the base or from `main`), and the
// head that merged `main` into that branch and dropped files (`merged`).
type Files = Record<string, string>;
async function history(r: Box, h: { main?: Files; remote?: { ref: string; files: Files; fromMain?: true }; merged?: { drop: string[] } }) {
  const repo = join(r.remotes, "demo.git");
  const commit = async (files: Files, msg: string) => {
    for (const [f, text] of Object.entries(files)) {
      await mkdir(dirname(join(r.work, f)), { recursive: true });
      await Bun.write(join(r.work, f), text);
    }
    await git(r.work, "add", "-A");
    await git(r.work, "commit", "-q", "-m", msg);
  };
  if (h.main) {
    await git(r.work, "checkout", "-q", "-B", "main", r.base);
    await commit(h.main, "main");
    await git(r.work, "push", "-q", repo, "main:refs/heads/main");
  }
  let from = r.base;
  if (h.remote) {
    await git(r.work, "checkout", "-q", "-B", "topic", h.remote.fromMain ? "main" : r.base);
    await commit(h.remote.files, "remote branch");
    from = await git(r.work, "rev-parse", "HEAD");
    await git(r.work, "push", "-q", repo, `${from}:refs/heads/${h.remote.ref}`);
  }
  if (h.merged) {
    await git(r.work, "checkout", "-q", "-B", "topic", from);
    await git(r.work, "merge", "-q", "--no-ff", "main", "-m", "merge main");
    await git(r.work, "rm", "-q", ...h.merged.drop);
    await git(r.work, "commit", "-q", "-m", "drop");
    from = await git(r.work, "rev-parse", "HEAD");
    // The upload's base is reachable from a remote ref, as a computer's clone fetched it.
    await git(r.work, "push", "-q", repo, "HEAD:refs/heads/merge-tmp");
  }
  return from;
}

const CI = ".github/workflows/ci.yml";
const DEPENDABOT = ".github/dependabot.yml";
const reviewDiffs: { title: string; review: "approve" | "reject"; main?: Files; remote?: { ref: "branch" | "topic"; files: Files; fromMain?: true }; merged?: string[]; mergeMain?: true; upload: Files; calls: { name: string; tool: string }[]; first: string; reviews?: string[]; tip: "head" | "from" | "set" | null; contains: string[]; excludes?: string[] }[] = [
  // A topic branch on the remote already changes a workflow; the upload starts there and adds an unrelated file.
  { title: "a push is classified and reviewed against the default branch, with its diff", review: "reject", remote: { ref: "topic", files: { [CI]: "on: push\n" } }, upload: { NOTES: "x\n" }, calls: [{ name: "a", tool: "publish" }, { name: "b", tool: "publish_reviewed" }], first: "needs_review", reviews: ["publish_reviewed"], tip: null, contains: [CI] },
  // The PR branch changes a workflow (tier 1) and is on the remote; the default branch then gains a file far past the review's size.
  { title: "merging a large default branch into a small PR branch publishes: only the branch's own change counts", review: "approve", main: { BIG: "x".repeat(400_000) + "\n" }, remote: { ref: "branch", files: { [CI]: "on: push\n" } }, mergeMain: true, upload: { NOTES: "x\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "set", contains: [CI], excludes: ["BIG"] },
  // The remote branch already changes a workflow; the upload puts it back as the default branch has it.
  { title: "a change to the branch's own tip is reviewed even when it matches the default branch", review: "reject", main: { [CI]: "on: push\n" }, remote: { ref: "branch", files: { [CI]: "on: [push, pull_request]\n" }, fromMain: true }, upload: { [CI]: "on: push\n" }, calls: [{ name: "a", tool: "publish" }], first: "needs_review", tip: "from", contains: [] },
  // The branch's own tip has a .github file the default branch does not: deleting it is this push's change to review, however far the
  // default branch has advanced (more than a reviewed diff may carry).
  { title: "a reviewed push that merged a far-advanced default branch keeps its own changes", review: "approve", main: Object.fromEntries(Array.from({ length: 220 }, (_, i) => [`docs/upstream-${i}.txt`, `${"x".repeat(1024)}\n`])), remote: { ref: "branch", files: { [DEPENDABOT]: "version: 2\n" } }, merged: [DEPENDABOT], upload: { [CI]: "on: push\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: ["dependabot.yml", CI], excludes: ["upstream-0.txt"] },
  // The branch's own tip has a workflow the default branch does not, and a file it later loses.
  { title: "a branch's own changes stay reviewed when the push merged the default branch", review: "approve", main: { UPSTREAM: "x\n" }, remote: { ref: "branch", files: { [CI]: "on: workflow_dispatch\n", [DEPENDABOT]: "version: 2\n" } }, merged: [DEPENDABOT], upload: { VERSION: "v1\n" }, calls: [{ name: "a", tool: "publish_reviewed" }], first: "ok", tip: "head", contains: [CI, "dependabot.yml"], excludes: ["UPSTREAM"] },
];
test.each(reviewDiffs)("$title", async (row) => {
  const r = await boxRig({ review: row.review });
  const p = await engineer(r);
  const branch = `agent/${p.number}/diffs`;
  const from = await history(r, { ...(row.main ? { main: row.main } : {}), ...(row.remote ? { remote: { ...row.remote, ref: row.remote.ref === "topic" ? "topic" : branch } } : {}), ...(row.merged ? { merged: { drop: row.merged } } : {}) });
  const head = await p.upload({ branch, from, ...(row.mergeMain ? { merge: "main" } : {}), files: row.upload });
  await p.push(...row.calls.map((c) => ({ name: c.name, tool: c.tool, branch })));
  expect(said(p.got.get("a"))).toBe(row.first);
  if (row.reviews) expect(r.reviews).toEqual(row.reviews);
  if (row.contains.length) {
    const seen = r.reviewed[0] as { reviewed: boolean; diff: string };
    expect(seen.reviewed).toBe(true);
    for (const f of row.contains) expect(seen.diff).toContain(f);
    for (const f of row.excludes ?? []) expect(seen.diff).not.toContain(f);
  }
  const tipped = await tip(r, branch);
  if (row.tip === null) expect(tipped).toBeNull();
  else if (row.tip === "set") expect(tipped).not.toBeNull();
  else expect(tipped).toBe(row.tip === "head" ? head : from);
}, 60_000);

test("a repo taken out of scope is never pushed", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const branch = `agent/${p.number}/gone`;
  await p.upload({ branch });
  r.unlisted.add("local/demo");
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("repo_out_of_scope");
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

test("a PR opened while the push waits in the queue stops it", async () => {
  // Prepare and execute see no PR; the last look inside the push queue sees one opened meanwhile.
  let n = 0;
  const r = await boxRig({ facts: { facts: async () => (++n >= 3 ? { ship: { number: 9, generation: 0, expected: "", branch: "x" } } : {}) } });
  const p = await engineer(r);
  const branch = `agent/${p.number}/late-pr`;
  await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(p.got.get("p1")?.text).toContain("no longer allowed");
  expect(n).toBe(3);
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

test("a reviewed push with a binary file is refused, and an unreviewed one lands it", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  await p.upload({ branch: `agent/${p.number}/bin-ci`, files: { ".github/workflows/ci.yml": "on: push\n", "logo.png": "\u0000\u0001png" } });
  const head = await p.upload({ branch: `agent/${p.number}/bin`, files: { "logo.png": "\u0000\u0001png" } });
  await p.push({ name: "a", tool: "publish_reviewed", branch: `agent/${p.number}/bin-ci` }, { name: "b", branch: `agent/${p.number}/bin` });
  expect(said(p.got.get("a"))).toBe("binary_in_review");
  expect(said(p.got.get("b"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/bin`)).toBe(head);
}, 60_000);

// Module API 3 removed the retired coding-session pushes: their tool rows and grants go when the code tools are written.
test("a code tool no longer declared loses its row and its grants", async () => {
  const r = await setup();
  const a = await r.x.agent("eng");
  await r.x.tx(async (x) => {
    await x.tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', 'push', 'write') on conflict do nothing", [x.ws]);
    await grant(x, a, "code", "push");
    await installCodeTools(x.tx, x.ws);
  });
  expect(await r.x.q("select tool from core.tools where connection = 'code' and tool = 'push' union all select tool from core.grants where connection = 'code' and tool = 'push'")).toEqual([]);
  expect(await r.x.q("select tool from core.tools where connection = 'code' and tool = 'publish'")).toEqual([{ tool: "publish" }]);
}, 60_000);

// A proposal's world: the remotes and an agent whose body files the given calls on its first work item.
type Rig = Awaited<ReturnType<typeof setup>>;
async function setup() {
  const { dir, remotes, base } = await remotesAt("propose-");
  const codeHost = codeHostFor({ local: localCodeHost(remotes) });
  const scope = { listed: (repo: string) => repo.startsWith("local/"), agentsOrgs: () => [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => ["security.finding_verdict"] };
  const x = (w = await world({
    parts: { code: codePart },
    review: async () => ({ decision: "approve", reason: "test" }),
    sandbox: { launcher: { url: "http://127.0.0.1:9", key: () => "k", boxUrl: "http://10.231.10.1:8200" }, codeHost, dataDir: dir, scope, publish, price: () => "unlisted", openrouterKey: () => undefined, image: () => "img", backstopMs: 60_000 },
  }));
  return { x, dir, base, remotes, codeHost, scope, publish };
}

async function pusher(r: Rig, key = "eng", module?: string) {
  const a = await r.x.agent(key, false, module);
  for (const t of ["propose_module", "library_change"]) await r.x.tx((x) => grant(x, a, "code", t));
  const got = new Map<string, ToolResult>();
  const calls: { name: string; tool: string; args: unknown }[] = [];
  // Only the pusher's own task makes the calls: a task filed for the same agent meanwhile wakes it too.
  const own = Promise.withResolvers<TaskId>();
  r.x.bodies.set(a, async (ctx: AttemptCtx) => {
    if (ctx.task !== (await own.promise)) return {};
    for (const c of calls.splice(0)) got.set(c.name, await ctx.tool(c.name, { connection: "code", tool: c.tool, args: c.args }));
    return {};
  });
  const task = await r.x.task(a);
  own.resolve(task);
  await r.x.settled(task);
  // Runs the calls on a fresh work item of the task.
  const push = async (...cs: { name: string; tool: string; args: unknown }[]) => {
    const n = (await r.x.attempts(task)).length;
    calls.push(...cs);
    await r.x.tx((x) => comment(x, task, { body: "push", by: r.x.owner }));
    await until("the push attempt", async () => (await r.x.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length > n || undefined, 30_000);
  };
  return { agent: a, task, got, push };
}
const code = (r: ToolResult | undefined) => (r?.kind === "refused" ? r.code : r?.kind);

test("a library change lands the local library module's files in one commit, on the instance's main", async () => {
  const r = await setup();
  const p = await pusher(r);
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  const base = await main();
  const skill = "---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.\n";
  await p.push(
    { name: "bad", tool: "library_change", args: { changes: [{ kind: "skill", name: "owner-taste", text: "no frontmatter" }], why: "evidence" } },
    { name: "ok", tool: "library_change", args: { changes: [{ kind: "skill", name: "owner-taste", text: skill }, { kind: "skills", add: ["library.owner-taste"] }], why: "the owner corrected me twice" } },
  );
  expect(code(p.got.get("bad"))).toBe("bad_skill");
  expect(code(p.got.get("ok"))).toBe("ok");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/library/PLAN.md", "modules/library/manifest.yaml", "modules/library/skills/owner-taste/SKILL.md"]);
  expect(await git(r.dir, "--git-dir", inst, "show", `${landed}:modules/library/manifest.yaml`)).toContain("library.owner-taste");
  // The next change builds on the module as it landed, its generated PLAN.md left out of the input.
  await p.push({ name: "again", tool: "library_change", args: { changes: [{ kind: "skills", remove: ["library.owner-taste"] }], why: "taste moved to the reviewer" } });
  expect(code(p.got.get("again"))).toBe("ok");
  expect(await git(r.dir, "--git-dir", inst, "show", `${await main()}:modules/library/manifest.yaml`)).not.toContain("agent_skills");
}, 60_000);

test("a routine change to a routine the agent's own module declares lands in that module, not the library", async () => {
  const r = await setup();
  const p = await pusher(r, "eng", "design");
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  // The instance's main carries the caller's local module `design`, declaring the seeded `<key>-improve_note` routine.
  const seed = join(r.dir, "seed-design");
  await git(r.dir, "clone", "-q", join(r.remotes, "instance.git"), seed);
  const designManifest = "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: design\ntitle: Design\ndescription: Design module\nagents:\n  eng: { name: Eng, description: d }\nroutines:\n  eng-improve_note: { title: Improve Eng, agent: eng, description: d, schedules: [{ schedule: '0 9 * * 1' }] }\n";
  mkdirSync(join(seed, "modules/design"), { recursive: true });
  await Bun.write(join(seed, "modules/design/manifest.yaml"), designManifest);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-qm", "seed design module");
  await git(seed, "push", "-q", "origin", "main");
  // The module runs that commit, and a note committed straight to main since does not run yet: the routine edit carries it, and
  // the reviewer reads it as part of the pin's whole change from the running pin.
  await r.x.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state, source) values ($1, 'design', 'local', 'd', 'loaded', $2)", [r.x.ws, JSON.stringify({ repo: "local/instance", path: "modules/design", sha: await main(), digest: "d" })]);
  const pinned = await main();
  await Bun.write(join(seed, "modules/design/NOTES.md"), "Straight to main.\n");
  await git(seed, "add", "-A");
  await git(seed, "commit", "-qm", "direct note");
  await git(seed, "push", "-q", "origin", "main");
  const base = await main();
  await p.push({ name: "local", tool: "library_change", args: { changes: [{ kind: "routine_def", key: "improve_note", routine: { title: "Improve Eng", description: "Read the taste skill.", schedules: [{ schedule: "0 20 * * 1" }] } }], why: "the seeded routine's schedule moved" } });
  expect(code(p.got.get("local"))).toBe("ok");
  const [write] = await r.x.q("select args from core.writes where connection = 'code' and tool = 'library_change'");
  expect(write.args.from).toBe(pinned);
  expect(write.args.change).toContain("+Straight to main.");
  expect(write.args.change).toContain("Read the taste skill.");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  // The commit is the declaring module's folder only; the library is untouched.
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/design/PLAN.md", "modules/design/manifest.yaml"]);
  const next = z.object({ routines: z.record(z.string(), z.unknown()) }).parse(Bun.YAML.parse(await git(r.dir, "--git-dir", inst, "show", `${landed}:modules/design/manifest.yaml`)));
  expect(next.routines["eng-improve_note"]).toMatchObject({ agent: "eng", description: "Read the taste skill.", schedules: [{ schedule: "0 20 * * 1" }] });
  await expect(git(r.dir, "--git-dir", inst, "show", `${landed}:modules/library/manifest.yaml`)).rejects.toThrow();
}, 60_000);

test("a module proposal writes only its module path at its base", async () => {
  const r = await setup();
  const p = await pusher(r);
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  const base = await main();
  const kit = { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: Kit\ndescription: A proposed module.\n", "skills/hello/SKILL.md": "# hello\n", "src/client.ts": "const token = context.account.accessToken;\n" };
  const proposal = (o: object = {}) => ({ name: "kit", base, files: kit, plan: "Add kit.", ...o });
  await p.push(
    { name: "outside", tool: "propose_module", args: proposal({ files: { ...kit, "../../instance.yaml": "x" } }) },
    { name: "secret", tool: "propose_module", args: proposal({ files: { ...kit, "x.ts": `const k = "${"sk-or-" + "a".repeat(40)}";` } }) },
    { name: "bearer", tool: "propose_module", args: proposal({ files: { ...kit, "x.ts": `headers["Authorization"] = "Bearer ${"q".repeat(32)}";` } }) },
    { name: "hosted", tool: "propose_module", args: proposal({ files: { ...kit, "manifest.yaml": `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: K\ndescription: K.\nhosts: ["https://${"sk-or-" + "b".repeat(40)}@x.io"]\n` } }) },
    { name: "stale", tool: "propose_module", args: proposal({ base: "1".repeat(40) }) },
    { name: "misnamed", tool: "propose_module", args: proposal({ files: { ...kit, "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: other\ntitle: O\ndescription: O.\n" } }) },
  );
  expect(code(p.got.get("misnamed"))).toBe("bad_proposal");
  expect(code(p.got.get("outside"))).toBe("bad_proposal");
  expect(code(p.got.get("secret"))).toBe("bad_proposal");
  expect(code(p.got.get("bearer"))).toBe("bad_proposal");
  expect(JSON.stringify(p.got.get("hosted"))).not.toContain("sk-or-");
  expect(code(p.got.get("stale"))).toBe("base_moved");
  expect(await main()).toBe(base);
  await p.push({ name: "ok", tool: "propose_module", args: proposal() });
  expect(code(p.got.get("ok"))).toBe("ok");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/kit/PLAN.md", "modules/kit/manifest.yaml", "modules/kit/skills/hello/SKILL.md", "modules/kit/src/client.ts"]);
  // The write bound the commit before sending, and status finds it in history even after the main moved on.
  const [row] = await r.x.q("select effect_key, args from core.writes where connection = 'code' and tool = 'propose_module' and state = 'delivered'");
  expect(row.args.expected).toBe(landed);
  // Main moves past the proposal: a child commit on top of it.
  const clone = join(r.dir, "inst-clone");
  await git(r.dir, "clone", "-q", inst, clone);
  await git(clone, "commit", "-q", "--allow-empty", "-m", "later");
  await git(clone, "push", "-q", "origin", "HEAD:main");
  expect(await main()).not.toBe(landed);
  const exec = codePush({ store: r.x.core.store, git: gitCache(r.dir, r.codeHost), codeHost: r.codeHost, facts: openPrFacts(r.codeHost), scope: { ...r.scope, ...r.publish } }).executor;
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered" });
  // A write stored by an older kernel, before it bound the pin change, still decodes: its landed commit still proves delivered.
  // The digest is over the stored args, so an old-shaped row carries its own (recomputed here as that kernel stored it).
  const [legacy] = (await r.x.db.owner.pool.query("select connection, tool, account, args, rendered from core.writes where workspace_id = $1 and connection = 'code' and tool = 'propose_module' and state = 'delivered'", [r.x.ws])).rows;
  const old = structuredClone(legacy.args);
  delete old.from;
  delete old.change;
  await r.x.db.owner.pool.query("update core.writes set args = $2::jsonb, digest = $3 where workspace_id = $1 and connection = 'code' and tool = 'propose_module' and state = 'delivered'", [r.x.ws, JSON.stringify(old), writeDigest({ connection: legacy.connection, tool: legacy.tool, account: legacy.account, args: old, rendered: legacy.rendered })]);
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered" });
  // A proposal on the old base now is refused, and a plain push to the instance repo stays refused.
  const moved = await main();
  // The same proposal again (a retry after a lost answer) is delivered by the commit already in history: nothing new lands.
  await p.push({ name: "repeat", tool: "propose_module", args: proposal() });
  expect(code(p.got.get("repeat"))).toBe("ok");
  expect(await main()).toBe(moved);
  await p.push({ name: "again", tool: "propose_module", args: proposal({ plan: "Again." }) });
  expect(code(p.got.get("again"))).toBe("base_moved");
  expect(await main()).toBe(moved);
  // A task that ran code from outside the repository proposes nothing.
  await r.x.db.owner.pool.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'test') on conflict do nothing", [r.x.ws, p.task]);
  await p.push({ name: "untrusted", tool: "propose_module", args: proposal({ base: moved, plan: "Untrusted." }) });
  expect(code(p.got.get("untrusted"))).toBe("untrusted_session");
  expect(await main()).toBe(moved);
}, 60_000);

test("a new module's own files are not counted again against its pin change's size", async () => {
  const r = await setup();
  const p = await pusher(r);
  const base = (await git(r.dir, "--git-dir", join(r.remotes, "instance.git"), "rev-parse", "main")).trim();
  // The files are the proposal itself, within its own bounds; only the folder diff (which the review already reads as `files`)
  // must not tip the pin change over its size.
  const body = "x".repeat(40_000);
  const files = {
    "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: big\ntitle: Big\ndescription: Big.\n",
    "skills/a/SKILL.md": body,
    "skills/b/SKILL.md": body,
    "skills/c/SKILL.md": body,
    "skills/d/SKILL.md": body,
  };
  await p.push({ name: "big", tool: "propose_module", args: { name: "big", base, files, plan: "Add big." } });
  expect(code(p.got.get("big"))).toBe("ok");
  const [write] = await r.x.q("select args from core.writes where connection = 'code' and tool = 'propose_module' and state = 'delivered'");
  expect(write.args.from).toBeNull();
  expect(write.args.change).toBe("");
}, 60_000);

test("the owner's own proposal, from their session, lands the same commit and is retried as one", async () => {
  const r = await setup();
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  const base = await main();
  const files = { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: Kit\ndescription: A proposed module.\n", "skills/hello/SKILL.md": "# hello\n" };
  const args = { name: "kit", base, files, plan: "Add kit." };
  const own = (a: object, key: string) => r.x.core.writes.ownerWrite(r.x.ws, { connection: "code", tool: "propose_module", args: a, user: r.x.ownerId, key });
  expect((await own({ ...args, base: "1".repeat(40) }, "k0")).kind).toBe("refused");
  expect(await main()).toBe(base);
  expect((await own(args, "k1")).kind).toBe("ok");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/kit/PLAN.md", "modules/kit/manifest.yaml", "modules/kit/skills/hello/SKILL.md"]);
  // The same request again is the same write: nothing new lands.
  expect((await own(args, "k1")).kind).toBe("ok");
  expect(await main()).toBe(landed);
}, 60_000);

test("an official module's name is never proposed", async () => {
  const r = await setup();
  const p = await pusher(r);
  await r.x.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [r.x.ws]);
  const base = (await git(r.dir, "--git-dir", join(r.remotes, "instance.git"), "rev-parse", "main")).trim();
  await p.push({ name: "o", tool: "propose_module", args: { name: "github", base, files: { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: github\ntitle: G\ndescription: G.\n" }, plan: "x" } });
  expect(code(p.got.get("o"))).toBe("official_module");
}, 60_000);

