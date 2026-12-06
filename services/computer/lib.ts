// The launcher's Docker-free logic (testable): job boxes, Codex config, the `docker run` line, the model call's hand-off to the gateway. launcher.ts wires it up.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { MODEL_BODY_MAX } from "../../kernel/src/gateway/token.ts";

export { MODEL_BODY_MAX };

export const MAX_CHECK_MIN = 180;

export interface Box { busy: number; lastUsed: number; agentId?: string }
/** A job's box record. `job` and `gen` (bumped each lease) bind the lease so a late renew/release of an earlier job never touches its successor. Parked between a task's jobs (`compat` decides reuse); a check's or build's box is one run's, destroyed on release. */
interface JobRec { container: string; agentId?: string; issueId?: string; identifier?: string; workspace?: string; codexHome?: string; kernel?: boolean; check?: string; tokenHash?: string; roles?: string[]; leaseUntil: number; job?: string; gen?: number; compat?: string; parked?: number; retired?: boolean; standing?: boolean; leases?: LeaseRec[] }
/** One session's lease in the standing box. `gen` is always 1 (lease ids are never reused); a lease whose token is gone is being stopped (`revokeLease`). */
interface LeaseRec { lease: string; agentId?: string; job?: string; issueId: string; identifier: string; workspace: string; tokenHash?: string; roles: string[]; ports: { serve: number; term: number }; secrets: { serve: string; term: string }; gen: number; leaseUntil: number }

const RUN_TOKEN_ENV = "AIDENHQ_RUN_TOKEN";
const MCP_BLOCK_ENV = "AIDENHQ_MCP_B64";
const toml = (v: unknown): string => (Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : JSON.stringify(String(v)));

/** Names the launcher can route (`/c/<name>/mcp`): anything else would install green and be refused at every run. The module compiler refuses one. */
export const ROUTABLE_CONNECTION = /^[a-z0-9_]+$/;

/** A granted connection is a job server if it has granted tools, a connection entry and a name Codex accepts; the rest are refused by name (`unemittedServers`), never silently dropped. */
export function emitsServer(name: string, tools: Record<string, unknown> | undefined, connections: Record<string, unknown>) {
  // Own entries only: a name like `toString` must not read Object.prototype.
  if (!tools || !Object.hasOwn(tools, name) || !Object.hasOwn(connections, name) || !connections[name]) return false;
  const list = tools[name];
  const hasTools = Array.isArray(list) ? list.length > 0 : list !== undefined && list !== null;
  return hasTools && ROUTABLE_CONNECTION.test(name);
}

interface JobServer { name: string; url: string; token_env: "AIDENHQ_RUN_TOKEN"; tools: string[]; tool_timeout_s: number }

/** A job's connections, resolved once from its frozen tools: feeds the native-MCP config (`mcpBlock`), code-mode tool files (kernel/src/codemode.ts) and the preflight (`unemittedServers`). */
export function jobServers(tools: Record<string, string[]> | undefined, connections: Record<string, { tool_timeout_sec?: unknown } | null | undefined>, gatewayUrl: string): JobServer[] {
  return Object.entries(tools ?? {}).filter(([name]) => emitsServer(name, tools, connections)).map(([name, list]) => ({
    name, url: `${gatewayUrl}/c/${name}/mcp`, token_env: "AIDENHQ_RUN_TOKEN", tools: [...list], tool_timeout_s: Number(connections[name]?.tool_timeout_sec) || 300,
  }));
}

export function unemittedServers(declared: string[], servers: Pick<JobServer, "name">[]): string[] {
  return declared.filter((name) => !servers.some((s) => s.name === name));
}

/** The job's servers as Codex config, via the launcher's gateway with the job token as X-Agent-Key. Wrapped in markers so applying twice replaces it. */
export function mcpBlock(servers: JobServer[]) {
  const lines = ["# >>> aidenhq-computer (written by the launcher)"];
  for (const s of servers) {
    lines.push(`[mcp_servers.${s.name}]`);
    lines.push(`url = ${toml(s.url)}`, `env_http_headers = { "X-Agent-Key" = ${toml(s.token_env)} }`);
    lines.push(`enabled_tools = ${toml(s.tools)}`, "startup_timeout_sec = 20", `tool_timeout_sec = ${s.tool_timeout_s}`, 'default_tools_approval_mode = "approve"', "");
  }
  lines.push("# <<< aidenhq-computer", "");
  return lines.join("\n");
}

const CODEX_CONFIG_SCRUB = [
  'f="$CODEX_HOME/config.toml"',
  'mkdir -p "$CODEX_HOME"',
  '[ -n "$HOME" ] && mkdir -p "$HOME"', // a job's HOME (in its workspace) is made here, inside the box
  // Image install defaults (image/home), each copied once so a job's changes stay.
  '[ -n "$HOME" ] && [ -d /etc/aidenhq/home ] && cp -Rn /etc/aidenhq/home/. "$HOME/" 2>/dev/null',
  "if [ -f \"$f\" ]; then sed -e '/^# >>> aidenhq/,/^# <<< aidenhq/d' \"$f\" > \"$f.aidenhq\" && mv \"$f.aidenhq\" \"$f\" || exit 97; fi",
  `[ -n "$${MCP_BLOCK_ENV}" ] && printf '%s' "$${MCP_BLOCK_ENV}" | base64 -d >> "$f"`,
  `unset ${MCP_BLOCK_ENV}`,
  'exec "$@"',
].join("\n");

export const BOX_EXEC_WRAP = CODEX_CONFIG_SCRUB;

/** The image a tag names now, by ID (a tag rebuilt later is a different image; warm boxes key on it). Refused with 503 until the apply has built it; the kernel retries. `tools` is the image's `aidenhq.tools` label, "" if none. */
export async function builtImage(tag: string, docker: (args: string[]) => Promise<{ exitCode?: number | null; stdout: string }>, log: (...a: unknown[]) => void = () => {}) {
  const r = await docker(["image", "inspect", "-f", '{{.Id}} {{index .Config.Labels "aidenhq.tools"}}', tag]);
  const [id = "", ...rest] = r.stdout.trim().split(" ");
  if (r.exitCode === 0 && /^sha256:[0-9a-f]{64}$/.test(id)) return { id, tools: rest.join(" ").trim() };
  log("image", tag, "not built yet; launch deferred");
  throw Object.assign(new Error(`image ${tag} is not built yet (ops/computer-images.sh)`), { status: 503 });
}

export function dockerRunArgs({ name, image, agentId, network, limits, mounts, user, labels = [], home = "/root", workdir = "/workspace" }: {
  name: string;
  image: string;
  agentId: string;
  network: string;
  limits: { memory: string; cpus: number | string; shm: string; pids: number | string };
  mounts: string[];
  user?: string;
  labels?: string[];
  home?: string;
  workdir?: string;
}) {
  // --init: a reaping PID 1 (with `sleep infinity` as PID 1, exited tool processes stay zombies and opencode waits forever on a finished bash call).
  const args = ["run", "-d", "--name", name, "--runtime=runsc", "--init", "--network", network,
    "--memory", limits.memory, "--memory-swap", limits.memory, "--cpus", String(limits.cpus), "--shm-size", limits.shm, "--pids-limit", String(limits.pids),
    "--label", "aidenhq.computer=1", "--label", `aidenhq.agent=${agentId}`, ...labels.flatMap((l) => ["--label", l]),
    ...(user ? ["--user", user] : []), "-e", `HOME=${home}`, "-w", workdir];
  for (const m of mounts) args.push("-v", m);
  args.push(image, "sleep", "infinity");
  return args;
}

/** Admission: with `max` boxes up, evict the least recently used idle one; none idle: "wait". A `held(name)` box is never idle. */
export function admit(boxes: Map<string, Box>, max: number, held: (name: string) => boolean = () => false) {
  if (boxes.size < max) return null;
  const idle = [...boxes].filter(([n, b]) => !b.busy && !held(n)).sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
  return idle.length ? idle[0]![0] : "wait";
}

export function boxOf(boxes: Map<string, Box>, agentId: string) {
  return [...boxes].filter(([, b]) => b.agentId === agentId).sort(([, a], [, b]) => (b.busy ? 1 : 0) - (a.busy ? 1 : 0) || b.lastUsed - a.lastUsed)[0]?.[0];
}

export const PROGRESS_SCRIPT = 'l=$(find /codex-home/sessions -name "rollout-*.jsonl" 2>/dev/null); [ -n "$l" ] || exit 0; f=$(ls -t $l 2>/dev/null | head -1); [ -n "$f" ] && tail -n 400 "$f"';

export const stale = (boxes: Map<string, Box>, idleMs: number, now = Date.now(), held: (name: string) => boolean = () => false) => [...boxes].filter(([n, b]) => !b.busy && !held(n) && now - b.lastUsed > idleMs).map(([n]) => n);

export const LEASE_MS = 15 * 60_000;
export const WARM_MS = 30 * 60_000;

/** What makes a box fit a job: its exact `docker run` line plus the identity (device, inode, birth) of every mount source; anything replaced since start is a different key. An unreadable source throws: no fit. */
export function compatKey(runArgs: string[]) {
  const sources = runArgs.flatMap((a, i) => (runArgs[i - 1] === "-v" ? [a.slice(0, a.indexOf(":"))] : []));
  // Birth time too: ext4 reuses a freed inode number immediately.
  const ids = sources.map((d) => { const st = statSync(d); return `${st.dev}:${st.ino}:${st.birthtimeMs}`; });
  return createHash("sha256").update(JSON.stringify([runArgs, ids])).digest("hex");
}

const mayCheckout = (who?: { roles?: string[] }) => (who?.roles ?? []).includes("kernel.repo-checkout");

export const tokenHash = (token: unknown) => createHash("sha256").update(String(token)).digest("hex");

export class Jobs {
  #by = new Map<string, JobRec>();
  add(rec: Omit<JobRec, "leaseUntil">, now = Date.now(), leaseMs = LEASE_MS) {
    this.#by.set(rec.container, { ...rec, leaseUntil: now + leaseMs });
    return this.#by.get(rec.container);
  }
  get(container: string) { return this.#by.get(container); }
  has(container: string) { return this.#by.has(container); }
  delete(container: string) { return this.#by.delete(container); }
  byIssue(issueId: string | undefined) { return [...this.#by.values()].find((r) => r.issueId === issueId); }
  current(container: string, gen: unknown) { const r = this.#by.get(container); return Boolean(r) && (r!.gen ?? 0) === (gen ?? 0); }
  park(container: string, now = Date.now()) {
    const r = this.#by.get(container);
    if (!r || r.retired) return false;
    delete r.tokenHash; delete r.job;
    r.parked = now; r.leaseUntil = 0;
    return true;
  }
  revoke(container: string) {
    const r = this.#by.get(container);
    if (!r) return;
    delete r.tokenHash; delete r.job;
    for (const l of r.leases ?? []) delete l.tokenHash;
  }
  /** The box is going: no token, no lease. The record stays (holding the task) until Docker removed the box, so the task's next job waits instead of starting beside it. */
  retire(container: string) {
    const r = this.#by.get(container);
    if (!r) return false;
    this.revoke(container);
    delete r.parked;
    r.retired = true; r.leaseUntil = 0;
    return true;
  }
  lease(container: string, { job, tokenHash, roles }: { job?: string; tokenHash: string; roles: string[] }, now = Date.now()) {
    const r = this.#by.get(container)!;
    delete r.parked;
    Object.assign(r, { job, tokenHash, roles, gen: (r.gen ?? 0) + 1, leaseUntil: now + LEASE_MS });
    return r;
  }
  byKernelToken(token: unknown) {
    if (typeof token !== "string" || !token.startsWith("ahqj_")) return undefined;
    const h = tokenHash(token);
    for (const r of this.#by.values()) {
      if (r.kernel && r.tokenHash === h) return { container: r.container, agentId: r.agentId, roles: [...(r.roles ?? [])] };
      const l = r.leases?.find((x) => x.tokenHash === h);
      if (r.kernel && l) return { container: r.container, agentId: l.agentId ?? r.agentId, roles: [...l.roles] };
    }
    return undefined;
  }
  containers() { return [...this.#by.keys()]; }
  leased(container: string, now = Date.now()) { const r = this.#by.get(container); return Boolean(r && (r.standing ? !r.retired : !r.parked && r.leaseUntil > now)); }
  /** The kernel still follows the job (also after its own restart): a new lease. Undefined if no such job or lease. In the standing box a job is its `lease`. */
  renew(container: string, { issueId, gen, lease }: { issueId?: string; gen?: number; lease?: string } = {}, now = Date.now()) {
    const r = this.#by.get(container);
    if (r?.standing) {
      const l = r.leases?.find((x) => x.lease === lease);
      if (!l || r.retired || l.issueId !== issueId || l.leaseUntil <= now || l.gen !== (gen ?? 1)) return undefined;
      l.leaseUntil = now + LEASE_MS;
      return l;
    }
    if (!r || r.parked || r.issueId !== issueId || r.leaseUntil <= now || !this.current(container, gen)) return undefined;
    r.leaseUntil = now + LEASE_MS;
    return r;
  }
  lapsed(now = Date.now()): { container: string; lease?: string }[] {
    return [...this.#by.values()].flatMap((r) => r.standing
      ? (r.leases ?? []).filter((l) => l.leaseUntil <= now).map((l) => ({ container: r.container, lease: l.lease }))
      : !r.parked && !r.retired && r.leaseUntil <= now ? [{ container: r.container }] : []);
  }
  standingBox() { return [...this.#by.values()].find((r) => r.standing); }
  addStanding(rec: { container: string; agentId?: string; compat?: string }) {
    const r: JobRec = { ...rec, kernel: true, standing: true, leases: [], leaseUntil: 0 };
    this.#by.set(rec.container, r);
    return r;
  }
  addLease(container: string, l: Omit<LeaseRec, "gen" | "leaseUntil">, now = Date.now(), leaseMs = LEASE_MS) {
    const r = this.#by.get(container);
    if (!r?.standing) throw new Error(`${container} is not the standing box`);
    const rec: LeaseRec = { ...l, gen: 1, leaseUntil: now + leaseMs };
    (r.leases ??= []).push(rec);
    return rec;
  }
  leases(container: string) { return [...(this.#by.get(container)?.leases ?? [])]; }
  leaseOf(issueId: string | undefined) {
    for (const r of this.#by.values()) { const l = r.leases?.find((x) => x.issueId === issueId); if (l) return { container: r.container, lease: l.lease }; }
    return undefined;
  }
  /** The session is being stopped: its token opens nothing and its lease lapses at once but stays until `releaseLease`, so a restart finishes the stop. */
  revokeLease(container: string, lease: string) {
    const l = this.#by.get(container)?.leases?.find((x) => x.lease === lease);
    if (!l) return false;
    delete l.tokenHash; l.leaseUntil = 0;
    return true;
  }
  releaseLease(container: string, lease: string) {
    const r = this.#by.get(container);
    const i = r?.leases?.findIndex((x) => x.lease === lease) ?? -1;
    return i < 0 ? undefined : r!.leases!.splice(i, 1)[0];
  }
  dump() { return [...this.#by.values()]; }
  /** A saved snapshot: a missing file is a first start (loadJobs never calls it), but any parsed value that isn't the array the
   * launcher writes (null included) is corrupt and throws rather than passing for empty, which drops every saved record. */
  load(rows: unknown) {
    if (rows === undefined) return;
    if (!Array.isArray(rows)) throw new Error(`jobs.json holds ${rows === null ? "null" : typeof rows}, not the array the launcher writes`);
    for (const r of rows as JobRec[]) if (r?.container && (r.issueId || r.standing)) this.#by.set(r.container, r);
  }
}

/**
 * A restarted launcher's saved job records. A missing file is a first start; an unreadable one throws (naming the path and the
 * parse error) rather than passing for an empty file, which would drop every saved job record.
 */
export function loadJobs(jobs: Jobs, file: string) {
  if (!existsSync(file)) return;
  try {
    jobs.load(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    throw Object.assign(new Error(`jobs.json isn't readable, refusing to start with no job records: ${file}: ${String((e as Error)?.message ?? e).slice(0, 300)}`), { status: 500 });
  }
}

/** A folder the kernel asks to mount, checked: exactly `<root>/<name>`, an existing directory, no symlink below the root. `name` is the task's own, never the caller's choice. */
export function jobFolder(given: unknown, root: string, name: string) {
  const fail: (msg: string) => never = (msg) => { throw Object.assign(new Error(msg), { status: 403 }); };
  if (typeof given !== "string" || !/^[\w.-]+$/.test(name) || name === "." || name === "..") fail("not a task folder");
  if (given !== path.join(root, name)) fail(`${given} isn't this task's folder (${path.join(root, name)})`);
  let real: string;
  try { real = realpathSync(given); } catch { fail(`${given} doesn't exist`); }
  if (real !== path.join(realpathSync(root), name)) fail(`${given} goes through a symlink`);
  if (!statSync(real).isDirectory()) fail(`${given} isn't a directory`);
  return real;
}

export const COMMIT_MSG_HOOK = '#!/bin/sh\nexec git interpret-trailers --in-place --if-exists addIfDifferent --trailer "Co-authored-by: AidenHQ ${AIDENHQ_AGENT_NAME} <noreply@aidenhq.ai>" "$1"\n';

/** The box's core.hooksPath replaces the clone's own hooks: run the repository's executable `.githooks/pre-commit` when it has one (a repository without it is unaffected), so an agent's commit meets the same checks as a person's. */
export const PRE_COMMIT_HOOK = '#!/bin/sh\nhook="$(git rev-parse --show-toplevel)/.githooks/pre-commit"\n[ -x "$hook" ] || exit 0\nexec "$hook"\n';

const ENGINE_TREES: Record<string, RegExp> = { product: /^modules\/[a-z0-9-]+$/, instance: /^modules\/[a-z0-9-]+$/, sources: /^trees\/[0-9a-f]{40}-[0-9a-f]+(\/[\w.-]+)*$/ };
/** A job's engine folder on the host (mounted read-only at /opt/aidenhq/engine) from its compiled entry (config/engines.json): the product checkout, the instance checkout at the applied commit, or a marketplace module's pinned tree. Only the product's own engine that calls its vendor itself (engine-claude, no `gateway: true`) may have the owner's Claude login. A refusal is a 400. */
export function engineFolder(engine: string, entry: { box?: unknown; tree?: unknown; dir?: unknown; gateway?: unknown } | undefined, roots: { product: string; instance?: string; sources?: string }, claudeLogin: boolean): string {
  const no = (msg: string): never => { throw Object.assign(new Error(msg), { status: 400 }); };
  const tree = String(entry?.tree ?? "");
  if (entry?.box !== true || typeof entry.dir !== "string" || !Object.hasOwn(ENGINE_TREES, tree) || !ENGINE_TREES[tree]!.test(entry.dir) || entry.dir.split("/").includes("..")) no(`engine ${engine} doesn't run in a box (config/engines.json)`);
  if (claudeLogin && !(tree === "product" && entry!.gateway !== true)) no(`engine ${engine} may not have the owner's Claude login: only the product's own engine that calls its vendor itself does`);
  const root = roots[tree as keyof typeof roots];
  if (!root) no(`engine ${engine}: the launcher doesn't know where its ${tree} tree is`);
  return path.join(root!, entry!.dir as string);
}

/** A job box's bind mounts. The guard hooks folder is made here as the launcher's user: Docker would create a missing source as root and hooks then can't be written (EACCES on every repo command). */
export function jobMounts({ resolvConf, workspace, outDir, codexHome, runnerWork, repo, engineDir, roles = [] }: { resolvConf: string; workspace: string; outDir: string; codexHome: string; runnerWork: string; repo: string; /** engineFolder's */ engineDir: string; roles?: string[] }) {
  const hooks = guardHooks(runnerWork);
  // `repo-checkout` only for a job frozen with its role.
  const checkout = mayCheckout({ roles }) ? [`${path.join(repo, "services/computer/image/repo-checkout")}:/usr/local/bin/repo-checkout:ro`] : [];
  return [...checkout, `${resolvConf}:/etc/resolv.conf:ro`, `${workspace}:/workspace`, `${outDir}:/aidenhq-out`, `${codexHome}:/codex-home`, `${hooks}:/opt/aidenhq/hooks:ro`, `${engineDir}:/opt/aidenhq/engine:ro`, `${npmCacheDir(runnerWork)}:${NPM_CACHE}`];
}

/** The standing session box's bind mounts: session folders under /sessions, lease out folders under /aidenhq-out/<lease>, engine state under /engine-state, shared job-box pieces. Never another task's folder, the secrets dir, the data dir or the Docker socket. */
export function standingMounts({ resolvConf, sessionsDir, outDir, stateDir, runnerWork, engineDir }: { resolvConf: string; sessionsDir: string; outDir: string; stateDir: string; runnerWork: string; engineDir: string }) {
  for (const d of [sessionsDir, outDir, stateDir]) mkdirSync(d, { recursive: true });
  return [`${resolvConf}:/etc/resolv.conf:ro`, `${sessionsDir}:/sessions`, `${outDir}:/aidenhq-out`, `${stateDir}:/engine-state`, `${guardHooks(runnerWork)}:/opt/aidenhq/hooks:ro`, `${engineDir}:/opt/aidenhq/engine:ro`, `${npmCacheDir(runnerWork)}:${NPM_CACHE}`];
}

function guardHooks(runnerWork: string) {
  mkdirSync(npmCacheDir(runnerWork), { recursive: true });
  const hooks = path.join(runnerWork, ".guard-hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(path.join(hooks, "commit-msg"), COMMIT_MSG_HOOK, { mode: 0o755 });
  writeFileSync(path.join(hooks, "pre-commit"), PRE_COMMIT_HOOK, { mode: 0o755 });
  return hooks;
}

/** Every job box's shared npm cache (npm_config_cache): content-addressed and integrity-checked on read, so tasks reuse downloads. The disk sweep (kernel/src/workspaces.ts) resets it weekly and under disk pressure. Bun's cache stays in the job's own home, which the sweep removes with its task. */
export const npmCacheDir = (runnerWork: string) => path.join(runnerWork, ".cache", "npm");
const NPM_CACHE = "/opt/aidenhq/npm-cache";

export const JOB_HOME = "/workspace/.aidenhq/home";
const JOB_PATH = "/opt/aidenhq/bin:/opt/rust/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const homeBins = (home: string) => [".local/bin", ".bun/bin", "go/bin"].map((d) => `${home}/${d}`).join(":");

export const JOB_ENV_NAMES = [
  "AIDENHQ_RUN_TOKEN", "AIDENHQ_AGENT_NAME", "AIDENHQ_GATEWAY_URL", "OPENROUTER_BASE_URL", "OPENROUTER_API_KEY", "AIDENHQ_MCP_B64", "AIDENHQ_TASK_WORKTREE", "HOME", "CODEX_HOME", "PATH", "npm_config_cache",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_TERMINAL_PROMPT",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_KEY_2", "GIT_CONFIG_VALUE_2",
  "AIDENHQ_SESSION_PORT", "AIDENHQ_TERM_PORT", "OPENCODE_SERVER_PASSWORD", "AIDENHQ_TERM_CREDENTIAL",
];
export interface LeaseEnv { workdir: string; stateIn: string; ports: { serve: number; term: number }; secrets: { serve: string; term: string } }

/** A job box's env file (docker exec --env-file) built from the allowlist: job token, granted connections as Codex config, commit identity. Commits stay unsigned; clone hooks are the read-only guard hooks. */
export function jobEnvFile({ token, mcp, gatewayUrl, identity = {}, lease }: { token: string; mcp?: string | null; gatewayUrl: string; identity?: { name?: unknown; email?: unknown; agent?: unknown }; lease?: LeaseEnv }) {
  const clean = (v: unknown) => String(v ?? "").replace(/[\r\n]/g, " ").trim();
  const home = lease ? `${lease.workdir}/.aidenhq/home` : JOB_HOME;
  const env: Record<string, string> = {
    AIDENHQ_RUN_TOKEN: token,
    AIDENHQ_AGENT_NAME: clean(identity.agent),
    AIDENHQ_GATEWAY_URL: gatewayUrl,
    OPENROUTER_BASE_URL: `${gatewayUrl}/api/v1`, OPENROUTER_API_KEY: token,
    AIDENHQ_MCP_B64: Buffer.from(mcp ?? "").toString("base64"),
    HOME: home, AIDENHQ_TASK_WORKTREE: "/workspace",
    CODEX_HOME: "/codex-home",
    PATH: `${JOB_PATH}:${homeBins(home)}`,
    npm_config_cache: NPM_CACHE,
    GIT_AUTHOR_NAME: clean(identity.name), GIT_AUTHOR_EMAIL: clean(identity.email),
    GIT_COMMITTER_NAME: clean(identity.name), GIT_COMMITTER_EMAIL: clean(identity.email),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "tag.gpgsign", GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "core.hooksPath", GIT_CONFIG_VALUE_2: "/opt/aidenhq/hooks",
    ...(lease ? {
      AIDENHQ_TASK_WORKTREE: lease.workdir, CODEX_HOME: lease.stateIn,
      AIDENHQ_SESSION_PORT: String(lease.ports.serve), AIDENHQ_TERM_PORT: String(lease.ports.term),
      OPENCODE_SERVER_PASSWORD: lease.secrets.serve, AIDENHQ_TERM_CREDENTIAL: `aidenhq:${lease.secrets.term}`, // ttyd --credential is user:password
    } : {}),
  };
  return JOB_ENV_NAMES.filter((k) => env[k]).map((k) => `${k}=${env[k]}`).join("\n") + "\n";
}

export function reapLapsed(jobs: Jobs, now = Date.now()) {
  const lapsed = jobs.lapsed(now);
  for (const l of lapsed) if (!l.lease) jobs.delete(l.container);
  return lapsed;
}

export const JOB_ROUTES = ["/job", "/job/renew", "/job/release"];
export const CHECK_ROUTES = ["/check"];
const BUILD_ROUTES = ["/build"];
const CLAUDE_ROUTES = ["/claude/start"];

/** The claude box (modules/models-claude): one standing box outside the pool where `claude` is signed in with the owner's login (read-write CLAUDE_CONFIG_DIR in the launcher's state dir, outside the data dir so no backup copies it) and the kernel's adapter runs every `claude` process. */
export const CLAUDE_BOX = "aidenhq-claude";
const CLAUDE_DIR = "/claude";
export function claudeBoxArgs({ image, network, limits, resolvConf, loginDir, user }: { image: string; network: string; limits: { memory: string; cpus: number | string; shm: string; pids: number | string }; resolvConf: string; loginDir: string; user?: string }) {
  mkdirSync(loginDir, { recursive: true, mode: 0o700 });
  const args = dockerRunArgs({ name: CLAUDE_BOX, image, agentId: "claude", network, limits, mounts: [`${resolvConf}:/etc/resolv.conf:ro`, `${loginDir}:${CLAUDE_DIR}`], user, labels: ["aidenhq.claude=1"], home: CLAUDE_DIR, workdir: "/tmp" });
  args.splice(args.indexOf(image), 0, "-e", `CLAUDE_CONFIG_DIR=${CLAUDE_DIR}`);
  return args;
}

/** An engine-claude job's mount of the claude box's login folder at /claude-login, read-write: Claude Code refreshes a plan login by writing a new file in place (rotating refresh token), which a read-only or single-file mount breaks and would sign the claude box out. Never a check box (its model calls go through the gateway). Refused while nobody has signed in (Docker would create the source as root). */
const CLAUDE_LOGIN_IN_BOX = "/claude-login";
export function claudeLoginMount(loginDir: string) {
  if (!existsSync(path.join(loginDir, ".credentials.json"))) throw Object.assign(new Error("Claude isn't signed in on this server (the model step)"), { status: 409 });
  return `${loginDir}:${CLAUDE_LOGIN_IN_BOX}`;
}

/** A check box's bind mounts: the snapshot at /workspace (read-only for the reviewer eval), its out folder, and the product's own supply-chain checks read-only so the change under test can't edit the judge. No engine, Codex home, hooks or `aidenhq` commands. */
export function checkMounts({ resolvConf, workspace, out, readOnly, supplyChain }: { resolvConf: string; workspace: string; out: string; readOnly?: boolean; supplyChain: string }) {
  return [`${resolvConf}:/etc/resolv.conf:ro`, `${workspace}:/workspace${readOnly ? ":ro" : ""}`, `${out}:/aidenhq-out`, `${supplyChain}:/opt/aidenhq/supply-chain:ro`];
}

/** Whether a control call's bearer opens its route: the kernel's key the job, check and build routes, the board's progress key only /progress. An empty secret is no key. */
export function controlAllowed(bearer: string | undefined, method: string | undefined, url: string | undefined, { kernel, progress }: { kernel?: string; progress?: string }) {
  if (method !== "POST" || !bearer) return false;
  if ([...JOB_ROUTES, ...CHECK_ROUTES, ...BUILD_ROUTES, ...CLAUDE_ROUTES].includes(url as string)) return Boolean(kernel) && bearer === kernel;
  return url === "/progress" && Boolean(progress) && bearer === progress;
}

const refused = (status: number, msg: string) => Object.assign(new Error(msg), { status });

export function checkoutDest(repo: unknown) {
  const m = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)$/.exec(String(repo ?? "").trim());
  if (!m) throw refused(400, "give the repository as org/name");
  return `/workspace/repos/${m[1]!.replace(/\.git$/, "")}`;
}

/** Runs in the box (sh -c, $1 = folder): replaces the folder with the tar.gz on stdin, leaving out every `.aidenhq/` (scratch space; a committed one would show an earlier change, not this commit). */
export const UNTAR_SCRIPT = 'rm -rf "$1" && mkdir -p "$1" && tar -xz --no-same-owner -C "$1" && find "$1" -name .aidenhq -type d -prune -exec rm -rf {} +';

/** How long a model call waits for a gateway that isn't listening (a kernel restart: the old listener closed, the next not yet bound; a minute or more under load). */
const GATEWAY_WAIT_MS = 2 * 60_000;
/** Max model-request bytes held at once across all calls (held to resend while the gateway restarts); past it the call is a 503 the engines retry. */
const MODEL_HELD_MAX = 256 * 1024 * 1024;
let heldBytes = 0;

/** A box's model call passed to the gateway (kernel/src/gateway) with the job token as credential; the answer (stream or 402 cap_reached) goes back as is. The OpenRouter key is never here. A refused connection is retried every `retryMs` up to `waitMs` (nothing reached upstream or was billed). The body is read whole first (max MODEL_BODY_MAX, else 413) so it can be resent. */
export function forwardModel(req: http.IncomingMessage, res: http.ServerResponse, url: string, token: string, { waitMs = GATEWAY_WAIT_MS, retryMs = 1000, heldMax = MODEL_HELD_MAX }: { waitMs?: number; retryMs?: number; heldMax?: number } = {}) {
  return new Promise<void>((resolve) => {
    const u = new URL(url);
    // anthropic-version/beta go on for the Anthropic format (the gateway keeps only the betas it allows).
    const anthropic = Object.fromEntries((["anthropic-version", "anthropic-beta"] as const).filter((h) => typeof req.headers[h] === "string").map((h) => [h, req.headers[h] as string]));
    const chunks: Buffer[] = [];
    let size = 0, mine = 0, refused: 413 | 503 | undefined;
    let up: http.ClientRequest | undefined, hungUp = false, body: Buffer | undefined;
    const release = () => { body = undefined; chunks.length = 0; heldBytes -= mine; mine = 0; };
    const done = () => { release(); resolve(); };
    const send = (until: number) => {
      if (hungUp || !body) return done();
      const headers = { "content-type": req.headers["content-type"] ?? "application/json", accept: req.headers.accept ?? "*/*", authorization: `Bearer ${token}`, "content-length": String(body.length), ...anthropic };
      up = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers }, (ur) => {
        release();
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        ur.pipe(res);
        ur.on("end", done);
        ur.on("error", () => { res.destroy(); done(); });
      });
      up.on("error", (e: NodeJS.ErrnoException) => {
        if (hungUp) return done();
        if (e.code === "ECONNREFUSED" && Date.now() < until) return void setTimeout(() => send(until), retryMs);
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 502, type: "gateway_unreachable", message: `the model gateway is unreachable (${e.message})` } }));
        else res.destroy();
        done();
      });
      up.end(body);
    };
    // The box hung up: drop our leg too (the gateway still reads OpenRouter's answer to the end and records it).
    res.on("close", () => { if (!res.writableFinished) { hungUp = true; up?.destroy(); } done(); });
    // Past the request limit (413) or the launcher-wide hold (503) the rest is read and dropped.
    req.on("data", (c: Buffer) => {
      if (refused) return;
      size += c.length;
      refused = size > MODEL_BODY_MAX ? 413 : heldBytes + c.length > heldMax ? 503 : undefined;
      if (refused) return void release();
      heldBytes += c.length;
      mine += c.length;
      chunks.push(c);
    });
    req.on("error", () => { res.destroy(); done(); });
    req.on("end", () => {
      if (!refused) {
        body = Buffer.concat(chunks);
        chunks.length = 0;
        return send(Date.now() + waitMs);
      }
      const error = refused === 413
        ? { code: 413, type: "request_too_large", message: `a model request is at most ${MODEL_BODY_MAX} bytes` }
        : { code: 503, type: "launcher_busy", message: "the computer launcher holds as many model requests as it may while the model gateway restarts; try again shortly" };
      res.writeHead(refused, { "content-type": "application/json" }).end(JSON.stringify({ error }));
      done();
    });
  });
}

/** A box's read of the gateway's model list (engines size their context window from it). Unreachable gateway: a 502 the engine fails on loudly. */
export async function forwardModelList(res: http.ServerResponse, url: string, token: string, { waitMs = 25_000, retryMs = 1000 }: { waitMs?: number; retryMs?: number } = {}) {
  // Retry while the gateway isn't listening (kernel restart); an accepted request gets the rest of the window, all inside the engine's 30 s deadline.
  for (const until = Date.now() + waitMs; ; await new Promise((r) => setTimeout(r, retryMs))) {
    try {
      const up = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(Math.max(1_000, until - Date.now())) });
      const body = Buffer.from(await up.arrayBuffer());
      return void res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" }).end(body);
    } catch (e) {
      if (Date.now() + retryMs < until) continue;
      return void res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 502, type: "gateway_unreachable", message: `the model gateway is unreachable (${(e as Error).message})` } }));
    }
  }
}

export const DRAIN_MS = 5 * 60_000;

/** A restart's drain (SIGUSR2 from ops/run-draining.sh): servers stop listening at once, idle keep-alive connections close every second, in-flight calls finish. Resolves when all servers closed or at `maxMs`. */
export function drainServers(servers: http.Server[], maxMs = DRAIN_MS) {
  return new Promise<void>((done) => {
    let left = servers.length;
    const idle = setInterval(() => { for (const s of servers) s.closeIdleConnections(); }, 1000);
    const end = () => { clearInterval(idle); clearTimeout(cap); done(); };
    const cap = setTimeout(end, maxMs);
    for (const s of servers) s.close(() => { if (--left === 0) end(); });
  });
}
