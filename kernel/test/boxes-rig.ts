// The kernel owns an admitted job's computer (boxes.ts) against a fake launcher: admit → box → run, the job token as the box's
// only credential (its tools the frozen ones, its task its own, dead once the job ends), the box released at the end, and a
// restarted kernel renewing the lease of a job still running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAdmission } from "../src/admission.ts";
import { createBoxes, launcherClient } from "../src/boxes.ts";
import { createOnce } from "../src/once.ts";
import { createIdentity } from "../src/identity.ts";
import { admittedJob, createJobs } from "../src/jobs.ts";
import { createJobTools } from "../src/jobtools.ts";
import { OPENROUTER_ACTIVE, gateway } from "./gateway-rig.ts";
import { createMeter } from "../src/meter.ts";

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const BIN = mkdtempSync(join(tmpdir(), "kernel-boxes-bin-"));
writeFileSync(join(BIN, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "fixtures/docker.ts")}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${BIN}:${process.env.PATH}`;

/** A host: sandbox folders, an engine that waits for a `release` file then answers, a fake launcher recording its calls. */
export async function host(t, { metered = false } = {}) {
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

export const execDir = () => {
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
export async function until(what, ok, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const v = await ok(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}

/** The gateway's ledger rows of a job: its holds, as settled. */
export const ledger = (h, job) => h.gw.db.prepare("SELECT status, cost_usd FROM calls WHERE run_id = ?").all(job).map((r) => ({ ...r }));
