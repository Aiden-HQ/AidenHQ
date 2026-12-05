#!/usr/bin/env node
// The computer launcher: runs on the host as the AidenHQ user (docker group), systemd user unit aidenhq-computers.
// Control API (backplane gateway): POST /progress {agentId} (bearer computer_progress_token, opens nothing else), GET /health.
// Gateway (computers network, boxes only; a box's only credential is its job token ahqj_, known here by hash), passed on to the kernel with that token:
//   POST /api/v1/responses | chat/completions | messages, GET /api/v1/models, /api/v1/provider  model gateway
//   /c/<connection>/mcp  tool proxy (the kernel checks grants and holds the keys)
//   POST /repo {repo, sha}  repo-checkout snapshot into /workspace/repos/<name> (kernel checks the repo-checkout role)
//   POST /v1/writes, GET /v1/writes/<id>, POST /v1/jobtools/...  `aidenhq` commands and module job tools
// Jobs (bearer launcher_kernel_key, opens nothing else); the job's process runs via the kernel's own `docker exec`:
//   POST /job  lease the task's parked box if it fits (lib.ts compatKey), else a new one; {standing: true} leases a session slot in the one standing box (standing.ts)
//   POST /job/renew  the kernel still follows the job (also on adoption)
//   POST /job/release  revoke the token and park the box for the task's next job (restarted), or destroy it (`destroy`, or parking failed); a session lease stops its process group instead (session-stop); idempotent, an earlier lease's release touches nothing
//   POST /check  one check run's box, only its snapshot and out folder (kernel/src/checkjobs.ts)
//   POST /build  one BuildKit build box (builder.ts)
//   POST /claude/start  the claude box up (standing.ts ClaudeBox); only a /job with `claudeLogin: true` gets its login folder
import http from "node:http";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDE_BOX, claudeBoxArgs, claudeLoginMount, engineFolder, MAX_CHECK_MIN, WARM_MS, standingMounts,  forwardModel, forwardModelList, PROGRESS_SCRIPT, UNTAR_SCRIPT, boxOf, checkoutDest, compatKey, Jobs, loadJobs, tokenHash, JOB_HOME, JOB_ROUTES, CHECK_ROUTES, checkMounts, admit, controlAllowed, jobEnvFile, jobFolder, jobMounts, reapLapsed, builtImage, dockerRunArgs, stale, drainServers } from "./lib.ts";
import type { Box } from "./lib.ts";
import { BUILD_ID, BUILDER_REF, LOCAL_TAG, buildMounts, buildRunArgs } from "./builder.ts";
import { ClaudeBox, STANDING_AGENT, Standing, dropStandingFiles } from "./standing.ts";
import { createSessionProxy } from "./session-proxy.ts";

type Failure = Error & { status?: number };

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dotenv: Record<string, string> = {};
if (existsSync(path.join(repo, ".env"))) {
  for (const line of readFileSync(path.join(repo, ".env"), "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) dotenv[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
}
const env = (k: string, d?: string | number) => (process.env[k] ?? dotenv[k] ?? d) as string;
const configDir = path.resolve(repo, env("AIDENHQ_CONFIG_DIR", "config"));
// Extra engine-folder trees besides the product checkout: the instance checkout (at the applied commit) and the sources cache (scripts/compiler/sources.ts defaultCache).
const instanceDir = env("AIDENHQ_INSTANCE_DIR");
const sourcesDir = env("AIDENHQ_SOURCES_DIR", path.join(os.homedir(), ".cache/aidenhq/sources"));
const secretsDir = env("AIDENHQ_SECRETS_DIR");
if (!secretsDir) throw new Error("AIDENHQ_SECRETS_DIR is not set (.env)");
const secret = (n: string) => { try { return readFileSync(path.join(secretsDir, n), "utf8").trim(); } catch { return ""; } };

const readJson = (f: string) => JSON.parse(readFileSync(f, "utf8"));
// A fresh install enables this unit before the compile writes computers.json: wait quietly, no crash loop.
const computersJson = path.join(configDir, "computers.json");
if (!existsSync(computersJson)) {
  console.log(new Date().toISOString(), `${computersJson} isn't written yet; waiting for the compile`);
  while (!existsSync(computersJson)) await new Promise((r) => setTimeout(r, 1000));
}
const CFG = {
  control: { host: "10.231.0.1", port: 8199 },
  gateway: { host: "10.231.2.1", port: 8200 },
  network: "aidenhq-computers",
  prefix: "aidenhq-computer-",
  limits: {
    memory: env("AIDENHQ_COMPUTERS_MEMORY", "6g"), cpus: Number(env("AIDENHQ_COMPUTERS_CPUS", 2)), shm: "1g", pids: 1024,
    // The standing session box: about 8 sessions at roughly 1.3 GB each.
    session: { memory: env("AIDENHQ_SESSIONS_MEMORY", "12g"), cpus: Number(env("AIDENHQ_SESSIONS_CPUS", 4)), shm: "1g", pids: 4096 },
  },
  computersFile: path.join(configDir, "computers.json"),
  composeProject: env("COMPOSE_PROJECT_NAME", "aidenhq"),
  // The host's work and state dirs (computers.json). Read at each use: an apply that moves them doesn't restart the launcher.
  get runnerWork(): string { return readJson(path.join(configDir, "computers.json")).work_dir; },
  get runnerState(): string { return readJson(path.join(configDir, "computers.json")).state_dir; },
};
const GATEWAY_URL = `http://${CFG.gateway.host}:${CFG.gateway.port}`;
const dataDir = path.resolve(repo, env("AIDENHQ_DATA_DIR", "data"));
const MODEL_GATEWAY_URL = "http://127.0.0.1:8201";
const KERNEL_URL = "http://10.231.0.1:3130";
const PROGRESS_TOKEN = secret("computer_progress_token");
const SESSION_KEY = secret("computer_session_key");
const KERNEL_KEY = secret("launcher_kernel_key");

// Docker's embedded DNS (127.0.0.11) relies on iptables inside the netns, which gVisor's netstack never sees.
const stateDir = path.join(os.homedir(), ".local/state/aidenhq-computers");
mkdirSync(stateDir, { recursive: true });
const resolvConf = path.join(stateDir, "resolv.conf");
// Claude login folder (CLAUDE_CONFIG_DIR): in the launcher's state, outside the data dir so no backup copies it.
const claudeLoginDir = path.join(stateDir, "claude-login");
writeFileSync(resolvConf, "nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const DEBUG = env("AIDENHQ_COMPUTERS_DEBUG") === "1"; // logs every exec's env keys, never values
/** Pool size: computers_max plus the fixed check-job number; the kernel admits agent and check jobs each against its own. */
const maxBoxes = () => {
  const { max, checks } = readJson(CFG.computersFile);
  if (!Number.isInteger(max) || max < 1 || !Number.isInteger(checks) || checks < 1) throw fail(500, "computers.json has no max or checks (run scripts/compile.ts)");
  return max + checks;
};
const boxes = new Map<string, Box>();
// Job records (lease, task, token hash), saved 0600: a restart reloads them before it admits or reaps.
const jobs = new Jobs();
const jobsFile = path.join(stateDir, "jobs.json");
// A missing file is a first start (nothing saved yet); an unreadable one refuses the start rather than passing for an empty one.
try { loadJobs(jobs, jobsFile); } catch (e) { log((e as Error).message); throw e; }
// A draining launcher runs beside the next one (SIGUSR2): from then on the next owns the jobs file.
let draining = false;
const saveJobs = () => { if (draining) return; try { writeFileSync(`${jobsFile}.tmp`, JSON.stringify(jobs.dump()), { mode: 0o600 }); renameSync(`${jobsFile}.tmp`, jobsFile); } catch (e) { log("couldn't save jobs:", (e as Error).message); } };
const held = (name: string) => jobs.leased(name);
const jobEnvDir = path.join(stateDir, "jobs");
mkdirSync(jobEnvDir, { recursive: true, mode: 0o700 });
const standingOutDir = path.join(jobEnvDir, "standing");

function docker(args: string[], opts: { stdin?: string; timeoutMs?: number } = {}) {
  return new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }>((resolve) => {
    const c = spawn("docker", args, { stdio: [opts.stdin != null ? "pipe" : "ignore", "pipe", "pipe"] });
    let out = "", err = "", timedOut = false;
    const t = opts.timeoutMs! > 0 ? setTimeout(() => { timedOut = true; c.kill("SIGKILL"); }, opts.timeoutMs) : null;
    c.stdout!.on("data", (d) => (out += d));
    c.stderr!.on("data", (d) => (err += d));
    c.on("error", (e) => { if (t) clearTimeout(t); resolve({ exitCode: 1, signal: null, timedOut: false, stdout: out, stderr: e.message }); });
    c.on("close", (code, signal) => { if (t) clearTimeout(t); resolve({ exitCode: timedOut ? null : code, signal, timedOut, stdout: out, stderr: err }); });
    if (opts.stdin != null) c.stdin!.end(opts.stdin);
  });
}
// "missing" only when Docker says so: an unresponsive daemon is not a gone box.
const jobState = async (name: string) => {
  const r = await docker(["inspect", "-f", "{{.State.Status}}", name], { timeoutMs: 15_000 });
  if (r.exitCode === 0) return r.stdout.trim();
  return /no such (object|container)/i.test(r.stderr) ? "missing" : "unknown";
};
const ours = (name: unknown): name is string => typeof name === "string" && name.startsWith(CFG.prefix) && /^[a-z0-9-]+$/.test(name);
const fail = (status: number, msg: string) => Object.assign(new Error(msg), { status });

// A box Docker didn't remove keeps its record and slot (never evicted), is retried every minute and counts busy while being removed; callers share the one removal in flight.
const unremoved = new Set<string>();
const removing = new Map<string, Promise<boolean>>();
function destroy(name: string, why: string) {
  let p = removing.get(name);
  if (!p) {
    p = remove(name, why).finally(() => removing.delete(name));
    removing.set(name, p);
  }
  return p;
}
async function remove(name: string, why: string) {
  const b = boxes.get(name);
  if (b) b.busy++;
  const j = jobs.get(name);
  if (j?.tokenHash) { delete j.tokenHash; saveJobs(); }
  // -v: drops anonymous volumes (the build box's BuildKit state).
  const r = await docker(["rm", "-f", "-v", name], { timeoutMs: 30_000 });
  if (r.exitCode !== 0 && (await jobState(name)) !== "missing") {
    if (b) b.busy--;
    unremoved.add(name);
    log("couldn't destroy", name, why, r.stderr.trim());
    return false;
  }
  unremoved.delete(name);
  boxes.delete(name);
  if (j?.standing) dropStandingFiles(jobEnvDir, name, j.leases ?? []);
  if (jobs.delete(name)) saveJobs();
  rmSync(path.join(jobEnvDir, `${name}.env`), { force: true });
  rmSync(path.join(jobEnvDir, name), { recursive: true, force: true });
  log("destroyed", name, why);
  return true;
}

function retire(name: string, why: string) {
  if (jobs.retire(name)) saveJobs();
  return destroy(name, why);
}

/** Clears what a released job left in its box's out folder (the folder itself stays, it is the mount). Throws unless then empty. */
const outTrash = path.join(stateDir, "trash");
function emptyOut(outDir: string) {
  mkdirSync(outTrash, { recursive: true, mode: 0o700 });
  for (const n of readdirSync(outDir)) {
    const to = path.join(outTrash, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    renameSync(path.join(outDir, n), to);
    // ignore: a leftover trash folder is removed at the next start
    void rm(to, { recursive: true, force: true }).catch(() => {});
  }
  if (readdirSync(outDir).length) throw new Error("its out folder isn't empty");
}

/** The job is over: revoke the token and park the box. A restart ends every process the job left and keeps mounts and files; env file and out contents go. Any failing step destroys the box. Busy while parking. */
const parking = new Map<string, Promise<boolean>>();
const PARK_TMP = 'u=$(id -u); find /tmp /var/tmp -mindepth 1 -user "$u" -delete 2>/dev/null; find /tmp /var/tmp -mindepth 1 -user "$u" 2>/dev/null | head -1';
function park(name: string) {
  let p = parking.get(name);
  if (!p) {
    p = (async () => {
      const b = boxes.get(name);
      if (b) b.busy++;
      jobs.revoke(name); saveJobs();
      try {
        rmSync(path.join(jobEnvDir, `${name}.env`), { force: true });
        // Restart first, so nothing still writes while the out folder is cleared.
        const r = await docker(["restart", "-t", "0", name], { timeoutMs: 60_000 });
        if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `docker restart ${r.exitCode ?? r.signal}`);
        // A restart keeps the box's disk: clear the job's temp folders too.
        const t = await docker(["exec", name, "sh", "-c", PARK_TMP], { timeoutMs: 60_000 });
        if (t.exitCode !== 0 || t.stdout.trim()) throw new Error(`its temp folders weren't cleared ${t.stderr.trim()}`);
        emptyOut(path.join(jobEnvDir, name));
        if (draining || !jobs.park(name)) throw new Error(draining ? "the launcher is restarting" : "its record went");
        saveJobs();
        log("parked", name);
        return true;
      } catch (e) {
        await retire(name, `couldn't be parked (${(e as Error).message})`);
        return false;
      } finally {
        if (b) { b.busy--; b.lastUsed = Date.now(); }
      }
    })().finally(() => parking.delete(name));
    parking.set(name, p);
  }
  return p;
}

/** The one computer image's tag (computers.json `image`): every box runs it. */
function imageTag(): string {
  const tag = readJson(CFG.computersFile).image;
  // 503, which the kernel retries: an apply writes the new computers.json just before it restarts this launcher.
  if (typeof tag !== "string" || !tag) throw fail(503, "computers.json names no computer image yet (the apply writes it)");
  return tag;
}
const currentImage = async () => (await builtImage(imageTag(), docker, log)).id;
/** A free slot for a new box: evict the least recently used idle box (never a leased job's); all busy: wait. 45 s total, inside the kernel's 120 s call. */
async function makeRoom() {
  for (const end = Date.now() + 45_000; ;) {
    const max = maxBoxes();
    // The standing session box holds no pool slot (sessions are bounded by max_parallel).
    const evict = admit(new Map([...boxes].filter(([n]) => !jobs.get(n)?.standing)), max, (n) => held(n) || unremoved.has(n));
    if (evict === null) return;
    if (evict !== "wait" && (await retire(evict, "evicted (computers full)"))) return;
    if (Date.now() >= end) throw fail(503, `all ${max} computers are busy; try again shortly`);
    if (evict === "wait") await new Promise((r) => setTimeout(r, 1000));
  }
}
const newName = () => CFG.prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
/**
 * The superseded computer-image sweep (ops/prune-computer-images.sh) for a fresh retirement: the only path that frees a
 * labelled image, taken under the host's apply lock (fd 8, as ops/security-sbom.sh does) so it never races an apply's build or
 * its own sweep. An apply holding the lock already frees the image once it is good, so a busy lock skips this pass.
 */
const sweepImages = () =>
  new Promise<void>((resolve) => {
    const records = path.join(env("AIDENHQ_STATE_DIR", path.join(os.homedir(), ".local/state/aidenhq")), "local-builds");
    mkdirSync(dataDir, { recursive: true });
    const c = spawn("bash", ["-c", 'exec 8>>"$1" || exit 1; flock -n 8 || exit 75; exec bash "$2" "$3"', "sweep", path.join(dataDir, "apply.lock"), path.join(repo, "ops/prune-computer-images.sh"), records], { cwd: repo, stdio: "ignore" });
    c.on("error", (e) => { log("computer-image sweep:", e.message); resolve(); });
    c.on("close", (code) => {
      if (code === 75) log("computer-image sweep skipped: an apply holds the lock and frees the image once it is good");
      else if (code !== 0) log("computer-image sweep failed", code ?? "signal");
      resolve();
    });
  });
const standing = new Standing({ jobs, boxes, docker, save: saveJobs, log, envDir: jobEnvDir, newName, jobState, retire, destroy, sweepImages, draining: () => draining });

async function progress({ agentId }: { agentId?: unknown }) {
  // Only a leased box runs a job; a parked one holds the last job's log.
  const box = typeof agentId === "string" ? boxOf(new Map([...boxes].filter(([n]) => held(n))), agentId) : undefined;
  if (!box) return { lines: [] };
  const r = await docker(["exec", box, "sh", "-c", PROGRESS_SCRIPT], { timeoutMs: 8000 });
  return { lines: r.exitCode === 0 ? r.stdout.split("\n").filter(Boolean) : [] };
}

const JOB_USER = `${process.getuid!()}:${process.getgid!()}`;
const IDENTIFIER = /^[A-Z][A-Z0-9]*-\d+$/;

const claudeBox = new ClaudeBox({ docker, name: CLAUDE_BOX, log, runArgs: async () => claudeBoxArgs({ image: await currentImage(), network: CFG.network, limits: CFG.limits, resolvConf, loginDir: claudeLoginDir, user: JOB_USER }) });
const activeProvider = (): string | undefined => {
  try { return String(JSON.parse(readFileSync(path.join(dataDir, "kernel", "provider.json"), "utf8")).provider ?? ""); }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined; }
};

const jobControl = {
  async "/job"({ job, agentId, issueId, identifier, workspace, engine, state, identity, token, mcp, roles, standing: standingBox, claudeLogin }: { standing?: boolean; claudeLogin?: boolean; job?: string; agentId: string; issueId: string; identifier: string; workspace: string; engine: string; state: string; identity?: { name?: unknown; email?: unknown; agent?: unknown }; token: string; mcp: string; roles: string[] }, { kernel = false }: { kernel?: boolean } = {}) {
    if (!kernel) throw fail(403, "job boxes are the kernel's");
    if (job !== undefined && (typeof job !== "string" || !job)) throw fail(400, "a job id is a string");
    if (typeof agentId !== "string" || !agentId || typeof issueId !== "string" || !issueId) throw fail(400, "agentId and issueId required");
    if (typeof identifier !== "string" || !IDENTIFIER.test(identifier)) throw fail(400, "identifier must be the task's, e.g. PEN-7");
    if (typeof token !== "string" || !token.startsWith("ahqj_") || /\s/.test(token) || typeof mcp !== "string") throw fail(400, "the kernel sends the job's token and its MCP config");
    if (!Array.isArray(roles) || roles.some((r) => typeof r !== "string")) throw fail(400, "the kernel sends the job's frozen roles");
    // The job's engine (engine@1): its module folder mounted read-only; only engine-claude gets the plan login folder, read-write.
    if (typeof engine !== "string") throw fail(400, "engine is the job's engine kind");
    const entry = (() => { try { return readJson(path.join(configDir, "engines.json"))[engine]; } catch { return undefined; } })();
    const engineDir = engineFolder(engine, entry, { product: repo, instance: instanceDir, sources: sourcesDir }, claudeLogin === true);
    const tag = imageTag();
    const login = claudeLogin === true ? [claudeLoginMount(claudeLoginDir)] : [];
    if (standingBox === true) {
      const sessions = path.join(CFG.runnerWork, "sessions");
      jobFolder(workspace, sessions, identifier);
      const stateName = `${agentId}/${issueId}`.replace(/[^\w.-]/g, "_");
      const stateRoot = path.join(CFG.runnerState, engine);
      jobFolder(state, stateRoot, stateName);
      const { id: image, tools } = await builtImage(tag, docker, log);
      return { ...(await standing.lease({
        agentId, job, issueId, identifier, workspace, token, roles, stateIn: `/engine-state/${stateName}`,
        runArgs: (name) => dockerRunArgs({ name, image, agentId: STANDING_AGENT, network: CFG.network, limits: { ...CFG.limits, ...CFG.limits.session }, mounts: [...standingMounts({ resolvConf, sessionsDir: sessions, outDir: standingOutDir, stateDir: stateRoot, runnerWork: CFG.runnerWork, engineDir }), ...login], user: JOB_USER, labels: ["aidenhq.standing=1"], home: "/aidenhq-out", workdir: "/sessions" }),
        env: (lease) => jobEnvFile({ token, mcp, gatewayUrl: GATEWAY_URL, identity, lease }),
      })), shellTools: tools };
    }
    // Exactly this task's folder and its engine's state folder (per agent, kernel/src/sandbox.ts engineState), real directories with no symlink below the work dirs.
    jobFolder(workspace, path.join(CFG.runnerWork, "tasks"), identifier);
    jobFolder(state, path.join(CFG.runnerState, engine), `${agentId}/${issueId}`.replace(/[^\w.-]/g, "_"));
    const codexHome = state;
    const runArgs = (name: string, image: string) => dockerRunArgs({ name, image, agentId, network: CFG.network, limits: CFG.limits, mounts: [...jobMounts({ resolvConf, workspace, outDir: path.join(jobEnvDir, name), codexHome, runnerWork: CFG.runnerWork, repo, engineDir, roles }), ...login], user: JOB_USER, labels: [`aidenhq.job=${issueId}`], home: JOB_HOME });
    // The image by ID: a tag rebuilt since is another image (an unbuilt tag is a 503).
    const { id: image, tools } = await builtImage(tag, docker, log);
    const envText = jobEnvFile({ token, mcp, gatewayUrl: GATEWAY_URL, identity });
    let before = jobs.byIssue(issueId);
    if (before && parking.has(before.container)) { await parking.get(before.container); before = jobs.byIssue(issueId); }
    if (before?.retired) { await removing.get(before.container); before = jobs.byIssue(issueId); }
    if (before?.retired) throw fail(409, `the task's last box ${before.container} is still being removed`);
    if (before && !before.parked && (await jobState(before.container)) === "missing") { await destroy(before.container, "gone before the task's next box"); before = undefined; }
    else if (before && !before.parked) throw fail(409, `the task's last box ${before.container} is still up: release it first`);
    if (before) {
      // The parked box is reused only if its exact run line and every mount source match (compatKey) and it still runs.
      const name = before.container;
      const key = (() => { try { return compatKey(runArgs(name, image)); } catch { return undefined; } })();
      const fits = key !== undefined && before.compat === key && !removing.has(name) && !draining && (await jobState(name)) === "running";
      // Re-checked after the inspect: a launcher that began draining meanwhile leases nothing.
      if (fits && !draining && jobs.get(name) === before && before.parked) {
        const envFile = path.join(jobEnvDir, `${name}.env`);
        writeFileSync(`${envFile}.tmp`, envText, { mode: 0o600 }); renameSync(`${envFile}.tmp`, envFile);
        jobs.lease(name, { job, tokenHash: tokenHash(token), roles }); saveJobs();
        const b = boxes.get(name);
        if (b) b.lastUsed = Date.now();
        return { container: name, envFile, outDir: path.join(jobEnvDir, name), gen: before.gen, warm: true, shellTools: tools };
      }
      // A competing launch changed it during the inspect: refused, never retired here.
      if (jobs.get(name) !== before || !before.parked || before.retired) throw fail(409, `the task's box ${name} changed while this launch checked it; ask again`);
      if (!(await retire(name, "doesn't fit the task's next job"))) throw fail(409, `the task's last box ${name} is still being removed`);
    }
    await makeRoom();
    const name = newName();
    boxes.set(name, { agentId, lastUsed: Date.now(), busy: 1 });
    jobs.add({ container: name, agentId, issueId, identifier, workspace, codexHome, kernel: true, tokenHash: tokenHash(token), roles, ...(job ? { job } : {}), gen: 1 }); saveJobs();
    const envFile = path.join(jobEnvDir, `${name}.env`);
    const outDir = path.join(jobEnvDir, name);
    try {
      mkdirSync(outDir, { mode: 0o700 });
      jobs.get(name)!.compat = compatKey(runArgs(name, image)); saveJobs();
      const r = await docker(runArgs(name, image));
      if (r.exitCode !== 0) throw fail(500, `docker run failed: ${r.stderr.trim()}`);
      writeFileSync(envFile, envText, { mode: 0o600 });
      // A draining launcher hands out no box the successor may not know: the kernel asks again.
      if (draining) throw fail(503, "the launcher is restarting; ask the next one");
    } catch (e) {
      await destroy(name, "job box failed to start");
      throw e;
    }
    boxes.get(name)!.busy = 0;
    return { container: name, envFile, outDir, gen: 1, shellTools: tools };
  },
  async "/job/renew"({ container, issueId, gen, lease }: { container: string; issueId?: string; gen?: number; lease?: string }, { kernel = false }: { kernel?: boolean } = {}) {
    if (!ours(container)) throw fail(400, "not a computer");
    if (!kernel) throw fail(403, `not your job's box: ${container}`);
    if ((await jobState(container)) === "missing") {
      if (jobs.has(container)) await destroy(container, "gone before its renewal");
      throw fail(404, `box gone: ${container}`);
    }
    const r = jobs.renew(container, { issueId, gen, lease });
    if (!r) throw fail(404, `no live job ${container} for that task (its lease lapsed, or it is another task's)`);
    saveJobs();
    return { container, issueId: r.issueId, identifier: r.identifier, workspace: r.workspace, leaseUntil: r.leaseUntil };
  },
  /** The kernel's check box (kernel/src/checkbox.ts): one check run with only its snapshot, out folder and the product's supply-chain checks mounted (lib.ts checkMounts); no agent or task. Its lease is its time limit. The kernel runs the command itself and ends it with /job/release. */
  async "/check"({ check, workspace, out, readOnly, token, timeoutMs, claudeLogin }: { check: string; workspace: string; out: string; readOnly?: boolean; token?: string | null; timeoutMs: unknown; claudeLogin?: unknown }, { kernel = false }: { kernel?: boolean } = {}) {
    if (!kernel) throw fail(403, "check boxes are the kernel's");
    if (claudeLogin !== undefined) throw fail(400, "a check box never gets the Claude login (it runs on a change's snapshot): its Claude calls go through the gateway");
    if (typeof check !== "string" || !/^c-[0-9a-f]{16}$/.test(check)) throw fail(400, "check is the kernel's check id");
    if (token != null && (typeof token !== "string" || !token.startsWith("ahqj_") || /\s/.test(token))) throw fail(400, "a check's token is the kernel's (ahqj_)");
    const ms = Number(timeoutMs);
    if (!Number.isInteger(ms) || ms < 1000 || ms > MAX_CHECK_MIN * 60_000) throw fail(400, "timeoutMs is the run's time limit");
    const root = path.join(CFG.runnerWork, "checks", check);
    if (!["ws", "tree"].includes(path.basename(String(workspace))) || !/^out(-\d)?$/.test(path.basename(String(out)))) throw fail(400, "not a check's folders");
    const ws = jobFolder(workspace, root, path.basename(workspace));
    const o = jobFolder(out, root, path.basename(out));
    const image = await currentImage();
    await makeRoom();
    const name = newName();
    boxes.set(name, { agentId: "check", lastUsed: Date.now(), busy: 1 });
    jobs.add({ container: name, agentId: "check", issueId: `check:${check}`, check, kernel: true, ...(token ? { tokenHash: tokenHash(token) } : {}) }, Date.now(), ms + 5 * 60_000); saveJobs();
    try {
      const mounts = checkMounts({ resolvConf, workspace: ws, out: o, readOnly: readOnly === true, supplyChain: path.join(repo, "modules/ci/template/.github/supply-chain") });
      const r = await docker(dockerRunArgs({ name, image, agentId: "check", network: CFG.network, limits: CFG.limits, mounts, user: JOB_USER, labels: [`aidenhq.check=${check}`], home: "/aidenhq-out/home" }));
      if (r.exitCode !== 0) throw fail(500, `docker run failed: ${r.stderr.trim()}`);
      if (draining) throw fail(503, "the launcher is restarting; ask the next one");
    } catch (e) {
      await destroy(name, "check box failed to start");
      throw e;
    }
    boxes.get(name)!.busy = 0;
    return { container: name };
  },
  /** The kernel's build box (builder.ts, kernel/src/local-images.ts): one BuildKit build from work_dir/builds/<build> (context read-only, an out folder). No token or agent; lease is its time limit. */
  async "/build"({ build, builder, tag, timeoutMs }: { build: unknown; builder: unknown; tag: unknown; timeoutMs: unknown }, { kernel = false }: { kernel?: boolean } = {}) {
    if (!kernel) throw fail(403, "build boxes are the kernel's");
    if (typeof build !== "string" || !BUILD_ID.test(build)) throw fail(400, "build is the kernel's build id");
    if (typeof builder !== "string" || !BUILDER_REF.test(builder)) throw fail(400, "builder is moby/buildkit by digest");
    if (typeof tag !== "string" || !LOCAL_TAG.test(tag)) throw fail(400, "tag is an instance image's (aidenhq-local/<service>:<hash>)");
    const ms = Number(timeoutMs);
    if (!Number.isInteger(ms) || ms < 1000 || ms > MAX_CHECK_MIN * 60_000) throw fail(400, "timeoutMs is the build's time limit");
    const root = path.join(CFG.runnerWork, "builds", build);
    const context = jobFolder(path.join(root, "ctx"), root, "ctx"), out = jobFolder(path.join(root, "out"), root, "out");
    if ((await docker(["image", "inspect", builder])).exitCode !== 0) throw fail(409, `the builder ${builder} isn't on this host`);
    await makeRoom();
    const name = newName();
    boxes.set(name, { agentId: "build", lastUsed: Date.now(), busy: 1 });
    jobs.add({ container: name, agentId: "build", issueId: `build:${build}`, check: build, kernel: true }, Date.now(), ms + 5 * 60_000); saveJobs();
    try {
      const r = await docker(buildRunArgs({ name, network: CFG.network, limits: CFG.limits, mounts: buildMounts({ resolvConf, context, out }), build, tag, builder }));
      if (r.exitCode !== 0) throw fail(500, `docker run failed: ${r.stderr.trim()}`);
      if (draining) throw fail(503, "the launcher is restarting; ask the next one");
    } catch (e) {
      await destroy(name, "build box failed to start");
      throw e;
    }
    boxes.get(name)!.busy = 0;
    return { container: name };
  },
  async "/claude/start"(_p: unknown, { kernel = false }: { kernel?: boolean } = {}) {
    if (!kernel) throw fail(403, "the claude box is the kernel's");
    return claudeBox.ensure(Date.now());
  },
  async "/job/release"({ container, gen, lease, destroy: wipe }: { container: string; gen?: number; lease?: string; destroy?: boolean }, { kernel = false }: { kernel?: boolean } = {}) {
    if (!ours(container)) throw fail(400, "not a computer");
    if (!kernel) throw fail(403, `not your job's box: ${container}`);
    const rec = jobs.get(container);
    // A session's lease: stop its processes, keep the shared box; an earlier lease's late release (another gen) touches nothing.
    if (rec?.standing) {
      if (typeof lease !== "string") throw fail(400, "the standing box is released by lease");
      const l = jobs.leases(container).find((x) => x.lease === lease);
      if (l && (gen ?? 1) !== l.gen) return { released: true, state: "superseded" };
      if (l && !(await standing.stop(container, lease))) return { released: false, state: "stopping" };
      return { released: true, state: "stopped" };
    }
    if (rec && !rec.check && !jobs.current(container, gen)) return { released: true, state: "superseded" };
    if (rec && !rec.check && !rec.retired && wipe !== true && !draining && (rec.parked || (await park(container)))) return { released: true, state: "parked" };
    if (jobs.has(container) || (await jobState(container)) !== "missing") await retire(container, "released");
    const state = await jobState(container);
    return { released: state === "missing", state };
  },
};

/** `repo-checkout` from a box: the kernel's code host snapshot (POST /v1/checkout with the box's job token), streamed into the calling box. */
async function checkout(who: { container: string }, token: string, raw: string) {
  let p;
  try { p = JSON.parse(raw || "{}"); } catch { throw fail(400, "bad json"); }
  const dest = checkoutDest(p.repo);
  const r = await fetch(new URL("/v1/checkout", KERNEL_URL), { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ repo: p.repo, sha: p.sha }), signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw fail(r.status, String(await r.json().then((j) => j.error ?? j.message, () => "")).slice(0, 300) || `the kernel answered ${r.status}`);
  const sha = r.headers.get("x-aidenhq-commit") ?? "";
  if (p.sha && sha !== String(p.sha).toLowerCase()) throw fail(502, `the snapshot is of ${sha.slice(0, 12)}, not ${String(p.sha).slice(0, 12)}`);
  // The box must still be this job's (a parked and re-leased box is the next job's).
  // ignore: the body is only being freed; the refusal is thrown next
  if (liveBox(token)?.container !== who.container) { await r.body?.cancel().catch(() => {}); throw fail(409, "the job's lease on its box has ended"); }
  const b = boxes.get(who.container);
  if (b) { b.busy++; b.lastUsed = Date.now(); }
  try {
    const d = spawn("docker", ["exec", "-i", who.container, "sh", "-c", UNTAR_SCRIPT, "sh", dest], { stdio: ["pipe", "ignore", "pipe"] });
    // A box gone mid-stream is an EPIPE here: the exit code reports it; it must never crash the launcher.
    d.on("error", () => {}); d.stdin.on("error", () => {});
    Readable.fromWeb(r.body! as WebReadableStream).on("error", () => d.kill("SIGKILL")).pipe(d.stdin);
    let err = "";
    d.stderr.on("data", (x) => (err += x));
    const t = setTimeout(() => d.kill("SIGKILL"), 120_000);
    const dc = await new Promise((ok) => d.on("close", ok));
    clearTimeout(t);
    if (dc !== 0) throw fail(500, `checkout failed: ${err.trim().slice(-300) || `tar ${dc}`}`);
  } finally {
    if (b) { b.busy--; b.lastUsed = Date.now(); }
  }
  log("/repo", who.container, p.repo, sha.slice(0, 12), "→", dest);
  return { path: dest, repo: p.repo, sha, note: "a snapshot of that commit: no .git, no credentials; nothing here can be pushed" };
}


const bearer = (req: http.IncomingMessage) => String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
const send = (res: http.ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

// Every answer names this launcher's process so an apply can tell the next launcher from a draining one.
const LAUNCHER_PID = String(process.pid);
const sessionProxy = createSessionProxy({
  key: SESSION_KEY,
  lease: async (id) => {
    const box = jobs.dump().find((r) => r.leases?.some((l) => l.lease === id));
    const l = box?.leases?.find((x) => x.lease === id);
    if (!box || !l || l.leaseUntil === 0) return undefined;
    const r = await docker(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", box.container], { timeoutMs: 5000 });
    const host = r.exitCode === 0 ? r.stdout.trim() : "";
    return host ? { host, ports: l.ports, secrets: l.secrets } : undefined;
  },
});
const controlServer = http.createServer((req, res) => {
  res.setHeader("x-aidenhq-launcher-pid", LAUNCHER_PID);
  void sessionProxy.http(req, res).then((done) => done || route(req, res), (e) => res.headersSent || send(res, 500, { error: (e as Error).message }));
});
controlServer.on("upgrade", (req, socket, head) => void sessionProxy.upgrade(req, socket, head).then((done) => done || socket.destroy(), () => socket.destroy()));
const route = (req: http.IncomingMessage, res: http.ServerResponse) => {
  if (req.method === "GET" && req.url === "/health") {
    try { return send(res, 200, { ok: true, computers: boxes.size, max: maxBoxes() }); } catch (e) { return send(res, 500, { ok: false, error: (e as Error).message }); }
  }
  const fn: ((p: any, o: { kernel: boolean }) => Promise<Record<string, unknown>>) | undefined = req.method !== "POST" ? undefined : req.url === "/progress" ? progress : Object.hasOwn(jobControl, req.url!) ? jobControl[req.url as keyof typeof jobControl] : undefined;
  if (!fn) return send(res, 404, { error: "no such route" });
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    if (!controlAllowed(bearer(req), req.method, req.url, { kernel: KERNEL_KEY, progress: PROGRESS_TOKEN })) return send(res, 401, { error: "unauthorized" });
    const byKernel = Boolean(KERNEL_KEY) && bearer(req) === KERNEL_KEY;
    const t0 = Date.now();
    try {
      const p = JSON.parse(body || "{}");
      const out = await fn(p, { kernel: byKernel });
      if (req.url !== "/progress" || DEBUG) log(req.url, p.container ?? p.agentId ?? "", `${Date.now() - t0}ms`, out.state ?? out.container ?? "");
      send(res, 200, out);
    } catch (e) {
      log(req.url, "ERROR", (e as Failure).message);
      send(res, (e as Failure).status ?? 500, { error: (e as Failure).message });
    }
  });
};


const liveBox = (token: string) => jobs.byKernelToken(token);

const gatewayServer = http.createServer(async (req, res) => {
  res.setHeader("x-aidenhq-launcher-pid", LAUNCHER_PID);
  const deny = (status: number, msg: string) => { log("gateway", req.method, req.url, status, msg); res.writeHead(status, { "content-type": "text/plain" }).end(`gateway: ${msg}`); };
  try {
    const model = /^\/api\/v1\/(responses|chat\/completions|messages)$/.exec((req.url ?? "").split("?")[0]!);
    if (req.method === "POST" && model) {
      // The box's "API key" is its job token; the model gateway holds the real key.
      const token = bearer(req);
      const who = liveBox(token);
      if (!who) return deny(401, "not a live computer");
      boxes.get(who.container) && (boxes.get(who.container)!.lastUsed = Date.now());
      return await forwardModel(req, res, `${MODEL_GATEWAY_URL}/api/v1/${model[1]}`, token);
    }
    const read = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && (read === "/api/v1/models" || read === "/api/v1/provider")) {
      // The model list (engines size context windows from it) and the provider's roles (the reviewer eval reads them), through the same live-box check.
      const token = bearer(req);
      if (!liveBox(token)) return deny(401, "not a live computer");
      return await forwardModelList(res, `${MODEL_GATEWAY_URL}${read}${new URL(req.url!, "http://launcher").search}`, token);
    }
    if (req.method === "POST" && req.url === "/repo") {
      const who = liveBox(String(req.headers["x-agent-key"] ?? ""));
      if (!who) return deny(401, "not a live computer");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      return checkout(who, String(req.headers["x-agent-key"]), Buffer.concat(chunks).toString("utf8").slice(0, 4096)).then(
        (out) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out)),
        (e) => deny(e.status ?? 500, e.message),
      );
    }
    if ((req.method === "POST" && /^\/v1\/(writes|jobtools\/[a-z-]+|jobtools\/module\/[a-z0-9][a-z0-9-]{0,62}\/[a-z][a-z0-9-]{0,40})$/.test(req.url ?? "")) || (req.method === "GET" && /^\/v1\/writes\/[\w-]+$/.test(req.url ?? ""))) {
      const token = bearer(req);
      if (!liveBox(token)) return deny(401, "not a live computer");
      const k = new URL(req.url!, KERNEL_URL);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", ...(req.headers["content-length"] ? { "content-length": req.headers["content-length"] } : {}) };
      const up = http.request({ host: k.hostname, port: Number(k.port || 80), path: k.pathname, method: req.method, headers }, (ur) => { res.writeHead(ur.statusCode ?? 502, { "content-type": ur.headers["content-type"] ?? "application/json" }); ur.pipe(res); });
      up.on("error", (e) => { if (!res.headersSent) deny(502, e.message); else res.destroy(); });
      return void req.pipe(up);
    }
    const m = /^\/c\/([a-z0-9_]+)\/mcp$/.exec(req.url!.split("?")[0]!);
    if (!m) return deny(403, "refused");
    const token = String(req.headers["x-agent-key"] ?? "");
    if (!liveBox(token)) return deny(401, "not a live computer");
    // The kernel's proxy decides, including which connections exist (compiled and the owner's listed ones): the job token is the caller; only MCP transport headers go on.
    const k = new URL(`/c/${m[1]}/mcp`, KERNEL_URL);
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    for (const h of ["accept", "content-type", "content-length", "mcp-session-id", "mcp-protocol-version"]) if (req.headers[h]) headers[h] = req.headers[h] as string;
    const up = http.request({ host: k.hostname, port: Number(k.port || 80), path: k.pathname, method: req.method, headers }, (ur) => { res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res); });
    up.on("error", (e) => { if (!res.headersSent) deny(502, e.message); else res.destroy(); });
    req.pipe(up);
  } catch (e) {
    if (!res.headersSent) deny(502, (e as Error).message); else res.destroy();
  }
});


const existing = await docker(["ps", "-a", "--filter", "label=aidenhq.computer=1", "--format", "{{.Names}}"]);
// A failed scan is not an empty one: starting would prune every saved lease, so fail and let the supervisor restart.
if (existing.exitCode !== 0) throw new Error(`docker ps failed: ${existing.stderr.trim() || existing.signal}`);
const orphans: string[] = [], retiring: string[] = [];
for (const name of existing.stdout.trim().split("\n").filter(Boolean)) {
  if (!ours(name)) continue;
  // A box without a job record lost its binding: nothing may run in it. A parked box keeps its idle age; a retired one keeps its record and slot until Docker removed it.
  const rec = jobs.get(name);
  if (rec) boxes.set(name, { agentId: rec.agentId, lastUsed: rec.parked ?? Date.now(), busy: 0 });
  if (rec?.retired) retiring.push(name);
  else if (!rec) orphans.push(name);
}
for (const name of jobs.containers()) {
  if (boxes.has(name)) continue;
  const gone = jobs.get(name);
  if (gone?.standing) dropStandingFiles(jobEnvDir, name, gone.leases ?? []);
  jobs.delete(name);
}
saveJobs();
for (const name of orphans) await destroy(name, "a box without its job record");
for (const name of retiring) await destroy(name, "retired before the restart");
// ignore: a trash entry that can't be removed is retried at the next start
for (const n of (() => { try { return readdirSync(outTrash); } catch { return []; } })()) void rm(path.join(outTrash, n), { recursive: true, force: true }).catch(() => {});
if (boxes.size) log(`found ${boxes.size} job box(es) from before`);
// Listen only after the earlier boxes are known (a call answered earlier would miss them); the bridge address may come up late on a fresh install: wait quietly.
const listen = async (server: http.Server, { host, port }: { host: string; port: number }, what: string) => {
  for (let waited = false; ; waited = true) {
    try {
      await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(port, host, () => { server.off("error", fail); ok(); }); });
      return log(`${what} on ${host}:${port}`);
    } catch (e) {
      if (!["EADDRNOTAVAIL", "EADDRINUSE"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      if (!waited) log(`${host}:${port} isn't free yet; waiting for it (${what})`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
};
await Promise.all([listen(controlServer, CFG.control, "launcher"), listen(gatewayServer, CFG.gateway, "gateway")]);
const claudeTick = () => { const p = activeProvider(); if (p !== undefined && !draining) void claudeBox.tick(p, Date.now()).catch((e: Error) => log("claude box:", e.message)); };
claudeTick();
const claudeTimer = setInterval(claudeTick, 60_000);
claudeTimer.unref();
const reaper = setInterval(() => {
  const lapsed = reapLapsed(jobs);
  if (lapsed.length) saveJobs();
  standing.reap(lapsed);
  for (const l of lapsed) if (!l.lease) destroy(l.container, "lease lapsed");
  for (const n of stale(boxes, WARM_MS, Date.now(), held)) retire(n, "idle");
  for (const n of unremoved) destroy(n, "removal retried");
  if (jobs.standingBox()) void currentImage().then((id) => standing.refresh(id)).catch((e: Error) => log("standing image refresh:", e.message));
}, 60_000).unref();
// A restart (ops/run-draining.sh): stop reaping and saving (the next launcher adopts jobs.json), close listeners so the next can bind, serve only held calls, exit when done or at DRAIN_MS.
process.on("SIGUSR2", () => {
  if (draining) return;
  draining = true;
  clearInterval(reaper);
  clearInterval(claudeTimer);
  log("draining: the next launcher takes new calls; calls in flight finish here");
  void drainServers([controlServer, gatewayServer]).then(() => { log("drained: exiting"); process.exit(0); });
});
