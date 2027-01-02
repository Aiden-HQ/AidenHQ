import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { KERNEL_ANSWER, KERNEL_WAIT_MS, redactTokens, SANDBOX_ENDED, type ProgressFact, type SessionSpec } from "../../launcher/protocol.ts";
import { awakeNow } from "./clock.ts";
import { killGroup } from "./proc.ts";
import { clip } from "./steps.ts";

export type HarnessOpts = {
  workdir: string;
  stateDir: string;
  resume: string | null;
  prompt: string;
  deadline: Date;
  // Never read from process.env by an adapter: the one credential a box has.
  token: string;
  abort: AbortSignal;
  progress(line: string): void;
  log(chunk: string): void;
  // stderr chunks from the harness process, separately from its stdout stream.
  stderr?(chunk: string): void;
  // Work the harness finished (a command, an edit, a successful tool call, a message): what the kernel's progress judge reads.
  step?(text: string): void;
  // A liveness fact (finished work, or output from work still running): progress.jsonl's contract.
  fact?(f: ProgressFact): void;
  // An agent run's inbox (ADR 0024): the comments that arrive while it runs, for a harness that can steer its turn.
  inbox?: Inbox;
  // The turn's agent-message text as it streams, for the kernel's live preview; never kept.
  delta?(text: string): void;
};
/** `poll` answers the comments not yet read, held open a while for one to arrive; `read` says which the turn has read; `rotated` says the resumed thread was replaced by a fresh one. */
export type Inbox = { poll(signal: AbortSignal): Promise<{ id: string; text: string }[]>; read(ids: string[]): Promise<void>; rotated(): Promise<void> };
// `steps`: the work a Codex turn did in its box (commands, file changes, web searches), never its MCP calls (the kernel counts those).
// `resetAt`: when the plan limit a failed Claude Code turn met resets.
// `contextOverflow`: the harness classified a failed turn as terminal context-window exhaustion (never a retryable notification):
// the agent may start a fresh thread, and a failure that keeps the session despite overflow wording does not set it.
// `nonResumable`: the harness classified the failed turn's thread as unusable (the model's output-token limit ended it): the
// agent forgets the saved session and reruns the turn once on a fresh thread.
// `preSamplingCompact`: the failed turn's stderr diagnostic saying Codex could not compact the thread before sampling: the
// thread cannot be resumed and the agent reruns the turn once on a fresh thread.
// `interrupted`: the turn ended interrupted with no error (Codex cancelled it when steered): the thread is saved for resume.
// `interim`: `final` came before the turn's last call, with no message after it.
// `preTurn`: the run failed before `turn/start`, so the prompt never reached the model and a connection retry sends it again.
export type HarnessResult = { exit: "done" | "timeout" | "failed"; final: string; session: string | null; costUsd?: number; error?: string; steps?: number; commands?: { cmd: string; at: string; ms: number; exit: number | null }[]; resetAt?: string; contextOverflow?: true; nonResumable?: true; preSamplingCompact?: string; interrupted?: true; interim?: true; preTurn?: true };
export type Harness = { name: "codex" | "claude"; run(spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> };

// A model refusing a thread because it no longer fits its context window: Codex's `contextWindowExceeded`, the provider code
// `context_length_exceeded`, or maximum-context wording. Generic request and transient failures do not match.
const CONTEXT_OVERFLOW = /context(?:_|-|\s)*(?:window|length)(?:_|-|\s)*(?:limit(?:_|-|\s)*)?exceed(?:ed|s)?|ran out of room in the model'?s context window|prompt is too long|(?:maximum|max)[\s-]+context[\s-]+(?:length|window)|prompt exceeded the maximum context budget|exceed(?:ed|s)?\s+(?:(?:a|the|this)\s+)?(?:model'?s\s+|model\s+)?context[\s-]+(?:window|length)/i;
export const contextOverflow = (said: string): boolean => CONTEXT_OVERFLOW.test(said);

// An adapter writes the session id here the moment it knows it, so the next run on the volume resumes the thread.
const SESSION_FILE = "aidenhq-session";
export function saveSession(stateDir: string, id: string) {
  const f = join(stateDir, SESSION_FILE);
  rmSync(`${f}.tmp`, { force: true });
  writeFileSync(`${f}.tmp`, id, { flag: "wx" });
  renameSync(`${f}.tmp`, f);
}
/** The marker goes (a link there included, never followed): the next run starts a fresh session. */
export const forgetSession = (stateDir: string) => rmSync(join(stateDir, SESSION_FILE), { force: true });
// Written on the agent's own volume: read only through a descriptor that never follows a link (on the plan one could reach
// the login), small, holding a session id; written by replacing the marker, so a link left there is never written through.
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
export function loadSession(stateDir: string): string | null {
  let fd: number;
  try {
    fd = openSync(join(stateDir, SESSION_FILE), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    // ignore: no marker (or a link) is no session to resume
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(1024);
    const id = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8").trim();
    return SESSION_ID.test(id) ? id : null;
  } finally {
    closeSync(fd);
  }
}

export const redact = redactTokens;

/** A log sink that redacts whole lines: a token split across two chunks is still found. `end()` writes the last partial line. */
export function lineSink(write: (s: string) => void) {
  let buf = "";
  return {
    write(chunk: string) {
      buf += chunk;
      const nl = buf.lastIndexOf("\n");
      if (nl < 0) return;
      write(redact(buf.slice(0, nl + 1)));
      buf = buf.slice(nl + 1);
    },
    end() {
      if (buf) write(redact(buf));
      buf = "";
    },
  };
}

/** A turn's liveness facts to the run: its fact sink when it has one, else each finished step as a step (or plain progress). */
export function report(o: HarnessOpts, facts: ProgressFact[]) {
  const step = o.step ?? o.progress;
  for (const f of facts) {
    if (o.fact) o.fact(f);
    else if (f.step) step(f.line);
  }
}

export const isHarness = (x: unknown): x is Harness => typeof x === "object" && x !== null && "run" in x && typeof x.run === "function" && "name" in x;

const KILL_GRACE_MS = 10_000;

// A child process for an adapter: its own process group, killed at the deadline or on abort. Output lines go to `onLine`.
export function startProcess(argv: string[], o: HarnessOpts & { cwd: string; env: NodeJS.ProcessEnv; onLine(line: string): void }) {
  const [cmd = "", ...args] = argv;
  const child: ChildProcess = spawn(cmd, args, { cwd: o.cwd, env: o.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  let timedOut = false;
  let killer: ReturnType<typeof setTimeout> | undefined;
  // SIGTERM, then SIGKILL to the group after a grace: a harness that ignores the first still ends.
  const stop = () => {
    killGroup(child.pid, "SIGTERM");
    killer ??= setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
  };
  const timer = setTimeout(() => ((timedOut = true), stop()), Math.max(0, o.deadline.getTime() - awakeNow()));
  o.abort.addEventListener("abort", stop, { once: true });
  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (d: string) => {
    o.log(d);
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      o.onLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (d: string) => {
    o.log(d);
    o.stderr?.(d);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killer);
      resolve(code);
    });
  });
  return { child, exited, timedOut: () => timedOut };
}

// The parent agent's skills, read-only, in the harness home's skills folder (both harnesses read it from there).
export function installSkills(stateDir: string, from: string, names: string[]) {
  for (const name of names) {
    const src = join(from, name);
    if (!existsSync(src)) continue;
    const dest = join(stateDir, "skills", name);
    mkdirSync(join(stateDir, "skills"), { recursive: true });
    cpSync(src, dest, { recursive: true });
    chmodSync(dest, 0o555);
  }
}

const CONNECTION = /ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|MCP client .* timed out|socket|connection|fetch failed|network|503|stream disconnected|error sending request/i;
const CONTINUE = "You were interrupted by a restart. Your working tree is as you left it. Continue the task where you left off.";
/** Codex could not compact the thread before sampling the model: a resumed turn cannot recover on it. */
export const PRE_SAMPLING_COMPACT = /Failed to run pre-sampling compact/i;
const STDERR_TAIL = 64 * 1024;
export const MCP_ASK_MS = KERNEL_WAIT_MS + 10_000;
const KernelUnreachable = z.object({ error: z.object({ type: z.literal("kernel_unreachable"), message: z.string().min(1) }) });
/** The stderr diagnostic line naming a pre-sampling compaction failure, clipped for the run's failure text. */
const compactionDiagnostic = (stderr: string): string | undefined => {
  const line = stderr.split("\n").map((l) => l.trim()).find((l) => l && PRE_SAMPLING_COMPACT.test(l));
  return line === undefined ? undefined : clip(line, 300);
};

// The listener can be gone for minutes (an upgrade). The adapter's own retry config rides most of that; when a turn still fails
// with a connection-class error, the session resumes once the listener answers, a few times at most.
export async function runHarness(h: Harness, spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> {
  // stderr is tracked per invocation: a compaction failure must be classified before the connection retry loop decides to resume.
  const once = async (opts: HarnessOpts): Promise<HarnessResult> => {
    let stderr = "";
    const r = await h.run(spec, {
      ...opts,
      stderr: (chunk) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL);
        opts.stderr?.(chunk);
      },
    });
    if (r.exit !== "failed" || r.interrupted) return r;
    const compaction = compactionDiagnostic(stderr);
    return compaction === undefined ? r : { ...r, preSamplingCompact: compaction };
  };
  let current = o;
  let r = await once(current);
  // A plan session calls Anthropic, not the listener, and a new CLI process would get its whole budget again: no retry.
  // A failure before turn/start never handed the prompt to the model, so its retry repeats the most recent attempt's prompt on its thread.
  for (let tries = 0; tries < 3 && !spec.plan && r.exit === "failed" && !r.interrupted && CONNECTION.test(r.final) && !r.preSamplingCompact && !o.abort.aborted && (r.preTurn === true || r.session !== null); tries++) {
    o.progress("waiting for the model listener");
    if ((await listenerAnswers(spec.kernelUrl, o)) !== "up") break;
    if (r.preTurn === true) {
      try {
        await mcpReady(spec.kernelUrl, o.token, o);
      } catch {
        break;
      }
    }
    const before = r.commands ?? [];
    const next = r.preTurn === true ? current : r.session !== null ? { ...current, resume: r.session, prompt: CONTINUE } : null;
    if (next === null) break;
    current = next;
    r = await once(current);
    // Each invocation times its own commands; the run's result keeps the slowest of them all.
    if (before.length) r = { ...r, commands: [...before, ...(r.commands ?? [])].sort((a, b) => b.ms - a.ms).slice(0, 20) };
  }
  return r;
}

async function listenerAnswers(kernelUrl: string, o: HarnessOpts): Promise<"up" | "ended" | "gone"> {
  while (!o.abort.aborted && awakeNow() < o.deadline.getTime()) {
    // Any answer the kernel itself gave means the listener is back, a refusal too, except that this box's session is over; a proxy's
    // or the launcher's own answer is not the kernel.
    const said = await fetch(`${kernelUrl}/api/v1/models`, { headers: { authorization: `Bearer ${o.token}` }, signal: AbortSignal.timeout(10_000) }).then(
      async (r) => {
        const body = await r.text().catch(() => "");
        // A 503 is the kernel saying "not yet" (its work item between runs, its model list loading): keep asking.
        if (!r.headers.has(KERNEL_ANSWER) || r.status === 503) return "gone" as const;
        return r.status === 410 && body.includes(SANDBOX_ENDED) ? ("ended" as const) : ("up" as const);
      },
      () => "gone" as const,
    );
    if (said !== "gone") return said;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return "gone";
}

/**
 * Waits until the kernel serves this box's tools. It answers 503 until the run's attempt waits on the box (a box can boot
 * first), and Codex never retries its MCP start, so a turn started earlier would run without its tools.
 */
export async function mcpReady(url: string, token: string, o: { deadline: Date; abort: AbortSignal; progress(line: string): void }): Promise<void> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aidenhq-runner", version: "1" } } });
  for (let said = false; ; said = true) {
    if (o.abort.aborted) throw new Error("the run was stopped before its tools were served");
    const left = o.deadline.getTime() - awakeNow();
    if (left <= 0) throw new Error("the kernel never served this run's tools");
    // Outwait the launcher's hold so its terminal 502 reaches this check instead of aborting as another retry.
    const signal = AbortSignal.any([o.abort, AbortSignal.timeout(Math.min(left, MCP_ASK_MS))]);
    const r = await fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body, signal }).catch(() => undefined);
    if (r && r.status !== 503) {
      if (!r.ok) {
        const said = await r.text().catch(() => "");
        let parsed: unknown;
        try {
          parsed = JSON.parse(said);
        } catch {
          parsed = undefined;
        }
        const unreachable = r.status === 502 && !r.headers.has(KERNEL_ANSWER) ? KernelUnreachable.safeParse(parsed) : undefined;
        if (unreachable?.success) throw new Error(unreachable.data.error.message);
        throw new Error(`the kernel refused this run's tools (${r.status})`);
      }
      await r.body?.cancel().catch(() => undefined);
      return;
    }
    await r?.body?.cancel().catch(() => undefined);
    if (!said) o.progress("waiting for the run's tools");
    await new Promise((ok) => setTimeout(ok, 1000));
  }
}
