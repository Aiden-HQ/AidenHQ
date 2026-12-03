// The kernel owns an admitted job's computer (boxes.ts) against a fake launcher: admit → box → run, the job token as the box's
// only credential (its tools the frozen ones, its task its own, dead once the job ends), the box released at the end, and a
// restarted kernel renewing the lease of a job still running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAdmission } from "../src/admission.ts";
import { cgroupMemory, cgroupProcesses, cgroupReading, createBoxes, dockerInspect, hostCgroupMemory, launcherClient, readSampler, samplerScript, runWindow, stopSampler } from "../src/boxes.ts";
import { jobServers } from "../../services/computer/lib.ts";
import { buildJob } from "../src/sandbox.ts";
import { createOnce } from "../src/once.ts";
import { createIdentity } from "../src/identity.ts";
import { admittedJob, boxFailure, createJobs } from "../src/jobs.ts";
import { createJobTools } from "../src/jobtools.ts";
import { OPENROUTER_ACTIVE, gateway } from "./gateway-rig.ts";
import { createMeter } from "../src/meter.ts";
import type { CgroupMemorySnapshot } from "../src/sandbox.ts";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** A directory a test-written `sh` script can execute from: `tmpdir()` normally, and only when it mounts noexec (some sandboxes do) a
 * writable workspace directory instead. `AIDENHQ_SAMPLER_TEST_DIR` names one explicitly. */
const execDir = () => {
  if (process.env.AIDENHQ_SAMPLER_TEST_DIR) return process.env.AIDENHQ_SAMPLER_TEST_DIR;
  const base = mkdtempSync(join(tmpdir(), "kernel-exec-"));
  try {
    const probe = join(base, "probe.sh");
    writeFileSync(probe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (spawnSync(probe, [], { timeout: 10_000 }).status === 0) { rmSync(base, { recursive: true, force: true }); return tmpdir(); }
  } catch { /* noexec, or no shell: fall through */ }
  rmSync(base, { recursive: true, force: true });
  return process.cwd();
};
async function until(what, ok, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const v = await ok(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}
const BIN = mkdtempSync(join(tmpdir(), "kernel-boxes-bin-"));
writeFileSync(join(BIN, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "fixtures/docker.ts")}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${BIN}:${process.env.PATH}`;

/** A host: sandbox folders, an engine that waits for a `release` file then answers, a fake launcher recording its calls. */
async function host(t, { metered = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kernel-boxes-"));
  for (const d of ["work/tasks", "state/logs", "secrets", "engines", "boxes", "config/handbooks"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "secrets/gateway_job_secret"), "s".repeat(32));
  const bin = join(dir, "engines", "wait.mjs");
  writeFileSync(bin, `#!/usr/bin/env node\nimport { appendFileSync, existsSync } from "node:fs";\nimport { join } from "node:path";\nconst dir = process.argv[2];\nconst emit = (ev) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify(ev) + "\\n");\nemit({ t: "session", id: "s-1" });\nwhile (!existsSync(join(dir, "..", "..", "..", "state", "logs", "release"))) await new Promise((r) => setTimeout(r, 50));\nemit({ t: "final", text: "done" });\n`);
  chmodSync(bin, 0o755);
  // An engine that refuses only a session: Codex's own words when its home has no rollout for the stored thread id. A fresh
  // turn (no session) runs and answers, so a stale session shows as exactly one failed resume and then a normal turn.
  const stale = join(dir, "engines", "stale.mjs");
  writeFileSync(stale, `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from "node:fs";\nimport { join } from "node:path";\nconst dir = process.argv[2];\nconst spec = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));\nconst emit = (ev) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify(ev) + "\\n");\nif (spec.session) { console.error("Error: thread/resume failed: no rollout found for thread id " + spec.session); process.exit(1); }\nemit({ t: "session", id: "s-new" });\nemit({ t: "final", text: "fresh: " + spec.prompt });\n`);
  chmodSync(stale, 0o755);
  // The same error from a run that never resumed: never a reason to run it again.
  const staleAlways = join(dir, "engines", "stale-always.mjs");
  writeFileSync(staleAlways, `#!/usr/bin/env node\nconsole.error("Error: thread/resume failed: no rollout found for thread id s-any");\nprocess.exit(1);\n`);
  chmodSync(staleAlways, 0o755);
  // The other two ways a replaced box's stale session shows: Codex's session-recording error, and its own tool call into a dead
  // shell. Each refuses only a session; a fresh turn (no session) runs and answers.
  const staleRecord = join(dir, "engines", "stale-record.mjs");
  writeFileSync(staleRecord, `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from "node:fs";\nimport { join } from "node:path";\nconst dir = process.argv[2];\nconst spec = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));\nconst emit = (ev) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify(ev) + "\\n");\nif (spec.session) { console.error("codex_core::session: failed to record rollout items: thread " + spec.session + " not found"); process.exit(1); }\nemit({ t: "session", id: "s-new" });\nemit({ t: "final", text: "fresh: " + spec.prompt });\n`);
  chmodSync(staleRecord, 0o755);
  const staleStdin = join(dir, "engines", "stale-stdin.mjs");
  writeFileSync(staleStdin, `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from "node:fs";\nimport { join } from "node:path";\nconst dir = process.argv[2];\nconst spec = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));\nconst emit = (ev) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify(ev) + "\\n");\nif (spec.session) { console.error("codex_core::tools::router: error=write_stdin failed: Unknown process id 4242"); process.exit(1); }\nemit({ t: "session", id: "s-new" });\nemit({ t: "final", text: "fresh: " + spec.prompt });\n`);
  chmodSync(staleStdin, 0o755);
  // The same two errors from a run that never resumed: never a reason to run it again.
  const staleRecordAlways = join(dir, "engines", "stale-record-always.mjs");
  writeFileSync(staleRecordAlways, `#!/usr/bin/env node\nconsole.error("codex_core::session: failed to record rollout items: thread s-any not found");\nprocess.exit(1);\n`);
  chmodSync(staleRecordAlways, 0o755);
  const staleStdinAlways = join(dir, "engines", "stale-stdin-always.mjs");
  writeFileSync(staleStdinAlways, `#!/usr/bin/env node\nconsole.error("codex_core::tools::router: error=write_stdin failed: Unknown process id 4242");\nprocess.exit(1);\n`);
  chmodSync(staleStdinAlways, 0o755);
  // A resumed run that *read* one of these phrases (its JSON output quotes a file) and then failed for another reason: its own
  // stdout is copied into the log, so the phrase there is text it read, not the engine refusing its session. It is a failure.
  const staleEcho = join(dir, "engines", "stale-echo.mjs");
  writeFileSync(staleEcho, `#!/usr/bin/env node\nimport { readFileSync } from "node:fs";\nimport { join } from "node:path";\nconst dir = process.argv[2];\nconst spec = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));\nif (spec.session) { console.log(JSON.stringify({ msg: "read stale-stdin.mjs: error=write_stdin failed: Unknown process id 4242" })); console.log(JSON.stringify({ msg: "read stale-record.mjs: failed to record rollout items: thread s-gone not found" })); console.error("Error: stream disconnected before completion: provider error"); process.exit(1); }\nconsole.log(JSON.stringify({ msg: "fresh" }));\n`);
  chmodSync(staleEcho, 0o755);
  const engine = { module: "test", dir: join(dir, "engines"), bin, kind: "wait", box: true, state: "task" };
  const staleEngine = (kind, bin) => ({ module: "test", dir: join(dir, "engines"), bin, kind, box: true, state: "task" });
  // engine-claude's one-turn engine (no `gateway: true`: metered at admission), against the stand-in claude on PATH.
  const claude = { module: "engine-claude", tree: "product", dir: join(import.meta.dirname, "../../modules/engine-claude"), bin: join(import.meta.dirname, "../../modules/engine-claude/bin/engine"), kind: "claude", box: true, state: "task" };
  const engines = { wait: engine, wait2: engine, code: { ...engine, kind: "code", tools: "code" }, stale: staleEngine("stale", stale), "stale-always": staleEngine("stale-always", staleAlways), "stale-record": staleEngine("stale-record", staleRecord), "stale-record-always": staleEngine("stale-record-always", staleRecordAlways), "stale-stdin": staleEngine("stale-stdin", staleStdin), "stale-echo": staleEngine("stale-echo", staleEcho), "stale-stdin-always": staleEngine("stale-stdin-always", staleStdinAlways), ...(metered ? { claude } : {}) };
  writeFileSync(join(dir, "engines.json"), JSON.stringify(engines));
  const cfg = { workDir: join(dir, "work"), stateDir: join(dir, "state"), logsDir: join(dir, "state/logs"), secretsDir: join(dir, "secrets"), enginesFile: join(dir, "engines.json"), boxGatewayUrl: "http://10.231.2.1:8200", boxDir: join(dir, "boxes"), timeout_minutes: 2 };
  writeFileSync(join(dir, "config/handbooks/agent-1.md"), "# Acme crew handbook\n");
  writeFileSync(join(dir, "config/handbooks/agent-9.md"), "# Session handbook\n");
  writeFileSync(join(dir, "config/handbooks/agent-8.md"), "# Code-mode session handbook\n");
  writeFileSync(join(dir, "config/handbooks/agent-7.md"), "# Engineer handbook\n");
  writeFileSync(join(dir, "config/handbooks/agent-6.md"), "# Claude crew handbook\n");
  // The kernel's own proxy as a code-mode launch lists a job's tools there: one tool on every connection, any job token.
  const kernelSeen = [];
  const kernelProxy = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      const msg = JSON.parse(b || "{}");
      kernelSeen.push({ url: req.url, auth: req.headers.authorization, method: msg.method });
      if (!("id" in msg)) return res.writeHead(202).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: msg.method === "tools/list" ? { tools: [{ name: "search", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] } : {} }));
    });
  });
  await new Promise((r) => kernelProxy.listen(0, "127.0.0.1", r));
  t.after(() => kernelProxy.close());
  const calls = [];
  const launcher = { fail: 0 }; // a status the next /job answers with (0: a box)
  let n = 0;
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      const body = JSON.parse(b);
      calls.push({ route: req.url, auth: req.headers.authorization, body });
      if (req.url !== "/job") { const state = launcher.releaseState ?? "missing"; delete launcher.releaseState; return res.writeHead(200).end(JSON.stringify({ state })); }
      if (launcher.fail) { const status = launcher.fail; launcher.fail = 0; return res.writeHead(status).end(JSON.stringify({ error: "launcher trouble" })); }
      const container = `aidenhq-computer-k${++n}`, outDir = join(cfg.boxDir, container), envFile = join(cfg.boxDir, `${container}.env`);
      mkdirSync(outDir);
      writeFileSync(envFile, `AIDENHQ_RUN_TOKEN=${body.token}\nCODEX_HOME=${body.state}\n`);
      writeFileSync(join(cfg.boxDir, `${container}.box.json`), JSON.stringify({ workspace: body.workspace, outDir, engineDir: engines[body.engine]?.dir ?? join(dir, "engines") }));
      // A session's standing box answers with the lease this job holds in it (Lane B's launcher).
      res.writeHead(200).end(JSON.stringify({ container, envFile, outDir, gen: 1, ...(body.standing ? { lease: `l-${String(n).padStart(8, "0")}` } : {}), ...(body.engine === "code" ? { stateIn: "/engine-state/agent-8_code-1" } : {}), ...(launcher.shellTools ? { shellTools: launcher.shellTools } : {}) }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const grants = { "agent-1": { key: "acme-crew", roles: ["notes"], max_parallel: 2, engine: "wait", engines: ["wait", "wait2"], model: "acme/m1", models: ["acme/m1", "acme/m2"], tools: { slack: ["search"], tasks: ["create"] } }, "agent-9": { key: "session", profile: "session", roles: ["kernel.session"], max_parallel: 2, engine: "wait", model: "acme/m1", tools: { slack: ["search"] } }, "agent-8": { key: "coder", profile: "session", roles: ["kernel.session"], max_parallel: 2, engine: "code", model: "acme/m1", tools: { slack: ["search"] } }, "agent-7": { key: "eng", profile: "engineer", roles: [], max_parallel: 2, engine: "wait", model: "acme/m1", tools: { slack: ["search"] } }, "agent-6": { key: "claude-crew", roles: [], max_parallel: 2, engine: "claude", model: "sonnet", tools: { slack: ["search"] } } };
  // The compiled declaration (config/paperclip.yaml) and the connections the box may use, both mutable per test.
  const declared = { "agent-1": ["slack", "tasks"], "agent-9": ["slack"], "agent-8": ["slack"], "agent-7": ["slack"], "agent-6": ["slack"] };
  const conns = { slack: {}, tasks: {} };
  const db = new DatabaseSync(":memory:");
  // The wakes table admission's facts read (a real kernel's inbox; this host's wakes are fakes).
  db.exec("CREATE TABLE IF NOT EXISTS wakes (key TEXT PRIMARY KEY, task TEXT NOT NULL, agent TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, job TEXT, until INTEGER)");
  const secret = (name) => (name === "launcher_kernel_key" ? "kernel-key" : (existsSync(join(cfg.secretsDir, name)) ? readFileSync(join(cfg.secretsDir, name), "utf8") : ""));
  const whoami = createIdentity({ grants: () => grants, connections: () => ({}), jobcaps: () => ({}), secret, job: (id) => admittedJob(db, id) });
  let boxes;
  // The gateway's holds for a metered engine (meter.ts), on its own ledger.
  const gw = metered ? gateway({ dbFile: join(dir, "kernel.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: () => "" }) : undefined;
  if (gw) t.after(() => gw.close());
  // Its classify calls everything a plan limit: only a vendor error may ever reach it.
  const paused = [];
  const meter = gw ? createMeter({ db, cfg, gateway: () => ({ hold: gw.hold, settleHold: gw.settleHold, classify: (text) => ({ kind: "quota", text }), pause: (kind) => void paused.push(kind) }), log: () => {} }) : undefined;
  const jobs = createJobs({ db, cfg, cp: {}, mayDispatch: () => false, log: () => {}, boxWrap: 'exec "$@"', onEnd: (id) => boxes.ended(id), ...(meter ? { budget: (id) => meter.budget(id), onTurn: (id) => meter.turn(id), beforeEnd: (id) => meter.end(id) } : {}) });
  const jobTools = createJobTools({ db, secret: () => secret("gateway_job_secret"), engines: () => ["wait", "wait2"] });
  // The task's text and a grant on acme/*; the box, faked: its `aidenhq clone` lands, finds a clone there already (the
  // in-box test skips it), is refused, or finds the code host down until it comes back.
  const cloned = [];
  const codehostDown = { on: false };
  const clones = {
    // eng-drain: the kernel begins draining while this launch is still cloning.
    text: async (task) => (task === "eng-drain" && (draining.on = true), task === "task-3" ? "Fix acme/widget (see https://github.com/acme/api/pull/4), not acme/28 or other/thing; acme/gone too." : "Say hello."),
    may: (module, repo) => module === "acme-dispatch" && repo.startsWith("acme/"),
  };
  const boxExec = async (box, argv) => {
    const repo = argv.at(-1), name = repo.split("/")[1];
    cloned.push([box.container, argv]);
    if (repo === "acme/api") return { code: 0, out: "" }; // /workspace/api/.git is there: kept, nothing fetched
    if (codehostDown.on) return { code: 75, out: "aidenhq: the code host is unreachable" };
    if (repo === "acme/gone") return { code: 1, out: "aidenhq: acme/gone isn't on GitHub" };
    mkdirSync(join(cfg.workDir, "tasks", "PEN-3", name, ".git"), { recursive: true });
    return { code: 0, out: `${repo}: cloned into /workspace/${name}` };
  };
  const attached = [];
  const attachments = { list: async () => attached.map((a) => ({ originalFilename: a.name, byteSize: a.data.length })), add: async (task, name, type, data) => void attached.push({ task, name, type, data }) };
  const once = createOnce(db);
  const draining = { on: false };
  // The task's landed PR publishes, newest first (the kernel's records in main.ts), by task.
  const published = {};
  const make = (now) => createBoxes({ kernelUrl: `http://127.0.0.1:${kernelProxy.address().port}`, stopping: () => draining.on, db, cfg, jobs, attachments, once, cleanup: jobTools.cleanup, published: (task) => published[task] ?? [], clones, boxExec, call: launcherClient(url, () => secret("launcher_kernel_key")), secret, whoami, connections: () => conns, declaredServers: (id) => declared[id], identity: (a) => ({ name: "Kai", email: `${grants[a].key}@acme.aidenhq.ai` }), handbook: (a) => (existsSync(join(dir, "config/handbooks", `${a}.md`)) ? readFileSync(join(dir, "config/handbooks", `${a}.md`), "utf8") : undefined), log: () => {}, ...(now ? { now } : {}), ...(meter ? { meter } : {}) });
  boxes = make();
  const wakes = new Map();
  const admission = createAdmission({
    pool: { mayAgent: () => true },
    nextTurn: jobTools,
    provider: async () => OPENROUTER_ACTIVE,
    db, grants: () => grants, kinds: () => ({}), capacity: () => 12, spend: () => [], mayDispatch: () => true, log: () => {},
    cp: { task: async (id) => ({ id, identifier: `PEN-${id.split("-")[1]}`, assigneeAgentId: id.startsWith("session-") ? "agent-9" : id.startsWith("code-") ? "agent-8" : id.startsWith("eng-") ? "agent-7" : id.startsWith("cl-") ? "agent-6" : "agent-1", status: "todo" }) },
    wakes: { claimed: (_m, k) => wakes.get(k), bind: () => {}, endWaits: () => [], unclaim: () => {} },
    launch: (job) => boxes.launch(job), release: (id) => boxes.release(id),
  });
  const admit = (task, { full, cause } = {}) => { wakes.set(task, { task, agent: task.startsWith("session-") ? "agent-9" : task.startsWith("code-") ? "agent-8" : task.startsWith("eng-") ? "agent-7" : task.startsWith("cl-") ? "agent-6" : "agent-1", ...(cause ? { cause } : {}) }); return admission.admit("acme-dispatch", { wake: task, prompt: "hello", ...(full ? { full_prompt: full } : {}) }); };
  const release = () => writeFileSync(join(cfg.logsDir, "release"), "");
  return { published, kernelSeen, attached, dir, cfg, db, grants, conns, declared, calls, whoami, admit, release, make, jobTools, cloned, codehostDown, launcher, draining, gw, jobs, paused };
}

// #2525: the kernel's inspect of a failed job's box: its State (OOMKilled, exit, error) and the container's memory limit.
test("dockerInspect reads the box's State and its memory limit; a hosted box reports none", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-inspect-"));
  writeFileSync(join(dir, "box-1.box.json"), JSON.stringify({ state: { OOMKilled: true, ExitCode: 137, Error: "", Status: "exited" }, memory: 12884901888 }));
  const prev = process.env.FAKE_BOXES;
  process.env.FAKE_BOXES = dir;
  t.after(() => { if (prev === undefined) delete process.env.FAKE_BOXES; else process.env.FAKE_BOXES = prev; rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await dockerInspect({ container: "box-1", envFile: "" }), { OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 12884901888 });
  assert.equal(await dockerInspect({ container: "box-1", envFile: "", kube: true }), undefined, "a hosted box has no docker to ask");
  assert.equal(await dockerInspect({ container: "box-gone", envFile: "" }), undefined, "a container already removed is no state");
});

// #2563: the box's own cgroup memory facts, parsed from one `cat` dump (each file after its own marker), and the run window: a
// warm/shared box's `memory.peak` and `memory.events` are lifetime cumulative, so the run's own are their differences.
test("cgroupReading reads a cgroup v2 box's path, memory.max, peak/current and memory.events", () => {
  const dump = [
    "# /proc/self/cgroup", "0::/system.slice/docker-abc.scope", "",
    "# /sys/fs/cgroup/memory.max", "6442450944", "",
    "# /sys/fs/cgroup/memory.peak", "3221225472", "",
    "# /sys/fs/cgroup/memory.current", "1073741824", "",
    "# /sys/fs/cgroup/memory.events", "low 0", "high 0", "max 12", "oom 4", "oom_kill 1", "oom_group_kill 1", "",
  ].join("\n");
  assert.deepEqual(cgroupReading(dump), { path: "/sys/fs/cgroup/system.slice/docker-abc.scope", max: 6442450944, peak: 3221225472, current: 1073741824, oomKill: 1, oomGroup: 1 });
  // `max` is no limit, not 0 bytes; a missing memory.events is named unreadable, never a zero.
  const noLimit = "# /proc/self/cgroup\n0::/x\n# /sys/fs/cgroup/memory.max\nmax\n";
  assert.equal(cgroupReading(noLimit)?.max, 0);
  assert.deepEqual(cgroupReading(noLimit)?.unreadable, ["memory.events"]);
  // Neither a path nor a cap: nothing is a guess.
  assert.equal(cgroupReading("# /sys/fs/cgroup/memory.peak\n1\n"), undefined);
});

test("cgroupReading falls through an empty v2 memory.max to v1's limit and v1's oom_control", () => {
  // A v1 host (or a v2 file that couldn't be read): the cap is v1's `memory.limit_in_bytes`, the kill v1's `memory.oom_control`.
  const dump = ["# /sys/fs/cgroup/memory.max", "", "# /sys/fs/cgroup/memory/memory.limit_in_bytes", "6442450944", "# /sys/fs/cgroup/memory/memory.max_usage_in_bytes", "1024", "# /sys/fs/cgroup/memory/memory.oom_control", "oom_kill_disable 0", "under_oom 0", "oom_kill 1"].join("\n");
  assert.deepEqual(cgroupReading(dump, "/sys/fs/cgroup/system.slice/docker-abc.scope"), { path: "/sys/fs/cgroup/system.slice/docker-abc.scope", max: 6442450944, peak: 1024, oomKill: 1 });
  // v1's "no limit" is a near-2^63 count, read as no limit.
  assert.equal(cgroupReading("# /sys/fs/cgroup/memory/memory.limit_in_bytes\n9223372036854771712\n", "/x")?.max, 0);
});

test("runWindow diffs a shared box's oom counters to this run's window and leaves a high-water peak unknown", () => {
  const start = { path: "/c", max: 6442450944, peak: 2 * 1024 ** 3, current: 1024 ** 3, oomKill: 0, oomGroup: 0, takenAt: Date.parse("2026-12-03T13:00:00Z") };
  const end = { path: "/c", max: 6442450944, peak: 5 * 1024 ** 3, current: 2 * 1024 ** 3, oomKill: 1, oomGroup: 1, takenAt: Date.parse("2026-12-03T13:22:49Z") };
  // `memory.events` are counters; `memory.peak` is a high-water mark, so the run's peak is not a subtraction (a box that peaked at
  // 5 GB earlier reads 5 again when a later run reaches 4): it is left unknown rather than printed as a 0 GB delta.
  assert.deepEqual(runWindow(start, end), { ...end, window: "run", since: start.takenAt, peak: undefined, peakSinceStart: 5 * 1024 ** 3, oomKill: 1, oomGroup: 1 });
  // The box was replaced under the run (a new cgroup path or cap): no window, and the lifetime reading says why.
  const moved = runWindow(start, { ...end, path: "/other" });
  assert.equal(moved.window, undefined);
  assert.deepEqual(moved.unreadable, ["a cgroup that restarted during the run"]);
  // A counter that went backwards is not a negative delta: it is left unknown, never printed as a drop.
  const reset = runWindow({ ...start, oomKill: 2 }, end);
  assert.equal(reset.oomKill, undefined);
});

test("cgroupMemory reads a running box's files through docker exec and takes its lease's process group when asked", async () => {
  const dump = ["# /proc/self/cgroup", "0::/system.slice/docker-abc.scope", "# /sys/fs/cgroup/memory.max", "6442450944", "# /sys/fs/cgroup/memory.peak", "1024", "# /sys/fs/cgroup/memory.current", "512", "# /sys/fs/cgroup/memory.events", "oom_kill 2", "# /aidenhq-out/l-abcd1234/pgid", "4242"].join("\n");
  const calls = [];
  const exec = async (_box, argv) => { calls.push(argv); return { code: 0, out: dump }; };
  // The in-box read cannot walk ancestor cgroups, so its cap is named as the box's own (`ancestorsUnread`), never the effective one.
  assert.deepEqual(await cgroupMemory({ container: "abc", envFile: "", boxOut: "/aidenhq-out/l-abcd1234" }, exec, () => 1700000000000, true),
    { path: "/sys/fs/cgroup/system.slice/docker-abc.scope", max: 6442450944, peak: 1024, current: 512, oomKill: 2, ancestorsUnread: true, takenAt: 1700000000000, pgid: "4242" });
  assert.equal(calls[0][0], "sh", "one shell in the box reads every file");
  // The shell runs in /workspace: a bare `memory.max` would read a workspace file, so every cgroup file is read by absolute path.
  assert.match(calls[0][2], /cat \/sys\/fs\/cgroup\/memory\.max/, "memory.max is read from the cgroupfs, not /workspace");
  assert.match(calls[0][2], /cat \/proc\/self\/cgroup/);
  // A kube box has no docker to exec into: nothing, never a guess.
  assert.equal(await cgroupMemory({ container: "abc", envFile: "", kube: true }, exec), undefined);
  // A box that answers with no marker at all read nothing.
  assert.equal(await cgroupMemory({ container: "abc", envFile: "" }, async () => ({ code: 1, out: "Error response from daemon: no such container" })), undefined);
});

test("hostCgroupMemory reads an exited container's cgroupfs by its Docker id, and refuses a path-shaped id", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "kernel-hostcgroup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "system.slice", "docker-abc123.scope");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "memory.max"), "6442450944\n");
  writeFileSync(join(dir, "memory.peak"), "1073741824\n");
  writeFileSync(join(dir, "memory.events"), "oom_kill 1\noom_group 1\n");
  const got = await hostCgroupMemory("aidenhq-computer-x", root, () => 1700000000000, async () => "abc123");
  assert.deepEqual(got, { path: dir, max: 6442450944, peak: 1073741824, oomKill: 1, oomGroup: 1, takenAt: 1700000000000 });
  assert.equal(got?.maxAt, undefined, "the box's own memory.max is the effective one here: no ancestor is named");
  assert.equal(await hostCgroupMemory("nope", root, undefined, async () => undefined), undefined, "no such cgroup directory: nothing");
  assert.equal(await hostCgroupMemory("../../etc", root), undefined, "an id that would traverse a path is refused");
  // A v1 host keeps its files under the container dir's `memory/` controller: read there too.
  const v1 = join(root, "docker", "def456");
  mkdirSync(join(v1, "memory"), { recursive: true });
  writeFileSync(join(v1, "memory", "memory.limit_in_bytes"), "3221225472\n");
  writeFileSync(join(v1, "memory", "memory.oom_control"), "under_oom 0\noom_kill 1\n");
  const v1Got = await hostCgroupMemory("def456", root, () => 1, async () => undefined);
  assert.deepEqual(v1Got && { ...v1Got, takenAt: undefined }, { path: v1, max: 3221225472, oomKill: 1, takenAt: undefined });
});

test("hostCgroupMemory reports the effective limit from the tightest ancestor, not the box's own larger memory.max", async (t) => {
  // A box capped at 12 GiB inside a 6 GiB slice is killed at 6 GiB: the ancestor's limit is the one the run hit.
  const root = mkdtempSync(join(tmpdir(), "kernel-ancestor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "system.slice", "docker-abc123.scope");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "memory.max"), "12884901888\n");
  writeFileSync(join(dir, "memory.events"), "oom_kill 1\noom_group_kill 1\n");
  writeFileSync(join(root, "system.slice", "memory.max"), "6442450944\n");
  const got = await hostCgroupMemory("aidenhq-computer-x", root, () => 1, async () => "abc123");
  assert.equal(got?.max, 6442450944, "the ancestor's 6 GiB, not the box's 12 GiB");
  assert.equal(got?.maxAt, join(root, "system.slice"));
  // An unlimited box in a limited slice: the slice's cap is still the effective limit (the box's `max` is no limit at all).
  writeFileSync(join(dir, "memory.max"), "max\n");
  assert.equal((await hostCgroupMemory("aidenhq-computer-x", root, () => 1, async () => "abc123"))?.max, 6442450944);
  // A tighter grandparent still wins over a tighter parent: the walk goes to the root, not just one level up.
  writeFileSync(join(root, "memory.max"), "3221225472\n");
  assert.equal((await hostCgroupMemory("aidenhq-computer-x", root, () => 1, async () => "abc123"))?.max, 3221225472);
  assert.equal((await hostCgroupMemory("aidenhq-computer-x", root, () => 1, async () => "abc123"))?.maxAt, root);
  rmSync(join(root, "memory.max"));
  // No limit anywhere in the hierarchy: said as no limit (0), never a guess.
  rmSync(join(root, "system.slice", "memory.max"));
  assert.equal((await hostCgroupMemory("aidenhq-computer-x", root, () => 1, async () => "abc123"))?.max, 0);
});

test("cgroupReading never turns a gVisor pids-only /proc/self/cgroup line into a memory cgroup path", () => {
  // A gVisor box can show only a pids hierarchy: `7:pids:/<id>` names no memory cgroup, and `/sys/fs/cgroup/<id>` need not exist.
  const pidsOnly = "# /proc/self/cgroup\n7:pids:/abc\n# /sys/fs/cgroup/memory.max\n6442450944\n# /sys/fs/cgroup/memory.events\noom_kill 1\n";
  const read = cgroupReading(pidsOnly);
  assert.equal(read?.path, "an unreadable cgroup path", "no memory path is invented from a pids line");
  assert.deepEqual(read?.unreadable, ["the cgroup path"]);
  // A v1 memory line does name the memory hierarchy: it is read under v1's mount.
  const v1 = "# /proc/self/cgroup\n4:memory:/docker/abc\n7:pids:/docker/abc\n# /sys/fs/cgroup/memory/memory.limit_in_bytes\n3221225472\n";
  assert.equal(cgroupReading(v1)?.path, "/sys/fs/cgroup/memory/docker/abc");
});

// #2579: a kill must name the process, its command and its size. These are the parses behind that: a marked dump with each pid's
// `/proc` files, a fake tree with a pid that went between the list and its read (never a size), and the sampler's ranking.
const procDump = (pids: { pid: number; comm: string; rssKB: number; hwmKB?: number; ppid?: number; pgrp?: number; cmd?: string }) => pids.flatMap((p) => [
  `# /proc/${p.pid}/status`, `Name:\t${p.comm}`, `VmRSS:\t${p.rssKB} kB`, ...(p.hwmKB !== undefined ? [`VmHWM:\t${p.hwmKB} kB`] : []),
  `# /proc/${p.pid}/stat`, `${p.pid} (${p.comm}) S ${p.ppid ?? 1} ${p.pgrp ?? p.pid} ${p.pid} 0 0`,
  `# /proc/${p.pid}/cmdline`, ...(p.cmd !== undefined ? [p.cmd] : []),
]).join("\n");

test("cgroupProcesses reads a marked dump plus a fake /proc tree: each pid's size, command and full command line", () => {
  const dump = [
    "# /sys/fs/cgroup/cgroup.procs", "4242", "5151", "",
    procDump([{ pid: 4242, comm: "opencode", rssKB: 8192, hwmKB: 9216, ppid: 4100, pgrp: 4242, cmd: "opencode\0--serve\0/tmp/repo" }]),
    procDump([{ pid: 5151, comm: "bash", rssKB: 1024, hwmKB: 2048, ppid: 4242, pgrp: 4242, cmd: "bash\0-x" }]),
  ].join("\n");
  const got = cgroupProcesses(dump);
  assert.deepEqual(got?.processes.map((p) => ({ pid: p.pid, ppid: p.ppid, pgrp: p.pgrp, comm: p.comm, rss: p.rss, hwm: p.hwm })), [
    { pid: 4242, ppid: 4100, pgrp: 4242, comm: "opencode", rss: 8388608, hwm: 9437184 },
    { pid: 5151, ppid: 4242, pgrp: 4242, comm: "bash", rss: 1048576, hwm: 2097152 },
  ]);
  assert.equal(got?.processes[0].cmdline, "opencode --serve /tmp/repo", "the full cmdline, NULs as spaces");
  // No member list at all: nothing to read, not an empty list.
  assert.equal(cgroupProcesses("# /sys/fs/cgroup/memory.max\n6442450944\n"), undefined);
  // A malformed list entry names no pid: only the numeric ones are read.
  assert.deepEqual(cgroupProcesses("# /sys/fs/cgroup/cgroup.procs\n../etc\n").processes, []);
});

test("cgroupProcesses names a pid whose status can't be read (gone between the list and its read), never a size", () => {
  // 5454 is listed but has no `/proc` files: it was killed (an OOM victim) between `cgroup.procs` and the per-pid read.
  const dump = ["# /sys/fs/cgroup/cgroup.procs", "4242", "5454", "",
    procDump([{ pid: 4242, comm: "node", rssKB: 2048, hwmKB: 4096, cmd: "node\0app.js" }])].join("\n");
  const got = cgroupProcesses(dump);
  assert.deepEqual(got?.processes.map((p) => p.pid), [4242]);
  assert.deepEqual(got?.unreadable, ["pid 5454"], "the missing pid is said as unreadable, never invented");
});

test("the sampler script ranks a burst's processes by RSS and writes one JSON line, top first, to the out folder", { timeout: 60_000 }, async (t) => {
  // The script reads `/proc` and the cgroup by absolute path; it is run against a fake tree with those paths mapped in, so the
  // ranking, the top-process cut and the JSON line are all real shell.
  // Under the workspace, not `tmpdir()`: the script is executable (a container would run it too), and this test host mounts /tmp noexec.
  const base = execDir();
  const root = mkdtempSync(join(base, ".sampler-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "out"); mkdirSync(out);
  const proc = join(root, "proc"), cg = join(root, "cg"); mkdirSync(proc); mkdirSync(cg);
  const pid = (p: number, comm: string, rssKB: number, cmd: string, pgrp = p) => {
    mkdirSync(join(proc, String(p)));
    writeFileSync(join(proc, String(p), "status"), `Name:\t${comm}\nVmRSS:\t${rssKB} kB\nVmHWM:\t${rssKB + 1024} kB\n`);
    writeFileSync(join(proc, String(p), "stat"), `${p} (${comm}) S 1 ${pgrp} ${p} 0 0\n`);
    writeFileSync(join(proc, String(p), "cmdline"), cmd);
  };
  // A burst: 7000 is the hog (8 GiB), 7001 and 7002 are its children; 7003 is another session's, in another process group.
  pid(7000, "opencode", 8192 * 1024, "opencode\0--serve\0--token=ghp_SPECIALTOKEN\0");
  pid(7001, "node", 4096 * 1024, "node\0worker.js\0");
  pid(7002, "bash", 512 * 1024, "bash\0-c\0sleep 1\0");
  pid(7003, "codex", 1024 * 1024, "codex\0run\0", 7003);
  writeFileSync(join(cg, "cgroup.procs"), "7000\n7001\n7002\n7003\n");
  writeFileSync(join(cg, "memory.current"), "13000000000\n");
  const script = samplerScript(out, { every: 0, once: true }).replaceAll("/sys/fs/cgroup", cg).replaceAll("/proc", proc);
  // The script as shipped, run as an executable (its own `#!`): this test's shell stands in for the box's. The loop is ended by the
  // stop marker after its first pass, so one sample is asserted, not a race with a fixed timeout.
  writeFileSync(join(root, "sample.sh"), `#!/bin/sh\n${script}`, { mode: 0o755 });
  // A plain PATH: this test host puts a pause guard first on the agent's PATH, and the box's shell has none.
  const rk = spawnSync(join(root, "sample.sh"), [], { cwd: root, timeout: 20_000, encoding: "utf8", env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin" } });
  assert.equal(rk.status, 0, `the sampler ran one pass: ${rk.stderr}`);
  const sample = readSampler(out);
  assert.ok(sample, "a sample was written");
  assert.deepEqual(sample.processes.map((p) => p.pid), [7000, 7001, 7003, 7002], "sorted by RSS, the 8 GiB hog first");
  assert.equal(sample.processes[0].rss, 8 * 1024 ** 3, "RSS in bytes, from VmRSS");
  assert.equal(sample.processes[0].comm, "opencode");
  assert.match(sample.processes[0].cmdline ?? "", /--token=ghp_SPECIALTOKEN/, "the record keeps the command line whole; the failure text redacts it");
  assert.equal(sample.total, 13000000000);
});

test("readSampler refuses a planted path: a symlink to a host file, and a FIFO that would block", () => {
  const one = mkdtempSync(join(tmpdir(), "kernel-sampler-read-"));
  try {
    const host = join(one, "host.txt");
    writeFileSync(host, JSON.stringify({ processes: [{ pid: 1 }] }));
    const out = join(one, "out"); mkdirSync(out);
    symlinkSync(host, join(out, ".memory-samples.jsonl"));
    assert.equal(readSampler(out), undefined, "a symlink is not followed");
    rmSync(join(out, ".memory-samples.jsonl"));
    // A FIFO at the name: opening it for read would block the kernel; the reader opens it non-blocking and refuses a non-file.
    spawnSync("mkfifo", [join(out, ".memory-samples.jsonl")]);
    assert.equal(readSampler(out), undefined, "a FIFO is not read");
    rmSync(join(out, ".memory-samples.jsonl"));
    // A regular file is read, and only its last whole line.
    writeFileSync(join(out, ".memory-samples.jsonl"), `${"x".repeat(200_000)}{"bad":\n${JSON.stringify({ at: 1, processes: [{ pid: 7, comm: "ok" }] })}\n`);
    assert.deepEqual(readSampler(out)?.processes.map((p) => p.pid), [7], "the last whole line, from a bounded tail");
  } finally { rmSync(one, { recursive: true, force: true }); }
});

test("stopSampler writes the stop marker without following a planted symlink", () => {
  const one = mkdtempSync(join(tmpdir(), "kernel-sampler-stop-"));
  try {
    const out = join(one, "out"); mkdirSync(out);
    const host = join(one, "host.txt"); writeFileSync(host, "keep me");
    symlinkSync(host, join(out, ".memory-samples.stop"));
    stopSampler(out);
    assert.equal(readFileSync(host, "utf8"), "keep me", "the target of a symlink is never opened or truncated");
    // A FIFO at the name: a write-only open with no reader returns at once (ENXIO) instead of stalling the kernel's event loop.
    const fifo = join(one, "fifo"); mkdirSync(fifo);
    assert.equal(spawnSync("mkfifo", [join(fifo, ".memory-samples.stop")]).status, 0);
    const at = Date.now();
    stopSampler(fifo);
    assert.ok(Date.now() - at < 2_000, "the marker's write never waits for a reader");
    // A real marker is written.
    const other = join(one, "other"); mkdirSync(other);
    stopSampler(other);
    assert.equal(readFileSync(join(other, ".memory-samples.stop"), "utf8"), "");
  } finally { rmSync(one, { recursive: true, force: true }); }
});

test("readSampler drops a record with a wrong-typed field instead of letting it throw while a run finalizes", () => {
  const one = mkdtempSync(join(tmpdir(), "kernel-sampler-types-"));
  try {
    const out = join(one, "out"); mkdirSync(out);
    writeFileSync(join(out, ".memory-samples.jsonl"), JSON.stringify({ at: 1, processes: [
      { pid: 11, comm: "ok", rss: 1024 ** 2, cmdline: "node app.js" },
      { pid: 12, comm: 12, rss: "8388608", cmdline: 42 },
      { pid: "13", comm: "no-pid" },
    ] }) + "\n");
    const sample = readSampler(out);
    assert.deepEqual(sample?.processes.map((p) => p.pid), [11, 12], "a numeric pid is kept; the fields that are wrong-typed are dropped");
    assert.equal(sample?.processes[1].cmdline, undefined);
    assert.equal(sample?.processes[1].rss, undefined);
    // The failure text reads only the validated fields: no throw, and no invented size for the dropped ones.
    assert.match(boxFailure({ OOMKilled: true, ExitCode: 137, Error: "", Status: "exited", Memory: 0,
      cgroup: { path: "/sys/fs/cgroup/x", max: 12884901888, oomKill: 1, oomGroup: 1, sampler: sample } }, 137, true), /pid 11 \(ok\), RSS .*node app\.js/);
  } finally { rmSync(one, { recursive: true, force: true }); }
});

test("a shared box's sampler narrows to the run's own process group before its top cut", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(execDir(), ".sampler-pgid-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "out"), proc = join(root, "proc"), cg = join(root, "cg");
  for (const d of [out, proc, cg]) mkdirSync(d);
  const pid = (p: number, comm: string, rssKB: number, pgrp: number) => {
    mkdirSync(join(proc, String(p)));
    writeFileSync(join(proc, String(p), "status"), `Name:\t${comm}\nVmRSS:\t${rssKB} kB\n`);
    writeFileSync(join(proc, String(p), "stat"), `${p} (${comm}) S 1 ${pgrp} ${p} 0 0\n`);
    writeFileSync(join(proc, String(p), "cmdline"), `${comm}\0`);
  };
  // Six other sessions' processes are bigger than this run's two: a box-wide cut would drop the run's entirely.
  pid(8100, "other1", 9 * 1024 * 1024, 8000); pid(8101, "other2", 8 * 1024 * 1024, 8000); pid(8102, "other3", 7 * 1024 * 1024, 8000);
  pid(8103, "other4", 6 * 1024 * 1024, 8000); pid(8104, "other5", 5 * 1024 * 1024, 8000); pid(8105, "other6", 4 * 1024 * 1024, 8000);
  pid(9001, "opencode", 2 * 1024 * 1024, 9000); pid(9002, "node", 1 * 1024 * 1024, 9000);
  writeFileSync(join(cg, "cgroup.procs"), "8100\n8101\n8102\n8103\n8104\n8105\n9001\n9002\n");
  writeFileSync(join(root, "pgid"), "9000\n");
  const script = samplerScript(out, { every: 0, once: true, pgidFile: join(root, "pgid") })
    .replaceAll("/sys/fs/cgroup", cg).replaceAll("/proc", proc);
  writeFileSync(join(root, "sample.sh"), `#!/bin/sh\n${script}`, { mode: 0o755 });
  const rk = spawnSync(join(root, "sample.sh"), [], { cwd: root, timeout: 50_000, encoding: "utf8", env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin" } });
  assert.equal(rk.status, 0, `the sampler ran one pass: ${rk.stderr}`);
  assert.deepEqual(readSampler(out)?.processes.map((p) => p.pid), [9001, 9002], "only this run's process group, even though others are larger");
});

test("the sampler keeps only the top 10 of a burst's processes", { timeout: 60_000 }, async (t) => {
  const base = execDir();
  const root = mkdtempSync(join(base, ".sampler-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "out"); mkdirSync(out);
  const proc = join(root, "proc"), cg = join(root, "cg"); mkdirSync(proc); mkdirSync(cg);
  // 11 pids against a keep of 10: one is dropped, the smallest (7002, 512 kB). The rest scale 8 GiB down to 1 MiB.
  const pids = [7000, 7001, 7002, 7003, 7100, 7101, 7102, 7103, 7104, 7105, 7106];
  const sizes = [8192 * 1024, 4096 * 1024, 512, 1024 * 1024, 256 * 1024, 256 * 1024, 256 * 1024, 256 * 1024, 256 * 1024, 256 * 1024, 256 * 1024];
  pids.forEach((p, i) => {
    mkdirSync(join(proc, String(p)));
    writeFileSync(join(proc, String(p), "status"), `Name:\tproc${i}\nVmRSS:\t${sizes[i]} kB\n`);
    writeFileSync(join(proc, String(p), "stat"), `${p} (proc${i}) S 1 ${p} ${p} 0 0\n`);
    writeFileSync(join(proc, String(p), "cmdline"), `proc${i}\0`);
  });
  writeFileSync(join(cg, "cgroup.procs"), pids.join("\n"));
  const script = samplerScript(out, { every: 0, once: true }).replaceAll("/sys/fs/cgroup", cg).replaceAll("/proc", proc);
  writeFileSync(join(root, "sample.sh"), `#!/bin/sh\n${script}`, { mode: 0o755 });
  const rk = spawnSync(join(root, "sample.sh"), [], { cwd: root, timeout: 50_000, encoding: "utf8", env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin" } });
  assert.equal(rk.status, 0, `the sampler ran one pass: ${rk.stderr}`);
  const top = readSampler(out);
  assert.equal(top?.processes.length, 10, "at most the top 10 processes");
  assert.equal(top?.processes[0].pid, 7000, "the 8 GiB hog is first");
  assert.deepEqual(top?.processes.slice(1, 3).map((p) => p.pid), [7001, 7003], "then the 4 GiB and 1 GiB ones");
  // The seven 256 MiB extras tie (sort is by line text), so only the cap and the dropped smallest are asserted.
  assert.ok(top!.processes.every((p) => p.rss! >= 256 * 1024 * 1024), "none of the kept is below the 256 MiB extras");
  assert.ok(!top?.processes.some((p) => p.pid === 7002), "the smallest (512 kB) is the one dropped");
});

/** The gateway's ledger rows of a job: its holds, as settled. */
const ledger = (h, job) => h.gw.db.prepare("SELECT status, cost_usd FROM calls WHERE run_id = ?").all(job).map((r) => ({ ...r }));

test("a launch whose clone finishes after the kernel began draining starts no run (no kernel would follow it): its box goes back", async (t) => {
  const h = await host(t);
  assert.equal((await h.admit("eng-drain")).state, "deferred"); // its wake goes to the next kernel
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  assert.ok(h.calls.some((c) => c.route === "/job/release"), "the box is released");
});

test("engine-claude settles once: a run whose claude reports total_cost_usd 0.42 leaves one ledger row of 0.42", async (t) => {
  process.env.PATH = `${join(import.meta.dirname, "../../modules/engine-claude/test/bin")}:${process.env.PATH}`;
  const h = await host(t, { metered: true });
  const job = await h.admit("cl-1");
  assert.equal(job.state, "running");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.body.claudeLogin, true); // the plan login mounted into its box
  // The budget it ran with: its hold (10 with headroom), within the limits' room.
  const spec = JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8"));
  assert.equal(spec.budget_usd, 12);
  await until("the job ended", () => h.db.prepare("SELECT state FROM jobs WHERE id = ? AND state = 'done'").get(job.id));
  await until("its hold settled", () => ledger(h, job.id)[0]?.status === "ok");
  // Every settle path again (the end pass, a second end): still one row, at what claude said.
  h.make().tend();
  await wait(100);
  assert.deepEqual(ledger(h, job.id), [{ status: "ok", cost_usd: 0.42 }]);
  assert.deepEqual(h.paused, []); // the agent's words are never classified
});

test("only claude's own error result pauses the provider, never the agent's words", async (t) => {
  process.env.PATH = `${join(import.meta.dirname, "../../modules/engine-claude/test/bin")}:${process.env.PATH}`;
  const h = await host(t, { metered: true });
  const said = await h.admit("cl-3", { full: "our usage limit was hit" }); // the agent says it; claude's result is a success
  await until("the first job ended", () => h.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND state = 'done'").get(said.id));
  const limited = await h.admit("cl-4", { full: "limit" }); // claude's own error result
  await until("the second job failed", () => h.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND state = 'failed'").get(limited.id));
  await until("the provider paused", () => h.paused.length);
  assert.deepEqual(h.paused, ["quota"]);
});

test("killed run settles at the hold", async (t) => {
  process.env.PATH = `${join(import.meta.dirname, "../../modules/engine-claude/test/bin")}:${process.env.PATH}`;
  const h = await host(t, { metered: true });
  // The task has $3 of room left: the hold, and the budget claude gets, are that, never the full 12.
  writeFileSync(join(h.dir, "gateway.json"), JSON.stringify({ task_usd: 3 }));
  const job = await h.admit("cl-2", { full: "hang" }); // the stand-in claude never answers this prompt
  await until("the run started", () => h.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND state = 'running'").get(job.id));
  assert.deepEqual(ledger(h, job.id), [{ status: "reserved", cost_usd: 3 }]);
  assert.equal(JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).budget_usd, 3);
  h.jobs.stopRunning({ job: job.id }, "owner");
  await until("the job ended", () => h.db.prepare("SELECT state FROM jobs WHERE id = ? AND state = 'cancelled'").get(job.id));
  await until("its hold settled", () => ledger(h, job.id)[0]?.status !== "reserved");
  assert.deepEqual(ledger(h, job.id), [{ status: "unsettled", cost_usd: 3 }]);
});

test("admit → box → run: the kernel's key, the job token as the box's credential, the frozen tools in its config, the handbook home", async (t) => {
  const h = await host(t);
  const job = await h.admit("task-1");
  assert.equal(job.state, "running");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.auth, "Bearer kernel-key");
  assert.equal(acquire.body.image, "agent-base");
  assert.deepEqual(acquire.body.roles, ["notes"]); // the launcher's record: what /repo checks for this box
  assert.deepEqual(acquire.body.identity, { name: "Kai", email: "acme-crew@acme.aidenhq.ai" }); // commits as the agent, never the owner
  assert.equal(acquire.body.workspace, join(h.cfg.workDir, "tasks", "PEN-1"));
  assert.match(acquire.body.token, /^ahqj_/);
  // The box's MCP config names exactly the frozen tools; a grant added after admission doesn't reach it.
  assert.match(acquire.body.mcp, /\[mcp_servers\.slack\][^[]*enabled_tools = \["search"\]/);
  assert.match(acquire.body.mcp, /\[mcp_servers\.tasks\]/);
  h.grants["agent-1"].tools.github = ["read"];
  assert.deepEqual(Object.keys((await h.whoami(acquire.body.token)).tools).sort(), ["slack", "tasks"]);
  // Its engine home is this agent's on this task, with its compiled handbook as the instructions file.
  assert.equal(acquire.body.state, join(h.cfg.stateDir, "wait", "agent-1_task-1"));
  assert.equal(readFileSync(join(acquire.body.state, "AGENTS.md"), "utf8"), "# Acme crew handbook\n");
  // The token is this job's, on its own task: another task's job is another token.
  const who = await h.whoami(acquire.body.token);
  assert.deepEqual([who.agent, who.task, who.roles], ["agent-1", "task-1", ["notes"]]);
  const other = await h.admit("task-2");
  const tokenB = h.calls.filter((c) => c.route === "/job")[1].body.token;
  assert.equal((await h.whoami(tokenB)).task, "task-2");
  assert.notEqual(tokenB, acquire.body.token);
  // The end: the box is released, and the token buys nothing any more.
  h.release();
  await until("both boxes released", () => h.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE released > 0").get().n === 2);
  // Each release names the lease it ends (the box's generation), and parks the box for the task's next job (no destroy).
  assert.deepEqual(h.calls.filter((c) => c.route === "/job/release").map((c) => [c.body.gen, c.body.destroy]), [[1, false], [1, false]]);
  await assert.rejects(h.whoami(acquire.body.token), /ended/);
  assert.ok(other.id);
});

/**
 * A declared MCP server the frozen authority or the connections don't emit never starts the run: the job fails naming the
 * server, and the launcher's /job is never called (no box is made).
 */
test("a declared MCP server missing from the frozen tools fails the job by name, before the launcher", async (t) => {
  const h = await host(t);
  h.declared["agent-1"] = ["slack", "github", "tasks"];
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && /github/.test(e.message) && /frozen authority has no tools/.test(e.message));
  const rows = h.db.prepare("SELECT state, final FROM jobs").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "failed");
  assert.match(rows[0].final, /github/);
  assert.match(rows[0].final, /frozen authority has no tools/);
  assert.equal(h.calls.filter((c) => c.route === "/job").length, 0); // never reached
  // A server in the frozen tools but absent from the connections is the same refusal.
  h.declared["agent-1"] = ["slack", "tasks"];
  delete h.conns.slack;
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && /slack/.test(e.message));
  assert.match(h.db.prepare("SELECT final FROM jobs ORDER BY rowid DESC LIMIT 1").get().final, /slack/);
  assert.equal(h.calls.filter((c) => c.route === "/job").length, 0);
});

test("a check-profile job is exempt: its authority has no tools by design", async (t) => {
  const h = await host(t);
  h.grants["agent-1"].profile = "check";
  h.declared["agent-1"] = ["slack", "tasks"];
  const job = await h.admit("task-1");
  const boxed = h.calls.some((c) => c.route === "/job");
  // The fake engine waits for the release file: let it finish even when an assertion below fails, or the file hangs to the timeout.
  // Only wait for a box that was actually launched, so cleanup never replaces the assertion that named the regression.
  try {
    assert.equal(job.state, "running");
    assert.equal(h.calls.filter((c) => c.route === "/job").length, 1);
    assert.doesNotMatch(h.calls.find((c) => c.route === "/job").body.mcp, /\[mcp_servers\./);
  } finally {
    h.release();
    if (boxed) await until("the box released", () => h.db.prepare("SELECT released FROM jobs WHERE id = ?").get(job.id).released > 0);
  }
});

test("a recipe's run is held to its own frozen tools: it starts without its agent's other servers, and not without one of its own", async (t) => {
  const h = await host(t);
  h.grants["agent-1"].routines = { digest: { tools: { tasks: ["create"] } } };
  h.declared["agent-1"] = ["slack", "tasks"];
  const job = await h.admit("task-1", { cause: "routine:digest" });
  const boxed = h.calls.some((c) => c.route === "/job");
  try {
    assert.equal(job.state, "running");
    const mcp = h.calls.find((c) => c.route === "/job").body.mcp;
    assert.match(mcp, /\[mcp_servers\.tasks\]/);
    assert.doesNotMatch(mcp, /\[mcp_servers\.slack\]/);
  } finally {
    h.release();
    if (boxed) await until("the box released", () => h.db.prepare("SELECT released FROM jobs WHERE id = ?").get(job.id).released > 0);
  }
  delete h.conns.tasks;
  await assert.rejects(h.admit("task-2", { cause: "routine:digest" }), (e) => e.status === 500 && /tasks/.test(e.message));
});

test("a job resumes only a session its engine ran in: never one from before the kernel admitted jobs, never one whose resume died at start", async (t) => {
  const h = await host(t);
  const session = (job) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).session;
  // `pid > 0`: these rows are jobs whose engine was spawned (a row with pid 0 never reached one).
  const row = (id, at, sessionId, offset, authority) => h.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, session, offset, released, box) VALUES (?, 'acme-dispatch', 'agent-1', 'task-1', 'wait', 7, '', '', ?, '[]', 0, 0, ?, ?, ?, ?, 1, '{\"container\":\"c\"}')").run(id, at, authority ? "failed" : "done", authority, sessionId, offset);
  row("j-old", 1, "s-old", 500, null); // the old executor's job: its session is in another engine home
  const first = await h.admit("task-1");
  assert.equal(session(first), undefined);
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  row("j-dead", Date.now() + 1000, "s-1", 0, "{}"); // resumed s-1, died before writing anything
  const second = await h.admit("task-1");
  assert.equal(session(second), undefined); // fresh, not s-1 again
});

/**
 * An Engineer's session ends at a landed publish: a wake before it resumes the session, the round after it starts a fresh
 * session whose prompt leads with the handoff (the PR, its branch and head, the reply the publishing job wrote), and a wake in
 * that round with no new publish resumes the round's own session.
 */
test("a round after a publish starts a fresh session from a handoff; a wake before it resumes", async (t) => {
  const h = await host(t);
  const job = (j) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(j.id).dir, "job.json"), "utf8"));
  const done = async (j, session, final) => {
    h.release();
    await until("a job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(j.id).state === "done");
    h.db.prepare("UPDATE jobs SET session = ?, offset = 900, final = ? WHERE id = ?").run(session, final, j.id);
  };
  const first = await h.admit("eng-1", { full: "FULL PROMPT" });
  await done(first, "s-1", "Started on the change.");
  // A wake before any publish: the session resumes.
  const second = await h.admit("eng-1", { full: "FULL PROMPT" });
  assert.equal(job(second).session, "s-1");
  assert.equal(job(second).prompt, "hello");
  // The second job publishes (its record lands), then ends with its reply.
  const at = new Date(Date.now() + 10).toISOString();
  h.published["eng-1"] = [{ agent: "agent-7", branches: [{ repo: "acme/widget", branch: "agent/PEN-1/fix", sha: "a".repeat(40) }], outcome: `PRs: https://github.com/acme/widget/pull/7 at \`${"b".repeat(40)}\``, filed: at, landed: at }];
  await wait(20);
  await done(second, "s-1", "Published #7. Decided: kept the cache per task, because a shared one raced.");
  // The round after the publish (a review finding's wake): a fresh session, led by the handoff, then the full prompt.
  const third = await h.admit("eng-1", { full: "FULL PROMPT" });
  const p = job(third).prompt;
  assert.equal(job(third).session, undefined);
  assert.match(p, /^## Handoff: the published work on this task/);
  assert.match(p, /`acme\/widget` branch `agent\/PEN-1\/fix` pushed at `a{40}`/);
  assert.match(p, /pull\/7 at `b{40}`/);
  assert.match(p, /Decided: kept the cache per task, because a shared one raced\./);
  assert.match(p, /FULL PROMPT$/);
  await done(third, "s-2", "Fixed the finding.");
  // A wake in that round with no new publish resumes the round's own session.
  const fourth = await h.admit("eng-1", { full: "FULL PROMPT" });
  assert.equal(job(fourth).session, "s-2");
  assert.equal(job(fourth).prompt, "hello");
  await done(fourth, "s-2", "Answered.");
});

test("every prompt, resumed or full, leads with the image's shell tools; the box's row doesn't keep them", async (t) => {
  const h = await host(t);
  h.launcher.shellTools = "`gh`, `jq`.";
  const job = (j) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(j.id).dir, "job.json"), "utf8"));
  const first = await h.admit("eng-5", { full: "FULL PROMPT" });
  assert.equal(job(first).prompt, "(Shell tools in your computer: `gh`, `jq`.)\n\nFULL PROMPT");
  assert.equal(JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE id = ?").get(first.id).box).shellTools, undefined);
  h.release();
  await until("a job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  h.db.prepare("UPDATE jobs SET session = 's-1', offset = 900 WHERE id = ?").run(first.id);
  const second = await h.admit("eng-5", { full: "FULL PROMPT" });
  assert.equal(job(second).session, "s-1");
  assert.equal(job(second).prompt, "(Shell tools in your computer: `gh`, `jq`.)\n\nhello");
  assert.equal(h.db.prepare("SELECT full_prompt FROM jobs WHERE id = ?").get(second.id).full_prompt, "(Shell tools in your computer: `gh`, `jq`.)\n\nFULL PROMPT");
});

/** The instructions file is written when a session starts and left alone while it is resumed; a task's 20th turn starts a fresh session. */
test("a resumed session keeps its handbook as it was; a fresh one gets the current handbook", async (t) => {
  const h = await host(t);
  const session = (job) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).session;
  const book = () => readFileSync(join(h.cfg.stateDir, "wait", "agent-1_task-1", "AGENTS.md"), "utf8");
  const done = async (job) => { h.release(); await until("a job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state === "done"); };
  const first = await h.admit("task-1");
  await done(first);
  assert.equal(book(), "# Acme crew handbook\n");
  h.db.prepare("UPDATE jobs SET session = 's-1', offset = 900 WHERE id = ?").run(first.id);
  writeFileSync(join(h.dir, "config/handbooks/agent-1.md"), "# Changed handbook\n");
  const second = await h.admit("task-1");
  assert.equal(session(second), "s-1");
  assert.equal(book(), "# Acme crew handbook\n", "a resumed session's handbook does not change under it");
  await done(second);
  // The session has served 20 jobs: the next starts fresh, and its handbook is today's.
  h.db.prepare("UPDATE jobs SET session = 's-1', offset = 900 WHERE id = ?").run(second.id);
  for (let n = 0; n < 18; n++) h.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, session, offset, released, box) VALUES (?, 'acme-dispatch', 'agent-1', 'task-1', 'wait', 7, '', '', 1, '[]', 0, 0, 'done', '{}', 's-1', 900, 1, '{\"container\":\"c\"}')").run(`j-turn-${n}`);
  const third = await h.admit("task-1");
  assert.equal(session(third), undefined);
  assert.equal(book(), "# Changed handbook\n");
  await done(third);
});

/**
 * A launch that never ran the engine (an MCP preflight refusal here) must not become the session's newest word: the job after
 * it resumes the session the engine actually ran.
 */
test("a session's frozen handbook is kept off the job's writable home, and a link planted at the path never reaches the host", async (t) => {
  const h = await host(t);
  const home = join(h.cfg.stateDir, "wait", "agent-1_task-1");
  const book = () => readFileSync(join(home, "AGENTS.md"), "utf8");
  const sessionOf = (job) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).session;
  const froz = () => join(h.cfg.stateDir, "frozen-handbooks", "wait_agent-1_task-1");
  const done = async (job) => { h.release(); await until("a job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state === "done"); };
  const first = await h.admit("task-1");
  await done(first);
  assert.equal(book(), "# Acme crew handbook\n");
  // The authoritative copy is in kernel-only storage, not in the home the job writes: nothing named for it is left there.
  assert.equal(readFileSync(froz(), "utf8"), "# Acme crew handbook\n");
  assert.equal(existsSync(join(home, ".handbook-frozen.md")), false);
  // Resume, with a link the job left at the home's AGENTS.md (and an old frozen-name file beside it) pointing at a host file: the
  // kernel reads its own copy under the state root, so the job's AGENTS.md is the frozen handbook, never the host's secret, and the
  // host file is untouched.
  h.db.prepare("UPDATE jobs SET session = 's-1', offset = 900 WHERE id = ?").run(first.id);
  const secret = join(h.dir, "host-secret.txt");
  writeFileSync(secret, "host secret");
  for (const name of ["AGENTS.md", ".handbook-frozen.md"]) {
    rmSync(join(home, name), { force: true });
    symlinkSync(secret, join(home, name));
  }
  writeFileSync(join(h.dir, "config/handbooks/agent-1.md"), "# Changed handbook\n");
  const second = await h.admit("task-1");
  try {
    assert.equal(book(), "# Acme crew handbook\n", "the frozen text, not the link's target");
    assert.equal(readFileSync(secret, "utf8"), "host secret", "the host file is never written through the link");
  } finally { await done(second); }
  // A resumed session whose frozen text is gone (a swept state root, a host upgraded from the older file) starts fresh with today's
  // handbook: it is never resumed onto it.
  h.db.prepare("UPDATE jobs SET session = 's-2', offset = 900 WHERE id = ?").run(second.id);
  rmSync(froz());
  const third = await h.admit("task-1");
  try {
    assert.equal(sessionOf(third), undefined, "a fresh session, not the one whose text is gone");
    assert.equal(book(), "# Changed handbook\n");
  } finally { await done(third); }
  // A staging name the job could guess is not used either: a link planted at every `.AGENTS.<pid>.tmp` the kernel might try is
  // never written through (the file is created exclusive under a random name), so the host file stays as it was and the launch runs.
  for (const pid of [process.pid, 1, 2, 3, 4]) { rmSync(join(home, `.AGENTS.${pid}.tmp`), { force: true }); symlinkSync(secret, join(home, `.AGENTS.${pid}.tmp`)); }
  h.db.prepare("UPDATE jobs SET session = 's-4', offset = 900 WHERE id = ?").run(third.id);
  const planted = await h.admit("task-1");
  try {
    assert.equal(book(), "# Changed handbook\n", "the handbook, not the link's target");
    assert.equal(readFileSync(secret, "utf8"), "host secret", "a planted staging link is never written through");
  } finally { await done(planted); }
  // A link at the frozen path is never followed: the kernel's own file is a regular one, so this is refused before the box.
  rmSync(froz(), { force: true });
  mkdirSync(join(h.cfg.stateDir, "frozen-handbooks"), { recursive: true });
  symlinkSync(secret, froz());
  h.db.prepare("UPDATE jobs SET session = 's-3', offset = 900 WHERE id = ?").run(planted.id);
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && e.code === "frozen-handbook-refused" && /not a regular file/.test(e.message));
  assert.equal(readFileSync(secret, "utf8"), "host secret", "the link's target is never read or written");
});

test("a launch that never ran the engine does not erase the session a real run left", async (t) => {
  const h = await host(t);
  const session = (job) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).session;
  const first = await h.admit("task-1");
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  // The run left a resumable session; the next launch is refused before a box.
  h.db.prepare("UPDATE jobs SET session = 's-real', offset = 900 WHERE id = ?").run(first.id);
  h.declared["agent-1"] = ["slack", "github", "tasks"];
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && /github/.test(e.message));
  const refused = h.db.prepare("SELECT state, pid FROM jobs ORDER BY rowid DESC LIMIT 1").get();
  assert.equal(refused.state, "failed");
  assert.equal(refused.pid, 0); // no engine was spawned, so it never ran
  // The refusal alone, with nothing else newer, must not turn the resume into a fresh start.
  h.declared["agent-1"] = ["slack", "tasks"];
  const afterRefusal = await h.admit("task-1");
  try {
    assert.equal(session(afterRefusal), "s-real");
  } finally {
    // The fake engine waits for the release file: let it finish even when the assertion fails.
    h.release();
    await until("the job after the refusal ends", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(afterRefusal.id).state === "done");
  }
  // A box whose exec never started the engine records no session and reads no events: it never ran, so it must be skipped
  // for the session before it to come back. (The refusal above is the no-box case.)
  h.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, session, offset, released, box) VALUES ('j-exec-failed', 'acme-dispatch', 'agent-1', 'task-1', 'wait', 7, '', '', ?, '[]', 0, 0, 'failed', '{}', NULL, 0, 1, '{\"container\":\"c\"}')").run(Date.now() + 1000);
  const boxed = await h.admit("task-1");
  try {
    assert.ok(session(boxed), "a box whose engine never ran must not mask the session before it");
  } finally {
    h.release();
    await until("the boxed job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(boxed.id).state === "done");
  }
});

test("a job's .aidenhq/out files are attached to its task when it ends: regular files only (a link is refused, never read), at most 20, once", async (t) => {
  const h = await host(t);
  const secretFile = join(h.dir, "host-secret.txt");
  writeFileSync(secretFile, "host secret");
  const out = join(h.cfg.workDir, "tasks", "PEN-1", ".aidenhq", "out");
  const job = await h.admit("task-1"); // creates the workspace
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "report.md"), "# done\n");
  writeFileSync(join(out, "home.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(out, ".hidden"), "x");
  symlinkSync(secretFile, join(out, "leak.txt"));
  mkdirSync(join(out, "sub"));
  for (let i = 0; i < 25; i++) writeFileSync(join(out, `z${String(i).padStart(2, "0")}.txt`), `n${i}`);
  h.release();
  await until("the box released", () => h.db.prepare("SELECT released FROM jobs WHERE id = ?").get(job.id).released > 0);
  const names = h.attached.map((a) => a.name);
  assert.equal(names.length, 20);
  assert.deepEqual(names.slice(0, 2), ["home.png", "report.md"]);
  assert.equal(h.attached[0].type, "image/png");
  assert.ok(!names.includes("leak.txt") && !names.includes(".hidden") && !names.includes("sub"));
  assert.ok(h.attached.every((a) => a.task === "task-1" && !a.data.includes("host secret")));
});

/**
 * The stale-session recovery: a turn that resumed a session its engine can no longer find (Codex's "no rollout found") is
 * cleared and re-run at once on a fresh one, with the full first-turn prompt — not reported failed, and never twice.
 */
test("a resumed session Codex can't record a rollout for is cleared and the turn runs again fresh", async (t) => {
  const h = await host(t);
  h.grants["agent-1"].engine = "stale-record";
  h.grants["agent-1"].engines = ["stale-record"];
  // A finished run on this engine first, so the session's frozen handbook is in place and the next run resumes it.
  const first = await h.admit("task-1");
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  h.db.prepare("UPDATE jobs SET session = 's-gone', offset = 900 WHERE id = ?").run(first.id);
  const job = await h.admit("task-1", { full: "the whole conversation" });
  await until("the job to end", () => ["done", "failed"].includes(h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state));
  const v = h.db.prepare("SELECT state, exit, session, final FROM jobs WHERE id = ?").get(job.id);
  assert.deepEqual([v.state, v.exit], ["done", 0], "the stale resume is not the run's end: the fresh one is");
  assert.equal(v.session, "s-new");
  const outDir = JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE id = ?").get(job.id).box).outDir;
  const spec = (dir) => JSON.parse(readFileSync(join(outDir, dir, "job.json"), "utf8"));
  assert.equal(spec("job").session, "s-gone");
  assert.equal(spec("job-2").session, undefined, "the turn runs again on a fresh session");
  assert.equal(spec("job-2").prompt, "the whole conversation", "with the full first-turn prompt");
  assert.equal(h.db.prepare("SELECT session FROM jobs WHERE id = ?").get(first.id).session, null, "the stored session is cleared");
  assert.equal(v.final, "fresh: the whole conversation");
  assert.ok(!v.final.includes("failed to record rollout items"), "nothing told the task its run failed");
});

test("a resumed session whose write_stdin reached a dead shell is cleared and the turn runs again fresh", async (t) => {
  const h = await host(t);
  h.grants["agent-1"].engine = "stale-stdin";
  h.grants["agent-1"].engines = ["stale-stdin"];
  // A finished run on this engine first, so the session's frozen handbook is in place and the next run resumes it.
  const first = await h.admit("task-1");
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  h.db.prepare("UPDATE jobs SET session = 's-gone', offset = 900 WHERE id = ?").run(first.id);
  const job = await h.admit("task-1", { full: "the whole conversation" });
  await until("the job to end", () => ["done", "failed"].includes(h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state));
  const v = h.db.prepare("SELECT state, exit, session, final FROM jobs WHERE id = ?").get(job.id);
  assert.deepEqual([v.state, v.exit], ["done", 0], "the dead shell's tool error is not the run's end: the fresh one is");
  assert.equal(v.session, "s-new");
  const outDir = JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE id = ?").get(job.id).box).outDir;
  const spec = (dir) => JSON.parse(readFileSync(join(outDir, dir, "job.json"), "utf8"));
  assert.equal(spec("job").session, "s-gone");
  assert.equal(spec("job-2").session, undefined, "the turn runs again on a fresh session");
  assert.equal(spec("job-2").prompt, "the whole conversation", "with the full first-turn prompt");
  assert.equal(h.db.prepare("SELECT session FROM jobs WHERE id = ?").get(first.id).session, null, "the stored session is cleared");
  assert.equal(v.final, "fresh: the whole conversation");
  assert.ok(!v.final.includes("write_stdin failed"), "nothing told the task its run failed");
});

test("a fresh run that reports a rollout-recording or dead-shell error is not run again", async (t) => {
  for (const [engine, error] of [["stale-record-always", /failed to record rollout items: thread/], ["stale-stdin-always", /write_stdin failed: Unknown process id/]]) {
    const h = await host(t);
    h.grants["agent-1"].engine = engine;
    h.grants["agent-1"].engines = [engine];
    const job = await h.admit("task-1", { full: "the whole conversation" });
    await until("the job to end", () => ["done", "failed"].includes(h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state));
    const v = h.db.prepare("SELECT state, exit, final FROM jobs WHERE id = ?").get(job.id);
    assert.equal(v.state, "failed", engine);
    assert.match(v.final, error);
    const outDir = JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE id = ?").get(job.id).box).outDir;
    assert.equal(existsSync(join(outDir, "job-2")), false, `${engine}: a run that started fresh is never retried`);
  }
});

test("a resumed run that only read a stale-session phrase in its own output fails, rather than restarting", async (t) => {
  const h = await host(t);
  h.grants["agent-1"].engine = "stale-echo";
  h.grants["agent-1"].engines = ["stale-echo"];
  const first = await h.admit("task-1");
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  h.db.prepare("UPDATE jobs SET session = 's-gone', offset = 900 WHERE id = ?").run(first.id);
  const job = await h.admit("task-1", { full: "the whole conversation" });
  await until("the job to end", () => ["done", "failed"].includes(h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state));
  const v = h.db.prepare("SELECT state, exit, session, final FROM jobs WHERE id = ?").get(job.id);
  assert.equal(v.state, "failed", "the run failed for its own reason");
  assert.equal(v.exit, 1);
  assert.equal(v.session, "s-gone", "the session it read about is kept: it is not cleared");
  assert.match(v.final, /provider error/);
  const outDir = JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE id = ?").get(job.id).box).outDir;
  assert.equal(existsSync(join(outDir, "job-2")), false, "the run's own output quoting the phrase is not a reason to run it again");
  assert.equal(h.db.prepare("SELECT session FROM jobs WHERE id = ?").get(first.id).session, "s-gone", "the stored session is not cleared");
});

test("buildJob writes the job's connections, its models, and a standing box's own folders", async (t) => {
  const h = await host(t);
  const jobDir = join(h.dir, "boxes", "job-x");
  mkdirSync(jobDir);
  const servers = jobServers({ github: ["github_issue_read"] }, { github: { tool_timeout_sec: 60 } }, "http://gw");
  const box = { container: "c1", envFile: "/e", outDir: join(h.dir, "boxes"), boxOut: "/aidenhq-out/l1", workdir: "/sessions/PEN-1", stateIn: "/engine-state/agent-9_session-1", servers };
  const { argv, spec } = buildJob({ cfg: h.cfg, engine: { kind: "wait", model: "acme/m1" }, worktree: "/w", jobDir, box, boxWrap: "", models: ["acme/m1", "acme/m2"], api: "responses" });
  assert.equal(spec.model.api, "responses");
  assert.deepEqual(spec.mcp, [{ name: "github", url: "http://gw/c/github/mcp", token_env: "AIDENHQ_RUN_TOKEN", tools: ["github_issue_read"], tool_timeout_s: 60 }]);
  assert.deepEqual(spec.model.models, ["acme/m1", "acme/m2"]);
  assert.equal(spec.state, "/engine-state/agent-9_session-1");
  assert.equal(argv[argv.indexOf("-w") + 1], "/sessions/PEN-1");
  assert.equal(argv.at(-1), "/aidenhq-out/l1/job-x");
});

test("a session job: the standing box, its sessions workspace, a long token, and a release that names its lease", async (t) => {
  const h = await host(t);
  await h.admit("session-1");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.body.standing, true);
  assert.equal(acquire.body.workspace, join(h.cfg.workDir, "sessions", "PEN-1"));
  const exp = JSON.parse(Buffer.from(acquire.body.token.slice("ahqj_".length).split(".")[0], "base64url").toString()).x;
  assert.ok(exp - Date.now() > 300 * 24 * 3600_000, "the token outlives the job's deadline; whoami ends it with the job");
  const row = h.db.prepare("SELECT box FROM jobs WHERE task = 'session-1'").get();
  assert.deepEqual(JSON.parse(row.box).servers.map((s) => s.name), ["slack"], "the job's connections stay on its row");
  h.release();
  await until("the lease released", () => h.calls.find((c) => c.route === "/job/release"));
  const { container, ...rest } = h.calls.find((c) => c.route === "/job/release").body;
  assert.match(container, /^aidenhq-computer-k/);
  assert.deepEqual(rest, { gen: 1, lease: "l-00000001", destroy: false }, "only its lease ends: the standing box stays");
});

test("a code-mode engine's launch: no MCP config, its tools listed through the kernel's proxy as the job and published in its home", async (t) => {
  const h = await host(t);
  await h.admit("code-1");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.body.mcp, "", "no Codex MCP block");
  const box = JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE task = 'code-1'").get().box);
  assert.deepEqual(box.servers, [], "no engine@1 mcp list");
  assert.deepEqual(box.tools, { dir: "/engine-state/agent-8_code-1/aidenhq-tools", index: "/engine-state/agent-8_code-1/aidenhq-tools/README.md" });
  assert.ok(h.kernelSeen.some((s) => s.url === "/c/slack/mcp" && s.method === "tools/list" && s.auth === `Bearer ${acquire.body.token}`), "listed as the job");
  const home = join(h.cfg.stateDir, "code", "agent-8_code-1", "aidenhq-tools");
  assert.match(readFileSync(join(home, "README.md"), "utf8"), /`slack\/`: 1 tool, available/);
  assert.match(readFileSync(join(home, "slack", "search.ts"), "utf8"), /call\("slack", "search", args, \{ timeoutS: 330 \}\)/);
  h.release();
});
