// An agent's own run (ADR 0024): one turn of its harness (Codex, or Claude Code on the owner's plan) on its task's thread, in the
// task's workspace volume. The harness home lives on the volume, so the thread carries across runs (a plan thread's history is in
// the mounted login's folder); each run resets the home's instructions, config and skills,
// writes the handbook the kernel froze, brings the task's named repos and runs the turn. The volume is
// the state.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { type AgentSessionSpec, type ProgressFact, type SessionResult, TRIM_MARKER } from "../../launcher/protocol.ts";
import { forgetSession, installSkills, loadSession, runHarness, type Harness, type HarnessResult, type Inbox } from "./harness.ts";
import { BundleUnavailable, syncRepo } from "./clone.ts";
import { clip } from "./steps.ts";

/** What no run leaves for a later one. */
const RESET = ["AGENTS.md", "AGENTS.override.md", "skills", "config.toml", "auth.json", "hooks.json", "rules", "plugins", ".agents"];

/**
 * Codex's refusal to resume a thread its home has no record of: the turn reruns once on a
 * fresh thread with the full prompt, and nothing is reported.
 */
const STALE_SESSION = /no rollout found for thread id|No conversation found with session ID|failed to record rollout items: thread[^\n]*not found|write_stdin failed: Unknown process id/;
/** The log's diagnostic lines: Codex's stdout is its JSON stream, so a phrase there is text the run read, never Codex refusing a thread. */
const diagnostics = (log: string) => log.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("{"));
/** Codex could not compact the thread before sampling the model: a resumed turn cannot recover on it. */
const PRE_SAMPLING_COMPACT = /Failed to run pre-sampling compact/i;
const LOG_TAIL = 64 * 1024;
const exhausted = (r: HarnessResult) => r.contextOverflow === true;
/** The failed turn's thread cannot be resumed: the turn reruns once on a fresh thread. */
const unusable = (r: HarnessResult) => exhausted(r) || r.nonResumable === true;
/** The stderr diagnostic naming a pre-sampling compaction failure, clipped for the run's failure text. */
const compactionDiagnostic = (log: string): string | undefined => {
  const line = diagnostics(log).find((l) => PRE_SAMPLING_COMPACT.test(l));
  return line === undefined ? undefined : clip(line, 300);
};
const GENERIC_FAILURE = /^(?:the turn ended \S+|codex app-server exited \((?:\d+|null)\))$/;
/** A failure already naming the compaction stands; otherwise a specific rerun error keeps its own words before the diagnostic. */
const withCompaction = (final: string, compaction: string): string =>
  PRE_SAMPLING_COMPACT.test(final) ? final : final && !GENERIC_FAILURE.test(final) ? `${compaction}: ${final}` : compaction;

export type AgentRunOpts = {
  ws: string;
  in: string;
  out: string;
  token: string;
  harness: Harness;
  deadline: Date;
  abort: AbortSignal;
  progress(line: string): void;
  // Work the harness finished, apart from the runner's own words, and output from work still running: what the kernel's judge reads.
  step?(text: string): void;
  fact?(f: ProgressFact): void;
  log(chunk: string): void;
  bundle(repo: string, to: string, have?: string): Promise<void>;
  // The comments that arrive while the run runs (the kernel's `/input`), steered into the turn.
  inbox?: Inbox;
  // The turn's streamed text, on to the kernel's live preview (`kernelStream`).
  delta?(text: string): void;
};

/** Removes an entry without following a link; a folder installSkills left read-only goes too. */
function removeEntry(p: string) {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) return unlinkSync(p);
  writable(p);
  rmSync(p, { recursive: true, force: true });
}
function writable(dir: string) {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) writable(join(dir, e.name));
}

/** A folder of the runner's own on the volume: made if missing, refused if anything else (a link) stands there. */
function ownDir(p: string) {
  mkdirSync(p, { recursive: true, mode: 0o700 });
  if (!lstatSync(p).isDirectory()) throw new Error(`${p} is not a folder`);
}

/**
 * A file written whole via a random-suffixed temp name and `wx` (an existing file or link fails instead of being followed), then
 * renamed over: the home is the agent's to write, so a fixed name could be a planted link.
 */
function writeWhole(file: string, text: string) {
  for (let n = 0; ; n++) {
    const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(8).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST") || n >= 4) throw e;
    }
  }
}

/** The home's state for this run: reset, the frozen handbook as AGENTS.md, the agent's skills. */
function prepareHome(home: string, handbook: string, skillsFrom: string, skills: string[]) {
  ownDir(dirname(home));
  ownDir(home);
  for (const f of RESET) removeEntry(join(home, f));
  writeWhole(join(home, "AGENTS.md"), handbook);
  installSkills(home, skillsFrom, skills);
}

/**
 * The note for a repository that has instructions of its own at its root: the run's folder is /workspace, so the harness
 * never reads them unless the agent looks. Nothing when the repo has neither `AGENTS.md` nor `CLAUDE.md`.
 */
export function repoInstructions(repo: string, dest: string): string | undefined {
  const files = (existsSync(join(dest, "AGENTS.override.md")) ? ["AGENTS.override.md", "CLAUDE.md"] : ["AGENTS.md", "CLAUDE.md"]).filter((f) => existsSync(join(dest, f)));
  return files.length ? `\`${repo}\` at ${dest} has its own instructions: read ${files.map((f) => `${dest}/${f}`).join(" and ")} first; a nested AGENTS.md applies to its folder.` : undefined;
}

/**
 * A named repo in the workspace (clone.ts `syncRepo`). The notes for the run: where it landed when that is anything but
 * /workspace/<name> (the prompt says each repo is at <name>), why it can't be brought at all, and the repo's own instructions.
 */
async function bringRepo(repo: string, o: AgentRunOpts): Promise<string[]> {
  const name = repo.split("/")[1] ?? "";
  try {
    const { dest } = await syncRepo(repo, { ws: o.ws, out: o.out, bundle: o.bundle });
    const elsewhere = dest === join(o.ws, name) ? undefined : `\`${repo}\` is named in the task and cloned at ${dest}, not ${join(o.ws, name)}, which is another repository's or a file.`;
    return [elsewhere, repoInstructions(repo, dest)].filter((n) => n !== undefined);
  } catch (e) {
    if (e instanceof BundleUnavailable) throw e;
    return [`\`${repo}\` is named in the task but couldn't be cloned into your workspace (${(e instanceof Error ? e.message : String(e)).slice(0, 200)}).`];
  }
}

/** How long a box waits for the launcher's listener to accept a connection at all before its run ends: a host firewall's drop. */
const UNREACHABLE_MS = 60_000;
/** The box never reached the launcher's listener (most often a host firewall drops it): its result says so, and the kernel ends the run as such. */
export class ListenerUnreachable extends Error {}

/** Whether `url`'s host accepts a TCP connection within `ms`: a listener that answers nothing yet (the kernel restarting) still does. */
function connects(url: string, ms: number): Promise<boolean> {
  const u = new URL(url);
  return new Promise((ok) => {
    const s = createConnection({ host: u.hostname, port: Number(u.port) || (u.protocol === "https:" ? 443 : 80) });
    const done = (v: boolean) => (s.destroy(), ok(v));
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/**
 * Waits until the launcher's listener at `url` accepts a connection, before anything the run does goes through it (bundles, tools,
 * the model). One that never does within `windowMs` is a host firewall or a launcher that is down, not a slow kernel: the run ends
 * at once, never at its deadline.
 */
export async function listenerReachable(url: string, o: { deadline: Date; abort: AbortSignal; windowMs?: number }): Promise<void> {
  const window = Date.now() + (o.windowMs ?? UNREACHABLE_MS);
  const deadline = o.deadline.getTime();
  // A stop or the run's own deadline ends the wait as what it is; only the window running out is the listener's.
  const ended = () => {
    if (o.abort.aborted) throw new Error("the run was stopped before it reached the server");
    if (Date.now() >= deadline) throw new Error("the run's deadline passed before it reached the server");
  };
  for (;;) {
    ended();
    const ok = await connects(url, Math.max(1, Math.min(5_000, window - Date.now(), deadline - Date.now())));
    ended();
    if (ok) return;
    if (Date.now() >= window) throw new ListenerUnreachable(`this run's computer could not connect to AidenHQ's listener at ${url}`);
    await new Promise((ok) => setTimeout(ok, Math.max(0, Math.min(1000, window - Date.now(), deadline - Date.now()))));
  }
}

/**
 * Waits until the kernel serves this box's tools. It answers 503 until the run's attempt waits on the box (a box can boot
 * first), and Codex never retries its MCP start, so a turn started earlier would run without its tools.
 */
export async function mcpReady(url: string, token: string, o: { deadline: Date; abort: AbortSignal; progress(line: string): void }): Promise<void> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aidenhq-runner", version: "1" } } });
  for (let said = false; ; said = true) {
    if (o.abort.aborted) throw new Error("the run was stopped before its tools were served");
    const left = o.deadline.getTime() - Date.now();
    if (left <= 0) throw new Error("the kernel never served this run's tools");
    // Each ask is bounded by the run's deadline and its stop, so one that never answers cannot outlive either.
    const signal = AbortSignal.any([o.abort, AbortSignal.timeout(Math.min(left, 30_000))]);
    const r = await fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body, signal }).catch(() => undefined);
    await r?.body?.cancel();
    if (r && r.status !== 503) {
      if (!r.ok) throw new Error(`the kernel refused this run's tools (${r.status})`);
      return;
    }
    if (!said) o.progress("waiting for the run's tools");
    await new Promise((ok) => setTimeout(ok, 1000));
  }
}

export async function runAgent(spec: AgentSessionSpec, o: AgentRunOpts): Promise<SessionResult> {
  let resumed = false;
  // Each harness its own home: a thread one wrote never resumes on the other.
  const home = join(o.ws, ".aidenhq", spec.harness);
  let harness: HarnessResult = { exit: "failed", final: "", session: null };
  let why: string | undefined;
  let unreachable = false;
  // The comments the turn read, across a stale rerun and a reconnect: the result says which.
  const steered: string[] = [];
  const raw = o.inbox;
  // What each attempt was handed and read, so a fresh retry also sees the comments the interrupted turn read.
  const seen = new Map<string, string>();
  const readInAttempt: string[] = [];
  const inbox: Inbox | undefined = raw && {
    async poll(signal) {
      const got = await raw.poll(signal);
      for (const c of got) seen.set(c.id, c.text);
      return got;
    },
    async read(ids) {
      await raw.read(ids);
      steered.push(...ids);
      readInAttempt.push(...ids);
    },
    rotated: () => raw.rotated(),
  };
  try {
    prepareHome(home, spec.handbook, join(o.in, "skills"), spec.skills);
    // Codex runs in the workspace, which is no repository: instructions left at its root (by an earlier run) would load
    // beside the frozen handbook, so none stays there. A repo's own AGENTS.md, in its folder, applies as Codex means it to.
    for (const f of ["AGENTS.md", "AGENTS.override.md"]) removeEntry(join(o.ws, f));
    // The kernel's own notes (the push policy) lead, then each repo's notes: cloned elsewhere, not brought, or holding instructions of its own.
    const notes: string[] = [...spec.notes];
    // A volume trimmed when its task closed (launcher kinds.ts TRIM_SCRIPT): the dependencies are gone, the checkouts are not.
    const trimmed = join(o.ws, TRIM_MARKER);
    if (existsSync(trimmed)) {
      notes.push("Dependencies, package caches and build output were removed from this workspace when the task closed; install them again with the repo's package manager before building or testing.");
    }
    await listenerReachable(spec.kernelUrl, o);
    for (const repo of spec.repos) {
      o.progress(`bringing ${repo}`);
      notes.push(...(await bringRepo(repo, o)));
    }
    // What the kernel has to say leads the turn's prompt, the full one and the resumed one alike.
    const withNotes = (text: string) => (notes.length ? `(Kernel note: ${notes.join(" ")})\n\n${text}` : text);
    const full = withNotes(spec.fullPrompt ?? spec.prompt);
    await mcpReady(spec.kernelUrl, o.token, o);
    // A fresh thread forgets the old one first, so a start that fails never leaves it to be resumed by the next run.
    if (spec.fresh && !spec.replaced) forgetSession(home);
    const resume = loadSession(home);
    // The kernel expects this run to resume a thread the volume no longer holds: its earlier turns' reads must be handed again.
    if (!resume && !spec.fresh) await raw?.rotated();
    let tail = "";
    const attempt = (from: string | null, prompt: string) => {
      tail = "";
      readInAttempt.length = 0;
      resumed = from !== null;
      return runHarness(o.harness, spec, {
        workdir: o.ws, stateDir: home, resume: from, prompt, deadline: o.deadline, token: o.token, abort: o.abort, progress: o.progress,
        ...(o.step ? { step: o.step } : {}), ...(o.fact ? { fact: o.fact } : {}), ...(inbox ? { inbox } : {}), ...(o.delta ? { delta: o.delta } : {}),
        log: (chunk) => {
          o.log(chunk);
          tail = (tail + chunk).slice(-LOG_TAIL);
        },
      });
    };
    harness = await attempt(resume, resume ? withNotes(spec.prompt) : full);
    rmSync(trimmed, { force: true });
    if (harness.exit === "failed" && !o.abort.aborted) {
      const overflow = exhausted(harness);
      const nonResumable = harness.nonResumable === true;
      const stale = resume && !harness.interrupted ? STALE_SESSION.test(harness.final) || diagnostics(tail).some((l) => STALE_SESSION.test(l)) : false;
      const compacted = !harness.interrupted ? compactionDiagnostic(tail) : undefined;
      const fresh = overflow || nonResumable || compacted !== undefined;
      if (resume && (stale || fresh) && !(fresh && spec.plan)) {
        const replay = [...new Set(readInAttempt)].map((id) => seen.get(id)).filter((text): text is string => text !== undefined);
        o.progress(stale ? "thread not found: the turn runs again on a fresh thread"
          : overflow ? "thread ran out of room: the turn runs again on a fresh thread"
          : compacted !== undefined ? "thread could not compact: the turn runs again on a fresh thread"
          : "the response hit its output limit: the turn runs again on a fresh thread");
        forgetSession(home);
        await raw?.rotated();
        const prior = harness;
        harness = await attempt(null, replay.length ? `${full}\n\n(Comments this turn read before it stopped:\n${replay.join("\n\n")})` : full);
        if (harness.exit === "failed" && unusable(harness)) {
          forgetSession(home);
          harness = { ...harness, session: null };
        }
        const rerunCompacted = compactionDiagnostic(tail);
        const compaction = rerunCompacted ?? compacted;
        if (harness.exit === "failed" && compaction !== undefined) {
          harness = { ...harness, final: withCompaction(harness.final, compaction) };
          if (rerunCompacted !== undefined) {
            forgetSession(home);
            harness = { ...harness, session: null };
          }
        }
        harness = {
          ...harness,
          ...(prior.steps === undefined && harness.steps === undefined ? {} : { steps: (prior.steps ?? 0) + (harness.steps ?? 0) }),
          ...(prior.commands?.length || harness.commands?.length ? { commands: [...(prior.commands ?? []), ...(harness.commands ?? [])].sort((a, b) => b.ms - a.ms).slice(0, 20) } : {}),
        };
      } else if (fresh) {
        // A fresh thread that ran out of room, ended incomplete or could not compact, or a plan run (which would get its whole budget again in the same run), starts fresh next time.
        forgetSession(home);
        harness = { ...harness, session: null, ...(compacted === undefined ? {} : { final: withCompaction(harness.final, compacted) }) };
      }
    }
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
    unreachable = e instanceof ListenerUnreachable;
  }
  const stopped = o.abort.aborted;
  const exit = stopped ? "stopped" : why !== undefined || harness.exit === "failed" ? "harness_failed" : harness.exit;
  if (exit === "harness_failed") why ??= harness.interrupted ? "the turn was interrupted" : harness.final.slice(0, 2000) || "the harness failed";
  return {
    exit, final: harness.final, harnessSession: harness.session, steered, ...(harness.steps === undefined ? {} : { steps: harness.steps }), ...(harness.commands?.length ? { commands: harness.commands } : {}), ...(why === undefined ? {} : { why }), ...(harness.error === undefined ? {} : { harnessError: harness.error }),
    ...(harness.interrupted && !stopped ? { interrupted: true as const } : {}), ...(harness.costUsd === undefined ? {} : { costUsd: harness.costUsd }), ...(harness.resetAt === undefined ? {} : { resetAt: harness.resetAt }), resumed,
    ...(unreachable && !stopped ? { unreachable: true as const } : {}),
  };
}
