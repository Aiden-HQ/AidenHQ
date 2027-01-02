// aidenhq-session: the one process a session box runs. It reads session.json and runs the agent's turn (ADR 0024, agent.ts),
// writing result.json on every exit path.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ProgressFact, SessionResult, SessionSpec } from "../../launcher/protocol.ts";
import { runAgent } from "./agent.ts";
import { awakeNow } from "./clock.ts";
import { BundleUnavailable } from "./clone.ts";
import { isHarness, lineSink, redact, type Harness } from "./harness.ts";
import { claude } from "./harness-claude.ts";
import { codex } from "./harness-codex.ts";
import { ensureIdentity, seedHome } from "./home.ts";
import { kernelInbox, kernelStream } from "./kernel.ts";
import { startSampler } from "./sampler.ts";

const env = process.env;
const OUT = env.AIDENHQ_OUT ?? "/aidenhq-out";
const IN = env.AIDENHQ_IN ?? "/aidenhq-in";
const WS = env.AIDENHQ_WORKSPACE ?? "/workspace";
const MARGIN_MS = 5 * 60_000;

class Failed extends Error {}

// The one absolute deadline for the whole session, set once the spec is read.
let DEADLINE = new Date(0);
const ABORT = new AbortController();
const budget = () => Math.max(1000, DEADLINE.getTime() - awakeNow() - 5_000);

// The seam: the image's own adapters, or the module a deployment names (the sandbox tests' fake).
async function loadHarness(spec: SessionSpec, module: string | undefined): Promise<Harness> {
  if (!module) return spec.harness === "codex" ? codex : claude;
  const m: unknown = await import(module);
  if (typeof m === "object" && m !== null && "default" in m && isHarness(m.default)) return m.default;
  throw new Failed(`${module} does not default-export a harness`);
}

// One line of progress.jsonl, which the kernel's judge reads: the runner's own words, a harness `step` (marked so the judge reads it and
// not the runner's words), or a liveness fact (finished work, or output from work still running).
const emit = (line: string, extra: Partial<ProgressFact> = {}) => appendFileSync(join(OUT, "progress.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...extra, line: redact(line) })}\n`);
const progress = (line: string) => emit(line);
const step = (text: string) => emit(text, { step: true });
const fact = (f: ProgressFact) => emit(f.line, f);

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

async function main() {
  mkdirSync(OUT, { recursive: true });
  startSampler(OUT);
  let spec: SessionSpec;
  try {
    spec = SessionSpec.parse(JSON.parse(readFileSync(join(OUT, "session.json"), "utf8")));
  } catch (e) {
    const why = `session.json: ${e instanceof Error ? e.message : e}`;
    return writeResult({ exit: "harness_failed", final: "", harnessSession: null, steered: [], why });
  }
  env.HOME ??= "/tmp";
  mkdirSync(env.HOME, { recursive: true });
  ensureIdentity(env.HOME);
  seedHome(env.HOME);
  const agent = spec.agent;
  env.AIDENHQ_AGENT_NAME = agent;
  env.GIT_AUTHOR_NAME ??= `AidenHQ ${agent}`;
  env.GIT_COMMITTER_NAME ??= env.GIT_AUTHOR_NAME;
  env.GIT_AUTHOR_EMAIL ??= "noreply@aidenhq.ai";
  env.GIT_COMMITTER_EMAIL ??= env.GIT_AUTHOR_EMAIL;

  process.on("SIGTERM", () => ABORT.abort());
  const deadline = new Date(spec.deadlineAt);
  DEADLINE = deadline;
  const margin = Math.min(MARGIN_MS, Math.max(0, deadline.getTime() - awakeNow()) / 4);
  return agentMain(spec, new Date(deadline.getTime() - margin));
}

async function agentMain(spec: SessionSpec, deadline: Date) {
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
  writeResult({ exit: "harness_failed", final: "", harnessSession: null, steered: [], why });
}).finally(() => process.exit(0));
