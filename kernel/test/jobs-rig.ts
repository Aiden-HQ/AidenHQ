// Jobs in the kernel (K7, jobs.ts): an admitted job's run followed to its end, its env, a comment mid-run, a stop, adoption across
// kernel processes (a restart by SIGUSR2, a SIGKILL, a run that died while no kernel ran), and the one entrance (POST /v1/jobs
// takes only an admitted wake). Every job runs in its agent's computer: here a stand-in `docker` (fixtures/docker.ts) runs the
// engine on the host with the box's paths mapped back; the real box is services/computer's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createJobs } from "../src/jobs.ts";
import { openFacts } from "../src/facts.ts";
import { admitAndRun } from "./fixtures/admitted.ts";

export const HOST = join(import.meta.dirname, "fixtures/jobs-host.ts");
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(what, ok, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const v = await ok(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}
// The stand-in docker, first on the PATH the kernel hands its docker client (and the jobs host inherits).
export const BIN = mkdtempSync(join(tmpdir(), "kernel-jobs-bin-"));
writeFileSync(join(BIN, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "fixtures/docker.ts")}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${BIN}:${process.env.PATH}`;

/**
 * A temp sandbox: work/tasks/<id> workspaces, engines (echo, slow until `release`, env dump), and `box()`: a box the launcher
 * made for task-1 (PEN-1) and agent-1.
 */
export function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "kernel-jobs-"));
  for (const d of ["work/tasks/PEN-1", "work/tasks/PEN-2", "state/logs", "secrets", "bin", "engines", "boxes"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "secrets/gateway_job_secret"), "s".repeat(32));
  const engine = (name, body) => {
    const f = join(dir, "engines", name);
    writeFileSync(f, `#!/usr/bin/env node\nimport { appendFileSync, existsSync, readFileSync } from "node:fs";\nimport { dirname, join } from "node:path";\nconst dir = process.argv[2];\nconst spec = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));\nconst emit = (ev) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify(ev) + "\\n");\n${body}\n`);
    chmodSync(f, 0o755);
    return f;
  };
  const slow = engine("slow.mjs", `emit({ t: "session", id: "slow-1" });\nlet n = 0;\nwhile (!existsSync(join(dir, "..", "..", "..", "state", "logs", "release"))) { emit({ t: "progress", text: "step " + n++ }); await new Promise((r) => setTimeout(r, 100)); }\nemit({ t: "final", text: "released after " + n });`);
  const envdump = engine("env.mjs", `emit({ t: "final", text: JSON.stringify(process.env) });`);
  // An engine whose program isn't installed: it exits 127, as a shell does for a command it can't find.
  const missing = engine("missing.mjs", `import { spawnSync } from "node:child_process";\nconst r = spawnSync("aidenhq-no-such-program", [], { stdio: "inherit" });\nprocess.exit(r.error?.code === "ENOENT" ? 127 : 1);`);
  // Engines whose reply carries model-format sentinels as literal text, as a tokenizer or chat template can leak them.
  const sentinel = engine("sentinel.mjs", `emit({ t: "final", text: "<begin\u2581of\u2581sentence>Attention: x<|im_end|>" });`);
  const sentinelsOnly = engine("sentinels-only.mjs", `emit({ t: "final", text: "<\uff5cbegin\u2581of\u2581sentence\uff5c>\u200b<|endoftext|>" });`);
  const quoted = engine("quoted.mjs", `emit({ t: "final", text: "The marker is " + String.fromCharCode(96) + "<|im_end|>" + String.fromCharCode(96) + "." });`);
  // An engine that dies at start on stderr, as Codex does resuming a session its home doesn't have.
  const dies = engine("dies.mjs", `console.log(JSON.stringify({ type: "noise" }));\nconsole.error("Error: thread/resume failed: no rollout found for thread id s-gone; OPENROUTER_API_KEY=sk-or-v1-abc123 Bearer sk-or-v1-def456 run ahqj_body.sig");\nprocess.exit(1);`);
  // An engine that answers and is then killed by its box: a final is recorded before the non-zero exit.
  const killed = engine("killed.mjs", `emit({ t: "final", text: "the answer was said" });\nprocess.exit(137);`);
  // An engine SIGKILLed inside its box: no stderr line at all, only the exit status 137.
  const sigkill = engine("sigkill.mjs", `process.exit(137);`);
  // An engine that answers, waits to be let go, then is killed at 137: what a run killed after its own task_finish looks like.
  const killAfter = engine("kill-after.mjs", `while (!existsSync(join(dir, "..", "..", "..", "state", "logs", "release"))) await new Promise((r) => setTimeout(r, 25));\nprocess.exit(137);`);
  // The same, but it wrote its answer first: the kill's line follows that answer, never standing in for it.
  const killAfterAnswer = engine("kill-after-answer.mjs", `emit({ t: "final", text: "the work is done" });\nwhile (!existsSync(join(dir, "..", "..", "..", "state", "logs", "release"))) await new Promise((r) => setTimeout(r, 25));\nprocess.exit(137);`);
  // An engine whose JSON output (its stdout) quotes the exec's WaitPID line, then exits 128 for its own unrelated error: no kill.
  const quotedWaitPid = engine("quoted-waitpid.mjs", `console.log(JSON.stringify({ type: "item.completed", text: 'urpc method "containerManager.WaitPID" failed: EOF' }));\nconsole.error("the engine failed with status 128");\nprocess.exit(128);`);
  // The same, but its answer was NO_REPLY: the kill's diagnosis must not turn its deliberate silence into words.
  const quietKillAfter = engine("quiet-kill-after.mjs", `emit({ t: "final", text: "NO_REPLY" });\nwhile (!existsSync(join(dir, "..", "..", "..", "state", "logs", "release"))) await new Promise((r) => setTimeout(r, 25));\nprocess.exit(137);`);
  // A SIGKILL after the run spoke (as a Claude run's text, no tool call, and no step): it acted, so the kill is a failure.
  const sigkillSaid = engine("sigkill-said.mjs", `emit({ t: "progress", text: "Looking at the failing test" });\nawait new Promise((r) => setTimeout(r, 150));\nprocess.exit(137);`);
  // The same, with only a plan (`TodoWrite`): also no step.
  const sigkillPlan = engine("sigkill-plan.mjs", `emit({ t: "progress", plan: [{ step: "read the test", done: false }] });\nawait new Promise((r) => setTimeout(r, 150));\nprocess.exit(137);`);
  // A run that answered and was then OOM-killed at 128: its exec's WaitPID EOF sits in the log beside its final.
  const oomAfter = engine("oom-after.mjs", `emit({ t: "final", text: "the answer was said" });\nconsole.error('Failed (exit code 128): waiting on pid 19: waiting on PID 19 in sandbox "box-1": urpc method "containerManager.WaitPID" failed: EOF');\nprocess.exit(128);`);
  // A run whose docker exec died with 128 and the bare WaitPID EOF in its log, as the sandbox's OOM kill surfaced.
  const oom = engine("oom.mjs", `console.error('Failed (exit code 128): waiting on pid 19: waiting on PID 19 in sandbox "box-1": urpc method "containerManager.WaitPID" failed: EOF');\nprocess.exit(128);`);
  // An engine that returns 128 itself, with no exec wait EOF: its own error, never a sandbox kill.
  const plain128 = engine("plain-128.mjs", `console.error("the engine failed with status 128");\nprocess.exit(128);`);
  // A run that reports its steps (as a real engine's tool calls do) and is then OOM-killed: what the message must quote.
  const burst = engine("burst.mjs", `emit({ t: "progress", steps: [{ at: "2026-12-03T17:34:00Z", kind: "tool", text: "read kernel/src/jobs.ts" }, { at: "2026-12-03T17:35:40Z", kind: "tool", text: "write /tmp/hs/probe.test.ts" }, { at: "2026-12-03T17:35:50Z", kind: "tool", text: "run bun test /tmp/hs/probe.test.ts" }] });\nconsole.error('Failed (exit code 128): waiting on pid 19: urpc method "containerManager.WaitPID" failed: EOF');\nprocess.exit(128);`);
  // An engine whose own final line is the exec's closed-stdin error, then exits 128 as the run's box dies at its memory cap.
  const closed = engine("closed.mjs", `emit({ t: "final", text: "write_stdin failed: stdin is closed for this session" });\nprocess.exit(128);`);
  // A run whose docker exec lost its daemon mid-turn (dockerd restarted): it had said something, then Docker's own error.
  const daemon = engine("daemon.mjs", `emit({ t: "final", text: "working on it" });\nconsole.error("Error response from daemon: No such exec instance: 2eeaa37a");\nprocess.exit(1);`);
  // The same Docker line at the head of a long log, more than a tail's 64 KB before its end.
  const daemonHead = engine("daemon-head.mjs", `console.error("Error response from daemon: No such exec instance: 4a4766e2");\nfor (let i = 0; i < 20000; i++) console.log(JSON.stringify({ type: "item.completed", i }));\nprocess.exit(1);`);
  const near = engine("near.mjs", `console.error("codex failed: error during connect: No such exec instance in the tool's sandbox");\nprocess.exit(1);`);
  // A session's three turns, once released: each a reply with its turn's bounds (epoch ms from 1.7e12, a second apart).
  const turns = engine("turns.mjs", `while (!existsSync(join(dir, "..", "..", "..", "state", "logs", "release"))) await new Promise((r) => setTimeout(r, 50));\nfor (const i of [0, 1, 2]) emit({ t: "reply", id: "prt_" + i, text: "turn " + i, start: 1.7e12 + i * 1000, end: 1.7e12 + (i + 1) * 1000, reads: i === 1 ? ["c-1", "not a comment id!"] : [] });\nemit({ t: "final", text: "" });`);
  // A session engine that reports its own turn boundary: not busy while it waits, busy while it answers.
  const boundary = engine("boundary.mjs", `emit({ t: "session", id: "live-1" });\nemit({ t: "turn", busy: false });\nawait new Promise((r) => setTimeout(r, 1200));\nemit({ t: "turn", busy: true });\nawait new Promise((r) => setTimeout(r, 2000));\nemit({ t: "turn", busy: false });\nemit({ t: "final", text: "done" });`);
  const engines = {
    boundary: { module: "test", dir: join(dir, "engines"), bin: boundary, kind: "boundary", box: true },
    turns: { module: "test", dir: join(dir, "engines"), bin: turns, kind: "turns", box: true },
    dies: { module: "test", dir: join(dir, "engines"), bin: dies, kind: "dies", box: true },
    oom: { module: "test", dir: join(dir, "engines"), bin: oom, kind: "oom", box: true },
    oomAfter: { module: "test", dir: join(dir, "engines"), bin: oomAfter, kind: "oomAfter", box: true },
    plain128: { module: "test", dir: join(dir, "engines"), bin: plain128, kind: "plain128", box: true },
    closed: { module: "test", dir: join(dir, "engines"), bin: closed, kind: "closed", box: true },
    burst: { module: "test", dir: join(dir, "engines"), bin: burst, kind: "burst", box: true },
    daemon: { module: "test", dir: join(dir, "engines"), bin: daemon, kind: "daemon", box: true },
    daemonHead: { module: "test", dir: join(dir, "engines"), bin: daemonHead, kind: "daemonHead", box: true },
    near: { module: "test", dir: join(dir, "engines"), bin: near, kind: "near", box: true },
    killed: { module: "test", dir: join(dir, "engines"), bin: killed, kind: "killed", box: true },
    sigkill: { module: "test", dir: join(dir, "engines"), bin: sigkill, kind: "sigkill", box: true },
    killAfter: { module: "test", dir: join(dir, "engines"), bin: killAfter, kind: "killAfter", box: true },
    quietKillAfter: { module: "test", dir: join(dir, "engines"), bin: quietKillAfter, kind: "quietKillAfter", box: true },
    killAfterAnswer: { module: "test", dir: join(dir, "engines"), bin: killAfterAnswer, kind: "killAfterAnswer", box: true },
    quotedWaitPid: { module: "test", dir: join(dir, "engines"), bin: quotedWaitPid, kind: "quotedWaitPid", box: true },
    sigkillSaid: { module: "test", dir: join(dir, "engines"), bin: sigkillSaid, kind: "sigkill-said", box: true },
    sigkillPlan: { module: "test", dir: join(dir, "engines"), bin: sigkillPlan, kind: "sigkill-plan", box: true },
    echo: { module: "engine-echo", dir: "fixtures/engine-echo", bin: "fixtures/engine-echo/bin/engine", kind: "echo", live_input: true, box: true },
    slow: { module: "test", dir: join(dir, "engines"), bin: slow, kind: "slow", box: true },
    env: { module: "test", dir: join(dir, "engines"), bin: envdump, kind: "env", box: true },
    sentinel: { module: "test", dir: join(dir, "engines"), bin: sentinel, kind: "sentinel", box: true },
    sentinelsOnly: { module: "test", dir: join(dir, "engines"), bin: sentinelsOnly, kind: "sentinelsOnly", box: true },
    quoted: { module: "test", dir: join(dir, "engines"), bin: quoted, kind: "quoted", box: true },
    missing: { module: "test", dir: join(dir, "engines"), bin: missing, kind: "missing", box: true },
  };
  writeFileSync(join(dir, "engines.json"), JSON.stringify(engines));
  const cfg = {
    workDir: join(dir, "work"), stateDir: join(dir, "state"), logsDir: join(dir, "state/logs"),
    secretsDir: join(dir, "secrets"), enginesFile: join(dir, "engines.json"), gatewayUrl: "http://127.0.0.1:8201", boxGatewayUrl: "http://10.231.2.1:8200", boxDir: join(dir, "boxes"),
    timeout_minutes: 2,
  };
  writeFileSync(join(dir, "sandbox.json"), JSON.stringify(cfg));
  let n = 0;
  /** A box the launcher made for this task's job, running `kind`'s module. */
  const box = (kind = "echo") => {
    const container = `aidenhq-computer-k${++n}`;
    const outDir = join(cfg.boxDir, container), envFile = join(cfg.boxDir, `${container}.env`);
    mkdirSync(outDir);
    writeFileSync(envFile, "AIDENHQ_RUN_TOKEN=ahqj_x.sig\nHOME=/workspace/.aidenhq/home\n");
    writeFileSync(join(cfg.boxDir, `${container}.box.json`), JSON.stringify({ workspace: join(cfg.workDir, "tasks", "PEN-1"), outDir, engineDir: engines[kind]?.dir ?? "" }));
    return { container, envFile, outDir };
  };
  return { dir, cfg, box };
}
export const inProcess = (cfg, cp = {}, mayDispatch = (module, agent) => module === "acme-dispatch" && agent === "agent-1", inspect = async () => undefined) => {
  const db = new DatabaseSync(":memory:");
  const facts = openFacts(db);
  const jobs = createJobs({
    db, cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch, facts, agentKey: () => "acme-crew", inspect,
    cp: { task: async (id) => ({ id, identifier: id === "task-2" ? "PEN-2" : "PEN-1", assigneeAgentId: "agent-1", status: "todo" }), ...cp },
  });
  /** An admitted job of `kind` for task-1, started in a box made for it. */
  return Object.assign(jobs, { db, facts, run: (sb, kind = "echo", box = sb.box(kind)) => admitAndRun(db, jobs, sb.cfg, box, kind) });
};
export const finished = (jobs, id) => until(`job ${id} to end`, async () => { const v = await jobs.get("acme-dispatch", id); return v.state !== "running" && v; });
