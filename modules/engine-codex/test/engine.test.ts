// engine-codex against a stand-in app-server (test/bin/codex): a comment mid-turn steers it, the turn's words are the final, token
// use is counted once per request (a resumed thread's replayed total is not), a comment it refuses mid-turn starts the next turn
// (the first turn's words a reply), and a stop keeps the comments codex never read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLine } from "../sdk/engine-io.ts";

const bin = join(import.meta.dirname, "..", "bin", "engine");
const read = (f: string) => { try { return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(ok(), "timed out"); };

function job(o: { session?: string; env?: Record<string, string> }) {
  const root = mkdtempSync(join(tmpdir(), "engine-codex-"));
  const [dir, state, work] = ["job", "state", "work"].map((d) => join(root, d));
  for (const d of [dir, state, work]) mkdirSync(d);
  writeFileSync(join(dir, "job.json"), JSON.stringify({ contract: "engine@1", job: "j", agent: "a", task: "t", prompt: "P", ...(o.session ? { session: o.session } : {}), model: { base_url: "http://gw/api/v1", token_env: "AIDENHQ_RUN_TOKEN", id: "m", effort: "high", api: "responses" }, mcp: [], env: [], limits: { timeout_s: 60 }, web: false, state, sandbox: { kind: "box", writable: [work], network: true } }));
  const log = join(root, "codex.log");
  const child = spawn(bin, [dir], { cwd: work, env: { ...process.env, PATH: `${join(import.meta.dirname, "bin")}:${process.env.PATH}`, FAKE_CODEX_LOG: log, ...o.env }, stdio: "ignore" });
  const exit = new Promise<number | null>((r) => child.on("exit", r));
  return { child, exit, state, events: () => read(join(dir, "events.jsonl")), calls: () => read(log), comment: (text: string) => appendLine(join(dir, "inbox.jsonl"), { t: "comment", from: "owner", text }) };
}
const running = (events: any[]) => events.some((e) => e.t === "progress" && e.steps?.some((s: any) => s.text === "Running make test"));

test("codex app-server: a comment steers the running turn, and a stop keeps the ones it never took", async () => {
  const a = job({ env: { FAKE_TURN_MS: "1500" } });
  writeFileSync(join(a.state, "pending.json"), JSON.stringify(["earlier"]));
  await until(() => running(a.events()));
  a.comment("mid");
  assert.equal(await a.exit, 0);
  const ev = a.events();
  assert.deepEqual(ev.find((e) => e.t === "session"), { t: "session", id: "thread-1" });
  assert.deepEqual(ev.filter((e) => e.t === "final"), [{ t: "final", text: "ok: earlier | P + steer: mid" }]);
  assert.deepEqual(ev.filter((e) => e.t === "usage"), [{ t: "usage", input: 60, cached: 40, output: 5, model: "m" }]);
  assert.deepEqual(ev.filter((e) => e.t === "turn").map((e) => e.busy), [true, false]);
  // The kept comment and the steer: each a step, so the kernel marks it seen.
  assert.deepEqual(ev.filter((e) => e.t === "progress").at(-1).steps.map((s: any) => s.text).sort(), ["Reading a new comment", "Reading a new comment", "Running make test"]);
  assert.deepEqual(JSON.parse(readFileSync(join(a.state, "pending.json"), "utf8")), []);
  const calls = a.calls();
  const argv = calls[0].argv as string[];
  assert.equal(argv[0], "app-server");
  for (const flag of ['web_search="disabled"', 'model_reasoning_effort="high"', 'approval_policy="never"']) assert.ok(argv.includes(flag), flag);
  assert.equal(calls.find((c) => c.method === "thread/start").params.model, "m");
  assert.deepEqual(calls.find((c) => c.method === "turn/steer").params.expectedTurnId, "turn-1");

  const c = job({ env: { FAKE_TURN_MS: "800", FAKE_NO_STEER: "1" } });
  await until(() => running(c.events()));
  c.comment("next");
  assert.equal(await c.exit, 0);
  const cev = c.events();
  assert.deepEqual(cev.filter((e) => e.t === "reply").map((e) => e.text), ["ok: P"]);
  assert.deepEqual(cev.filter((e) => e.t === "final").map((e) => e.text), ["ok: next"]);
  assert.deepEqual(cev.filter((e) => e.t === "turn").map((e) => e.busy), [true, false, true, false]);
  assert.equal(cev.filter((e) => e.t === "usage").length, 2);

  // Accepted by turn/steer but never read before the stop: still the next job's.
  const b = job({ session: "thread-1", env: { FAKE_TURN_MS: "20000", FAKE_STEER_UNREAD: "1" } });
  await until(() => running(b.events()));
  b.comment("late");
  await until(() => b.calls().some((x) => x.method === "turn/steer"));
  b.child.kill("SIGTERM");
  assert.equal(await b.exit, 143);
  assert.deepEqual(JSON.parse(readFileSync(join(b.state, "pending.json"), "utf8")), ["late"]);
  assert.ok(b.calls().some((c) => c.method === "turn/interrupt"));
  assert.ok(!b.events().some((e) => e.t === "usage" || e.t === "final"));
});
