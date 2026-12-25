import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { catalogDigest, codeHostFor, localCodeHost, markUntrusted, type AgentRuns } from "../../src/sandbox/index.ts";
import { SandboxId, type TaskId } from "../../src/kinds/index.ts";
import { comment, createTask, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";

// An agent run on the owner's Claude plan (ADR 0024: Claude Code in its box on the plan login): its cost comes from what Claude
// Code reported, within the run's budget and past what its thread already billed, and a login Claude Code refused marks the
// connection needs_connect. The stub launcher answers every run's result with `results[id]`; each run is launched, waited on and
// collected as the Codex body does it.

let w: World | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const Launched = z.union([z.object({ id: SandboxId, deadline: z.string() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
const Exited = z.object({ exited: z.literal(true) });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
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
  let runs: AgentRuns | undefined;
  const ended = new Map<TaskId, unknown[]>();
  // Each task's run on the provider the owner chose, launched, waited on and collected; what each launch or collect answered is kept.
  const body = async (a: AttemptCtx) => {
    const r = runs;
    if (!r) throw new Error("no agent runs");
    const provider = x.core.view.get(x.ws, "model_provider") === "claude" ? ("claude" as const) : ("openrouter" as const);
    const ask = { prompt: "p", fullPrompt: "p", handbook: "# Eng\n", prefixRev: "test", model: provider === "claude" ? "sonnet" : "m", effort: "medium", skills: [], repos: [], notes: [], tools: [], catalog: { all: [], core: [] }, web: false, agentName: "Eng", provider };
    const keep = (v: unknown) => void ended.set(a.task, [...(ended.get(a.task) ?? []), v]);
    const launched = Launched.parse(await a.step("box:launch", () => r.launch(a, ask, "box")));
    if ("kind" in launched) return (keep(launched), {});
    await a.waitOn(launched.id, { kind: "sandbox", expiresAt: new Date(Date.parse(launched.deadline) + r.lateMs), schema: Exited });
    keep(await a.step("box:collect", () => r.collect(a, launched.id)));
    return {};
  };
  w = await world({
    parts: { code: codePart },
    loop: (l) => ((runs = l.runs), { body }),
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
  // One run on a fresh agent's task, its record once written. `untrusted` marks the task in the transaction that files it, so the
  // mark is there before any run can start.
  const launch = async (key: string, untrusted?: string) => {
    const a = await x.agent(key);
    const task = await x.tx(async (t) => {
      const id = await createTask(t, { title: "plan", body: "Do the work.", assignee: { agent: a }, by: x.owner, authority: "owner" });
      if (untrusted) await markUntrusted(t.tx, x.ws, id, untrusted);
      return id;
    });
    const row = await until("the run's row", async () => (await x.q("select id, task_id, provider, spec, envelope::text as envelope from core.sandboxes where task_id = $1", [task]))[0], 10_000).catch(() => undefined);
    return row ?? { task_id: task };
  };
  return { x, results, provider, launch, refuse, ended };
}

const failed = (harnessError: string, costUsd: number) => ({
  exit: "harness_failed", base: "", head: null, dirty: false, commits: 0, diffstat: { files: 0, added: 0, removed: 0 }, final: harnessError, evidence: [], checkpoint: 0, harnessSession: null, steered: [], why: harnessError, harnessError, costUsd,
});
const done = (costUsd: number) => ({ exit: "done", base: "", head: null, dirty: false, commits: 0, diffstat: { files: 0, added: 0, removed: 0 }, final: "ok", evidence: [], checkpoint: 0, harnessSession: "s1", steered: [], costUsd, resumed: true });

test("a plan run's reported cost is billed, and a login Claude Code refused needs a reconnect", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  expect(row).toMatchObject({ provider: "claude", spec: { harness: "claude", plan: { budgetUsd: 20 } } });
  results.set(row.id, failed("Failed to authenticate. API Error: 401 OAuth token has been revoked. Please run /login", 0.42));
  await until("the run to exit", async () => (await x.q("select state from core.sandboxes where id = $1", [row.id]))[0]?.state !== "launching" || undefined, 30_000);
  await until("the claude connection to need a reconnect", async () => (await x.q("select status from core.connections where workspace_id = $1 and name = 'claude'", [x.ws]))[0]?.status === "needs_connect" || undefined, 10_000);
  const spent = await x.q("select status, cost_usd::float8 as cost, model from core.spend where parent_id = $1", [row.envelope]);
  expect(spent).toEqual([{ status: "settled", cost: 0.42, model: "sonnet" }]);
  expect((await x.q("select run_state->'paused' as paused from core.sandboxes where id = $1", [row.id]))[0]?.paused).toMatchObject({ kind: "auth" });
});

test("a plan run that failed for another reason leaves the login alone", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  // Text from the run itself (a route named /login in a repo) is no refused login: only the harness's own error is read.
  results.set(row.id, { ...failed("You've hit your session limit", 0), why: "setup failed: GET /login returned 500" });
  await until("the run to exit", async () => (await x.q("select state from core.sandboxes where id = $1", [row.id]))[0]?.state !== "launching" || undefined, 30_000);
  expect((await x.q("select status from core.connections where workspace_id = $1 and name = 'claude'", [x.ws]))[0]?.status).toBe("connected");
});

test("a thread's next run bills only what its resumed conversation added, within the run's budget", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  // The first run's harness registered the run's (empty) tool catalog, and the run ends having reported $1.00 for the thread.
  await x.q("update core.sandboxes set spec = spec || jsonb_build_object('toolCatalog', $2::jsonb) where id = $1", [row.id, JSON.stringify(catalogDigest([]))]);
  results.set(row.id, done(1));
  await until("the first run collected", async () => (await x.q("select state from core.sandboxes where id = $1", [row.id]))[0]?.state === "collected" || undefined, 30_000);
  await x.settled(row.task_id);
  expect((await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [row.envelope])).map((s) => s.cost)).toEqual([1]);
  await x.tx((t) => comment(t, row.task_id, { body: "go on", by: x.owner }));
  const next = await until("the next run's row", async () => (await x.q("select id, spec, envelope::text as envelope from core.sandboxes where task_id = $1 and id <> $2", [row.task_id, row.id]))[0], 30_000);
  expect(next.spec).toMatchObject({ fresh: false, plan: { billedUsd: 1 } });
  // Claude Code reports the resumed conversation's running total: $1.60, of which $0.60 is new.
  results.set(next.id, done(1.6));
  await until("the next run billed", async () => (await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [next.envelope]))[0], 30_000);
  expect((await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [next.envelope])).map((s) => Math.round(s.cost * 100) / 100)).toEqual([0.6]);
});

test("a box can't bill a plan run past its budget", async () => {
  const { x, results, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  results.set(row.id, failed("You've hit your session limit", 900));
  await until("the run billed", async () => (await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [row.envelope]))[0], 30_000);
  expect((await x.q("select cost_usd::float8 as cost from core.spend where parent_id = $1", [row.envelope])).map((s) => s.cost)).toEqual([20]);
  // The kernel reads the plan's limit as the pause the run waits out.
  expect((await x.q("select run_state->'paused' as paused from core.sandboxes where id = $1", [row.id]))[0]?.paused).toMatchObject({ kind: "quota", message: "You've hit your session limit" });
});

test("a task holding code from outside its repositories never gets a box with the plan login", async () => {
  const { x, provider, launch, ended } = await setup();
  await provider("claude");
  const row = await launch("eng", "a fork's head");
  await until("the launch answered", async () => ended.get(row.task_id)?.[0], 30_000);
  expect(ended.get(row.task_id)?.[0]).toMatchObject({ kind: "refused", code: "untrusted_plan" });
  expect(await x.q("select 1 from core.sandboxes where task_id = $1", [row.task_id])).toEqual([]);
});

test("a plan run the launcher refuses for want of a sign-in says so, and the connection needs a reconnect", async () => {
  const { x, provider, launch, refuse } = await setup();
  await provider("claude");
  refuse.set("claude_signed_out");
  const row = await launch("eng");
  // The run's task collects it right after it exits, so an ended row is `exited` or already `collected`: both carry the result.
  await until("the run to end", async () => (await x.q("select 1 from core.sandboxes where id = $1 and state in ('exited', 'collected')", [row.id]))[0], 10_000);
  expect((await x.q("select result from core.sandboxes where id = $1", [row.id]))[0]?.result).toMatchObject({ exit: "lost", why: "claude_signed_out" });
  await until("the claude connection to need a reconnect", async () => (await x.q("select status from core.connections where workspace_id = $1 and name = 'claude'", [x.ws]))[0]?.status === "needs_connect" || undefined, 10_000);
});

test("a plan run whose task is marked untrusted before its box starts never gets the login", async () => {
  const { x, provider, launch } = await setup();
  await provider("claude");
  const row = await launch("eng");
  await x.tx((t) => markUntrusted(t.tx, x.ws, row.task_id, "a later run's fork head"));
  // The launcher stub never starts a box, so the reconciler ends it: on the mark's stop or on the untrusted check before the login's
  // handover. Its task collects it right after, so an ended row is `exited` or already `collected`. A pass can find the lock held by
  // startup retention and do nothing, so this waits for the state, bounded below the test's own timeout.
  await x.core.sandbox?.pass();
  await until("the run to end", async () => (await x.q("select 1 from core.sandboxes where id = $1 and state in ('exited', 'collected')", [row.id]))[0], 10_000);
  // The reconciler runs beside the mark, so the box ends one of two ways, both without the login: the mark stops it at once, or
  // the reconciler reads the mark at the box's start and ends it as untrusted (as it does for a relaunch).
  const end = (await x.q("select result, stop_reason from core.sandboxes where id = $1", [row.id]))[0];
  expect(end.stop_reason).toBe("stopped");
  expect(end.result.exit === "stopped" || (end.result.exit === "lost" && end.result.why === "untrusted")).toBe(true);
});
