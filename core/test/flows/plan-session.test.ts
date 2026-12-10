import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeHostFor, localCodeHost, markUntrusted } from "../../src/sandbox/index.ts";
import type { TaskId } from "../../src/kinds/index.ts";
import { comment, grant, resumeWait, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";

// A session on the owner's Claude plan (the install's model provider is Claude, as legacy engine-claude chose it): its record and
// spec say so, its cost comes from what Claude Code reported, and a login Claude Code refused marks the connection needs_connect.
// Codex on OpenRouter stays the default. The stub launcher answers every session's result with `results[id]`.

let w: World | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const sh = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if ((await p.exited) !== 0) throw new Error(`${cmd.join(" ")}: ${await new Response(p.stderr).text()}`);
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work");
  await sh(dir, "git", "init", "-q", "-b", "main", work);
  await Bun.write(join(work, "VERSION"), "v0\n");
  await sh(work, "git", "add", "-A");
  await sh(work, "git", "commit", "-q", "-m", "c0");
  await sh(dir, "git", "clone", "-q", "--bare", work, join(dir, "local", "demo.git"));
  const results = new Map<string, unknown>();
  // A launcher refusal for every put, when set (its code, as the launcher's Problem body names it).
  const refuse = { code: "", set(c: string) { this.code = c; } };
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/runs") return Response.json([]);
      const m = /^\/runs\/([^/]+)\/result$/.exec(u.pathname);
      if (m) return Response.json({ result: results.get(m[1] ?? "") ?? null, checkpoint: null });
      if (req.method === "PUT" && refuse.code && !u.pathname.endsWith("/context")) return Response.json({ error: "refused", message: `${refuse.code}: Claude isn't signed in on this server` }, { status: 400 });
      return req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  w = await world({
    parts: { code: codePart },
    sandbox: {
      launcher: { url: `http://127.0.0.1:${server.port}`, key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" },
      codeHost: codeHostFor({ local: localCodeHost(join(dir, "local")) }),
      dataDir: dir,
      scope: { listed: (repo) => repo.startsWith("local/"), agentsOrgs: () => [] },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => "aidenhq-computer:test",
      backstopMs: 200,
    },
  });
  const x = w;
  // The owner signed in to Claude an hour ago: the provider can be chosen, and a later refusal is about this login.
  await x.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'models', 'official', 'd', 'loaded') on conflict do nothing", [x.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status, account, connected_at) values ($1, 'claude', 'models', '{\"kind\":\"http\"}', 'connected', 'me@x.test', now() - interval '1 hour')", [x.ws]);
  });
  const provider = async (value: string) => {
    const base = Number((await x.core.settings.read(x.ws, [{ kind: "setting", key: "model_provider" }]))[0]?.rev ?? 0);
    const r = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "model_provider" }, value, base }], "board");
    if ("kind" in r) throw new Error(r.why);
    await until("the view to read the provider", async () => x.core.view.get(x.ws, "model_provider") === value || undefined);
  };
  // One session per task, on a fresh agent; resolves once its row is written.
  const launch = async (key: string, before?: (task: TaskId) => Promise<unknown>) => {
    const a = await x.agent(key);
    await x.tx((t) => grant(t, a, "code", "code_session"));
    x.bodies.set(a, async (c: AttemptCtx) => {
      await before?.(c.task);
      await x.core.sandbox?.code?.run(c, "s", { repo: "local/demo", branch: `agent/t/${key}`, prompt: "p" });
      return {};
    });
    const task = await x.task(a);
    return until("the session's row", async () => (await x.q("select id, provider, spec, envelope::text as envelope from core.sandboxes where task_id = $1", [task]))[0]);
  };
  return { x, results, provider, launch, refuse };
}

const failed = (harnessError: string, costUsd: number) => ({
  exit: "harness_failed", base: "", head: null, dirty: false, commits: 0, diffstat: { files: 0, added: 0, removed: 0 }, final: harnessError, evidence: [], checkpoint: 0, harnessSession: null, steered: [], why: harnessError, harnessError, costUsd,
});

test("Codex on OpenRouter stays the default; Claude as the provider puts sessions on the plan", async () => {
  const { provider, launch } = await setup();
  const or = await launch("eng1");
  expect(or.provider).toBe("openrouter");
  expect(or.spec).toMatchObject({ harness: "codex" });
  expect(or.spec.plan).toBeUndefined();
  await provider("claude");
  const plan = await launch("eng2");
  expect(plan.provider).toBe("claude");
  expect(plan.spec).toMatchObject({ harness: "claude", model: "sonnet", effort: "medium", models: ["sonnet"], plan: { budgetUsd: 5 } });
});

test("a plan session's reported cost is billed, and a login Claude Code refused needs a reconnect", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  results.set(row.id, failed("Failed to authenticate. API Error: 401 OAuth token has been revoked. Please run /login", 0.42));
  await until("the session to exit", async () => (await x.q("select state from core.sandboxes where id = $1", [row.id]))[0]?.state !== "launching" || undefined, 30_000);
  await until("the claude connection to need a reconnect", async () => (await x.q("select status from core.connections where workspace_id = $1 and name = 'claude'", [x.ws]))[0]?.status === "needs_connect" || undefined, 10_000);
  const spent = await x.q("select status, cost_usd::float8 as cost, model from core.spend where parent_id = $1", [row.envelope]);
  expect(spent).toEqual([{ status: "settled", cost: 0.42, model: "sonnet" }]);
});

test("a plan session that failed for another reason leaves the login alone", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  // Text from the run itself (a route named /login in the repo) is no refused login: only the harness's own error is read.
  results.set(row.id, { ...failed("You've hit your session limit", 0), why: "setup failed: GET /login returned 500" });
  await until("the session to exit", async () => (await x.q("select state from core.sandboxes where id = $1", [row.id]))[0]?.state !== "launching" || undefined, 30_000);
  expect((await x.q("select status from core.connections where workspace_id = $1 and name = 'claude'", [x.ws]))[0]?.status).toBe("connected");
});

test("a plan session isn't continued once the owner turns the plan off", async () => {
  const { x, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  const [r] = await x.q("select agent_id, task_id, wait from core.sandboxes where id = $1", [row.id]);
  // The box ends having saved checkpoint 2, and the launching attempt collects it.
  await x.tx(async (t) => {
    await t.tx.query(`update core.sandboxes set state = 'exited', result = '{"exit":"stopped","checkpoint":2}', ended_at = now() where id = $1`, [row.id]);
    await resumeWait(t, r.wait, { exited: true });
  });
  await until("the first session collected", async () => (await x.q("select state from core.sandboxes where id = $1", [row.id]))[0]?.state === "collected" || undefined);
  await x.settled(r.task_id);
  await provider("openrouter");
  const got: unknown[] = [];
  x.bodies.set(r.agent_id, async (c: AttemptCtx) => {
    got.push(await x.core.sandbox?.code?.run(c, "again", { repo: "local/demo", branch: "agent/t/eng", prompt: "p", continue: row.id }));
    return {};
  });
  await x.tx((t) => comment(t, r.task_id, { body: "go on", by: x.owner }));
  await until("the continuation's answer", async () => got[0]);
  expect(got[0]).toMatchObject({ kind: "refused", code: "provider_changed" });
  expect(await x.q("select 1 from core.sandboxes where task_id = $1", [r.task_id])).toHaveLength(1);
});

test("a continuation bills only what its resumed conversation added, within the session's budget", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  const [r] = await x.q("select agent_id, task_id, wait from core.sandboxes where id = $1", [row.id]);
  // The first box ends having reported $1.00 and saved checkpoint 2.
  results.set(row.id, { ...failed("You've hit your session limit", 1), exit: "stopped", checkpoint: 2 });
  await until("the first session collected", async () => (await x.q("select state from core.sandboxes where id = $1", [row.id]))[0]?.state === "collected" || undefined, 30_000);
  await x.settled(r.task_id);
  expect((await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [row.envelope])).map((s) => s.cost)).toEqual([1]);
  x.bodies.set(r.agent_id, async (c: AttemptCtx) => {
    await x.core.sandbox?.code?.run(c, "again", { repo: "local/demo", branch: "agent/t/eng", prompt: "p", continue: row.id });
    return {};
  });
  await x.tx((t) => comment(t, r.task_id, { body: "go on", by: x.owner }));
  const next = await until("the continuation's row", async () => (await x.q("select id, spec, envelope::text as envelope from core.sandboxes where task_id = $1 and id <> $2", [r.task_id, row.id]))[0]);
  expect(next.spec.resumeFrom).toEqual({ sandbox: row.id, checkpoint: 2 });
  // Claude Code reports the resumed conversation's running total: $1.60, of which $0.60 is new.
  results.set(next.id, { ...failed("You've hit your session limit", 1.6), exit: "stopped", checkpoint: 3 });
  await until("the continuation billed", async () => (await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [next.envelope]))[0]);
  expect((await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [next.envelope])).map((s) => Math.round(s.cost * 100) / 100)).toEqual([0.6]);
});

test("a box can't bill a plan session past its budget", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  results.set(row.id, failed("You've hit your session limit", 900));
  await until("the session billed", async () => (await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [row.envelope]))[0]);
  expect((await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [row.envelope])).map((s) => s.cost)).toEqual([5]);
});

test("a task holding code from outside the repository never gets the plan login", async () => {
  const { x, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng", (task) => x.tx((t) => markUntrusted(t.tx, x.ws, task, "a fork's head")));
  expect(row.provider).toBe("openrouter");
  expect(row.spec.plan).toBeUndefined();
});

test("a plan session the launcher refuses for want of a sign-in says so, and the connection needs a reconnect", async () => {
  const { x, provider, launch, refuse } = await setup();
  await provider("claude");
  refuse.set("claude_signed_out");
  const row = await launch("eng");
  // The box's task collects it right after it exits, so an ended row is `exited` or already `collected`: both carry the result.
  await until("the session to end", async () => (await x.q("select 1 from core.sandboxes where id = $1 and state in ('exited', 'collected')", [row.id]))[0], 10_000);
  expect((await x.q("select result from core.sandboxes where id = $1", [row.id]))[0]?.result).toMatchObject({ exit: "lost", why: "claude_signed_out" });
  await until("the claude connection to need a reconnect", async () => (await x.q("select status from core.connections where workspace_id = $1 and name = 'claude'", [x.ws]))[0]?.status === "needs_connect" || undefined, 10_000);
});

test("a plan session whose task is marked untrusted before its box starts never gets the login", async () => {
  const { x, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  const [r] = await x.q("select task_id from core.sandboxes where id = $1", [row.id]);
  await x.tx((t) => markUntrusted(t.tx, x.ws, r.task_id, "a later session's fork head"));
  // The launcher stub never starts a box, so the reconciler ends it: on the mark's stop or on the untrusted check before the login's
  // handover. Its task collects it right after, so an ended row is `exited` or already `collected`. A pass can find the lock held by
  // startup retention and do nothing, so this waits for the state, bounded below the test's own timeout.
  await x.core.sandbox?.pass();
  await until("the session to end", async () => (await x.q("select 1 from core.sandboxes where id = $1 and state in ('exited', 'collected')", [row.id]))[0], 10_000);
  // The reconciler runs beside the mark, so the box ends one of two ways, both without the login: the mark stops it at once, or
  // the reconciler reads the mark at the box's start and ends it as untrusted (as it does for a relaunch).
  const ended = (await x.q("select result, stop_reason from core.sandboxes where id = $1", [row.id]))[0];
  expect(ended.stop_reason).toBe("stopped");
  expect(ended.result.exit === "stopped" || (ended.result.exit === "lost" && ended.result.why === "untrusted")).toBe(true);
});
