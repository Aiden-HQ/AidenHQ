// aidenhq-session: the one process a session box runs. It reads session.json, syncs the repo, runs the harness, checkpoints while
// it works, gathers the declared evidence and writes result.json on every exit path. An agent run (ADR 0024) is agent.ts's.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { type AgentSessionSpec, type CodeSessionSpec, type ProgressFact, SessionResult, SessionSpec, setupDecl } from "../../launcher/protocol.ts";
import { BundleUnavailable, kernelInbox, kernelStream, runAgent } from "./agent.ts";
import { checkpointer, restore } from "./checkpoint.ts";
import { gatherEvidence } from "./evidence.ts";
import { CONTINUE, installSkills, isHarness, lineSink, loadSession, redact, runHarness, type Harness, type HarnessResult } from "./harness.ts";
import { claude } from "./harness-claude.ts";
import { codex } from "./harness-codex.ts";
import { ensureIdentity, seedHome } from "./home.ts";
import { git, killGroup, run } from "./proc.ts";
import { startSampler } from "./sampler.ts";

const env = process.env;
const OUT = env.AIDENHQ_OUT ?? "/aidenhq-out";
const IN = env.AIDENHQ_IN ?? "/aidenhq-in";
const WS = env.AIDENHQ_WORKSPACE ?? "/workspace";
const REPO = join(WS, "repo");
const STATE = env.AIDENHQ_HARNESS_HOME ?? "/tmp/aidenhq-harness";
const MARKER = join(WS, ".aidenhq-setup");
const MARGIN_MS = 5 * 60_000;
const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
// Tuning, not behaviour: the checkpoint cadence and how long a service may take to answer.
const CKPT_MIN_MS = num(env.AIDENHQ_CHECKPOINT_MIN_MS, 60_000);
const CKPT_MAX_MS = num(env.AIDENHQ_CHECKPOINT_MAX_MS, 5 * 60_000);
const READY_MS = num(env.AIDENHQ_SERVICE_READY_MS, 120_000);

class Failed extends Error {}

// The one absolute deadline for the whole session, set once the spec is read.
let DEADLINE = new Date(0);
const ABORT = new AbortController();
const budget = () => Math.max(1000, DEADLINE.getTime() - Date.now() - 5_000);

// The seam: the image's own adapters, or the module a deployment names (the sandbox tests' fake).
async function loadHarness(spec: SessionSpec, module: string | undefined): Promise<Harness> {
  if (!module) return spec.harness === "codex" ? codex : claude;
  const m: unknown = await import(module);
  if (typeof m === "object" && m !== null && "default" in m && isHarness(m.default)) return m.default;
  throw new Failed(`${module} does not default-export a harness`);
}

const progress = (line: string) => appendFileSync(join(OUT, "progress.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), line: redact(line) })}\n`);
// A harness step, marked so the kernel's progress judge reads it and not the runner's own words.
const step = (text: string) => appendFileSync(join(OUT, "progress.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), line: redact(text), step: true })}\n`);
// A liveness fact (finished work, or output from work still running), as the judge reads it.
const fact = (f: ProgressFact) => appendFileSync(join(OUT, "progress.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...f, line: redact(f.line) })}\n`);
const bash = async (cmd: string, o: { cwd: string; log: string; timeoutMs?: number }) => {
  const sink = lineSink((s) => appendFileSync(join(OUT, o.log), s));
  try {
    return await run(["bash", "-lc", cmd], { cwd: o.cwd, onData: (s) => sink.write(s), ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }) });
  } finally {
    sink.end();
  }
};

function writeResult(r: SessionResult) {
  const file = join(OUT, "result.json");
  writeFileSync(`${file}.tmp`, redact(JSON.stringify(SessionResult.parse(r))));
  renameSync(`${file}.tmp`, file);
}

// Bounded by the session deadline and cut short by SIGTERM, so a stuck kernel never keeps result.json from being written.
async function download(spec: { kernelUrl: string }, repo: string, to: string, have?: string) {
  const signal = AbortSignal.any([ABORT.signal, AbortSignal.timeout(budget())]);
  const res = await fetch(`${spec.kernelUrl}/git/${repo}/bundle${have ? `?have=${have}` : ""}`, { headers: { authorization: `Bearer ${env.AIDENHQ_SANDBOX_TOKEN}` }, signal }).catch((e: unknown) => {
    throw new BundleUnavailable(e instanceof Error ? e.message : String(e));
  });
  if (!res.ok) throw new (res.status >= 500 ? BundleUnavailable : Failed)(`the bundle for ${repo} answered ${res.status}`);
  await Bun.write(to, res).catch((e: unknown) => {
    throw new BundleUnavailable(e instanceof Error ? e.message : String(e));
  });
}

// The repo is in the image at /workspace/repo (or a parked workspace holds it), else it starts empty. Either way the kernel's
// bundle brings what is newer, and the branch is checked out without touching untracked files or build output.
async function syncRepo(spec: CodeSessionSpec) {
  mkdirSync(REPO, { recursive: true });
  const have = existsSync(join(REPO, ".git")) ? await git(REPO, ["rev-parse", "HEAD"]).catch(() => undefined) : undefined;
  if (!have) await git(REPO, ["init", "-q"]);
  const file = join(OUT, "repo.bundle");
  await download(spec, spec.repo, file, have);
  await git(REPO, ["fetch", "-q", file, "+refs/heads/*:refs/remotes/kernel/*"]);
  // The commit recorded at launch, never a branch tip that moved since: the session's work is counted from it.
  await git(REPO, ["checkout", "-q", "-f", "-B", spec.branch, spec.base]);
  for (const other of spec.also) await syncAlso(spec, other);
}

// A read-only copy under /workspace/also/<owner>/<repo>, keyed by the full identity and brought to the requested bundle on reuse.
async function syncAlso(spec: CodeSessionSpec, other: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(other) || other.split("/").includes("..")) throw new Failed(`also: ${other} is not owner/repo`);
  const dir = join(WS, "also", other);
  mkdirSync(dir, { recursive: true });
  await run(["chmod", "-R", "u+w", dir]);
  const have = existsSync(join(dir, ".git")) ? await git(dir, ["rev-parse", "HEAD"]).catch(() => undefined) : undefined;
  if (!have) await git(dir, ["init", "-q"]);
  const file = join(OUT, `also-${createHash("sha1").update(other).digest("hex").slice(0, 8)}.bundle`);
  await download(spec, other, file, have);
  await git(dir, ["fetch", "-q", file, "+HEAD:refs/remotes/kernel/HEAD"]);
  await git(dir, ["checkout", "-q", "-f", "--detach", "refs/remotes/kernel/HEAD"]);
  await run(["chmod", "-R", "a-w", dir]);
}

// Setup runs when no earlier run left its marker, when the effective declaration (setup command and cache_key list) is not the
// marked one, when a cache_key file differs from the marked commit's, or (with no cache_key) when the marked commit is not HEAD. It
// comes from spec.computer only, never from the working tree. The marker is `<commit> <declaration hash>`.
async function setup(spec: CodeSessionSpec) {
  const cmd = spec.computer.setup;
  if (!cmd) return;
  const head = await git(REPO, ["rev-parse", "HEAD"]);
  const keys = spec.computer.cache_key;
  const decl = setupDecl(spec.computer);
  const [marked = "", markedDecl = ""] = existsSync(MARKER) ? readFileSync(MARKER, "utf8").trim().split(" ") : [];
  let needed = marked === "" || markedDecl !== decl;
  if (!needed) {
    const same = keys ? (await run(["git", "diff", "--quiet", marked, head, "--", ...keys], { cwd: REPO })).code === 0 : marked === head;
    needed = !same;
  }
  if (!needed) return progress("setup skipped: its declaration and cache key are unchanged");
  progress("setup");
  const r = await bash(cmd, { cwd: REPO, log: "setup.log", timeoutMs: budget() });
  if (r.timedOut) throw new Failed("setup ran into the session deadline");
  if (r.code !== 0) throw new Failed(`setup failed (exit ${r.code})`);
  writeFileSync(MARKER, `${head} ${decl}`);
}

async function services(spec: CodeSessionSpec, children: number[]) {
  for (const s of spec.computer.services ?? []) {
    progress(`service ${s.name}`);
    const log = join(OUT, `service-${s.name}.log`);
    const child = spawn("bash", ["-lc", s.start], { cwd: REPO, detached: true, stdio: ["ignore", "ignore", "ignore"] });
    writeFileSync(log, "");
    if (child.pid) children.push(child.pid);
    const giveUpAt = Date.now() + Math.min(READY_MS, budget());
    for (;;) {
      if ((await bash(s.ready, { cwd: REPO, log: `service-${s.name}.log`, timeoutMs: 10_000 })).code === 0) break;
      if (Date.now() > giveUpAt) throw new Failed(`service ${s.name} not ready`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

function terminal(children: number[]) {
  if (!Bun.which("ttyd")) return;
  const address = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4")?.address ?? "0.0.0.0";
  const term = { address, port: 7681, username: "aidenhq", credential: randomBytes(16).toString("hex") };
  const child = spawn("ttyd", ["-W", "-i", address, "-p", String(term.port), "-c", `${term.username}:${term.credential}`, "bash", "-l"], { cwd: REPO, detached: true, stdio: "ignore" });
  if (child.pid) children.push(child.pid);
  writeFileSync(join(OUT, "term.json"), JSON.stringify(term), { mode: 0o600 });
}

async function summary(base: string): Promise<Pick<SessionResult, "head" | "dirty" | "commits" | "diffstat">> {
  const none = { head: null, dirty: false, commits: 0, diffstat: { files: 0, added: 0, removed: 0 } };
  try {
    const head = await git(REPO, ["rev-parse", "HEAD"]);
    const diffstat = { files: 0, added: 0, removed: 0 };
    for (const line of (await git(REPO, ["diff", "--numstat", base, head])).split("\n").filter(Boolean)) {
      const [a = "0", r = "0"] = line.split("\t");
      diffstat.files++;
      diffstat.added += Number(a) || 0;
      diffstat.removed += Number(r) || 0;
    }
    return { head, dirty: (await git(REPO, ["status", "--porcelain"])) !== "", commits: Number(await git(REPO, ["rev-list", "--count", `${base}..${head}`])), diffstat };
  } catch (e) {
    progress(`no summary of the repo: ${e instanceof Error ? e.message : e}`);
    return none;
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(STATE, { recursive: true });
  startSampler(OUT);
  let spec: SessionSpec;
  try {
    spec = SessionSpec.parse(JSON.parse(readFileSync(join(OUT, "session.json"), "utf8")));
  } catch (e) {
    const why = `session.json: ${e instanceof Error ? e.message : e}`;
    return writeResult({ exit: "harness_failed", base: "", head: null, dirty: false, commits: 0, diffstat: { files: 0, added: 0, removed: 0 }, final: "", evidence: [], checkpoint: 0, harnessSession: null, steered: [], why });
  }
  env.HOME ??= "/tmp";
  mkdirSync(env.HOME, { recursive: true });
  ensureIdentity(env.HOME);
  seedHome(env.HOME);
  const agent = spec.agent;
  env.AIDENHQ_AGENT_NAME = agent;
  // `gh` with no -R reads the session's repo (image/bin/gh); a local repository has no GitHub.
  if (spec.mode !== "agent" && !spec.repo.startsWith("local/")) env.GH_REPO ??= spec.repo;
  env.GIT_AUTHOR_NAME ??= `AidenHQ ${agent}`;
  env.GIT_COMMITTER_NAME ??= env.GIT_AUTHOR_NAME;
  env.GIT_AUTHOR_EMAIL ??= "noreply@aidenhq.ai";
  env.GIT_COMMITTER_EMAIL ??= env.GIT_AUTHOR_EMAIL;

  const abort = ABORT;
  process.on("SIGTERM", () => abort.abort());
  const children: number[] = [];
  const deadline = new Date(spec.deadlineAt);
  DEADLINE = deadline;
  const margin = Math.min(MARGIN_MS, Math.max(0, deadline.getTime() - Date.now()) / 4);
  if (spec.mode === "agent") return agentMain(spec, new Date(deadline.getTime() - margin));
  let harness: HarnessResult = { exit: "failed", final: "", session: null };
  let why: string | undefined;
  const cp = checkpointer({ repo: REPO, out: OUT, stateDir: STATE, base: spec.base, start: spec.resumeFrom?.checkpoint ?? 0, minMs: CKPT_MIN_MS, maxMs: CKPT_MAX_MS });
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking: Promise<void> = Promise.resolve();
  try {
    const token = env.AIDENHQ_SANDBOX_TOKEN;
    if (!token) throw new Failed("AIDENHQ_SANDBOX_TOKEN is not set");
    progress("syncing the repo");
    await syncRepo(spec);
    if (spec.resumeFrom) {
      progress(`restoring checkpoint ${spec.resumeFrom.checkpoint}`);
      await restore({ repo: REPO, from: join(IN, "checkpoint"), stateDir: STATE });
    }
    installSkills(STATE, join(IN, "skills"), spec.skills);
    await setup(spec);
    await services(spec, children);
    terminal(children);

    const preamble = readFileSync(join(import.meta.dirname, "..", "preamble.md"), "utf8");
    const resume = spec.resumeFrom ? loadSession(STATE) : null;
    const task = [preamble, spec.preamble, spec.prompt].filter((s) => s.trim() !== "").join("\n\n");
    // A relaunch resumes its own interrupted work; a `continue` of an earlier session brings the agent's new instruction.
    const relaunch = spec.resumeFrom?.sandbox === spec.sandbox;
    const prompt = relaunch ? (resume ? CONTINUE : `${task}\n\n${CONTINUE}`) : resume ? spec.prompt : task;
    timer = setInterval(() => {
      ticking = ticking.then(() => cp.tick({ final: false })).catch((e) => progress(`checkpoint failed: ${e instanceof Error ? e.message : e}`));
    }, Math.min(CKPT_MIN_MS, 5_000));
    const logFile = join(OUT, "harness.log");
    const sink = lineSink((s) => appendFileSync(logFile, s));
    harness = await runHarness(await loadHarness(spec, env.AIDENHQ_HARNESS_MODULE), spec, {
      workdir: REPO, stateDir: STATE, resume, prompt, deadline: new Date(deadline.getTime() - margin), token, abort: abort.signal, progress,
      log: (chunk) => sink.write(chunk),
    }).finally(() => sink.end());
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  } finally {
    clearInterval(timer);
  }
  await ticking;
  const stopped = abort.signal.aborted;
  // A failed final checkpoint fails the completion unless the latest saved one already holds the final head and dirty hash.
  if (why === undefined && !stopped && existsSync(join(REPO, ".git"))) {
    try {
      await cp.tick({ final: true });
    } catch (e) {
      progress(`final checkpoint failed: ${e instanceof Error ? e.message : e}`);
      if (!(await cp.holdsCurrent().catch(() => false))) why = `the final checkpoint failed: ${e instanceof Error ? e.message : e}`;
    }
  } else if (existsSync(join(REPO, ".git"))) {
    await cp.tick({ final: true }).catch((e) => progress(`final checkpoint failed: ${e instanceof Error ? e.message : e}`));
  }
  const state = await summary(spec.base);
  // Evidence measures the final head with its own dependencies: setup reruns first when the cache-key files changed since
  // it last ran (a committed lockfile update).
  if (!stopped && why === undefined && state.head && harness.exit !== "failed") {
    await setup(spec).catch((e: unknown) => {
      why = `setup at the final head failed: ${e instanceof Error ? e.message : e}`;
    });
  }
  const evidence = !stopped && why === undefined && state.head && harness.exit !== "failed" ? await gatherEvidence({ spec, repo: REPO, head: state.head, out: OUT, scratch: WS, deadline }) : [];
  for (const pid of children) killGroup(pid, "SIGKILL");
  const exit = stopped ? "stopped" : why !== undefined || harness.exit === "failed" ? "harness_failed" : harness.exit;
  if (exit === "harness_failed") why ??= harness.final.slice(0, 2000) || "the harness failed";
  writeResult({ exit, base: spec.base, ...state, final: harness.final, evidence, checkpoint: cp.latest(), harnessSession: harness.session, steered: [], ...(harness.commands?.length ? { commands: harness.commands } : {}), ...(why === undefined ? {} : { why }), ...(harness.costUsd === undefined ? {} : { costUsd: harness.costUsd }), ...(harness.error === undefined ? {} : { harnessError: harness.error }) });
}

async function agentMain(spec: AgentSessionSpec, deadline: Date) {
  const token = env.AIDENHQ_SANDBOX_TOKEN;
  const sink = lineSink((s) => appendFileSync(join(OUT, "harness.log"), s));
  try {
    if (!token) throw new Failed("AIDENHQ_SANDBOX_TOKEN is not set");
    const preview = kernelStream(spec.kernelUrl, token);
    const result = await runAgent(spec, {
      ws: WS, in: IN, out: OUT, token, harness: await loadHarness(spec, env.AIDENHQ_HARNESS_MODULE), deadline, abort: ABORT.signal, progress, step, fact,
      log: (chunk) => sink.write(chunk), bundle: (repo, to, have) => download(spec, repo, to, have), inbox: kernelInbox(spec.kernelUrl, token), delta: preview.delta,
    });
    await preview.end();
    writeResult(result);
  } finally {
    sink.end();
  }
}

// Every path writes result.json; an exit without it is an infra loss.
main().catch((e) => {
  const why = e instanceof Error ? e.message : String(e);
  progress(`the runner failed: ${why}`);
  writeResult({ exit: "harness_failed", base: "", head: null, dirty: false, commits: 0, diffstat: { files: 0, added: 0, removed: 0 }, final: "", evidence: [], checkpoint: 0, harnessSession: null, steered: [], why });
}).finally(() => process.exit(0));
