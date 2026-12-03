// Engineer jobs run in their agent computer: buildJob writes job.json and the `docker exec` line (jobs.ts runs it). No repo code runs
// on the host. Also here: the engine registry (config/engines.json), an engine's state folder and the job credentials.
import { createHash } from "node:crypto";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, relative, resolve } from "node:path";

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

/** Removes `p` itself: a symlink is unlinked, never followed (a recursive rm on one would empty its target). */
function removeEntry(p: string) {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (st?.isSymbolicLink() || (st && !st.isDirectory())) unlinkSync(p);
  else if (st) rmSync(p, { recursive: true, force: true });
}

/** The engine state root and its logs dir, made 0700 before any job folder (a reclaimed or foreign-owned root must not fail every launch with
 * a bare EACCES deep in the per-engine folder). A root that can't be made throws one error naming the path. The root is normalized but not
 * made absolute, to match the launcher's `path.join(state_dir, …)` comparison. */
export function ensureStateDirs(stateDir: string) {
  // An empty `state_dir` is rejected first: `normalize("")` is `.`, which would chmod the kernel's cwd.
  if (!stateDir.trim()) throw new Error("runner state directory is not set: state_dir is empty, which must name a path");
  const root = normalize(stateDir), logs = join(root, "logs");
  for (const p of [root, logs]) {
    try {
      mkdirSync(p, { recursive: true, mode: 0o700 });
      chmodSync(p, 0o700); // the umask can only narrow the create mode, and a reclaimed root may carry another
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      throw new Error(`runner state directory ${resolve(p)} can't be used: ${err.code ?? err.message} (the kernel runs as uid=${process.getuid?.()}; recreate it as this user, mode 0700)`, { cause: e });
    }
  }
  return { root, logs };
}

/**
 * The engine's state folder for this run (sessions persist for a resume): one per kind (`state: shared`) or per kind and task
 * (`state: task`), 0700. Its `reset` names are removed first so no run leaves instructions, config, hooks or skills for a later one.
 * skills/ is then replaced from the agent's `skills` (built outside the job's reach, read-only, links never followed, hashed) and
 * renamed into place; the module's `seed` is copied last. Skills need `state: task`: a shared folder would hand one agent's skills
 * to another. Undefined for an engine without a state folder.
 */
export function engineState(cfg: Pick<SandboxConfig, "enginesFile" | "stateDir" | "instanceDir" | "sourcesDir">, kind: string, task?: string, skills: Skill[] = []) {
  const e = engineEntry(cfg, kind);
  if (!e.state) return undefined;
  if (skills.length && e.state !== "task") throw new Error(`engine ${kind}: skills need a per-task state folder (state: task)`);
  const { root } = ensureStateDirs(cfg.stateDir);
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

export interface JobClaims { agentId?: string | null; issueId?: string | null; at?: number }

/** One connection a job's engine reaches: the box gateway's proxy, the run token as X-Agent-Key. */
export type McpServer = { name: string; url: string; token_env: "AIDENHQ_RUN_TOKEN"; tools: string[]; tool_timeout_s?: number };
/** A box job's box: container, credentials env file and out folder. A standing box's lease adds its own in-box out root, workdir and state
 * folder. `servers`: the job's frozen connections, kept on the row so a restarted run has the same spec. */
export interface Box { container: string; envFile: string; outDir: string; lease?: string; boxOut?: string; workdir?: string; stateIn?: string; servers?: McpServer[];
  /** A hosted box (AIDENHQ_RUNTIME=kubernetes): `container` is its Job-name prefix, each run one Job. */
  kube?: true;
  /** A code-mode engine's tool files, as the box sees them. */
  tools?: { dir: string; index: string } }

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
