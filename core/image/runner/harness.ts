import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionSpec } from "../../launcher/protocol.ts";
import { killGroup } from "./proc.ts";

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
};
export type HarnessResult = { exit: "done" | "timeout" | "failed"; final: string; session: string | null; costUsd?: number; error?: string };
export type Harness = { name: "codex" | "claude"; run(spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> };

// An adapter writes the session id here the moment it knows it, so it travels in the checkpoint's harness.tar.
const SESSION_FILE = "aidenhq-session";
export const saveSession = (stateDir: string, id: string) => writeFileSync(join(stateDir, SESSION_FILE), id);
// Restored from a checkpoint the box wrote: only a small regular file (never a link, which on the plan could reach the login)
// holding a session id.
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
export function loadSession(stateDir: string): string | null {
  const f = join(stateDir, SESSION_FILE);
  const st = existsSync(f) ? lstatSync(f) : undefined;
  if (!st?.isFile() || st.size > 1024) return null;
  const id = readFileSync(f, "utf8").trim();
  return SESSION_ID.test(id) ? id : null;
}

// Anthropic's OAuth access and refresh tokens: a plan session's login is in reach of its shell, so any text the runner keeps
// (logs, progress, the result) has them taken out.
const OAUTH_TOKEN = /sk-ant-o[a-z]t\d{2}-[A-Za-z0-9_-]+/g;
export const redact = (s: string) => s.replace(OAUTH_TOKEN, "[redacted]");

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
  const timer = setTimeout(() => ((timedOut = true), stop()), Math.max(0, o.deadline.getTime() - Date.now()));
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
  child.stderr?.on("data", (d: string) => o.log(d));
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

const CONNECTION = /ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket|connection|fetch failed|network|503|stream disconnected|error sending request/i;
export const CONTINUE = "You were interrupted by a restart. Your working tree is restored as it was. Continue the task where you left off.";

// The listener can be gone for minutes (an upgrade). The adapter's own retry config rides most of that; when a turn still fails
// with a connection-class error, the session resumes once the listener answers, a few times at most.
export async function runHarness(h: Harness, spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> {
  let r = await h.run(spec, o);
  for (let tries = 0; tries < 3 && r.exit === "failed" && r.session && CONNECTION.test(r.final) && !o.abort.aborted; tries++) {
    o.progress("waiting for the model listener");
    if (!(await listenerAnswers(spec.kernelUrl, o))) break;
    r = await h.run(spec, { ...o, resume: r.session, prompt: CONTINUE });
  }
  return r;
}

async function listenerAnswers(kernelUrl: string, o: HarnessOpts): Promise<boolean> {
  while (!o.abort.aborted && Date.now() < o.deadline.getTime()) {
    // Any HTTP answer, even a refusal, means the listener is back.
    const up = await fetch(`${kernelUrl}/api/v1/models`, { headers: { authorization: `Bearer ${o.token}` }, signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
    if (up) return true;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return false;
}
