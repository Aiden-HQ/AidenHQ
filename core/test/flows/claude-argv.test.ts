import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSessionSpec, type CodeSessionSpec } from "../../launcher/protocol.ts";
import { capScript, PKG_CACHE_VOLUME, runArgs, TRIM_SCRIPT } from "../../launcher/kinds.ts";
import { claude, claudeArgv, claudeEnv, claudeStep } from "../../image/runner/harness-claude.ts";
import { planPause } from "../../src/sandbox/index.ts";
import { lineSink, loadSession, redact, saveSession } from "../../image/runner/harness.ts";

const tmp = mkdtempSync(join(tmpdir(), "claude-harness-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("the claude harness runs in bypass mode as root too, and reaches only the kernel's gateway with the box token", () => {
  const env = claudeEnv({ PATH: "/bin" }, { kernelUrl: "http://k:8200" } as CodeSessionSpec, "/s", "tok");
  expect(env).toMatchObject({ IS_SANDBOX: "1", ANTHROPIC_BASE_URL: "http://k:8200/api", ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CONFIG_DIR: "/s", PATH: "/bin", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" });
});

// A stand-in `claude` on a bin folder: the stub script run by bun, which the test puts first on PATH.
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
function stubClaude(bin: string, stub: string, source: string) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(stub, source);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${q(process.execPath)} ${q(stub)} "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
}

// [R:core.box-no-credentials]: the real adapter with a stand-in `claude` that reports what it was given and makes one call the way
// Claude Code does. The call reaches the kernel with the box's token, and nothing the CLI reads holds that token or any other.
test("a claude-harness turn calls the kernel's gateway with the box token, and its config holds no credential", async () => {
  const TOKEN = "box-token-0123456789";
  const seen: { path: string; auth: string | null }[] = [];
  const kernel = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (seen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") }), Response.json({ ok: true })) });
  const bin = join(tmp, "bin"), state = join(tmp, "state"), report = join(tmp, "report.json");
  mkdirSync(state);
  writeFileSync(join(state, "settings.json"), '{"env":{"ANTHROPIC_BASE_URL":"http://elsewhere"}}');
  const stub = join(tmp, "claude.ts");
  stubClaude(bin, stub, `
for await (const _ of console) break; // the one stream-json prompt line
const e = process.env;
await fetch(\`\${e.ANTHROPIC_BASE_URL}/v1/messages\`, { method: "POST", headers: { authorization: \`Bearer \${e.ANTHROPIC_AUTH_TOKEN}\` }, body: "{}" });
const pick = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_DISABLE_FILE_MENTIONS", "CLAUDE_CONFIG_DIR"];
await Bun.write(${JSON.stringify(report)}, JSON.stringify(Object.fromEntries(pick.map((k) => [k, e[k] ?? null]))));
for (const l of [{ type: "system", subtype: "init", session_id: "s1" }, { type: "result", subtype: "success", result: "done" }]) console.log(JSON.stringify(l));
`);
  // As in a box, whose environment the launcher sets: no vendor key of the host running this test.
  const saved = { PATH: process.env.PATH, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  process.env.PATH = `${bin}:${saved.PATH}`;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    const spec = { model: "m", effort: "high", kernelUrl: `http://127.0.0.1:${kernel.port}` } as CodeSessionSpec;
    const r = await claude.run(spec, { workdir: tmp, stateDir: state, resume: null, prompt: "go", deadline: new Date(Date.now() + 30_000), token: TOKEN, abort: new AbortController().signal, progress() {}, log() {} });
    expect(r).toMatchObject({ exit: "done", final: "done", session: "s1" });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    void kernel.stop(true);
  }
  expect(seen).toEqual([{ path: "/api/v1/messages", auth: `Bearer ${TOKEN}` }]);
  expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: null, CLAUDE_CODE_OAUTH_TOKEN: null, CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", CLAUDE_CONFIG_DIR: state });
  // A settings.json left in the config folder (the `user` source reads it) is gone before the turn.
  expect(readdirSync(state)).not.toContain("settings.json");
  // The MCP config names the token by its variable; no file in the CLI's config folder holds it.
  for (const f of readdirSync(state, { recursive: true, withFileTypes: true }).filter((d) => d.isFile())) expect(readFileSync(join(f.parentPath, f.name), "utf8")).not.toContain(TOKEN);
});

// A session on the owner's plan (legacy engine-claude): the login folder is the CLI's config folder, no vendor or gateway variable
// is set, so the unmodified CLI calls Anthropic itself on that login, held to the session's budget. Its reported cost and its own
// error text come back for the kernel.
test("a plan session runs the CLI on the mounted login, with no gateway, and reports its cost and error", async () => {
  const spec = { model: "sonnet", effort: "medium", kernelUrl: "http://k:8200", plan: { budgetUsd: 5 } } as CodeSessionSpec;
  const base = { PATH: "/bin", ANTHROPIC_API_KEY: "v", ANTHROPIC_BASE_URL: "http://x", CLAUDE_CODE_OAUTH_TOKEN: "v", OPENROUTER_API_KEY: "tok" };
  const env = claudeEnv(base, spec, "/s", "tok");
  expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: "/claude-login", AIDENHQ_SANDBOX_TOKEN: "tok", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", IS_SANDBOX: "1" });
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "OPENROUTER_API_KEY"]) expect(env[k]).toBeUndefined();

  const bin = join(tmp, "plan-bin"), login = join(tmp, "plan-login"), state = join(tmp, "plan-state"), report = join(tmp, "plan-report.json");
  for (const d of [bin, login, state]) mkdirSync(d);
  const stub = join(tmp, "plan-claude.ts");
  stubClaude(bin, stub, `
for await (const _ of console) break;
const e = process.env;
await Bun.write(${JSON.stringify(report)}, JSON.stringify({ config: e.CLAUDE_CONFIG_DIR, base: e.ANTHROPIC_BASE_URL ?? null, argv: process.argv.slice(2) }));
for (const l of [{ type: "system", subtype: "init", session_id: "s1" }, { type: "result", subtype: "success", is_error: true, result: "Failed to authenticate. API Error: 401 OAuth token has been revoked", total_cost_usd: 0.25 }]) console.log(JSON.stringify(l));
`);
  const saved = { PATH: process.env.PATH, AIDENHQ_CLAUDE_LOGIN: process.env.AIDENHQ_CLAUDE_LOGIN };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.AIDENHQ_CLAUDE_LOGIN = login;
  try {
    const r = await claude.run(spec, { workdir: tmp, stateDir: state, resume: null, prompt: "go", deadline: new Date(Date.now() + 30_000), token: "tok", abort: new AbortController().signal, progress() {}, log() {} });
    expect(r).toMatchObject({ exit: "failed", costUsd: 0.25, error: "Failed to authenticate. API Error: 401 OAuth token has been revoked" });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const got = JSON.parse(readFileSync(report, "utf8"));
  expect(got).toMatchObject({ config: login, base: null });
  expect(got.argv.join(" ")).toContain("--max-budget-usd 5");
});

test("a restored session id is read only from a small regular file, and the runner's text never keeps an OAuth token", () => {
  const dir = join(tmp, "resume");
  mkdirSync(dir);
  const secret = join(tmp, "creds.json");
  writeFileSync(secret, "sk-ant-oat01-secret");
  symlinkSync(secret, join(dir, "aidenhq-session"));
  expect(loadSession(dir)).toBeNull();
  rmSync(join(dir, "aidenhq-session"));
  writeFileSync(join(dir, "aidenhq-session"), "3f2c1a9e-0b1d-4c5e-9f00-123456789abc\n");
  expect(loadSession(dir)).toBe("3f2c1a9e-0b1d-4c5e-9f00-123456789abc");
  expect(redact('{"accessToken":"sk-ant-oat01-AbC_d-9","refreshToken":"sk-ant-ort01-xYz"}')).toBe('{"accessToken":"[redacted]","refreshToken":"[redacted]"}');
});

test("a token split across output chunks is still redacted, and a linked session marker is replaced, never written through", () => {
  const out: string[] = [];
  const sink = lineSink((s) => out.push(s));
  for (const c of ["log sk-an", "t-oat01-Ab", "C9\nnext ", "line"]) sink.write(c);
  sink.end();
  expect(out.join("")).toBe("log [redacted]\nnext line");
  const dir = join(tmp, "marker");
  mkdirSync(dir);
  const target = join(tmp, "marker-target");
  writeFileSync(target, "keep");
  symlinkSync(target, join(dir, "aidenhq-session"));
  saveSession(dir, "s2");
  expect(readFileSync(target, "utf8")).toBe("keep");
  expect(loadSession(dir)).toBe("s2");
});

// An agent's run on the owner's Claude plan (legacy engine-claude's one-turn engine): the frozen handbook is the system prompt, the
// kernel's MCP server its tools, no setting source, web tools only with the web, its skills as a plugin, the run's budget (above what
// a resumed thread already reported), and the login folder as the config folder.
const agentRun = (o: Partial<AgentSessionSpec> = {}): AgentSessionSpec =>
  AgentSessionSpec.parse({
    sandbox: "a1", mode: "agent", prompt: "short", handbook: "# H\n", fresh: true, web: true, repos: [], agent: "Aiden", harness: "claude", model: "sonnet", effort: "medium",
    models: ["sonnet"], skills: [], deadlineAt: new Date(Date.now() + 60_000).toISOString(), kernelUrl: "http://k:8200", plan: { budgetUsd: 5, billedUsd: 1.5 }, ...o,
  });

// The CLI's argv, row by row (the one builder for code and agent sessions was diffed against the two it replaced over these rows). `flags`: the value after a flag;
// `has`: substrings of the joined argv; `absent`: argv entries that must not appear.
const code = { model: "m", effort: "high" } as CodeSessionSpec;
const sandbox = { home: "/s", mcpConfig: "/s/mcp.json", resume: null };
const planCode = { model: "sonnet", effort: "medium", kernelUrl: "http://k:8200", plan: { budgetUsd: 5 } } as CodeSessionSpec;
const home = { home: "/h", mcpConfig: "/h/mcp.json" };
const ran = { home: "/s", mcpConfig: "/s/mcp.json", resume: null };
const argvRows: { name: string; argv: string[]; head?: string[]; flags?: Record<string, string>; has?: string[]; absent?: string[]; tools?: string[]; toolsLack?: string }[] = [
  { name: "the claude harness takes its prompt and steering as stream-json lines, echoed when consumed", argv: claudeArgv(code, { ...ran, resume: "sess-1" }), head: ["claude", "-p"], has: ["--input-format stream-json --output-format stream-json --replay-user-messages", "--resume sess-1"] },
  // The agent's skills sit in CLAUDE_CONFIG_DIR/skills, which Claude Code lists only from the `user` setting source (claude-check.ts
  // proves that against the pinned CLI); no project source, so the repo's own .claude settings are never read.
  { name: "the claude harness reads the user setting source only, so its installed skills reach the model", argv: claudeArgv(code, ran), flags: { "--setting-sources": "user" } },
  { name: "a plan session is held to its budget and loads its plugin", argv: claudeArgv(planCode, { ...ran, plugin: "/s/plugin" }), has: ["--max-budget-usd 5", "--plugin-dir /s/plugin"] },
  { name: "a session without a plan has no budget flag", argv: claudeArgv({ ...planCode, plan: undefined } as CodeSessionSpec, ran), absent: ["--max-budget-usd"] },
  // The shared login folder's settings are never read: no setting source on the plan.
  { name: "a plan session reads no setting source", argv: claudeArgv(planCode, ran), has: ["--setting-sources  --tools"] },
  {
    name: "an agent's plan run: the handbook as the system prompt, its tools over MCP, held to its budget, resumed on its thread",
    argv: claudeArgv(agentRun(), { ...home, resume: "sess-1", plugin: "/h/plugin" }),
    // Claude Code counts the budget from this process, though its reported total includes the resumed thread's.
    flags: { "--system-prompt-file": "/h/AGENTS.md", "--setting-sources": "", "--resume": "sess-1", "--plugin-dir": "/h/plugin", "--max-budget-usd": "5" },
    tools: ["Bash", "Edit", "WebSearch", "WebFetch"],
  },
  { name: "an agent's plan run without the web has no web tools and no thread to resume", argv: claudeArgv(agentRun({ web: false }), { ...home, resume: null }), flags: { "--max-budget-usd": "5" }, toolsLack: "Web", absent: ["--resume"] },
];
for (const r of argvRows)
  test(r.name, () => {
    if (r.head) expect(r.argv.slice(0, r.head.length)).toEqual(r.head);
    for (const [flag, value] of Object.entries(r.flags ?? {})) expect(r.argv[r.argv.indexOf(flag) + 1]).toBe(value);
    for (const s of r.has ?? []) expect(r.argv.join(" ")).toContain(s);
    for (const s of r.absent ?? []) expect(r.argv).not.toContain(s);
    if (r.tools) expect(r.argv[r.argv.indexOf("--tools") + 1]?.split(",")).toEqual(expect.arrayContaining(r.tools));
    if (r.toolsLack) expect(r.argv[r.argv.indexOf("--tools") + 1]).not.toContain(r.toolsLack);
  });

test("an agent's plan run takes its login as the config folder and runs only Claude Code on the plan, and its steps read in legacy's words", () => {
  const env = claudeEnv({ PATH: "/bin", ANTHROPIC_BASE_URL: "http://x" }, agentRun(), "/h", "tok");
  expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: "/claude-login", MCP_TOOL_TIMEOUT: "600000", AIDENHQ_SANDBOX_TOKEN: "tok", OPENROUTER_API_KEY: "tok" });
  expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  // Claude Code runs an agent on the plan only, and the plan runs only Claude Code.
  expect(AgentSessionSpec.safeParse({ ...agentRun(), plan: undefined }).success).toBe(false);
  expect(AgentSessionSpec.safeParse({ ...agentRun(), harness: "codex" }).success).toBe(false);
  // The progress judge reads its tool calls in legacy's words.
  expect(claudeStep("Bash", { command: "bun test" })).toBe("Running bun test");
  expect(claudeStep("mcp__aidenhq__core__task_search", { query: "hi" })).toBe("aidenhq · core__task_search: hi");
  expect(claudeStep("Write", { file_path: "a.ts" })).toBe("Editing a.ts");
});

test("an agent's plan turn reports its words, its work steps, its cost, and a plan limit with when it resets", async () => {
  const bin = join(tmp, "agent-bin"), login = join(tmp, "agent-login"), home = join(tmp, "agent-home"), report = join(tmp, "agent-report.json");
  for (const d of [bin, login, join(home, "skills", "s")]) mkdirSync(d, { recursive: true });
  const stub = join(tmp, "agent-claude.ts");
  const lines = (limit: boolean) => [
    { type: "system", subtype: "init", session_id: "s9" },
    { type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }, { type: "tool_use", id: "t2", name: "mcp__aidenhq__core__task_search", input: { query: "x" } }, { type: "tool_use", id: "t3", name: "mcp__aidenhq__core__task_get", input: { task: 9 } }, { type: "tool_use", id: "t4", name: "Bash", input: { command: "sleep 3600" } }, { type: "tool_use", id: "t5", name: "Edit", input: { file_path: "a.ts" } }] } },
    // Results come back as user events: a shell command that ended (even with an error) and an MCP success are progress; an MCP
    // error, an edit that failed (t5) and a command still running (t4: no result) are not.
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true }, { type: "tool_result", tool_use_id: "t2" }, { type: "tool_result", tool_use_id: "t3", is_error: true }, { type: "tool_result", tool_use_id: "t5", is_error: true }] } },
    ...(limit ? [{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000 } }] : []),
    limit ? { type: "result", subtype: "success", is_error: true, result: "You've hit your session limit", total_cost_usd: 0.4 } : { type: "result", subtype: "success", result: "All done.", total_cost_usd: 0.4 },
  ];
  stubClaude(bin, stub, `
for await (const _ of console) break;
await Bun.write(${JSON.stringify(report)}, JSON.stringify({ config: process.env.CLAUDE_CONFIG_DIR, argv: process.argv.slice(2) }));
const limit = process.argv.includes("--resume");
for (const l of (limit ? ${JSON.stringify(lines(true))} : ${JSON.stringify(lines(false))})) console.log(JSON.stringify(l));
`);
  const saved = { PATH: process.env.PATH, AIDENHQ_CLAUDE_LOGIN: process.env.AIDENHQ_CLAUDE_LOGIN };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.AIDENHQ_CLAUDE_LOGIN = login;
  const steps: string[] = [];
  const said: string[] = [];
  try {
    const o = { workdir: tmp, stateDir: home, resume: null, prompt: "go", deadline: new Date(Date.now() + 30_000), token: "tok", abort: new AbortController().signal, progress() {}, step: (s: string) => void steps.push(s), delta: (t: string) => void said.push(t), log() {} };
    expect(await claude.run(agentRun(), o)).toEqual({ exit: "done", final: "All done.", session: "s9", steps: 3, costUsd: 0.4 });
    expect(steps).toEqual(["Said: Looking.", "Running ls", "aidenhq · core__task_search: x"]);
    expect(said).toEqual(["Looking."]);
    expect(loadSession(home)).toBe("s9");
    const got = JSON.parse(readFileSync(report, "utf8"));
    expect(got.config).toBe(login);
    expect(got.argv[got.argv.indexOf("--plugin-dir") + 1]).toBe(join(home, "plugin"));
    const limited = await claude.run(agentRun(), { ...o, resume: "s9" });
    expect(limited).toMatchObject({ exit: "failed", error: "You've hit your session limit", resetAt: new Date(1_900_000_000_000).toISOString(), costUsd: 0.4 });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  // The kernel reads that error as the pause its run waits out.
  expect(planPause("You've hit your session limit", "2030-01-01T00:00:00.000Z")).toEqual({ kind: "quota", message: "You've hit your session limit", resetAt: "2030-01-01T00:00:00.000Z" });
  expect(planPause("Not logged in · Please run /login")?.kind).toBe("auth");
  expect(planPause("something else broke")).toBeUndefined();
});

test("an agent's plan run mounts the plan login, and none before a sign-in", () => {
  const state = join(tmp, "launcher-state");
  const spec = { kind: "session" as const, image: "img", token: "t", limits: { memoryMb: 1, cpus: 1, pids: 1 }, deadlineAt: new Date().toISOString(), sessionJson: agentRun() };
  const ctx = { state, runtime: "runc", network: "n", boxUrl: "http://box", user: "1000:1000", now: 0 };
  expect(() => runArgs("a1", 1, spec, ctx)).toThrow("claude_signed_out");
  mkdirSync(join(state, "claude-login"), { recursive: true });
  writeFileSync(join(state, "claude-login", ".credentials.json"), "{}");
  expect(runArgs("a1", 1, spec, ctx)).toContain(`${join(state, "claude-login")}:/claude-login`);
});

test("every session shares one package cache volume, and no bun or npm cache lives in the workspace", () => {
  const spec = { kind: "session" as const, image: "img", token: "t", limits: { memoryMb: 1, cpus: 1, pids: 1 }, deadlineAt: new Date().toISOString(), sessionJson: agentRun(), volume: "ws-0123456789ab" };
  const args = runArgs("a1", 1, { ...spec, sessionJson: { ...agentRun(), plan: undefined } }, { state: tmp, runtime: "runc", network: "n", boxUrl: "http://box", user: "1000:1000", now: 0 });
  expect(args).toContain(`${PKG_CACHE_VOLUME}:/aidenhq-cache`);
  expect(args).toContain("ws-0123456789ab:/workspace");
  expect(args).toContain("BUN_INSTALL_CACHE_DIR=/aidenhq-cache/bun");
  expect(args).toContain("npm_config_cache=/aidenhq-cache/npm");
  // A session the kernel marks `ownCache` (the owner's login, untrusted code) keeps its own cache.
  const plan = runArgs("a1", 1, { ...spec, sessionJson: { ...agentRun(), plan: undefined }, ownCache: true }, { state: tmp, runtime: "runc", network: "n", boxUrl: "http://box", user: "1000:1000", now: 0 });
  expect(plan.some((x) => x.includes("aidenhq-cache") || x.startsWith("BUN_INSTALL_CACHE_DIR"))).toBe(false);
});

// The trim script run for real on a workspace: ignored dependencies and build output and the home's caches go; tracked files,
// uncommitted changes, an ignored .env and the thread's home stay; the marker is left for the next run.
test("a closed task's trim drops regenerable files and keeps the checkout and its changes", () => {
  const ws = join(tmp, "trim-ws"), repo = join(ws, "repo");
  const sh = (cmd: string, cwd = repo) => { const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }); expect(r.status, r.stderr).toBe(0); };
  mkdirSync(repo, { recursive: true });
  sh("git init -q . && printf 'node_modules\ndist\ncoverage\ntarget\n.env\n' > .gitignore && mkdir -p src dist target coverage packages/a/node_modules/x node_modules/y && echo c > src/a.ts && echo b > coverage/c.json && echo d > dist/keep.js && echo S=2 > target/.env && echo n > packages/a/node_modules/x/i.js && echo n > node_modules/y/i.js && echo S=1 > .env && git add .gitignore src && git -c user.email=a@b -c user.name=n commit -qm c && echo wip >> src/a.ts && echo new > src/new.ts");
  sh("mkdir -p .aidenhq/home/.bun/install/cache .aidenhq/home/.npm .aidenhq/codex && echo z > .aidenhq/home/.bun/install/cache/p && echo t > .aidenhq/codex/thread", ws);
  sh(TRIM_SCRIPT.replaceAll("/workspace", ws), ws);
  const left = spawnSync("sh", ["-c", "find . -name .git -prune -o -type f -print | sort"], { cwd: ws, encoding: "utf8" }).stdout.trim().split("\n");
  expect(left).toEqual(["./.aidenhq/codex/thread", "./.aidenhq/trimmed", "./repo/.env", "./repo/.gitignore", "./repo/dist/keep.js", "./repo/src/a.ts", "./repo/src/new.ts", "./repo/target/.env"]);
  expect(readFileSync(join(repo, "src/a.ts"), "utf8")).toBe("c\nwip\n");
});

test("the shared cache is emptied only above its budget", () => {
  const dir = join(tmp, "cache");
  mkdirSync(join(dir, "bun"), { recursive: true });
  writeFileSync(join(dir, "bun", "pkg"), "x".repeat(5000));
  const run = (max: number) => spawnSync("sh", ["-c", capScript(max).replaceAll("/aidenhq-cache", dir)], { encoding: "utf8" }).status;
  expect([run(1e6), readdirSync(dir)]).toEqual([0, ["bun"]]);
  expect([run(100), readdirSync(dir)]).toEqual([0, []]);
});
