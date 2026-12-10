import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { TaskId } from "../../src/kinds/index.ts";
import { codeHostFor, launcherClient, localCodeHost, markUntrusted, sandboxRetention, type CodeResult } from "../../src/sandbox/index.ts";
import { comment, grant, resumeWait, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";

// The launch step's refusals and provenance, on real Postgres and real git with no computer behind it: a stub launcher
// records every call, so a refusal can be shown to have reached nothing. The sessions themselves run in
// test/sandbox/code-session.test.ts, on the real launcher.

let w: World | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const sh = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out.trim();
};

// `local/demo` with two commits on main, and a third commit only under refs/pull/1/head (a fork's PR head).
async function repos(dir: string) {
  const work = mkdtempSync(join(tmpdir(), "p6c-work-"));
  cleanup.push(() => rmSync(work, { recursive: true, force: true }));
  await sh(work, "git", "init", "-q", "-b", "main");
  await Bun.write(join(work, "VERSION"), "v0\n");
  await sh(work, "git", "add", "-A");
  await sh(work, "git", "commit", "-q", "-m", "c0");
  await Bun.write(join(work, "VERSION"), "v1\n");
  await sh(work, "git", "commit", "-q", "-am", "c1");
  const main = await sh(work, "git", "rev-parse", "HEAD");
  await sh(work, "git", "checkout", "-q", "-b", "fork");
  await Bun.write(join(work, "VERSION"), "fork\n");
  await sh(work, "git", "commit", "-q", "-am", "fork");
  const fork = await sh(work, "git", "rev-parse", "HEAD");
  await sh(work, "git", "checkout", "-q", "main");
  const bare = join(dir, "demo.git");
  await sh(tmpdir(), "git", "clone", "-q", "--bare", work, bare);
  await sh(bare, "git", "update-ref", "refs/pull/1/head", fork);
  await sh(bare, "git", "branch", "-D", "fork");
  // A repo the code host reaches that is outside the sessions' scope.
  await sh(tmpdir(), "git", "clone", "-q", "--bare", work, join(dir, "secret.git"));
  return { main, fork };
}

// A stub launcher: it records every call and has no runs.
function stubLauncher() {
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      calls.push(`${req.method} ${u.pathname}${u.search}`);
      if (u.pathname === "/runs") return Response.json([]);
      // A run that never started has no result.
      if (u.pathname.endsWith("/result")) return Response.json({ result: null, checkpoint: null });
      // Contexts and stops are taken; a run never starts (the launcher is busy).
      return req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, calls };
}

async function setup(o: { limits?: { dayUsd: number; monthUsd: number; taskUsd?: number } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "p6c-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shas = await repos(join(dir, "local"));
  const launcher = stubLauncher();
  w = await world({
    parts: { code: codePart },
    ...(o.limits ? { limits: o.limits } : {}),
    sandbox: {
      launcher: { url: launcher.url, key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" },
      codeHost: codeHostFor({ local: localCodeHost(join(dir, "local")) }),
      dataDir: dir,
      scope: { listed: (repo) => repo.startsWith("local/") && repo !== "local/secret", agentsOrgs: () => [] },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => "aidenhq-computer:test",
      backstopMs: 60_000,
    },
  });
  return { shas, launcher, world: w };
}

type Got = CodeResult | { kind: "refused"; code: string; why: string };
// A body that calls code_session once per listed call and records what each returned; a launched session waits on its
// box, which never comes, so its result is read from the row instead.
function caller(x: World, agent: string, calls: { name: string; args: unknown }[]) {
  const got: Got[] = [];
  x.bodies.set(agent, async (a: AttemptCtx) => {
    const code = x.core.sandbox?.code;
    if (!code) throw new Error("no sandbox wired");
    for (const c of calls) got.push(await code.run(a, c.name, c.args));
    return {};
  });
  return got;
}

const rows = (x: World, task: TaskId) => x.q("select id, state, untrusted, spec from core.sandboxes where task_id = $1 order by created_at", [task]);
const spend = async (x: World) => (await x.q("select count(*)::int as n from core.spend"))[0].n;

test("refused repo writes nothing", async () => {
  const { world: x, launcher } = await setup();
  const a = await x.agent("eng");
  await x.tx((t) => grant(t, a, "code", "code_session"));
  const got = caller(x, a, [
    { name: "s1", args: { repo: "local/nope", branch: "agent/t/x", prompt: "p" } },
    { name: "s2", args: { repo: "acme/app", branch: "agent/t/x", prompt: "p" } },
    { name: "s3", args: { repo: "local/demo", branch: "agent/t/x", prompt: "p", also: ["local/nope"] } },
    // Reached, but outside the scope: refused at launch as the primary repo and as an `also` repo.
    { name: "s4", args: { repo: "local/secret", branch: "agent/t/x", prompt: "p" } },
    { name: "s5", args: { repo: "local/demo", branch: "agent/t/x", prompt: "p", also: ["local/secret"] } },
  ]);
  const task = await x.task(a);
  await x.settled(task);
  expect(got.map((g) => ("kind" in g ? g.code : g.status))).toEqual(Array(5).fill("repo_not_reachable"));
  expect(await rows(x, task)).toEqual([]);
  expect(await spend(x)).toBe(0);
  expect(launcher.calls.filter((c) => c.startsWith("PUT"))).toEqual([]);
});

test("a refusal after the hold strands nothing", async () => {
  const { world: x, shas } = await setup({ limits: { dayUsd: 100, monthUsd: 1000, taskUsd: 0 } });
  const a = await x.agent("eng");
  const got = caller(x, a, [
    // Not granted: refused before anything is held.
    { name: "s0", args: { repo: "local/demo", branch: "agent/t/x", prompt: "p" } },
  ]);
  const t0 = await x.task(a);
  await x.settled(t0);
  expect(got.map((g) => ("kind" in g ? g.code : g.status))).toEqual(["not_granted"]);

  await x.tx((t) => grant(t, a, "code", "code_session"));
  const more = caller(x, a, [
    // The default branch of a repo outside the agents org.
    { name: "s1", args: { repo: "local/demo", branch: "main", prompt: "p" } },
    // A fork's head, but the task has no cap left for even a cent (an envelope holds what is left): nothing is held, and the task is not marked either.
    { name: "s2", args: { repo: "local/demo", branch: "agent/t/x", base: shas.fork, prompt: "p" } },
  ]);
  const task = await x.task(a);
  await x.settled(task);
  expect(more.map((g) => ("kind" in g ? g.code : g.status))).toEqual(["default_branch", "task_limit"]);
  expect(await rows(x, task)).toEqual([]);
  expect(await spend(x)).toBe(0);
  expect(await x.q("select 1 from core.code_untrusted")).toEqual([]);
});

test("a refusal after the hold strands nothing, within the task cap", async () => {
  // A cap the envelope fits under: a hold taken before the launch is refused would stay reserved.
  const { world: x } = await setup();
  const a = await x.agent("eng");
  await x.tx((t) => grant(t, a, "code", "code_session"));
  const got = caller(x, a, [{ name: "s1", args: { repo: "local/demo", branch: "main", prompt: "p" } }]);
  const task = await x.task(a);
  await x.settled(task);
  expect(got.map((g) => ("kind" in g ? g.code : g.status))).toEqual(["default_branch"]);
  expect(await rows(x, task)).toEqual([]);
  expect(await spend(x)).toBe(0);
});

test("continue is authorized before anything is copied", async () => {
  const { world: x, launcher } = await setup();
  const a = await x.agent("eng");
  const b = await x.agent("other");
  for (const g of [a, b]) await x.tx((t) => grant(t, g, "code", "code_session"));
  // The first run does nothing, to leave a settled task; the scripted body replaces it between settled runs.
  x.bodies.set(a, async () => ({}));
  x.bodies.set(b, async () => ({}));
  const own = await x.task(a, { title: "own" });
  const theirs = await x.task(b, { title: "theirs" });
  await x.settled(own);
  await x.settled(theirs);
  // A collected session per mismatch: another task's, another agent's on this task, and another repo's on this task.
  const spec = (repo: string) => ({
    sandbox: "x", repo, branch: "agent/t/x", base: "a".repeat(40), also: [], prompt: "p", preamble: "", agent: "A", harness: "codex", model: "m", effort: "high",
    models: ["m"], skills: [], computer: {}, computerFrom: "a".repeat(40), declared: [], deadlineAt: new Date().toISOString(), kernelUrl: "http://k.invalid",
  });
  const insert = (id: string, task: TaskId, agent: string, repo: string) =>
    x.db.owner.tx(async (t) => {
      const item = `wi-${id}`;
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'done')", [x.ws, item, agent, task]);
      await t.query(
        `insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, result) values ($1, $2, 'session', $3, $4, $5, 'collected', $6, '{"exit":"stopped","checkpoint":1}')`,
        [x.ws, id, item, agent, task, JSON.stringify(spec(repo))],
      );
    });
  await insert("sbx_theirs", theirs, b, "local/demo");
  await insert("sbx_agent", own, b, "local/demo");
  await insert("sbx_repo", own, a, "local/other");
  const got = caller(x, a, [
    { name: "c1", args: { repo: "local/demo", branch: "agent/t/x", prompt: "p", continue: "sbx_theirs" } },
    { name: "c2", args: { repo: "local/demo", branch: "agent/t/x", prompt: "p", continue: "sbx_agent" } },
    { name: "c3", args: { repo: "local/demo", branch: "agent/t/x", prompt: "p", continue: "sbx_repo" } },
    { name: "c4", args: { repo: "local/demo", branch: "agent/t/x", prompt: "p", continue: "sbx_missing" } },
  ]);
  await x.tx((t) => comment(t, own, { body: "go", by: x.owner }));
  await x.settled(own, 2);
  expect(got.map((g) => ("kind" in g ? g.code : g.status))).toEqual(["not_your_session", "not_your_session", "not_your_session", "not_your_session"]);
  expect((await x.q("select id from core.sandboxes where task_id = $1 order by id", [own])).map((r) => r.id)).toEqual(["sbx_agent", "sbx_repo"]);
  expect(launcher.calls.filter((c) => c.startsWith("PUT"))).toEqual([]);
});

test("a continuation stopped before it started still continues the chain", async () => {
  const { world: x } = await setup();
  const a = await x.agent("eng");
  await x.tx((t) => grant(t, a, "code", "code_session"));
  // The first run does nothing, to leave a settled task; the scripted body replaces it between settled runs.
  x.bodies.set(a, async () => ({}));
  const task = await x.task(a, { title: "chain" });
  await x.settled(task);
  const spec = (id: string, resumeFrom?: { sandbox: string; checkpoint: number }) => ({
    sandbox: id, repo: "local/demo", branch: "agent/t/chain", base: "a".repeat(40), also: [], prompt: "p", preamble: "", agent: "A", harness: "claude", model: "m", effort: "high",
    models: ["m"], skills: [], computer: {}, computerFrom: "a".repeat(40), declared: [], deadlineAt: new Date().toISOString(), kernelUrl: "http://k.invalid", ...(resumeFrom ? { resumeFrom } : {}),
  });
  const insert = (id: string, result: object, s: object) =>
    x.db.owner.tx(async (t) => {
      const item = `wi-${id}`;
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'done')", [x.ws, item, a, task]);
      await t.query(`insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, result) values ($1, $2, 'session', $3, $4, $5, 'collected', $6, $7)`, [x.ws, id, item, a, task, JSON.stringify(s), JSON.stringify(result)]);
    });
  // A saved checkpoint 3; S continued A and was stopped while queued, saving nothing; E saved nothing and resumed nothing.
  await insert("sbx_a", { exit: "done", checkpoint: 3 }, spec("sbx_a"));
  await insert("sbx_s", { exit: "stopped", checkpoint: null }, spec("sbx_s", { sandbox: "sbx_a", checkpoint: 3 }));
  await insert("sbx_e", { exit: "stopped", checkpoint: null }, spec("sbx_e"));
  // P saved checkpoint 2, but its folder was purged when its task closed earlier.
  await insert("sbx_p", { exit: "done", checkpoint: 2 }, spec("sbx_p"));
  await x.q("update core.sandboxes set purged_at = now() where id = 'sbx_p'");
  const got = caller(x, a, [
    { name: "c1", args: { repo: "local/demo", branch: "agent/t/chain", prompt: "p", continue: "sbx_s" } },
    { name: "c2", args: { repo: "local/demo", branch: "agent/t/chain", prompt: "p", continue: "sbx_e" } },
    { name: "c3", args: { repo: "local/demo", branch: "agent/t/chain", prompt: "p", continue: "sbx_p" } },
  ]);
  await x.tx((t) => comment(t, task, { body: "go", by: x.owner }));
  await until("the continuation", async () => (await x.q("select 1 from core.sandboxes where task_id = $1 and state = 'launching'", [task])).length === 1 || undefined);
  const [row] = await x.q("select spec from core.sandboxes where task_id = $1 and state = 'launching'", [task]);
  expect(row.spec.resumeFrom).toEqual({ sandbox: "sbx_a", checkpoint: 3 });
  // The chain stays on the harness that wrote the saved state (the default is another one).
  expect(row.spec.harness).toBe("claude");
  await exitByHand(x, task);
  await x.settled(task, 2);
  expect(got.map((g) => ("kind" in g ? g.code : "ran"))).toEqual(["ran", "nothing_to_continue", "nothing_to_continue"]);
});

// The box never comes: a test ends a launched session by hand, as the reconciler's exit transaction would.
async function exitByHand(x: World, task: TaskId) {
  const [row] = await x.q("select id, wait from core.sandboxes where task_id = $1 and state = 'launching' order by created_at limit 1", [task]);
  await x.tx(async (t) => {
    await t.tx.query(`update core.sandboxes set state = 'exited', result = '{"exit":"stopped","checkpoint":null}', ended_at = now() where id = $1`, [row.id]);
    await resumeWait(t, row.wait, { exited: true });
  });
}

test("fork provenance is task-wide", async () => {
  const { world: x, shas } = await setup();
  const a = await x.agent("eng");
  await x.tx((t) => grant(t, a, "code", "code_session"));
  // A session at the fork's head marks the task; a later fresh session on the task (no continue) is untrusted too.
  const got = caller(x, a, [
    { name: "fork", args: { repo: "local/demo", branch: "agent/t/fork", base: shas.fork, prompt: "p" } },
    { name: "fresh", args: { repo: "local/demo", branch: "agent/t/fresh", prompt: "p" } },
  ]);
  const task = await x.task(a);
  await until("the fork session", async () => (await rows(x, task)).length === 1 || undefined);
  expect((await rows(x, task))[0]).toMatchObject({ untrusted: true });
  expect(await x.q("select why from core.code_untrusted where task_id = $1", [task])).toHaveLength(1);
  await exitByHand(x, task);
  await until("the fresh session", async () => (await rows(x, task)).length === 2 || undefined);
  expect(got[0]).toMatchObject({ status: "stopped", commits: 0 });
  const fresh = (await rows(x, task))[1];
  expect(fresh).toMatchObject({ untrusted: true });
  expect(z.object({ base: z.string() }).parse(fresh?.spec).base).toBe(shas.main);

  // Marked before its first session (3b's Ship filing a task on a fork's PR): the same.
  const b = await x.agent("eng2");
  await x.tx((t) => grant(t, b, "code", "code_session"));
  caller(x, b, [{ name: "s", args: { repo: "local/demo", branch: "agent/t/y", prompt: "p" } }]);
  x.bodies.set(b, async () => ({}));
  const marked = await x.task(b);
  await x.settled(marked);
  await x.tx((t) => markUntrusted(t.tx, t.ws, marked, "filed on a fork's PR"));
  caller(x, b, [{ name: "s", args: { repo: "local/demo", branch: "agent/t/y", prompt: "p" } }]);
  await x.tx((t) => comment(t, marked, { body: "go", by: x.owner }));
  await until("the marked task's session", async () => (await rows(x, marked)).length === 1 || undefined);
  expect((await rows(x, marked))[0]).toMatchObject({ untrusted: true });
});

test("retention purges terminal sessions only", async () => {
  const { world: x, launcher } = await setup();
  const a = await x.agent("eng");
  const done = await x.task(a, { title: "done" });
  const open = await x.task(a, { title: "open" });
  await x.settled(done);
  await x.settled(open);
  const old = new Date(Date.now() - 63 * 86_400_000);
  const insert = (id: string, task: TaskId, item: string, state: string) =>
    x.db.owner.tx(async (t) => {
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state, ended_at) values ($1, $2, $3, $4, 0, 1, $2, $5, $6)", [x.ws, item, a, task, state, state === "open" ? null : old]);
      await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, gen) values ($1, $2, 'session', $3, $4, $5, 'collected', '{}', $6, 2)", [x.ws, id, item, a, task, old]);
    });
  await insert("sbx_done", done, "wi-done", "done");
  await insert("sbx_open", open, "wi-open", "open");
  launcher.calls.length = 0;
  await sandboxRetention(x.core.store, launcherClient({ url: launcher.url, key: () => "launcher-key" }), new Date());
  expect((await x.q("select id from core.sandboxes order by id")).map((r) => r.id)).toEqual(["sbx_open"]);
  expect(launcher.calls.filter((c) => c.includes("purge"))).toEqual(["DELETE /runs/sbx_done?gen=2&purge=1"]);
});
