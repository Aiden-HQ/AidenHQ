// Engineer jobs run in their agent computer: buildJob writes job.json and the `docker exec` line (jobs.ts runs it). No repo code runs
// on the host. Also here: the engine registry (config/engines.json), an engine's state folder and the job credentials.
import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, cpSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../..");

export interface EngineEntry {
  /** `dir` is the module's folder in this tree (product checkout, instance checkout, or sources cache). */
  tree?: "product" | "instance" | "sources";
  module: string; dir: string; bin: string; kind: string; label?: string; live_input?: boolean; gateway?: boolean; box?: boolean;
  state?: "shared" | "task"; reset?: string[]; seed?: { from: string; to: string }[];
  /** `code`: the engine reaches its connections as generated tool files in its state folder, not an MCP list. */
  tools?: "code";
}
export interface Engine { kind: string; model?: string; effort?: string; reads?: boolean }
export interface SandboxConfig {
  workDir: string; stateDir: string; logsDir: string; secretsDir: string;
  /** Where a local or marketplace module's engine folder is. */
  instanceDir?: string; sourcesDir?: string;
  enginesFile: string; gatewayUrl: string; boxGatewayUrl: string; boxDir: string;
  timeout_minutes: number;
}

export const observes = (engine?: Engine) => engine?.reads === true;

export const readEngines = (cfg: Pick<SandboxConfig, "enginesFile">): Record<string, EngineEntry> => { try { return JSON.parse(readFileSync(cfg.enginesFile, "utf8")); } catch { return {}; } };
export function engineEntry(cfg: Pick<SandboxConfig, "enginesFile">, kind: string) {
  const e = readEngines(cfg)[kind];
  if (!e) throw new Error(`no engine module provides "${kind}" (config/engines.json: enable its module and apply)`);
  return e;
}
const fromProduct = (p: string) => resolve(repoRoot, p);
function engineDir(cfg: { instanceDir?: string; sourcesDir?: string }, e: EngineEntry) {
  if (e.tree !== "instance" && e.tree !== "sources") return fromProduct(e.dir);
  const root = e.tree === "instance" ? cfg.instanceDir : cfg.sourcesDir;
  if (!root) throw new Error(`engine ${e.kind}: its module ${e.module} is in the ${e.tree} tree, which this kernel doesn't know`);
  return resolve(root, e.dir);
}
/** Whether a job runs on the owner's plan login: only a product engine that calls its vendor itself. */
export const planLogin = (e: EngineEntry | undefined) => Boolean(e && e.tree === "product" && e.gateway !== true);

/** A skill of the job's agent: `<module>.<name>` and its module folder. */
export interface Skill { id: string; dir: string }

const mode = (m: number) => `0${(m & 0o777).toString(8).padStart(3, "0")}`;
/** The nearest existing path at or above `p`, so a missing folder is explained by its parent's mode and owner. */
function existing(p: string) {
  for (let at = p, n = 0; n < 40; n++) {
    try {
      const st = lstatSync(at, { throwIfNoEntry: false });
      if (st) return { at, st };
    } catch { /* an unstattable parent explains nothing: keep walking up */ }
    const up = dirname(at);
    if (up === at) break;
    at = up;
  }
  return undefined;
}
/** The first symlink at or above `p`: a state root is never reached through one. */
function symlinkOnPath(p: string) {
  const abs = resolve(p);
  let at: string = sep;
  for (const part of abs.split(sep) as string[]) {
    if (!part) continue;
    at = join(at, part);
    try {
      const st = lstatSync(at, { throwIfNoEntry: false });
      if (!st) return undefined;
      if (st.isSymbolicLink()) return at;
    } catch { return undefined; }
  }
  return undefined;
}
function stateRootFailure(p: string, why: string, cause: unknown) {
  const f = existing(p), who = typeof process.getuid === "function" ? `uid=${process.getuid()} gid=${process.getgid?.()}` : "an unknown uid";
  const found = f ? `${f.at === p ? "found" : `nearest existing ${f.at} is`} mode ${mode(f.st.mode)}, owner uid=${f.st.uid} gid=${f.st.gid}${f.st.isSymbolicLink() ? ", a symlink" : ""}` : "nothing exists above it";
  return new Error(`runner state directory ${resolve(p)} can't be used: ${why} (${found}; the kernel runs as ${who})`, { cause });
}
/** Removes `p` itself: a symlink is unlinked, never followed (a recursive rm on one would empty its target). */
function removeEntry(p: string) {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (st?.isSymbolicLink() || (st && !st.isDirectory())) unlinkSync(p);
  else if (st) rmSync(p, { recursive: true, force: true });
}

const because = (e: unknown) => { const err = e as NodeJS.ErrnoException; return [err?.code, err?.message].filter(Boolean).join(": ") || String(e); };

/** One unusable state root is one episode: the owner hears the first job's failure, not each job's. A successful creation clears it;
 * the key must name the episode because the owner channel drops an alert whose key it saw within the hour. */
const stateNeeds = new Map<string, string>();
let episodes = 0;
function reportNeed(key: string, err: Error, report?: (e: Error, episode: string) => void) {
  if (!report || stateNeeds.get(key) === err.message) return;
  const episode = `${key}:${++episodes}`;
  // A notice the kernel couldn't queue is not recorded: the next job reports again.
  try { report(err, episode); } catch { return; }
  stateNeeds.set(key, err.message);
}

/** `<p>` made 0700 (or confirmed usable). A symlink on the path, a non-directory, another user's or non-owner-writable directory is refused with a
 * readable reason: otherwise `recursive: true` fails deep in the per-engine folder with a bare EACCES, and a symlinked parent would have us chmod another tree. */
function ensureStateDir(p: string) {
  try {
    const link = symlinkOnPath(p);
    if (link) throw new Error(link === resolve(p) ? "it is a symlink, which is never followed" : `its ancestor ${link} is a symlink, which is never followed`);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw new Error("it is not a directory");
    if (st) {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && st.uid !== uid) throw new Error("it is owned by another user");
      if ((st.mode & 0o300) !== 0o300) throw new Error("it is not owner-writable and owner-searchable (mode has no 0300)");
      accessSync(p, constants.W_OK | constants.X_OK);
    } else mkdirSync(p, { recursive: true, mode: 0o700 });
    // The umask can only narrow the create mode, so set it after. Descriptor-anchored: `O_NOFOLLOW | O_DIRECTORY` refuses a swapped path.
    const st2 = setStateMode(p);
    // Re-read the name: a swap in the window above must not hand callers a path outside the state tree.
    if (symlinkOnPath(p)) throw new Error("it became a symlink while it was being set up");
    const named = lstatSync(p, { throwIfNoEntry: false });
    if (!named || !named.isDirectory() || named.dev !== st2.dev || named.ino !== st2.ino) throw new Error("it no longer names the directory that was set up");
  } catch (e) {
    throw stateRootFailure(p, because(e), e);
  }
}

/** `O_PATH` (Linux; not in Node's constants): needs no read permission, so a mode-0300 directory can still be repaired. */
const O_PATH = 0o10000000;

/** `<p>` set to 0700 through a descriptor (chmod via `/proc/self/fd/<fd>`), never a second lookup of its name: a path swapped for a symlink
 * or another directory is refused. Returns the `dev`/`ino` repaired so the caller can confirm the name still means it. */
function setStateMode(p: string): { dev: number; ino: number } {
  let fd: number;
  try { fd = openSync(p, O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // No `O_PATH` here: a plain descriptor still anchors. Other failures (symlink, non-directory, no search permission) are the caller's to report.
    if (code !== "EINVAL" && code !== "EPERM" && code !== "ENOENT") throw e;
    const plain = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      const st = fstatSync(plain);
      if (!st.isDirectory()) throw new Error("it became a non-directory while being set up");
      fchmodSync(plain, 0o700);
      return { dev: st.dev, ino: st.ino };
    } finally { closeSync(plain); }
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory()) throw new Error("it became a non-directory while being set up");
    try { chmodSync(`/proc/self/fd/${fd}`, 0o700); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return chmodByName(p);
      throw e;
    }
    return { dev: st.dev, ino: st.ino };
  } finally { closeSync(fd); }
}

/** No descriptor route: chmod by name, only on the inode just `lstat`ed, then confirm the name is still that inode. */
function chmodByName(p: string) {
  const before = lstatSync(p);
  if (!before.isDirectory()) throw new Error("it is not a directory");
  chmodSync(p, 0o700);
  const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const after = fstatSync(fd);
    if (after.dev !== before.dev || after.ino !== before.ino) throw new Error("it was replaced while its mode was being repaired");
    fchmodSync(fd, 0o700);
    return { dev: after.dev, ino: after.ino };
  } finally { closeSync(fd); }
}

/** The engine state root and its logs dir, healed 0700 before any job folder (a reclaimed or foreign-owned root must not fail every launch
 * with the same EACCES). A still-unusable root is reported once per episode through `report`, then thrown. The root is normalized but not
 * made absolute, to match the launcher's `path.join(state_dir, …)` comparison. */
export function ensureStateDirs(stateDir: string, report?: (e: Error, episode: string) => void) {
  // `normalize` collapses `a/../b` lexically like the launcher's `path.join`, so a `..` after a symlink can't make the checked path differ
  // from the one written. An empty `state_dir` is rejected first: `normalize("")` is `.`, which would chmod the kernel's cwd.
  if (!stateDir.trim()) {
    const who = typeof process.getuid === "function" ? `uid=${process.getuid()} gid=${process.getgid?.()}` : "an unknown uid";
    const err = new Error(`runner state directory is not set: state_dir is empty, which must name a path (the kernel runs as ${who})`);
    reportNeed("state_dir:<empty>", err, report);
    throw err;
  }
  const root = normalize(stateDir), logs = join(root, "logs");
  try {
    ensureStateDir(root);
    ensureStateDir(logs);
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    reportNeed(resolve(root), err, report);
    throw err;
  }
  stateNeeds.delete(resolve(root));
  return { root, logs };
}

/**
 * The engine's state folder for this run (sessions persist for a resume): one per kind (`state: shared`) or per kind and task
 * (`state: task`), 0700. Its `reset` names are removed first so no run leaves instructions, config, hooks or skills for a later one.
 * skills/ is then replaced from the agent's `skills` (built outside the job's reach, read-only, links never followed, hashed) and
 * renamed into place; the module's `seed` is copied last. Skills need `state: task`: a shared folder would hand one agent's skills
 * to another. Undefined for an engine without a state folder.
 */
export function engineState(cfg: Pick<SandboxConfig, "enginesFile" | "stateDir" | "instanceDir" | "sourcesDir">, kind: string, task?: string, skills: Skill[] = [], report?: (e: Error, episode: string) => void) {
  const e = engineEntry(cfg, kind);
  if (!e.state) return undefined;
  if (skills.length && e.state !== "task") throw new Error(`engine ${kind}: skills need a per-task state folder (state: task)`);
  const { root } = ensureStateDirs(cfg.stateDir, report);
  const dir = join(root, kind, ...(e.state === "task" ? [String(task ?? "none").replace(/[^\w.-]/g, "_").replace(/^\.*$/, "_")] : []));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of e.reset ?? []) removeEntry(join(dir, f));
  if (skills.length) stagedPublish(root, join(dir, "skills"), (to) => buildSkills(to, skills));
  else removeEntry(join(dir, "skills"));
  for (const { from, to } of e.seed ?? []) {
    // A product path seeds only a product engine (compile refuses it elsewhere; refused here too, never copied from the host).
    if (from.startsWith("/") && e.tree !== "product" && e.tree !== undefined) throw new Error(`engine ${e.kind}: a seed from a product path is the product's engines' only`);
    const src = from.startsWith("/") ? fromProduct(from.slice(1)) : join(engineDir(cfg, e), from);
    mkdirSync(dirname(join(dir, to)), { recursive: true });
    cpSync(src, join(dir, to), { recursive: true, filter: (p) => !/[\\/](node_modules|dist)$/.test(p) });
  }
  return dir;
}

/** An apply can move the product's modules/ tree under a running kernel, so a skills build that lands in the gap is retried (~2 s). */
const SKILL_BUILD_ATTEMPTS = 10;
const SKILL_BUILD_RETRY_MS = 200;
const swappedAway = (err: unknown) => { const code = (err as NodeJS.ErrnoException)?.code; return code === "ENOENT" || code === "ESTALE"; };
const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** A tree the kernel writes into a job's engine home: built in a fresh folder under the state root (unreachable by jobs, same filesystem
 * for the rename), then renamed over `dest`, whose old entry is removed first, never followed. A failed build leaves `dest` as it was. */
export function stagedPublish(root: string, dest: string, build: (to: string) => void) {
  const to = mkdtempSync(join(root, ".stage-"));
  try {
    build(to);
  } catch (err) {
    rmSync(to, { recursive: true, force: true });
    throw err;
  }
  removeEntry(dest);
  renameSync(to, dest);
}

/** The skills tree, built into `to`. A copy error names the skill and folder so a real missing skill is not read as a swap. */
function buildSkills(to: string, skills: Skill[]) {
  for (let attempt = 1; ; attempt++) {
    try {
      return copySkills(to, skills);
    } catch (err) {
      if (!swappedAway(err) || attempt >= SKILL_BUILD_ATTEMPTS) throw err;
      for (const f of readdirSync(to)) rmSync(join(to, f), { recursive: true, force: true });
      pause(SKILL_BUILD_RETRY_MS);
    }
  }
}

function copySkills(to: string, skills: Skill[]) {
  const hash = createHash("sha256");
  for (const s of [...skills].sort((a, b) => a.id.localeCompare(b.id))) {
    const name = /^[a-z0-9][a-z0-9-]*\.([a-z0-9][a-z0-9-]*)$/.exec(s.id)?.[1];
    if (!name) throw new Error(`skill ${s.id}: not a skill id (<module>.<name>)`);
    try {
      cpSync(s.dir, join(to, name), { recursive: true, errorOnExist: true, filter: (p) => { const st = lstatSync(p); return st.isFile() || st.isDirectory(); } });
      for (const f of (readdirSync(join(to, name), { recursive: true }) as string[]).sort()) {
        const file = join(to, name, f);
        if (!lstatSync(file).isFile()) continue;
        chmodSync(file, 0o444);
        hash.update(`${name}/${f}\0`).update(readFileSync(file)).update("\0");
      }
    } catch (err) {
      throw skillCopyFailure(s, err);
    }
  }
  writeFileSync(join(to, ".hash"), `${hash.digest("hex")}\n`);
}

function skillCopyFailure(s: Skill, err: unknown) {
  const failure = new Error(`skill ${s.id}: cannot copy ${s.dir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code) (failure as NodeJS.ErrnoException).code = code;
  return failure;
}

export const SESSION = /^[\w.:-]{1,200}$/;

/** A box cgroup's memory counters as one reading. A warm/shared box's peak and events are lifetime cumulative, so `window` says which scope this is. */
export interface CgroupMemorySnapshot {
  path: string;
  /** Effective `memory.max` in bytes (own or tighter ancestor), `0` for `max` (no limit), `undefined` when unreadable. */
  max?: number;
  maxAt?: string;
  /** An in-box reading could not walk ancestors: `max` is the box's own limit, not necessarily the one that enforced the kill. */
  ancestorsUnread?: boolean;
  peak?: number; current?: number;
  /** Lifetime `memory.peak`, kept beside a run window (where `peak` is unknown): a high-water mark is not a run's peak. */
  peakSinceStart?: number;
  oomKill?: number; oomGroup?: number;
  /** `start`: the shared box's whole lifetime; `run`: a delta since the snapshot the job began with. */
  window?: "start" | "run";
  /** Earliest reading either side of a `run` window was taken (epoch ms); both must share a cgroup generation. */
  since?: number;
  /** What the probe could not read: the text says so rather than guessing. */
  unreadable?: string[];
  takenAt?: number;
  /** A warm/shared box holds more than this run: the text says so. */
  shared?: boolean;
  pgid?: string;
}
export interface JobClaims { agentId?: string | null; issueId?: string | null; at?: number }

/** One connection a job's engine reaches: the box gateway's proxy, the run token as X-Agent-Key. */
export type McpServer = { name: string; url: string; token_env: "AIDENHQ_RUN_TOKEN"; tools: string[]; tool_timeout_s?: number };
/** A box job's box: container, credentials env file and out folder. A standing box's lease adds its own in-box out root, workdir and state
 * folder. `servers`: the job's frozen connections, kept on the row so a restarted run has the same spec. */
export interface Box { container: string; envFile: string; outDir: string; lease?: string; boxOut?: string; workdir?: string; stateIn?: string; servers?: McpServer[];
  /** A hosted box (AIDENHQ_RUNTIME=kubernetes): `container` is its Job-name prefix, each run one Job. */
  kube?: true;
  /** A code-mode engine's tool files, as the box sees them. */
  tools?: { dir: string; index: string };
  /** A warm/shared box's memory counters at the run's start, so its end diffs the run's own window, not a lifetime total. */
  memAtStart?: CgroupMemorySnapshot;
  /** The cgroup path as the start reading saw it, for an end probe reading the host cgroupfs after the box exited. */
  path?: string }

/** One engine@1 run in the job's agent computer: job.json in its out folder, then `docker exec` of the module's bin under `boxWrap` (the
 * launcher's scrub), the module mounted read-only. The model comes through the box gateway with the run token. Only `box: true` engines run. */
export function buildJob({ cfg, engine, worktree, jobDir, sessionId, prompt = "", job = {}, box, boxWrap, models = [], budgetUsd, api }: {
  cfg: SandboxConfig; engine: Engine; worktree: string; jobDir: string; sessionId?: string; prompt?: string; job?: JobClaims; box: Box; boxWrap: string;
  models?: string[];
  api: "chat" | "responses";
  budgetUsd?: number;
}) {
  const entry = engineEntry(cfg, engine.kind);
  if (entry.box !== true) throw new Error(`The ${entry.label ?? engine.kind} engine doesn't run in an agent computer, and every job does.`);
  const spec = {
    contract: "engine@1", job: basename(jobDir), agent: job.agentId ?? "", task: job.issueId ?? "", prompt,
    ...(sessionId && SESSION.test(sessionId) ? { session: sessionId } : {}),
    model: { base_url: `${cfg.boxGatewayUrl}/api/v1`, token_env: "AIDENHQ_RUN_TOKEN", id: engine.model ?? "", effort: engine.effort ?? "", models: [...models], api },
    mcp: box.servers ?? [], env: [], limits: { timeout_s: (cfg.timeout_minutes ?? 60) * 60 }, web: !observes(engine),
    ...(box.stateIn ? { state: box.stateIn } : {}),
    ...(box.tools ? { tools: box.tools } : {}),
    ...(budgetUsd !== undefined ? { budget_usd: budgetUsd } : {}),
    sandbox: { kind: "box", writable: [worktree], network: true },
  };
  writeFileSync(join(jobDir, "job.json"), JSON.stringify(spec), { mode: 0o600, flag: "wx" });
  const workdir = box.workdir ?? "/workspace";
  const inBox = ["sh", "-c", boxWrap, "aidenhq-computer", join("/opt/aidenhq/engine", relative(entry.dir, entry.bin)), join(box.boxOut ?? "/aidenhq-out", basename(jobDir))];
  // A hosted box runs `inBox` in its own Kubernetes Job; jobs.ts asks it for that argv instead.
  const argv = ["docker", "exec", "--env-file", box.envFile, "-w", workdir, box.container, ...inBox];
  return { argv, inBox, workdir, spec, entry };
}
