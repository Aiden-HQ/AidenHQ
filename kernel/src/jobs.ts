// Jobs (K7, spec §3.3.1, §5.11): an admitted job (admission.ts, POST /v1/jobs {wake}) runs its engine in the box the kernel got
// for it (boxes.ts, sandbox.ts buildJob: `docker exec` in the agent's computer), with the engine and authority frozen on its row.
// Each run is a detached process group
// under a small `sh` that records its exit status, writing straight to its log: nothing ties it to the kernel, so a kernel
// restart (KillMode=process) leaves it running and the next kernel adopts it from kernel.db (its pid and events offset). The
// watcher follows events.jsonl (untrusted: regular files only, no links, capped lines), the exit file, the deadline and a
// cancel: woken by file events (its job folder, the logs folder) with a slow poll behind them for a missed event and a run
// that died without its shell. Judging a run's progress (no work for too long) is its dispatcher's: it stops the run (dispatch progress.ts).
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, watch as fsWatch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appendLine, lines, readFrom } from "../sdk/src/engine-io.ts";
import { silentReply, stripSentinels } from "../sdk/src/model-text.ts";
import { inTx, iso, strictFact } from "./factlog.ts";
import { REFUSALS_DDL, busyError, refusalColumns, refusalOf, type Refusal } from "./refusals.ts";
import type { Facts } from "./facts.ts";
import { quietRun } from "./quiet.ts";
import { SESSION, buildJob, ensureStateDirs, observes, readEngines, type Box, type CgroupMemorySnapshot, type Engine, type ProcessMemory, type SandboxConfig } from "./sandbox.ts";
import type { BoxExec, BoxInspect, BoxState } from "./boxes.ts";
import { SAMPLE_TOP, cgroupMemory, dockerExec, hostCgroupMemory, readSampler, runWindow, startSampler, stopSampler } from "./boxes.ts";

/** A final message's sentinels are stripped by the shared model-text policy (sdk/src/model-text.ts), beside the reply body's. */
export { stripSentinels };

/** What the control plane says about a task. */
export interface ControlPlane {
  task(id: string): Promise<{ id: string; identifier?: string; assigneeAgentId?: string | null; status?: string } | undefined>;
}
/** `stepCount` and `expired`: a finished job's progress after retention (retention.ts) keeps the last words and how many steps there were. */
/** `replies`: a session's finished turns not yet dropped (the last REPLIES_KEPT), each posted on the task by its dispatcher once. */
type Progress = { replies?: { id: string; text: string; start?: number; reads?: string[] }[];
  /** The last turn's routing (its start, the owner's comments it read) from the final that ended it: the ended job's reply is relayed
   * where that turn's words came from. */
  finalTurn?: { start?: number; reads?: string[] }; said?: string; saidAt?: string; plan?: unknown[]; steps?: unknown[]; stepCount?: number; expired?: boolean;
  /** A long-lived session engine's own turn boundary (`turn` events), kept across a restart: an idle session adopted by the next kernel reads as idle. */
  turn?: boolean;
  /** Turns asked for (the run's prompt, comments since) that no result has answered yet, kept across a restart (meter.ts holds for them). */
  owed?: number;
  /** A queued turn's hold a transient spend refusal delayed: kept across a restart, so an adopted session retries it (meter.ts due). */
  holdDue?: boolean;
  /** How long after the run started its first engine event arrived (ms): a hosted pod's start, files in and clones included. */
  first_output_ms?: number };
export interface JobView {
  id: string; module: string; agent: string; task: string; state: string; pid: number; log: string; dir: string; at: number;
  jobcaps: string[]; observing: boolean; live_input: boolean; exit: number | null; final: string; session: string | null; /** Its profile, frozen at admission (null: a row from before admission kept one). */ profile: string | null;
  timedOut: boolean; cancelled: boolean; /** The account that stopped it (the board's Stop), when the owner did. */ stoppedBy: string | null; /** This job's own `task_finish` closed its task `done` (cp.ts), so its dispatcher lets the run end by itself. */ selfFinished: boolean; usage: { input: number; cached: number; output: number } | null;
  progress: Progress; version: number;
  /** When the run ended (ms), and whether its dispatcher acknowledged the end (outcome posted, whoever asked told). */
  ended: number | null; acked: boolean;
  /** Why the run's last write was refused at plan time, when nothing later went through, and its rule's stable code when it has one. */
  refused?: string;
  refusedCode?: string;
  /**
   * The kind the caller asked for, and the module whose kind it is. Both are the kernel's own, from its routing: the code is the
   * executor's, and the module alone is too broad (another of its kinds could return the same code), so a dispatcher binds a
   * terminal rule to all of them together.
   */
  refusedKind?: string;
  refusedSource?: string;
}

/** A job view's refusal fields: the words, and (when the plan gave one) its rule's code beside the kind asked for and its module. */
const refusedFields = (r: Refusal | undefined): Pick<JobView, "refused" | "refusedCode" | "refusedKind" | "refusedSource"> =>
  r ? { refused: r.why, ...(r.code ? { refusedCode: r.code } : {}), ...(r.kind ? { refusedKind: r.kind } : {}), ...(r.source ? { refusedSource: r.source } : {}) } : {};

export class JobError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) { super(message); this.name = "JobError"; this.status = status; this.code = code; }
}

// Nothing of the kernel's own environment reaches a box: the docker client gets BOX_ENV only.
const BOX_ENV = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"];
const ID = /^[\w.-]{1,100}$/;
const TURN = /^[\w-]{1,100}$/;
const REPLY_MAX = 20_000, REPLIES_KEPT = 10;

// The run (its `docker exec` client) under a `sh` of builtins only that records its exit status and outlives a stop's SIGTERM
// to record it. Stopping the client stops nothing in the box: the dispatcher releases the box (the launcher restarts or destroys
// it, which ends every process in it).
const WRAP = 'trap : TERM INT HUP; "$@"; echo "$?" > "$0"';
/** The slow poll behind the file events: a missed event, and a run that died without writing its status (silent death). */
const POLL_MS = 2_000;
/** File events are coalesced: at most one read of a busy run's events per this long (the old fixed poll's rate). */
const NUDGE_MS = 250;
// Setup's retry on a lock another opener holds, while it makes the same schema (below): about five seconds in all.
const SETUP_TRIES = 200;
const SETUP_RETRY_MS = 25;
/** A detached run's recorded exit status ("" while it runs, or when it died without its shell). */
export const exitStatus = (file: string) => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };
/**
 * `argv` as a detached run that outlives the kernel (a restart's next kernel follows it again: jobs' adopt, a check's follow):
 * its own process group under WRAP, output appended to `logPath`, its exit status written to `${logPath}.exit`, and only
 * BOX_ENV of the kernel's environment. Its pid.
 */
export function spawnDetached(argv: string[], logPath: string): number {
  const env = Object.fromEntries(BOX_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!]));
  const out = openSync(logPath, "a");
  const child = spawn("/bin/sh", ["-c", WRAP, `${logPath}.exit`, ...argv], { cwd: "/", env, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  child.on("error", (e: NodeJS.ErrnoException) => { try { writeFileSync(`${logPath}.exit`, "1\n"); appendFileSync(logPath, `# couldn't start /bin/sh: ${e.code ?? e.message}\n`); } catch {} });
  child.unref();
  return child.pid ?? 0;
}
/**
 * A failed run's cause as its log tells it: the first line that is neither the kernel's header (`# ...`) nor the engine's JSON
 * output, i.e. what the engine wrote to stderr (e.g. Codex's "Error: thread/resume failed: ..."), its secret shapes blanked: it
 * reaches the ledger, the Steward and the task. Read from the log's head only.
 */
/** The run's last message beside its log. The logs folder can be gone (deleted by hand): it is made again, and a write that
 * still fails is logged, never thrown, so a job's end can't take the kernel down (generation 399). */
export function writeLastMessage(logPath: string, text: string, log: (msg: string, fields?: Record<string, unknown>) => void) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(`${logPath}.last.md`, text);
  } catch (e) {
    log("couldn't write the job's last message", { log: logPath, err: (e as Error).message });
  }
}
/** A log line that says something went wrong (an engine's startup banner, such as "listening on …", is not one). */
const WARNING = /^(\[[^\]]*\]\s*)?W:/;
const ERRORISH = /error|fail|fatal|exception|panic|cannot|can't|unable|denied|refused|invalid|not set|not found|enoent|timed out/i;
export function firstError(logPath: string): string {
  const HEAD = 256 * 1024;
  let head = "", more = false;
  try {
    head = readFrom(logPath, 0, HEAD).toString("utf8");
    more = statSync(logPath).size > HEAD;
  } catch { return ""; }
  // A long log's head ends mid-line; that fragment only continues past the window, so it isn't a whole line of its own.
  if (more) {
    const cut = head.lastIndexOf("\n");
    head = cut < 0 ? "" : head.slice(0, cut);
  }
  // The head first (an engine that fails to start says so there); a long run's own final diagnostic is at the end.
  const line = [head, logTail(logPath)].flatMap((t) => diagnostics(t)).find((l) => !WARNING.test(l) && ERRORISH.test(l));
  return line ? clip(redact(line), 300) : "";
}
/**
 * The Docker client lost its daemon mid-run (dockerd restarted or went away): the run's exec is gone, not its work, so the run is
 * `lost` and dispatch resumes it in its session. The Docker client's own lines, from their start: the engine's stdout is JSON, and
 * its stderr would have to open a line with Docker's exact words.
 */
export const DAEMON_LOST = /^(Error response from daemon: No such exec instance|Cannot connect to the Docker daemon at |error during connect: )/;
/** The exec client's own wait failure (`urpc method "containerManager.WaitPID" failed: EOF`): a symptom, never a cause to quote. */
const WAIT_EOF = /containerManager\.WaitPID|waiting on PID/i;
/** A memory size as the owner reads it: whole gigabytes where it is one (6 GB, 12 GB), else one decimal (0.5 GB). */
const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes % 1024 ** 3 === 0 ? 0 : 1)} GB`;
/** The window a reading covers, as the failure text says it: the job's own run since it began, or the container's whole lifetime. */
const windowOf = (c: CgroupMemorySnapshot) => c.window === "run"
  ? `in this run${c.since ? ` (since ${new Date(c.since).toISOString().replace(/\.000Z$/, "Z")})` : ""}`
  : "cumulatively since the container started";
/**
 * The box's own memory facts, as the failure text says them: `the sandbox's cgroup <path> (memory.max N) recorded oom_kill N in this
 * run (peak N)`. A file the box couldn't read is named, never filled from configuration. A reading always carries a `path`: a probe
 * that got nothing returns `undefined` instead.
 */
function cgroupText(c: CgroupMemorySnapshot): string {
  // The limit is the *effective* one: an ancestor slice's tighter cap kills the box even when its own `memory.max` is larger. A probe
  // that could only read the box's own files (`ancestorsUnread`) says its cap is the box's own, not the one that enforced the kill.
  const cap = c.max === undefined ? "memory.max unreadable" : c.max === 0 ? "memory.max max (no limit)" : `memory.max ${gigabytes(c.max)}`;
  const at = c.maxAt && c.maxAt !== c.path ? ` (the tighter limit, from ancestor ${c.maxAt})` : c.ancestorsUnread && c.max !== undefined ? " (the box's own limit; its ancestor slices were not read)" : "";
  const counters = [c.oomKill !== undefined ? `oom_kill ${c.oomKill}` : "oom_kill unreadable", c.oomGroup !== undefined ? `oom_group ${c.oomGroup}` : "oom_group unreadable"].join(", ");
  // A run window's `peak` is unknown (a high-water mark can't be differenced); the box's lifetime peak is said as such.
  const peak = c.peak !== undefined ? `, peak ${gigabytes(c.peak)}` : c.peakSinceStart !== undefined ? `, peak ${gigabytes(c.peakSinceStart)} cumulatively since the container started` : "";
  const shared = c.shared ? `; this is a shared box, so the peak and counters are every session in it${c.pgid ? `, and this run was process group ${c.pgid}` : ""}` : "";
  return `the sandbox's cgroup ${c.path} (${cap}${at}) recorded ${counters} ${windowOf(c)}${peak}${shared}${processAttribution(c)}`;
}
/** A process as the failure text names it: pid, command name, the size that holds (a sampler's RSS, else VmHWM, else VmRSS) and
 * the length-capped, redacted command line. A pid whose size couldn't be read says that; nothing is invented. */
function processName(p: ProcessMemory, sampled = false): string {
  const comm = p.comm ? ` (${p.comm})` : "";
  const bytes = sampled ? (p.rss ?? p.hwm) : (p.hwm ?? p.rss);
  const size = bytes === undefined ? "size unreadable" : `RSS ${gigabytes(bytes)}${sampled ? "" : " peak"}`;
  const cmd = p.cmdline ? `, ${clip(redact(p.cmdline), 240)}` : "";
  return `pid ${p.pid}${comm}, ${size}${cmd}`;
}
/**
 * The processes a failed run names: the top one from the per-run sampler (the only record of one that OOM-killed itself and is
 * gone), else the cgroup's still-live members. On a shared box only processes in the run's own process group (`pgid`) are named
 * as this run's; others are counted and said to be another session's. When neither record was readable, the text says so plainly.
 */
function processAttribution(c: CgroupMemorySnapshot): string {
  const groups = c.shared && c.pgid ? { mine: (p: ProcessMemory) => String(p.pgrp ?? "") === c.pgid, other: "other session" } : undefined;
  // The sampler's last burst is the best witness (the top process may already be gone); else the end read's live members, ranked by
  // the size this text reports for them (the peak), so the one called largest is the largest listed.
  const sample = c.sampler?.processes ?? [];
  const sizeOf = (p: ProcessMemory) => p.hwm ?? p.rss ?? -1;
  const live = [...(c.processes ?? [])].sort((a, b) => sizeOf(b) - sizeOf(a));
  const fromSample = sample.length > 0, probed = Boolean(c.sampler || c.processes !== undefined);
  const list = fromSample ? sample : live, sampled = fromSample;
  const [leader, ...rest] = list;
  const source = fromSample ? "the run's last sample" : "the sandbox's cgroup at its end";
  if (!list.length) {
    // A snapshot from before the sampler and the cgroup's member list existed (neither `sampler` nor `processes`) carries no process
    // evidence either way: it says nothing rather than claiming a record that was never kept.
    if (!probed) return "";
    const per = c.processesUnreadable?.length ? c.processesUnreadable : [];
    const why = [
      ...(c.sampler?.unreadable ?? []),
      ...(!c.sampler ? ["the run's sampler kept no sample"] : []),
      ...(per.includes("cgroup.procs") ? ["cgroup.procs unreadable"] : []),
      ...(per.length && !per.includes("cgroup.procs") ? [`unreadable per-process files for ${per.join(", ")}`] : []),
    ];
    return `; no process could be named: ${why.length ? why.join("; ") : "the process list was empty"}`;
  }
  const mine = groups ? list.filter(groups.mine) : list;
  const others = list.length - mine.length;
  const count = `${list.length} listed process${list.length === 1 ? "" : "es"}`;
  const also = mine.slice(1, 4).map((p) => processName(p, sampled));
  const more = mine.length > 4 ? `, and ${mine.length - 4} more` : "";
  // A shared box: the run's own process group is named, and only its members are called this run's. With none of its own left, the
  // largest listed process is said to be another session's, never this run's.
  const session = !groups
    ? `; from ${source} (${count}), the largest process was ${processName(mine[0] ?? leader!, sampled)}${also.length ? `; also ${also.join("; ")}${more}` : ""}`
    : mine.length
      ? `; from ${source} (${count}), this run's process group ${c.pgid}: ${processName(mine[0]!, sampled)}${also.length ? `; also ${also.join("; ")}${more}` : ""}${others ? ` (${others} listed process${others === 1 ? " is" : "es are"} another session's, not this run's)` : ""}`
      // A bounded sample keeps only the top processes: none of the run's in it is not proof none existed, so it is not said as one.
      : fromSample
        ? `; from the run's last sample, no process of this run's process group ${c.pgid} was among the top ${SAMPLE_TOP}, so no process of this run could be named; the largest listed process (${processName(leader!, sampled)}) is another session's`
        : `; from ${source}, this run's process group ${c.pgid} had no process left, and the largest listed process (${processName(leader!, sampled)}) belongs to another session`;
  const unread = c.processesUnreadable?.length ? `; unreadable per-process files for ${c.processesUnreadable.join(", ")}` : "";
  return `${session}${unread}`;
}
/**
 * Why a failed run's box went, as its container state and the run's own exit say: an OOM kill with the cgroup and counter that
 * enforced it (the message this exists for, instead of the exec's `WaitPID … EOF`), the container's own error, or `killed`'s signal
 * kill with no other word. `code` is the run's exec exit, never the container's: a long-lived box whose exec was killed keeps
 * running with ExitCode 0. An OOM flag on a container still running is a stale flag from an earlier run in a warm box, so it is
 * not this run's cause; `killed` comes only from the run's exit plus the exec's own wait EOF, so an engine that returns 128 itself
 * is no kill. `state.cgroup` is the box's own reading when a probe got one; `state.Memory` is only ever its *configured* cap, and is
 * said as such, only when no cgroup counter could be read. An empty string when the box says nothing useful: the caller then quotes
 * the run's log.
 */
export function boxFailure(state: BoxState, code: number | null, killed: boolean): string {
  // The cgroup's own reading is the fact. HostConfig.Memory is said only as the configured fallback, labelled as such, and only when
  // no cgroup counter could be read: it is never presented as the cap that killed the run.
  const cg = state.cgroup ? cgroupText(state.cgroup) : "";
  const configured = state.Memory > 0 ? `the configured cap ${gigabytes(state.Memory)} (HostConfig.Memory), not read from any cgroup counter` : "";
  const said = cg || configured;
  if (state.OOMKilled && state.Status !== "running") {
    // A configured cap that differs from the enforcing one is still worth saying: the box's cap was changed under it.
    const differs = cg && state.cgroup?.max !== undefined && state.Memory > 0 && state.Memory !== state.cgroup.max ? ` (the configured cap is ${gigabytes(state.Memory)})` : "";
    return `the sandbox (OOM-killed) ran out of memory and killed the run's process: ${said || "no cgroup counter could be read"}${differs}; the run's work is not a verdict on the task`;
  }
  const error = clip(redact(state.Error), 300);
  if (error) return `the sandbox's container reported: ${error}`;
  // 128 and 137 with the exec's wait EOF: its process was killed. Say so, and against which cgroup and limit.
  if (killed) return `the sandbox killed the run's process (exit ${code})${said ? `: ${said}` : ""}; the run's work is not a verdict on the task`;
  return "";
}

/**
 * An engine's refusal to resume a session its home has no record of (one made before the box, or by a home since rebuilt): Codex's
 * words, and Claude Code's. A replaced standing box leaves the session home under /engine-state but not the engine's shell: the
 * next resume fails as a thread it can't find (`no rollout found for thread id`, `failed to record rollout items: thread … not
 * found`) or a tool call into a dead process (`write_stdin failed: Unknown process id`). Any of them is the same stale session.
 */
const STALE_SESSION = /no rollout found for thread id|No conversation found with session ID|failed to record rollout items: thread[^\n]*not found|write_stdin failed: Unknown process id/;
/**
 * The log's diagnostic lines: the engine's stderr (firstError's rule). Its stdout is its JSON stream, copied into the same log,
 * so a phrase there is text a run read (a file, this patch), not the engine refusing a session: a resumed run that read these
 * words and then failed for another reason is a genuine failure, not a stale session.
 */
const diagnostics = (log: string) => log.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("{"));
/** `log`'s diagnostics where the engine says the session it resumed is gone (STALE_SESSION): true when one does. */
export const staleSession = (log: string) => diagnostics(log).some((line) => STALE_SESSION.test(line));
/** `log`'s diagnostics where the Docker client says its daemon went (DAEMON_LOST). */
export const daemonLost = (log: string) => diagnostics(log).some((line) => DAEMON_LOST.test(line));
/**
 * The last `bytes` of a job's log (its end carries the engine's own error), or "" when it can't be read. A window that starts
 * mid-line (inside a long record) begins at the next whole line: a fragment of JSON or of text the run read never reads as the
 * engine's own line, and its `error:` never becomes the failure's reason.
 */
export function logTail(logPath: string, bytes = 64 * 1024): string {
  try {
    const size = statSync(logPath).size;
    const from = Math.max(0, size - bytes);
    const text = readFrom(logPath, from, bytes).toString("utf8");
    if (from === 0 || readFrom(logPath, from - 1, 1)[0] === 10) return text;
    const whole = text.indexOf("\n");
    return whole < 0 ? "" : text.slice(whole + 1);
  } catch {
    return "";
  }
}
export const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
/** True while the run's shell is alive and is still that run (a reused pid isn't): for adopting it. */
export function runAlive(pid: number, logPath: string) {
  try {
    return alive(pid) && execFileSync("/bin/ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }).includes(`${logPath}.exit`);
  } catch {
    return false;
  }
}

/** New engine events from `offset` in a job's events.jsonl: never through a link, a regular file only, each line capped. */
export function readEvents(jobDir: string, offset = 0) {
  const file = join(jobDir, "events.jsonl");
  const size = (() => { try { return lstatSync(file).size; } catch { return 0; } })();
  if (size < offset) offset = 0;
  const buf = readFrom(file, offset, 4 << 20);
  const { values, used } = lines(buf);
  // A line longer than one read is skipped whole, not waited on forever.
  const next = offset + (used || (buf.length === 4 << 20 ? buf.length : 0));
  const events = values.filter((e: any) => e && typeof e === "object" && ["progress", "usage", "session", "final", "reply", "turn"].includes(e.t)) as any[];
  return { events, offset: next, skipped: values.length - events.length };
}

const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const clip = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
// Steps show command lines on the board: blank the usual secret shapes first, whatever the engine sent.
export const redact = (t: string) =>
  t
    .replace(/(Bearer|Basic|token)\s+[^\s'"]+/gi, "$1 …")
    .replace(/:\/\/[^/\s@]+@/g, "://…@")
    .replace(/([?&](?:token|key|secret|password|sig|access_token)=)[^&\s'"]+/gi, "$1…")
    .replace(/\b([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASS)[A-Z0-9_]*)=[^\s'"]+/g, "$1=…")
    .replace(/\b(sk-|ghp_|gho_|ghs_|github_pat_|xox[abp]-|AKIA|ahqj_)[A-Za-z0-9_.-]+/g, "$1…")
    // Long-form flags (`--token=…`, `--password=…`): the shapes above cover env-style and URL-style secrets, not these.
    .replace(/(--?(?:token|key|secret|password|passwd|pass|api-key|apikey|auth|access-token|client-secret)[=\s]+)[^\s'"]+/gi, "$1…");
const PLAN = (p: unknown) => (Array.isArray(p) ? p.slice(0, 20).map((i: any) => ({ text: clip(i?.step, 200), state: i?.done ? "done" : i?.doing ? "doing" : "todo" })).filter((i) => i.text) : undefined);
const STEPS = (s: unknown) => (Array.isArray(s) ? s.slice(-30).map((x: any) => ({ at: typeof x?.at === "string" ? x.at.slice(0, 40) : new Date().toISOString(), kind: "tool", text: clip(redact(String(x?.text ?? "")), 200) })) : undefined);

/** A folder inside `root` with no symlink on the way (a mount would bind its target), resolved. */
export function insideNoLinks(root: string, path: string, what: string): string {
  const base = realpathSync(root);
  let rel = relative(resolve(root), resolve(path));
  if (rel.startsWith("..") || isAbsolute(rel)) rel = relative(base, resolve(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new JobError(400, "workspace-refused", `${what} refused: ${path} is not inside ${root}`);
  let at = base;
  for (const part of rel.split(sep)) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) throw new JobError(400, "workspace-refused", `${what} refused: ${at} doesn't exist`);
    if (st.isSymbolicLink()) throw new JobError(400, "workspace-refused", `${what} refused: ${at} is a symlink`);
  }
  const real = realpathSync(join(base, rel));
  if (!real.startsWith(base + sep)) throw new JobError(400, "workspace-refused", `${what} refused: ${path} resolves outside ${root}`);
  return real;
}

/**
 * Whether a module dispatches an agent's jobs: compile lists them by agent key under the dispatcher's `dispatches`
 * (config/kernel/modules.json), and the grants table maps the agent's id to its key.
 */
export const dispatchesFrom = (modules: () => Record<string, { dispatches?: string[] } | undefined>, agents: () => Record<string, { key?: unknown } | undefined>) =>
  (module: string, agent: string) => { const key = agents()[agent]?.key; return typeof key === "string" && key !== "" && (modules()[module]?.dispatches ?? []).includes(key); };

/** A comment id (a job's `saw`). */
const SAW = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * The agent-held roles kernel.* renamed (#2221): a job admitted before that release, still open when the next kernel adopts it
 * (a session, a long run), keeps exactly the roles it was admitted with under their new names. Nothing else is touched. It runs
 * once per database (marked in `job_migrations`), so a role a module declares under one of those names later is never renamed.
 * Delete this once no instance can still adopt a job admitted before #2221.
 */
const RENAMED_ROLES = ["session", "platform-engineer", "architect", "fleet-admin", "fleet-audit", "fleet-settle", "fleet-read", "routing-tuner", "librarian", "repo-checkout", "app-tester", "board-writer", "ops-key"];
function renameFrozenRoles(db: DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS job_migrations (name TEXT PRIMARY KEY)");
  if (db.prepare("INSERT OR IGNORE INTO job_migrations (name) VALUES ('kernel-roles')").run().changes === 0) return;
  const open = db.prepare("SELECT id, authority FROM jobs WHERE state IN ('admitted', 'running') AND authority IS NOT NULL").all() as { id: string; authority: string }[];
  for (const r of open) {
    let a: { roles?: unknown };
    try { a = JSON.parse(r.authority); } catch { continue; }
    if (!Array.isArray(a.roles) || !a.roles.some((x) => RENAMED_ROLES.includes(x))) continue;
    a.roles = a.roles.map((x) => (RENAMED_ROLES.includes(x) ? `kernel.${x}` : x));
    db.prepare("UPDATE jobs SET authority = ? WHERE id = ?").run(JSON.stringify(a), r.id);
  }
}

const DDL = `CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, module TEXT NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL, engine TEXT NOT NULL, pid INTEGER NOT NULL,
  log TEXT NOT NULL, dir TEXT NOT NULL, at INTEGER NOT NULL, jobcaps TEXT NOT NULL, observing INTEGER NOT NULL, live_input INTEGER NOT NULL,
  box TEXT, session TEXT, offset INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, exit INTEGER, final TEXT NOT NULL DEFAULT '',
  why TEXT NOT NULL DEFAULT '{}', usage TEXT, progress TEXT NOT NULL DEFAULT '{}', ended INTEGER, full_prompt TEXT, resumed INTEGER, self_finished INTEGER)`;

export function createJobs({ db, cfg, cp, mayDispatch, log, boxWrap, onEnd = () => {}, facts, agentKey = (id) => id, stateNeed, budget = () => undefined, onTurn = () => "taken" as const, onBegin = () => "taken" as const, onDue = () => "taken" as const, beforeEnd = () => {}, kube, inspect = async () => undefined, boxExec = dockerExec, cgroup = async (box: Box, pgid?: boolean) => cgroupMemory(box, boxExec, Date.now, pgid) }: {
  /** How a failed run's box ended (`docker inspect`: OOMKilled, ExitCode, Error, the container's configured memory), so its last message
   * says why it died instead of only quoting the exec's `WaitPID … EOF`. Undefined where there is no docker (a hosted kube box), which
   * leaves the run's log text as its message. Defaults to a no-op, so a job layer without boxes keeps the old text. */
  inspect?: BoxInspect;
  /** The box's own cgroup memory facts at a run's start (a warm/shared box's counters are lifetime cumulative, so its end diffs them)
   * and at its end. A probe that can't read returns undefined, never a guess. */
  cgroup?: (box: Box, pgid?: boolean) => Promise<CgroupMemorySnapshot | undefined>;
  /** How a command runs in the job's box (the per-run memory sampler; a test's fake). Defaults to `docker exec`. */
  boxExec?: BoxExec;
  /** Hosted (kube/computers.ts): a kube box's run is follow.ts on its own Job; after a restart it is followed again by its Job's UID. */
  kube?: { jobArgv(box: Box, run: { jobDir: string; log: string; inBox: string[]; workdir: string }): string[]; reattach(log: string): number | undefined };
  /** A run is over, before its job.ended fact reads the ledger: a metered job's hold settles (meter.ts end). */
  beforeEnd?: (id: string) => void;
  /** A metered job's budget (meter.ts: its hold with headroom), passed on to its engine; undefined for any other job. */
  budget?: (id: string) => number | undefined;
  /** A run reported a result's cost (an engine that calls its vendor itself): a session's turn settles (meter.ts turn), and a
   * turn already queued is held for. `over`: no room under the cap, and the job stops; `wait`: a transient refusal, so the hold is
   * retried on a later tick and the session lives for its queued turn. */
  onTurn?: (id: string, more?: boolean) => "taken" | "over" | "wait";
  /** A session is asked a new turn (send, before the comment reaches its inbox): its hold, taken now in that turn's spend period
   * (meter.ts begin). `over`: the cap has no room, so the job stops; `wait`: a transient refusal, so the comment is not taken and
   * the session lives for the next one. */
  onBegin?: (id: string) => "taken" | "over" | "wait";
  /** A delayed hold whose turn's result already arrived (a later tick's retry, meter.ts due): taken from its recorded base and
   * settled, so the turn's spend lands in the ledger. */
  onDue?: (id: string) => "taken" | "over" | "wait";
  /** Flow's fact log (facts.ts): job.started and job.ended. */
  facts?: Facts;
  /** An agent's key (grants), for the facts' actor. */
  agentKey?: (agent: string) => string;
  /** A job ended (or was found lost): the kernel releases the box it got for it (boxes.ts). */
  onEnd?: (id: string) => void;
  db: DatabaseSync; cfg: SandboxConfig; cp: ControlPlane;
  /** The state root can't be made: the owner hears it once per episode (main.ts), not once per job. */
  stateNeed?: (e: Error, episode: string) => void;
  /** Whether this module dispatches this agent's jobs (compile: config/kernel/modules.json `dispatches`, by agent key). */
  mayDispatch: (module: string, agent: string) => boolean;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  /** The command a box job's engine runs under in its box (the computer launcher's scrub). */
  boxWrap: string;
}) {
  /**
   * The schema, as one step two openers can't both run: one BEGIN IMMEDIATE, every column read inside it, so the second opener
   * sees the first's ALTERs and skips them. An opener that finds the database busy (another is setting it up right now) tries
   * again just after it rather than failing, a bounded number of times so a lock that never frees is still an error.
   */
  const setup = () => {
    for (let attempt = 1; ; attempt++) {
      try {
        db.exec("BEGIN IMMEDIATE");
        db.exec(DDL);
        db.exec(REFUSALS_DDL);
        refusalColumns(db);
        // A kernel-admitted job's columns, added where they are missing: what admission records (the wake, the profile, the
        // job that started it, its frozen authority and routine), and boxes.ts's lease and release.
        const cols = new Set((db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name));
        for (const [c, t] of [["wake", "TEXT"], ["profile", "TEXT"], ["parent_job", "TEXT"], ["routine", "TEXT"], ["authority", "TEXT"], ["renewed", "INTEGER"], ["released", "INTEGER"], ["identifier", "TEXT"], ["full_prompt", "TEXT"], ["resumed", "INTEGER"], ["saw", "TEXT"], ["expired", "INTEGER"], ["session_key", "TEXT"], ["hold", "TEXT"], ["hold_due", "TEXT"], ["vendor_error", "TEXT"], ["self_finished", "INTEGER"]] as const) if (!cols.has(c)) db.exec(`ALTER TABLE jobs ADD COLUMN ${c} ${t}`);
        db.exec("CREATE INDEX IF NOT EXISTS jobs_task ON jobs (task, state)");
        db.exec("CREATE INDEX IF NOT EXISTS jobs_identifier ON jobs (identifier, state)"); // workspaces.ts: a folder's liveness
        db.exec("CREATE INDEX IF NOT EXISTS jobs_agent_at ON jobs (agent, at DESC)"); // work.ts: an agent's newest jobs first
        db.exec("CREATE INDEX IF NOT EXISTS jobs_ended ON jobs (ended)"); // work.ts activity(): the jobs that ended lately
        db.exec("CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state)"); // the pool, admission and adopt: live jobs by state
        // `acked`: the dispatcher's completion acknowledgement. Runs that ended before the column existed were dealt with by the old ledger.
        if (!cols.has("acked")) db.exec("ALTER TABLE jobs ADD COLUMN acked INTEGER; UPDATE jobs SET acked = COALESCE(ended, at) WHERE state NOT IN ('admitted', 'running')");
        renameFrozenRoles(db);
        db.exec("COMMIT");
        return;
      } catch (e) {
        // The other opener holds the lock (here or at any step inside it): wait for it and try again, bounded.
        try { db.exec("ROLLBACK"); } catch {}
        if (busyError(e) && attempt < SETUP_TRIES) { pause(SETUP_RETRY_MS); continue; }
        throw e;
      }
    }
  };
  setup();
  const refusal = (id: string) => refusalOf(db, id);
  /**
   * One watcher on the logs folder for every followed run's exit file (by its full path): a run's end is seen when its shell
   * writes the status, not at the next poll. A watcher that errors is dropped; the next run's follow makes it again.
   */
  const exits = new Map<string, () => void>();
  let logsWatch: { dir: string; w: FSWatcher } | undefined;
  const onExit = (exitFile: string, fn: () => void) => {
    const dir = dirname(exitFile);
    if (!logsWatch) {
      try {
        const w = fsWatch(dir, (_e, name) => { if (name) exits.get(join(dir, String(name)))?.(); });
        w.on("error", () => { w.close(); if (logsWatch?.w === w) logsWatch = undefined; });
        w.unref();
        logsWatch = { dir, w };
      } catch {}
    }
    exits.set(exitFile, fn);
    return () => { if (exits.get(exitFile) === fn) exits.delete(exitFile); };
  };
  const watchers = new Map<string, { stop: () => void; send?: (text: string, from: string, comment?: string) => boolean; cancel: (by?: string) => void; turnState: () => { seen: boolean; busy: boolean } }>();
  const versions = new Map<string, number>();
  const waiters = new Map<string, Set<() => void>>();
  const bump = (id: string) => {
    versions.set(id, (versions.get(id) ?? 0) + 1);
    for (const w of waiters.get(id) ?? []) w();
    waiters.delete(id);
  };
  /** The job's queue and its wake's binding, as of its admission (its row's own time and wake): with its first start (queueFacts). */
  const queued = (r: Record<string, any>) => facts && queueFacts(db, strictFact(facts), r.id, agentKey(r.agent));
  /**
   * job.started / job.ended. An ended job carries what the gateway billed for it (its calls' run id is the job id: gateway/lib.ts
   * identify) and whether it acted: it filed a record, commented (outcomes.ts, cp.ts record who) or changed its task's status.
   * Strict: called inside the move it describes, which fails with it.
   */
  const jobFact = (r: Record<string, any>, type: "job.started" | "job.ended", data: Record<string, unknown> = {}) => {
    if (!facts) return;
    const at = Date.now();
    let extra: Record<string, unknown> = {};
    if (type === "job.ended") {
      const live = "status NOT IN ('cap_reached', 'reserved')";
      const sum = (() => { try { return db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS cost_usd, COALESCE(SUM(input), 0) AS input, COALESCE(SUM(cached), 0) AS cached, COALESCE(SUM(output), 0) AS output FROM calls WHERE run_id = ? AND ${live}`).get(r.id) as Record<string, number>; } catch { return { cost_usd: 0, input: 0, cached: 0, output: 0 }; } })();
      const model = (() => { try { return (db.prepare(`SELECT model FROM calls WHERE run_id = ? AND ${live} GROUP BY model ORDER BY COUNT(*) DESC LIMIT 1`).get(r.id) as { model: string } | undefined)?.model ?? ""; } catch { return ""; } })();
      const since = iso(r.at);
      const acted = (() => {
        try {
          return Boolean(db.prepare("SELECT 1 FROM facts WHERE task = ? AND at >= ? AND ((type = 'task.commented' AND json_extract(data, '$.job') = ?) OR (type = 'task.status_changed' AND actor = ?)) LIMIT 1").get(r.task, since, r.id, `agent:${agentKey(r.agent)}`)
            || db.prepare("SELECT 1 FROM records WHERE task = ? AND created_at >= ? LIMIT 1").get(r.task, since));
        } catch { return false; }
      })();
      // quiet: a routine run that only closed or parked its task (quiet.ts); written here and nowhere else.
      // no_reply: the run's answer was NO_REPLY (the whole message, or its last line after a run note), a deliberate silence (a
      // notice, a "thanks"); task state reads it as an answered turn.
      const noReply = silentReply(String((row(r.id)?.final as string | undefined) ?? "")).silent;
      extra = { ...sum, model, acted, ...(noReply ? { no_reply: true } : {}), quiet: (() => { try { return quietRun(db, { id: r.id, task: r.task, at: r.at, routine: r.routine, state: String(data.state), requester: r.agent }); } catch { return false; } })() };
    }
    strictFact(facts)({ type, subject: `job:${r.id}`, version: type === "job.started" ? "started" : "ended", at: iso(at), actor: `agent:${agentKey(r.agent)}`, task: r.task, data: { ...data, ...extra } });
  };
  const row = (id: string) => db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, any> | undefined;
  const view = (r: Record<string, any>): JobView => {
    const why = JSON.parse(r.why || "{}");
    const refused = refusal(r.id);
    return {
      id: r.id, module: r.module, agent: r.agent, task: r.task, state: r.state, pid: r.pid, log: r.log, dir: r.dir, at: r.at,
      jobcaps: JSON.parse(r.jobcaps), observing: r.observing === 1, live_input: r.live_input === 1, exit: r.exit ?? null, final: r.final,
      session: r.session ?? null, profile: r.profile ?? null, timedOut: why.timedOut === true,
      cancelled: why.cancelled === true, stoppedBy: why.by ?? null, selfFinished: r.self_finished === 1, usage: r.usage ? JSON.parse(r.usage) : null, progress: JSON.parse(r.progress || "{}"), version: versions.get(r.id) ?? 0, ended: r.ended ?? null, acked: r.acked != null, ...refusedFields(refused),
    };
  };

  /**
   * Follow a run to its end from its offset: events, exit file, deadline, and a cancel. `resumed`: this run started by resuming
   * a stored session, so a "no rollout found" failure falls back to one fresh turn (below); `restart` starts that turn.
   */
  function watch(id: string, opts: { resumed: boolean; restart: () => void }) {
    const r = row(id)!;
    const { pid, log: logPath, dir: jobDir } = r;
    const exitFile = `${logPath}.exit`;
    let offset: number = r.offset;
    let session: string | null = r.session ?? null;
    let final: string | undefined = r.final || undefined;
    // The engine's vendor's own words for a failed run (engine@1 final's vendor_error), apart from the agent's: meter.ts reads only these.
    let vendorError: string | null = r.vendor_error ?? null;
    const progress: Progress = JSON.parse(r.progress || "{}");
    // `cost` and `n`: what the engine said its results cost, and how many it reported (an engine that calls its vendor itself).
    const usage = { input: 0, cached: 0, output: 0, cost: 0, n: 0, seen: false, ...(r.usage ? { ...JSON.parse(r.usage), seen: true } : {}) };
    // A session job lives until it is stopped (its task closed, the owner's Stop, its lease released): no hard deadline.
    const deadline = r.profile === "session" ? Infinity : r.at + cfg.timeout_minutes * 60_000;
    // A Stop is on the row before its signal (cancel below): a run adopted after one still ends as stopped, by whoever stopped it.
    const was = JSON.parse(r.why || "{}") as { cancelled?: boolean; by?: string };
    let timedOut = false, cancelled = was.cancelled === true, killed = false, stoppedBy: string | undefined = was.by;
    let over = false;
    /** Comments appended to the inbox that no step of the engine has followed yet (see read). */
    const pending: string[] = [];
    // Turns asked for and results reported (an engine that reports each result's cost, meter.ts). The run's prompt is the first ask
    // (this run resumed the session: its turn begins now). An adopted run goes on from what its last kernel owed.
    let asked = progress.owed ?? 1, answered = 0;
    // A queued turn's hold a transient spend refusal kept from being taken: the tick retries it (meter.ts turn's `wait`), and it is
    // on the row so a session adopted after a restart retries it too.
    let holdDue = progress.holdDue === true;
    const setHoldDue = (v: boolean) => { if (holdDue === v) return; progress.holdDue = holdDue = v; save(); };
    // A session engine's own turn boundary (`turn` events): the run's prompt starts one, and an idle session adopted across a restart
    // says it is not in one, so a provider switch waits for a real turn's end rather than assuming one from the watcher's start.
    let turnSeen = typeof progress.turn === "boolean", turnBusy = progress.turn !== false;
    let retried = false;
    const save = () => db.prepare("UPDATE jobs SET offset = ?, session = ?, final = ?, vendor_error = ?, progress = ?, usage = ? WHERE id = ?").run(offset, session, final ?? "", vendorError, JSON.stringify(progress), usage.seen ? JSON.stringify({ input: usage.input, cached: usage.cached, output: usage.output, ...(usage.n ? { cost: usage.cost, n: usage.n } : {}) }) : null, id);
    /**
     * A turn whose job already commented on its own task (the task.commented fact the control plane records for each comment a
     * job writes, by job id) between the turn's start and end: its last words were said there, so no reply is queued. Dispatch's
     * post of an earlier turn's reply (kind `reply`) is not the job's own comment.
     */
    const commentedIn = (e: { start?: unknown; end?: unknown }) => {
      if (!facts || !Number.isFinite(e.start) || !Number.isFinite(e.end)) return false;
      try {
        return Boolean(db.prepare("SELECT 1 FROM facts WHERE type = 'task.commented' AND task = ? AND json_extract(data, '$.job') = ? AND json_extract(data, '$.kind') = 'cp' AND at >= ? AND at <= ? LIMIT 1").get(r.task, id, iso(Number(e.start)), iso(Number(e.end))));
      } catch { return false; }
    };
    const read = () => {
      let got;
      try {
        got = readEvents(jobDir, offset);
      } catch {
        return; // not a regular file: the job's own doing, nothing of it is read
      }
      if (got.offset === offset) return;
      if (offset === 0 && progress.first_output_ms === undefined) progress.first_output_ms = Date.now() - r.at;
      offset = got.offset;
      for (const e of got.events) {
        if (e.t === "session" && typeof e.id === "string" && SESSION.test(e.id)) session = e.id;
        if (e.t === "final" && typeof e.text === "string") {
          final = e.text;
          // The turn's routing, for the ended job's reply below: which owner's words its last words answer.
          const reads = Array.isArray(e.reads) ? (e.reads as unknown[]).filter((x): x is string => typeof x === "string" && SAW.test(x)).slice(0, 50) : [];
          progress.finalTurn = { ...(Number.isFinite(e.start) ? { start: Number(e.start) } : {}), ...(reads.length ? { reads } : {}) };
        }
        if (e.t === "final" && typeof e.vendor_error === "string") vendorError = e.vendor_error.slice(0, 2000);
        if (e.t === "reply" && typeof e.text === "string" && typeof e.id === "string" && TURN.test(e.id) && !progress.replies?.some((x) => x.id === e.id) && !commentedIn(e)) {
          // `start` (when the turn began) and `reads` (the owner's comments it read): a reply is relayed where that turn's own words came
          // from, not by whatever is newest when it is posted.
          const reads = Array.isArray(e.reads) ? (e.reads as unknown[]).filter((x): x is string => typeof x === "string" && SAW.test(x)).slice(0, 50) : [];
          progress.replies = [...(progress.replies ?? []), { id: e.id, text: e.text.slice(0, REPLY_MAX), ...(Number.isFinite(e.start) ? { start: Number(e.start) } : {}), ...(reads.length ? { reads } : {}) }];
          // Dispatch drains these every tick; a backlog past the cap (its post failing for that long) loses the oldest, loudly.
          if (progress.replies.length > REPLIES_KEPT) log("session turn reply dropped: dispatch has not posted the backlog", { job: id, task: r.task, dropped: progress.replies.length - REPLIES_KEPT });
          progress.replies = progress.replies.slice(-REPLIES_KEPT);
        }
        if (e.t === "usage") {
          for (const k of ["input", "cached", "output"] as const) usage[k] += Number.isFinite(e[k]) && e[k] > 0 ? e[k] : 0;
          usage.seen = true;
          // Each result's cost settles a session's turn on its own (a paid turn and the idle marker read together stay two turns);
          // no room for the next one stops the job.
          if (Number.isFinite(e.cost_usd) && e.cost_usd >= 0) {
            (usage.cost += e.cost_usd), (usage.n += 1);
            answered += 1;
            progress.owed = asked - answered;
            save();
            // `more`: a turn was asked after this one began (a queued comment), so the session holds again for it now. Only the cap
            // stops the session; a transient refusal (calls in flight, the gateway not up) leaves it alive and the hold retries.
            const held = onTurn(id, asked > answered);
            if (held === "over" && !cancelled) (cancelled = true), kill();
            else if (held === "wait") setHoldDue(true);
          }
        }
        if (e.t === "turn" && typeof e.busy === "boolean") turnSeen = true, turnBusy = progress.turn = e.busy;
        if (e.t === "progress") {
          const steps = STEPS(e.steps);
          const text = clip(e.text, 600);
          if (text && text !== progress.said) (progress.said = text), (progress.saidAt = new Date().toISOString());
          const plan = PLAN(e.plan);
          if (plan?.length) progress.plan = plan;
          if (steps?.length) progress.steps = steps;
          // The engine took a step after comments were appended to its inbox (which read() drained first): it has read them. Input
          // the engine never steps after (it was finishing its answer) is never counted as seen.
          if (steps?.length) for (const c of pending.splice(0)) db.prepare("UPDATE jobs SET saw = json_insert(COALESCE(saw, '[]'), '$[#]', ?) WHERE id = ?").run(c, id);
        }
      }
      save();
      bump(id);
    };
    const kill = () => {
      killed = true;
      try {
        process.kill(-pid, "SIGTERM");
        setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }, 10_000).unref();
      } catch {}
    };
    let timer: NodeJS.Timeout;
    let deadlineTimer: NodeJS.Timeout | undefined, soon: NodeJS.Timeout | undefined;
    let dirWatch: FSWatcher | undefined, offExit = () => {};
    /** Every way this follow is woken stops: the poll, the deadline, the file watchers. */
    const quiet = () => { clearInterval(timer); clearTimeout(deadlineTimer); clearTimeout(soon); dirWatch?.close(); offExit(); };
    let ending: Promise<{ state: string; exit: number | null; lastMessage: string }> | undefined;
    /** The run's box (its row's), and what `docker inspect` says of how it ended: nothing where the box is gone or hosted. */
    const jobBox = r.box ? (JSON.parse(r.box) as Box) : undefined;
    /**
     * The box's own cgroup facts at its end: read inside a still-running (warm/standing) box, else from the host cgroupfs at the
     * path its container id gives, diffed against the run's start snapshot so a shared box reports this run's window. Undefined
     * where neither can be read: the failure text then says only the configured cap, labelled as such.
     */
    const endCgroup = async (box: Box): Promise<CgroupMemorySnapshot | undefined> => {
      if (box.kube) return undefined;
      // The host's cgroupfs is the enforcing view, and the only one whose ancestors can be walked for the effective limit: a gVisor
      // box's in-box `/proc/self/cgroup` can name no memory cgroup (a pids-only view). It is asked first, as at the run's start; the
      // in-box read is the fallback when the host has no directory for this box, and a lease is read for its own process group.
      const host = await hostCgroupMemory(box.container).catch(() => undefined);
      // The in-box read is the guest's own view: a gVisor box's host `/proc` describes the runtime (`runsc`), not the engine, so
      // process attribution comes from inside whenever the box still answers. It fails when the box is gone, and the host's list
      // (or the sampler) stands. Counters and the effective limit stay the host's.
      const inside = await cgroup(box, true).catch(() => undefined);
      const end: CgroupMemorySnapshot | undefined = host
        ? { ...host, ...(inside?.processes !== undefined ? { processes: inside.processes, processesUnreadable: inside.processesUnreadable } : {}), ...(inside?.pgid ? { pgid: inside.pgid } : {}) }
        : inside;
      const start = box.memAtStart;
      const window = start && end ? runWindow(start, end) : end;
      // The run's last sampler sample is the only record of a process that OOM-killed itself; it rides on the window's snapshot, or
      // (no cgroup reading at all) makes one, so the failure text can still name the hog.
      const sample = readSampler(jobDir);
      const sampled = sample ? { ...window, ...(window ? {} : { path: "an unreadable cgroup path" }), sampler: sample } as CgroupMemorySnapshot : window;
      if (!sampled || !box.lease) return sampled;
      // A lease is one session in the standing box shared by several: say so, and name the run's own process group when it still has
      // one (the engine runs `docker exec` in its lease's process group on this box), so the peak doesn't read as this run's alone.
      const pgid = inside?.pgid ?? start?.pgid;
      return { ...sampled, shared: true, ...(pgid ? { pgid } : {}) };
    };
    const boxState = async (): Promise<BoxState | undefined> => {
      if (!jobBox) return undefined;
      try {
        const state = await inspect(jobBox);
        if (!state) return undefined;
        const cg = await endCgroup(jobBox);
        return cg ? { ...state, cgroup: cg } : state;
      } catch (e) { log("couldn't inspect the job's box", { job: id, task: r.task, err: (e as Error).message.slice(0, 300) }); return undefined; }
    };
    let finishing = false;
    // A detached watcher's in-flight end never records: detach() stops the follow while the box is inspected, and the next kernel
    // adopts (or marks lost) the run, so only that one may end it.
    let detached = false;
    const done = async () => {
      if (finishing) return;
      finishing = true;
      // The sampler's loop exits at its next tick, and its record stays in the job's out folder for the end probe to read.
      stopSampler(jobDir);
      read();
      over = true;
      // A resumed session the engine can't find (one made before its own home, or by a home since rebuilt): the task's session
      // is cleared and the turn runs again at once on a fresh one, with the full first-turn prompt. Not a failure, and nothing
      // is reported. One shot per run: a run that started fresh never takes this path, so it can't loop.
      if (!ending && !retried && opts.resumed) {
        const status = exitStatus(exitFile);
        const code = status === "" ? null : Number(status);
        if (code !== null && code !== 0 && !timedOut && !cancelled && staleSession(logTail(logPath))) {
          retried = true;
          quiet();
          watchers.delete(id);
          db.prepare("UPDATE jobs SET session = NULL WHERE agent = ? AND task = ? AND engine = ? AND authority IS NOT NULL").run(r.agent, r.task, r.engine);
          log("session not found: the turn runs again on a fresh session", { job: id, task: r.task, session: r.session });
          try {
            opts.restart();
            bump(id);
            return;
          } catch (e) {
            log("couldn't run the turn again on a fresh session", { job: id, task: r.task, err: (e as Error).message.slice(0, 300) });
            ending = end();
          }
        }
      }
      ending ??= end();
      const { state, exit, lastMessage } = await ending;
      if (detached) return;
      // A metered job's hold settles first, so its job.ended fact counts what it spent.
      try { beforeEnd(id); } catch (e) { log("couldn't settle a job's hold at its end", { job: id, err: (e as Error).message }); }
      // The end and its fact in one transaction: if the fact can't be written the run stays running and the next tick tries again.
      try {
        inTx(db, "job_end", () => {
          db.prepare("UPDATE jobs SET state = ?, exit = ?, final = ?, why = ?, offset = ?, session = ?, ended = ? WHERE id = ?")
            .run(state, exit, lastMessage, JSON.stringify({ timedOut, cancelled, ...(stoppedBy ? { by: stoppedBy } : {}) }), offset, session, Date.now(), id);
          // `stopped_by`: the account that stopped it (the owner's Stop), null for one the machinery stopped, so the task's state
          // and its dispatcher can tell a Stop from a run that never got to finish.
          jobFact(r, "job.ended", { state, exit, stopped_by: stoppedBy ?? null, why: state === "done" ? "" : state === "cancelled" ? `stopped${stoppedBy ? ` by ${stoppedBy}` : ""}` : state === "timeout" ? `ran past ${cfg.timeout_minutes} minutes` : exit === 143 && !lastMessage ? "stopped" : clip(lastMessage, 200) });
        });
      } catch (e) {
        log("job end not recorded; tried again next tick", { job: id, task: r.task, state, err: (e as Error).message });
        finishing = false; // the next tick tries the same end again
        return;
      }
      quiet();
      watchers.delete(id);
      log("job finished", { job: id, task: r.task, state, exit });
      bump(id);
      onEnd(id);
    };
    /** How the run ended, worked out once (its log notes are written once). */
    const end = async () => {
      const status = exitStatus(exitFile);
      const code = status === "" ? null : Number(status);
      let lastMessage = stripSentinels(String(final ?? "")).trim();
      const startError = code === 127 && `couldn't start ${r.engine}: ENOENT`;
      if (!lastMessage && startError) {
        appendFileSync(logPath, `# ${startError}\n`);
        lastMessage = `The job couldn't start: ${startError}.`;
      }
      // A failed run that said nothing: its first error line is its last message, so the ledger, the Steward and the task's
      // failure notice carry the cause.
      // SIGTERM (143) is a stop, a restart or a box replaced: not a failure, so no log line is quoted as its reason, and nothing
      // is asked of the box either.
      const failed = code !== 0 && code !== 143 && !timedOut && !cancelled;
      // An engine's own last words are never replaced by the box's diagnosis: the final is the run's reply.
      const logError = !lastMessage && failed ? firstError(logPath) : "";
      // The exec's bare wait EOF is a symptom. Only with its own 128/137 does it say the process was killed, and only then is the
      // line replaced; an engine that simply returned 128 keeps its log's error.
      const killed = (code === 137 || code === 128) && WAIT_EOF.test(logError);
      const box = !lastMessage && failed ? await boxState() : undefined;
      const stateText = box ? boxFailure(box, code, killed) : "";
      const error = stateText || (killed ? "" : logError);
      if (!error && !lastMessage && killed) {
        lastMessage = `The job failed: the sandbox killed the run's process (exit ${code}); the run's work is not a verdict on the task`;
      }
      if (error) lastMessage = `The job failed: ${error}`;
      if (lastMessage) writeLastMessage(logPath, lastMessage, log);
      // No status: the run died without its shell, by its own stop or timeout (killed), else by hand (a failure).
      const exit = code === null && !killed ? 1 : code;
      // A hosted run whose Job went while it ran, or while no kernel followed it (follow.ts `.gone`): lost, which dispatch retries.
      // So is a run whose exec lost the Docker daemon (a host or Docker restart): Docker says so, whatever the engine last said.
      const gone = existsSync(`${logPath}.gone`) || (failed && daemonLost(logTail(logPath)));
      const state = cancelled ? "cancelled" : timedOut ? "timeout" : gone ? "lost" : exit ? "failed" : "done";
      return { state, exit, lastMessage };
    };
    const tick = () => {
      read();
      if (exitStatus(exitFile) || !alive(pid)) return void done().catch((e: Error) => log("job end errored", { job: id, task: r.task, err: e.message.slice(0, 300) }));
      // A queued turn's hold a transient refusal kept from being taken (meter.ts turn): retried here, cheaper than every event,
      // through begin(), which takes it from the settled turn's base (turn() has no hold left to settle, so it would take nothing).
      // begin()'s hold (a comment that arrived meanwhile) covers the same queued turn, so the flag is already cleared then.
      if (holdDue) {
        setHoldDue(false);
        // A turn still owed: begin() holds for the turn about to run. A turn whose result was read before the hold could be taken:
        // due() takes and settles it, so that turn's spend still reaches the ledger (a settled hold's base would be lost to begin).
        const held = asked > answered ? onBegin(id) : onDue(id);
        if (held === "over" && !cancelled) (cancelled = true), kill();
        else if (held === "wait") setHoldDue(true);
      }
      if (!timedOut && Date.now() > deadline) (timedOut = true), kill();
    };
    // A box job's dir is the launcher's out folder, mounted in its box: the inbox reaches it the same way.
    const send = r.live_input === 1
      ? (text: string, from: string, comment?: string) => {
          read();
          if (over || final !== undefined || exitStatus(exitFile) || !alive(pid)) return false;
          // The turn's hold is taken before its text reaches the inbox: an idle session holds nothing, and a message after
          // midnight is reserved against that day, not the one its last idle turn used. Only the cap stops the job; a transient
          // refusal (calls in flight, the gateway not up) leaves the session alive and refuses this comment, so it can be resent.
          const began = onBegin(id);
          if (began === "over") { (cancelled = true), kill(); return false; }
          if (began === "wait") return false;
          // A hold taken now covers any queued turn the tick was still retrying (the same row), so the tick has nothing left.
          setHoldDue(false);
          try {
            // The owner's comment id rides the line: the engine names the ones a turn read, so its relay routes to where that turn's
            // own words came from (engine.ts, a steer read mid-turn included).
            appendLine(join(jobDir, "inbox.jsonl"), { t: "comment", from, text, ...(comment && SAW.test(comment) ? { comment } : {}) });
            asked += 1;
            progress.owed = asked - answered;
            save();
            if (comment && SAW.test(comment)) pending.push(comment);
            return true;
          } catch {
            return false; // the inbox isn't a regular file (the job's doing): the comment waits for the next turn
          }
        }
      : undefined;
    // A later cancel with no account (dispatch's progress stop racing the owner's Stop) keeps the account already recorded: only the
    // owner's Stop names one, and it is what tells the two apart downstream.
    // The turn state a provider switch drains on: the engine's own boundaries where it reports them (`seen`, an idle session adopted
    // across a restart included), else asked-since-answered on an engine that reports each result's cost (main.ts decides which
    // engines that fallback applies to).
    watchers.set(id, { stop: () => { detached = true; quiet(); save(); }, send, cancel: (by) => { cancelled = true; if (by) stoppedBy = by; db.prepare("UPDATE jobs SET why = ? WHERE id = ?").run(JSON.stringify({ cancelled, ...(stoppedBy ? { by: stoppedBy } : {}) }), id); kill(); }, turnState: () => ({ seen: turnSeen, busy: turnSeen ? turnBusy : asked > answered }) });
    timer = setInterval(tick, POLL_MS);
    // The deadline on its own timer, so a run is stopped when it runs out, not up to a poll later.
    if (deadline !== Infinity) deadlineTimer = setTimeout(tick, Math.max(0, deadline - Date.now()) + 5);
    // A file event (an engine event appended, the exit status written) reads at most once per NUDGE_MS. A job that removes or
    // replaces its own folder only loses the watch: the poll still follows it.
    const nudge = () => { soon ??= setTimeout(() => { soon = undefined; if (!over) tick(); }, NUDGE_MS); };
    try {
      dirWatch = fsWatch(jobDir, nudge);
      dirWatch.on("error", () => { dirWatch?.close(); dirWatch = undefined; });
      dirWatch.unref();
    } catch {}
    offExit = onExit(exitFile, nudge);
    // A Stop its last kernel signalled, on a run still going (adopt verified it is that run): signalled again, with the SIGKILL
    // that died with that kernel.
    if (cancelled && exitStatus(exitFile) === "") kill();
    tick();
  }

  /** The kernel restarted: runs still going (or ended while no kernel followed them) are followed again; the rest are lost. */
  /** `by`: the account that stopped it; "" for the machinery (a provider switch), whose stop dispatch retries. */
  function stopRunning(f: { task: string; agent?: string } | { agent: string } | { job: string }, by: string) {
    // A task's stop may name the agent whose job ends (a hand-off stops the outgoing holder's run): a job the task's new
    // holder was admitted into between the move and this request is not that agent's, and stays.
    const [col, v] = "task" in f ? ["task", f.task] : "agent" in f ? ["agent", f.agent] : ["id", f.job];
    const only = "task" in f && typeof f.agent === "string" ? f.agent : undefined;
    return (db.prepare(`SELECT * FROM jobs WHERE state IN ('admitted', 'running') AND ${col} = ?${only ? " AND agent = ?" : ""}`).all(...(only ? [v, only] : [v])) as Record<string, any>[]).flatMap((r) => {
      if (r.state === "admitted") {
        // Still launching (its computer or clones): ended now, so runAdmitted refuses to start it ("isn't waiting to start").
        inTx(db, "job_stopped_early", () => {
          if (!db.prepare("UPDATE jobs SET state = 'cancelled', final = 'Stopped before it started.', why = ?, ended = ? WHERE id = ? AND state = 'admitted'").run(JSON.stringify({ cancelled: true, ...(by ? { by } : {}) }), Date.now(), r.id).changes) return;
          queued(r);
          jobFact(r, "job.ended", { state: "cancelled", exit: null, stopped_by: by || null, why: by ? `stopped by ${by}` : "stopped" });
        });
        return [view(row(r.id)!)];
      }
      const w = watchers.get(r.id);
      if (!w) return [];
      w.cancel(by);
      return [view(r)];
    });
  }

  function adopt() {
    for (const r of db.prepare("SELECT * FROM jobs WHERE state = 'running'").all() as Record<string, any>[]) {
      const status = exitStatus(`${r.log}.exit`);
      // Killed by a signal (above 128) while no kernel followed it, e.g. a reboot: lost, like a run gone without a status.
      const ended = status !== "" && Number(status) >= 0 && Number(status) <= 128;
      // A run stopped before its last kernel saw it end (its Stop is on the row) ends cancelled, never lost (a retry).
      const why = JSON.parse(r.why || "{}") as { cancelled?: boolean; by?: string };
      const stopped = why.cancelled === true;
      if (ended || (stopped && status !== "") || (status === "" && runAlive(r.pid, r.log))) {
        log("adopted a running job", { job: r.id, task: r.task, pid: r.pid });
        watch(r.id, adoptRestart(r));
        continue;
      }
      // A hosted run's follower died with its kernel (a pod restart): follow.ts again, on the Job with the UID it recorded.
      const again = !stopped && r.box && (JSON.parse(r.box) as Box).kube ? kube?.reattach(r.log) : undefined;
      if (again) {
        db.prepare("UPDATE jobs SET pid = ? WHERE id = ?").run(again, r.id);
        log("reattached a hosted job", { job: r.id, task: r.task, pid: again });
        watch(r.id, adoptRestart(r));
        continue;
      }
      try {
        inTx(db, "job_lost", () => {
          db.prepare("UPDATE jobs SET state = ?, exit = NULL, ended = ? WHERE id = ?").run(stopped ? "cancelled" : "lost", Date.now(), r.id);
          jobFact(r, "job.ended", stopped ? { state: "cancelled", exit: null, stopped_by: why.by ?? null, why: why.by ? `stopped by ${why.by}` : "stopped" } : { state: "lost", exit: null, why: "no kernel followed it" });
        });
      } catch (e) {
        log("lost job not recorded; the next kernel tries again", { job: r.id, task: r.task, err: (e as Error).message });
        continue;
      }
      log(stopped ? "stopped job ended while no kernel followed it" : "job lost while no kernel followed it", { job: r.id, task: r.task });
      onEnd(r.id);
    }
  }

  /** A fresh folder in the box's out folder for this run: a retry gets its own, so job.json is never written twice over. */
  const newJobDir = (outDir: string) => {
    for (let n = 1; n <= 50; n++) {
      const dir = join(outDir, n === 1 ? "job" : `job-${n}`);
      try {
        mkdirSync(dir, { mode: 0o700 });
        return dir;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    throw new Error(`no free job folder in ${outDir}`);
  };

  type Run = { box: Box; worktree: string; prompt: string; session?: string; fullPrompt?: string; label: string;
    /** The box's cgroup reading as this run starts (a shared box's counters are lifetime cumulative: this run diffs from it). */
    memAtStart?: CgroupMemorySnapshot };

  /**
   * An admitted job (admission.ts) starts in the box the kernel got it (boxes.ts): its engine and authority are the row's,
   * frozen at admission; the caller adds only the prompt and the session to resume (`fullPrompt`: the full first-turn prompt,
   * used when no session resumes and when a stored one turns out stale).
   */
  function runAdmitted(id: string, run: Run) {
    const r = row(id);
    if (!r || r.state !== "admitted" || !r.authority) throw new JobError(409, "not-admitted", `job ${id} isn't waiting to start`);
    // The full first-turn prompt is kept on the row: a stale session's retry, and a retry after a kernel restart, both need it.
    db.prepare("UPDATE jobs SET full_prompt = ? WHERE id = ?").run(run.fullPrompt ?? run.prompt, id);
    start(id, run);
    return view(row(id)!);
  }

  /** Where a run adopted after a kernel restart starts again when its session turns out stale: its box, its workspace, its full prompt. */
  function adoptRestart(r: Record<string, any>): { resumed: boolean; restart: () => void } {
    const box = r.box ? (JSON.parse(r.box) as Box & { workspace?: string }) : undefined;
    return {
      // What the run itself started with, never a session its own events later reported.
      resumed: r.resumed === 1,
      restart: () => {
        if (!box?.workspace) throw new JobError(409, "no-box", `job ${r.id} has no box to run again in`);
        // A row from before the full prompt was kept has nothing to run the turn again with: it ends as it would have.
        if (!r.full_prompt) throw new JobError(409, "no-full-prompt", `job ${r.id} kept no full prompt`);
        start(r.id, { box, worktree: box.workspace, prompt: r.full_prompt, label: r.identifier ?? r.id });
      },
    };
  }

  /** Start (or restart, after a stale session) one run of an admitted job in its box, and follow it. */
  function start(id: string, { box, worktree, prompt, session, fullPrompt, label, memAtStart }: Run) {
    const r = row(id)!;
    const a = JSON.parse(r.authority) as { engine: string; model: string; effort: string; web: boolean; models?: string[]; api: "chat" | "responses" };
    const entry = readEngines(cfg)[a.engine];
    if (entry?.box !== true) throw new JobError(400, "not-a-box-engine", `the ${a.engine} engine doesn't run in an agent computer`);
    // An engine that "reads" runs without web search (sandbox.ts observes).
    const engine: Engine = { kind: a.engine, model: a.model, effort: a.effort, ...(a.web === false ? { reads: true } : {}) };
    const resumed = Boolean(session && SESSION.test(session));
    // The prompt a turn runs with when nothing resumes: the caller's full form, else what the row kept at admission, else its own.
    const firstTurn = fullPrompt ?? r.full_prompt ?? prompt;
    const at = Date.now();
    const { logs } = ensureStateDirs(cfg.stateDir, stateNeed);
    // A retry is another run of the same job in the same box: its log (and its .exit beside it) must not be the last run's.
    const stem = join(logs, `${String(label).replace(/[^\w.-]/g, "_").slice(0, 60)}-${at}`);
    let logPath = `${stem}.log`;
    for (let n = 2; existsSync(`${logPath}.exit`) || existsSync(logPath); n++) logPath = `${stem}-${n}.log`;
    const jobDir = newJobDir(box.outDir);
    const built = buildJob({ cfg, engine, worktree, jobDir, sessionId: session, prompt, job: { agentId: r.agent, issueId: r.task, at }, box, boxWrap, models: a.models ?? [], api: a.api, budgetUsd: budget(id) });
    if (box.kube && !kube) throw new JobError(500, "no-hosted-runtime", `job ${id}'s box is a hosted one, and this kernel isn't hosted`);
    appendFileSync(logPath, `# ${new Date(at).toISOString()} ${engine.kind}${engine.model ? ` (${engine.model})` : ""} in box ${box.container} (${worktree})\n`);
    // The per-run memory sampler, in its own process beside the run: it records the box's top processes by RSS every ~5 s into the
    // job's out folder, the only record of a process that OOM-kills itself. A box without a shell skips it (its failure text says
    // so), and never fails the run for it.
    startSampler(box, `${box.boxOut ?? "/aidenhq-out"}/${basename(jobDir)}`, boxExec).then((started) => {
      if (!started) appendFileSync(logPath, `# the memory sampler could not start (the box has no shell); a memory kill will name no process from it\n`);
    }).catch(() => {});
    // A warm/shared box's peak and `memory.events` are cumulative over its whole life: the run's own window is the difference from
    // this reading, so a later job's failure doesn't claim an earlier session's kill.
    const pid = spawnDetached(box.kube ? kube!.jobArgv(box, { jobDir, log: logPath, inBox: built.inBox, workdir: built.workdir }) : built.argv, logPath);
    // Running and its fact in one transaction; if they can't be written the run is stopped and the start fails (admission's
    // couldn't-start path ends the job).
    try {
      inTx(db, "job_start", () => {
        if (r.state === "admitted") queued(r);
        // `resumed`: this run started by resuming a stored session (a run restarted after a kernel reboot needs to know). The box's
        // cgroup reading at the start is on the row so an adopted run diffs the same window and a release can name it.
        const spec = memAtStart ? { ...box, memAtStart, path: box.path ?? memAtStart.path } : box;
        db.prepare("UPDATE jobs SET pid = ?, log = ?, dir = ?, at = ?, box = ?, session = ?, resumed = ?, offset = 0, final = '', progress = '{}', usage = NULL, observing = ?, live_input = ?, state = 'running' WHERE id = ?")
          .run(pid, logPath, jobDir, at, JSON.stringify(spec), resumed ? session! : null, resumed ? 1 : 0, observes(engine) ? 1 : 0, entry.live_input && !box.kube ? 1 : 0, id); // a hosted pod has no inbox route yet: comments wait for the next turn
        jobFact(r, "job.started");
      });
    } catch (e) {
      try { if (pid) process.kill(-pid, "SIGKILL"); } catch {}
      throw e;
    }
    log("job started", { job: id, module: r.module, agent: r.agent, task: r.task, engine: engine.kind, pid, box: box.container });
    watch(id, {
      resumed,
      restart: () => start(id, { box, worktree, prompt: firstTurn, label }),
    });
    return view(row(id)!);
  }

  const own = (module: string, id: string) => {
    const r = row(id);
    if (!r || r.module !== module) throw new JobError(404, "no-job", `no job ${id}`);
    return r;
  };

  return {
    runAdmitted,
    adopt,
    /**
     * The workspace a dispatcher may have written into before a job starts (the code host's clone asks, with the caller's own
     * token): an open task assigned now to an agent this module dispatches. Its folder's name.
     */
    async workspace(module: string, taskId: unknown): Promise<{ task: string; workspace: string }> {
      if (!ID.test(String(taskId))) throw new JobError(400, "bad-request", "send {task}");
      const task = await cp.task(String(taskId));
      if (!task?.assigneeAgentId || !mayDispatch(module, String(task.assigneeAgentId))) throw new JobError(403, "not-your-task", `module ${module} doesn't dispatch task ${taskId}'s agent`);
      if (["done", "cancelled"].includes(String(task.status))) throw new JobError(409, "task-closed", `task ${taskId} is ${task.status}`);
      const ident = String(task.identifier ?? "");
      if (!ID.test(ident)) throw new JobError(400, "bad-task", `task ${taskId} has no identifier`);
      return { task: String(taskId), workspace: ident };
    },
    /** Status; with `after` (a version), waits up to `waitMs` for a change first. */
    async get(module: string, id: string, { after, waitMs = 0 }: { after?: number; waitMs?: number } = {}) {
      own(module, id);
      if (after !== undefined && waitMs > 0 && (versions.get(id) ?? 0) <= after && row(id)!.state === "running") {
        await new Promise<void>((res) => {
          const set = waiters.get(id) ?? new Set();
          const t = setTimeout(() => (set.delete(wake), res()), Math.min(waitMs, 30_000));
          const wake = () => (clearTimeout(t), res());
          set.add(wake);
          waiters.set(id, set);
        });
      }
      return view(row(id)!);
    },
    /** The module's jobs the kernel keeps for it: a task's (newest first), or every one not yet acknowledged (live, or ended and unacknowledged). */
    list: (module: string, f: { task: string } | { open: true }) => (("task" in f
      ? db.prepare("SELECT * FROM jobs WHERE module = ? AND task = ? ORDER BY at DESC").all(module, f.task)
      : db.prepare("SELECT * FROM jobs WHERE module = ? AND acked IS NULL ORDER BY at").all(module)) as Record<string, any>[]).map(view),
    /** The dispatcher is done with an ended job (its outcome posted, whoever asked told): it leaves the open list. */
    ack(module: string, id: string) {
      const r = own(module, id);
      if (r.state === "admitted" || r.state === "running") throw new JobError(409, "job-live", `job ${id} is still ${r.state}`);
      db.prepare("UPDATE jobs SET acked = ? WHERE id = ? AND acked IS NULL").run(Date.now(), id);
      return view(row(id)!);
    },
    stop(module: string, id: string) {
      own(module, id);
      // As every stop: a job still launching ends now, so runAdmitted never starts it on a closed or moved task.
      stopRunning({ job: id }, "");
      return view(row(id)!);
    },
    /** The owner's Stop (the board, as `by`, an account id): every running job of a task, or of an agent, whatever module runs it; or one job (the Steward's reviewed stop). */
    /** A followed run's turn state: `seen` when its engine reports turn boundaries itself (`turn` events), else asked-since-answered
     * (only meaningful for an engine that reports each result's cost); undefined for a run no watcher follows. */
    turnState: (id: string) => watchers.get(id)?.turnState(),
    stopRunning,
    /** A comment into a live run's inbox.jsonl: false once the run is over, or for an engine that takes none mid-run. */
    input(module: string, id: string, text: string, from = "owner", comment?: string) {
      own(module, id);
      // `saw` (the newest comment the job had read at each step, so a reader can tell which messages a reply answers) takes the
      // comment only once the engine has stepped after it: the watcher holds it until then.
      const sent = watchers.get(id)?.send?.(String(text).slice(0, 65_536), String(from).slice(0, 100), comment) ?? false;
      return { sent };
    },
    /** How many steps of comments the job has read so far (its prompt's, then each live input's): a reply written now answers the last. */
    sawn(id: string): number {
      const r = db.prepare("SELECT saw FROM jobs WHERE id = ?").get(id) as { saw: string | null } | undefined;
      return r?.saw ? (JSON.parse(r.saw) as string[]).length : 0;
    },
    /** A run's own `task_finish` closed its task `done` (cp.ts): its dispatcher keeps the run going to its own end. `false` clears
     * the mark when that write was definitively refused (no close landed), so an owner's later close still stops the run. */
    selfFinished(id: string, mark = true) {
      db.prepare("UPDATE jobs SET self_finished = ? WHERE id = ?").run(mark ? 1 : 0, id);
      bump(id);
    },
    /** Clears that mark: the finish write it was set for was refused (a definitive answer), so an owner's later `done` closes on
     * their own word. Never on an unknown outcome, whose retry may still have landed the close. */
    unmarkSelfFinished(id: string) {
      db.prepare("UPDATE jobs SET self_finished = 0 WHERE id = ?").run(id);
      bump(id);
    },
    /** A restart: every watcher stops and saves its offset; the runs go on for the next kernel. */
    detach() {
      for (const [, w] of watchers) w.stop();
      watchers.clear();
    },
    running: () => watchers.size,
  };
}
export type Jobs = ReturnType<typeof createJobs>;

/** A kernel-admitted job's row as the job token's holders read it (identity.ts, the gateway): undefined for any other job. */
export function admittedJob(db: DatabaseSync, id: string) {
  const r = db.prepare("SELECT agent, task, state, authority, identifier FROM jobs WHERE id = ? AND authority IS NOT NULL").get(id) as { agent: string; task: string; state: string; authority: string; identifier: string | null } | undefined;
  return r && { agent: r.agent, task: r.task, state: r.state, authority: JSON.parse(r.authority), identifier: r.identifier ?? "" };
}

/**
 * A job's queue (from its wake's time) and its wake's binding, as of its admission: written with the job's first start, or with its
 * end when it couldn't start, inside that move. A job deferred for want of a computer (its row deleted, its wake given back)
 * never had either, so nothing reads it as queued. Call it before the start rewrites the row's `at`.
 */
export function queueFacts(db: DatabaseSync, fact: (f: { type: string; subject: string; version: string; at: string; actor: string; task: string; data: Record<string, unknown> }) => void, id: string, key: string) {
  const r = db.prepare("SELECT task, wake, at FROM jobs WHERE id = ?").get(id) as { task: string; wake: string | null; at: number } | undefined;
  if (!r?.wake) return;
  const w = db.prepare("SELECT at FROM wakes WHERE key = ?").get(r.wake) as { at: number } | undefined;
  fact({ type: "job.queued", subject: `job:${id}`, version: "queued", at: iso(r.at), actor: `agent:${key}`, task: r.task, data: { wake: r.wake, wake_at: iso(w?.at ?? r.at), agent: key } });
  fact({ type: "wake.bound", subject: `wake:${r.wake}`, version: `bound:${id}`, at: iso(r.at), actor: "kernel", task: r.task, data: { job: id } });
}
