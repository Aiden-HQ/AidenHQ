// The kernel owns an admitted job's computer: it gets the box from the launcher, mints the job's only credential (an `ahqj_` job
// token, authority frozen at admission), has an engineer job's box clone its task's repositories, builds the job's engine home,
// starts the run, renews the box's lease while the job lives and releases it at the end (the launcher parks it for the task's next
// job, or destroys it when the job asked for its workspace to go). The lease is the job's and its generation's (the row's box `gen`),
// so a late release never touches the next job's. A kernel restart changes nothing: renewals and releases are driven from the job rows.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { jobServers, mcpBlock, unemittedServers } from "../../services/computer/lib.ts";
import type { Admitted } from "./admission.ts";
import { mintToken } from "./gateway/token.ts";
import type { Whoami } from "./identity.ts";
import { fenced } from "./writes.ts";
import { JobError, insideNoLinks, redact, type Jobs } from "./jobs.ts";
import type { Once } from "./once.ts";
import { outFiles } from "./outfiles.ts";
import { publishTools, TOOLS_DIR } from "./codemode.ts";
import { engineEntry, engineState, planLogin, readEngines, type Box, type CgroupMemorySnapshot, type SandboxConfig } from "./sandbox.ts";
import { METERED_JOBS_MAX, type Meter } from "./meter.ts";
import { trashAway } from "./trash.ts";

const RENEW_MS = 5 * 60_000; // the launcher's lease is 15 minutes
/** A session job's token outlives any session; it still dies with its job (identity.ts whoami re-reads the job row). */
export const SESSION_TOKEN_TTL_MS = 365 * 24 * 3600_000;
/** Where a job's workspace lives under the work dir: a session's in the standing box's sessions folder, any other job's in tasks. */
const workRoot = (cfg: Pick<SandboxConfig, "workDir">, profile: string) => join(cfg.workDir, profile === "session" ? "sessions" : "tasks");

type Call = (route: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** The launcher's job routes as the kernel: a non-2xx answer throws with its status (503: no free computer). */
export function launcherClient(url: string, key: () => string, fetchImpl: typeof fetch = fetch): Call {
  return async (route, body) => {
    const res = await fetchImpl(new URL(route, url), { method: "POST", headers: { authorization: `Bearer ${key()}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw Object.assign(new Error(`the computer launcher answered ${res.status} on ${route}: ${String(j.error ?? "").slice(0, 300)}`), { status: res.status });
    return j;
  };
}

/** Every owner/name a task's text names (a GitHub URL or bare org/repo token), first mention first. An all-digit name is an issue or board number, not a repo. */
export function mentionedRepos(text: string): string[] {
  const found = new Map<string, string>();
  const re = /(?:https?:\/\/github\.com\/|git@github\.com:|(?<![\w./@:-]))([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?=[\s/#?)\]>,;:'"`]|\.(?:[\s)\]>,;:'"`]|$)|$)/g;
  for (const m of text.matchAll(re)) {
    if (/^\.+$/.test(m[1]!) || /^\.+$/.test(m[2]!) || /^\d+$/.test(m[2]!)) continue;
    const slug = `${m[1]}/${m[2]}`;
    if (!found.has(slug.toLowerCase())) found.set(slug.toLowerCase(), slug);
  }
  return [...found.values()];
}

/** An engineer job's clones: the repos its task names that its dispatcher's clone grant covers (codehost.ts bundle). */
export type Clones = {
  text: (task: string) => Promise<string>;
  /** Whether `module`'s codehost grant lets it clone `repo` (checked here so a token naming no repo never reaches GitHub). */
  may: (module: string, repo: string) => boolean;
  /** Why a push or PR on these repos is refused for this task (security-prs.ts), told to the job before it builds; undefined when none is. */
  refusal?: (task: string, repos: string[]) => Promise<string | undefined>;
};
const MAX_CLONES = 5;
/** A session's frozen handbook lives in the kernel's state root, never the box's engine home: a link the job left there would make the
 * next launch copy host-only data into AGENTS.md or overwrite a host file. */
const FROZEN_HANDBOOK = "frozen-handbooks";
/**
 * The handbook a session started with, one file per (engine, agent, task) under the state root only the kernel writes. A link or
 * directory at the path is refused (the kernel placed a regular file). `undefined` when there is none: the caller starts a fresh
 * session rather than resume one under today's text.
 */
function readFrozen(stateRoot: string, name: string): string | undefined {
  const file = join(stateRoot, FROZEN_HANDBOOK, name);
  let st;
  try { st = lstatSync(file); } catch { st = undefined; }
  if (!st) return undefined;
  if (!st.isFile()) throw new JobError(500, "frozen-handbook-refused", `the session's frozen handbook ${file} is not a regular file (a link or a directory), so it is not the kernel's copy`);
  return readFileSync(file, "utf8");
}
/**
 * A file written whole at `file` via a random-suffixed temp name and `wx` (exclusive create: an existing file or link fails instead of
 * being followed), then renamed over. The home is the job's to write, so a fixed staging name would let it plant a link.
 */
function writeWhole(file: string, text: string) {
  for (let n = 0; ; n++) {
    const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(8).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST" || n >= 4) throw e;
    }
  }
}
/** Keep a session's handbook as the text its first job placed: a directory the kernel owns (never a link), the file mode 0600, replaced whole. */
function writeFrozen(stateRoot: string, name: string, book: string) {
  const dir = join(stateRoot, FROZEN_HANDBOOK);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new JobError(400, "frozen-handbook-refused", `${dir} is not a directory, so the session's handbook can't be kept`);
  writeWhole(join(dir, name), book);
}
/** A code host's `pr` write on a task that landed (`done`): what a handoff names. `filed`: when its job filed it; `landed`: when it was done (ISO). */
export type Published = { agent: string; branches: { repo: string; branch: string; sha: string }[]; outcome: string; filed: string; landed: string };
const HANDOFF_BRANCHES = 5;
/** Jobs one Codex session serves on a task before the next starts fresh (its handbook is frozen for the session). */
const MAX_SESSION_JOBS = 20;
/** The in-box `aidenhq`'s exit code when the kernel or the code host can't answer now (a 5xx, or unreachable). */
export const CLONE_UNAVAILABLE = 75;

export type BoxExec = (box: Box, argv: string[]) => Promise<{ code: number; out: string }>;
export const dockerExec: BoxExec = (box, argv) => new Promise((ok) => {
  execFile("docker", ["exec", "--env-file", box.envFile, "-w", "/workspace", box.container, ...argv], { timeout: 15 * 60_000, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
    const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : CLONE_UNAVAILABLE) : 0;
    ok({ code, out: `${stdout}${stderr}`.trim() });
  });
});

/** A box's `docker inspect` view of how its container ended. `Memory` is the *configured* `HostConfig.Memory` (the fallback the failure
 * text labels as configured, never the enforcing cap); `cgroup`, when a probe read it, is what actually held the box. */
export type BoxState = { OOMKilled: boolean; ExitCode: number | null; Error: string; Status: string; Memory: number; cgroup?: CgroupMemorySnapshot };
export type BoxInspect = (box: Box) => Promise<BoxState | undefined>;
const JSON_STATE = "{{json .State}}";
const MEMORY = "{{.HostConfig.Memory}}";
/** `docker inspect` in the box's container: State and HostConfig.Memory. A container already removed, or a failing inspect, is `undefined`, never a guess that it died. */
export const dockerInspect: BoxInspect = (box) => new Promise((ok) => {
  if (box.kube) return ok(undefined);
  execFile("docker", ["inspect", "-f", JSON_STATE, box.container], { timeout: 20_000, maxBuffer: 1 << 16 }, (e, stdout) => {
    if (e) return ok(undefined);
    let state: Record<string, unknown>;
    try { state = JSON.parse(String(stdout).trim()) as Record<string, unknown>; } catch { return ok(undefined); }
    execFile("docker", ["inspect", "-f", MEMORY, box.container], { timeout: 20_000, maxBuffer: 1 << 12 }, (err, limitOut) => {
      const memory = err ? 0 : Number(String(limitOut).trim());
      ok({
        OOMKilled: state.OOMKilled === true,
        ExitCode: typeof state.ExitCode === "number" ? state.ExitCode : null,
        Error: typeof state.Error === "string" ? state.Error.slice(0, 500) : "",
        Status: typeof state.Status === "string" ? state.Status.slice(0, 100) : "",
        Memory: Number.isFinite(memory) && memory > 0 ? memory : 0,
      });
    });
  });
});

/**
 * A box's cgroup memory facts by absolute path in the cgroupfs (v2 names first, v1 under `memory` as fallback). Absolute because
 * `docker exec` runs in /workspace, where `memory.max` would be a workspace file.
 */
const CGROUP = {
  self: ["/proc/self/cgroup"],
  max: ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"],
  peak: ["/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"],
  current: ["/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"],
  events: ["/sys/fs/cgroup/memory.events", "/sys/fs/cgroup/memory/memory.oom_control"],
} as const;
/** cgroup v1 reports "no limit" as a near-`2^63` byte count, not `max`. */
const V1_UNLIMITED = 2 ** 62;
const cgroupFile = (out: string, path: string): string | undefined => {
  const at = out.indexOf(`# ${path}\n`);
  if (at < 0) return undefined;
  const rest = out.slice(at + path.length + 3);
  const next = rest.search(/^# /m);
  const text = (next < 0 ? rest : rest.slice(0, next)).trim();
  return text === "" ? undefined : text;
};
const firstFile = (out: string, paths: readonly string[]) => paths.map((p) => cgroupFile(out, p)).find((v) => v !== undefined);
/**
 * One cgroup memory reading from a marked dump. `path` is `hostPath` when resolved on the host's cgroupfs (authoritative), else the
 * *memory* hierarchy's path from `/proc/self/cgroup`. A gVisor box may list only another controller (`7:pids:/<id>`): that line is
 * never turned into a path. `undefined` when nothing could be read.
 */
export function cgroupReading(dump: string, hostPath?: string): CgroupMemorySnapshot | undefined {
  const cgroup = firstFile(dump, CGROUP.self);
  const lines = cgroup?.split("\n").map((l) => l.trim()).filter(Boolean) ?? [];
  const v2rel = lines.find((l) => /^0::/.test(l))?.slice(3);
  // Only the memory controller's v1 line names this container's memory cgroup; a pids-only view names none.
  const v1rel = lines.find((l) => /^\d+:[^:]*\bmemory\b[^:]*:/.test(l))?.split(":").slice(2).join(":");
  const derived = v2rel !== undefined ? `/sys/fs/cgroup${v2rel === "/" ? "" : v2rel}` : v1rel !== undefined ? `/sys/fs/cgroup/memory${v1rel === "/" ? "" : v1rel}` : undefined;
  const path = hostPath ?? derived;
  const rawMax = firstFile(dump, CGROUP.max);
  const maxNum = rawMax === "max" ? 0 : rawMax === undefined ? undefined : Number(rawMax);
  const max = maxNum !== undefined && Number.isFinite(maxNum) ? (maxNum >= V1_UNLIMITED ? 0 : maxNum) : undefined;
  const num = (paths: readonly string[]) => { const v = firstFile(dump, paths); const n = v === undefined ? NaN : Number(v); return Number.isFinite(n) ? n : undefined; };
  // `memory.events` (v2) reports `oom_kill` and `oom_group_kill`, v1's `memory.oom_control` a bare `oom_kill`: read either name.
  const events = firstFile(dump, CGROUP.events) ?? "";
  const event = (k: string) => { const m = new RegExp(`^${k}\\s+(\\d+)$`, "m").exec(events); return m ? Number(m[1]) : undefined; };
  const oomKill = event("oom_kill"), oomGroup = event("oom_group_kill") ?? event("oom_group");
  if (!path && max === undefined) return undefined;
  const unreadable: string[] = [];
  if (!path) unreadable.push("the cgroup path");
  if (max === undefined) unreadable.push("memory.max");
  if (oomKill === undefined && oomGroup === undefined) unreadable.push("memory.events");
  const peak = num(CGROUP.peak), current = num(CGROUP.current);
  return {
    path: path ?? "an unreadable cgroup path", ...(max !== undefined ? { max } : {}), ...(peak !== undefined ? { peak } : {}), ...(current !== undefined ? { current } : {}),
    ...(oomKill !== undefined ? { oomKill } : {}), ...(oomGroup !== undefined ? { oomGroup } : {}), ...(unreadable.length ? { unreadable } : {}),
  };
}
/**
 * The dump `cgroupReading` parses: `# <path>` then the bytes of every candidate path (v2 and v1), plus the lease's `pgid` file when
 * asked. A file that can't be read prints none of its bytes.
 */
const cgroupDump = (leaseDir?: string) => [...Object.values(CGROUP).flat(), ...(leaseDir ? [`${leaseDir}/pgid`] : [])].map((f) => `echo '# ${f}'; cat ${f} 2>/dev/null || true`).join("; ");
/** A running box's own memory facts, read *inside* it, for a caller with no host cgroupfs. Its `max` is the box's own limit only, never an
 * ancestor's (`ancestorsUnread` says so unless the caller walks them on the host). A hosted kube box, or one that answers nothing, is
* `undefined`; an unreadable file is named in `unreadable`, never guessed. */
export const cgroupMemory = async (box: Box, exec: BoxExec = dockerExec, now: () => number = Date.now, pgid = false): Promise<CgroupMemorySnapshot | undefined> => {
  if (box.kube) return undefined;
  const { out } = await exec(box, ["sh", "-c", cgroupDump(pgid && box.boxOut ? box.boxOut : undefined)]).catch(() => ({ out: "" }));
  const reading = out.includes("# ") ? cgroupReading(out, box.path) : undefined;
  if (!reading) return undefined;
  // Only the box's own cgroup was read: an ancestor's tighter limit is unseen, so the cap is not called the effective one.
  const own = { ...reading, ancestorsUnread: true };
  const group = pgid && box.boxOut ? cgroupFile(out, `${box.boxOut}/pgid`)?.trim() : undefined;
  return { ...own, takenAt: now(), ...(group && /^\d+$/.test(group) ? { pgid: group } : {}) };
};
/**
 * `end` narrowed to the window since `start`. `oom_kill`/`oom_group` are counters, so the run's own are the differences; `memory.peak`
 * is a high-water mark (a box that once peaked at 5 GB reads 5 GB again later), so it is kept as the box's lifetime peak, never as
 * this run's. A cgroup that changed path or cap between readings (the box restarted) is no window: the lifetime reading stands.
 */
export function runWindow(start: CgroupMemorySnapshot, end: CgroupMemorySnapshot): CgroupMemorySnapshot {
  const same = start.path === end.path && start.max === end.max;
  const diff = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? undefined : b - a < 0 ? undefined : b - a);
  if (!same) return { ...end, unreadable: [...(end.unreadable ?? []), "a cgroup that restarted during the run"] };
  const oomKill = diff(start.oomKill, end.oomKill), oomGroup = diff(start.oomGroup, end.oomGroup);
  return {
    ...end, window: "run", since: start.takenAt, peak: undefined, ...(end.peak !== undefined ? { peakSinceStart: end.peak } : {}),
    ...(oomKill !== undefined ? { oomKill } : { oomKill: undefined }), ...(oomGroup !== undefined ? { oomGroup } : { oomGroup: undefined }),
  };
}

/** Docker's own cgroup directory for a container name or id: v2's `system.slice/docker-<id>.scope`, or a runc/cgroupfs host's `docker/<id>`. */
const dockerCgroupDirs = (root: string, name: string) => [`${root}/system.slice/docker-${name}.scope`, `${root}/docker/${name}`];
const parentCgroup = (dir: string, root: string) => {
  const up = dirname(dir);
  return up.length >= root.length && up.startsWith(root) ? up : undefined;
};
/**
 * The effective memory limit at a container's cgroup and its ancestors on the host: a tighter ancestor (a parent slice's cap) is what
 * actually kills the box. `undefined` only when no level has a readable limit; `where` names the cgroup it came from.
 */
function effectiveLimit(dir: string, root: string): { max: number; where: string } | undefined {
  let best: { max: number; where: string } | undefined;
  for (let at: string | undefined = dir; at; at = parentCgroup(at, root)) {
    const read = (f: string) => { try { return readFileSync(join(at!, f), "utf8").trim(); } catch { return ""; } };
    const raw = read("memory.max") || read("memory/memory.limit_in_bytes");
    if (!raw) continue;
    const n = raw === "max" ? 0 : Number(raw);
    if (!Number.isFinite(n)) continue;
    const cap = n >= V1_UNLIMITED ? 0 : n;
    if (cap === 0) continue; // this cgroup is unlimited: an ancestor may still hold it
    if (!best || cap < best.max) best = { max: cap, where: at };
  }
  return best;
}

/**
 * A container's memory facts from the host's cgroupfs, which is authoritative (a gVisor box's in-box view can name no memory cgroup),
 * asked first even while it runs. Keyed by the container *id* (Docker's scope isn't keyed by the launcher's name), the effective
 * limit walked through ancestors. No directory: `undefined`.
 */
export async function hostCgroupMemory(container: string, root = "/sys/fs/cgroup", now: () => number = Date.now, idOf: (name: string) => Promise<string | undefined> = dockerId): Promise<CgroupMemorySnapshot | undefined> {
  if (!/^[\w.-]{1,100}$/.test(container)) return undefined;
  const id = await idOf(container).catch(() => undefined);
  const names = id && id !== container ? [id, container] : [container];
  for (const name of names) for (const p of dockerCgroupDirs(root, name)) {
    if (!existsSync(p)) continue;
    const read = (f: string) => { try { return readFileSync(join(p, f), "utf8"); } catch { return ""; } };
    const at = (f: string) => f.replace(/^\/sys\/fs\/cgroup\//, "");
    const dump = [...CGROUP.max, ...CGROUP.peak, ...CGROUP.current, ...CGROUP.events]
      .map((f) => `# ${f}\n${read(at(f))}`).join("\n");
    // v1 keeps its files under `memory/`: read them under v1's own markers, so a v1 box that exited is read too.
    const v1 = [...CGROUP.max, ...CGROUP.peak, ...CGROUP.current, ...CGROUP.events]
      .filter((f) => !at(f).startsWith("memory/")).map((f) => `# ${f.replace(/\/sys\/fs\/cgroup\//, "/sys/fs/cgroup/memory/")}\n${read(`memory/${at(f)}`)}`).join("\n");
    const reading = cgroupReading(`${dump}\n${v1}`, p);
    if (!reading) continue;
    const effective = effectiveLimit(p, root);
    const limit = effective ? { max: effective.max, ...(effective.where !== p ? { maxAt: effective.where } : {}) } : {};
    const unreadable = (reading.unreadable ?? []).filter((u) => u !== "memory.max");
    const rest = { ...reading };
    delete (rest as { unreadable?: string[] }).unreadable;
    return { ...rest, ...limit, ...(unreadable.length ? { unreadable } : {}), takenAt: now() };
  }
  return undefined;
}
/**
 * A box's cgroup memory facts while it runs: the host's cgroupfs first (the enforcing view), the in-box read as fallback. Start and end
 * readings use the same source so `runWindow` can difference them. A kube box: `undefined`.
 */
export async function boxCgroupMemory(box: Box, exec?: BoxExec, pgid = false): Promise<CgroupMemorySnapshot | undefined> {
  if (box.kube) return undefined;
  return (await hostCgroupMemory(box.container).catch(() => undefined)) ?? await cgroupMemory(box, exec, Date.now, pgid).catch(() => undefined);
}

/** The sampler's file in a run's out folder and its stop marker (dot-files so file sharing never attaches them): plain text, one
 * `# <epoch>` line per sample, then `ps`'s header and one row per process. */
export const SAMPLE_FILE = ".memory-samples.txt", SAMPLE_STOP = ".memory-samples.stop";
/** Process rows kept per sample, quoted in failure text, and samples retained: a kill can land between ticks, so the sample before it must survive. */
export const SAMPLE_TOP = 10, SAMPLE_QUOTE = 3, SAMPLE_KEEP = 3;
/**
 * The per-run sampler, one `sh` loop in the box: every `every` seconds it atomically appends (temp+rename) a sample of the top `top`
 * processes by RSS to `out/SAMPLE_FILE`, keeping the last `keep`. `pgid` per line tells a shared box's sessions apart. It stops at the
 * stop marker or after `life` seconds if a kernel died first; an existing marker is honoured, never cleared. Needs only `sh` and
 * coreutils. Rows are cut at 300 characters and credentials blanked before writing: the out folder persists.
 */
export function samplerScript(dir: string, { every = 5, top = SAMPLE_TOP, life = 86_400, keep = SAMPLE_KEEP }: { every?: number; top?: number; life?: number; keep?: number } = {}): string {
  const quoted = dir.replace(/'/g, `'\\''`);
  return [
    `out='${quoted}'`, `file="$out/${SAMPLE_FILE}"`, `stop="$out/${SAMPLE_STOP}"`,
    `expires=$(( $(date +%s) + ${life} ))`,
    `while [ "$(date +%s)" -lt "$expires" ]; do`,
    `  [ -e "$stop" ] && exit 0`,
    // `ps` orders by RSS already. Each row's arguments are cut and long-form secrets blanked before writing (`--credential` is what the shipped terminal passes).
    `  tmp="$out/.samples.$$.tmp"`, `  keep="$out/.samples.$$.keep"`,
    `  { echo "# $(date +%s)"; ps -eo pid,pgid,rss,args --sort=-rss 2>/dev/null | head -n $(( ${top} + 1 )) | sed -e 's/--\\(credential\\|token\\|password\\|passwd\\|pass\\|secret\\|api-key\\|apikey\\|auth\\|access-token\\|client-secret\\)[= ][^ ]*/--\\1 REDACTED/g' -e 's/[A-Za-z0-9_]*\\(TOKEN\\|KEY\\|SECRET\\|PASSWORD\\|PASS\\)=[^ ]*/REDACTED/g' | cut -c1-300; } > "$tmp" 2>/dev/null`,
    `  if [ -s "$tmp" ] && { cat "$file" 2>/dev/null; cat "$tmp"; } | tail -n $(( (${top} + 2) * ${keep} )) > "$keep" 2>/dev/null; then mv "$keep" "$file"; fi`,
    `  rm -f "$tmp" "$keep"`,
    `  left=0; while [ "$left" -lt ${every} ] && [ ! -e "$stop" ]; do sleep 1; left=$((left + 1)); done`,
    `done`,
  ].join("\n");
}
/**
 * Starts the per-run sampler in the box, detached so it outlives the engine (and an OOM kill of what it spawned). `false` when the box
 * has no shell (the caller notes it, never failing the run); a hosted box has no `docker exec`: skipped.
 */
export async function startSampler(box: Box, dir: string, exec: BoxExec, opts: { every?: number; top?: number; life?: number; keep?: number } = {}): Promise<boolean> {
  if (box.kube) return false;
  const loop = `sh -c '${samplerScript(dir, opts).replace(/'/g, `'\\''`)}' >/dev/null 2>&1`;
  const script = `( if command -v setsid >/dev/null 2>&1; then setsid ${loop} & else ${loop} & fi ) 2>/dev/null; true`;
  const got = await exec(box, ["sh", "-c", script]).catch(() => undefined);
  return got !== undefined && got.code === 0;
}
/** Writes the run's stop marker (on the host in the job's out folder): the sampler exits at its next tick. */
export const stopSampler = (dir: string) => {
  const stop = join(dir, SAMPLE_STOP);
  try {
    const st = lstatSync(stop, { throwIfNoEntry: false });
    if (st && !st.isFile()) return;
  } catch { return; }
  try { closeSync(openSync(stop, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)); } catch { /* a planted path; the clock backstops it */ }
};
/**
 * The burst's sample from the job's out folder: the retained sample whose top process has the largest RSS is quoted, so the tick after
 * a kill can't hide the allocator. `undefined` when absent, empty, or without a process row. Opened without following a link and read
 * bounded as a regular file only (the box writes it: a planted link or FIFO is refused); rows are clipped and redacted again.
 */
const clipRow = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
/** The tail of a regular file, up to `max` bytes, opened without following a link or blocking on a FIFO; `undefined` otherwise. */
function readTail(file: string, max: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    const start = Math.max(0, st.size - max);
    const buf = Buffer.alloc(Math.min(st.size, max));
    const got = readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, got).toString("utf8");
  } catch { return undefined; } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* closed */ } }
  }
}
export function readSampler(dir: string, quote = SAMPLE_QUOTE): string[] | undefined {
  const text = readTail(join(dir, SAMPLE_FILE), 32 * 1024);
  if (!text) return undefined;
  // `# <epoch>` starts a sample; rows before the first are a partially trimmed block and dropped. No marker: one sample, read as it stands.
  const blocks: string[][] = [], lines = text.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const marked = lines.some((l) => /^# \d+$/.test(l));
  for (let i = marked ? lines.findIndex((l) => /^# \d+$/.test(l)) : 0; i < lines.length; i++) {
    if (/^# \d+$/.test(lines[i]!)) { blocks.push([]); continue; }
    if (!blocks.length) blocks.push([]);
    blocks[blocks.length - 1]!.push(lines[i]!);
  }
  // `ps`'s header names the columns; a row is kept only if it starts with a pid, so a planted header never reads as a process.
  const parsed = blocks.map((rows) => rows.filter((l) => /^\s*\d+\s/.test(l)));
  const topRss = (rows: string[]) => rows.reduce((m, l) => Math.max(m, Number(l.trim().split(/\s+/)[2]) || 0), 0);
  const best = parsed.filter((rows) => rows.length).sort((a, b) => topRss(b) - topRss(a))[0];
  const body = best?.slice(0, quote).map((l) => clipRow(redact(l.trim()), 300));
  return body?.length ? body : undefined;
}
const dockerId = (name: string) => new Promise<string | undefined>((ok) => {
  execFile("docker", ["inspect", "-f", "{{.Id}}", name], { timeout: 20_000, maxBuffer: 1 << 12 }, (e, stdout) => ok(e ? undefined : String(stdout).trim() || undefined));
});

/** The task's files in the control plane, and a way to attach one (as the owner: the control plane takes an agent key's writes only inside a run). */
export type Attachments = {
  list: (task: string) => Promise<{ originalFilename?: string; byteSize?: number }[]>;
  add: (task: string, name: string, type: string, data: Buffer) => Promise<void>;
};

/** A launcher that can't answer now (a 5xx, a timeout, unreachable): the launch is deferred to the next tick, never failed. */
const unavailable = (e: Error): never => { throw new JobError(503, "launcher-unavailable", `the computer launcher can't answer now (${String(e.message).slice(0, 200)})`); };

export function createBoxes({ db, cfg, jobs, call, secret, whoami, connections, declaredServers, handbook, cleanup, clones, identity, attachments, once, published, log, boxExec = dockerExec, now = Date.now, stopping = () => false, stateNeed, kernelUrl, toolsClient, meter }: {
  /** Metering at admission (meter.ts): a job on an engine that calls its vendor itself holds its spend before it starts. */
  meter?: Meter;
  /** The kernel's own backplane (its tool proxy at /c/<connection>/mcp): where a code-mode engine's tools are listed at launch. */
  kernelUrl?: string;
  toolsClient?: string;
  db: DatabaseSync; attachments: Attachments; once: Once; cfg: SandboxConfig; jobs: Pick<Jobs, "runAdmitted">; call: Call; secret: (name: string) => string; whoami: Whoami;
  /** Who the agent's commits are authored as: its name and its own address (never the owner's). */
  identity: (agent: string) => Promise<{ name: string; email: string; agent?: string }>;
  clones: Clones;
  boxExec?: BoxExec;
  cleanup: (job: string) => boolean;
  published: (task: string) => Published[];
  connections: () => Record<string, { tool_timeout_sec?: number }>;
  /** The MCP servers the agent's compiled config declares (config/paperclip.yaml, by its Paperclip id): undefined skips the check. */
  declaredServers?: (agentId: string) => string[] | undefined;
  handbook: (agent: string, run: Run) => string | undefined;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  /** The kernel is draining (main.ts): a launch that got its box gives it back instead of starting the run. */
  stopping?: () => boolean;
  /** The state root can't be made (a removed or foreign-owned directory): the owner hears it once per episode, not per job. */
  stateNeed?: (e: Error, episode: string) => void;
}) {

  /** admission.ts `launch`: a job on an engine that calls its vendor itself waits while METERED_JOBS_MAX others run (a 503: the next tick), then holds its spend; a launch that never starts gives the hold back. */
  async function launch(job: Admitted) {
    const metered = meter?.metered(job.authority.engine) === true;
    // A check job is credential-free (it runs a change's code): an engine that needs the plan login never runs one.
    if (metered && job.profile === "check") throw new JobError(500, "check-engine", `a check job never runs on ${job.authority.engine}: it would need the owner's login (its provider names a gateway engine for checks)`);
    if (metered) {
      if (job.profile !== "session" && meter!.live(job.id) >= METERED_JOBS_MAX) throw new JobError(503, "metered-busy", `${METERED_JOBS_MAX} jobs on engines that call their vendor themselves are running; the job starts when one ends`);
      meter!.hold({ id: job.id, agent: job.agent, task: job.task, perpetual: job.perpetual, model: job.authority.model });
    }
    try {
      await launchRun(job, metered);
    } catch (e) {
      if (metered) meter!.release(job.id);
      throw e;
    }
  }

  async function launchRun(job: Admitted, metered: boolean) {
    const { authority: a } = job;
    const session = a.profile === "session";
    const root = workRoot(cfg, a.profile);
    const workspace = join(root, job.identifier);
    const state = engineState(cfg, a.engine, `${job.agent}/${job.task}`, a.skills, stateNeed);
    if (!state) throw new JobError(400, "no-engine-home", `the ${a.engine} engine keeps no state folder, so the job can't have its own home`);
    // The session to resume, or none. A session's handbook is frozen in kernel-only storage (the engine's reset clears AGENTS.md every launch)
    // and placed again byte for byte for each resumed job, because Codex re-appends a changed instructions file to the history whole.
    // The job can't write the frozen copy, so a link it leaves can't reach the host. Memory, rules and deploys take effect at the next session.
    const stateRoot = normalize(cfg.stateDir);
    const frozenName = `${a.engine}/${job.agent}/${job.task}`.replace(/[^\w.-]/g, "_");
    let resumed = job.fresh ? undefined : lastSession(job.agent, job.task, a.engine, (db.prepare("SELECT session_key FROM jobs WHERE id = ?").get(job.id) as { session_key: string | null } | undefined)?.session_key ?? null);
    // An Engineer's session ends at a landed publish: the next round (review findings, red check, comment) starts fresh with the whole context window.
    const pubs = a.profile === "engineer" ? published(job.task) : [];
    if (resumed && pubs.some((p) => Date.parse(p.landed) >= sessionStart(job.agent, job.task, a.engine, resumed!))) resumed = undefined;
    let book = resumed ? readFrozen(stateRoot, frozenName) : undefined;
    // Frozen text gone (swept state root, older host): the session starts fresh on today's handbook rather than resume onto it.
    if (resumed && book === undefined) resumed = undefined;
    // Frozen only as the run starts: a launch refused earlier leaves no copy a retry would resume the old session onto.
    const freeze = book === undefined;
    if (book === undefined) {
      // The agent's compiled handbook for this kind of run is the engine's instructions file (what Paperclip delivered to crew runs).
      book = handbook(job.agent, runOf(db, job.id));
      if (!book) throw new JobError(500, "no-handbook", `agent ${job.agent} has no compiled handbook (config/handbooks; apply writes it)`);
    }
    // Placed by rename, not in place: the home is the job's to write, and a link at AGENTS.md would redirect the write to the host.
    writeWhole(join(state, "AGENTS.md"), book);
    const token = mintToken(secret("gateway_job_secret"), { kind: "job", job: job.id, agentId: job.agent, issueId: job.task, ttlMs: session ? SESSION_TOKEN_TTL_MS : (cfg.timeout_minutes + 60) * 60_000 }, now());
    // The box's connections: exactly what this job's token resolves to (its frozen authority), never the grants table.
    const tools = (await whoami(token)).tools;
    const servers = jobServers(tools, connections(), cfg.boxGatewayUrl);
    // A declared server the frozen authority or connections don't list would start the run silently without it: refuse before calling the
    // launcher. Check jobs (no tools) are exempt; a recipe run is held to its own frozen tools' connections.
    const missing = a.profile === "check" ? [] : unemittedServers(a.scope ? Object.keys(a.tools) : [...new Set(declaredServers?.(job.agent) ?? [])], servers);
    if (missing.length) throw new JobError(500, "mcp-server-missing", `declares MCP server(s) ${missing.join(", ")} but this job's frozen authority has no tools for them; refusing to start a run without them`);
    // A code-mode engine (`tools: code`) gets its connections as files in its engine home instead: no MCP config of either kind.
    const code = engineEntry(cfg, a.engine).tools === "code";
    if (code && !kernelUrl) throw new JobError(500, "codemode-unavailable", `the ${a.engine} engine reaches its tools as code, and this kernel has no backplane address to list them from`);
    const mcp = code ? "" : mcpBlock(servers);
    // The task's last job lets its box go first: while it is still leased, or a release is in flight, the job waits a tick so cleanup
    // runs before this job touches the workspace.
    for (const r of db.prepare("SELECT id FROM jobs WHERE task = ? AND authority IS NOT NULL AND box IS NOT NULL AND (released IS NULL OR released = -1) AND state NOT IN ('admitted', 'running')").all(job.task) as { id: string }[]) await (releasing.get(r.id) ?? release(r.id)).catch(unavailable);
    mkdirSync(workspace, { recursive: true });
    insideNoLinks(root, workspace, "workspace");
    // 409: the task's box is still going; a 5xx, a timeout or no answer: the launcher can't now.
    // `shellTools`: the image's shell tools (`aidenhq.tools` label), for the prompt only.
    const { shellTools, ...box } = (await call("/job", { job: job.id, agentId: job.agent, issueId: job.task, identifier: job.identifier, workspace, engine: a.engine, state, image: a.image, token, mcp, roles: a.roles, identity: await identity(job.agent), ...(session ? { standing: true } : {}),
      // The product's engine that calls its vendor itself (engine-claude) uses the plan login the claude box holds, mounted read-write at
      // /claude-login (Claude Code rewrites it on token refresh). Write access to the owner's login from an agent's box is an accepted risk:
      // own agents are trusted, the box is the boundary. Another module's metered engine runs without it.
      ...(metered && planLogin(readEngines(cfg)[a.engine]) ? { claudeLogin: true } : {}) }).catch((e: Error & { status?: number }) => {
      if (e.status === 409) throw Object.assign(e, { status: 503 });
      if (e.status === undefined || e.status >= 500) unavailable(e);
      throw e;
    })) as unknown as Box & { shellTools?: unknown };
    const toolsAt = code && box.stateIn ? { dir: `${box.stateIn}/${TOOLS_DIR}`, index: `${box.stateIn}/${TOOLS_DIR}/README.md` } : undefined;
    const spec = { ...box, workspace, servers: code ? [] : servers, ...(toolsAt ? { tools: toolsAt } : {}) };
    db.prepare("UPDATE jobs SET box = ?, renewed = ? WHERE id = ?").run(JSON.stringify(spec), now(), job.id);
    // A kernel draining for its successor starts nothing it wouldn't follow: the box goes back and the wake to its dispatcher.
    if (stopping()) {
      await release(job.id).catch(() => {});
      throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
    }
    try {
      // The job's tool files, listed now through the kernel's own proxy with this job's token, after the last lease went: a generator error fails the launch loudly.
      if (code && !box.stateIn) throw new JobError(500, "codemode-unavailable", `the ${a.engine} engine reaches its tools as code, and its box names no engine home`);
      if (code) await publishTools({ kernelUrl: kernelUrl!, token, servers, stateRoot: normalize(cfg.stateDir), home: state, inBox: box.stateIn!, ...(toolsClient ? { client: toolsClient } : {}), log: (msg, f) => log(msg, { job: job.id, ...f }) })
        .catch((e: Error) => { throw new JobError(500, "codemode-failed", `the job's tool files couldn't be generated (${String(e.message).slice(0, 300)})`); });
      // A kernel that began draining while the tools were listed (its backplane closing) starts no session on that listing.
      if (code && stopping()) throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
      const notes = a.profile === "engineer" ? await cloneNamed(job, box) : [];
      // Nor on a clone it finished after its drain began: the successor's adopt has already run, so no kernel would follow the run.
      if (stopping()) throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
      const session = resumed;
      const lead = [...(typeof shellTools === "string" && shellTools && a.profile !== "check" ? [`(Shell tools in your computer: ${shellTools})`] : []), ...(notes.length ? [`(Kernel note: ${notes.join(" ")})`] : [])];
      const withNotes = (text: string) => (lead.length ? `${lead.join("\n\n")}\n\n${text}` : text);
      // Any fresh Engineer session on a task with a landed publish (after one, the 20th turn, a reset, a stale resume's retry) leads with the handoff.
      const full = pubs.length ? `${handoff(job.task, pubs)}\n\n${job.fullPrompt ?? job.prompt}` : job.fullPrompt ?? job.prompt;
      const prompt = withNotes(session ? job.prompt : full);
      // The box's cgroup facts as the run starts: a shared box's counters are lifetime cumulative, so the end reading diffs against this one.
      // Taken before the frozen write below, so no async step separates that write from the start a stop could cancel.
      const memAtStart = await boxCgroupMemory(spec as Box, boxExec);
      if (stopping()) throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
      // Frozen only by a launch about to start its run (still admitted, nothing awaited from here), so a refused or stopped launch never
      // overwrites the previous session's copy. A failed write fails the launch.
      if (freeze && (db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id) as { state?: string } | undefined)?.state === "admitted") writeFrozen(stateRoot, frozenName, book);
      jobs.runAdmitted(job.id, { box: spec as Box, worktree: workspace, prompt, session, fullPrompt: withNotes(full), label: job.identifier, ...(memAtStart ? { memAtStart } : {}) });
    } catch (e) {
      await release(job.id).catch(() => {});
      throw e;
    }
  }

  /**
   * An engineer job's repositories: each its task names that its dispatcher may clone, cloned by its box (`aidenhq clone <org/name>`, as
   * the job) into /workspace/<name>; one already there (`--keep`, origin this repo) is kept, one with another origin is refused. Host
   * git and fs writes never run in the workspace. A refusal is told to the job; a kernel or code host that can't answer is a 503.
   */
  async function cloneNamed(job: Admitted, box: Box): Promise<string[]> {
    const named = mentionedRepos(await clones.text(job.task)).filter((r) => clones.may(job.module, r)).slice(0, MAX_CLONES);
    const notes: string[] = [];
    // The push policy is enforced at publish (writes.ts, the git token); said here too, so the job doesn't build what it can't push.
    const refused = named.length ? await clones.refusal?.(job.task, named).catch((e: Error) => { log("push policy not read", { job: job.id, err: String(e.message).slice(0, 200) }); return undefined; }) : undefined;
    if (refused) notes.push(`Before you build: ${refused}.`);
    for (const repo of named) {
      const r = await boxExec(box, ["aidenhq", "clone", "--keep", repo]);
      const said = r.out.replace(/^aidenhq: /, "").slice(0, 200);
      if (r.code === 0) { log("repository cloned into the job's workspace", { job: job.id, repo }); continue; }
      if (r.code === CLONE_UNAVAILABLE) throw new JobError(503, "clone-failed", `${repo} couldn't be cloned now (${said})`);
      log("repository not cloned", { job: job.id, repo, code: r.code, err: said });
      notes.push(`\`${repo}\` is named in the task but couldn't be cloned into your workspace (${said}).`);
    }
    return notes;
  }

  /**
   * The session to resume: the one of this agent's last finished job on this task with this engine, when that job's engine ran (wrote
   * events). A resume that died at start starts the next job fresh, so one lost session never fails every later job. A row that
   * recorded no session and read no engine events never ran (preflight refusal, no home, a failed clone): skip it.
   */
  const lastSession = (agent: string, task: string, engine: string, key: string | null) => {
    const r = db.prepare("SELECT session, offset, session_key FROM jobs WHERE agent = ? AND task = ? AND engine = ? AND authority IS NOT NULL AND NOT (offset = 0 AND session IS NULL) AND state NOT IN ('admitted', 'running') ORDER BY at DESC LIMIT 1").get(agent, task, engine) as { session: string | null; offset: number; session_key: string | null } | undefined;
    if (!r || r.offset <= 0 || !r.session) return undefined;
    // Another provider's or account's conversation (sessionKey) is never resumed; a row from before keys were kept was OpenRouter's, which a switch clears.
    if (key && r.session_key && r.session_key !== key) return undefined;
    // A long-lived task (the owner's chat) starts a new session after MAX_SESSION_JOBS turns: it re-reads the task through the full prompt, with the current handbook and memory.
    const turns = (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE agent = ? AND task = ? AND engine = ? AND session = ?").get(agent, task, engine, r.session) as { n: number }).n;
    return turns >= MAX_SESSION_JOBS ? undefined : r.session;
  };

  const sessionStart = (agent: string, task: string, engine: string, session: string) =>
    (db.prepare("SELECT MIN(at) AS at FROM jobs WHERE agent = ? AND task = ? AND engine = ? AND session = ?").get(agent, task, engine, session) as { at: number }).at;

  /**
   * The handoff a fresh session after a publish starts from, all facts the kernel holds: each published branch's newest landed publish
   * (sha pushed, the code host's outcome) and the reply the publishing job wrote. Later review findings, checks and comments reach
   * the job as its wake's notices and the task's thread.
   */
  function handoff(task: string, pubs: Published[]): string {
    const seen = new Set<string>(), lines: string[] = [];
    for (const p of pubs) {
      const mine = p.branches.filter((b) => !seen.has(`${b.repo} ${b.branch}`)).slice(0, HANDOFF_BRANCHES - seen.size);
      if (!mine.length) continue;
      for (const b of mine) seen.add(`${b.repo} ${b.branch}`);
      lines.push(`- ${mine.map((b) => `\`${b.repo}\` branch \`${b.branch}\` pushed at \`${b.sha}\``).join("; ")} (landed ${p.landed}). The code host said: ${p.outcome.replace(/\s+/g, " ").slice(0, 1000)}`);
      if (seen.size >= HANDOFF_BRANCHES) break;
    }
    const last = pubs[0]!;
    const text = String((db.prepare("SELECT final FROM jobs WHERE task = ? AND agent = ? AND at <= ? ORDER BY at DESC LIMIT 1").get(task, last.agent, Date.parse(last.filed)) as { final?: string } | undefined)?.final ?? "").trim();
    // Its decisions come last: a long reply keeps its start and its end.
    const reply = text.length > 4000 ? `${text.slice(0, 1000)}\n…\n${text.slice(-3000)}` : text;
    return [
      "## Handoff: the published work on this task",
      "Work on this task was published in an earlier session; this session starts fresh with what the kernel recorded. Read the PR's live state (open or merged, its head, open findings, checks) and the workspace before you change anything.",
      "",
      "Published:",
      ...lines,
      ...(reply ? ["", "The publishing job's reply (its agent's words, kept as data):", fenced(reply)] : []),
      "",
      "What woke you follows, with the task's conversation.",
    ].join("\n");
  }

  /** What an engineer job made in <workspace>/.aidenhq/out/ is attached to its task, once per job, before its workspace can go. A failure is logged and never holds the box. */
  async function shareOutFiles(id: string, task: string, workspace: string) {
    try {
      await once(`outfiles:${id}`, async () => {
        if (!existsSync(workspace)) return [];
        const have = new Set((await attachments.list(task)).map((a) => `${a.originalFilename}:${a.byteSize}`));
        const sent: string[] = [];
        for (const f of outFiles(workspace, have)) {
          try { await attachments.add(task, f.name, f.type, f.data); sent.push(f.name); } catch (e) { log("couldn't attach an output file", { job: id, file: f.name, err: (e as Error).message.slice(0, 200) }); }
        }
        if (sent.length) log("output files attached to the task", { job: id, task, files: sent });
        return sent;
      });
    } catch (e) {
      log("couldn't attach a job's output files", { job: id, err: (e as Error).message.slice(0, 200) });
    }
  }

  /**
   * The job's lease on its box ends, once: a release claims the row first (released = -1) so two at once never both run; a failed launcher
   * call gives the claim back for the next tend. The launcher parks the box for the task's next job, or destroys it (a job that never
   * ran, or one that asked for its workspace to go, whose workspace then goes too unless a later job on the task is in it).
   */
  /** Releases in flight in this process: a launch waits for its task's (a restart resets the claims a dead kernel left, start()). */
  const releasing = new Map<string, Promise<void>>();
  function release(id: string): Promise<void> {
    meter?.release(id);   // a run that never started (an abandoned launch) gives its hold back
    let p = releasing.get(id);
    if (!p) { p = releaseOnce(id).finally(() => releasing.delete(id)); releasing.set(id, p); }
    return p;
  }
  async function releaseOnce(id: string) {
    const r = db.prepare("SELECT task, box, state, profile FROM jobs WHERE id = ? AND authority IS NOT NULL AND released IS NULL").get(id) as { task: string; box: string | null; state: string; profile: string | null } | undefined;
    if (!r?.box || db.prepare("UPDATE jobs SET released = -1 WHERE id = ? AND released IS NULL").run(id).changes !== 1) return;
    const { container, workspace, gen, lease } = JSON.parse(r.box) as Box & { workspace?: string; gen?: number };
    const root = workRoot(cfg, String(r.profile ?? ""));
    // A job that never ran (still admitted: its launch failed or was abandoned) made no output; what is there is an earlier job's.
    if (workspace && r.state !== "admitted") await shareOutFiles(id, r.task, workspace);
    const wipe = Boolean(workspace) && cleanup(id);
    try {
      // A lease (a session in the standing box) ends only its own processes: the box, shared by other sessions, never goes.
      const { released, state } = await call("/job/release", { container, gen, ...(lease ? { lease, destroy: false } : { destroy: wipe || r.state === "admitted" }) });
      if (released !== true && state !== "missing") throw new Error(`the computer launcher left ${container} ${String(state)}`);
    } catch (e) {
      db.prepare("UPDATE jobs SET released = NULL WHERE id = ? AND released = -1").run(id);
      throw e;
    }
    // A job admitted next waits for this release before it uses the workspace (launch, above); only a running one is in it.
    if (wipe && existsSync(workspace!) && !db.prepare("SELECT 1 FROM jobs WHERE task = ? AND id != ? AND state = 'running'").get(r.task, id)) {
      insideNoLinks(root, workspace!, "workspace");
      trashAway(workspace!, join(root, ".trash"), log);
      log("job's workspace removed (aidenhq cleanup)", { job: id, workspace });
    }
    db.prepare("UPDATE jobs SET released = ? WHERE id = ?").run(now(), id);
    log("job's computer released", { job: id, container });
  }

  /** Every few minutes and at start: live jobs' leases renewed (an admitted one's too: its box is cloning), ended jobs' boxes released (retried until the launcher agrees). */
  async function tend() {
    try { meter?.sweep(); } catch (e) { log("couldn't settle ended jobs' holds", { err: (e as Error).message }); }
    const rows = db.prepare("SELECT id, task, state, box, renewed FROM jobs WHERE authority IS NOT NULL AND box IS NOT NULL AND released IS NULL").all() as { id: string; task: string; state: string; box: string; renewed: number | null }[];
    for (const r of rows) {
      try {
        if (r.state !== "running" && r.state !== "admitted") await release(r.id);
        else if (now() - (r.renewed ?? 0) >= RENEW_MS) {
          const { container, gen, lease } = JSON.parse(r.box) as Box & { gen?: number };
          await call("/job/renew", { container, issueId: r.task, gen, ...(lease ? { lease } : {}) });
          db.prepare("UPDATE jobs SET renewed = ? WHERE id = ?").run(now(), r.id);
        }
      } catch (e) {
        log("couldn't tend a job's computer", { job: r.id, err: (e as Error).message });
      }
    }
  }

  return {
    launch,
    release,
    ended: (id: string) => {
      try { meter?.sweep(); } catch (e) { log("couldn't settle a job's hold", { job: id, err: (e as Error).message }); }
      void release(id).catch((e: Error) => log("couldn't release a job's computer", { job: id, err: e.message }));
    },
    tend,
    start() {
      // A release this kernel's last run claimed but never finished is tended again.
      db.prepare("UPDATE jobs SET released = NULL WHERE released = -1").run();
      void tend();
      const t = setInterval(() => void tend(), 60_000);
      t.unref();
      return () => clearInterval(t);
    },
  };
}
export type Boxes = ReturnType<typeof createBoxes>;

/** What kind of run a job is, which picks its handbook: a heartbeat routine's, another routine's (the brief, a scan), or a task's (a chat, a delegation, a request). */
export type Run = "task" | "routine" | "heartbeat";
export const runOf = (db: DatabaseSync, job: string): Run => {
  const routine = (db.prepare("SELECT routine FROM jobs WHERE id = ?").get(job) as { routine: string | null } | undefined)?.routine;
  return routine ? (routine.startsWith("heartbeat-") ? "heartbeat" : "routine") : "task";
};

/**
 * The compiled handbook for an agent's kind of run, config/handbooks/<id>.<run>.md: setup writes it and compile writes it too, before an
 * apply restarts the kernel, so a job admitted between the restart and setup finds the current text, not `no-handbook`.
 */
export const handbookFrom = (configDir: string) => (agent: string, run: Run) => {
  if (!/^[\w-]+$/.test(agent)) return undefined;
  try { return readFileSync(join(configDir, "handbooks", `${agent}.${run}.md`), "utf8"); } catch { return undefined; }
};
