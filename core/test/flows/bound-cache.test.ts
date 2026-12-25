import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { LaunchSpec, RunView } from "../../launcher/protocol.ts";
import { CHECK_CACHE_VOLUME, launchInputs, PKG_CACHE, PKG_CACHE_VOLUME, runArgs } from "../../launcher/kinds.ts";
import { codePart } from "../../src/code/index.ts";
import { SandboxId, TaskId, type AgentId } from "../../src/kinds/index.ts";
import { recordPolicy } from "../../src/policy/index.ts";
import { codeHostFor, localCodeHost, type AgentRuns } from "../../src/sandbox/index.ts";
import { createTask, type AttemptCtx } from "../../src/work/index.ts";
import { world } from "../fixture.ts";
import { until } from "../until.ts";

// A run answering an outsider (a bound policy) keeps its package cache on its own workspace volume, so nothing it installs is
// read by a later owner-context run from the launcher's shared cache. The owner's own runs still share one cache.

let w: Awaited<ReturnType<typeof world>> | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

test("a check gets its own module's cache volume only when its recipe opts in, never another module's", () => {
  const ctx = { state: "/tmp/state", runtime: "runc", network: "n", boxUrl: "http://box", user: "1000:1000", now: 0 };
  const check = (cache?: string) => LaunchSpec.parse({ kind: "check", image: "aidenhq-computer:test", command: ["true"], timeoutMs: 60_000, readOnly: true, ...(cache ? { cache } : {}) });
  expect(launchInputs("chk_plain", 1, check(), ctx).volumes).toEqual([]);
  const a = launchInputs("chk_a", 1, check("a"), ctx);
  const b = launchInputs("chk_b", 1, check("b"), ctx);
  expect(a.volumes).toEqual([{ name: "aidenhq-check-cache-a", target: "/aidenhq-cache", readOnly: false }]);
  expect(b.volumes).toEqual([{ name: "aidenhq-check-cache-b", target: "/aidenhq-cache", readOnly: false }]);
  // As docker runs them: each mounts its own volume, and neither the old shared one.
  const argsA = runArgs("chk_a", 1, check("a"), ctx).join(" ");
  const argsB = runArgs("chk_b", 1, check("b"), ctx).join(" ");
  expect(argsA).toContain("aidenhq-check-cache-a");
  expect(argsA).not.toContain("aidenhq-check-cache-b");
  expect(argsB).toContain("aidenhq-check-cache-b");
  expect(`${argsA} ${argsB}`).not.toMatch(new RegExp(`${CHECK_CACHE_VOLUME}(?!-)`));
});

const Launched = z.union([z.object({ id: SandboxId, deadline: z.string() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
const Exited = z.object({ exited: z.literal(true) });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "bound-cache-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const results = new Map<string, unknown>();
  const puts: { id: string; gen: number; spec: LaunchSpec }[] = [];
  // What the launcher reports for `/runs`: a container already running from before a kernel restart, in the replacement test.
  const views = new Map<string, z.infer<typeof RunView>>();
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const m = /^\/runs\/([^/]+)\/result$/.exec(u.pathname);
      if (m) return Response.json({ result: results.get(m[1] ?? "") ?? null, checkpoint: null });
      if (u.pathname === "/runs") return Response.json([...views.values()]);
      if (req.method === "PUT" && u.pathname.endsWith("/context")) return Response.json({ ok: true });
      if (req.method === "PUT" && /^\/runs\/[^/]+$/.test(u.pathname)) {
        const body = z.object({ gen: z.number(), spec: LaunchSpec }).parse(await req.json());
        puts.push({ id: decodeURIComponent(u.pathname.slice("/runs/".length)), ...body });
        // Busy: the row stays launching, so every pass offers its spec again and the test reads it once.
        return new Response("{}", { status: 503 });
      }
      return req.method === "DELETE" ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  let runs: AgentRuns | undefined;
  const body = async (a: AttemptCtx) => {
    const r = runs;
    if (!r) throw new Error("no agent runs");
    const ask = { prompt: "p", fullPrompt: "p", handbook: "# Eng\n", prefixRev: "test", model: "m", effort: "medium", skills: [], repos: [], notes: [], tools: [], catalog: { all: [], core: [] }, web: false, agentName: "Eng", provider: "openrouter" as const };
    const launched = Launched.parse(await a.step("box:launch", () => r.launch(a, ask, "box")));
    if ("kind" in launched) return {};
    await a.waitOn(launched.id, { kind: "sandbox", expiresAt: new Date(Date.parse(launched.deadline) + r.lateMs), schema: Exited });
    await a.step("box:collect", () => r.collect(a, launched.id));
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
  const boundAgent = await x.agent("bound");
  const ownerAgent = await x.agent("owner");
  // A bound task carries the outsider's policy on its first input, exactly as a module's offer files it.
  const policy = (conversation: string) =>
    x.tx((t) =>
      recordPolicy(t.tx, t.ws, {
        kind: "service",
        provenance: "claim",
        principal: { subject: { issuer: "slack:T1", id: "U-asker" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null },
        agent: boundAgent,
        offer: { name: "scheduling", version: 1 },
        uses: [],
        gate: "none",
        context: "conversation",
        conversation,
        budget: { sender: `slack:T1:${conversation}`, conversation },
      }),
    );
  const boundTask = (policyId: string): Promise<TaskId> =>
    x.tx((t) => createTask(t, { title: "A request", body: "Answer it.", assignee: { agent: boundAgent }, by: { kind: "system" }, authority: "external", provenance: { policy: policyId, ask: null } }));
  return { x, dir, results, puts, views, policy, boundTask, ownerAgent };
}

test("a bound run gets its own package cache, and an owner run keeps the shared one", async () => {
  const { x, dir, results, puts, policy, boundTask, ownerAgent } = await setup();
  const boundRun = await boundTask((await policy("cache|1")).id);
  const ownerRun = await x.task(ownerAgent);
  const row = (task: TaskId) => until("a run's row", async () => (await x.q("select id, gen, volume from core.sandboxes where task_id = $1", [task]))[0], 30_000);
  const boundRow = await row(boundRun);
  const ownerRow = await row(ownerRun);
  const put = (id: string) => until("the run's launch spec", async () => puts.find((p) => p.id === id), 30_000);
  const boundPut = await put(boundRow.id);
  const ownerPut = await put(ownerRow.id);

  expect(boundPut.spec).toMatchObject({ kind: "session", ownCache: true, volume: boundRow.volume });
  expect(ownerPut.spec.kind === "session" && ownerPut.spec.ownCache).toBeFalsy();

  const ctx = { state: dir, runtime: "runc", network: "n", boxUrl: "http://box", user: "1000:1000", now: 0 };
  const bound = launchInputs(boundPut.id, boundPut.gen, boundPut.spec, ctx);
  expect(bound.volumes.some((v) => v.name === PKG_CACHE_VOLUME)).toBe(false);
  expect(bound.env.BUN_INSTALL_CACHE_DIR).toBeUndefined();
  expect(bound.env.npm_config_cache).toBeUndefined();
  expect(runArgs(boundPut.id, boundPut.gen, boundPut.spec, ctx).some((arg) => arg.includes(PKG_CACHE_VOLUME) || arg.startsWith("BUN_INSTALL_CACHE_DIR") || arg.startsWith("npm_config_cache"))).toBe(false);

  const owner = launchInputs(ownerPut.id, ownerPut.gen, ownerPut.spec, ctx);
  expect(owner.volumes).toContainEqual({ name: PKG_CACHE_VOLUME, target: PKG_CACHE, readOnly: false });
  expect(owner.env).toMatchObject({ BUN_INSTALL_CACHE_DIR: `${PKG_CACHE}/bun`, npm_config_cache: `${PKG_CACHE}/npm` });

  // End both runs so the world closes with no work left waiting on its box.
  const done = { exit: "done", final: "ok", harnessSession: null, steered: [] };
  results.set(boundRow.id, done);
  results.set(ownerRow.id, done);
  await x.settled(boundRun);
  await x.settled(ownerRun);
}, 60_000);

test("a bound run still running from before the upgrade is replaced with its own cache", async () => {
  const { x, results, puts, views, policy, boundTask } = await setup();
  const run = await boundTask((await policy("restart|1")).id);
  const row = await until("a run's row", async () => (await x.q("select id, gen, volume from core.sandboxes where task_id = $1", [run]))[0], 30_000);
  await until("the first launch", async () => puts.find((p) => p.id === row.id && p.gen === 1), 30_000);
  // The container the old release launched is still running after the kernel came back, at the row's own generation.
  views.set(row.id, { id: row.id, gen: 1, state: "running", exitCode: null, oom: false, hasResult: false, startedAt: new Date(Date.now() - 3_600_000).toISOString(), finishedAt: null });
  await x.q("update core.sandboxes set state = 'running', queued_at = now() - interval '1 hour' where id = $1", [row.id]);
  // The kernel replaces it at once: generation 2 is launched with its own cache, on the same volume.
  const replaced = await until("the replacement launch", async () => puts.find((p) => p.id === row.id && p.gen === 2), 30_000);
  expect(replaced.spec).toMatchObject({ kind: "session", ownCache: true, volume: row.volume });
  // A relaunch resets `queued_at`, so this kernel does not replace it again.
  const after = await until("the replacement row", async () => {
    const r = (await x.q("select gen, queued_at from core.sandboxes where id = $1", [row.id]))[0];
    return r?.gen === 2 ? r : undefined;
  }, 30_000);
  expect(new Date(after.queued_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
  expect(puts.some((p) => p.id === row.id && p.gen === 3)).toBe(false);
  // End the replacement, so the body's wait releases.
  results.set(row.id, { exit: "done", final: "ok", harnessSession: null, steered: [] });
  views.set(row.id, { ...(views.get(row.id) ?? {}), gen: 2, state: "exited", hasResult: true, finishedAt: new Date().toISOString() } as z.infer<typeof RunView>);
  await x.settled(run);
}, 60_000);
