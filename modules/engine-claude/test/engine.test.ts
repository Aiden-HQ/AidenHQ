// engine-claude against a stand-in claude (test/bin/claude): the one-turn engine passes the engine@1 kit and reports each
// result's cost; the command line carries the plan's flags and no gateway route; the session engine answers live input.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turn } from "../../../kernel/sdk/src/kit.ts";

const dir = join(import.meta.dirname, "..");
const env = { PATH: `${join(import.meta.dirname, "bin")}:${process.env.PATH}`, ANTHROPIC_BASE_URL: "http://gateway/api", CODEX_HOME: mkdtempSync(join(tmpdir(), "claude-home-")) };

test("claude: one turn, its cost reported, its session resumed", async () => {
  const argvFile = join(env.CODEX_HOME, "argv.json");
  const first = await turn(dir, { kind: "claude", bin: "bin/engine" }, { env: { ...env, FAKE_CLAUDE_ARGV: argvFile } });
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(first.events.find((e) => e.t === "usage"), { t: "usage", input: 15, cached: 100, output: 3, model: "kit-model", cost_usd: 0.42 });
  assert.equal((first.events.find((e) => e.t === "final") as { text: string }).text, "ok: Kit: answer ok.");
  const { args, env: seen } = JSON.parse(readFileSync(argvFile, "utf8"));
  for (const flag of ["-p", "--strict-mcp-config", "--system-prompt-file", "--mcp-config"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--setting-sources") + 1], "");
  assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");
  assert.ok(!args.includes("--bare"));
  // The kit's spec names its own state folder: that is the home, and no gateway route reaches claude.
  assert.match(seen.CLAUDE_CONFIG_DIR, /state$/);
  assert.equal(seen.ANTHROPIC_BASE_URL, null);
  const id = (first.events.find((e) => e.t === "session") as { id: string }).id;
  const second = await turn(dir, { kind: "claude", bin: "bin/engine" }, { env, session: id });
  assert.equal((second.events.find((e) => e.t === "session") as { id: string }).id, id);
});

test("claude-session: live input is a turn of its own, each with its reply and its own cost", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-session-"));
  const job = join(root, "lease", "job"), state = join(root, "state");
  mkdirSync(job, { recursive: true });
  mkdirSync(state);
  writeFileSync(join(job, "job.json"), JSON.stringify({ contract: "engine@1", job: "j", agent: "a", task: "t", prompt: "first", model: { base_url: "", token_env: "AIDENHQ_RUN_TOKEN", id: "sonnet", effort: "medium" }, mcp: [], env: [], limits: { timeout_s: 60 }, web: true, state, tools: { dir: join(state, "aidenhq-tools"), index: join(state, "aidenhq-tools", "README.md") }, budget_usd: 12, sandbox: { kind: "box", writable: [], network: true } }));
  writeFileSync(join(job, "inbox.jsonl"), `${JSON.stringify({ t: "comment", from: "owner", text: "second" })}\n`);
  const { spawn } = await import("node:child_process");
  const child = spawn(join(dir, "bin", "session"), [job], { env: { ...process.env, ...env, AIDENHQ_ENGINE_GROUP: "1" }, stdio: "ignore" });
  const events = () => { try { return readFileSync(join(job, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  for (let i = 0; i < 100 && events().filter((e) => e.t === "reply").length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  child.kill("SIGTERM");
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 143);
  assert.deepEqual(events().filter((e) => e.t === "reply").map((e) => e.text), ["ok: first", "ok: second"]);
  // Stopped between turns: a last turn that cost nothing, so the session's standing hold goes back.
  assert.deepEqual(events().filter((e) => e.t === "usage").map((e) => e.cost_usd), [0.42, 0.42, 0]);
  assert.ok(!events().some((e) => e.t === "final"));
});
