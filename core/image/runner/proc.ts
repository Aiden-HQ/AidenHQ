import { spawn } from "node:child_process";

export type Ran = { code: number | null; out: string; stdout: string; timedOut: boolean };

const TAIL = 128 * 1024;

// One child in its own process group, so a timeout kills the whole tree. `out` is the tail of stdout and stderr together.
export function run(argv: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number; onData?: (s: string) => void } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const [cmd = "", ...args] = argv;
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, detached: true, stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let out = "";
    let stdout = "";
    let timedOut = false;
    const take = (d: Buffer, isOut: boolean) => {
      const s = d.toString("utf8");
      o.onData?.(s);
      out = (out + s).slice(-TAIL);
      if (isOut) stdout = (stdout + s).slice(-TAIL);
    };
    child.stdout?.on("data", (d: Buffer) => take(d, true));
    child.stderr?.on("data", (d: Buffer) => take(d, false));
    const timer = o.timeoutMs === undefined ? undefined : setTimeout(() => ((timedOut = true), killGroup(child.pid, "SIGKILL")), o.timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, out: `${out}${e.message}`, stdout, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, stdout, timedOut });
    });
    if (o.input !== undefined) child.stdin?.end(o.input);
  });
}

export function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // ignore: the group already exited
  }
}

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const r = await run(["git", ...args], { cwd, env: env ? { ...process.env, ...env } : process.env });
  if (r.code !== 0) throw new Error(`git ${args.slice(0, 2).join(" ")} failed (${r.code}): ${r.out.trim().slice(-500)}`);
  return r.stdout.trim();
}
