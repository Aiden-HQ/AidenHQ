// The kernel owns an admitted job's computer (spec §4.2a): it gets the box from the computer launcher (its job routes, bearer
// launcher_kernel_key), mints the job's only credential (an `ahqj_` job token naming the job, whose authority is its row's,
// frozen at admission), has an engineer job's box clone its task's named repositories itself (`aidenhq clone`), builds the job's engine home (per agent and task: its skills, its compiled handbook, its granted
// connections as Codex config), starts the run (jobs.ts runAdmitted), renews the box's lease while the job lives and releases
// it when the job ends: the launcher parks it for the task's next job (warm: no new box on a follow-up), or destroys it when
// the job asked for its workspace to go (`aidenhq cleanup`, jobtools.ts), which then goes too. The lease is the job's and its
// generation's (the row's box `gen`), so a late release of one job never touches the next one's. A kernel restart changes
// nothing: the renewals and releases are driven from the job rows.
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
import { JobError, insideNoLinks, type Jobs } from "./jobs.ts";
import type { Once } from "./once.ts";
import { outFiles } from "./outfiles.ts";
import { publishTools, TOOLS_DIR } from "./codemode.ts";
import { engineEntry, engineState, planLogin, readEngines, type Box, type CgroupMemorySnapshot, type ProcessMemory, type SamplerRecord, type SandboxConfig } from "./sandbox.ts";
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

/**
 * Every owner/name a task's text names (a GitHub URL or a bare org/repo token), first mention first: the runner's rule. An
 * all-digit name is an issue or board number, not a repository.
 */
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
  /** The task's title and description (the control plane, as the owner). */
  text: (task: string) => Promise<string>;
  /** Whether `module`'s codehost grant lets it clone `repo` (checked here, so a token that names no repository never reaches GitHub). */
  may: (module: string, repo: string) => boolean;
  /** Why a push or PR on these repos is refused for this task (security-prs.ts), told to the job before it builds; undefined when none is. */
  refusal?: (task: string, repos: string[]) => Promise<string | undefined>;
};
const MAX_CLONES = 5;
/** A session's frozen handbook, in the kernel's state root (never the box's engine home: the job writes there, and a link it left
 * would have the next launch copy host-only data into AGENTS.md or overwrite a host file). */
const FROZEN_HANDBOOK = "frozen-handbooks";
/**
 * The handbook a session started with, kept as one file per (engine, agent, task) under the state root the kernel alone writes,
 * outside every engine home. Read before the box can touch it. A link or a directory at the path is refused: the kernel placed a
 * regular file, so anything else is not its copy. `undefined` when there is none (a state root swept, or an upgrade from the older
 * name): the caller starts a fresh session rather than hand a resumed one today's text under it.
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
 * A file written whole at `file`, through a temporary name beside it that cannot be predicted or pre-planted: a random suffix and
 * `wx` (exclusive create, so an existing file or link fails instead of being followed), then a rename that replaces the entry. The
 * home is the job's to write, so a fixed staging name would let a job leave a link for the kernel to write through.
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
/** Branches a handoff names at most, newest first. */
const HANDOFF_BRANCHES = 5;
/** Jobs one Codex session serves on a task before the next starts fresh (its handbook is frozen for the session). */
const MAX_SESSION_JOBS = 20;
/** The in-box `aidenhq`'s exit code when the kernel or the code host can't answer now (a 5xx, or unreachable). */
export const CLONE_UNAVAILABLE = 75;

/** A command in a job's box as the job (its env file: the job token), in /workspace: its exit code and its output. */
export type BoxExec = (box: Box, argv: string[]) => Promise<{ code: number; out: string }>;
export const dockerExec: BoxExec = (box, argv) => new Promise((ok) => {
  execFile("docker", ["exec", "--env-file", box.envFile, "-w", "/workspace", box.container, ...argv], { timeout: 15 * 60_000, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
    const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : CLONE_UNAVAILABLE) : 0;
    ok({ code, out: `${stdout}${stderr}`.trim() });
  });
});

/** A box's `docker inspect` view of how its container ended: what a failed job's message needs to say why it died. `Memory` is the
 * container's *configured* `HostConfig.Memory`, kept for callers that pass no cgroup reading (the fallback the failure text labels as
 * configured, never the enforcing cap); `cgroup`, when a probe read it, is what actually held the box. */
export type BoxState = { OOMKilled: boolean; ExitCode: number | null; Error: string; Status: string; Memory: number; cgroup?: CgroupMemorySnapshot };
/** A box's container state, or undefined where there is no docker to ask (a hosted kube box): the job-end text then stays as it was. */
export type BoxInspect = (box: Box) => Promise<BoxState | undefined>;
const JSON_STATE = "{{json .State}}";
const MEMORY = "{{.HostConfig.Memory}}";
/** `docker inspect` in the box's container: its State (OOMKilled, ExitCode, Error, Status) and HostConfig.Memory, in bytes.
 * A container a release already removed, or an inspect that fails, is no state at all (undefined), never a guess that it died. */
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
 * A box's cgroup memory facts, by their absolute path in the box's (or host's, after exit) cgroupfs: cgroup v2's names first, v1's
 * under the `memory` controller as the fallback. Absolute because `docker exec` runs in /workspace, where `memory.max` would be a
 * workspace file.
 */
const CGROUP = {
  self: ["/proc/self/cgroup"],
  max: ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"],
  peak: ["/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"],
  current: ["/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"],
  events: ["/sys/fs/cgroup/memory.events", "/sys/fs/cgroup/memory/memory.oom_control"],
  // The cgroup's members: v2's `cgroup.procs`, v1's `tasks` (the first readable one names the box's live pids).
  procs: ["/sys/fs/cgroup/cgroup.procs", "/sys/fs/cgroup/memory/cgroup.procs", "/sys/fs/cgroup/tasks", "/sys/fs/cgroup/memory/tasks"],
} as const;
/** cgroup v1 reports "no limit" as a near-`2^63` byte count, not `max`. */
const V1_UNLIMITED = 2 ** 62;
/** One file's bytes from a marked dump (`# <path>` before each file): trimmed, or undefined when absent or empty. */
const cgroupFile = (out: string, path: string): string | undefined => {
  const at = out.indexOf(`# ${path}\n`);
  if (at < 0) return undefined;
  const rest = out.slice(at + path.length + 3);
  const next = rest.search(/^# /m);
  const text = (next < 0 ? rest : rest.slice(0, next)).trim();
  return text === "" ? undefined : text;
};
/** The first of `paths` the dump holds, so a v2 file that is absent or empty falls through to v1's. */
const firstFile = (out: string, paths: readonly string[]) => paths.map((p) => cgroupFile(out, p)).find((v) => v !== undefined);
/**
 * One cgroup memory reading from a marked dump. `path` is `hostPath` when the caller resolved it on the host's cgroupfs (the
 * authoritative one), else the path `/proc/self/cgroup` gives for the *memory* hierarchy: v2's `0::<path>`, v1's
 * `<id>:memory:<path>` under `/sys/fs/cgroup/memory`. A gVisor box's view can list only another controller (`7:pids:/<id>`), which
 * names no memory cgroup: that line is never turned into a path. `undefined` when nothing could be read: never a guess.
 */
export function cgroupReading(dump: string, hostPath?: string): CgroupMemorySnapshot | undefined {
  const cgroup = firstFile(dump, CGROUP.self);
  // `/proc/self/cgroup` holds one line per hierarchy: v2's is `0::<path>`, v1's is `<id>:<controllers>:<path>` (the box's own path).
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
  // `memory.events` (v2) reports `oom_kill` and `oom_group_kill`; v1's `memory.oom_control` a bare `oom_kill`. Either name of the
  // group kill is read, so whichever the host writes is named.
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
 * The dump `cgroupReading` parses: `# <path>` then the file's bytes for every candidate path (v2 and v1), plus the lease's own
 * `pgid` file when asked (the engine's process group as the launcher writes it, `session-stop`'s source). A file that can't be read
 * prints none of its bytes.
 */
const cgroupDump = (leaseDir?: string) => [...Object.values(CGROUP).flat(), ...(leaseDir ? [`${leaseDir}/pgid`] : [])].map((f) => `echo '# ${f}'; cat ${f} 2>/dev/null || true; echo`).join("; ")
  // Then each member's `/proc` files, under their own markers: a pid that went between the list and its read prints nothing (it is
  // named unreadable, never given a size). The pids are validated as numbers, so a malformed list names no path.
  + `; for p in $(cat /sys/fs/cgroup/cgroup.procs /sys/fs/cgroup/tasks 2>/dev/null); do case "$p" in *[!0-9]*|'') continue;; esac; for f in status stat cmdline; do echo "# /proc/$p/$f"; cat "/proc/$p/$f" 2>/dev/null || true; echo; done; done`;

/**
 * One `/proc` field as a process's own files file it: `VmRSS`, `VmHWM` (kB) and `Name` from `status`; the parent and process group
 * from `stat`'s 2nd and 5th fields after the parenthesised name. `undefined` when the file doesn't hold the field: never a 0.
 */
const procStatus = (status: string, key: string): string | undefined => {
  const m = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(status);
  const v = m?.[1]?.trim();
  return v ? v : undefined;
};
const procKB = (status: string, key: string): number | undefined => {
  const v = procStatus(status, key);
  const digits = v === undefined ? undefined : /^(\d+)/.exec(v)?.[1];
  const n = digits === undefined ? NaN : Number(digits);
  return Number.isFinite(n) ? n * 1024 : undefined;
};
/** `/proc/<pid>/stat`'s `ppid` and `pgrp`: fields 4 and 5, after the name's closing paren (a name can hold spaces and parens). */
const procStat = (stat: string): { ppid?: number; pgrp?: number } => {
  const at = stat.lastIndexOf(")");
  if (at < 0) return {};
  const f = stat.slice(at + 2).trim().split(/\s+/);
  const n = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);
  return { ppid: n(f[1]), pgrp: n(f[2]) };
};
/** One process's `/proc` files as a `ProcessMemory`, each value from the file that holds it. */
export function parseProc(pid: number, files: { status?: string; stat?: string; cmdline?: string; current?: string; peak?: string }): ProcessMemory {
  const status = files.status ?? "", stat = files.stat ?? "";
  const nums = (v: string | undefined) => { const n = v === undefined ? NaN : Number(v.trim()); return Number.isFinite(n) ? n : undefined; };
  const comm = procStatus(status, "Name"), rss = procKB(status, "VmRSS"), hwm = procKB(status, "VmHWM");
  // cmdline is NUL-separated: spaces replace the NULs (a trailing one is argv's own end, not an empty argument).
  const cmdline = files.cmdline === undefined ? undefined : files.cmdline.replace(/\0+$/, "").split("\0").join(" ").trim();
  const { ppid, pgrp } = procStat(stat);
  return {
    pid,
    ...(ppid !== undefined ? { ppid } : {}), ...(pgrp !== undefined ? { pgrp } : {}), ...(comm !== undefined ? { comm } : {}),
    ...(rss !== undefined ? { rss } : {}), ...(hwm !== undefined ? { hwm } : {}),
    ...(nums(files.current) !== undefined ? { current: nums(files.current) } : {}), ...(nums(files.peak) !== undefined ? { peak: nums(files.peak) } : {}),
    ...(cmdline ? { cmdline } : {}),
  };
}
/**
 * A cgroup's live processes from a dump of `cgroup.procs` (v2/v1) or `tasks`, then each pid's `/proc/<pid>`: `# <path>` then its
 * bytes, as `cgroupDump` writes it. A pid its `status` can't be read for (gone between the two reads) is named in `unreadable`,
 * never given an invented size. `undefined` when no member list could be read at all: the text then says so.
 */
export function cgroupProcesses(dump: string): { processes: ProcessMemory[]; unreadable?: string[] } | undefined {
  const procs = firstFile(dump, CGROUP.procs);
  if (procs === undefined) return undefined;
  const pids = [...new Set(procs.split("\n").map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number))];
  const processes: ProcessMemory[] = [], unreadable: string[] = [];
  for (const pid of pids) {
    const status = cgroupFile(dump, `/proc/${pid}/status`);
    if (status === undefined) { unreadable.push(`pid ${pid}`); continue; }
    processes.push(parseProc(pid, { status, stat: cgroupFile(dump, `/proc/${pid}/stat`), cmdline: cgroupFile(dump, `/proc/${pid}/cmdline`) }));
  }
  return { processes, ...(unreadable.length ? { unreadable } : {}) };
}
/** A running (warm/standing) box's own memory facts, read *inside* it while it runs, for a caller with no host cgroupfs (a lease's
 * process group, a box whose host path can't be resolved). Its `max` is the box's own limit only, never an ancestor's: `ancestorsUnread`
 * says so unless the caller walks them on the host. A hosted kube box, or one that answers nothing, is `undefined`; a file it can't
 * read is named in `unreadable`, never guessed. */
export const cgroupMemory = async (box: Box, exec: BoxExec = dockerExec, now: () => number = Date.now, pgid = false): Promise<CgroupMemorySnapshot | undefined> => {
  if (box.kube) return undefined;
  const { out } = await exec(box, ["sh", "-c", cgroupDump(pgid && box.boxOut ? box.boxOut : undefined)]).catch(() => ({ out: "" }));
  const reading = out.includes("# ") ? cgroupReading(out, box.path) : undefined;
  if (!reading) return undefined;
  // Only the box's own cgroup was read: an ancestor's tighter limit is unseen, so the cap is not called the effective one.
  const own = { ...reading, ancestorsUnread: true };
  // A lease's own process group: the engine's, as the launcher recorded it (never this probe shell's own).
  const group = pgid && box.boxOut ? cgroupFile(out, `${box.boxOut}/pgid`)?.trim() : undefined;
  // The cgroup's members (the engine and its children), each as its own `/proc` files say: absent when no member list was
  // readable at all, so the text says that rather than an empty list.
  const members = cgroupProcesses(out);
  return {
    ...own, takenAt: now(), ...(group && /^\d+$/.test(group) ? { pgid: group } : {}),
    ...(members
      ? { processes: members.processes, ...(members.unreadable?.length ? { processesUnreadable: members.unreadable } : {}) }
      : {}),
  };
};
/** The sampler's file in a run's out folder, and the stop marker its loop watches: a dot-file, so the out folder's file sharing
 * (outfiles.ts) never attaches it to a task. */
export const SAMPLE_FILE = ".memory-samples.jsonl", SAMPLE_STOP = ".memory-samples.stop";
/** Keep at most this many sample lines: a fixed, small record (the last ones hold the burst before a kill). */
export const SAMPLE_KEEP = 24, SAMPLE_TOP = 10;
/**
 * The per-run sampler, one `sh` loop in the box: every `every` seconds it writes the box's top `top` processes by RSS as one JSON
 * line to `out/SAMPLE_FILE`, atomically (a temp file renamed over it, so a kill leaves a whole line or nothing). Each process's
 * pid, ppid, pgrp, VmRSS and VmHWM, `Name` and full `cmdline` come from `/proc`; when `cgroup.procs` names the box's members it
 * narrows to them, else every pid is read. A line is one sample; only the last `keep` are retained. No `awk`, no `jq`, no bash:
 * builtins and coreutils, so a slim box runs it.
 */
export function samplerScript(dir: string, { every = 5, top = SAMPLE_TOP, keep = SAMPLE_KEEP, once = false, life = 12 * 3600, pgidFile }: { every?: number; top?: number; keep?: number; once?: boolean; life?: number; pgidFile?: string } = {}): string {
  return [
    `out='${dir.replace(/'/g, `'\\''`)}'`,
    `file="$out/${SAMPLE_FILE}"`,
    `stop="$out/${SAMPLE_STOP}"`,
    // A shared box's sampler narrows to the run's own process group (the launcher's pgid file): the box-wide top ten could otherwise
    // be all another session's, hiding this run's hog entirely.
    `mine=''${pgidFile ? `; [ -r '${pgidFile.replace(/'/g, `'\\''`)}' ] && mine=$(cat '${pgidFile.replace(/'/g, `'\\''`)}' 2>/dev/null)` : ""}`,
    // A run's end writes the stop marker; this clock is the backstop for a kernel that died before it could, so no sampler outlives
    // its box's next run (or the box itself).
    `expires=$(( $(date +%s) + ${life} ))`,
    `while [ "$(date +%s)" -lt "$expires" ]; do`,
    `  [ -e "$stop" ] && exit 0`,
    "  tmp=\"$out/.samples.$$.tmp\"",
    "  now=$(date +%s 2>/dev/null)",
    "  total=''",
    "  for f in /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory/memory.usage_in_bytes; do [ -r \"$f\" ] && { total=$(cat \"$f\"); break; }; done",
    "  procs=''",
    "  for f in /sys/fs/cgroup/cgroup.procs /sys/fs/cgroup/tasks; do [ -r \"$f\" ] && { procs=$(cat \"$f\"); break; }; done",
    "  [ -n \"$procs\" ] || procs=$(ls /proc | grep -E '^[0-9]+$')",
    "  : > \"$tmp.list\"",
    "  for p in $procs; do",
    "    s=\"/proc/$p/status\"",
    "    [ -r \"$s\" ] || continue",
    "    comm=''; rss=''; hwm=''",
    "    while read -r key val unit; do case $key in Name:) comm=$val;; VmRSS:) rss=$val;; VmHWM:) hwm=$val;; esac; done < \"$s\"",
    "    [ -n \"$rss\" ] || continue",
    "    stat=$(cat \"/proc/$p/stat\" 2>/dev/null) || continue",
    "    set -- ${stat##*) }",
    "    ppid=$2; pgrp=$3",
    "    [ -n \"$mine\" ] && [ \"$pgrp\" != \"$mine\" ] && continue",
    "    cmd=''",
    "    [ -e \"/proc/$p/cmdline\" ] && cmd=$(tr '\\0' ' ' < \"/proc/$p/cmdline\" 2>/dev/null | tr -c 'A-Za-z0-9 _./:=@%+,-?&' ' ' | cut -c1-2000)",
    "    comm=$(printf '%s' \"$comm\" | tr -c 'A-Za-z0-9 _./:=@%+,-?&' ' ' | cut -c1-64)",
    // JSON escaping: drop quote/backslash (their replacements carry none), then escape what is left. `tr -c` leaves ASCII.
    "    cmd=$(printf '%s' \"$cmd\" | tr '\\\\\"' '.' | sed -e 's/\\\\/\\\\\\\\/g' -e 's/\"/\\\\\"/g')",
    "    comm=$(printf '%s' \"$comm\" | tr '\\\\\"' '.' | sed -e 's/\\\\/\\\\\\\\/g' -e 's/\"/\\\\\"/g')",
    "    printf '%s|%s|%s|%s|%s|%s|%s\\n' \"${rss:-0}\" \"$p\" \"$ppid\" \"$pgrp\" \"$comm\" \"${hwm:-0}\" \"$cmd\" >> \"$tmp.list\"",
    "  done",
    `  sort -nr -k1 "$tmp.list" 2>/dev/null | head -n ${top} > "$tmp.top" || head -n ${top} "$tmp.list" > "$tmp.top"`,
    "  body=''",
    "  while IFS='|' read -r rss p ppid pgrp comm hwm cmd; do",
    "    obj=$(printf '{\"pid\":%s,\"ppid\":%s,\"pgrp\":%s,\"rss\":%s,\"hwm\":%s,\"comm\":\"%s\",\"cmdline\":\"%s\"}' \"$p\" \"$ppid\" \"$pgrp\" \"$((rss*1024))\" \"$((hwm*1024))\" \"$comm\" \"$cmd\")",
    "    body=\"$body${body:+,}$obj\"",
    "  done < \"$tmp.top\"",
    "  if [ -n \"$total\" ]; then json=$(printf '{\"at\":%s,\"total\":%s,\"processes\":[%s]}' \"${now:-0}\" \"$total\" \"$body\"); else json=$(printf '{\"at\":%s,\"processes\":[%s]}' \"${now:-0}\" \"$body\"); fi",
    `  { if [ -f "$file" ]; then tail -n ${keep - 1} "$file"; fi; printf '%s\\n' "$json"; } > "$tmp" 2>/dev/null && mv "$tmp" "$file"`,
    "  rm -f \"$tmp.list\" \"$tmp.top\"",
    // Wait the interval in one-second steps, so a run's end (its stop marker) never waits a whole period for the loop to exit.
    once ? "  exit 0" : `  left=0; while [ "$left" -lt ${every} ] && [ ! -e "$stop" ]; do sleep 1; left=$((left+1)); done`,
    "done",
  ].join("\n");
}
/**
 * Starts the per-run sampler in the box, detached from the run so it survives the engine's own exit (and the OOM kill of what it
 * spawned). `false` when the box has no shell (`boxExec` refuses): the caller says so in the failure text and never fails the job.
 * The loop reads the box's members itself, so it needs no pid. A hosted box has no `docker exec` to start it with: skipped.
 */
export async function startSampler(box: Box, dir: string, exec: BoxExec, opts: { every?: number; top?: number; keep?: number } = {}): Promise<boolean> {
  if (box.kube) return false;
  // A shared (leased) box has the run's process group recorded by the launcher: sample only those processes.
  const pgidFile = box.lease && box.boxOut ? `${box.boxOut}/pgid` : undefined;
  const loop = `sh -c '${samplerScript(dir, { ...opts, ...(pgidFile ? { pgidFile } : {}) }).replace(/'/g, `'\\''`)}' >/dev/null 2>&1`;
  // Its own session where `setsid` exists, so the run's process-group stop never takes the sampler down with it.
  const script = `( if command -v setsid >/dev/null 2>&1; then setsid ${loop} & else ${loop} & fi ) 2>/dev/null; true`;
  // `sh -c` asks the box for a shell at all: a box that refuses this has no shell to sample with.
  const got = await exec(box, ["sh", "-c", script]).catch(() => undefined);
  return got !== undefined && got.code === 0;
}
/**
 * Writes the stop marker in the job's out folder (on the host): the sampler's loop exits at its next tick. The out folder is the
 * job's own, and it may have planted a symlink at the name: the marker is created without following one, so no host file is
 * opened or truncated through it. A path that is already something else is left alone, and the sampler's clock backstops it.
 */
export const stopSampler = (dir: string) => {
  const stop = join(dir, SAMPLE_STOP);
  try {
    const st = lstatSync(stop, { throwIfNoEntry: false });
    if (st && !st.isFile()) return;
  } catch { return; }
  try {
    const fd = openSync(stop, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    closeSync(fd);
  } catch { /* a planted path, or a folder that went: nothing to write, and the clock ends the loop */ }
};
/** The most of a sampler file that is read: the last whole line of a bounded record, never a whole planted file. */
const SAMPLE_READ_BYTES = 64 * 1024;
/** The tail of a regular file, up to `max` bytes, opened without following a symlink or blocking on a FIFO; `undefined` otherwise. */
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
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}
/** The sampler's last sample from the job's out folder: the last whole JSON line, or `undefined` when the file is absent/empty. */
export function readSampler(dir: string): SamplerRecord | undefined {
  const text = readTail(join(dir, SAMPLE_FILE), SAMPLE_READ_BYTES);
  if (text === undefined) return undefined;
  const line = text.split("\n").filter((l) => l.trim().startsWith("{")).pop();
  if (!line) return undefined;
  try {
    const r = JSON.parse(line) as { at?: unknown; total?: unknown; processes?: unknown };
    // A record written inside the box is untrusted: every field the failure text reads is checked, and a wrong type is dropped
    // rather than allowed to throw while a finished run is being finalized.
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const processes = Array.isArray(r.processes) ? r.processes.flatMap((raw): ProcessMemory[] => {
      const p = raw as Record<string, unknown>;
      if (!p || typeof p !== "object" || num(p.pid) === undefined) return [];
      return [{
        pid: num(p.pid)!, ...(num(p.ppid) !== undefined ? { ppid: num(p.ppid)! } : {}), ...(num(p.pgrp) !== undefined ? { pgrp: num(p.pgrp)! } : {}),
        ...(str(p.comm) !== undefined ? { comm: str(p.comm)! } : {}), ...(num(p.rss) !== undefined ? { rss: num(p.rss)! } : {}),
        ...(num(p.hwm) !== undefined ? { hwm: num(p.hwm)! } : {}), ...(num(p.current) !== undefined ? { current: num(p.current)! } : {}),
        ...(num(p.peak) !== undefined ? { peak: num(p.peak)! } : {}), ...(str(p.cmdline) !== undefined ? { cmdline: str(p.cmdline)! } : {}),
      }];
    }).slice(0, SAMPLE_TOP) : [];
    return {
      ...(typeof r.at === "number" ? { at: r.at } : {}), ...(typeof r.total === "number" ? { total: r.total } : {}), processes,
      ...(processes.length ? {} : { unreadable: ["its last sample named no process"] }),
    };
  } catch { return { processes: [], unreadable: ["its last sample line was not whole"] }; }
}

/**
 * `end` narrowed to the window since `start`. `memory.events`' `oom_kill`/`oom_group` are counters, so the run's own are their
 * differences; `memory.peak` is a high-water mark, not a counter (a box that once peaked at 5 GB reads 5 GB again when a later run
 * reaches 4), so it is kept separately as the box's lifetime peak, never presented as this run's. A cgroup that changed path or cap
 * between the two readings (the box restarted) is no window: the lifetime reading stands, with `unreadable` naming it.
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
/** cgroup v2's ancestor of a cgroup directory, stopping at the root (`root/system.slice` -> `root`). */
const parentCgroup = (dir: string, root: string) => {
  const up = dirname(dir);
  return up.length >= root.length && up.startsWith(root) ? up : undefined;
};
/**
 * The effective memory limit at a container's own cgroup and its ancestors, read from the host's cgroupfs: an ancestor more
 * restrictive than the box's own `memory.max` (a parent slice's lower cap) is the limit that actually kills it. `undefined` only
 * when neither this cgroup nor any ancestor has a readable limit. `where` names the cgroup the effective limit came from.
 */
function effectiveLimit(dir: string, root: string): { max: number; where: string } | undefined {
  let best: { max: number; where: string } | undefined;
  for (let at: string | undefined = dir; at; at = parentCgroup(at, root)) {
    const read = (f: string) => { try { return readFileSync(join(at!, f), "utf8").trim(); } catch { return ""; } };
    // v2's `memory.max` first; a v1 host keeps the limit under the memory controller.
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
 * A container's memory facts from the host's cgroupfs, which is authoritative: a gVisor box's in-box view can name no memory
 * cgroup, so this is asked first while the container runs too. At Docker's cgroup directory for the container *id* (the launcher's
 * name is not what Docker's scope is keyed by, so it is resolved first), with the effective limit walked through its ancestors. No
 * directory: `undefined`.
 */
export async function hostCgroupMemory(container: string, root = "/sys/fs/cgroup", now: () => number = Date.now, idOf: (name: string) => Promise<string | undefined> = dockerId, proc: (f: string) => string = (f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } }): Promise<CgroupMemorySnapshot | undefined> {
  if (!/^[\w.-]{1,100}$/.test(container)) return undefined;
  const id = await idOf(container).catch(() => undefined);
  const names = id && id !== container ? [id, container] : [container];
  for (const name of names) for (const p of dockerCgroupDirs(root, name)) {
    if (!existsSync(p)) continue;
    const read = (f: string) => { try { return readFileSync(join(p, f), "utf8"); } catch { return ""; } };
    // The same v2-then-v1 names, at the container's own directory (v1's files under its `memory` controller), each under its marker.
    const at = (f: string) => f.replace(/^\/sys\/fs\/cgroup\//, "");
    const dump = [...CGROUP.max, ...CGROUP.peak, ...CGROUP.current, ...CGROUP.events, ...CGROUP.procs]
      .map((f) => `# ${f}\n${read(at(f))}\n`).join("\n");
    // v1 keeps its files under `memory/`: read them under v1's own markers, so a v1 box that exited is read too.
    const v1 = [...CGROUP.max, ...CGROUP.peak, ...CGROUP.current, ...CGROUP.events, ...CGROUP.procs]
      .filter((f) => !at(f).startsWith("memory/")).map((f) => `# ${f.replace(/\/sys\/fs\/cgroup\//, "/sys/fs/cgroup/memory/")}\n${read(`memory/${at(f)}`)}\n`).join("\n");
    const reading = cgroupReading(`${dump}\n${v1}`, p);
    if (!reading) continue;
    // Each still-live pid's own files, beside the list: `/proc/<pid>/status` (VmRSS, VmHWM, the name), `stat` (ppid, pgrp) and
    // `cmdline`, plus this cgroup's per-pid counters where the kernel exposes them. A pid gone between the two reads is named.
    const listed = [dump, v1].map((d) => firstFile(d, CGROUP.procs)).find((v) => v !== undefined) ?? "";
    const procs = new Set(listed.split("\n").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)));
    const pidFiles = [...procs].map((pid) => {
      const file = (f: string) => `# /proc/${pid}/${f}\n${proc(`/proc/${pid}/${f}`)}\n`;
      const counters = (f: string) => `# /sys/fs/cgroup/${pid}/${f}\n${read(`${pid}/${f}`)}\n`;
      return [file("status"), file("stat"), file("cmdline"), counters("memory.current"), counters("memory.peak")].join("\n");
    }).join("\n");
    const members = cgroupProcesses(`${dump}\n${v1}\n${pidFiles}`);
    // The box's own `memory.max` is not the effective limit when an ancestor is tighter: say the limit that would kill it.
    const effective = effectiveLimit(p, root);
    const limit = effective ? { max: effective.max, ...(effective.where !== p ? { maxAt: effective.where } : {}) } : {};
    const unreadable = (reading.unreadable ?? []).filter((u) => u !== "memory.max");
    const rest = { ...reading };
    delete (rest as { unreadable?: string[] }).unreadable;
    return {
      ...rest, ...limit, ...(unreadable.length ? { unreadable } : {}), takenAt: now(),
      ...(members
        ? { processes: members.processes, ...(members.unreadable?.length ? { processesUnreadable: members.unreadable } : {}) }
        : {}),
    };
  }
  return undefined;
}
/**
 * A box's cgroup memory facts while it runs: the host's cgroupfs first (the enforcing view, and the only one whose ancestors can be
 * read for the effective limit), the in-box `docker exec` read as the fallback where the host has no directory for the box. Both a
 * run's start and its end use this, so the two readings share a path and `runWindow` can difference them. A kube box: `undefined`.
 */
export async function boxCgroupMemory(box: Box, exec?: BoxExec, pgid = false): Promise<CgroupMemorySnapshot | undefined> {
  if (box.kube) return undefined;
  return (await hostCgroupMemory(box.container).catch(() => undefined)) ?? await cgroupMemory(box, exec, Date.now, pgid).catch(() => undefined);
}

/** A container name's Docker id (`docker inspect -f '{{.Id}}'`), for the cgroupfs directory its id names. */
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
  /** The box's MCP client as generated wrappers import it (codemode.ts CLIENT_IN_BOX; a test's host path). */
  toolsClient?: string;
  db: DatabaseSync; attachments: Attachments; once: Once; cfg: SandboxConfig; jobs: Pick<Jobs, "runAdmitted">; call: Call; secret: (name: string) => string; whoami: Whoami;
  /** Who the agent's commits are authored as: its name and its own address (never the owner's). */
  identity: (agent: string) => Promise<{ name: string; email: string; agent?: string }>;
  /** An engineer job's workspace: the repositories its task names, cloned by its box before the run starts. */
  clones: Clones;
  /** How a command runs in a job's box (docker exec; a test's fake). */
  boxExec?: BoxExec;
  /** Whether a job asked for its workspace to go when it ends (jobtools.ts). */
  cleanup: (job: string) => boolean;
  /** The task's landed PR publishes (each code host's `pr` writes in state done), newest landed first (main.ts: the records). */
  published: (task: string) => Published[];
  /** config/computers.json `connections`: each connection's tool timeout, for the box's Codex config. */
  connections: () => Record<string, { tool_timeout_sec?: number }>;
  /** The MCP servers the agent's compiled config declares (config/paperclip.yaml, by its Paperclip id): undefined skips the check. */
  declaredServers?: (agentId: string) => string[] | undefined;
  /** The agent's compiled handbook (setup writes config/handbooks/<agent id>.md), or undefined. */
  handbook: (agent: string, run: Run) => string | undefined;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  /** The kernel is draining (main.ts): a launch that got its box gives it back instead of starting the run. */
  stopping?: () => boolean;
  /** The state root can't be made (a removed or foreign-owned directory): the owner hears it once per episode, not per job. */
  stateNeed?: (e: Error, episode: string) => void;
}) {

  /**
   * admission.ts `launch`. A job on an engine that calls its vendor itself (no `gateway: true`) waits while METERED_JOBS_MAX others
   * run (a 503: the next tick), then holds its spend; a launch that never starts its run gives the hold back.
   */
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

  /** The job's token, its engine home and workspace, its box, then the run. */
  async function launchRun(job: Admitted, metered: boolean) {
    const { authority: a } = job;
    const session = a.profile === "session";
    const root = workRoot(cfg, a.profile);
    const workspace = join(root, job.identifier);
    const state = engineState(cfg, a.engine, `${job.agent}/${job.task}`, a.skills, stateNeed);
    if (!state) throw new JobError(400, "no-engine-home", `the ${a.engine} engine keeps no state folder, so the job can't have its own home`);
    // The session to resume, or none. A session's handbook is frozen: the text its first job placed is kept in kernel-only storage
    // under the state root (the engine's reset clears AGENTS.md every launch), read there and placed again, byte for byte, for each
    // resumed job, because Codex appends a changed instructions file to the session's history again, whole. The job never writes the
    // frozen copy: it lives outside the box's home and the kernel owns it, so a link the job leaves can't reach the host. Memory,
    // rules and deploys take effect at the next session, which MAX_SESSION_JOBS bounds.
    const stateRoot = normalize(cfg.stateDir);
    const frozenName = `${a.engine}/${job.agent}/${job.task}`.replace(/[^\w.-]/g, "_");
    let resumed = job.fresh ? undefined : lastSession(job.agent, job.task, a.engine, (db.prepare("SELECT session_key FROM jobs WHERE id = ?").get(job.id) as { session_key: string | null } | undefined)?.session_key ?? null);
    // An Engineer's session ends at a landed publish: the round after it (review findings, a red check, a comment on its PR)
    // starts a fresh session, so each round has the whole context window. Before a publish it resumes as ever.
    const pubs = a.profile === "engineer" ? published(job.task) : [];
    if (resumed && pubs.some((p) => Date.parse(p.landed) >= sessionStart(job.agent, job.task, a.engine, resumed!))) resumed = undefined;
    let book = resumed ? readFrozen(stateRoot, frozenName) : undefined;
    // The text is gone (a swept state root, a host upgraded from the older frozen file beside the home): the session is not
    // resumed onto today's handbook, it starts fresh with it, as a task's 20th job does.
    if (resumed && book === undefined) resumed = undefined;
    // Frozen only as the run starts (below): a launch refused before then (no free computer, a clone) leaves no copy a retry would
    // resume the old session onto.
    const freeze = book === undefined;
    if (book === undefined) {
      // The agent's compiled handbook for this kind of run is the engine's instructions file (what Paperclip delivered to crew runs).
      book = handbook(job.agent, runOf(db, job.id));
      if (!book) throw new JobError(500, "no-handbook", `agent ${job.agent} has no compiled handbook (config/handbooks; apply writes it)`);
    }
    // Placed by a rename, not written in place: the home is the job's to write, and a link it left at AGENTS.md would have the
    // write land on the link's target on the host. A rename replaces the directory entry itself.
    writeWhole(join(state, "AGENTS.md"), book);
    const token = mintToken(secret("gateway_job_secret"), { kind: "job", job: job.id, agentId: job.agent, issueId: job.task, ttlMs: session ? SESSION_TOKEN_TTL_MS : (cfg.timeout_minutes + 60) * 60_000 }, now());
    // The box's connections: exactly what this job's token resolves to (its frozen authority), never the grants table.
    const tools = (await whoami(token)).tools;
    // The job's connections, resolved once: the one list every engine's config, and the preflight, read.
    const servers = jobServers(tools, connections(), cfg.boxGatewayUrl);
    // A declared server the frozen authority or the connections don't list would start the run silently without it: refuse
    // instead, before the launcher is called. A check job's authority deliberately has no tools, so it is exempt; a recipe run
    // (scope) is held to the connections of its own frozen tools, not its agent's whole grant.
    const missing = a.profile === "check" ? [] : unemittedServers(a.scope ? Object.keys(a.tools) : [...new Set(declaredServers?.(job.agent) ?? [])], servers);
    if (missing.length) throw new JobError(500, "mcp-server-missing", `declares MCP server(s) ${missing.join(", ")} but this job's frozen authority has no tools for them; refusing to start a run without them`);
    // A code-mode engine (`tools: code`) gets its connections as files in its engine home instead: no MCP config of either kind.
    const code = engineEntry(cfg, a.engine).tools === "code";
    if (code && !kernelUrl) throw new JobError(500, "codemode-unavailable", `the ${a.engine} engine reaches its tools as code, and this kernel has no backplane address to list them from`);
    const mcp = code ? "" : mcpBlock(servers);
    // The task's last job lets its box go first (the launcher keeps one per task and parks it between jobs); while it is still
    // leased, the job waits a tick.
    // A release already in flight (the last job's end) is waited for too, so its cleanup runs before this job touches the workspace.
    for (const r of db.prepare("SELECT id FROM jobs WHERE task = ? AND authority IS NOT NULL AND box IS NOT NULL AND (released IS NULL OR released = -1) AND state NOT IN ('admitted', 'running')").all(job.task) as { id: string }[]) await (releasing.get(r.id) ?? release(r.id)).catch(unavailable);
    // After that release: a cleanup it does removes the last job's workspace, never this one's.
    mkdirSync(workspace, { recursive: true });
    insideNoLinks(root, workspace, "workspace");
    // 409: the task's box is still going (the computers are full for it); a 5xx, a timeout or no answer: the launcher can't now.
    // `shellTools`: the image's shell tools (its `aidenhq.tools` label, services/computer/lib.ts builtImage), for the prompt only.
    const { shellTools, ...box } = (await call("/job", { job: job.id, agentId: job.agent, issueId: job.task, identifier: job.identifier, workspace, engine: a.engine, state, image: a.image, token, mcp, roles: a.roles, identity: await identity(job.agent), ...(session ? { standing: true } : {}),
      // The product's engine that calls its vendor itself (engine-claude) does so on the plan login the claude box holds: its
      // folder, mounted into this box read-write at /claude-login (Claude Code rewrites the login on a token refresh). Write access
      // to the owner's login from an agent's box is an accepted risk (owner decision 5): own agents are trusted, the box is the
      // boundary. Another module's metered engine runs without it (planLogin; the launcher refuses it too).
      ...(metered && planLogin(readEngines(cfg)[a.engine]) ? { claudeLogin: true } : {}) }).catch((e: Error & { status?: number }) => {
      if (e.status === 409) throw Object.assign(e, { status: 503 });
      if (e.status === undefined || e.status >= 500) unavailable(e);
      throw e;
    })) as unknown as Box & { shellTools?: unknown };
    // A code-mode engine's tool folder and index, as the box sees its engine home (only a standing box's lease names it).
    const toolsAt = code && box.stateIn ? { dir: `${box.stateIn}/${TOOLS_DIR}`, index: `${box.stateIn}/${TOOLS_DIR}/README.md` } : undefined;
    const spec = { ...box, workspace, servers: code ? [] : servers, ...(toolsAt ? { tools: toolsAt } : {}) };
    // The row's box names its workspace too, for a cleanup at release, and the job's connections, for a run started again.
    db.prepare("UPDATE jobs SET box = ?, renewed = ? WHERE id = ?").run(JSON.stringify(spec), now(), job.id);
    // A kernel draining for its successor starts nothing it wouldn't follow: the box goes back and the wake to its dispatcher.
    if (stopping()) {
      await release(job.id).catch(() => {});
      throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
    }
    try {
      // The job's tool files, listed now through the kernel's own proxy with this job's token (the same filter the box hits),
      // after the task's last lease went: a generator error fails the launch loudly, never a session half-equipped.
      if (code && !box.stateIn) throw new JobError(500, "codemode-unavailable", `the ${a.engine} engine reaches its tools as code, and its box names no engine home`);
      if (code) await publishTools({ kernelUrl: kernelUrl!, token, servers, stateRoot: normalize(cfg.stateDir), home: state, inBox: box.stateIn!, ...(toolsClient ? { client: toolsClient } : {}), log: (msg, f) => log(msg, { job: job.id, ...f }) })
        .catch((e: Error) => { throw new JobError(500, "codemode-failed", `the job's tool files couldn't be generated (${String(e.message).slice(0, 300)})`); });
      // A kernel that began draining while the tools were listed (its backplane closing) starts no session on that listing.
      if (code && stopping()) throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
      const notes = a.profile === "engineer" ? await cloneNamed(job, box) : [];
      // Nor on a clone it finished after its drain began: the successor's adopt has already run, so no kernel would follow the run.
      if (stopping()) throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
      const session = resumed;
      // Every prompt, resumed or full, leads with the box's shell tools (a check job's box has none it may use: no list), then any notes.
      const lead = [...(typeof shellTools === "string" && shellTools && a.profile !== "check" ? [`(Shell tools in your computer: ${shellTools})`] : []), ...(notes.length ? [`(Kernel note: ${notes.join(" ")})`] : [])];
      const withNotes = (text: string) => (lead.length ? `${lead.join("\n\n")}\n\n${text}` : text);
      // Any fresh Engineer session on a task with a landed publish (after one, the 20th turn, a reset, a stale resume's retry,
      // which runs the full prompt) leads with the handoff; a resumed one already holds it.
      const full = pubs.length ? `${handoff(job.task, pubs)}\n\n${job.fullPrompt ?? job.prompt}` : job.fullPrompt ?? job.prompt;
      const prompt = withNotes(session ? job.prompt : full);
      // The box's own cgroup facts as the run starts, before the engine executes: a shared box's counters are lifetime cumulative,
      // and its end reading (jobs.ts) diffs against this one so this run reports its own window, not the box's whole life. Taken
      // before the frozen write below, so no async step separates that write from the start a stop could cancel.
      const memAtStart = await boxCgroupMemory(spec as Box, boxExec);
      // A kernel that began draining while the probe awaited (its successor's adopt has run) starts nothing it wouldn't follow.
      if (stopping()) throw new JobError(503, "draining", "the kernel is restarting; the job starts on the next one");
      // Frozen only by a launch about to start its run (still admitted: not one stopped on the way; nothing awaits from here to the
      // start), so a refused or stopped launch never overwrites the previous session's copy. A write that fails fails the launch.
      if (freeze && (db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id) as { state?: string } | undefined)?.state === "admitted") writeFrozen(stateRoot, frozenName, book);
      jobs.runAdmitted(job.id, { box: spec as Box, worktree: workspace, prompt, session, fullPrompt: withNotes(full), label: job.identifier, ...(memAtStart ? { memAtStart } : {}) });
    } catch (e) {
      await release(job.id).catch(() => {});
      throw e;
    }
  }

  /**
   * An engineer job's repositories: each one its task names that its dispatcher may clone, cloned by its box itself from the
   * code host's bundle (`aidenhq clone <org/name>` in the box, as the job) into /workspace/<name> on its default branch, before
   * the run starts; one already there (`--keep`: <name> or <org>--<name>, its origin this repo) is kept as it is; one
   * whose origin is another repo, or none, is refused. Host git and host fs writes never run in the
   * workspace. A refusal is told to the job (its notes); a kernel or code host that can't answer now makes the launch a 503, so
   * admission tries again.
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
   * The session to resume: the one of this agent's last finished job on this task with this engine, when that job's engine ran
   * (it wrote events). A resume that died at start (no events: its session isn't in the engine home) starts the next job
   * fresh, so one lost session never fails every later job; a job the kernel didn't admit (before the engine home was per agent
   * and task) is never resumed. A row that recorded no session and read no engine events never ran (an MCP preflight
   * refusal, no engine home, no handbook, a clone that couldn't finish, a box whose exec never started the engine), so it is
   * not the session's newest word: skip it. A row that did resume but died before any event keeps its session and still
   * starts the next job fresh, as before.
   */
  const lastSession = (agent: string, task: string, engine: string, key: string | null) => {
    const r = db.prepare("SELECT session, offset, session_key FROM jobs WHERE agent = ? AND task = ? AND engine = ? AND authority IS NOT NULL AND NOT (offset = 0 AND session IS NULL) AND state NOT IN ('admitted', 'running') ORDER BY at DESC LIMIT 1").get(agent, task, engine) as { session: string | null; offset: number; session_key: string | null } | undefined;
    if (!r || r.offset <= 0 || !r.session) return undefined;
    // Another provider's or account's conversation (sessionKey) is never resumed: the same provider signed in again as someone else
    // starts fresh. A row from before keys were kept was OpenRouter's, which a switch clears.
    if (key && r.session_key && r.session_key !== key) return undefined;
    // A long-lived task (the owner's chat) starts a new session after MAX_SESSION_JOBS turns: the task and its comments stay, the
    // fresh session reads them through the job's full prompt and gets the current handbook and memory.
    const turns = (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE agent = ? AND task = ? AND engine = ? AND session = ?").get(agent, task, engine, r.session) as { n: number }).n;
    return turns >= MAX_SESSION_JOBS ? undefined : r.session;
  };

  /** When a session began: its first job on the task (ms). */
  const sessionStart = (agent: string, task: string, engine: string, session: string) =>
    (db.prepare("SELECT MIN(at) AS at FROM jobs WHERE agent = ? AND task = ? AND engine = ? AND session = ?").get(agent, task, engine, session) as { at: number }).at;

  /**
   * The handoff a fresh session after a publish starts from, all of it facts the kernel holds: each published branch's newest
   * landed publish (the sha pushed, and the code host's outcome, which names the PR and, on GitHub, the head it landed at),
   * and the reply the publishing job wrote (the publish skill ends it with the decisions made and why). Review findings,
   * checks and comments since reach the job as its wake's notices and the task's thread, which follow.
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
    // The newest publish's job: the agent's job on the task running when it was filed (one job runs on a task at a time).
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

  /**
   * What an engineer job made in <workspace>/.aidenhq/out/ is attached to its task, once per job (the once-key), before its
   * workspace can go. A failure is logged and never holds the box.
   */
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
   * The job's lease on its box ends, once: a release claims the row first (released = -1), so two at once (the job's end and
   * tend) never both run; a failed launcher call gives the claim back for the next tend. The launcher parks the box for the
   * task's next job, or destroys it: a job that never ran (still admitted: a failed or abandoned launch, its box suspect), or
   * one that asked for its workspace to go (`aidenhq cleanup`), whose workspace then goes too, unless a later job on the task
   * is already admitted or running in it.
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
      // A 2xx that isn't a release (Docker didn't remove the box) is none: the claim goes back for the next tend.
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

  /**
   * Every few minutes and at start: live jobs' leases renewed (an admitted one's too: its box is cloning before the run),
   * ended jobs' boxes released (retried until the launcher agrees).
   */
  async function tend() {
    // Holds of jobs that ended while no kernel (or no gateway) could settle them.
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
    /** admission.ts recover: an abandoned launch's box goes (a launcher that can't answer throws). */
    release,
    /** jobs.ts onEnd: the job is over, its box goes (its hold settled at its end, jobs.ts beforeEnd; a lost one's here). */
    ended: (id: string) => {
      try { meter?.sweep(); } catch (e) { log("couldn't settle a job's hold", { job: id, err: (e as Error).message }); }
      void release(id).catch((e: Error) => log("couldn't release a job's computer", { job: id, err: e.message }));
    },
    tend,
    /** Tends now (adopted jobs keep their leases) and every minute after. */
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
 * The compiled handbook for an agent's kind of run, config/handbooks/<id>.<run>.md: setup writes it, and compile writes it too,
 * under each agent's id from the running grants table, before an apply restarts the kernel (scripts/handbook.ts
 * publishHandbooks). So a job admitted in the window between the restart and setup finds the current text, not a `no-handbook`.
 */
export const handbookFrom = (configDir: string) => (agent: string, run: Run) => {
  if (!/^[\w-]+$/.test(agent)) return undefined;
  try { return readFileSync(join(configDir, "handbooks", `${agent}.${run}.md`), "utf8"); } catch { return undefined; }
};
