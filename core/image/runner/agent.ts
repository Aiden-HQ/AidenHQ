// An agent's own run (ADR 0024): one turn of its harness (Codex, or Claude Code on the owner's plan) on its task's thread, in the
// task's workspace volume. The harness home lives on the volume, so the thread carries across runs (a plan thread's history is in
// the mounted login's folder); each run resets the home's instructions, config and skills (legacy engine-codex's and
// engine-claude's `reset`), writes the handbook the kernel froze, brings the task's named repos and runs the turn. No setup,
// services, evidence or checkpoint: the volume is the state.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type AgentSessionSpec, type ProgressFact, SANDBOX_ENDED, type SessionResult, TRIM_MARKER } from "../../launcher/protocol.ts";
import { forgetSession, installSkills, loadSession, runHarness, type Harness, type HarnessResult, type Inbox } from "./harness.ts";
import { git, run } from "./proc.ts";

/** What no run leaves for a later one (legacy modules/engine-codex/module.yaml `reset`, a superset of engine-claude's). */
const RESET = ["AGENTS.md", "AGENTS.override.md", "skills", "config.toml", "auth.json", "hooks.json", "rules", "plugins", ".agents"];

/**
 * Codex's refusal to resume a thread its home has no record of (legacy kernel/src/jobs.ts STALE_SESSION): the turn reruns once on a
 * fresh thread with the full prompt, and nothing is reported.
 */
const STALE_SESSION = /no rollout found for thread id|No conversation found with session ID|failed to record rollout items: thread[^\n]*not found|write_stdin failed: Unknown process id/;
/** The log's diagnostic lines: Codex's stdout is its JSON stream, so a phrase there is text the run read, never Codex refusing a thread. */
const diagnostics = (log: string) => log.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("{"));
const LOG_TAIL = 64 * 1024;

/** The kernel couldn't send a bundle now (unreachable, a 5xx): the run fails. Any other failure to bring a repo is a note to the run. */
export class BundleUnavailable extends Error {}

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

/** How long streamed text gathers before it goes to the kernel in one post, and the most one post carries. */
const STREAM_MS = 250;
const STREAM_CHARS = 16_000;
/**
 * The kernel's live preview of this run (`POST /stream`): text gathers for a moment and goes in order, one post at a time. A post
 * that fails is dropped: the preview is never the record (the run's final words are).
 */
export function kernelStream(url: string, token: string): { delta(text: string): void; end(): Promise<void> } {
  let held = "";
  let sending: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = async () => {
    timer = undefined;
    if (sending || !held) return;
    let done!: () => void;
    sending = new Promise((ok) => (done = ok));
    const text = held.slice(0, STREAM_CHARS);
    held = held.slice(text.length);
    try {
      const res = await fetch(`${url}/stream`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(5_000) });
      await res.body?.cancel();
    } catch {
      // ignore: a lost preview post is only a gap in the preview
    } finally {
      sending = undefined;
      done();
      if (held) timer ??= setTimeout(() => void send(), STREAM_MS);
    }
  };
  return {
    delta(text) {
      held += text;
      timer ??= setTimeout(() => void send(), STREAM_MS);
    },
    // What is still held goes now, before the run's result is written (the runner exits right after); a few seconds at most.
    async end() {
      const until = Date.now() + 3_000;
      while ((held || sending) && Date.now() < until) {
        clearTimeout(timer);
        timer = undefined;
        await (sending ?? send());
      }
    },
  };
}

const Comments = z.object({ comments: z.array(z.object({ id: z.string(), text: z.string() })) });
/** The kernel's inbox for this box (`GET /input`, held open; `POST /input/ack`), as the box's one credential reaches it. */
export function kernelInbox(url: string, token: string): Inbox {
  const headers = { authorization: `Bearer ${token}` };
  return {
    async poll(signal) {
      const res = await fetch(`${url}/input?wait=20`, { headers, signal });
      if (!res.ok) {
        const said = await res.text().catch(() => "");
        // This box's session is over: no comment can come; the poll waits out the run's stop instead of asking again.
        if (res.status === 410 && said.includes(SANDBOX_ENDED)) {
          await new Promise<void>((ok) => (signal.aborted ? ok() : signal.addEventListener("abort", () => ok(), { once: true })));
          return [];
        }
        throw new Error(`the kernel answered ${res.status}`);
      }
      return Comments.parse(await res.json()).comments;
    },
    async read(ids) {
      const res = await fetch(`${url}/input/ack`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ ids }), signal: AbortSignal.timeout(5_000) });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`the kernel answered ${res.status}`);
    },
  };
}

/** Removes an entry without following a link (legacy kernel/src/sandbox.ts removeEntry); a folder installSkills left read-only goes too. */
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
 * renamed over (legacy kernel/src/boxes.ts writeWhole): the home is the agent's to write, so a fixed name could be a planted link.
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

const ORIGINS = ["aidenhq://", "https://github.com/", "git@github.com:", "ssh://git@github.com/"];
async function originIs(dir: string, repo: string): Promise<boolean> {
  const r = await run(["git", "-C", dir, "config", "--get-all", "remote.origin.url"]);
  const url = (r.stdout.split("\n")[0] ?? "").trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
  return r.code === 0 && ORIGINS.some((p) => url === p + repo.toLowerCase());
}

/**
 * A named repo in the workspace (legacy `aidenhq clone`, services/computer/image/bin/aidenhq): its clone at /workspace/<name> (or
 * <org>--<name>) whose origin is this repo gets the default branch fetched into origin/<branch>, never touching the agent's own
 * branches or files; with none, a full clone is made beside it and renamed into place. The kernel note for the run when it lands
 * at anything but /workspace/<name> (the prompt says each repo is at <name>), or when it can't be brought at all.
 */
async function syncRepo(repo: string, o: AgentRunOpts): Promise<string | undefined> {
  const [org = "", name = ""] = repo.split("/");
  const there = [name, `${org}--${name}`].map((d) => join(o.ws, d)).filter((d) => existsSync(join(d, ".git")));
  let have: string | undefined;
  for (const d of there) if (!have && (await originIs(d, repo))) have = d;
  // A folder of that name taken (another org's repo of the same name): the clone goes to <org>--<name>.
  const dest = have ?? [name, `${org}--${name}`].map((d) => join(o.ws, d)).find((d) => !existsSync(d));
  if (!dest) return `\`${repo}\` is named in the task but couldn't be cloned into your workspace (${join(o.ws, name)} and ${join(o.ws, `${org}--${name}`)} are taken by other repositories or files).`;
  const misplaced = dest === join(o.ws, name) ? undefined : `\`${repo}\` is named in the task and cloned at ${dest}, not ${join(o.ws, name)}, which is another repository's or a file.`;
  const file = join(o.out, `repo-${createHash("sha1").update(repo).digest("hex").slice(0, 8)}.bundle`);
  try {
    if (have) {
      // What origin already holds, never the agent's HEAD: a local commit is one the kernel doesn't have.
      const known = await git(have, ["for-each-ref", "--count=1", "--format=%(objectname)", "refs/remotes/origin/"]).catch(() => "");
      await o.bundle(repo, file, known || undefined);
      await git(have, ["fetch", "--quiet", "--no-tags", file, "+refs/heads/*:refs/remotes/origin/*"]);
      return misplaced;
    }
    await o.bundle(repo, file);
    // origin has no transport (writes go through the kernel); set before the clone is moved into place.
    const part = mkdtempSync(join(o.ws, `.${name}.cloning-`));
    try {
      await git(o.ws, ["clone", "--quiet", file, part]);
      await git(part, ["remote", "set-url", "origin", `aidenhq://${repo}`]);
      renameSync(part, dest);
    } catch (e) {
      rmSync(part, { recursive: true, force: true });
      throw e;
    }
    return misplaced;
  } catch (e) {
    if (e instanceof BundleUnavailable) throw e;
    return `\`${repo}\` is named in the task but couldn't be cloned into your workspace (${(e instanceof Error ? e.message : String(e)).slice(0, 200)}).`;
  } finally {
    rmSync(file, { force: true });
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
  // The comments the turn read, across a stale rerun and a reconnect: the result says which.
  const steered: string[] = [];
  const raw = o.inbox;
  const inbox: Inbox | undefined = raw && {
    poll: (signal) => raw.poll(signal),
    async read(ids) {
      await raw.read(ids);
      steered.push(...ids);
    },
  };
  try {
    prepareHome(home, spec.handbook, join(o.in, "skills"), spec.skills);
    // Codex runs in the workspace, which is no repository: instructions left at its root (by an earlier run) would load
    // beside the frozen handbook, so none stays there. A repo's own AGENTS.md, in its folder, applies as Codex means it to.
    for (const f of ["AGENTS.md", "AGENTS.override.md"]) removeEntry(join(o.ws, f));
    // The kernel's own notes (the push policy) lead, then each repo's note: cloned elsewhere, or not brought (legacy kernel/src/boxes.ts).
    const notes: string[] = [...spec.notes];
    // A volume trimmed when its task closed (launcher kinds.ts TRIM_SCRIPT): the dependencies are gone, the checkouts are not.
    const trimmed = join(o.ws, TRIM_MARKER);
    if (existsSync(trimmed)) {
      notes.push("Dependencies, package caches and build output were removed from this workspace when the task closed; install them again with the repo's package manager before building or testing.");
    }
    for (const repo of spec.repos) {
      o.progress(`bringing ${repo}`);
      const said = await syncRepo(repo, o);
      if (said) notes.push(said);
    }
    // Legacy kernel/src/boxes.ts: what the kernel has to say leads the turn's prompt, the full one and the resumed one alike.
    const withNotes = (text: string) => (notes.length ? `(Kernel note: ${notes.join(" ")})\n\n${text}` : text);
    const full = withNotes(spec.fullPrompt ?? spec.prompt);
    await mcpReady(spec.kernelUrl, o.token, o);
    // A fresh thread forgets the old one first, so a start that fails never leaves it to be resumed by the next run.
    if (spec.fresh && !spec.replaced) forgetSession(home);
    const resume = loadSession(home);
    let tail = "";
    const attempt = (from: string | null, prompt: string) => {
      tail = "";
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
    const stale = (r: HarnessResult) => STALE_SESSION.test(r.final) || diagnostics(tail).some((l) => STALE_SESSION.test(l));
    if (resume && harness.exit === "failed" && !o.abort.aborted && stale(harness)) {
      o.progress("thread not found: the turn runs again on a fresh thread");
      forgetSession(home);
      harness = await attempt(null, full);
    }
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }
  const stopped = o.abort.aborted;
  const exit = stopped ? "stopped" : why !== undefined || harness.exit === "failed" ? "harness_failed" : harness.exit;
  if (exit === "harness_failed") why ??= harness.final.slice(0, 2000) || "the harness failed";
  return {
    exit, base: "", head: null, dirty: false, commits: 0, diffstat: { files: 0, added: 0, removed: 0 }, final: harness.final, evidence: [], checkpoint: 0,
    harnessSession: harness.session, steered, ...(harness.steps === undefined ? {} : { steps: harness.steps }), ...(harness.commands?.length ? { commands: harness.commands } : {}), ...(why === undefined ? {} : { why }), ...(harness.error === undefined ? {} : { harnessError: harness.error }),
    ...(harness.costUsd === undefined ? {} : { costUsd: harness.costUsd }), ...(harness.resetAt === undefined ? {} : { resetAt: harness.resetAt }), resumed,
  };
}
