// Jobs: an admitted job runs its engine in the box the kernel got for it, with the engine and authority frozen on its row. Each run is a
// detached process group under a small `sh` that records its exit status: nothing ties it to the kernel, so a restart leaves it running and
// the next kernel adopts it from kernel.db. The watcher follows events.jsonl (untrusted: regular files only, capped lines), the exit file, the
// deadline and a cancel, woken by file events with a slow poll behind them for a missed event or a run that died without its shell.
// Judging a run's progress is its dispatcher's: it stops the run.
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
import { SESSION, buildJob, ensureStateDirs, observes, readEngines, type Box, type Engine, type SandboxConfig } from "./sandbox.ts";
import { dockerExec, readSampler, startSampler, stopSampler, type BoxExec, type BoxInspect, type BoxState } from "./boxes.ts";
import { ensureColumns } from "./schema.ts";
import { agentWaitArmed } from "./task-state.ts";

/** A final message's sentinels are stripped by the shared model-text policy (sdk/src/model-text.ts), beside the reply body's. */
export { stripSentinels };

interface ControlPlane {
  task(id: string): Promise<{ id: string; identifier?: string; assigneeAgentId?: string | null; status?: string } | undefined>;
}
/** `stepCount` and `expired`: a finished job's progress after retention (retention.ts) keeps the last words and how many steps there were. */
/** `replies`: a session's finished turns not yet dropped (the last REPLIES_KEPT), each posted on the task by its dispatcher once. */
type Progress = { replies?: { id: string; text: string; start?: number; reads?: string[] }[];
  /** The last turn's routing (its start, the owner's comments it read) from the final that ended it: the reply is relayed where that turn's words came from. */
  finalTurn?: { start?: number; reads?: string[] }; said?: string; saidAt?: string; plan?: unknown[]; steps?: unknown[]; stepCount?: number; expired?: boolean;
  /** A long-lived session engine's own turn boundary (`turn` events), kept across a restart: an idle session adopted by the next kernel reads as idle. */
  turn?: boolean;
  /** Turns asked for (the run's prompt, comments since) that no result has answered yet, kept across a restart (meter.ts holds for them). */
  owed?: number;
  /** A queued turn's hold a transient spend refusal delayed: kept across a restart, so an adopted session retries it (meter.ts due). */
  holdDue?: boolean;
  /** How long after the run started its first engine event arrived (ms): a hosted pod's start, files in and clones included. */
  first_output_ms?: number;
  /** The engine reported something of the agent's own (words, a plan, a step, a reply, a final or a billed call), set on the first such
   * event and kept through retention. A kill with it unset ran nothing of the agent's: its step list being empty is not the test,
   * because a Claude run that spoke or wrote a plan records no step at all. */
  acted?: boolean };
export interface JobView {
  id: string; module: string; agent: string; task: string; state: string; pid: number; log: string; dir: string; at: number;
  jobcaps: string[]; observing: boolean; live_input: boolean; exit: number | null; final: string; session: string | null; /** Its profile, frozen at admission (null: a row from before admission kept one). */ profile: string | null;
  timedOut: boolean; cancelled: boolean; /** The account that stopped it (the board's Stop), when the owner did. */ stoppedBy: string | null; /** The machinery that killed the run (a sandbox SIGKILL or the box's OOM), null for a run that ended by its own exit; not the agent's verdict. */ machinery: Machinery | null; /** This job's own `task_finish` closed its task `done` (cp.ts), so its dispatcher lets the run end by itself. */ selfFinished: boolean; usage: { input: number; cached: number; output: number } | null;
  progress: Progress; version: number;
  /** When the run ended (ms), and whether its dispatcher acknowledged the end (outcome posted, whoever asked told). */
  ended: number | null; acked: boolean;
  /** Why the run's last write was refused at plan time, when nothing later went through, and its rule's stable code when it has one. */
  refused?: string;
  refusedCode?: string;
  /**
   * The kind the caller asked for, and the module whose kind it is, both the kernel's own: the code is the executor's and alone too broad
   * (another kind could return it), so a dispatcher binds a terminal rule to all of them together.
   */
  refusedKind?: string;
  refusedSource?: string;
  /**
   * This start ended an agent's armed wait (`wait:<task>`, `reason: agent_wait`): the fact log at the instant `job.started` is
   * written shows that wait before it and no `job.started` or `work.resumed` after it (task-state.ts `endsWaitAtJobStart`), and
   * the wake that started it is not that wait's own due wake. Only the answer to the start carries it, so a run woken by
   * anything but that wait learns it must re-arm; the start took the dispatcher's `notice_prompt` for it.
   */
  wait_ended?: boolean;
}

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

// The run (its `docker exec` client) under a `sh` of builtins only that records its exit status and outlives a stop's SIGTERM. Stopping the
// client stops nothing in the box: the dispatcher releases the box, which ends every process in it.
const WRAP = 'trap : TERM INT HUP; "$@"; echo "$?" > "$0"';
/** The slow poll behind the file events: a missed event, and a run that died without writing its status (silent death). */
const POLL_MS = 2_000;
const NUDGE_MS = 250;
const SETUP_TRIES = 200;
const SETUP_RETRY_MS = 25;
export const exitStatus = (file: string) => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };
/** `argv` as a detached run that outlives the kernel: own process group under WRAP, output appended to `logPath`, exit status in `${logPath}.exit`, only BOX_ENV of the kernel's environment. Its pid. */
export function spawnDetached(argv: string[], logPath: string): number {
  const env = Object.fromEntries(BOX_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!]));
  const out = openSync(logPath, "a");
  const child = spawn("/bin/sh", ["-c", WRAP, `${logPath}.exit`, ...argv], { cwd: "/", env, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  // ignore: a log that can't be written leaves no start note
  child.on("error", (e: NodeJS.ErrnoException) => { try { writeFileSync(`${logPath}.exit`, "1\n"); appendFileSync(logPath, `# couldn't start /bin/sh: ${e.code ?? e.message}\n`); } catch {} });
  child.unref();
  return child.pid ?? 0;
}
/** A failed run's cause from its log: the first line that is neither the kernel's header nor the engine's JSON output (its stderr), secret
 * shapes blanked: it reaches the ledger, the Steward and the task. Read from the log's head and tail. */
/** The run's last message beside its log. The logs folder can be gone: it is made again, and a failed write is logged, never thrown, so a job's end can't take the kernel down. */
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
const HEAD = 256 * 1024;
/**
 * The log's edges: its first HEAD bytes (cut back to a whole line, so a fragment that continues past the window is not read as a line of
 * its own) and its last 64 KB. A run's first diagnostic is at its head (an engine that fails to start says so there) and its last at the
 * end, so both windows are read wherever a log is long enough to fill them.
 */
function logEdges(logPath: string): string[] {
  let head = "", more = false;
  try {
    head = readFrom(logPath, 0, HEAD).toString("utf8");
    more = statSync(logPath).size > HEAD;
  } catch { return []; }
  if (more) {
    const cut = head.lastIndexOf("\n");
    head = cut < 0 ? "" : head.slice(0, cut);
  }
  return [head, logTail(logPath)];
}
export function firstError(logPath: string): string {
  // The head first (an engine that fails to start says so there); a long run's own final diagnostic is at the end.
  const line = logEdges(logPath).flatMap((t) => diagnostics(t)).find((l) => !WARNING.test(l) && ERRORISH.test(l));
  return line ? clip(redact(line), 300) : "";
}
/**
 * The Docker client lost its daemon mid-run: the exec is gone, not the work, so the run is `lost` and dispatch resumes it. Matched on the
 * Docker client's own lines from their start: the engine's stdout is JSON, and its stderr would have to open a line with Docker's exact words.
 */
const DAEMON_LOST = /^(Error response from daemon: No such exec instance|Cannot connect to the Docker daemon at |error during connect: )/;
/** The exec client's own wait failure (`urpc method "containerManager.WaitPID" failed: EOF`): a symptom, never a cause to quote. */
const WAIT_EOF = /containerManager\.WaitPID|waiting on PID/i;
const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes % 1024 ** 3 === 0 ? 0 : 1)} GB`;
/**
 * Why a failed run's box went: an OOM kill (instead of the exec's `WaitPID … EOF`), the container's own error, or `killed`'s signal kill.
 * `code` is the run's exec exit, never the container's (a long-lived box whose exec was killed keeps running with ExitCode 0). An OOM
 * flag on a still-running container is stale from an earlier warm-box run; exit 137 is a SIGKILL on its own, while 128 needs the exec's
 * wait EOF so an engine that returns 128 itself is no kill. `state` is undefined where the box couldn't be inspected (a hosted box, a
 * container gone): a kill is still said. Empty when the box says nothing useful: the caller then quotes the run's log.
 */
export function boxFailure(state: BoxState | undefined, code: number | null, killed: boolean): string {
  // HostConfig.Memory is the container's configured limit, not necessarily the cgroup that enforced the kill: it is said as configured.
  const limit = state && state.Memory > 0 ? ` (the container's configured memory limit is ${gigabytes(state.Memory)})` : "";
  if (state?.OOMKilled && state.Status !== "running") return `the sandbox (OOM-killed) ran out of memory and killed the run's process${limit}; ${NOT_A_VERDICT}`;
  const error = state ? clip(redact(state.Error), 300) : "";
  if (error) return `the sandbox's container reported: ${error}`;
  if (killed) return `the sandbox killed the run's process (exit ${code})${limit}; ${NOT_A_VERDICT}`;
  return "";
}
const NOT_A_VERDICT = "the run's work is not a verdict on the task";

/**
 * A run the machinery ended: the sandbox's SIGKILL (exit 137, or the 128 its exec's bare wait EOF explains) or the box's `OOMKilled`.
 * Recorded on the job's `why` at its end, so a reader that only has the ended row (`/v1/work`) classifies it without re-deriving the
 * box. It is never the agent's verdict; dispatch retries it. Null/absent for a run that ended by its own exit, a timeout or a stop.
 */
type Machinery = "sandbox-kill" | "oom";

/** Whether an ended job is the machinery's kill rather than the agent's failure: its `why.machinery` (jobs.ts `end()` writes it), the one
 * rule every "did the agent fail" read shares. Text for a row from before the field is deliberately not parsed: an older kill keeps
 * reading as the failure it was recorded as. */
const MACHINERY: readonly Machinery[] = ["sandbox-kill", "oom"];
/** The kill a job's `why` records, or null for one that ended by its own exit, a timeout or a stop. */
export const machineryOf = (j: { machinery?: unknown }): Machinery | null => MACHINERY.find((m) => m === j.machinery) ?? null;

/**
 * An engine's refusal to resume a session its home has no record of. A replaced standing box leaves the session home under /engine-state
 * but not the engine's shell, so the next resume fails as a thread it can't find (`no rollout found for thread id`) or a dead process
 * (`write_stdin failed: Unknown process id`): the same stale session.
 */
const STALE_SESSION = /no rollout found for thread id|No conversation found with session ID|failed to record rollout items: thread[^\n]*not found|write_stdin failed: Unknown process id/;
/** The log's diagnostic lines: the engine's stderr. Its stdout is its JSON stream, so a phrase there is text a run read, not the engine refusing a session. */
const diagnostics = (log: string) => log.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("{"));
const staleSession = (log: string) => diagnostics(log).some((line) => STALE_SESSION.test(line));
const daemonLost = (log: string) => diagnostics(log).some((line) => DAEMON_LOST.test(line));
/**
 * The last `bytes` of a job's log, or "" when unreadable. A window that starts mid-line begins at the next whole line, so a fragment of JSON
 * or of text the run read never reads as the engine's own line.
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
export function runAlive(pid: number, logPath: string) {
  try {
    return alive(pid) && execFileSync("/bin/ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }).includes(`${logPath}.exit`);
  } catch {
    return false;
  }
}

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
    .replace(/\b(sk-|ghp_|gho_|ghs_|github_pat_|xox[abp]-|AKIA|ahqj_)[A-Za-z0-9_.-]+/g, "$1…");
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

/** Whether a module dispatches an agent's jobs (compile's `dispatches` by agent key, the grants table mapping the agent's id to its key). */
export const dispatchesFrom = (modules: () => Record<string, { dispatches?: string[] } | undefined>, agents: () => Record<string, { key?: unknown } | undefined>) =>
  (module: string, agent: string) => { const key = agents()[agent]?.key; return typeof key === "string" && key !== "" && (modules()[module]?.dispatches ?? []).includes(key); };

const SAW = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * The agent-held roles kernel.* renamed: a job admitted before that, still open when the next kernel adopts it, keeps the roles it was
 * admitted with under their new names. Runs once per database (`job_migrations`). Delete once no instance can still adopt such a job.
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

export function createJobs({ db, cfg, cp, mayDispatch, log, boxWrap, onEnd = () => {}, facts, agentKey = (id) => id, budget = () => undefined, onTurn = () => "taken" as const, onBegin = () => "taken" as const, onDue = () => "taken" as const, beforeEnd = () => {}, kube, inspect = async () => undefined, boxExec = dockerExec }: {
  /** How a failed run's box ended (`docker inspect`), so its last message says why it died instead of quoting `WaitPID … EOF`. Undefined where there is no docker (a hosted kube box). Defaults to a no-op. */
  inspect?: BoxInspect;
  boxExec?: BoxExec;
  /** Hosted (kube/computers.ts): a kube box's run is follow.ts on its own Job; after a restart it is followed again by its Job's UID. */
  kube?: { jobArgv(box: Box, run: { jobDir: string; log: string; inBox: string[]; workdir: string }): string[]; reattach(log: string): number | undefined };
  beforeEnd?: (id: string) => void;
  budget?: (id: string) => number | undefined;
  /** A run reported a result's cost: a session's turn settles and a queued turn is held for. `over`: no room under the cap, the job stops; `wait`: a transient refusal, retried on a later tick. */
  onTurn?: (id: string, more?: boolean) => "taken" | "over" | "wait";
  /** A session is asked a new turn: its hold, taken now in that turn's spend period. `over`: the job stops; `wait`: a transient refusal, the comment is not taken and the session lives. */
  onBegin?: (id: string) => "taken" | "over" | "wait";
  onDue?: (id: string) => "taken" | "over" | "wait";
  facts?: Facts;
  agentKey?: (agent: string) => string;
  onEnd?: (id: string) => void;
  db: DatabaseSync; cfg: SandboxConfig; cp: ControlPlane;
  mayDispatch: (module: string, agent: string) => boolean;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  boxWrap: string;
}) {
  /** The schema as one step two openers can't both run: one BEGIN IMMEDIATE with every column read inside it, so the second opener skips the first's ALTERs. A busy database is retried a bounded number of times. */
  const setup = () => {
    for (let attempt = 1; ; attempt++) {
      try {
        db.exec("BEGIN IMMEDIATE");
        db.exec(DDL);
        db.exec(REFUSALS_DDL);
        refusalColumns(db);
        // A kernel-admitted job's columns, added where they are missing: what admission records (the wake, the profile, the
        // job that started it, its frozen authority and routine), and boxes.ts's lease and release.
        ensureColumns(db, "jobs", { wake: "TEXT", profile: "TEXT", parent_job: "TEXT", routine: "TEXT", authority: "TEXT", renewed: "INTEGER", released: "INTEGER", identifier: "TEXT", full_prompt: "TEXT", resumed: "INTEGER", saw: "TEXT", expired: "INTEGER", session_key: "TEXT", hold: "TEXT", hold_due: "TEXT", vendor_error: "TEXT", self_finished: "INTEGER" });
        db.exec("CREATE INDEX IF NOT EXISTS jobs_task ON jobs (task, state)");
        db.exec("CREATE INDEX IF NOT EXISTS jobs_identifier ON jobs (identifier, state)"); // workspaces.ts: a folder's liveness
        db.exec("CREATE INDEX IF NOT EXISTS jobs_agent_at ON jobs (agent, at DESC)"); // work.ts: an agent's newest jobs first
        db.exec("CREATE INDEX IF NOT EXISTS jobs_ended ON jobs (ended)"); // work.ts activity(): the jobs that ended lately
        db.exec("CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state)"); // the pool, admission and adopt: live jobs by state
        // `acked`: the dispatcher's completion acknowledgement. Runs that ended before the column existed were dealt with by the old ledger.
        if (ensureColumns(db, "jobs", { acked: "INTEGER" }).length) db.exec("UPDATE jobs SET acked = COALESCE(ended, at) WHERE state NOT IN ('admitted', 'running')");
        renameFrozenRoles(db);
        db.exec("COMMIT");
        return;
      } catch (e) {
        // ignore: the rollback of a failed write; the busy error is handled below
        try { db.exec("ROLLBACK"); } catch {}
        if (busyError(e) && attempt < SETUP_TRIES) { pause(SETUP_RETRY_MS); continue; }
        throw e;
      }
    }
  };
  setup();
  const refusal = (id: string) => refusalOf(db, id);
  /** One watcher on the logs folder for every followed run's exit file: a run's end is seen when its shell writes the status, not at the next poll. A watcher that errors is dropped and remade by the next follow. */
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
      // ignore: no watcher: the poll still reads the exit file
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
  const queued = (r: Record<string, any>) => facts && queueFacts(db, strictFact(facts), r.id, agentKey(r.agent));
  /**
   * job.started / job.ended. An ended job carries what the gateway billed for it and whether it acted (filed a record, commented, or
   * changed its task's status). Strict: called inside the move it describes, which fails with it.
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
      // quiet: a routine run that only closed or parked its task; written here and nowhere else.
      // no_reply: the run's answer was NO_REPLY, a deliberate silence; task state reads it as an answered turn.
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
      cancelled: why.cancelled === true, stoppedBy: why.by ?? null, machinery: machineryOf(why), selfFinished: r.self_finished === 1, usage: r.usage ? JSON.parse(r.usage) : null, progress: JSON.parse(r.progress || "{}"), version: versions.get(r.id) ?? 0, ended: r.ended ?? null, acked: r.acked != null, ...refusedFields(refused),
    };
  };

  /** Follow a run to its end from its offset: events, exit file, deadline, a cancel. `resumed`: a stored session was resumed, so a "no rollout found" failure falls back to one fresh turn via `restart`. */
  function watch(id: string, opts: { resumed: boolean; restart: () => void }) {
    const r = row(id)!;
    const { pid, log: logPath, dir: jobDir } = r;
    const exitFile = `${logPath}.exit`;
    let offset: number = r.offset;
    let session: string | null = r.session ?? null;
    let final: string | undefined = r.final || undefined;
    let vendorError: string | null = r.vendor_error ?? null;
    const progress: Progress = JSON.parse(r.progress || "{}");
    const usage = { input: 0, cached: 0, output: 0, cost: 0, n: 0, seen: false, ...(r.usage ? { ...JSON.parse(r.usage), seen: true } : {}) };
    // A session job lives until it is stopped (its task closed, the owner's Stop, its lease released): no hard deadline.
    const deadline = r.profile === "session" ? Infinity : r.at + cfg.timeout_minutes * 60_000;
    // A Stop is on the row before its signal (cancel below): a run adopted after one still ends as stopped, by whoever stopped it.
    const was = JSON.parse(r.why || "{}") as { cancelled?: boolean; by?: string };
    let timedOut = false, cancelled = was.cancelled === true, killed = false, stoppedBy: string | undefined = was.by;
    let over = false;
    const pending: string[] = [];
    // Turns asked for and results reported (an engine that reports each result's cost). The prompt is the first ask; an adopted run goes on from what its last kernel owed.
    let asked = progress.owed ?? 1, answered = 0;
    // A queued turn's hold a transient refusal kept from being taken is retried by the tick; on the row so an adopted session retries it too.
    let holdDue = progress.holdDue === true;
    const setHoldDue = (v: boolean) => { if (holdDue === v) return; progress.holdDue = holdDue = v; save(); };
    // A session engine's own turn boundary: an idle session adopted across a restart says it is not in a turn, so a provider switch waits for a real turn's end.
    let turnSeen = typeof progress.turn === "boolean", turnBusy = progress.turn !== false;
    let retried = false;
    const save = () => db.prepare("UPDATE jobs SET offset = ?, session = ?, final = ?, vendor_error = ?, progress = ?, usage = ? WHERE id = ?").run(offset, session, final ?? "", vendorError, JSON.stringify(progress), usage.seen ? JSON.stringify({ input: usage.input, cached: usage.cached, output: usage.output, ...(usage.n ? { cost: usage.cost, n: usage.n } : {}) }) : null, id);
    /** A turn whose job already commented on its own task (the task.commented fact) between the turn's start and end: its last words were said there, so no reply is queued. Dispatch's own earlier `reply` post doesn't count. */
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
          const reads = Array.isArray(e.reads) ? (e.reads as unknown[]).filter((x): x is string => typeof x === "string" && SAW.test(x)).slice(0, 50) : [];
          progress.finalTurn = { ...(Number.isFinite(e.start) ? { start: Number(e.start) } : {}), ...(reads.length ? { reads } : {}) };
        }
        if (e.t === "final" && typeof e.vendor_error === "string") vendorError = e.vendor_error.slice(0, 2000);
        if (e.t === "reply" && typeof e.text === "string" && typeof e.id === "string" && TURN.test(e.id) && !progress.replies?.some((x) => x.id === e.id) && !commentedIn(e)) {
          // `start` and `reads`: a reply is relayed where that turn's own words came from, not by whatever is newest when it is posted.
          const reads = Array.isArray(e.reads) ? (e.reads as unknown[]).filter((x): x is string => typeof x === "string" && SAW.test(x)).slice(0, 50) : [];
          progress.replies = [...(progress.replies ?? []), { id: e.id, text: e.text.slice(0, REPLY_MAX), ...(Number.isFinite(e.start) ? { start: Number(e.start) } : {}), ...(reads.length ? { reads } : {}) }];
          // Dispatch drains these every tick; a backlog past the cap (its post failing for that long) loses the oldest, loudly.
          if (progress.replies.length > REPLIES_KEPT) log("session turn reply dropped: dispatch has not posted the backlog", { job: id, task: r.task, dropped: progress.replies.length - REPLIES_KEPT });
          progress.replies = progress.replies.slice(-REPLIES_KEPT);
        }
        // The engine reported something of the agent's own: words, a plan, a step, a reply, a final or a billed call. Set on the
        // event, so a kill after any of them is that run's work; `session`/`turn` are the engine's own lifecycle, not the agent's.
        if (!progress.acted && ["progress", "reply", "final", "usage"].includes(e.t)) progress.acted = true;
        if (e.t === "usage") {
          for (const k of ["input", "cached", "output"] as const) usage[k] += Number.isFinite(e[k]) && e[k] > 0 ? e[k] : 0;
          usage.seen = true;
          if (Number.isFinite(e.cost_usd) && e.cost_usd >= 0) {
            (usage.cost += e.cost_usd), (usage.n += 1);
            answered += 1;
            progress.owed = asked - answered;
            save();
            // `more`: a turn was asked after this one began, so the session holds again now. Only the cap stops the session; a transient refusal leaves it alive and retries.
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
          // The engine stepped after comments reached its inbox: it has read them. Input it never steps after is never counted as seen.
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
        // ignore: the process group is gone by then
        setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }, 10_000).unref();
      // ignore: the process group is already gone
      } catch {}
    };
    let timer: NodeJS.Timeout;
    let deadlineTimer: NodeJS.Timeout | undefined, soon: NodeJS.Timeout | undefined;
    let dirWatch: FSWatcher | undefined, offExit = () => {};
    const quiet = () => { clearInterval(timer); clearTimeout(deadlineTimer); clearTimeout(soon); dirWatch?.close(); offExit(); };
    let ending: Promise<{ state: string; exit: number | null; lastMessage: string; machinery: Machinery | null }> | undefined;
    const jobBox = r.box ? (JSON.parse(r.box) as Box) : undefined;
    const boxState = async (): Promise<BoxState | undefined> => {
      if (!jobBox) return undefined;
      try { return await inspect(jobBox); } catch (e) { log("couldn't inspect the job's box", { job: id, task: r.task, err: (e as Error).message.slice(0, 300) }); return undefined; }
    };
    let finishing = false;
    // A detached watcher's in-flight end never records (detach() stops the follow while the box is inspected): the next kernel adopts or marks it lost.
    let detached = false;
    const done = async () => {
      if (finishing) return;
      finishing = true;
      stopSampler(jobDir);
      read();
      over = true;
      // A resumed session the engine can't find: the task's session is cleared and the turn reruns at once on a fresh one with the full first-turn
      // prompt. Not a failure, nothing is reported. One shot per run, so it can't loop.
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
      const { state, exit, lastMessage, machinery } = await ending;
      if (detached) return;
      try { beforeEnd(id); } catch (e) { log("couldn't settle a job's hold at its end", { job: id, err: (e as Error).message }); }
      // The end and its fact in one transaction: if the fact can't be written the run stays running and the next tick tries again.
      try {
        inTx(db, "job_end", () => {
          db.prepare("UPDATE jobs SET state = ?, exit = ?, final = ?, why = ?, offset = ?, session = ?, ended = ? WHERE id = ?")
            .run(state, exit, lastMessage, JSON.stringify({ timedOut, cancelled, ...(stoppedBy ? { by: stoppedBy } : {}), ...(machinery ? { machinery } : {}) }), offset, session, Date.now(), id);
          // `stopped_by`: the account that stopped it (the owner's Stop), null for one the machinery stopped, so a Stop is told apart from a run that never finished.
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
    const end = async () => {
      const status = exitStatus(exitFile);
      const code = status === "" ? null : Number(status);
      let lastMessage = stripSentinels(String(final ?? "")).trim();
      const startError = code === 127 && `couldn't start ${r.engine}: ENOENT`;
      if (!lastMessage && startError) {
        appendFileSync(logPath, `# ${startError}\n`);
        lastMessage = `The job couldn't start: ${startError}.`;
      }
      // SIGTERM (143) is a stop, a restart or a box replaced: not a failure, so no log line is quoted and the box isn't asked.
      const failed = code !== 0 && code !== 143 && !timedOut && !cancelled;
      // An engine's own last words are never replaced by the box's diagnosis: the final is the run's reply.
      const logError = !lastMessage && failed ? firstError(logPath) : "";
      // The exec's bare wait EOF is read from the whole log, never only the line a silent run would quote: a run that emitted a final and was
      // then killed at exit 128 leaves the EOF in its log too, and the kill must still be recognised (`killed` below). It is matched on the
      // log's diagnostic lines alone (the engine's stderr), never its JSON output: a run that merely wrote the words `containerManager.WaitPID`
      // in its answer, and then returned 128 for an unrelated error, is not a kill.
      // A hosted attempt whose Job went writes `.gone` and returns 137 as the marker's status: it is lost, not a kill, so its synthetic
      // exit is never read as one. Exit 137 (128 + SIGKILL) else is a kill however the box surfaced it: an engine killed inside its box
      // writes no stderr line. Exit 128 is the exec's bare wait EOF only; an engine that simply returned 128 keeps its log's error.
      const attemptGone = existsSync(`${logPath}.gone`);
      const waitEof = logEdges(logPath).some((t) => diagnostics(t).some((l) => WAIT_EOF.test(l)));
      const killed = !attemptGone && (code === 137 || (code === 128 && waitEof));
      // Every failed run asks the box, whatever the engine last said: a kill leaves no signature in the engine's own line.
      const box = failed ? await boxState() : undefined;
      // A memory kill's record: the run's last steps, then the in-box sampler's top processes at the kill (the only record of a process that OOM-killed itself).
      const caused = (box?.OOMKilled && box.Status !== "running") || killed;
      const sample = caused ? readSampler(jobDir) : undefined;
      const steps = caused ? (progress.steps ?? []).slice(-2) : [];
      const evidence = caused
        ? [
            ...(steps.length ? [`the run's last step${steps.length === 1 ? "" : "s"}: ${steps.map((x: any) => clip(String(x?.text ?? ""), 200)).join("; ")}`] : []),
            ...(sample?.length ? [`the last sample of the box's top processes (pid, pgid, RSS kB, command): ${sample.join(" | ")}`] : []),
          ].join("; ")
        : "";
      // A kill always has the box's diagnosis, so its log's bare WaitPID EOF is never quoted. An engine's own last words stay
      // the reply: only a kill's diagnosis follows them (a healthy box adds no line), and it never replaces them.
      const error = lastMessage ? (caused ? boxFailure(box, code, killed) : "") : boxFailure(box, code, killed) || logError;
      // A run whose own `task_finish` closed its task and is then killed did its work: the kill is said after its answer, never as "the job failed".
      const selfFinishedKill = caused && !cancelled && !timedOut && row(id)?.self_finished === 1;
      // A run that answered NO_REPLY is deliberately silent (model-text.ts): the kill's diagnosis must not turn that silence into words, so its
      // final stays the sentinel alone and dispatch posts nothing for it, as for any other silent reply. The diagnosis still goes to the log.
      const quietAnswer = silentReply(stripSentinels(String(final ?? ""))).silent;
      // A self-finished run that never wrote a final answer before the kill has no agent reply to post: the diagnosis alone is the kernel's
      // record, not the agent's words, so it goes to the log and the final stays empty (its task was already closed by its own `task_finish`).
      // Synthesizing a reply from the diagnosis would post it on the closed task and relay it to the owner as the agent's answer.
      const noAnswerKill = selfFinishedKill && !lastMessage;
      if (error && !quietAnswer && !noAnswerKill) {
        const record = `${error}${evidence ? ` (${evidence})` : ""}`;
        const line = selfFinishedKill ? `The job was ended by the sandbox after it finished: ${record}` : `The job failed: ${record}`;
        lastMessage = lastMessage ? `${lastMessage}\n\n${line}` : line;
      }
      if (error && (quietAnswer || noAnswerKill)) {
        const record = `${error}${evidence ? ` (${evidence})` : ""}`;
        const line = selfFinishedKill ? "The job was ended by the sandbox after it finished" : "The job failed";
        appendFileSync(logPath, `# ${line}: ${record}\n`);
      }
      if (lastMessage) writeLastMessage(logPath, lastMessage, log);
      // No status: the run died without its shell, by its own stop or timeout (killed), else by hand (a failure).
      const exit = code === null && !killed ? 1 : code;
      // A hosted run whose Job went, or a run whose exec lost the Docker daemon: lost, which dispatch retries, whatever the engine last said.
      // Read the same head and tail firstError does: a Docker client line at the head of a long log is as much a lost exec as one at its end.
      const gone = attemptGone || (failed && logEdges(logPath).some(daemonLost));
      // The machinery's kill (a sandbox SIGKILL or the box's OOM), kept on the row's `why` so every "did the agent fail" read shares one
      // rule. A run whose own `task_finish` already closed its task has done its work: the kill is recorded `done`, with its exit, the
      // kill's final line and the reply still posted. A kill before its finish stays `failed` (its exit) but is still no agent verdict;
      // the field lets each counter skip it. `lost`/`cancelled`/`timeout` win, as they already do.
      // A stop or a timeout the kernel itself signalled (a SIGTERM, then this same SIGKILL) is not the sandbox's kill: only a run that ended
      // by its own box's doing carries `machinery`.
      const machinery: Machinery | null = caused && !cancelled && !timedOut ? (box?.OOMKilled && box.Status !== "running" ? "oom" : "sandbox-kill") : null;
      const finished = machinery !== null && row(id)?.self_finished === 1 && !cancelled && !timedOut && !gone;
      const state = cancelled ? "cancelled" : timedOut ? "timeout" : gone ? "lost" : finished ? "done" : exit ? "failed" : "done";
      return { state, exit, lastMessage, machinery };
    };
    const tick = () => {
      read();
      if (exitStatus(exitFile) || !alive(pid)) return void done().catch((e: Error) => log("job end errored", { job: id, task: r.task, err: e.message.slice(0, 300) }));
      // A queued turn's hold a transient refusal kept from being taken is retried here through begin(), which takes it from the settled turn's
      // base (turn() has no hold left to settle). begin()'s hold for a comment that arrived meanwhile covers the same turn.
      if (holdDue) {
        setHoldDue(false);
        // A turn whose result was read before the hold could be taken: due() takes and settles it so its spend still reaches the ledger.
        const held = asked > answered ? onBegin(id) : onDue(id);
        if (held === "over" && !cancelled) (cancelled = true), kill();
        else if (held === "wait") setHoldDue(true);
      }
      if (!timedOut && Date.now() > deadline) (timedOut = true), kill();
    };
    const send = r.live_input === 1
      ? (text: string, from: string, comment?: string) => {
          read();
          if (over || final !== undefined || exitStatus(exitFile) || !alive(pid)) return false;
          // The turn's hold is taken before its text reaches the inbox (a message after midnight is reserved against that day). Only the cap stops the job; a transient refusal refuses this comment so it can be resent.
          const began = onBegin(id);
          if (began === "over") { (cancelled = true), kill(); return false; }
          if (began === "wait") return false;
          setHoldDue(false);
          try {
            // The owner's comment id rides the line so a turn's reply is relayed to where its own words came from.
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
    // A later cancel with no account (dispatch's progress stop racing the owner's Stop) keeps the account already recorded: only the owner's Stop names one.
    // Turn state a provider switch drains on: the engine's own boundaries where reported (`seen`), else asked-since-answered.
    watchers.set(id, { stop: () => { detached = true; quiet(); save(); }, send, cancel: (by) => { cancelled = true; if (by) stoppedBy = by; db.prepare("UPDATE jobs SET why = ? WHERE id = ?").run(JSON.stringify({ cancelled, ...(stoppedBy ? { by: stoppedBy } : {}) }), id); kill(); }, turnState: () => ({ seen: turnSeen, busy: turnSeen ? turnBusy : asked > answered }) });
    timer = setInterval(tick, POLL_MS);
    if (deadline !== Infinity) deadlineTimer = setTimeout(tick, Math.max(0, deadline - Date.now()) + 5);
    // A file event reads at most once per NUDGE_MS. A job that removes or replaces its own folder only loses the watch: the poll still follows it.
    const nudge = () => { soon ??= setTimeout(() => { soon = undefined; if (!over) tick(); }, NUDGE_MS); };
    try {
      dirWatch = fsWatch(jobDir, nudge);
      dirWatch.on("error", () => { dirWatch?.close(); dirWatch = undefined; });
      dirWatch.unref();
    // ignore: no watcher: the poll still follows the job
    } catch {}
    offExit = onExit(exitFile, nudge);
    // A Stop its last kernel signalled on a run still going is signalled again, with the SIGKILL that died with that kernel.
    if (cancelled && exitStatus(exitFile) === "") kill();
    tick();
  }

  function stopRunning(f: { task: string; agent?: string } | { agent: string } | { job: string }, by: string) {
    // A task's stop may name the agent whose job ends: a job the task's new holder was admitted into between the move and this request is not that agent's.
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
      const ended = status !== "" && Number(status) >= 0 && Number(status) <= 128;
      // A run stopped before its last kernel saw it end (its Stop is on the row) ends cancelled, never lost (a retry).
      const why = JSON.parse(r.why || "{}") as { cancelled?: boolean; by?: string };
      const stopped = why.cancelled === true;
      if (ended || (stopped && status !== "") || (status === "" && runAlive(r.pid, r.log))) {
        log("adopted a running job", { job: r.id, task: r.task, pid: r.pid });
        watch(r.id, adoptRestart(r));
        continue;
      }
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

  type Run = { box: Box; worktree: string; prompt: string; session?: string; fullPrompt?: string; label: string; noticePrompt?: string; noticeFullPrompt?: string };

  /** The task's newest agent wait still standing by task state's one rule (task-state.ts `agentWaitArmed`), read in the fact table's
   *  own transaction, at the instant just before `job.started` is written: a failed read says no. */
  function waitArmed(task: string): boolean {
    if (!facts) return false;
    try { return Boolean(agentWaitArmed(task, facts.forTask(task), iso(Date.now()))); } catch { return false; }
  }

  /**
   * An admitted job starts in the box the kernel got it: engine and authority are the row's, frozen at admission; the caller adds the prompt and the session to resume (`fullPrompt`: the first-turn prompt, used when no session resumes or a stored one is stale).
   * The start's verdict on the task's armed wait is taken here, inside the transaction that writes `job.started`, and picks the
   * dispatcher's notice variant: nothing before the launch read it, so a wait armed while the box was being got still counts.
   */
  function runAdmitted(id: string, run: Run) {
    const r = row(id);
    if (!r || r.state !== "admitted" || !r.authority) throw new JobError(409, "not-admitted", `job ${id} isn't waiting to start`);
    // A session keeps its own waits across its jobs (admission's `endWaits` keep), the wait's own due wake already says it is over
    // (dispatch's words), and a Steward's hold release is not the assignee's wait. Everything else a wake starts (a comment, a
    // notice) ends the armed wait it finds, and the answer tells its run to re-arm.
    const cause = (() => { try { return String((db.prepare("SELECT cause FROM wakes WHERE key = ?").get(r.wake) as { cause?: string } | undefined)?.cause ?? ""); } catch { return ""; } })();
    const waitEnded = r.profile !== "session" && !/^(wait|hold)(:|$)/.test(cause) && waitArmed(r.task);
    const chosen = waitEnded && run.noticePrompt ? { prompt: run.noticePrompt, ...(run.noticeFullPrompt ? { fullPrompt: run.noticeFullPrompt } : {}) } : {};
    const started = { ...run, ...chosen };
    // The row keeps the prompt the run actually starts with: `adoptRestart` re-runs a turn from it after a kernel restart, and a
    // rerun there must still carry the notice the start picked.
    db.prepare("UPDATE jobs SET full_prompt = ? WHERE id = ?").run(started.fullPrompt ?? started.prompt, id);
    start(id, started);
    return { ...view(row(id)!), ...(waitEnded ? { wait_ended: true } : {}) };
  }

  function adoptRestart(r: Record<string, any>): { resumed: boolean; restart: () => void } {
    const box = r.box ? (JSON.parse(r.box) as Box & { workspace?: string }) : undefined;
    return {
      resumed: r.resumed === 1,
      restart: () => {
        if (!box?.workspace) throw new JobError(409, "no-box", `job ${r.id} has no box to run again in`);
        // A row from before the full prompt was kept has nothing to run the turn again with: it ends as it would have.
        if (!r.full_prompt) throw new JobError(409, "no-full-prompt", `job ${r.id} kept no full prompt`);
        start(r.id, { box, worktree: box.workspace, prompt: r.full_prompt, label: r.identifier ?? r.id });
      },
    };
  }

  function start(id: string, { box, worktree, prompt, session, fullPrompt, label }: Run) {
    const r = row(id)!;
    const a = JSON.parse(r.authority) as { engine: string; model: string; effort: string; web: boolean; models?: string[]; api: "chat" | "responses" };
    const entry = readEngines(cfg)[a.engine];
    if (entry?.box !== true) throw new JobError(400, "not-a-box-engine", `the ${a.engine} engine doesn't run in an agent computer`);
    const engine: Engine = { kind: a.engine, model: a.model, effort: a.effort, ...(a.web === false ? { reads: true } : {}) };
    const resumed = Boolean(session && SESSION.test(session));
    const firstTurn = fullPrompt ?? r.full_prompt ?? prompt;
    const at = Date.now();
    const { logs } = ensureStateDirs(cfg.stateDir);
    // A retry is another run of the same job in the same box: its log (and its .exit beside it) must not be the last run's.
    const stem = join(logs, `${String(label).replace(/[^\w.-]/g, "_").slice(0, 60)}-${at}`);
    let logPath = `${stem}.log`;
    for (let n = 2; existsSync(`${logPath}.exit`) || existsSync(logPath); n++) logPath = `${stem}-${n}.log`;
    const jobDir = newJobDir(box.outDir);
    const built = buildJob({ cfg, engine, worktree, jobDir, sessionId: session, prompt, job: { agentId: r.agent, issueId: r.task, at }, box, boxWrap, models: a.models ?? [], api: a.api, budgetUsd: budget(id) });
    if (box.kube && !kube) throw new JobError(500, "no-hosted-runtime", `job ${id}'s box is a hosted one, and this kernel isn't hosted`);
    appendFileSync(logPath, `# ${new Date(at).toISOString()} ${engine.kind}${engine.model ? ` (${engine.model})` : ""} in box ${box.container} (${worktree})\n`);
    // The per-run sampler writes the box's top processes by RSS to the out folder every ~5 s, so a process that OOM-kills itself still left a record. No shell: skipped.
    startSampler(box, `${box.boxOut ?? "/aidenhq-out"}/${basename(jobDir)}`, boxExec).then((started) => {
      if (!started) appendFileSync(logPath, `# the memory sampler could not start (the box has no shell); a memory kill will name no process from it\n`);
    // ignore: the sampler is a diagnostic; the run goes on without it
    }).catch(() => {});
    const pid = spawnDetached(box.kube ? kube!.jobArgv(box, { jobDir, log: logPath, inBox: built.inBox, workdir: built.workdir }) : built.argv, logPath);
    // Running and its fact in one transaction; if they can't be written the run is stopped and the start fails.
    try {
      inTx(db, "job_start", () => {
        if (r.state === "admitted") queued(r);
        // `resumed`: a run restarted after a kernel reboot needs to know.
        db.prepare("UPDATE jobs SET pid = ?, log = ?, dir = ?, at = ?, box = ?, session = ?, resumed = ?, offset = 0, final = '', progress = '{}', usage = NULL, observing = ?, live_input = ?, state = 'running' WHERE id = ?")
          .run(pid, logPath, jobDir, at, JSON.stringify(box), resumed ? session! : null, resumed ? 1 : 0, observes(engine) ? 1 : 0, entry.live_input && !box.kube ? 1 : 0, id); // a hosted pod has no inbox route yet: comments wait for the next turn
        jobFact(r, "job.started");
      });
    } catch (e) {
      // ignore: the process is already gone; the start error is rethrown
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
    /** The workspace a dispatcher may have written into before a job starts (the code host's clone asks): an open task assigned now to an agent this module dispatches. */
    async workspace(module: string, taskId: unknown): Promise<{ task: string; workspace: string }> {
      if (!ID.test(String(taskId))) throw new JobError(400, "bad-request", "send {task}");
      const task = await cp.task(String(taskId));
      if (!task?.assigneeAgentId || !mayDispatch(module, String(task.assigneeAgentId))) throw new JobError(403, "not-your-task", `module ${module} doesn't dispatch task ${taskId}'s agent`);
      if (["done", "cancelled"].includes(String(task.status))) throw new JobError(409, "task-closed", `task ${taskId} is ${task.status}`);
      const ident = String(task.identifier ?? "");
      if (!ID.test(ident)) throw new JobError(400, "bad-task", `task ${taskId} has no identifier`);
      return { task: String(taskId), workspace: ident };
    },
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
    list: (module: string, f: { task: string } | { open: true }) => (("task" in f
      ? db.prepare("SELECT * FROM jobs WHERE module = ? AND task = ? ORDER BY at DESC").all(module, f.task)
      : db.prepare("SELECT * FROM jobs WHERE module = ? AND acked IS NULL ORDER BY at").all(module)) as Record<string, any>[]).map(view),
    ack(module: string, id: string) {
      const r = own(module, id);
      if (r.state === "admitted" || r.state === "running") throw new JobError(409, "job-live", `job ${id} is still ${r.state}`);
      db.prepare("UPDATE jobs SET acked = ? WHERE id = ? AND acked IS NULL").run(Date.now(), id);
      return view(row(id)!);
    },
    stop(module: string, id: string) {
      own(module, id);
      stopRunning({ job: id }, "");
      return view(row(id)!);
    },
    /**
     * Settles an ended job: the dispatcher's acknowledgement, written when the kernel itself must stop following it (a routine
     * range released past the grace still names it). A live job is refused like `ack`; a dispatcher already acked keeps its own.
     */
    settle(id: string) {
      const r = row(id);
      if (!r) return undefined;
      if (r.state === "admitted" || r.state === "running") throw new Error(`job ${id} is still ${r.state}`);
      db.prepare("UPDATE jobs SET acked = ? WHERE id = ? AND acked IS NULL").run(Date.now(), id);
      return view(row(id)!);
    },
    /** A followed run's turn state: `seen` when its engine reports turn boundaries itself (`turn` events), else asked-since-answered
     * (only meaningful for an engine that reports each result's cost); undefined for a run no watcher follows. */
    turnState: (id: string) => watchers.get(id)?.turnState(),
    stopRunning,
    input(module: string, id: string, text: string, from = "owner", comment?: string) {
      own(module, id);
      // `saw` (the newest comment read at each step) takes the comment only once the engine has stepped after it.
      const sent = watchers.get(id)?.send?.(String(text).slice(0, 65_536), String(from).slice(0, 100), comment) ?? false;
      return { sent };
    },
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
    /** Whether this job's own `task_finish` closed its task `done` (outcomes.ts reads it before dropping a closed task's reply). */
    selfFinishedOf(id: string): boolean {
      const r = db.prepare("SELECT self_finished FROM jobs WHERE id = ?").get(id) as { self_finished: number | null } | undefined; // as: a one-column row of the query above (`self_finished`), or none
      return r?.self_finished === 1;
    },
    detach() {
      for (const [, w] of watchers) w.stop();
      watchers.clear();
    },
    running: () => watchers.size,
  };
}
export type Jobs = ReturnType<typeof createJobs>;

export function admittedJob(db: DatabaseSync, id: string) {
  const r = db.prepare("SELECT agent, task, state, authority, identifier FROM jobs WHERE id = ? AND authority IS NOT NULL").get(id) as { agent: string; task: string; state: string; authority: string; identifier: string | null } | undefined;
  return r && { agent: r.agent, task: r.task, state: r.state, authority: JSON.parse(r.authority), identifier: r.identifier ?? "" };
}

/** A job's queue (from its wake's time) and binding, written with its first start, or its end if it couldn't start. A job deferred for want of a computer never had either. Call before the start rewrites `at`. */
export function queueFacts(db: DatabaseSync, fact: (f: { type: string; subject: string; version: string; at: string; actor: string; task: string; data: Record<string, unknown> }) => void, id: string, key: string) {
  const r = db.prepare("SELECT task, wake, at FROM jobs WHERE id = ?").get(id) as { task: string; wake: string | null; at: number } | undefined;
  if (!r?.wake) return;
  const w = db.prepare("SELECT at FROM wakes WHERE key = ?").get(r.wake) as { at: number } | undefined;
  fact({ type: "job.queued", subject: `job:${id}`, version: "queued", at: iso(r.at), actor: `agent:${key}`, task: r.task, data: { wake: r.wake, wake_at: iso(w?.at ?? r.at), agent: key } });
  fact({ type: "wake.bound", subject: `wake:${r.wake}`, version: `bound:${id}`, at: iso(r.at), actor: "kernel", task: r.task, data: { job: id } });
}
