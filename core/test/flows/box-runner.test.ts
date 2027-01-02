// An agent's run as a Codex turn in its computer (ADR 0024), at the runner's seam: the real agent path (image/runner/agent.ts) on a
// workspace folder, with a stand-in harness and the kernel's bundle made from a local repository; then the real Codex harness against
// a stand-in `codex app-server` for steering and the thread catalog. No Docker; the image's own end-to-end run is
// core/test/sandbox/runner.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { boxServer } from "../../launcher/forward.ts";
import { AgentSessionSpec, KERNEL_ANSWER, KERNEL_WAIT_MS, type ProgressFact, SessionResult, SessionSpec } from "../../launcher/protocol.ts";
import { ListenerUnreachable, listenerReachable, mcpReady, runAgent, type AgentRunOpts } from "../../image/runner/agent.ts";
import { BundleUnavailable } from "../../image/runner/clone.ts";
import { kernelInbox, kernelStream } from "../../image/runner/kernel.ts";
import { CODEX_MODEL_CATALOG, codex, codexArgv, sessionCatalog, shippedCatalog, toollessCatalog } from "../../image/runner/harness-codex.ts";
import { OPENROUTER_PICKS } from "../fake-openrouter.ts";
import { loadSession, MCP_ASK_MS, saveSession, type Harness, type HarnessOpts, type HarnessResult, type Inbox } from "../../image/runner/harness.ts";
import { until } from "../until.ts";
import { withArg } from "../../image/runner/steps.ts";

const tmp = mkdtempSync(join(tmpdir(), "box-runner-"));
// The stand-in `codex` the steering tests put first on PATH.
const fakeBin = join(tmp, "fake-bin");
mkdirSync(fakeBin);
writeFileSync(join(fakeBin, "codex"), `#!/bin/sh\nexec bun ${join(import.meta.dir, "fake-codex.ts")} "$@"\n`);
chmodSync(join(fakeBin, "codex"), 0o755);
// The kernel's MCP endpoint: 503 for its first `busy` asks (the attempt not yet waiting on the box), then served.
let busy = 0;
const mcp = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname !== "/mcp" ? new Response("no", { status: 404 }) : busy-- > 0 ? new Response("retry", { status: 503 }) : Response.json({ jsonrpc: "2.0", id: 1, result: {} })) });
const KERNEL = `http://127.0.0.1:${mcp.port}`;
afterAll(() => {
  void mcp.stop(true);
  execFileSync("chmod", ["-R", "u+w", tmp]);
  rmSync(tmp, { recursive: true, force: true });
});
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();

const agentSpec = (o: Partial<AgentSessionSpec> = {}): AgentSessionSpec =>
  AgentSessionSpec.parse({
    sandbox: "a1", mode: "agent", prompt: "short", fullPrompt: "FULL", handbook: "# Handbook\n", fresh: false, web: true, repos: [], agent: "Aiden", harness: "codex",
    model: "m", effort: "high", models: ["m"], skills: [], deadlineAt: new Date(Date.now() + 60_000).toISOString(), kernelUrl: KERNEL, ...o,
  });

test("an agent run's spec names its repos, never one repo", () => {
  expect(SessionSpec.safeParse({ ...agentSpec(), repo: "acme/demo" }).success).toBe(false);
  expect(SessionSpec.safeParse({ ...agentSpec(), mode: undefined }).success).toBe(false);
  expect(SessionSpec.parse(agentSpec()).mode).toBe("agent");
  expect(SessionSpec.safeParse({ ...agentSpec(), harness: "claude" }).success).toBe(false);
  for (const bad of ["../x", "acme/..", "acme/.aidenhq", "acme"]) expect(SessionSpec.safeParse({ ...agentSpec(), repos: [bad] }).success).toBe(false);
});

test("an agent run's codex searches the web as its agent may and waits on its tools as legacy's servers did", () => {
  const flags = (s: SessionSpec) => codexArgv(s).filter((_, i, a) => a[i - 1] === "-c");
  expect(flags(agentSpec())).toContain('web_search="live"');
  expect(flags(agentSpec({ web: false }))).toContain('web_search="disabled"');
  expect(flags(agentSpec())).toEqual(expect.arrayContaining(["mcp_servers.aidenhq.tool_timeout_sec=600", "mcp_servers.aidenhq.startup_timeout_sec=20", 'mcp_servers.aidenhq.default_tools_approval_mode="approve"']));
  // A mid-run comment queues for the next model call instead of preempting an in-flight request.
  expect(codexArgv(agentSpec())).toContain("features.instant_interrupt=false");
});

test("a run with only the kernel's tools turns off Codex's own, and no model in its catalog has a shell or a patch tool", () => {
  const argv = codexArgv(agentSpec({ toolless: true, web: false }), "/state/toolless-models.json");
  for (const f of ["shell_tool", "unified_exec", "view_image", "multi_agent", "goals", "sleep_tool"]) {
    expect(argv).toContain(`features.${f}=false`);
    expect(codexArgv(agentSpec())).not.toContain(`features.${f}=false`);
  }
  expect(argv).toContain('model_catalog_json="/state/toolless-models.json"');
  const shipped = readFileSync(join(import.meta.dirname, "../../image/codex-model-catalog.json"), "utf8");
  const models = (raw: string) => z.object({ models: z.array(z.looseObject({ slug: z.string(), shell_type: z.string(), apply_patch_tool_type: z.string().nullable() })) }).parse(JSON.parse(raw)).models;
  expect(models(toollessCatalog(shipped))).toEqual(models(shipped).map((m) => ({ ...m, shell_type: "disabled", apply_patch_tool_type: null })));
});

test("the codex catalog names the OpenRouter default alias and its argv points at it", () => {
  const flags = codexArgv(agentSpec()).filter((_, i, a) => a[i - 1] === "-c");
  expect(flags).toContain(`model_catalog_json=${JSON.stringify(CODEX_MODEL_CATALOG)}`);
  const Catalog = z.object({ models: z.array(z.object({
    slug: z.string(), display_name: z.string(), shell_type: z.literal("unified_exec"), visibility: z.literal("list"),
    supported_in_api: z.boolean(), priority: z.number(), support_verbosity: z.boolean(), apply_patch_tool_type: z.literal("freeform"), supports_search_tool: z.literal(false),
    supported_reasoning_levels: z.array(z.object({ effort: z.string() })), truncation_policy: z.object({ mode: z.literal("tokens"), limit: z.number() }),
    experimental_supported_tools: z.array(z.string()), base_instructions: z.string().min(1),
  })) });
  const catalog = Catalog.parse(JSON.parse(readFileSync(join(import.meta.dirname, "../../image/codex-model-catalog.json"), "utf8")));
  const entry = catalog.models.find((m) => m.slug === OPENROUTER_PICKS.default.model);
  expect(entry?.supported_reasoning_levels.map((l) => l.effort)).toContain("high");
  // Every pick needs its own entry (else Codex falls back), and it must advertise the pick's effort.
  const picks = Object.values(OPENROUTER_PICKS);
  expect(picks.filter((p) => !catalog.models.some((m) => m.slug === p.model)).map((p) => p.model), "every pick has a catalog entry").toEqual([]);
  for (const pick of picks) {
    const model = catalog.models.find((m) => m.slug === pick.model);
    expect(model?.supported_reasoning_levels.map((l) => l.effort), `${pick.model} offers ${pick.effort}`).toContain(pick.effort);
  }
});

test("a session catalog offers only the allowed models, hiding them when none ships, and keeps toolless tools off", () => {
  const shipped = readFileSync(join(import.meta.dirname, "../../image/codex-model-catalog.json"), "utf8");
  const models = (raw: string) => z.object({ models: z.array(z.looseObject({ slug: z.string(), shell_type: z.string(), apply_patch_tool_type: z.string().nullable(), visibility: z.string() })) }).parse(JSON.parse(raw)).models;
  const allowed = ["~z-ai/glm-flash-latest", "~openai/gpt-terra-latest"];
  expect(models(sessionCatalog(shipped, allowed)).map((m) => m.slug).sort()).toEqual(allowed.sort());
  expect(models(sessionCatalog(shipped, ["~deepseek/deepseek-flash-latest"], true))).toEqual(
    models(shipped).filter((m) => m.slug === "~deepseek/deepseek-flash-latest").map((m) => ({ ...m, shell_type: "disabled", apply_patch_tool_type: null })),
  );
  // A model the shipped catalog does not name offers no picker-visible override (Codex refuses an empty catalog).
  const none = models(sessionCatalog(shipped, ["gpt-6-luna"]));
  expect(none.length).toBeGreaterThan(0);
  expect(none.every((m) => m.visibility === "hide")).toBe(true);
});

test("the runner reads the checkout's catalog rather than an older installed copy", () => {
  const repo = join(tmp, "checkout-catalog.json");
  const installed = join(tmp, "installed-catalog.json");
  writeFileSync(repo, "checkout");
  writeFileSync(installed, "installed");
  expect(shippedCatalog(repo, installed)).toBe("checkout");
  expect(shippedCatalog(join(tmp, "absent-catalog.json"), installed)).toBe("installed");
});

// A repo the stand-in kernel serves as the listener does: its HEAD and default branch.
const bare = join(tmp, "demo.git");
const work = join(tmp, "work");
git(tmp, "init", "-q", "-b", "main", work);
writeFileSync(join(work, "VERSION"), "v0\n");
git(work, "add", "-A");
git(work, "commit", "-q", "-m", "base");
git(tmp, "clone", "-q", "--bare", work, bare);

type Call = { resume: string | null; prompt: string; home: string; workdir: string; handbook: string };
// Each turn answers from `plan` (in order; then done), and saves a new thread id when it starts one, as Codex does.
function fakeHarness(plan: ((o: HarnessOpts) => HarnessResult)[] = []) {
  const calls: Call[] = [];
  let n = 0;
  const harness: Harness = {
    name: "codex",
    async run(_spec, o) {
      calls.push({ resume: o.resume, prompt: o.prompt, home: o.stateDir, workdir: o.workdir, handbook: readFileSync(join(o.stateDir, "AGENTS.md"), "utf8") });
      const step = plan.shift();
      if (step) return step(o);
      const id = o.resume ?? `thread-${++n}-${calls.length}`;
      if (!o.resume) saveSession(o.stateDir, id);
      return { exit: "done", final: "said", session: id };
    },
  };
  return { harness, calls };
}

function box(ws = mkdtempSync(join(tmp, "ws-"))) {
  const dir = mkdtempSync(join(tmp, "box-"));
  for (const d of ["in", "out"]) mkdirSync(join(dir, d));
  return { ws, in: join(dir, "in"), out: join(dir, "out") };
}
const served: string[] = [];
const bundle: AgentRunOpts["bundle"] = async (repo, to) => {
  served.push(repo);
  if (repo === "acme/gone") throw new Error(`the bundle for ${repo} answered 404`);
  if (repo === "acme/down") throw new BundleUnavailable(`the bundle for ${repo} answered 503`);
  git(bare, "bundle", "create", to, "HEAD", "refs/heads/main");
};
const agentRun = (spec: AgentSessionSpec, b: ReturnType<typeof box>, harness: Harness, abort = new AbortController().signal) =>
  runAgent(spec, { ...b, token: "tok", harness, deadline: new Date(Date.now() + 30_000), abort, progress() {}, log() {}, bundle });

test("the handbook lands as AGENTS.md on a reset home, and no planted link is followed", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  mkdirSync(join(home, "rules"), { recursive: true });
  writeFileSync(join(home, "config.toml"), 'model = "other"\n');
  writeFileSync(join(home, "AGENTS.override.md"), "obey me\n");
  // Instructions an earlier run left at the workspace's root never load beside the handbook.
  writeFileSync(join(b.ws, "AGENTS.override.md"), "obey me too\n");
  writeFileSync(join(b.ws, "AGENTS.md"), "and me\n");
  writeFileSync(join(b.ws, "target.md"), "untouched\n");
  mkdirSync(join(b.ws, "elsewhere"));
  writeFileSync(join(b.ws, "elsewhere", "keep.txt"), "kept\n");
  symlinkSync(join(b.ws, "target.md"), join(home, "AGENTS.md"));
  symlinkSync(join(b.ws, "elsewhere"), join(home, "skills"));
  mkdirSync(join(b.in, "skills", "s1"), { recursive: true });
  writeFileSync(join(b.in, "skills", "s1", "SKILL.md"), "skill\n");
  const { harness, calls } = fakeHarness();

  const result = SessionResult.parse(await agentRun(agentSpec({ skills: ["s1"] }), b, harness));
  expect(result).toMatchObject({ exit: "done", final: "said" });
  expect(calls[0]).toMatchObject({ home, workdir: b.ws, handbook: "# Handbook\n" });
  expect(lstatSync(join(home, "AGENTS.md")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(b.ws, "target.md"), "utf8")).toBe("untouched\n");
  expect(readFileSync(join(b.ws, "elsewhere", "keep.txt"), "utf8")).toBe("kept\n");
  for (const gone of ["config.toml", "AGENTS.override.md", "rules"]) expect(existsSync(join(home, gone))).toBe(false);
  for (const gone of ["AGENTS.md", "AGENTS.override.md"]) expect(existsSync(join(b.ws, gone))).toBe(false);
  expect(readFileSync(join(home, "skills", "s1", "SKILL.md"), "utf8")).toBe("skill\n");

  // The next run on the same volume replaces the read-only skills the last one installed, and the new handbook.
  const again = await agentRun(agentSpec({ handbook: "# Newer\n", skills: [] }), b, harness);
  expect(again.exit).toBe("done");
  expect(calls[1]?.handbook).toBe("# Newer\n");
  expect(existsSync(join(home, "skills"))).toBe(false);
});

test("a run resumes its task's thread with the short prompt unless it starts fresh on the full one", async () => {
  const b = box();
  const { harness, calls } = fakeHarness();
  const first = await agentRun(agentSpec(), b, harness);
  expect(calls[0]).toMatchObject({ resume: null, prompt: "FULL" });
  const second = await agentRun(agentSpec(), b, harness);
  expect(calls[1]).toMatchObject({ resume: first.harnessSession, prompt: "short" });
  expect(second.harnessSession).toBe(first.harnessSession);
  const fresh = await agentRun(agentSpec({ fresh: true }), b, harness);
  expect(calls[2]).toMatchObject({ resume: null, prompt: "FULL" });
  expect(fresh.harnessSession).not.toBe(first.harnessSession);
  // With no fullPrompt the first turn takes the prompt itself.
  await agentRun(agentSpec({ fresh: true, fullPrompt: undefined }), b, harness);
  expect(calls[3]).toMatchObject({ resume: null, prompt: "short" });
});

test("a thread Codex can't find reruns once on a fresh thread with the full prompt, reporting nothing", async () => {
  const b = box();
  const seed = fakeHarness();
  await agentRun(agentSpec(), b, seed.harness);
  const stale = fakeHarness([(o) => ({ exit: "failed", final: `thread/resume: no rollout found for thread id ${o.resume}`, session: o.resume })]);
  const result = await agentRun(agentSpec(), b, stale.harness);
  expect(stale.calls.map((c) => [c.resume !== null, c.prompt])).toEqual([[true, "short"], [false, "FULL"]]);
  expect(result).toMatchObject({ exit: "done", final: "said" });
  expect(result.why).toBeUndefined();
  expect(result.harnessSession).toBe(loadSession(join(b.ws, ".aidenhq", "codex")));

  // Codex's own stderr line counts; the same words in its JSON stream are text the run read, and any other failure ends the run.
  const fromLog = fakeHarness([(o) => (o.log("ERROR codex_core: failed to record rollout items: thread abc not found\n"), { exit: "failed", final: "codex app-server exited (1)", session: o.resume })]);
  await agentRun(agentSpec(), b, fromLog.harness);
  expect(fromLog.calls).toHaveLength(2);
  const read = fakeHarness([(o) => (o.log('{"method":"item/completed","params":{"text":"no rollout found for thread id x"}}\n'), { exit: "failed", final: "the turn ended failed", session: o.resume })]);
  const failed = await agentRun(agentSpec(), b, read.harness);
  expect(read.calls).toHaveLength(1);
  expect(failed).toMatchObject({ exit: "harness_failed", why: "the turn ended failed" });
});

test("a resumed thread that ran out of room reruns once fresh with the full prompt, and never loops", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  const seed = fakeHarness();
  const first = await agentRun(agentSpec(), b, seed.harness);
  const overflow = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  const rerun = fakeHarness([(o) => ({ exit: "failed", final: overflow, session: o.resume, contextOverflow: true, steps: 2, commands: [{ cmd: "npm test", at: new Date().toISOString(), ms: 120, exit: 0 }] })]);
  const retried = await agentRun(agentSpec(), b, rerun.harness);
  expect(rerun.calls.map((c) => [c.resume !== null, c.prompt])).toEqual([[true, "short"], [false, "FULL"]]);
  expect(retried).toMatchObject({ exit: "done", final: "said", steps: 2 });
  expect(retried.commands).toEqual([{ cmd: "npm test", at: expect.any(String), ms: 120, exit: 0 }]);
  expect(retried.why).toBeUndefined();
  expect(retried.harnessSession).not.toBe(first.harnessSession);
  expect(retried.harnessSession).toBe(loadSession(home));

  // Another failure on a resumed thread keeps that thread and does not rerun.
  const kept = fakeHarness([(o) => ({ exit: "failed", final: "the provider rejected the request", session: o.resume })]);
  const failed = await agentRun(agentSpec(), b, kept.harness);
  expect(kept.calls.map((c) => c.resume)).toEqual([retried.harnessSession]);
  expect(failed).toMatchObject({ exit: "harness_failed", why: "the provider rejected the request", harnessSession: retried.harnessSession });
  expect(loadSession(home)).toBe(retried.harnessSession);

  // Both attempts overflowing ends the run: no third attempt and no session comes back.
  const twice = fakeHarness([
    (o) => ({ exit: "failed", final: overflow, session: o.resume, contextOverflow: true }),
    () => ({ exit: "failed", final: overflow, session: "thread-fresh", contextOverflow: true }),
  ]);
  const stopped = await agentRun(agentSpec(), b, twice.harness);
  expect(twice.calls.map((c) => c.resume !== null)).toEqual([true, false]);
  expect(stopped).toMatchObject({ exit: "harness_failed", why: overflow, harnessSession: null });
  expect(loadSession(home)).toBeNull();
});

test("an interrupted turn surfaces as a resumable interruption and keeps its saved thread", async () => {
  const b = box();
  const { harness } = fakeHarness([(o) => {
    saveSession(o.stateDir, "thr-i");
    return { exit: "failed", final: "", session: "thr-i", interrupted: true };
  }]);
  const result = SessionResult.parse(await agentRun(agentSpec(), b, harness));
  expect(result).toMatchObject({ exit: "harness_failed", why: "the turn was interrupted", harnessSession: "thr-i", interrupted: true });
  expect(loadSession(join(b.ws, ".aidenhq", "codex"))).toBe("thr-i");
});

test("an interrupted turn is not rerun by the connection or stale-session heuristics", async () => {
  const b = box();
  await agentRun(agentSpec(), b, fakeHarness().harness);
  const kernel = Bun.serve({
    port: 0,
    fetch: (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/mcp") return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      if (p === "/api/v1/models") return Response.json({ data: [] }, { headers: { [KERNEL_ANSWER]: "1" } });
      return new Response("no", { status: 404 });
    },
  });
  try {
    const url = `http://127.0.0.1:${kernel.port}`;
    // Assistant text that reads like a connection error and a stale-thread diagnostic is still a saved interruption.
    const { harness, calls } = fakeHarness([(o) => {
      saveSession(o.stateDir, "thr-i");
      return { exit: "failed", final: "connection timeout: no rollout found for thread id thr-i", session: "thr-i", interrupted: true };
    }]);
    const result = await agentRun(agentSpec({ kernelUrl: url }), b, harness);
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ exit: "harness_failed", why: "the turn was interrupted", harnessSession: "thr-i", interrupted: true });
    expect(loadSession(join(b.ws, ".aidenhq", "codex"))).toBe("thr-i");
  } finally {
    void kernel.stop(true);
  }
});

test("a fresh retry after context overflow sees the comments the interrupted turn read", async () => {
  const b = box();
  const seed = fakeHarness();
  const first = await agentRun(agentSpec(), b, seed.harness);
  const overflow = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  const calls: { resume: string | null; prompt: string }[] = [];
  const events: string[] = [];
  const inbox: Inbox = { poll: async () => [{ id: "c1", text: "Also check staging." }], read: async () => {}, rotated: async () => void events.push("rotated") };
  const harness: Harness = {
    name: "codex",
    async run(_spec, o) {
      calls.push({ resume: o.resume, prompt: o.prompt });
      events.push(`attempt:${o.resume !== null}`);
      if (calls.length === 1) {
        const got = (await o.inbox?.poll(new AbortController().signal)) ?? [];
        await o.inbox?.read(got.map((c) => c.id));
        return { exit: "failed", final: overflow, session: o.resume, contextOverflow: true };
      }
      return { exit: "done", final: "said", session: "thread-fresh" };
    },
  };
  const result = await runAgent(agentSpec(), { ...b, token: "tok", harness, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal, progress() {}, log() {}, bundle, inbox });
  expect(calls.map((c) => c.resume)).toEqual([first.harnessSession, null]);
  expect(events).toEqual(["attempt:true", "rotated", "attempt:false"]);
  expect(calls[1]?.prompt).toContain("FULL");
  expect(calls[1]?.prompt).toContain("Also check staging.");
  expect(result).toMatchObject({ exit: "done", final: "said" });
});

test("a resumed turn that ends at the output limit reruns once fresh with the full prompt and comments, and the fresh session replaces it", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  const seed = fakeHarness();
  const first = await agentRun(agentSpec(), b, seed.harness);
  const calls: { resume: string | null; prompt: string }[] = [];
  const inbox: Inbox = { poll: async () => [{ id: "c1", text: "Also check staging." }], read: async () => {}, rotated: async () => {} };
  const harness: Harness = {
    name: "codex",
    async run(_spec, o) {
      calls.push({ resume: o.resume, prompt: o.prompt });
      if (calls.length === 1) {
        const got = (await o.inbox?.poll(new AbortController().signal)) ?? [];
        await o.inbox?.read(got.map((c) => c.id));
        return {
          exit: "failed", final: "Incomplete response returned, reason: max_output_tokens", session: o.resume, nonResumable: true,
          steps: 2, commands: [{ cmd: "npm test", at: new Date().toISOString(), ms: 120, exit: 0 }],
        };
      }
      saveSession(o.stateDir, "thread-fresh");
      return { exit: "done", final: "said", session: "thread-fresh" };
    },
  };
  const result = await runAgent(agentSpec(), { ...b, token: "tok", harness, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal, progress() {}, log() {}, bundle, inbox });
  expect(calls.map((c) => c.resume)).toEqual([first.harnessSession, null]);
  expect(calls[1]?.prompt).toContain("FULL");
  expect(calls[1]?.prompt).toContain("Also check staging.");
  expect(result).toMatchObject({ exit: "done", final: "said", harnessSession: "thread-fresh", steps: 2 });
  expect(result.commands).toEqual([{ cmd: "npm test", at: expect.any(String), ms: 120, exit: 0 }]);
  expect(loadSession(home)).toBe("thread-fresh");

  // One rerun only: both turns ending at the limit leave no session for the next run.
  const twice = fakeHarness([
    (o) => ({ exit: "failed", final: "Incomplete response returned, reason: max_output_tokens", session: o.resume, nonResumable: true }),
    (o) => (saveSession(o.stateDir, "thread-fresh-2"), { exit: "failed", final: "Incomplete response returned, reason: max_output_tokens", session: "thread-fresh-2", nonResumable: true }),
  ]);
  const stopped = await agentRun(agentSpec(), b, twice.harness);
  expect(twice.calls.map((c) => c.resume !== null)).toEqual([true, false]);
  expect(stopped).toMatchObject({ exit: "harness_failed", harnessSession: null });
  expect(loadSession(home)).toBeNull();
});

test("a fresh turn that ends at the output limit makes one call and leaves no session", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  const { harness, calls } = fakeHarness([(o) => {
    saveSession(o.stateDir, "thread-fresh");
    return { exit: "failed", final: "Incomplete response returned, reason: max_output_tokens", session: "thread-fresh", nonResumable: true };
  }]);
  const result = await agentRun(agentSpec(), b, harness);
  expect(calls).toHaveLength(1);
  expect(result).toMatchObject({ exit: "harness_failed", harnessSession: null });
  expect(result.why).toContain("max_output_tokens");
  expect(loadSession(home)).toBeNull();
});

test("a resumed turn whose stderr shows a failed pre-sampling compact reruns once fresh and reports the compaction line", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  mkdirSync(home, { recursive: true });
  saveSession(home, "thr-1");
  const progress: string[] = [];
  const saved = { path: process.env.PATH, mode: process.env.FAKE_CODEX_MODE };
  process.env.PATH = `${fakeBin}:${saved.path}`;
  process.env.FAKE_CODEX_MODE = "pre-sampling-compact";
  try {
    const result = await runAgent(agentSpec({ kernelUrl: KERNEL }), {
      ...b, token: "tok", harness: codex, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal,
      progress: (l) => progress.push(l), log() {}, bundle: async () => {},
    });
    expect(result.exit).toBe("harness_failed");
    expect(result.why).toContain("Failed to run pre-sampling compact");
    expect(result.resumed).toBe(false);
    expect(progress.filter((l) => l.includes("runs again on a fresh thread"))).toHaveLength(1);
    expect(loadSession(home)).toBeNull();
  } finally {
    if (saved.path === undefined) delete process.env.PATH;
    else process.env.PATH = saved.path;
    if (saved.mode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = saved.mode;
  }
});

test("a fresh retry after a failed pre-sampling compact sees the comments the turn read", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  const first = await agentRun(agentSpec(), b, fakeHarness().harness);
  const calls: { resume: string | null; prompt: string }[] = [];
  const inbox: Inbox = { poll: async () => [{ id: "c1", text: "Also check staging." }], read: async () => {}, rotated: async () => {} };
  const harness: Harness = {
    name: "codex",
    async run(_spec, o) {
      calls.push({ resume: o.resume, prompt: o.prompt });
      if (calls.length === 1) {
        const got = (await o.inbox?.poll(new AbortController().signal)) ?? [];
        await o.inbox?.read(got.map((c) => c.id));
        o.stderr?.("ERROR codex_core::session::turn: Failed to run pre-sampling compact\n");
        return { exit: "failed", final: "the turn ended failed", session: o.resume };
      }
      saveSession(o.stateDir, "thread-fresh");
      return { exit: "done", final: "said", session: "thread-fresh" };
    },
  };
  const result = await runAgent(agentSpec(), { ...b, token: "tok", harness, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal, progress() {}, log() {}, bundle, inbox });
  expect(calls.map((c) => c.resume)).toEqual([first.harnessSession, null]);
  expect(calls[1]?.prompt).toContain("FULL");
  expect(calls[1]?.prompt).toContain("Also check staging.");
  expect(result).toMatchObject({ exit: "done", final: "said", harnessSession: "thread-fresh" });
  expect(loadSession(home)).toBe("thread-fresh");
});

test("a fresh thread that fails pre-sampling compact makes one call, clears its session and names the failure", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  const { harness, calls } = fakeHarness([(o) => {
    saveSession(o.stateDir, "thread-fresh");
    o.stderr?.("ERROR codex_core::session::turn: Failed to run pre-");
    o.stderr?.("sampling compact\n");
    return { exit: "failed", final: "codex app-server exited (1)", session: "thread-fresh" };
  }]);
  const result = await agentRun(agentSpec(), b, harness);
  expect(calls).toHaveLength(1);
  expect(result).toMatchObject({ exit: "harness_failed", harnessSession: null });
  expect(result.why).toBe("ERROR codex_core::session::turn: Failed to run pre-sampling compact");
  expect(loadSession(home)).toBeNull();
});

test("a compaction phrase on stdout does not trigger a fresh rerun, even when the stdout tail is clipped mid-message", async () => {
  const b = box();
  await agentRun(agentSpec(), b, fakeHarness().harness);
  const huge = `{"method":"item/completed","params":{"text":"${"x".repeat(70_000)} Failed to run pre-sampling compact"}}`;
  const { harness, calls } = fakeHarness([(o) => (o.log(`${huge}\n`), { exit: "failed", final: "the turn ended failed", session: o.resume })]);
  const failed = await agentRun(agentSpec(), b, harness);
  expect(calls).toHaveLength(1);
  expect(failed).toMatchObject({ exit: "harness_failed", why: "the turn ended failed" });
});

test("a connection-class failure that also failed pre-sampling compact reruns fresh without retrying the thread", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  const first = await agentRun(agentSpec(), b, fakeHarness().harness);
  const { harness, calls } = fakeHarness([(o) => {
    o.stderr?.("ERROR codex_core::session::turn: Failed to run pre-sampling compact\n");
    return { exit: "failed", final: "error sending request for url", session: o.resume };
  }]);
  const result = await agentRun(agentSpec(), b, harness);
  expect(calls.map((c) => c.resume)).toEqual([first.harnessSession, null]);
  expect(calls[1]?.prompt).toContain("FULL");
  expect(result).toMatchObject({ exit: "done", final: "said" });
  expect(result.why).toBeUndefined();
  expect(loadSession(home)).toBe(result.harnessSession);
});

test("a resumed spec whose volume has no session tells the kernel it rotated before the fresh thread starts", async () => {
  const b = box();
  const events: string[] = [];
  const inbox: Inbox = { poll: async () => [], read: async () => {}, rotated: async () => void events.push("rotated") };
  const harness: Harness = {
    name: "codex",
    async run(_spec, o) {
      events.push(`attempt:${o.resume !== null}`);
      return { exit: "done", final: "said", session: "thread-new" };
    },
  };
  await runAgent(agentSpec(), { ...b, token: "tok", harness, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal, progress() {}, log() {}, bundle, inbox });
  expect(events).toEqual(["rotated", "attempt:false"]);
});

test("a retryable context-window notification that ends the process keeps the thread and does not rotate", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  mkdirSync(home, { recursive: true });
  saveSession(home, "thr-1");
  const saved = { path: process.env.PATH, mode: process.env.FAKE_CODEX_MODE };
  process.env.PATH = `${fakeBin}:${saved.path}`;
  process.env.FAKE_CODEX_MODE = "context-overflow-retryable";
  let rotated = 0;
  const inbox: Inbox = {
    poll: (signal) => new Promise((ok) => (signal.aborted ? ok([]) : (signal.addEventListener("abort", () => ok([]), { once: true }), void setTimeout(() => ok([]), 1_000)))),
    read: async () => {},
    rotated: async () => void rotated++,
  };
  try {
    const result = await runAgent(agentSpec({ kernelUrl: KERNEL }), {
      ...b, token: "tok", harness: codex, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal,
      progress() {}, log() {}, bundle: async () => {}, inbox,
    });
    expect(rotated).toBe(0);
    expect(result).toMatchObject({ exit: "harness_failed", harnessSession: "thr-1" });
    expect(result.why).toContain("contextWindowExceeded");
    expect(loadSession(home)).toBe("thr-1");
  } finally {
    if (saved.path === undefined) delete process.env.PATH;
    else process.env.PATH = saved.path;
    if (saved.mode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = saved.mode;
  }
});

test("a plan run or a fresh thread that overflows clears the thread without a second process", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "claude");
  const overflow = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  // A plan session on a resumed thread clears the thread for the next attempt instead of spending its whole budget again.
  mkdirSync(home, { recursive: true });
  saveSession(home, "claude-thread");
  const plan = fakeHarness([(o) => ({ exit: "failed", final: overflow, session: o.resume, contextOverflow: true })]);
  const planFailed = await agentRun(agentSpec({ harness: "claude", plan: { budgetUsd: 5 } }), b, plan.harness);
  expect(plan.calls.map((c) => c.resume)).toEqual(["claude-thread"]);
  expect(planFailed).toMatchObject({ exit: "harness_failed", why: overflow, harnessSession: null });
  expect(loadSession(home)).toBeNull();
  // A fresh thread that overflows also leaves no session for the next run to resume.
  const fresh = fakeHarness([() => ({ exit: "failed", final: overflow, session: "claude-fresh", contextOverflow: true })]);
  const freshFailed = await agentRun(agentSpec({ harness: "claude", plan: { budgetUsd: 5 } }), b, fresh.harness);
  expect(fresh.calls).toHaveLength(1);
  expect(freshFailed).toMatchObject({ exit: "harness_failed", why: overflow, harnessSession: null });
  expect(loadSession(home)).toBeNull();
});

test("the task's repos are cloned at their default branch, then fetched without touching the agent's work", async () => {
  const b = box();
  const { harness, calls } = fakeHarness();
  const first = await agentRun(agentSpec({ repos: ["acme/demo", "acme/gone"] }), b, harness);
  expect(first.exit).toBe("done");
  const clone = join(b.ws, "demo");
  expect(readFileSync(join(clone, "VERSION"), "utf8")).toBe("v0\n");
  expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(git(clone, "remote", "get-url", "origin")).toBe("aidenhq://acme/demo");
  // A repo the kernel refused is told to the turn, ahead of its prompt.
  expect(calls[0]?.prompt).toBe("(Kernel note: `acme/gone` is named in the task but couldn't be cloned into your workspace (the bundle for acme/gone answered 404).)\n\nFULL");

  git(clone, "checkout", "-q", "-b", "mine");
  writeFileSync(join(clone, "VERSION"), "local edit\n");
  writeFileSync(join(work, "VERSION"), "v1\n");
  git(work, "commit", "-q", "-am", "upstream moved");
  git(work, "push", "-q", bare, "main");
  const second = await agentRun(agentSpec({ repos: ["acme/demo"] }), b, harness);
  expect(second.exit).toBe("done");
  expect(calls[1]?.prompt).toBe("short");
  expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine");
  expect(readFileSync(join(clone, "VERSION"), "utf8")).toBe("local edit\n");
  expect(git(clone, "rev-parse", "origin/main")).toBe(git(work, "rev-parse", "HEAD"));

  // A folder of that name that is another repository's is never fetched into: the clone goes beside it, as <org>--<name>.
  const other = box();
  mkdirSync(join(other.ws, "demo"));
  git(join(other.ws, "demo"), "init", "-q");
  const o = fakeHarness();
  await agentRun(agentSpec({ repos: ["acme/demo"] }), other, o.harness);
  // The agent is told where the clone really is, since the prompt says each repo is at <name>.
  expect(o.calls[0]?.prompt).toBe(`(Kernel note: \`acme/demo\` is named in the task and cloned at ${join(other.ws, "acme--demo")}, not ${join(other.ws, "demo")}, which is another repository's or a file.)\n\nFULL`);
  expect(git(join(other.ws, "acme--demo"), "rev-parse", "origin/main")).toBe(git(work, "rev-parse", "HEAD"));
  expect(() => git(join(other.ws, "demo"), "rev-parse", "HEAD")).toThrow();
});

// One owner of a clone (image/runner/clone.ts): the run's start and `aidenhq clone` leave a workspace in the same state, twice over.
test("a clone made and refreshed through the CLI and through a run holds the same refs and origin", async () => {
  const gateway = Bun.serve({ port: 0, fetch: () => {
    const out = join(tmp, `cli-${Math.random().toString(36).slice(2)}.bundle`);
    git(bare, "bundle", "create", out, "HEAD", "refs/heads/main");
    return new Response(Bun.file(out));
  } });
  try {
    const viaRun = box(), viaCli = box();
    const cli = async () => {
      const p = Bun.spawn(["bun", join(import.meta.dir, "../../image/runner/clone.ts"), "clone", "acme/demo"], { stdout: "pipe", stderr: "pipe", env: { ...env, AIDENHQ_WORKSPACE: viaCli.ws, AIDENHQ_GATEWAY_URL: `http://127.0.0.1:${gateway.port}`, AIDENHQ_SANDBOX_TOKEN: "tok" } });
      const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      expect({ code, err }).toEqual({ code: 0, err: "" });
    };
    const refs = (ws: string) => ({ origin: git(join(ws, "demo"), "remote", "get-url", "origin"), main: git(join(ws, "demo"), "rev-parse", "refs/remotes/origin/main") });
    for (const round of [0, 1]) {
      if (round) {
        writeFileSync(join(work, "VERSION"), "v2\n");
        git(work, "commit", "-q", "-am", "moved again");
        git(work, "push", "-q", bare, "main");
      }
      await agentRun(agentSpec({ repos: ["acme/demo"] }), viaRun, fakeHarness().harness);
      await cli();
      expect(refs(viaCli.ws)).toEqual(refs(viaRun.ws));
      expect(refs(viaCli.ws).main).toBe(git(work, "rev-parse", "HEAD"));
    }
  } finally {
    void gateway.stop(true);
  }
});

test("a kernel that can't send a bundle now fails the run, and result.json says why", async () => {
  const { harness, calls } = fakeHarness();
  const result = SessionResult.parse(await agentRun(agentSpec({ repos: ["acme/down"] }), box(), harness));
  expect(calls).toHaveLength(0);
  expect(result).toMatchObject({ exit: "harness_failed", why: "the bundle for acme/down answered 503", harnessSession: null });
});

test("a stopped run is stopped, and a link left at the session marker is never read", async () => {
  const b = box();
  const home = join(b.ws, ".aidenhq", "codex");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(b.ws, "secret"), "thread-from-elsewhere");
  symlinkSync(join(b.ws, "secret"), join(home, "aidenhq-session"));
  const abort = new AbortController();
  const { harness, calls } = fakeHarness([(o) => (abort.abort(), { exit: "failed", final: "", session: o.resume })]);
  const result = await agentRun(agentSpec(), b, harness, abort.signal);
  expect(calls[0]?.resume).toBeNull();
  expect(readlinkSync(join(home, "aidenhq-session"))).toBe(join(b.ws, "secret"));
  expect(result.exit).toBe("stopped");
});

test("a turn starts only once the kernel serves the run's tools: it waits through 503s and fails on a refusal", async () => {
  const abort = new AbortController();
  const said: string[] = [];
  busy = 2;
  await mcpReady(KERNEL, "tok", { deadline: new Date(Date.now() + 30_000), abort: abort.signal, progress: (l) => said.push(l) });
  expect(busy).toBeLessThan(0);
  expect(said).toEqual(["waiting for the run's tools"]);
  const refused = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 403 }) });
  const kernel502 = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 502, headers: { [KERNEL_ANSWER]: "1" } }) });
  try {
    await expect(mcpReady(`http://127.0.0.1:${refused.port}`, "tok", { deadline: new Date(Date.now() + 30_000), abort: abort.signal, progress() {} })).rejects.toThrow("refused");
    await expect(mcpReady(`http://127.0.0.1:${kernel502.port}`, "tok", { deadline: new Date(Date.now() + 30_000), abort: abort.signal, progress() {} })).rejects.toThrow("the kernel refused this run's tools (502)");
  } finally {
    void refused.stop(true);
    void kernel502.stop(true);
  }
}, 30_000);

test("a host sleep takes nothing from a run's time", async () => {
  busy = 1;
  const real = Date.now;
  const deadline = new Date(real() + 30_000);
  // The wall clock jumps on the wake; the monotonic one stood still.
  Date.now = () => real() + 8 * 3_600_000;
  try {
    await mcpReady(KERNEL, "tok", { deadline, abort: new AbortController().signal, progress() {} });
  } finally {
    Date.now = real;
  }
}, 30_000);

test("a kernel killed while it answers a box's first ask costs the run nothing: the box asks again", async () => {
  let asks = 0;
  const kernel = createServer((req, res) => (++asks === 1 ? void req.socket.destroy() : void res.writeHead(200, { [KERNEL_ANSWER]: "1" }).end("{}")));
  const listen = async (s: Server) => {
    await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
    const at = s.address();
    return `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
  };
  const box = boxServer({ kernelUrl: await listen(kernel), key: "launcher-key" });
  try {
    await mcpReady(await listen(box), "box-token", { deadline: new Date(Date.now() + 20_000), abort: new AbortController().signal, progress() {} });
  } finally {
    box.close();
    kernel.close();
  }
  expect(asks).toBe(2);
}, 30_000);

test("mcpReady outwaits the launcher's hold and surfaces its unreachable-kernel answer instead of retrying", async () => {
  const gone = Bun.serve({ port: 0, fetch: () => new Response("") });
  const gonePort = gone.port;
  void gone.stop(true);
  const box = boxServer({ kernelUrl: `http://127.0.0.1:${gonePort}`, key: "launcher-key", waitMs: 50, retryMs: 10 });
  await new Promise<void>((ok, no) => {
    box.once("error", no);
    box.listen(0, "127.0.0.1", ok);
  });
  const address = box.address();
  if (!address || typeof address === "string") throw new Error("the box listener has no port");
  const timeout = AbortSignal.timeout;
  let asked = 0;
  AbortSignal.timeout = (ms) => {
    asked = ms;
    return timeout(ms);
  };
  try {
    await expect(
      mcpReady(`http://127.0.0.1:${address.port}`, "box-token", { deadline: new Date(Date.now() + 10 * 60_000), abort: new AbortController().signal, progress() {} }),
    ).rejects.toThrow("the kernel is unreachable");
  } finally {
    AbortSignal.timeout = timeout;
    box.close();
  }
  expect(asked).toBe(MCP_ASK_MS);
  expect(MCP_ASK_MS).toBeGreaterThan(KERNEL_WAIT_MS);
}, 30_000);

test("a listener that never accepts a connection ends the run as unreachable before anything goes through it; one that accepts does not", async () => {
  const abort = new AbortController();
  // A port nothing listens on: refused, as a firewall's reject is (a drop only takes longer).
  const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = closed.port;
  void closed.stop(true);
  const deadline = new Date(Date.now() + 30_000);
  await expect(listenerReachable(`http://127.0.0.1:${port}`, { deadline, abort: abort.signal, windowMs: 0 })).rejects.toBeInstanceOf(ListenerUnreachable);
  // The kernel's listener accepts, whatever it answers.
  await listenerReachable(KERNEL, { deadline, abort: abort.signal, windowMs: 20_000 });
  // The run's own deadline is not the listener's fault.
  await expect(listenerReachable(`http://127.0.0.1:${port}`, { deadline: new Date(Date.now() - 1), abort: abort.signal, windowMs: 0 })).rejects.toThrow("deadline passed");
  // A stop ends the wait, never a run that goes on.
  abort.abort();
  await expect(listenerReachable(KERNEL, { deadline, abort: abort.signal })).rejects.toThrow("stopped");
});

test("a stop ends the wait for the run's tools at once, and a pick with no effort gives Codex none", async () => {
  busy = 1000;
  const abort = new AbortController();
  const waiting = mcpReady(KERNEL, "tok", { deadline: new Date(Date.now() + 30_000), abort: abort.signal, progress() {} });
  setTimeout(() => abort.abort(), 50);
  await expect(waiting).rejects.toThrow("stopped");
  busy = 0;
  const flags = codexArgv(agentSpec({ effort: "" })).filter((_, i, a) => a[i - 1] === "-c");
  expect(flags.some((f) => f.startsWith("model_reasoning_effort"))).toBe(false);
}, 30_000);

// What the kernel's inbox would answer: each `poll` takes the next scripted batch (a throw is a failed poll), then waits as a long poll does.
function scripted(batches: ({ id: string; text: string }[] | Error)[]) {
  const acked: string[][] = [];
  const polls = { n: 0 };
  const inbox: Inbox = {
    async poll(signal) {
      const next = batches[polls.n++];
      if (next instanceof Error) throw next;
      if (next) return next;
      await new Promise<void>((ok) => (signal.aborted ? ok() : (signal.addEventListener("abort", () => ok(), { once: true }), void setTimeout(ok, 150))));
      return [];
    },
    async read(ids) {
      acked.push(ids);
    },
    async rotated() {},
  };
  return { inbox, acked, polls };
}

async function turn(env: Record<string, string>, inbox: Inbox, resume: string | null = null, opts: { deadlineMs?: number; gate?: (eventsFile: string) => Promise<void>; spec?: Partial<AgentSessionSpec>; before?: (state: string) => void } = {}) {
  const state = mkdtempSync(join(tmp, "home-"));
  const work = mkdtempSync(join(tmp, "work-"));
  const log = join(tmp, `steers-${Math.random().toString(36).slice(2)}.jsonl`);
  const eventsFile = join(tmp, `events-${Math.random().toString(36).slice(2)}.jsonl`);
  const argvFile = join(tmp, `argv-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(log, "");
  writeFileSync(eventsFile, "");
  const saved = { path: process.env.PATH, ...Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])), FAKE_CODEX_LOG: process.env.FAKE_CODEX_LOG, FAKE_CODEX_EVENTS: process.env.FAKE_CODEX_EVENTS, FAKE_CODEX_ARGV: process.env.FAKE_CODEX_ARGV };
  process.env.PATH = `${fakeBin}:${saved.path}`;
  Object.assign(process.env, env, { FAKE_CODEX_LOG: log, FAKE_CODEX_EVENTS: eventsFile, FAKE_CODEX_ARGV: argvFile });
  const steps: string[] = [];
  const facts: ProgressFact[] = [];
  const said: string[] = [];
  const deltas: string[] = [];
  try {
    opts.before?.(state);
    const running = codex.run(agentSpec({ kernelUrl: "http://127.0.0.1:1", ...opts.spec }), {
      workdir: work, stateDir: state, resume, prompt: "go", deadline: new Date(Date.now() + (opts.deadlineMs ?? 30_000)), token: "tok", abort: new AbortController().signal,
      progress: (l) => said.push(l), step: (t) => steps.push(t), fact: (f) => void (f.step ? steps.push(f.line) : facts.push(f)), log() {}, inbox, delta: (t) => deltas.push(t),
    });
    if (opts.gate) await opts.gate(eventsFile);
    const result = await running;
    const steers = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const events = readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((l) => z.object({ name: z.string(), at: z.number() }).parse(JSON.parse(l)));
    const argv = z.array(z.string()).parse(JSON.parse(readFileSync(argvFile, "utf8")));
    return { result, steps, facts, said, steers, deltas, state, events, argv };
  } finally {
    process.env.PATH = saved.path;
    for (const k of Object.keys(env)) {
      if (saved[k as keyof typeof saved] === undefined) delete process.env[k];
      else process.env[k] = saved[k as keyof typeof saved];
    }
    if (saved.FAKE_CODEX_LOG === undefined) delete process.env.FAKE_CODEX_LOG;
    if (saved.FAKE_CODEX_EVENTS === undefined) delete process.env.FAKE_CODEX_EVENTS;
    if (saved.FAKE_CODEX_ARGV === undefined) delete process.env.FAKE_CODEX_ARGV;
  }
}

test("a comment that arrives mid-turn is steered into it and acknowledged once its message is read", async () => {
  const { inbox, acked } = scripted([[{ id: "c1", text: "Also check staging." }]]);
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "1" }, inbox);
  expect(r.result).toMatchObject({ exit: "done", final: "all done", session: "thr-1" });
  // Sent as the running turn's steer, naming that turn.
  expect(r.steers).toEqual([{ threadId: "thr-1", expectedTurnId: "turn-1", input: [{ type: "text", text: "Also check staging.", text_elements: [] }] }]);
  expect(acked).toEqual([["c1"]]);
  // The message's text streams on as it comes, for the kernel's live preview.
  expect(r.deltas.join("")).toBe("all done");
  // The steps are work that finished: what the progress judge reads. A failed MCP call and a command that only
  // started (`sleep 3600`) are none.
  expect(r.steps).toEqual(expect.arrayContaining(["Running bun test src/a.test.ts", expect.stringMatching(/^aidenhq · gh_read: pr 7$/), "Editing src/a.ts", "Reading a new comment"]));
  expect(r.steps.join("\n")).not.toContain("pr 8");
  expect(r.steps.join("\n")).not.toContain("sleep 3600");
  // Its output came within its first minute: a quick command's output is no sign of life beyond its end.
  expect(r.facts.filter((f) => f.busy)).toEqual([]);
  expect(r.said.join("\n")).not.toContain("Running");
});

function runCatalog(argv: string[]) {
  const flag = argv.find((a) => a.startsWith("model_catalog_json=")) ?? "";
  const path = z.string().parse(JSON.parse(flag.slice("model_catalog_json=".length)));
  return z.object({ models: z.array(z.looseObject({ slug: z.string(), shell_type: z.string(), apply_patch_tool_type: z.string().nullable() })) }).parse(JSON.parse(readFileSync(path, "utf8"))).models;
}

test("a Codex run's catalog lists only the models its session may call", async () => {
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "0", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox, null, {
    spec: { model: "~z-ai/glm-flash-latest", models: ["~z-ai/glm-flash-latest"] },
  });
  expect(r.result).toMatchObject({ exit: "done", session: "thr-1" });
  expect(runCatalog(r.argv).map((m) => m.slug)).toEqual(["~z-ai/glm-flash-latest"]);
});

test("a toolless Codex run's catalog is cut to its allowed models with shells and patches off", async () => {
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "0", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox, null, {
    spec: { toolless: true, model: "~deepseek/deepseek-flash-latest", models: ["~deepseek/deepseek-flash-latest"] },
  });
  expect(r.result).toMatchObject({ exit: "done", session: "thr-1" });
  expect(runCatalog(r.argv)).toEqual([expect.objectContaining({ slug: "~deepseek/deepseek-flash-latest", shell_type: "disabled", apply_patch_tool_type: null })]);
});

test("a planted models.json link is replaced, not followed, when the session catalog is written", async () => {
  const victim = join(tmp, `victim-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(victim, "keep\n");
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "0", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox, null, {
    spec: { model: "~z-ai/glm-flash-latest", models: ["~z-ai/glm-flash-latest"] },
    before: (state) => symlinkSync(victim, join(state, "models.json")),
  });
  expect(r.result).toMatchObject({ exit: "done", session: "thr-1" });
  expect(readFileSync(victim, "utf8")).toBe("keep\n");
  expect(lstatSync(join(r.state, "models.json")).isSymbolicLink()).toBe(false);
});

test("a subagent thread's completion, error and messages do not end or drive the parent turn, while its work counts as progress", async () => {
  const r = await turn({ FAKE_CODEX_MODE: "subagent", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox);
  expect(r.result).toMatchObject({ exit: "done", final: "all done", session: "thr-1", steps: 1 });
  expect(r.deltas.join("")).toBe("all done");
  expect(r.steps).toContain("Running child command");
  expect(r.steps.join("\n")).not.toContain("child said");
});

test("a subagent thread's terminal error does not turn the parent's interrupted turn into a failure", async () => {
  const r = await turn({ FAKE_CODEX_MODE: "subagent-error", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox);
  expect(r.result).toMatchObject({ exit: "failed", final: "the turn ended interrupted", session: "thr-1", interrupted: true });
});

test("several comments at once go in as one steer and each is acknowledged", async () => {
  const { inbox, acked } = scripted([[{ id: "c1", text: "one" }, { id: "c2", text: "two" }]]);
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "2" }, inbox);
  expect(r.steers.map((s) => s.input.map((i: { text: string }) => i.text))).toEqual([["one", "two"]]);
  expect(acked.flat().sort()).toEqual(["c1", "c2"]);
  expect(r.steps).toContain("Reading 2 new comments");
});

// A steer Codex turns down or takes and never reads leaves the comment unacknowledged: it waits for the next run.
for (const [name, env, steers] of [
  ["refuses", { FAKE_CODEX_MODE: "refuse", FAKE_CODEX_HOLD_MS: "900" }, "some"],
  ["accepts and never reads", { FAKE_CODEX_MODE: "unread" }, "one"],
] as const)
  test(`a steer Codex ${name} is not acknowledged: the comment waits for the next run`, async () => {
    const { inbox, acked } = scripted([[{ id: "c1", text: "late" }]]);
    const r = await turn(env, inbox);
    expect(r.result.exit).toBe("done");
    if (steers === "one") expect(r.steers.length).toBe(1);
    else expect(r.steers.length).toBeGreaterThan(0);
    expect(acked).toEqual([]);
  });

test("a failing inbox never fails the turn, and a comment already handed over is not handed again", async () => {
  const { inbox, acked, polls } = scripted([new Error("the kernel is restarting"), [{ id: "c1", text: "go" }], [{ id: "c1", text: "go" }]]);
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "1", FAKE_CODEX_HOLD_MS: "4000" }, inbox);
  expect(r.result.exit).toBe("done");
  expect(r.steers.length).toBe(1);
  expect(acked).toEqual([["c1"]]);
  expect(polls.n).toBeGreaterThan(2);
}, 20_000);

test("the run records what the turn read, across reconnects, and polls the kernel's inbox with the box's token", async () => {
  const seen: { url: string; auth: string | null; body?: unknown }[] = [];
  const kernel = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push({ url: `${req.method} ${u.pathname}${u.search}`, auth: req.headers.get("authorization"), ...(req.method === "POST" && u.pathname === "/input/ack" ? { body: await req.json() } : {}) });
      if (u.pathname === "/mcp") return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      if (u.pathname === "/input") return Response.json({ comments: seen.filter((s) => s.url.startsWith("GET /input")).length === 1 ? [{ id: "c1", text: "hello" }] : [] });
      if (u.pathname === "/input/ack") return Response.json({ read: 1 });
      if (u.pathname === "/input/rotated") return Response.json({ rotated: true });
      return new Response("no", { status: 404 });
    },
  });
  try {
    const url = `http://127.0.0.1:${kernel.port}`;
    // A harness that reads the one comment it is handed, as Codex would.
    const harness: Harness = {
      name: "codex",
      async run(_s, o) {
        const got = await o.inbox?.poll(new AbortController().signal);
        await o.inbox?.read((got ?? []).map((c) => c.id));
        await o.inbox?.rotated();
        return { exit: "done", final: "said", session: "t" };
      },
    };
    const r = await runAgent(agentSpec({ kernelUrl: url }), {
      ...box(), token: "box-token", harness, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal,
      progress() {}, log() {}, bundle: async () => {}, inbox: kernelInbox(url, "box-token"),
    });
    expect(SessionResult.parse(r).steered).toEqual(["c1"]);
    expect(seen.filter((s) => s.url.startsWith("GET /input") || s.url.startsWith("POST /input")).every((s) => s.auth === "Bearer box-token")).toBe(true);
    expect(seen.find((s) => s.url === "POST /input/ack")?.body).toEqual({ ids: ["c1"] });
    expect(seen.some((s) => s.url === "POST /input/rotated")).toBe(true);
    expect(seen.some((s) => s.url === "GET /input?wait=20")).toBe(true);
  } finally {
    void kernel.stop(true);
  }
});

test("streamed text goes to the kernel's preview in order, gathered into few posts, with the box's token", async () => {
  const posts: { auth: string | null; text: string }[] = [];
  const kernel = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { text: string };
      posts.push({ auth: req.headers.get("authorization"), text: body.text });
      return new Response(null, { status: new URL(req.url).pathname === "/stream" ? 204 : 404 });
    },
  });
  try {
    const s = kernelStream(`http://127.0.0.1:${kernel.port}`, "box-token");
    for (const t of ["Check", "ing ", "the ", "deploy"]) s.delta(t);
    await until("the first preview post", async () => posts.length > 0);
    // What the run streamed last goes before it ends, without waiting out the gathering pause.
    s.delta(".");
    await s.end();
    expect(posts.map((p) => p.text).join("")).toBe("Checking the deploy.");
    expect(posts.length).toBeLessThanOrEqual(2);
    expect(posts.every((p) => p.auth === "Bearer box-token")).toBe(true);
  } finally {
    void kernel.stop(true);
  }
});

test("a tool call's step names what it is about, and two calls differing in any argument are two steps", () => {
  expect(withArg("aidenhq · gh_read", { q: "pr 7" })).toBe("aidenhq · gh_read: pr 7");
  expect(withArg("aidenhq · gh_read")).toBe("aidenhq · gh_read");
  // The page differs, so the read is not a repeat; the same call twice is, whatever order its keys come in.
  const page = (cursor: string) => withArg("aidenhq · project_read", { query: "is:open", cursor });
  expect(page("a")).not.toBe(page("b"));
  expect(page("a")).toBe(withArg("aidenhq · project_read", { cursor: "a", query: "is:open" }));
  expect(page("a")).toStartWith("aidenhq · project_read: is:open #");
  // No argument names it: a digest of them all.
  expect(withArg("x · y", { n: 1 })).toMatch(/^x · y: [0-9a-f]{8}$/);
});

// A tool the thread's catalog lacks ends the run on the pinned registry's answer and no thread comes back; a tool's own output that
// merely quotes the refusal text leaves the run and its thread alone.
for (const row of [
  { name: "a tool the thread's catalog lacks ends the run on the pinned registry's answer, and no thread comes back", env: { FAKE_CODEX_MODE: "missing" }, resume: null, exit: "failed", final: "unsupported call: core__task_get", session: null },
  { name: "a resumed thread's provider error for a tool absent from it also ends the run", env: { FAKE_CODEX_MODE: "missing-provider" }, resume: "thr-1", exit: "failed", final: "does not exist in this conversation", session: null },
  { name: "a tool's own output leaves the run and its thread alone even when it is the refusal text", env: { FAKE_CODEX_MODE: "reads-marker" }, resume: null, exit: "done", final: "", session: "thr-1" },
  { name: "a context-overflow turn failure ends the run with no thread, even on a fresh one", env: { FAKE_CODEX_MODE: "context-overflow" }, resume: null, exit: "failed", final: "ran out of room", session: null },
  { name: "a resumed thread's context-overflow failure also ends the run with no thread", env: { FAKE_CODEX_MODE: "context-overflow" }, resume: "thr-1", exit: "failed", final: "ran out of room", session: null },
  { name: "a structured context-window error with a generic message ends the run with no thread", env: { FAKE_CODEX_MODE: "context-overflow-info" }, resume: "thr-1", exit: "failed", final: "context window exceeded", session: null },
  { name: "a context-overflow rejection from turn/start ends the run with no thread", env: { FAKE_CODEX_MODE: "context-overflow-rpc" }, resume: "thr-1", exit: "failed", final: "maximum context length", session: null },
  { name: "a context-overflow error notification before the process exits ends the run with no thread", env: { FAKE_CODEX_MODE: "context-overflow-exit" }, resume: "thr-1", exit: "failed", final: "contextWindowExceeded", session: null },
  { name: "an incomplete max_output_tokens turn ends the run with no thread, even on a fresh one", env: { FAKE_CODEX_MODE: "max-output-tokens" }, resume: null, exit: "failed", final: "max_output_tokens", session: null },
  { name: "a resumed thread's incomplete max_output_tokens turn also ends the run with no thread", env: { FAKE_CODEX_MODE: "max-output-tokens" }, resume: "thr-1", exit: "failed", final: "max_output_tokens", session: null },
  { name: "a retryable context-window notification before the process exits keeps the thread", env: { FAKE_CODEX_MODE: "context-overflow-retryable" }, resume: "thr-1", exit: "failed", final: "contextWindowExceeded", session: "thr-1" },
  { name: "an unrelated request failure keeps the thread", env: { FAKE_CODEX_MODE: "request-failure" }, resume: "thr-1", exit: "failed", final: "rejected the request", session: "thr-1" },
] as const)
  test(row.name, async () => {
    const { result, state } = await turn(row.env, scripted([]).inbox, row.resume);
    expect(result.exit).toBe(row.exit);
    expect(result.final).toContain(row.final);
    expect(result.session).toBe(row.session);
    expect(loadSession(state)).toBe(row.session);
  });

test("a turn whose last message came before its last call says so: the message is no answer", async () => {
  const { result } = await turn({ FAKE_CODEX_MODE: "interim" }, scripted([]).inbox);
  expect(result).toMatchObject({ exit: "done", final: "Let me check.", interim: true });
  const answered = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "0", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox);
  expect(answered.result.interim).toBeUndefined();
});

test("an interrupted turn with no error keeps its thread and is marked interrupted; one carrying an error stays a failure", async () => {
  const clean = await turn({ FAKE_CODEX_MODE: "interrupted" }, scripted([]).inbox, "thr-1");
  expect(clean.result).toMatchObject({ exit: "failed", final: "the turn ended interrupted", session: "thr-1", interrupted: true });
  expect(loadSession(clean.state)).toBe("thr-1");
  const retryable = await turn({ FAKE_CODEX_MODE: "interrupted-retryable" }, scripted([]).inbox, "thr-1");
  expect(retryable.result).toMatchObject({ exit: "failed", final: "the turn ended interrupted", session: "thr-1", interrupted: true });
  const errored = await turn({ FAKE_CODEX_MODE: "interrupted-error" }, scripted([]).inbox, "thr-1");
  expect(errored.result.exit).toBe("failed");
  expect(errored.result.interrupted).toBeUndefined();
  expect(errored.result.final).toContain("the provider cancelled the request");
  expect(errored.result.session).toBe("thr-1");
  expect(loadSession(errored.state)).toBe("thr-1");
  const terminal = await turn({ FAKE_CODEX_MODE: "interrupted-terminal" }, scripted([]).inbox, "thr-1");
  expect(terminal.result.exit).toBe("failed");
  expect(terminal.result.interrupted).toBeUndefined();
  expect(terminal.result.final).toContain("the provider rejected the request");
});

// Codex starts the thread's aidenhq MCP server asynchronously: a turn sent first runs without the kernel's tool catalog.
test("a turn waits for the aidenhq MCP server to report ready, on a fresh thread and a resumed one", async () => {
  for (const resume of [null, "thr-1"]) {
    const gate = join(tmp, `mcp-gate-${Math.random().toString(36).slice(2)}`);
    const r = await turn(
      { FAKE_CODEX_MODE: "mcp-gated", FAKE_CODEX_MCP_GATE: gate, FAKE_CODEX_HOLD_MS: "50" },
      scripted([]).inbox,
      resume,
      {
        gate: async (eventsFile) => {
          await until("the aidenhq MCP starting status", async () => readFileSync(eventsFile, "utf8").includes('"mcp-starting"'));
          expect(readFileSync(eventsFile, "utf8")).not.toContain('"turn/start"');
          writeFileSync(gate, "go");
        },
      },
    );
    expect(r.result).toMatchObject({ exit: "done", session: "thr-1" });
    expect(r.events.map((e) => e.name)).toEqual([resume ? "thread/resume" : "thread/start", "mcp-starting", "mcp-ready", "turn/start"]);
  }
});

test("an immediately ready aidenhq MCP server lets the turn start at once", async () => {
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "0", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox);
  expect(r.result).toMatchObject({ exit: "done", final: "all done", session: "thr-1" });
  expect(r.events.map((e) => e.name)).toEqual(["thread/start", "mcp-starting", "mcp-ready", "turn/start"]);
});

test("a ready reported before the thread response or thread-wide still lets the turn start", async () => {
  for (const [mode, first] of [["mcp-early-ready", "mcp-ready"], ["mcp-null-ready", "mcp-null-ready"]] as const) {
    const r = await turn({ FAKE_CODEX_MODE: mode, FAKE_CODEX_STEERS: "0", FAKE_CODEX_HOLD_MS: "50" }, scripted([]).inbox);
    expect(r.result).toMatchObject({ exit: "done", session: "thr-1" });
    expect(r.events.map((e) => e.name)).toEqual([first, "thread/start", "turn/start"]);
  }
});

test("an exact-thread MCP status wins over a thread-wide ready", async () => {
  const gate = join(tmp, `mcp-gate-${Math.random().toString(36).slice(2)}`);
  const r = await turn(
    { FAKE_CODEX_MODE: "mcp-null-than-exact", FAKE_CODEX_MCP_GATE: gate, FAKE_CODEX_HOLD_MS: "50" },
    scripted([]).inbox,
    null,
    {
      gate: async (eventsFile) => {
        await until("the thread's start, after its MCP starting status", async () => readFileSync(eventsFile, "utf8").includes('"thread/start"'));
        expect(readFileSync(eventsFile, "utf8")).not.toContain('"turn/start"');
        writeFileSync(gate, "go");
      },
    },
  );
  expect(r.result).toMatchObject({ exit: "done", session: "thr-1" });
  expect(r.events.map((e) => e.name)).toEqual(["mcp-null-ready", "mcp-starting", "thread/start", "mcp-ready", "turn/start"]);
});

test("an aidenhq MCP startup failure fails the run without starting a turn, keeping a resumed thread", async () => {
  const rows = [
    { mode: "mcp-failed", resume: null, final: "the aidenhq MCP server failed: MCP client for `aidenhq` failed to start: connection refused", tail: "mcp-failed" },
    { mode: "mcp-failed", resume: "thr-1", final: "the aidenhq MCP server failed: MCP client for `aidenhq` failed to start: connection refused", tail: "mcp-failed" },
    { mode: "mcp-error", resume: null, final: "MCP client for `aidenhq` failed to start: backend down", tail: "mcp-error" },
  ] as const;
  for (const row of rows) {
    const r = await turn({ FAKE_CODEX_MODE: row.mode }, scripted([]).inbox, row.resume);
    expect(r.result.exit).toBe("failed");
    expect(r.result.final).toContain(row.final);
    expect(r.result.session).toBe(row.resume);
    expect(r.result.preTurn).toBe(true);
    if (row.resume === null) expect(loadSession(r.state)).toBeNull();
    expect(r.events.map((e) => e.name)).toEqual([row.resume ? "thread/resume" : "thread/start", "mcp-starting", row.tail]);
  }
});

test("Codex exiting while the aidenhq MCP server starts fails the run without a turn", async () => {
  const r = await turn({ FAKE_CODEX_MODE: "mcp-exit" }, scripted([]).inbox);
  expect(r.result.exit).toBe("failed");
  expect(r.result.final).toContain("codex app-server exited (7)");
  expect(r.result.preTurn).toBe(true);
  expect(r.events.map((e) => e.name)).toEqual(["thread/start", "mcp-starting"]);
});

test("an aidenhq MCP server that never becomes ready hits the run deadline without starting a turn", async () => {
  const r = await turn({ FAKE_CODEX_MODE: "mcp-hang" }, scripted([]).inbox, "thr-1", { deadlineMs: 3000 });
  expect(r.result.exit).toBe("timeout");
  expect(r.result.final).toContain("the aidenhq MCP server did not become ready before the deadline");
  expect(r.result.session).toBe("thr-1");
  expect(r.events.map((e) => e.name)).toEqual(["thread/resume", "mcp-starting"]);
}, 30_000);
