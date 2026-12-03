// Jobs in the kernel (K7, jobs.ts): an admitted job's run followed to its end, its env, a comment mid-run, a stop, adoption across
// kernel processes (a restart by SIGUSR2, a SIGKILL, a run that died while no kernel ran), and the one entrance (POST /v1/jobs
// takes only an admitted wake). Every job runs in its agent's computer: here a stand-in `docker` (fixtures/docker.ts) runs the
// engine on the host with the box's paths mapped back; the real box is services/computer's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boxFailure, createJobs, firstError, stripSentinels, writeLastMessage } from "../src/jobs.ts";
import { hostCgroupMemory } from "../src/boxes.ts";
import { hasToolMarkup, sanitizeReply } from "../sdk/src/model-text.ts";
import { openFacts } from "../src/facts.ts";
import { admitAndRun } from "./fixtures/admitted.ts";
import { quietRun } from "../src/quiet.ts";

const HOST = join(import.meta.dirname, "fixtures/jobs-host.ts");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const v = await ok(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}
// The stand-in docker, first on the PATH the kernel hands its docker client (and the jobs host inherits).
const BIN = mkdtempSync(join(tmpdir(), "kernel-jobs-bin-"));
writeFileSync(join(BIN, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "fixtures/docker.ts")}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${BIN}:${process.env.PATH}`;

/**
 * A temp sandbox: work/tasks/<id> workspaces, engines (echo, slow until `release`, env dump), and `box()`: a box the launcher
 * made for task-1 (PEN-1) and agent-1.
 */
function sandbox() {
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
  // A run whose docker exec died with 128 and the bare WaitPID EOF in its log, as the sandbox's OOM kill surfaced (#2525).
  const oom = engine("oom.mjs", `console.error('Failed (exit code 128): waiting on pid 19: waiting on PID 19 in sandbox "box-1": urpc method "containerManager.WaitPID" failed: EOF');\nprocess.exit(128);`);
  // A run whose docker exec lost its daemon mid-turn (dockerd restarted): it had said something, then Docker's own error.
  const daemon = engine("daemon.mjs", `emit({ t: "final", text: "working on it" });\nconsole.error("Error response from daemon: No such exec instance: 2eeaa37a");\nprocess.exit(1);`);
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
    daemon: { module: "test", dir: join(dir, "engines"), bin: daemon, kind: "daemon", box: true },
    near: { module: "test", dir: join(dir, "engines"), bin: near, kind: "near", box: true },
    killed: { module: "test", dir: join(dir, "engines"), bin: killed, kind: "killed", box: true },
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
const inProcess = (cfg, cp = {}, mayDispatch = (module, agent) => module === "acme-dispatch" && agent === "agent-1", inspect = async () => undefined, cgroupRoot, cgroup) => {
  const db = new DatabaseSync(":memory:");
  const facts = openFacts(db);
  const jobs = createJobs({
    db, cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch, facts, agentKey: () => "acme-crew", inspect,
    // The box's own cgroup facts: the test's probe, else the host cgroupfs rooted at the test's folder (as a real exited container).
    ...(cgroup ? { cgroup } : cgroupRoot ? { cgroup: async (box) => hostCgroupMemory(box.container, cgroupRoot) } : {}),
    cp: { task: async (id) => ({ id, identifier: id === "task-2" ? "PEN-2" : "PEN-1", assigneeAgentId: "agent-1", status: "todo" }), ...cp },
  });
  /** An admitted job of `kind` for task-1, started in a box made for it. */
  return Object.assign(jobs, { db, facts, run: (sb, kind = "echo", box = sb.box(kind)) => admitAndRun(db, jobs, sb.cfg, box, kind) });
};
const finished = (jobs, id) => until(`job ${id} to end`, async () => { const v = await jobs.get("acme-dispatch", id); return v.state !== "running" && v; });

test("a job runs for its task, in its workspace, and reports its end: final words, session, usage", async () => {
  const sb = sandbox();
  const { cfg } = sb;
  const jobs = inProcess(cfg);
  const j = jobs.run(sb);
  assert.equal(j.state, "running");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "done");
  assert.equal(v.exit, 0);
  assert.equal(v.final, "hello there");
  assert.equal(v.session, `echo-${j.dir.split("/").pop()}`);
  assert.deepEqual(v.usage, { input: 11, cached: 0, output: 11 });
  assert.match(v.progress.said, /^echo: hello there/);
  const spec = JSON.parse(readFileSync(join(j.dir, "job.json"), "utf8"));
  assert.equal(spec.contract, "engine@1");
  assert.equal(spec.task, "task-1");
  assert.deepEqual([spec.sandbox.kind, spec.model.token_env, spec.model.base_url, spec.mcp], ["box", "AIDENHQ_RUN_TOKEN", "http://10.231.2.1:8200/api/v1", []]);
  assert.equal(j.dir, join(cfg.boxDir, j.dir.split("/").at(-2), "job"), "its job dir is in the box's out folder");
  assert.ok(readFileSync(j.log, "utf8").includes(join(cfg.workDir, "tasks/PEN-1")));
  assert.equal((await jobs.get("other-module", j.id).catch((e) => e)).status, 404, "another module never sees it");
});

// #2563: a failed run's box is inspected and its own cgroup read, so the message names the cgroup path, its memory.max and the
// oom_kill/oom_group counter that fired — not the container's configured HostConfig.Memory. The container has exited, so the probe
// reads the host cgroupfs its id names; its configured cap (12 GB here, a stale number) is said only as configuration.
test("a job whose box was OOM-killed says so with its cgroup's path, memory.max and oom_kill, not HostConfig.Memory", async (t) => {
  const sb = sandbox();
  const inspected = [];
  // The host cgroupfs the probe reads when the container exited: `<root>/system.slice/docker-<id>.scope/memory.*`.
  const cgroupRoot = mkdtempSync(join(tmpdir(), "kernel-cgroup-"));
  t.after(() => rmSync(cgroupRoot, { recursive: true, force: true }));
  const jobs = inProcess(sb.cfg, {}, undefined, async (box) => {
    inspected.push(box.container);
    const cg = join(cgroupRoot, "system.slice", `docker-${box.container}.scope`);
    mkdirSync(cg, { recursive: true });
    writeFileSync(join(cg, "memory.max"), "6442450944\n");
    writeFileSync(join(cg, "memory.peak"), "3221225472\n");
    writeFileSync(join(cg, "memory.current"), "1073741824\n");
    writeFileSync(join(cg, "memory.events"), "low 0\nhigh 0\nmax 0\noom 4\noom_kill 1\noom_group 1\n");
    return { OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888 };
  }, cgroupRoot);
  const v = await finished(jobs, jobs.run(sb, "oom").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 128);
  assert.equal(inspected.length, 1, "the failed job's box is inspected once");
  assert.match(v.final, /out of memory/);
  assert.match(v.final, new RegExp(`${cgroupRoot}\/system\\.slice\/docker-aidenhq-computer-.*\\.scope`), "the cgroup path is named");
  assert.match(v.final, /memory\.max 6 GB/, "the enforcing memory.max, not the configured 12 GB");
  assert.match(v.final, /oom_kill 1, oom_group_kill 1|oom_kill 1, oom_group 1/);
  assert.match(v.final, /in this run|since the container started/, "a window is named");
  assert.match(v.final, /the configured cap is 12 GB|HostConfig\.Memory/, "the configured cap is labelled as configuration");
  assert.doesNotMatch(v.final, /WaitPID/, "the exec's bare EOF is not the failure text");
  assert.match(readFileSync(`${v.log}.last.md`, "utf8"), /oom_kill 1/);
});

// No cgroup can be read (a box whose cgroupfs is gone): the message says only the configured cap, and says it is configuration.
test("a job whose box reports no cgroup says the configured cap is HostConfig.Memory, not the enforcing one", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 12884901888 }), undefined, async () => undefined);
  const v = await finished(jobs, jobs.run(sb, "oom").id);
  assert.equal(v.state, "failed");
  assert.match(v.final, /killed the run's process \(exit 128\)/);
  assert.match(v.final, /12 GB/, "the configured cap is named");
  assert.match(v.final, /HostConfig\.Memory/, "and labelled as configuration");
  assert.match(v.final, /not read from any cgroup counter/, "never as the cap that killed the run");
});

test("a job whose box is healthy quotes its log's own error", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, ExitCode: 1, Error: "", Status: "exited", Memory: 6442450944 }));
  const v = await finished(jobs, jobs.run(sb, "dies").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 1);
  assert.match(v.final, /^The job failed: Error: thread\/resume failed/);
  assert.doesNotMatch(v.final, /out of memory/);
});

test("a run whose exec lost the Docker daemon ends lost, so dispatch resumes it; its own error stays failed", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 0 }));
  assert.equal((await finished(jobs, jobs.run(sb, "daemon").id)).state, "lost");
  assert.equal((await finished(jobs, jobs.run(sb, "dies").id)).state, "failed");
  assert.equal((await finished(jobs, jobs.run(sb, "near").id)).state, "failed", "an engine's own connection error is its failure");
});

// A warm box whose container is still running (a stale OOM flag, ExitCode 0) and whose exec was killed: the bare WaitPID EOF is
// never the message; the run's own 137 and its cgroup's counters are. This is a shared (lease) box, so the text says the peak is
// every session's and names this run's process group.
test("a killed run on a live shared box names the kill, its cgroup counters and the shared box, not the exec's WaitPID EOF", async () => {
  const sb = sandbox();
  const read = { path: "/sys/fs/cgroup/system.slice/docker-stand.scope", max: 12884901888, peak: 9 * 1024 ** 3, current: 2 * 1024 ** 3, oomKill: 1, oomGroup: 1, window: "run" as const, since: Date.parse("2026-12-03T13:00:00Z"), shared: true, pgid: "77" };
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: true, ExitCode: 0, Error: "", Status: "running", Memory: 12884901888 }), undefined, async () => read);
  const v = await finished(jobs, jobs.run(sb, "oom").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 128, "the run's own exit, not the container's");
  assert.match(v.final, /killed the run's process \(exit 128\)/);
  assert.match(v.final, /memory\.max 12 GB/);
  assert.match(v.final, /oom_kill 1, oom_group 1/);
  assert.match(v.final, /this is a shared box, so the peak and counters are every session in it, and this run was process group 77/);
  assert.doesNotMatch(v.final, /WaitPID/);
  assert.doesNotMatch(v.final, /out of memory/, "a stale OOM flag on a running box is not this run's OOM");
});

// An engine's own final words stay its reply; the box's diagnosis only fills a failure that said nothing.
test("an engine's final message survives its box's OOM diagnosis", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888 }));
  const v = await finished(jobs, jobs.run(sb, "killed").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 137);
  assert.equal(v.final, "the answer was said", "the engine's reply is kept, never replaced by the box's diagnosis");
});

test("a run starts the per-run sampler in the box once, in its job folder, and stops it at the run's end", async () => {
  const sb = sandbox();
  const launched: string[][] = [];
  const db = new DatabaseSync(":memory:");
  const jobs = createJobs({
    db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: () => true,
    boxExec: async (_box, argv) => { launched.push(argv); return { code: 0, out: "" }; },
    cp: { task: async (id) => ({ id, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) },
  });
  db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, identifier) VALUES ('j-sampler', 'acme-dispatch', 'agent-1', 'task-1', 'echo', 0, '', '', ?, '[]', 0, 0, 'admitted', ?, 'PEN-1')").run(Date.now(), JSON.stringify({ engine: "echo", model: "", effort: "", web: true }));
  const j = jobs.runAdmitted("j-sampler", { box: sb.box("echo"), worktree: join(sb.cfg.workDir, "tasks", "PEN-1"), prompt: "hello there", label: "PEN-1" });
  const v = await finished(jobs, j.id);
  const starts = launched.filter((argv) => argv.join(" ").includes("memory-samples.jsonl"));
  assert.equal(starts.length, 1, "one sampler started, not one per tick");
  // The script samples the box's top processes by RSS every 5s into this run's out folder, and stops on the run's end marker.
  const script = starts[0]!.at(-1)!;
  assert.ok(script.includes("sleep 1"), "waits between samples");
  assert.match(script, new RegExp(`${j.dir.split("/").at(-1)}`), "into the job's own out folder");
  assert.match(script, /cgroup\.procs/, "narrows to the cgroup's members");
  assert.match(script, /VmRSS/, "reads each process's resident size");
  assert.match(script, /\.memory-samples\.stop/, "watches the stop marker");
  assert.ok(existsSync(join(j.dir, ".memory-samples.stop")), "the run's end wrote the stop marker");
  assert.equal(v.state, "done", "and the run ended normally");
});

test("a killed job's failure reads the run's sampler record from the job folder and names the top process", async (t) => {
  const sb = sandbox();
  // The box's end reading: still-live processes only (the hog is gone), so the sampler's line is the one that names it.
  const end = { path: "/sys/fs/cgroup/system.slice/docker-abc.scope", max: 12884901888, oomKill: 1, oomGroup: 1, processes: [{ pid: 9, pgrp: 9, comm: "bash", rss: 1024 ** 2, cmdline: "bash" }] };
  const jobs = inProcess(sb.cfg, {}, undefined,
    async () => ({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888 }),
    undefined, async () => end);
  const j = jobs.run(sb, "oom");
  // The sampler writes into the job's folder in the box's out folder (the job dir), as the shipped loop does: pid, command, size.
  writeFileSync(join(j.dir, ".memory-samples.jsonl"), JSON.stringify({ at: 1_796_000_000, processes: [
    { pid: 4242, ppid: 41, pgrp: 41, comm: "opencode", rss: 8 * 1024 ** 3, hwm: 8 * 1024 ** 3, cmdline: "opencode --serve /workspace/repo" },
    { pid: 4243, ppid: 4242, pgrp: 41, comm: "node", rss: 3 * 1024 ** 3, hwm: 3 * 1024 ** 3, cmdline: "node worker.mjs" },
  ] }) + "\n");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "failed");
  assert.match(v.final, /from the run's last sample \(2 listed processes\), the largest process was pid 4242 \(opencode\), RSS 8 GB, opencode --serve \/workspace\/repo/);
  assert.doesNotMatch(v.final, /pid 9/, "the end read's live process is not the top when the sample names the hog");
  assert.match(readFileSync(`${v.log}.last.md`, "utf8"), /pid 4242 \(opencode\)/, "the recorded last message names it too");
});

test("a box with no shell skips the sampler and says so in the log, never failing the run", async () => {
  const sb = sandbox();
  // A `boxExec` that refuses a shell (a box without one): `startSampler` gets no shell and reports it, and the run still runs.
  const db = new DatabaseSync(":memory:");
  const jobs = createJobs({
    db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: () => true,
    boxExec: async () => ({ code: 127, out: "sh: not found" }),
    cp: { task: async (id) => ({ id, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) },
  });
  db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, identifier) VALUES ('j-noshell', 'acme-dispatch', 'agent-1', 'task-1', 'echo', 0, '', '', ?, '[]', 0, 0, 'admitted', ?, 'PEN-1')").run(Date.now(), JSON.stringify({ engine: "echo", model: "", effort: "", web: true }));
  const j = jobs.runAdmitted("j-noshell", { box: sb.box("echo"), worktree: join(sb.cfg.workDir, "tasks", "PEN-1"), prompt: "hello there", label: "PEN-1" });
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "done", "a box without a shell still runs");
  assert.match(readFileSync(v.log, "utf8"), /memory sampler could not start \(the box has no shell\)/, "and says the sampler was skipped");
});

test("boxFailure with no cgroup reading names only the configured cap, labelled as configuration (HostConfig.Memory)", () => {
  // #2563: with no cgroup counter, the container's configured cap is all the box has. It is said as the *configured* one, never as
  // the cap that killed the run.
  assert.equal(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888 }, 137, true),
    "the sandbox (OOM-killed) ran out of memory and killed the run's process: the configured cap 12 GB (HostConfig.Memory), not read from any cgroup counter; the run's work is not a verdict on the task");
  assert.equal(boxFailure({ OOMKilled: false, ExitCode: 1, Error: "", Status: "exited", Memory: 6442450944 }, 1, false), "", "a healthy box says nothing");
  assert.equal(boxFailure({ OOMKilled: false, ExitCode: 137, Error: "", Status: "exited", Memory: 6442450944 }, 137, true),
    "the sandbox killed the run's process (exit 137): the configured cap 6 GB (HostConfig.Memory), not read from any cgroup counter; the run's work is not a verdict on the task");
  assert.equal(boxFailure({ OOMKilled: false, ExitCode: 1, Error: "exit status 2", Status: "exited", Memory: 0 }, 1, false), "the sandbox's container reported: exit status 2");
  // A warm box's OOM flag survives its earlier run: a container still running is not this run's OOM kill.
  assert.equal(boxFailure({ OOMKilled: true, ExitCode: 0, Error: "", Status: "running", Memory: 6442450944 }, 1, false), "", "a stale flag on a live box is not this run's cause");
  // A long-lived box whose exec was killed keeps running with ExitCode 0: the run's own 137 says the kill, not the container. An
  // engine that returned 128 itself (no exec wait EOF) is no kill: the log's own error stands.
  assert.match(boxFailure({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 6442450944 }, 137, true), /killed the run's process \(exit 137\): the configured cap 6 GB/);
  assert.equal(boxFailure({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 6442450944 }, 128, false), "", "a plain 128 is not a sandbox kill");
  assert.match(boxFailure({ OOMKilled: false, ExitCode: 137, Error: "", Status: "exited", Memory: 0 }, 137, true), /^the sandbox killed the run's process \(exit 137\);/, "no config at all: the kill alone");
});

test("boxFailure with the box's cgroup reading names its path, memory.max and the oom_kill/oom_group counter that fired", () => {
  // #2563: the enforcing cgroup, read from the box, is the fact; a configured cap (12 GB here) that differs is said as configured.
  const read = { path: "/sys/fs/cgroup/system.slice/docker-abc.scope", max: 6442450944, peak: 3 * 1024 ** 3, current: 1024 ** 3, oomKill: 1, oomGroup: 1, window: "run" as const, since: Date.parse("2026-12-03T13:22:00Z") };
  assert.equal(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888, cgroup: read }, 137, true),
    "the sandbox (OOM-killed) ran out of memory and killed the run's process: the sandbox's cgroup /sys/fs/cgroup/system.slice/docker-abc.scope (memory.max 6 GB) recorded oom_kill 1, oom_group 1 in this run (since 2026-12-03T13:22:00Z), peak 3 GB (the configured cap is 12 GB); the run's work is not a verdict on the task");
  // A killed run whose cgroup recorded no OOM kill still names the cgroup it died in, and the counters as zeros.
  const noKill = boxFailure({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 6442450944, cgroup: { ...read, oomKill: 0, oomGroup: 0, peak: 1024 ** 3 } }, 137, true);
  assert.match(noKill, /^the sandbox killed the run's process \(exit 137\): the sandbox's cgroup \/sys\/fs\/cgroup\/system\.slice\/docker-abc\.scope \(memory\.max 6 GB\) recorded oom_kill 0, oom_group 0 in this run/);
  assert.doesNotMatch(noKill, /HostConfig\.Memory/, "a cgroup reading never falls back to configuration");
  // A lifetime reading (no start snapshot) is labelled cumulative since the container started, never as this run's.
  assert.match(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0, cgroup: { ...read, window: undefined, since: undefined, peak: 4 * 1024 ** 3 } }, 137, true), /recorded oom_kill 1, oom_group 1 cumulatively since the container started, peak 4 GB/);
  // In a run window the peak is unknown (a high-water mark cannot be differenced); the box's lifetime peak is said as such.
  assert.match(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0, cgroup: { ...read, peak: undefined, peakSinceStart: 5 * 1024 ** 3 } }, 137, true), /in this run \(since [^)]+\), peak 5 GB cumulatively since the container started/);
  // A shared (standing) box says the peak is every session's, and names this run's process group when it has one.
  assert.match(boxFailure({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 0, cgroup: { ...read, shared: true, pgid: "4242" } }, 137, true),
    /this is a shared box, so the peak and counters are every session in it, and this run was process group 4242/);
  // `memory.max max` (an unlimited cgroup) is said as no limit, not as 0 bytes.
  assert.match(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0, cgroup: { ...read, max: 0 } }, 137, true), /memory\.max max \(no limit\)/);
  // An ancestor slice tighter than the box's own memory.max is named as the effective limit: the cap that killed the run.
  assert.match(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888,
    cgroup: { ...read, max: 6442450944, maxAt: "/sys/fs/cgroup/system.slice" } }, 137, true),
    /memory\.max 6 GB \(the tighter limit, from ancestor \/sys\/fs\/cgroup\/system\.slice\)/);
  // An in-box reading could not walk ancestors: its cap is said as the box's own, never as the effective limit.
  assert.match(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0,
    cgroup: { ...read, max: 12884901888, ancestorsUnread: true } }, 137, true),
    /memory\.max 12 GB \(the box's own limit; its ancestor slices were not read\)/);
  // A cgroup whose files can't be read says so; it is not filled from the configured cap.
  const unreadable = boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888, cgroup: { path: "/sys/fs/cgroup/x", unreadable: ["memory.max", "memory.events"] } }, 137, true);
  assert.match(unreadable, /memory\.max unreadable/);
  assert.match(unreadable, /oom_kill unreadable, oom_group unreadable/);
  assert.doesNotMatch(unreadable, /not read from any cgroup counter/, "a path was read: the config fallback's wording is not used");
});

test("boxFailure names the top process a burst's sampler recorded: its pid, command and size, with the command line redacted", () => {
  // The kill's process is gone by the time the box is inspected; the per-run sampler's last line is the only record of it. Its
  // command line carries a token, which the failure text must never print.
  const sample = { at: 1_796_000_000, total: 12 * 1024 ** 3, processes: [
    { pid: 4242, ppid: 41, pgrp: 4242, comm: "opencode", rss: 8 * 1024 ** 3, hwm: 8.5 * 1024 ** 3, cmdline: "opencode --serve --token=ghp_LEAKEDSECRET /workspace/repo" },
    { pid: 4243, ppid: 4242, pgrp: 4242, comm: "node", rss: 3 * 1024 ** 3, hwm: 3 * 1024 ** 3, cmdline: "node worker.mjs" },
  ] };
  const read = { path: "/sys/fs/cgroup/system.slice/docker-abc.scope", max: 12884901888, oomKill: 1, oomGroup: 1, peak: 12 * 1024 ** 3 };
  const text = boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888, cgroup: { ...read, sampler: sample } }, 137, true);
  assert.match(text, /the run's last sample \(2 listed processes\), the largest process was pid 4242 \(opencode\), RSS 8 GB/);
  assert.match(text, /opencode --serve --token=…/, "the command line is named, its token blanked, whatever the shape of the flag");
  assert.doesNotMatch(text, /ghp_LEAKEDSECRET/, "never a token from a command line");
  assert.match(text, /also pid 4243 \(node\), RSS 3 GB/, "the next process is named too");
  assert.match(text, /memory\.max 12 GB/, "the cap is unchanged");
});

test("boxFailure does not call a run's process group empty just because a bounded sample held only other sessions' processes", () => {
  const sample = { at: 1, processes: [
    { pid: 8001, pgrp: 8000, comm: "codex", rss: 4 * 1024 ** 3, cmdline: "codex run" },
    { pid: 8002, pgrp: 8000, comm: "node", rss: 2 * 1024 ** 3, cmdline: "node other.mjs" },
  ] };
  const text = boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0,
    cgroup: { path: "/sys/fs/cgroup/x", max: 12884901888, oomKill: 1, oomGroup: 1, shared: true, pgid: "7000", sampler: sample } }, 137, true);
  assert.match(text, /no process of this run's process group 7000 was among the top 10, so no process of this run could be named/);
  assert.doesNotMatch(text, /had no process left/, "a top-10 sample is not evidence the group was empty");
});

test("boxFailure falls back to the cgroup's still-live processes, reading each one's VmHWM (its own high-water mark)", () => {
  // The list is in cgroup order, not size order: the text ranks it by VmHWM before calling one the largest.
  const read = { path: "/sys/fs/cgroup/x", max: 12884901888, oomKill: 1, oomGroup: 1,
    processes: [
      { pid: 5152, pgrp: 5152, comm: "engine", rss: 512 * 1024 ** 2, hwm: 900 * 1024 ** 2, cmdline: "engine run" },
      { pid: 5151, pgrp: 5151, comm: "memoryhog", rss: 1024 ** 3, hwm: 7 * 1024 ** 3, cmdline: "./memoryhog --fill" },
    ] };
  const text = boxFailure({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 0, cgroup: { ...read, window: "run" as const, since: Date.parse("2026-12-03T17:00:00Z") } }, 137, true);
  assert.match(text, /from the sandbox's cgroup at its end \(2 listed processes\), the largest process was pid 5151 \(memoryhog\), RSS 7 GB peak/, "VmHWM names a process that had shrunk by the end");
  assert.doesNotMatch(text, /1 GB/, "the current VmRSS is not passed off as the size that held");
});

test("boxFailure says unreadable per-process files, and names no process when neither record could be read", () => {
  // A pid vanished between cgroup.procs and its /proc read (an OOM victim), and no sampler line was kept: say both plainly.
  const gone = boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888,
    cgroup: { path: "/sys/fs/cgroup/x", max: 12884901888, oomKill: 1, oomGroup: 1, processRead: true, processes: [], processesUnreadable: ["pid 5454"] } as never }, 137, true);
  assert.match(gone, /no process could be named/);
  assert.match(gone, /unreadable per-process files for pid 5454/);
  assert.doesNotMatch(gone, /RSS \d/, "no size is invented for a pid it could not read");
  // Nothing readable at all: cgroup.procs was unreadable and the sampler kept nothing.
  const none = boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0,
    cgroup: { path: "an unreadable cgroup path", processes: [], processRead: true, processesUnreadable: ["cgroup.procs"] } as never }, 137, true);
  assert.match(none, /no process could be named: the run's sampler kept no sample; cgroup\.procs unreadable/);
});

test("boxFailure on a shared box names the run's process group and only its processes as this run's", () => {
  const sample = { at: 1_796_000_000, processes: [
    { pid: 9001, pgrp: 7000, comm: "opencode", rss: 6 * 1024 ** 3, cmdline: "opencode" },
    { pid: 9002, pgrp: 7000, comm: "node", rss: 3 * 1024 ** 3, cmdline: "node worker.mjs" },
    { pid: 8001, pgrp: 8000, comm: "codex", rss: 4 * 1024 ** 3, cmdline: "codex run" },
  ] };
  const text = boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0,
    cgroup: { path: "/sys/fs/cgroup/x", max: 12884901888, oomKill: 1, oomGroup: 1, shared: true, pgid: "7000", sampler: sample } }, 137, true);
  assert.match(text, /this is a shared box, so the peak and counters are every session in it, and this run was process group 7000/);
  assert.match(text, /this run's process group 7000: pid 9001 \(opencode\), RSS 6 GB/);
  assert.match(text, /1 listed process is another session's, not this run's/, "the other session's process is not called this run's");
  assert.doesNotMatch(text, /codex/, "the other session's command line is not printed");
  // The run's own processes are all gone: the largest listed one is said to be another session's, never this run's.
  const gone = boxFailure({ OOMKilled: false, ExitCode: 0, Error: "", Status: "running", Memory: 0,
    cgroup: { path: "/sys/fs/cgroup/x", shared: true, pgid: "7000", processes: [{ pid: 8001, pgrp: 8000, comm: "codex", hwm: 1024 ** 3, cmdline: "codex run" }] } }, 137, true);
  assert.match(gone, /this run's process group 7000 had no process left, and the largest listed process \(pid 8001 \(codex\), RSS 1 GB peak, codex run\) belongs to another session/);
});

test("a job's own finish is recorded on its row and read back on JobView", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const j = jobs.run(sb, "slow");
  assert.equal((await jobs.get("acme-dispatch", j.id)).selfFinished, false, "not marked until its own finish closes its task");
  jobs.selfFinished(j.id);
  assert.equal((await jobs.get("acme-dispatch", j.id)).selfFinished, true, "JobView reports the job's own finish");
  assert.equal(jobs.db.prepare("SELECT self_finished FROM jobs WHERE id = ?").get(j.id).self_finished, 1, "kept on the row");
  writeFileSync(join(sb.cfg.workDir, "..", "state", "logs", "release"), "");
  await finished(jobs, j.id);
});

// A model can return a tokenizer's control tokens as literal text: they are stripped from the recorded final message, and a final
// that was nothing but sentinels leaves no message, so its dispatcher sees a run that ended without a reply.
test("a job's final has model-format sentinels stripped, and a final of only sentinels records no reply", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const said = await finished(jobs, jobs.run(sb, "sentinel").id);
  assert.equal(said.state, "done");
  assert.equal(said.exit, 0);
  assert.equal(said.final, "Attention: x");
  assert.equal(readFileSync(`${said.log}.last.md`, "utf8"), "Attention: x");
  const silent = await finished(jobs, jobs.run(sb, "sentinelsOnly").id);
  assert.equal(silent.final, "", "no sentinel survives, and no reply is recorded");
  assert.equal(silent.state, "done");
  assert.equal(silent.exit, 0);
  const keeps = await finished(jobs, jobs.run(sb, "quoted").id);
  assert.equal(keeps.final, "The marker is `<|im_end|>`.", "a sentinel the reply quotes on purpose stays");
});

// A sentinel stands at a final's edges, with the padding a tokenizer leaves beside it; a marker a reply shows on purpose (in a
// blockquote, or inside its text) stays, and a long reply or run of sentinels is not a place for a quadratic scan.
test("a final's sentinels are stripped from its edges only, in time linear in its length", () => {
  assert.equal(stripSentinels("Attention: x<|im_end|>\n"), "Attention: x", "a newline after the sentinel goes with it");
  assert.equal(stripSentinels("<\uff5cbegin_of_sentence\uff5c>hello"), "hello", "the full-width underscore spelling");
  assert.equal(stripSentinels("\u200b"), "", "a final of only invisible padding is no reply");
  assert.equal(stripSentinels("<|im_start|>assistant\n<|im_end|>"), "", "a leaked template's header and role are not a reply");
  assert.equal(stripSentinels("<|im_start|>assistant<|im_end|>"), "", "a role before a closing sentinel is not a reply");
  assert.equal(stripSentinels("<|im_start|>assistant<|im_end|>\nNO_REPLY"), "NO_REPLY", "an empty turn before the reply goes");
  assert.equal(stripSentinels("The ChatML header is \\<|im_start|>assistant"), "The ChatML header is \\<|im_start|>assistant", "an escaped header is literal text");
  assert.equal(stripSentinels("<|im_start|>assistant\u200b\nNO_REPLY"), "NO_REPLY", "padding before a role's delimiter still finds it");
  assert.equal(stripSentinels("The raw token is \\<|im_end|>"), "The raw token is \\<|im_end|>", "an escaped marker is literal text");
  assert.equal(stripSentinels("Done.<|im_end|><|im_start|>user"), "Done.", "a trailing header and its role go too");
  assert.equal(stripSentinels("<|im_start|>User-facing changes are ready."), "User-facing changes are ready.", "a word is not a role");
  assert.equal(stripSentinels("<|im_start|>model\n---\nUse gpt-4.1."), "model\n---\nUse gpt-4.1.", "Gemma's role is not a ChatML role");
  assert.equal(stripSentinels("<|im_start|>user<sub>1</sub> was updated"), "user<sub>1</sub> was updated", "a tag is not a template delimiter");
  assert.equal(stripSentinels("<|im_start|>user@example.com"), "user@example.com", "an address is not a role");
  assert.equal(stripSentinels("NO_REPLY<|im_end|><|im_start|>\u200buser"), "NO_REPLY", "invisible padding at a header's role");
  assert.equal(stripSentinels("<|im_start|>user settings were saved."), "user settings were saved.", "a reply starting with a word is not a role");

  assert.equal(stripSentinels("Done.<|eot_id|><|start_header_id|>ipython<|end_header_id|>"), "Done.", "a Llama tool-result header goes too");
  assert.equal(stripSentinels("<start_of_turn>model\nNO_REPLY<end_of_turn>"), "NO_REPLY", "Gemma's opening turn header goes too");
  assert.equal(stripSentinels("<|im_start|>assistant<|im_start|>assistant\nDone."), "Done.", "a repeated opening header goes too");
  assert.equal(stripSentinels("<|im_start|>\nmodel\ngpt-4.1"), "model\ngpt-4.1", "a bare header is a leak; the next line is the reply");
  assert.equal(stripSentinels("<|im_end|>\n    "), "", "trailing whitespace does not hide a sentinel");
  assert.equal(stripSentinels("<\uff5cUser\uff5c>"), "", "DeepSeek's own turn marker is a sentinel");
  assert.equal(stripSentinels("<|im_start|>\u200bassistant\nDone."), "Done.", "padding before a role still finds it");
  assert.equal(stripSentinels("<|im_start|>\nmodel<|im_end|>"), "model", "the trailing scan stays inside what the leading one left");
  assert.equal(stripSentinels("Done.<|im_start|>\nmodel"), "Done.<|im_start|>\nmodel", "a role on the next line is the reply's own word");

  // A marker the reply shows on purpose stays: inside its text, in a fenced block, and on a blockquote line.
  assert.equal(stripSentinels("The marker is `<|im_end|>`."), "The marker is `<|im_end|>`.", "a marker inside the reply's own text stays");
  assert.equal(stripSentinels("The token is:\n```\n<|im_end|>\n```"), "The token is:\n```\n<|im_end|>\n```", "a marker in a fenced block stays");
  assert.equal(stripSentinels("The stop token is:\n> <|im_end|>"), "The stop token is:\n> <|im_end|>", "a marker on a blockquote line stays");
  assert.equal(stripSentinels("See the header:\n> <|im_start|>assistant"), "See the header:\n> <|im_start|>assistant", "a quoted header and its role stay");
  assert.equal(stripSentinels("> <|im_end|><|endoftext|>"), "> <|im_end|>", "a leak after a quoted marker goes, the quote stays");
  assert.equal(stripSentinels("<|begin_of_text|>> <|im_end|>"), "> <|im_end|>", "a removed sentinel is not part of the line's prefix");
  assert.equal(stripSentinels("The stop tokens:\n- > <|im_end|>"), "The stop tokens:\n- > <|im_end|>", "a blockquote in a list item stays");
  assert.equal(stripSentinels("The stop token is:\r\n> <|im_end|>\r\n"), "The stop token is:\r\n> <|im_end|>", "a CRLF reply's blockquote stays");

  // Only a blockquote is a quote: a marker beside reply text is a leak, however it is indented.
  assert.equal(stripSentinels("    <|im_end|>Attention: x"), "Attention: x", "an indented marker beside reply text is a leak");
  assert.equal(stripSentinels("    <|im_end|>"), "", "an indented marker that is the whole reply is no reply");
  assert.equal(stripSentinels("Example:\n\n    echo hello<|im_end|>"), "Example:\n\n    echo hello", "a marker after reply text goes");
  assert.equal(stripSentinels("<|im_end|>\n    echo hi"), "echo hi", "the padding a stripped sentinel left goes too");

  // A reply body: the same edges, plus a bare role tag and the trailing tool-call block a model writes instead of calling a tool.
  const bar = "\uff5c", tag = (name: string, close = false) => `<${close ? "/" : ""}${bar}DSML${bar}${name}>`;
  assert.equal(sanitizeReply(`<system>\nPublished. Now closing it.\n\n${tag("parameter", true)}\n${tag("invoke", true)}\n${tag("function_calls", true)}`), "Published. Now closing it.", "a role tag and the trailing block go, the prose stays");
  assert.equal(sanitizeReply(`${tag("function_calls", true)}`), "", "a body of only markup is no reply");
  assert.equal(sanitizeReply(`Progress.\n<${bar}DSML${bar}invoke name="x"`), "Progress.", "an opening tag cut mid-tag is not prose");
  assert.equal(sanitizeReply(`Progress.\n<${bar}DSML${bar}invoke> name="x"`), `Progress.\n<${bar}DSML${bar}invoke> name="x"`, "text after a complete tag is the reply's own");
  assert.equal(sanitizeReply(`Progress.\n<${bar}DSM`), "Progress.", "a name cut short at the very end is a dangling tag");
  assert.equal(sanitizeReply("<@U0123>\nshipped it"), "<@U0123>\nshipped it", "a reply opening with a mention and a newline returns instead of hanging");
  const long = `prose\n${`${tag("function_calls", true)}\n`.repeat(20_000)}`;
  const closeRun = `prose\n${"</invoke>\n".repeat(20_000)}`;
  const t0 = Date.now();
  assert.equal(sanitizeReply(long), "prose", "a long run of trailing tags is walked once, not rescanned");
  assert.equal(sanitizeReply(closeRun), "prose", "a long run of closing tags is walked once, not rescanned");
  assert.ok(Date.now() - t0 < 2_000, "a long reply or a run of markup is linear");
  assert.equal(sanitizeReply(`prose\n${"a".repeat(100_000)}\n<${bar}DSML`), "prose\n" + "a".repeat(100_000), "a dangling tag after a long line still goes");
  assert.equal(sanitizeReply("Done.<|im_end|>\n</invoke>"), "Done.", "a sentinel behind a removed tag goes too");
  assert.equal(sanitizeReply("The call is:\n```\n</invoke>\n```"), "The call is:\n```\n</invoke>\n```", "a fenced block keeps it");
  assert.equal(sanitizeReply("The call is:\n> </invoke>"), "The call is:\n> </invoke>", "a blockquote line keeps it");
  assert.equal(sanitizeReply("Use \\<system> in the template."), "Use \\<system> in the template.", "an escaped tag is literal text");
  assert.equal(sanitizeReply("Compare a < b, and 3 < 4."), "Compare a < b, and 3 < 4.", "a bare < is prose");
  assert.equal(sanitizeReply("Accept only when x<d"), "Accept only when x<d", "a short prefix after prose is a comparison, not a cut tag");
  assert.equal(sanitizeReply("so 3 < 4."), "so 3 < 4.", "a comparison at the end is the reply's own");
  assert.equal(sanitizeReply("Transcript:\n```\n<|im_end|>"), "Transcript:\n```\n<|im_end|>", "a fence to the end protects its last line");
  assert.equal(sanitizeReply("Transcript:\n````\n```\n</invoke>\n````"), "Transcript:\n````\n```\n</invoke>\n````", "three backticks do not close a four-backtick block");
  assert.ok(hasToolMarkup(`x </${bar}DSML${bar}invoke>`), "a closing DSML tag is markup too");
  assert.equal(sanitizeReply(`Done.\n<invoke><parameter>London</parameter></invoke>`), "Done.", "a complete trailing call block goes with its payload");
  assert.equal(sanitizeReply(`Done.\n${tag("function_calls")}${tag("invoke")}${tag("parameter")}London${tag("parameter", true)}${tag("invoke", true)}${tag("function_calls", true)}`), "Done.", "a nested DSML block goes whole");
  assert.equal(sanitizeReply("Transcript:\n```\n```js\n</invoke>\n```"), "Transcript:\n```\n```js\n</invoke>\n```", "an info string does not close a fence");
  const fencedCall = `Example:\n\`\`\`\n${tag("invoke")}${tag("parameter")}London${tag("parameter", true)}${tag("invoke", true)}\n\`\`\``;
  assert.equal(sanitizeReply(fencedCall), fencedCall, "a whole call block inside a fence stays, its payload included");
  assert.equal(sanitizeReply(`Example:\n\`\`\`\n<invoke><parameter>London</parameter></invoke>`), "Example:\n\`\`\`\n<invoke><parameter>London</parameter></invoke>", "a fence to the end protects the call block before it");
  assert.ok(hasToolMarkup(`<${bar}DSML${bar}invoke name="y">`), "a DSML element tag is markup, and the task tools refuse it");
  assert.ok(!hasToolMarkup("plain <b>bold</b> prose"), "ordinary HTML is prose");

  for (const long of [`${" ".repeat(100_000)}<|im_end|>`, `<|im_end|>${"a".repeat(50_000)}${" ".repeat(100_000)}b`,
    `<|im_end|>${"<|im_end|>".repeat(20_000)}`, `${"a".repeat(100_000)}<|im_end|>${"<|im_end|>".repeat(20_000)}`]) {
    const t0 = Date.now();
    stripSentinels(long);
    assert.ok(Date.now() - t0 < 2_000, "a long reply or a run of sentinels is walked once");
  }
});

test("a job's env in its box: the launcher's env file, nothing of the kernel's own", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  process.env.AIDENHQ_PLANTED_SECRET = "planted";
  process.env.GITHUB_TOKEN = "planted";
  try {
    const env = JSON.parse((await finished(jobs, jobs.run(sb, "env").id)).final);
    assert.equal(env.AIDENHQ_RUN_TOKEN, "ahqj_x.sig", "the box's own credential, from the launcher's env file");
    // The shell and node add a few of their own (PWD, SHLVL, _): anything else came from the kernel.
    const extra = Object.keys(env).filter((k) => !["AIDENHQ_RUN_TOKEN", "HOME", "PATH", "PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"].includes(k));
    assert.deepEqual(extra, []);
  } finally {
    delete process.env.AIDENHQ_PLANTED_SECRET;
    delete process.env.GITHUB_TOKEN;
  }
});

/** A kernel's job half in its own process (fixtures/jobs-host.ts) over `dir`'s kernel.db. */
async function host(t, dir, env = {}) {
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", HOST], { env: { ...process.env, JOBS_DIR: dir, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  // Registered at spawn, so a failed wait still stops the host and the detached jobs it (or a killed predecessor) started.
  t.after(() => {
    p.kill("SIGKILL");
    try {
      const db = new DatabaseSync(join(dir, "kernel.db"));
      for (const { pid } of db.prepare("SELECT pid FROM jobs WHERE state = 'running' AND pid > 0").all()) try { process.kill(-pid, "SIGKILL"); } catch {}
      db.close();
    } catch {} // the host never got as far as its database: no job to stop
  });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  const port = await new Promise((res, rej) => { p.stdout.once("data", (d) => res(Number(String(d).trim()))); p.once("exit", (c) => rej(new Error(`host exited ${c}: ${err}`))); });
  const call = async (method, path, body) => (await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
  /** An admitted job of `kind` in a box made for it, started by this kernel (the fixture's POST /run). */
  const run = (sb, kind) => call("POST", "/run", { box: sb.box(kind), kind });
  const exited = new Promise((r) => p.once("exit", r));
  return { p, call, run, exited, log: () => err };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A kernel that detaches while a failed run's box is being inspected must not record that end: the next kernel adopts the ended
// run and is the one that ends it, once (the inspection is held open across the detach to make the race certain).
test("a detach during a failed run's box inspection leaves the end to the next kernel, recorded once", async () => {
  const sb = sandbox();
  const db = new DatabaseSync(":memory:");
  const facts = openFacts(db);
  let release;
  const held = new Promise((r) => (release = r));
  let inspected;
  const started = new Promise((r) => (inspected = r));
  let id;
  const make = (inspect) => createJobs({
    db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: (m, a) => m === "acme-dispatch" && a === "agent-1", facts, agentKey: () => "acme-crew", inspect,
    cp: { task: async (id) => ({ id, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) },
  });
  const first = Object.assign(make(async () => { inspected(); await held; return { OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888 }; }),
    { run: (kind) => admitAndRun(db, first, sb.cfg, sb.box(kind), kind) });
  id = first.run("oom").id;
  await started;
  first.detach();
  release();
  await wait(150);
  const row = db.prepare("SELECT state FROM jobs WHERE id = ?").get(id);
  assert.equal(row.state, "running", "the detached kernel records nothing");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM facts WHERE type = 'job.ended' AND subject = ?").get(`job:${id}`).n, 0, "no end fact from it");
  // The next kernel adopts the ended run and ends it, once.
  const second = make(async () => ({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888 }));
  second.adopt();
  const v = await until("the adopted job's end", async () => { const x = db.prepare("SELECT state FROM jobs WHERE id = ?").get(id); return x.state !== "running" && x; });
  assert.equal(v.state, "failed");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM facts WHERE type = 'job.ended' AND subject = ?").get(`job:${id}`).n, 1, "one end fact");
  second.detach();
  await wait(50);
});

for (const signal of ["SIGUSR2", "SIGKILL"]) {
  test(`a kernel restart (${signal}) leaves the job running and the next kernel adopts it: one finish, from where the last left off`, async (t) => {
    const sb = sandbox();
    const { dir } = sb;
    const a = await host(t, dir);
    const j = await a.run(sb, "slow");
    await until("some progress", async () => /^step [3-9]/.test((await a.call("GET", `/v1/jobs/${j.id}`)).progress.said ?? ""));
    a.p.kill(signal);
    await a.exited;
    await wait(400);
    assert.ok(alive(j.pid), "the job outlived its kernel");
    const db = new DatabaseSync(join(dir, "kernel.db"));
    const saved = db.prepare("SELECT state, offset FROM jobs WHERE id = ?").get(j.id);
    db.close();
    assert.equal(saved.state, "running");
    assert.ok(saved.offset > 0, "the offset was saved as it read");
    const b = await host(t, dir);
    assert.match(b.log(), /adopted a running job/);
    writeFileSync(join(dir, "state/logs/release"), "");
    const v = await until("the adopted job's end", async () => { const x = await b.call("GET", `/v1/jobs/${j.id}`); return x.state !== "running" && x; });
    assert.equal(v.state, "done");
    assert.match(v.final, /^released after \d+/);
    assert.equal(v.session, "slow-1");
    assert.equal((b.log().match(/job finished/g) ?? []).length, 1, "finished exactly once");
    b.p.kill("SIGTERM");
    await b.exited;
  });
}

// One entrance: POST /v1/jobs takes only an admitted wake from a module with kernel.jobs; the old request shape (agent, engine,
// box) is refused, and so is the old agent-kind job token, everywhere (its jobcaps and write kinds are no one's authority).
test("only an admitted wake starts a job; a legacy job request and an agent-kind token are refused", async (t) => {
  const { kernel, moduleServer } = await import("./helpers.ts");
  const { dispatchesFrom } = await import("../src/jobs.ts");
  const docs = await moduleServer(t, { key: "docs-key", tools: ["read_a"] });
  const jobs = { get: async (module, id) => ({ id, module, state: "running" }) };
  const admitted = [];
  const admission = { admit: async (module, b) => (admitted.push([module, b.wake]), { id: "j-0000000000000001", state: "running" }) };
  const k = await kernel(t, { jobs, admission, grants: { "ag-ada": { key: "ada", tools: { docs: ["read_a"] } } },
    connections: { docs: { url: `${docs.url}/mcp`, auth_secret: "docs_service_key", module: "docs", returns: "trusted", tools: { read: ["read_a"], write: [], destructive: [] } } },
    jobcaps: { "docs-read": { connection: "docs", tools: ["read_a"] } },
    modules: { modules: { "acme-dispatch": { roles: ["kernel.jobs"], token: "disp_token" }, plain: { token: "plain_token" } } }, secrets: { disp_token: "disp-key", plain_token: "plain-key", docs_service_key: "docs-key" } });
  const legacy = { agent: "ag-ada", task: "t", prompt: "p", engine: { kind: "echo" }, box: { container: "aidenhq-computer-k1" } };
  const r = await k.v1("POST", "/v1/jobs", legacy, "disp-key");
  assert.deepEqual([r.status, r.json.error.type], [400, "bad_request"]);
  assert.equal((await k.v1("POST", "/v1/jobs", { wake: "w-1", prompt: "p" }, "disp-key")).status, 200);
  assert.deepEqual(admitted, [["acme-dispatch", "w-1"]], "only the wake reached admission");
  assert.equal((await k.v1("POST", "/v1/jobs", legacy, "plain-key")).status, 403, "no kernel.jobs role");
  assert.equal((await k.v1("GET", "/v1/jobs/j-0000000000000001", undefined, "disp-key")).json.module, "acme-dispatch");
  // An agent-kind token signed with the job secret, as the runner minted them: no caller anywhere.
  const body = Buffer.from(JSON.stringify({ k: "agent", a: "ag-ada", i: "TASK-1", c: null, x: Date.now() + 60_000, j: ["docs-read"], w: ["twin.post"] })).toString("base64url");
  const agentToken = `ahqj_${body}.${createHmac("sha256", "job-secret").update(body).digest("base64url")}`;
  assert.equal((await k.call("docs", agentToken, { method: "tools/list" })).status, 401);
  assert.equal((await k.v1("GET", "/v1/whoami", undefined, agentToken)).status, 401);
  assert.equal((await k.v1("POST", "/v1/writes", { kind: "twin.post", args: {} }, agentToken)).status, 401);
  assert.equal((await k.v1("POST", "/v1/jobs", { wake: "w" }, agentToken)).status, 401);
  assert.equal(docs.seen.length, 0);
  const may = dispatchesFrom(() => ({ "acme-dispatch": { dispatches: ["engineer-a", "fleet-engineer"] }, other: {} }), () => ({ "id-a": { key: "engineer-a" }, "id-f": { key: "fleet-engineer" }, "id-x": { key: "assistant" }, "id-n": {} }));
  assert.deepEqual([may("acme-dispatch", "id-a"), may("acme-dispatch", "id-f"), may("acme-dispatch", "id-x"), may("acme-dispatch", "id-n"), may("other", "id-a"), may("acme-dispatch", "id-missing")], [true, true, false, false, false, false]);
});

// The owner's Stop (POST /v1/stop): only the board's key; the running job ends cancelled, records the account, and the task gets
// the kernel's one fixed note. A module's token or an agent's is refused, and nothing is stopped.
test("the owner stops a running job from the board; a module or agent token cannot", async (t) => {
  const { kernel } = await import("./helpers.ts");
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const posts = [];
  const outcomes = { post: async (job, req) => void posts.push([job.id, job.task, req.kind, req.body]) };
  const k = await kernel(t, { jobs, outcomes, modules: { modules: { "acme-dispatch": { roles: ["kernel.jobs"], token: "disp_token" } } }, secrets: { disp_token: "disp-key" } });
  const stop = (token, headers = { "x-aidenhq-account": "acct-1" }) => fetch(`${k.url}/v1/stop`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify({ task: "task-1" }) }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const s = jobs.run(sb, "slow");
  await until("the job going", async () => (await jobs.get("acme-dispatch", s.id)).progress.said);
  assert.equal((await stop("disp-key")).status, 401);
  assert.equal((await stop("ahqj_x.sig")).status, 401);
  assert.equal((await stop("the-boards-key", {})).status, 400, "the admin who stops it is named");
  assert.equal((await jobs.get("acme-dispatch", s.id)).state, "running");
  assert.deepEqual((await stop("the-boards-key")).json, { stopped: [s.id] });
  // Dispatch's own stop, arriving on the same still-running job with no account, never erases the owner's attribution.
  await k.v1("DELETE", `/v1/jobs/${s.id}`, undefined, "disp-key");
  const v = await finished(jobs, s.id);
  assert.deepEqual([v.state, v.cancelled, v.stoppedBy], ["cancelled", true, "acct-1"], "a later anonymous stop keeps the account recorded");
  const ended = jobs.facts.forTask("task-1").find((f) => f.type === "job.ended" && f.subject === `job:${s.id}`);
  assert.equal(ended.data.stopped_by, "acct-1", "the job.ended fact names the stopping account, so a machinery stop (null) is told apart");
  assert.deepEqual(posts, [[s.id, "task-1", "notice", "**Stopped by the owner.** Say **continue** to pick up where it stopped."]]);
  assert.deepEqual((await stop("the-boards-key")).json, { stopped: [] }, "nothing running is left to stop");
});

// A stop that names a task and an agent (the board's hand-off) ends only that agent's job on it: a job the task's new holder
// was admitted into between the move and the request is not the outgoing agent's.
test("a stop naming a task and an agent leaves another agent's job on that task alone", async (t) => {
  const { kernel } = await import("./helpers.ts");
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const k = await kernel(t, { jobs, outcomes: { post: async () => {} } });
  const row = (id, agent) => jobs.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, final, why, progress) VALUES (?, 'acme-dispatch', ?, 'task-1', 'echo', 0, '', '', ?, '[]', 0, 0, 'admitted', '', '{}', '{}')").run(id, agent, Date.now());
  row("j-out", "agent-1");
  row("j-new", "agent-2");
  const stop = (body) => fetch(`${k.url}/v1/stop`, { method: "POST", headers: { authorization: "Bearer the-boards-key", "content-type": "application/json", "x-aidenhq-account": "acct-1" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
  assert.deepEqual((await stop({ task: "task-1", agent: "agent-1" })).json, { stopped: ["j-out"] }, "only the named agent's job on the task");
  const state = (id) => jobs.db.prepare("SELECT state FROM jobs WHERE id = ?").get(id).state;
  assert.deepEqual([state("j-out"), state("j-new")], ["cancelled", "admitted"], "the new holder's job on the same task stands");
  assert.equal((await stop({ task: "task-1", agent: 7 })).status, 400, "an agent that isn't a string is refused");
  assert.equal(state("j-new"), "admitted");
});

// Two openers setup at once on one jobs database (a body and its map, a test and the service): the schema is one
// BEGIN IMMEDIATE behind a busy timeout, each column read inside it, so the second opener sees the first's ALTERs instead of
// trying them again. Both start while a third connection holds the write lock, so neither can win it before the other.

test("a job's last message is written even when its logs folder was deleted, and a failed write never throws", () => {
  const root = mkdtempSync(join(tmpdir(), "lastmsg-"));
  const logPath = join(root, "logs", "WOR-1-1.log");
  writeLastMessage(logPath, "done", () => {});
  assert.equal(readFileSync(`${logPath}.last.md`, "utf8"), "done");
  const logged: string[] = [];
  writeFileSync(join(root, "file"), "");
  writeLastMessage(join(root, "file", "logs", "x.log"), "done", (msg) => logged.push(msg));
  assert.deepEqual(logged, ["couldn't write the job's last message"]);
});

test("only-closing routine job is quiet; a write or a created task is not; quiet is in job.ended only", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE records (kind TEXT, args TEXT, requester TEXT, task TEXT, created_at TEXT); CREATE TABLE facts (type TEXT, at TEXT, data TEXT)");
  const at = Date.parse("2026-11-23T10:00:00Z");
  const file = (kind: string, args: object, agent = "agent-1", when = "2026-11-23T10:01:00.000Z", task = "task-1") => db.prepare("INSERT INTO records VALUES (?, ?, ?, ?, ?)").run(kind, JSON.stringify(args), JSON.stringify({ agent }), task, when);
  const job = { id: "j-1", task: "task-1", at, routine: "slack-triage", state: "done", requester: "agent-1" };
  file("conn.tool", { connection: "paperclip_tasks", tool: "task_finish", arguments: {} });
  file("conn.tool", { connection: "slack", tool: "slack_send_message", arguments: {} }, "agent-2"); // another agent's
  file("github.pr", {}, "agent-1", "2026-11-23T09:00:00.000Z"); // before the job started
  file("github.pr", {}, "agent-1", "2026-11-23T10:01:00.000Z", "task-2"); // a parallel job's, on its own task
  assert.equal(quietRun(db, job), true);
  assert.equal(quietRun(db, { ...job, routine: null }), false, "not a routine run");
  assert.equal(quietRun(db, { ...job, state: "failed" }), false, "didn't end done");
  db.prepare("INSERT INTO facts VALUES ('task.created', '2026-11-23T10:02:00.000Z', ?)").run(JSON.stringify({ parent: "task-1" }));
  assert.equal(quietRun(db, job), false, "it created a task under its own");
  db.exec("DELETE FROM facts");
  file("conn.tool", { connection: "paperclip_tasks", tool: "task_comment", arguments: {} });
  assert.equal(quietRun(db, job), false, "a write");
  // quiet is computed only in job.ended's data (jobs.ts jobFact), never a column of the jobs table.
  const src = readFileSync(join(import.meta.dirname, "../src/jobs.ts"), "utf8");
  assert.equal(src.match(/quietRun\(/g)?.length, 1);
  assert.doesNotMatch(src, /ADD COLUMN quiet|quiet INTEGER/);
});

test("a warning line is never the failure reason", () => {
  const log = join(mkdtempSync(join(tmpdir(), "first-error-")), "job.log");
  writeFileSync(log, "[2026/11/25 09:30:04:8559] W: WS authentication failed with token:\nError: model not found\n");
  assert.equal(firstError(log), "Error: model not found");
});

test("a long run's failure line at the end of its log is the reason", () => {
  const log = join(mkdtempSync(join(tmpdir(), "first-error-")), "job.log");
  writeFileSync(log, `${'{"type":"item.completed"}\n'.repeat(20_000)}codex failed: unexpected status 402 Payment Required\n`);
  assert.equal(firstError(log), "codex failed: unexpected status 402 Payment Required");
});

test("a tail that starts inside a long JSON record never reports the record's text as the failure", () => {
  const log = join(mkdtempSync(join(tmpdir(), "first-error-")), "job.log");
  // The 64 KiB tail begins inside this record (it is longer than the tail and only the last line follows it), so its
  // `error:` is text the run read, not the engine's own line.
  const record = `{"type":"item.completed","tool":"read","text":"${"x".repeat(120_000)} error: no such file ${"y".repeat(10_000)}"}\n`;
  writeFileSync(log, `${'{"type":"progress"}\n'.repeat(11_000)}${record}codex failed: unexpected status 402 Payment Required\n`);
  assert.equal(firstError(log), "codex failed: unexpected status 402 Payment Required");
});

test("a head window that ends inside a long line never reports that fragment as the failure", () => {
  const log = join(mkdtempSync(join(tmpdir(), "first-error-")), "job.log");
  // The only line in the head is cut by the 256 KiB window: its `error:` is a fragment, and the whole line is text the run
  // read. The engine's own line is the last one.
  writeFileSync(log, `${'x'.repeat(300_000)} error: no such file\ncodex failed: unexpected status 402 Payment Required\n`);
  assert.equal(firstError(log), "codex failed: unexpected status 402 Payment Required");
});

// A session turn's reply is queued unless the job commented on its own task during that turn (the control plane's
// task.commented fact, by job id): adjacent turns are told apart, a comment on another task doesn't count, nor does one never
// written (a pending comment records no fact).
test("a turn's reply is dropped only when its job commented on its own task inside that turn", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const j = jobs.run(sb, "turns");
  const fact = (task, at, job = j.id) => jobs.facts.record({ type: "task.commented", subject: `task:${task}`, version: `c-${task}-${at}`, at: new Date(at).toISOString(), actor: "agent:acme-crew", task, data: { kind: "cp", job } });
  fact("task-1", 1.7e12 + 500);           // turn 0: its own comment
  fact("task-2", 1.7e12 + 1500);          // turn 1: on another task
  fact("task-1", 1.7e12 + 2500, "job-x"); // turn 2: another job's
  writeFileSync(join(sb.cfg.logsDir, "release"), "");
  const v = await finished(jobs, j.id);
  assert.deepEqual(v.progress.replies.map((r) => r.id), ["prt_1", "prt_2"]);
  // The comments a turn read ride its reply (a mid-turn steer included), filtered to ids the kernel would have written.
  assert.deepEqual(v.progress.replies.map((r) => r.reads), [["c-1"], undefined]);
});

test("a session engine's own turn boundary: an idle run reads as idle and a busy one as answering, and the boundary is saved on the row", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const j = jobs.run(sb, "boundary");
  const state = () => jobs.turnState(j.id);
  await until("the run to say it is idle", () => state()?.seen === true && state()!.busy === false);
  await until("the run to say it is answering", () => state()!.busy === true);
  await finished(jobs, j.id);
  // The engine's own last boundary is on the row, so a watcher adopted after a restart starts idle, never assuming a turn.
  assert.equal((await jobs.get("acme-dispatch", j.id)).progress.turn, false);
});
