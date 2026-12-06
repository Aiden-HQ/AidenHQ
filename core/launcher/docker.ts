import { spawn } from "node:child_process";
import { z } from "zod";
import { LABEL } from "./protocol.ts";

export type Result = { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };

export function exec(cmd: string, args: string[], o: { timeoutMs?: number } = {}): Promise<Result> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    const t = setTimeout(() => ((timedOut = true), c.kill("SIGKILL")), o.timeoutMs ?? 60_000);
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("error", (e) => (clearTimeout(t), resolve({ exitCode: 1, timedOut: false, stdout, stderr: e.message })));
    c.on("close", (code) => (clearTimeout(t), resolve({ exitCode: timedOut ? null : code, timedOut, stdout, stderr })));
  });
}

export const docker = (args: string[], o: { timeoutMs?: number } = {}) => exec("docker", args, o);

// The label names the launcher adds beside protocol.ts's: when a check or build must be killed, and what a build tags.
export const EXTRA = { deadline: "aidenhq.deadline", tag: "aidenhq.tag" } as const;

const Inspect = z.array(
  z.object({
    Name: z.string(),
    Config: z.object({ Labels: z.record(z.string(), z.string()).nullable() }),
    State: z.object({ Status: z.string(), ExitCode: z.number(), OOMKilled: z.boolean(), StartedAt: z.string(), FinishedAt: z.string() }),
  }),
);

export type Box = {
  name: string;
  id: string;
  gen: number;
  kind: string;
  deadline: number | null;
  tag: string | null;
  state: "running" | "created" | "exited";
  exitCode: number | null;
  oom: boolean;
  startedAt: string | null;
  finishedAt: string | null;
};

const stamp = (s: string) => (s.startsWith("0001-") ? null : s);

// The launcher's only memory: every container carrying the sandbox label, read from Docker each time.
export async function boxes(sandbox?: string): Promise<Box[]> {
  const ids = await docker(["ps", "-aq", "--no-trunc", "--filter", `label=${LABEL.sandbox}${sandbox ? `=${sandbox}` : ""}`]);
  if (ids.exitCode !== 0) throw new Error(`docker ps failed: ${ids.stderr.trim()}`);
  const list = ids.stdout.split("\n").filter(Boolean);
  if (!list.length) return [];
  // A container removed between the two calls leaves the rest of the answer intact.
  const r = await docker(["inspect", ...list]);
  // A container removed between the two calls fails the inspect but leaves the rest of the answer; no answer at all
  // (the daemon gone) is a failure, never "no boxes".
  if (r.exitCode !== 0 && !r.stdout.trim().startsWith("[")) throw new Error(`docker inspect failed: ${r.stderr.trim()}`);
  const rows = Inspect.parse(JSON.parse(r.stdout || "[]"));
  return rows.flatMap((x) => {
    const l = x.Config.Labels ?? {};
    const id = l[LABEL.sandbox], gen = Number(l[LABEL.gen]);
    if (!id || !Number.isInteger(gen)) return [];
    // `created` is a launch that never started: neither running nor finished.
    const created = x.State.Status === "created";
    const running = ["running", "paused", "restarting"].includes(x.State.Status);
    return [
      {
        name: x.Name.replace(/^\//, ""),
        id,
        gen,
        kind: l[LABEL.kind] ?? "",
        deadline: l[EXTRA.deadline] ? Number(l[EXTRA.deadline]) : null,
        tag: l[EXTRA.tag] ?? null,
        state: created ? "created" : running ? "running" : "exited",
        exitCode: running || created ? null : x.State.ExitCode,
        oom: x.State.OOMKilled,
        startedAt: stamp(x.State.StartedAt),
        finishedAt: running || created ? null : stamp(x.State.FinishedAt),
      } satisfies Box,
    ];
  });
}

export const removeBox = (name: string) => docker(["rm", "-f", "-v", name], { timeoutMs: 30_000 });
