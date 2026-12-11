import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { writeDigest } from "@aidenhq/core-sdk";
import { AttemptId, type TaskId } from "../../src/kinds/index.ts";

import { computersOpts } from "../../src/code/index.ts";
import { codeHostFor, codePush, gitCache, launcherClient, localCodeHost, openPrFacts, publishParts, type CodeHost, type PublishFacts } from "../../src/sandbox/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { comment, createTask, grant, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";
import { fileVault } from "../file-vault.ts";

// code.push through the write record, on real Postgres and real git: a session's final state is a real state bundle
// served by a stub launcher from its run folder, and the remotes are local bare repos (the local arm needs no token).

let w: World | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const run = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out.trim();
};
const git = (cwd: string, ...args: string[]) => run(cwd, "git", ...args);

type Rig = Awaited<ReturnType<typeof setup>>;
async function setup(o: { kernelWiring?: boolean; facts?: PublishFacts; codeHost?: (local: CodeHost) => CodeHost; securityPrs?: (repo: string) => boolean | undefined; review?: "approve" | "reject"; holders?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "p6d-"));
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
  // The run folders the stub launcher serves: runs/<id>/checkpoint/<n>/state.bundle.
  const runs = join(dir, "runs");
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/runs") return Response.json([]);
      const m = /^\/runs\/([^/]+)\/files\/(.+)$/.exec(u.pathname);
      if (req.method === "GET" && m) {
        const f = Bun.file(join(runs, m[1] ?? "", decodeURIComponent(m[2] ?? "")));
        return f.size ? new Response(f) : new Response("{}", { status: 404 });
      }
      return new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  const local = localCodeHost(remotes);
  const codeHost = o.codeHost ? o.codeHost(codeHostFor({ local })) : codeHostFor({ local });
  const reviews: string[] = [];
  const reviewed: unknown[] = [];
  const unlisted = new Set<string>();
  const scope = { listed: (repo: string) => repo.startsWith("local/") && !unlisted.has(repo), agentsOrgs: () => [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: o.securityPrs ?? (() => undefined), holderTools: () => o.holders ?? ["security.finding_verdict"] };
  // The release kernel's own wiring: the same options `runKernel` builds from its environment (launcher address and key file, local code host
  // under the data dir, publish facts), instead of the literal ones.
  const keyFile = join(dir, "launcher-key");
  await Bun.write(keyFile, "k\n");
  const wired = o.kernelWiring
    ? computersOpts(
        { AIDENHQ_COMPUTER_IMAGE: "img", AIDENHQ_LAUNCHER_URL: `http://127.0.0.1:${server.port}`, AIDENHQ_LAUNCHER_BOX_URL: "http://10.231.10.1:8200", AIDENHQ_LAUNCHER_KEY_FILE: keyFile },
        { vault: fileVault(join(dir, "vault")), models: { catalog: () => "cold" } as never, dataDir: dir, agentsOrgs: () => [], instanceRepo: () => "local/instance", productRepo: () => undefined },
      )
    : undefined;
  const x = await world({
    parts: { code: codePart },
    review: async (r) => (reviews.push(r.write.tool), reviewed.push(r.write.args), { decision: o.review ?? "approve", reason: "test" }),
    sandbox: wired ?? {
      launcher: { url: `http://127.0.0.1:${server.port}`, key: () => "k", boxUrl: "http://10.231.10.1:8200" },
      codeHost,
      dataDir: dir,
      scope,
      publish,
      ...(o.facts ? { facts: o.facts } : {}),
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => "img",
      backstopMs: 60_000,
    },
  });
  w = x;
  return { x, dir, work, base, runs, remotes, reviews, reviewed, unlisted, codeHost, scope, publish, launcherUrl: `http://127.0.0.1:${server.port}` };
}

// A collected session on `task` by `agent`: its commits are made in the work clone on `branch`, and its final state bundle
// is put in its run folder exactly as the runner's checkpoint writes it.
async function session(r: Rig, o: { id: string; task: TaskId; agent: string; repo?: string; branch: string; files?: Record<string, string>; untrusted?: boolean; from?: string; merge?: string }) {
  await git(r.work, "checkout", "-q", "-B", o.branch, o.from ?? r.base);
  if (o.merge) await git(r.work, "merge", "-q", "--no-edit", o.merge);
  for (const [f, text] of Object.entries(o.files ?? { "VERSION": `${o.id}\n` })) {
    await Bun.write(join(r.work, f), text);
    await git(r.work, "add", "-A");
    await git(r.work, "commit", "-q", "-m", `${o.id} ${f}`);
  }
  const head = await git(r.work, "rev-parse", "HEAD");
  const base = o.from ?? r.base;
  mkdirSync(join(r.runs, o.id, "checkpoint", "1"), { recursive: true });
  await git(r.work, "bundle", "create", "-q", join(r.runs, o.id, "checkpoint", "1", "state.bundle"), "HEAD", `^${base}`);
  const repo = o.repo ?? "local/demo";
  const spec = {
    sandbox: o.id, repo, branch: o.branch, base, also: [], prompt: "p", preamble: "", agent: "A", harness: "codex", model: "m", effort: "high",
    models: ["m"], skills: [], computer: {}, computerFrom: base, declared: [], deadlineAt: new Date().toISOString(), kernelUrl: "http://k.invalid",
  };
  const code = {
    session: o.id, status: "unverified", repo, branch: o.branch, base, head, commits: Object.keys(o.files ?? { VERSION: "" }).length, diffstat: { files: 1, added: 1, removed: 1 },
    summary: "", evidence: [], screenshots: [], costUsd: 0, relaunches: 0, steered: [], provider: "openrouter",
  };
  await r.x.db.owner.tx(async (t) => {
    const item = `wi-${o.id}`;
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'done')", [r.x.ws, item, o.agent, o.task]);
    await t.query(
      `insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, result, code_result, untrusted, removed_at)
       values ($1, $2, 'session', $3, $4, $5, 'collected', $6, $7, $8, $9, now())`,
      [r.x.ws, o.id, item, o.agent, o.task, JSON.stringify(spec), JSON.stringify({ exit: "done", checkpoint: 1 }), JSON.stringify(code), o.untrusted ?? false],
    );
  });
  return head;
}

const tip = async (r: Rig, branch: string, repo = "demo") => {
  const p = Bun.spawn(["git", "--git-dir", join(r.remotes, `${repo}.git`), "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { stdout: "pipe" });
  const out = (await new Response(p.stdout).text()).trim();
  return (await p.exited) === 0 ? out : null;
};

// An agent granted both pushes whose body files the given calls on its first work item, keeping each result by name.
async function pusher(r: Rig, key = "eng", module?: string) {
  const a = await r.x.agent(key, false, module);
  for (const t of ["push", "push_reviewed", "code_session", "propose_module", "library_change"]) await r.x.tx((x) => grant(x, a, "code", t));
  const got = new Map<string, ToolResult>();
  const calls: { name: string; tool: string; args: unknown }[] = [];
  // Only the pusher's own task makes the calls: a task filed for the same agent meanwhile (a security parent) wakes it too.
  const own = Promise.withResolvers<TaskId>();
  r.x.bodies.set(a, async (ctx: AttemptCtx) => {
    if (ctx.task !== (await own.promise)) return {};
    for (const c of calls.splice(0)) got.set(c.name, await ctx.tool(c.name, { connection: "code", tool: c.tool, args: c.args }));
    return {};
  });
  const task = await r.x.task(a);
  own.resolve(task);
  await r.x.settled(task);
  const number = z.coerce.number().parse((await r.x.q("select number from core.tasks where id = $1", [task]))[0].number);
  // Runs the calls on a fresh work item of the task.
  const push = async (...cs: ({ name: string; tool?: string; session: string } | { name: string; tool: string; args: unknown })[]) => {
    const n = (await r.x.attempts(task)).length;
    calls.push(...cs.map((c) => ({ name: c.name, tool: c.tool ?? "push", args: "args" in c ? c.args : { session: c.session } })));
    await r.x.tx((x) => comment(x, task, { body: "push", by: r.x.owner }));
    await until("the push attempt", async () => (await r.x.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length > n || undefined, 30_000);
  };
  return { agent: a, task, number, got, push };
}
const code = (r: ToolResult | undefined) => (r?.kind === "refused" ? r.code : r?.kind);
const pushed = (r: Rig) => r.x.q("select body from events.log where kind = 'code.pushed'");

test("push lands the session's head once", async () => {
  const r = await setup();
  const p = await pusher(r);
  const head = await session(r, { id: "sbx_a", task: p.task, agent: p.agent, branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", session: "sbx_a" });
  expect(code(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/topic`)).toBe(head);
  expect(await pushed(r)).toHaveLength(1);
  // What status proves: the remote branch at the head, and nothing else.
  const exec = codePush({ store: r.x.core.store, git: gitCache(r.dir, r.codeHost), codeHost: r.codeHost, launcher: launcherClient({ url: r.launcherUrl, key: () => "k" }), facts: openPrFacts(r.codeHost), scope: { ...r.scope, ...r.publish } }).executor;
  const [row] = await r.x.q("select effect_key from core.writes where connection = 'code'");
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered" });
  // A push proved only after a restart still gets its event, once.
  // Never recorded at all: neither the log row nor its receipt.
  await r.x.db.owner.pool.query("with gone as (delete from events.log where kind = 'code.pushed' returning workspace_id, source, source_id) delete from events.keys k using gone g where k.workspace_id = g.workspace_id and k.source = g.source and k.source_id = g.source_id");
  await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key });
  await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key });
  expect(await pushed(r)).toHaveLength(1);
  // A stored request changed after it was authorized is never sent.
  const [w] = await r.x.q("select id, tool, args from core.writes where connection = 'code'");
  await r.x.db.owner.pool.query("update core.writes set args = jsonb_set(args, '{branch}', '\"agent/x/other\"') where id = $1", [w.id]);
  expect(await exec.execute({ ws: r.x.ws, writeId: w.id, connection: "code", tool: w.tool, args: w.args, effectKey: "k2" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("no longer matches") });
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
  await git(r.remotes, "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/agent/${p.number}/topic`, r.base);
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
}, 60_000);

test("a lost answer with the tip at remoteBefore is unknown", async () => {
  const r = await setup();
  const p = await pusher(r);
  const branch = `agent/${p.number}/topic`;
  // The branch already exists at the base: that is the push's remoteBefore.
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `${r.base}:refs/heads/${branch}`);
  const head = await session(r, { id: "sbx_rb", task: p.task, agent: p.agent, branch });
  await p.push({ name: "p1", session: "sbx_rb" });
  expect(code(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, branch)).toBe(head);
  const exec = codePush({ store: r.x.core.store, git: gitCache(r.dir, r.codeHost), codeHost: r.codeHost, launcher: launcherClient({ url: r.launcherUrl, key: () => "k" }), facts: openPrFacts(r.codeHost), scope: { ...r.scope, ...r.publish } }).executor;
  const [row] = await r.x.q("select effect_key from core.writes where connection = 'code'");
  // The tip back at remoteBefore proves nothing either way (the push may land late, or the branch was reset): unknown, never failed.
  await git(r.remotes, "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/${branch}`, r.base);
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
}, 60_000);

test("the release kernel's computers wiring pushes a session's head to the code host", async () => {
  const r = await setup({ kernelWiring: true });
  const p = await pusher(r);
  const head = await session(r, { id: "sbx_k", task: p.task, agent: p.agent, branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", session: "sbx_k" });
  // Not `not_wired`: the launcher, the code host and the publish facts all came from the kernel's environment.
  expect(code(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/topic`)).toBe(head);
  // And the instance repo named in the environment is outside the scope, so it is never pushed to (the publish rule `instance-repo` is tested below).
  await session(r, { id: "sbx_i", task: p.task, agent: p.agent, repo: "local/instance", branch: `agent/${p.number}/x` });
  await p.push({ name: "p2", session: "sbx_i" });
  expect(code(p.got.get("p2"))).toBe("repo_out_of_scope");
}, 60_000);

test("publish rules refuse what legacy refuses", async () => {
  const r = await setup();
  const p = await pusher(r);
  const other = await r.x.tx((x) => createTask(x, { title: "other", assignee: { agent: p.agent }, by: r.x.owner, authority: "owner" }));
  await session(r, { id: "sbx_inst", task: p.task, agent: p.agent, repo: "local/instance", branch: `agent/${p.number}/x` });
  await session(r, { id: "sbx_ns", task: p.task, agent: p.agent, branch: "agent/9999/topic" });
  await session(r, { id: "sbx_main", task: p.task, agent: p.agent, branch: "main" });
  await session(r, { id: "sbx_other", task: other, agent: p.agent, branch: `agent/${p.number}/y` });
  await session(r, { id: "sbx_bad", task: p.task, agent: p.agent, branch: `agent/${p.number}/z`, untrusted: true });
  await p.push({ name: "a", session: "sbx_inst" }, { name: "b", session: "sbx_ns" }, { name: "c", session: "sbx_main" }, { name: "d", session: "sbx_other" }, { name: "e", session: "sbx_bad" });
  expect(["a", "b", "c", "d", "e"].map((n) => code(p.got.get(n)))).toEqual(["instance-repo", "branch-namespace", "outside-default-branch", "not_your_session", "untrusted_session"]);
  expect(await tip(r, "agent/9999/topic")).toBeNull();
  expect(await tip(r, "main")).toBe(r.base);
  expect(await pushed(r)).toHaveLength(0);
  // The ported table cases (legacy plan.test.ts), the push rows.
  const s = { agentsOrgs: ["acme-agents", "local"], productRepo: "acme/aidenhq", instanceRepo: "local/aidenhq-instance", requester: { platform: false }, namespace: "7" };
  const b = (branch: string, extra: object = {}, repo = s.productRepo) => ({ repo, branch, defaultBranch: "main", files: ["src/a.ts"], ...extra });
  const rules = (x: ReturnType<typeof b>, st = s) => publishParts(x, st).map((p) => [p.tier, p.rule]);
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
  const r = await setup({ codeHost: pulls });
  const p = await pusher(r);
  await session(r, { id: "sbx_pr", task: p.task, agent: p.agent, branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", session: "sbx_pr" });
  expect(p.got.get("p1")).toMatchObject({ kind: "refused", code: "ship-generation", why: expect.stringContaining("isn't installed") });
  await r.x.close();
  w = undefined;

  const bound = await setup({ codeHost: pulls, facts: { facts: async () => ({ adopted: true }) } });
  const q = await pusher(bound);
  const head = await session(bound, { id: "sbx_pr2", task: q.task, agent: q.agent, branch: `agent/${q.number}/topic` });
  await q.push({ name: "p1", session: "sbx_pr2" });
  expect(code(q.got.get("p1"))).toBe("ok");
  expect(await tip(bound, `agent/${q.number}/topic`)).toBe(head);
}, 60_000);

test("a filed fix pushes while Ship states no hold; fork, stopped and paused holds refuse", async () => {
  let hold: { kind: string; reason?: string } | undefined;
  let task = "";
  let expected = "";
  const r = await setup({
    facts: {
      facts: async (_repo, branch) => ({ ship: { number: 9, generation: 1, expected, head: expected, headRef: branch, branch, current: 1, task, filedOn: [task], ...(hold ? { hold } : {}) } }),
    },
  });
  const p = await pusher(r);
  task = p.task;
  expected = r.base;
  const land = async (name: string) => {
    const branch = `agent/${p.number}/${name}`;
    const sessionId = `sbx_${name}`;
    const head = await session(r, { id: sessionId, task: p.task, agent: p.agent, branch });
    await p.push({ name, session: sessionId });
    return { branch, head };
  };
  const pushed = await land("fix");
  expect(code(p.got.get("fix"))).toBe("ok");
  expect(await tip(r, pushed.branch)).toBe(pushed.head);
  for (const [name, next] of [
    ["fork", { kind: "fork", reason: "a fork's PR needs a new hand-off" }],
    ["stopped", { kind: "stopped" }],
    ["paused", { kind: "paused" }],
  ] as const) {
    hold = next;
    const refused = await land(name);
    expect(code(p.got.get(name))).toBe("ship-generation");
    expect(await tip(r, refused.branch)).toBeNull();
  }
}, 60_000);

test("a changed fact before sending pushes nothing", async () => {
  // The ship generation moves between prepare and execute.
  let n = 0;
  const head = "b".repeat(40);
  const r = await setup({ facts: { facts: async () => (++n === 1 ? { adopted: true } : { ship: { number: 3, generation: 1, expected: head, head, branch: "x", headRef: "x", current: 2 } }) } });
  const p = await pusher(r);
  await session(r, { id: "sbx_f", task: p.task, agent: p.agent, branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", session: "sbx_f" });
  expect(p.got.get("p1")).toMatchObject({ kind: "failed" });
  expect(await tip(r, `agent/${p.number}/topic`)).toBeNull();
  await r.x.close();
  w = undefined;

  // The remote tip moves between prepare and execute.
  let m = 0;
  let rig: Rig | undefined;
  const moved = await setup({
    facts: {
      facts: async () => {
        if (++m === 2 && rig) await git(rig.remotes, "--git-dir", join(rig.remotes, "demo.git"), "update-ref", `refs/heads/agent/${q.number}/topic`, rig.base);
        return {};
      },
    },
  });
  rig = moved;
  const q = await pusher(moved);
  await session(moved, { id: "sbx_t", task: q.task, agent: q.agent, branch: `agent/${q.number}/topic` });
  await q.push({ name: "p1", session: "sbx_t" });
  // The tip moved after the last check: the lease refuses it at the remote.
  expect(q.got.get("p1")).toMatchObject({ kind: "failed", error: expect.stringContaining("refused") });
  expect(await tip(moved, `agent/${q.number}/topic`)).toBe(moved.base);
}, 60_000);

test("no force: a branch moved by someone else is not overwritten", async () => {
  const r = await setup();
  const p = await pusher(r);
  const branch = `agent/${p.number}/topic`;
  // Someone else's commit is already on the remote branch; the session started from the base, so its push is not a fast-forward.
  await git(r.work, "checkout", "-q", "-B", "theirs", r.base);
  await Bun.write(join(r.work, "THEIRS"), "x\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "theirs");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `theirs:refs/heads/${branch}`);
  const theirs = await tip(r, branch);
  await session(r, { id: "sbx_nf", task: p.task, agent: p.agent, branch });
  await p.push({ name: "p1", session: "sbx_nf" });
  expect(p.got.get("p1")).toMatchObject({ kind: "refused", code: "branch_moved" });
  expect(await tip(r, branch)).toBe(theirs);
}, 60_000);

test("tier 1 pushes go to the reviewer", async () => {
  const r = await setup({ review: "reject" });
  const p = await pusher(r);
  const branch = `agent/${p.number}/ci`;
  await session(r, { id: "sbx_gh", task: p.task, agent: p.agent, branch, files: { ".github/workflows/ci.yml": "on: push\n" } });
  await session(r, { id: "sbx_plain", task: p.task, agent: p.agent, branch: `agent/${p.number}/plain` });
  await p.push({ name: "a", session: "sbx_gh" }, { name: "b", tool: "push_reviewed", session: "sbx_plain" }, { name: "c", tool: "push_reviewed", session: "sbx_gh" });
  expect(code(p.got.get("a"))).toBe("needs_review");
  expect(code(p.got.get("b"))).toBe("no_review_needed");
  expect(r.reviews).toEqual(["push_reviewed"]);
  expect(p.got.get("c")?.kind).toBe("refused");
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

// The refusal names which it is: the repo's setting says no, or the repo is in no Maintainer entry at all.
for (const [off, listed, refused] of [[false, false, "security_prs_off"], [true, false, "security_prs_off"], [false, undefined, "repo_not_maintained"]] as const)
test(`security work publishes only where security fixes open PRs${off ? ", also while the module that declared the rule is off" : ""}${listed === undefined ? ", and an unlisted repo is told apart" : ""}`, async () => {
  const r = await setup({ securityPrs: (repo) => (repo === "local/instance" ? true : listed), ...(off ? { holders: [] } : {}) });
  const sec = await r.x.agent("security-watch");
  // The rule as the security module declared it when it last loaded; off, no loaded module names it and its grant is retracted.
  if (off) await r.x.db.owner.pool.query("insert into core.publish_scopes (workspace_id, module, holder_tool) values ($1, 'security', 'security.finding_verdict')", [r.x.ws]);
  await r.x.tx((x) => grant(x, sec, "security", "finding_verdict"));
  if (off) await r.x.db.owner.pool.query("delete from core.grants where workspace_id = $1 and agent_id = $2", [r.x.ws, sec]);
  const p = await pusher(r);
  // A child of a task the security agent created: security work, whoever does it.
  const parent = await r.x.tx((x) => createTask(x, { title: "finding", assignee: { agent: p.agent }, by: { kind: "agent", agent: sec, attempt: AttemptId.parse("a-1") }, authority: "owner" }));
  await r.x.db.owner.tx((t) => t.query("update core.tasks set parent_id = $1 where id = $2", [parent, p.task]));
  await session(r, { id: "sbx_sec", task: p.task, agent: p.agent, branch: `agent/${p.number}/fix` });
  await p.push({ name: "p1", session: "sbx_sec" });
  expect(code(p.got.get("p1"))).toBe(refused);
  expect(p.got.get("p1")).toMatchObject({ why: expect.stringContaining(listed === undefined ? "not one of the Maintainer's repositories" : "\"Security fixes open PRs\" is off") });
  expect(await tip(r, `agent/${p.number}/fix`)).toBeNull();
}, 60_000);

test("a push is classified and reviewed against the default branch, with its diff", async () => {
  const r = await setup({ review: "reject" });
  const p = await pusher(r);
  // A topic branch on the remote already changes a workflow; the session starts there and adds an unrelated file.
  await git(r.work, "checkout", "-q", "-B", "topic", r.base);
  await Bun.write(join(r.work, ".github/workflows/ci.yml"), "on: push\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "topic ci");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), "topic:refs/heads/topic");
  const from = await git(r.work, "rev-parse", "HEAD");
  const branch = `agent/${p.number}/on-topic`;
  await session(r, { id: "sbx_inh", task: p.task, agent: p.agent, branch, from, files: { "NOTES": "x\n" } });
  await p.push({ name: "a", session: "sbx_inh" }, { name: "b", tool: "push_reviewed", session: "sbx_inh" });
  expect(code(p.got.get("a"))).toBe("needs_review");
  expect(r.reviews).toEqual(["push_reviewed"]);
  const seen = r.reviewed[0] as { reviewed: boolean; diff: string };
  expect(seen.reviewed).toBe(true);
  expect(seen.diff).toContain(".github/workflows/ci.yml");

  expect(await tip(r, branch)).toBeNull();
}, 60_000);

test("merging a large default branch into a small PR branch publishes: only the branch's own change counts", async () => {
  const r = await setup({ review: "approve" });
  const p = await pusher(r);
  const branch = `agent/${p.number}/merged`;
  // The PR branch changes a workflow (tier 1) and is on the remote; the default branch then gains a file far past the review's size.
  await git(r.work, "checkout", "-q", "-B", branch, r.base);
  await Bun.write(join(r.work, ".github/workflows/ci.yml"), "on: push\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "pr ci");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `${branch}:refs/heads/${branch}`);
  await git(r.work, "checkout", "-q", "-B", "main", r.base);
  await Bun.write(join(r.work, "BIG"), "x".repeat(400_000) + "\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "big main");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), "main:refs/heads/main");
  const from = await git(r.work, "rev-parse", branch);
  await session(r, { id: "sbx_merge", task: p.task, agent: p.agent, branch, from, merge: "main", files: { "NOTES": "x\n" } });
  await p.push({ name: "a", tool: "push_reviewed", session: "sbx_merge" });
  expect(code(p.got.get("a"))).not.toBe("too_large_to_review");
  expect(p.got.get("a")).toMatchObject({ kind: "ok" });
  const seen = r.reviewed[0] as { diff: string };
  expect(seen.diff).toContain(".github/workflows/ci.yml");
  expect(seen.diff).not.toContain("BIG");
  expect(await tip(r, branch)).not.toBeNull();
}, 60_000);

test("a repo taken out of scope is never pushed", async () => {
  const r = await setup();
  const p = await pusher(r);
  const branch = `agent/${p.number}/gone`;
  await session(r, { id: "sbx_out", task: p.task, agent: p.agent, branch });
  r.unlisted.add("local/demo");
  await p.push({ name: "p1", session: "sbx_out" });
  expect(code(p.got.get("p1"))).toBe("repo_out_of_scope");
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

test("a change to the branch's own tip is reviewed even when it matches the default branch", async () => {
  const r = await setup({ review: "reject" });
  const p = await pusher(r);
  const branch = `agent/${p.number}/ci`;
  // The remote branch already changes a workflow; the session puts it back as the default branch has it.
  await Bun.write(join(r.work, ".github/workflows/ci.yml"), "on: push\n");
  await git(r.work, "checkout", "-q", "-B", "main", r.base);
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "main ci");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), "main:refs/heads/main");
  const main = await git(r.work, "rev-parse", "HEAD");
  await git(r.work, "checkout", "-q", "-B", "ci", main);
  await Bun.write(join(r.work, ".github/workflows/ci.yml"), "on: [push, pull_request]\n");
  await git(r.work, "commit", "-q", "-am", "branch ci");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `ci:refs/heads/${branch}`);
  const from = await git(r.work, "rev-parse", "HEAD");
  await session(r, { id: "sbx_back", task: p.task, agent: p.agent, branch, from, files: { ".github/workflows/ci.yml": "on: push\n" } });
  await p.push({ name: "a", session: "sbx_back" });
  expect(code(p.got.get("a"))).toBe("needs_review");
  expect(await tip(r, branch)).toBe(from);
}, 60_000);

test("a reviewed push that merged a far-advanced default branch keeps its own changes", async () => {
  const r = await setup({ review: "approve" });
  const p = await pusher(r);
  const branch = `agent/${p.number}/merged`;
  // The branch's own tip has a .github file the default branch does not: deleting it is this push's change to review.
  await git(r.work, "checkout", "-q", "-B", "topic", r.base);
  await Bun.write(join(r.work, ".github/dependabot.yml"), "version: 2\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "branch dependabot");
  const remoteBefore = await git(r.work, "rev-parse", "HEAD");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `${remoteBefore}:refs/heads/${branch}`);
  // The default branch advances far past it, with more than a reviewed diff may carry.
  await git(r.work, "checkout", "-q", "-B", "main", r.base);
  for (let i = 0; i < 220; i++) await Bun.write(join(r.work, `docs/upstream-${i}.txt`), `${"x".repeat(1024)}\n`);
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "upstream");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), "main:refs/heads/main");
  // The session's head merges that default branch, deletes the branch-only file and adds a workflow, so the push needs review.
  await git(r.work, "checkout", "-q", "-B", "topic", remoteBefore);
  await git(r.work, "merge", "-q", "--no-ff", "main", "-m", "merge main");
  await git(r.work, "rm", "-q", ".github/dependabot.yml");
  await git(r.work, "commit", "-q", "-m", "drop dependabot");
  const merged = await git(r.work, "rev-parse", "HEAD");
  // The session's base is reachable from a remote ref, so the kernel can fetch it by sha.
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), "HEAD:refs/heads/merge-tmp");
  const head = await session(r, { id: "sbx_merged", task: p.task, agent: p.agent, branch, from: merged, files: { ".github/workflows/ci.yml": "on: push\n" } });
  await p.push({ name: "a", tool: "push_reviewed", session: "sbx_merged" });
  expect(code(p.got.get("a"))).toBe("ok");
  expect(await tip(r, branch)).toBe(head);
  const seen = r.reviewed[0] as { reviewed: boolean; diff: string };
  expect(seen.reviewed).toBe(true);
  expect(seen.diff).toContain("dependabot.yml");
  expect(seen.diff).toContain(".github/workflows/ci.yml");
  expect(seen.diff).not.toContain("upstream-0.txt");
}, 60_000);

test("a branch's own changes stay reviewed when the push merged the default branch", async () => {
  const r = await setup({ review: "approve" });
  const p = await pusher(r);
  const branch = `agent/${p.number}/tip-merged`;
  // The branch's own tip has a workflow the default branch does not, and a file it later loses.
  await git(r.work, "checkout", "-q", "-B", "topic", r.base);
  await Bun.write(join(r.work, ".github/workflows/ci.yml"), "on: workflow_dispatch\n");
  await Bun.write(join(r.work, ".github/dependabot.yml"), "version: 2\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "branch dependabot");
  const remoteBefore = await git(r.work, "rev-parse", "HEAD");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `${remoteBefore}:refs/heads/${branch}`);
  await git(r.work, "checkout", "-q", "-B", "main", r.base);
  await Bun.write(join(r.work, "UPSTREAM"), "x\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "upstream");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), "main:refs/heads/main");
  // Merging that default branch and deleting the branch-only file is the push's change to review.
  await git(r.work, "checkout", "-q", "-B", "topic", remoteBefore);
  await git(r.work, "merge", "-q", "--no-ff", "main", "-m", "merge main");
  await git(r.work, "rm", "-q", ".github/dependabot.yml");
  await git(r.work, "commit", "-q", "-m", "drop dependabot");
  const merged = await git(r.work, "rev-parse", "HEAD");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), "HEAD:refs/heads/merge-tmp");
  const head = await session(r, { id: "sbx_tip_merged", task: p.task, agent: p.agent, branch, from: merged, files: { VERSION: "v1\n" } });
  await p.push({ name: "a", tool: "push_reviewed", session: "sbx_tip_merged" });
  expect(code(p.got.get("a"))).toBe("ok");
  expect(await tip(r, branch)).toBe(head);
  const seen = r.reviewed[0] as { reviewed: boolean; diff: string };
  expect(seen.diff).toContain(".github/workflows/ci.yml");
  expect(seen.diff).toContain("dependabot.yml");
  expect(seen.diff).not.toContain("UPSTREAM");
}, 60_000);

test("a PR opened while the push waits in the queue stops it", async () => {
  // Prepare and execute see no PR; the last look inside the push queue sees one opened meanwhile.
  let n = 0;
  const r = await setup({ facts: { facts: async () => (++n >= 3 ? { ship: { number: 9, generation: 0, expected: "", branch: "x" } } : {}) } });
  const p = await pusher(r);
  const branch = `agent/${p.number}/late-pr`;
  await session(r, { id: "sbx_late", task: p.task, agent: p.agent, branch });
  await p.push({ name: "p1", session: "sbx_late" });
  expect(p.got.get("p1")).toMatchObject({ kind: "failed", error: expect.stringContaining("no longer allowed") });
  expect(n).toBe(3);
  expect(await tip(r, branch)).toBeNull();
}, 60_000);

test("a reviewed push with a binary file is refused, and an unreviewed one lands it", async () => {
  const r = await setup();
  const p = await pusher(r);
  await session(r, { id: "sbx_bin_ci", task: p.task, agent: p.agent, branch: `agent/${p.number}/bin-ci`, files: { ".github/workflows/ci.yml": "on: push\n", "logo.png": "\u0000\u0001png" } });
  const head = await session(r, { id: "sbx_bin", task: p.task, agent: p.agent, branch: `agent/${p.number}/bin`, files: { "logo.png": "\u0000\u0001png" } });
  await p.push({ name: "a", tool: "push_reviewed", session: "sbx_bin_ci" }, { name: "b", session: "sbx_bin" });
  expect(code(p.got.get("a"))).toBe("binary_in_review");
  expect(code(p.got.get("b"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/bin`)).toBe(head);
}, 60_000);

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
  const designManifest = "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: design\ntitle: Design\ndescription: Design module\nagents:\n  eng: { name: Eng, description: d }\nroutines:\n  eng-improve_note: { title: Improve Eng, agent: eng, description: d, schedules: [{ schedule: '0 9 * * 1' }] }\n";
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
  const kit = { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: kit\ntitle: Kit\ndescription: A proposed module.\n", "skills/hello/SKILL.md": "# hello\n", "src/client.ts": "const token = context.account.accessToken;\n" };
  const proposal = (o: object = {}) => ({ name: "kit", base, files: kit, plan: "Add kit.", ...o });
  await p.push(
    { name: "outside", tool: "propose_module", args: proposal({ files: { ...kit, "../../instance.yaml": "x" } }) },
    { name: "secret", tool: "propose_module", args: proposal({ files: { ...kit, "x.ts": `const k = "${"sk-or-" + "a".repeat(40)}";` } }) },
    { name: "bearer", tool: "propose_module", args: proposal({ files: { ...kit, "x.ts": `headers["Authorization"] = "Bearer ${"q".repeat(32)}";` } }) },
    { name: "hosted", tool: "propose_module", args: proposal({ files: { ...kit, "manifest.yaml": `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: kit\ntitle: K\ndescription: K.\nhosts: ["https://${"sk-or-" + "b".repeat(40)}@x.io"]\n` } }) },
    { name: "stale", tool: "propose_module", args: proposal({ base: "1".repeat(40) }) },
    { name: "misnamed", tool: "propose_module", args: proposal({ files: { ...kit, "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: other\ntitle: O\ndescription: O.\n" } }) },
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
  const exec = codePush({ store: r.x.core.store, git: gitCache(r.dir, r.codeHost), codeHost: r.codeHost, launcher: launcherClient({ url: r.launcherUrl, key: () => "k" }), facts: openPrFacts(r.codeHost), scope: { ...r.scope, ...r.publish } }).executor;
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
    "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: big\ntitle: Big\ndescription: Big.\n",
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
  const files = { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: kit\ntitle: Kit\ndescription: A proposed module.\n", "skills/hello/SKILL.md": "# hello\n" };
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
  await p.push({ name: "o", tool: "propose_module", args: { name: "github", base, files: { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: github\ntitle: G\ndescription: G.\n" }, plan: "x" } });
  expect(code(p.got.get("o"))).toBe("official_module");
}, 60_000);

